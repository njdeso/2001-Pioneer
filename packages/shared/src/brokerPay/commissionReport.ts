import { brokerSplit, isReportable } from '../aggregate.js';
import type { BasisPoints, Cents } from '../money.js';
import type { Month } from '../period.js';
import { UNASSIGNED_BROKER_ID } from '../schemas.js';
import type { BrokerAdvance } from '../buyout/advances.js';
import { centsToDecimal, csvCell, entryBrokerId, inRange, ledgerTotals, type LegacyBrokerFn, type MonthRange, type ReportEntry } from '../reports/ledger.js';

/**
 * Broker Commission Reconciliation (owners only; never part of any Pioneer / due-diligence export).
 *
 * Kept in its own folder on purpose: it is the one place that reads BOTH the ledger and the broker
 * payment records. reports/ (Pioneer-facing) must never see broker payments, and the buyout engine
 * (buyout/) must never read the ledger; this report feeds neither.
 *
 * For each broker, every customer (account) assigned to them or allocated to them on the ledger:
 *   received  = commission received on the posted ledger (statement, retained and manual entries;
 *               reversals included so a reversed posting nets to zero)
 *   owed      = the broker share of that commission — the allocation stored on each ledger entry when
 *               it was posted (per-policy % override or the broker's standard %), the same figure the
 *               Ledger report and the Dashboard use
 *   paid      = commission actually paid to the broker: active (not voided) advance-payment records
 *   difference = paid − owed  (positive: broker was paid more than the commission received supports;
 *                negative: broker is owed money)
 *
 * Every policy status is included: active, pending, cancelled and expired policies in the book, plus
 * "past policies" (cancelled or expired policies never imported into the book) that a person recorded
 * in Statement Matching and attributed to a broker. Those post to suspense with no stored broker
 * allocation, so here the broker share is the attributed broker's standard % of the commission
 * received. This is internal reporting only and never affects the buyout engine.
 *
 * Period filter: ledger entries by statement month; advance payments by payment month (the term's
 * effective month when no payment date was recorded). Because brokers are paid the full-term share
 * upfront while carriers pay over the term, a partial period shows timing differences — run it with
 * no period to compare everything on record.
 */

export type AdvanceForReport = Pick<BrokerAdvance, 'id' | 'brokerId' | 'policyId' | 'clientId' | 'amountPaidCents' | 'paymentDate' | 'termEffectiveDate' | 'status'>;
export interface PolicyForReport { id: string; clientId: string; brokerId?: string | null; status?: string }

export interface BrokerCommissionAmounts {
  receivedCents: Cents;
  owedCents: Cents;
  paidCents: Cents;
  /** paid − owed */
  differenceCents: Cents;
}

export type ReportPolicyStatus = 'active' | 'pending' | 'cancelled' | 'expired' | 'unknown';

export interface BrokerCommissionPolicyRow extends BrokerCommissionAmounts {
  policyId: string;
  /** Status of the policy in the book, or the status recorded for a past policy. */
  policyStatus: ReportPolicyStatus;
  /** Set for a past policy (not in the book) recorded in Statement Matching. */
  past: { policyNumber: string; insuredName: string; carrierId: string | null } | null;
  /** The policy is currently assigned to this broker. */
  assigned: boolean;
  ledgerEntries: number;
  advanceRecords: number;
}

export interface BrokerCommissionClientRow extends BrokerCommissionAmounts {
  clientId: string;
  /** Insured name when the row is a past policy not linked to a customer record. */
  insuredName: string | null;
  /** Number of this customer's rows (policies) by status. */
  statusCounts: Partial<Record<ReportPolicyStatus, number>>;
  /** Policies of this customer currently assigned to this broker. */
  assignedPolicies: number;
  ledgerEntries: number;
  advanceRecords: number;
  policies: BrokerCommissionPolicyRow[];
}

export interface BrokerCommissionBrokerRow extends BrokerCommissionAmounts {
  brokerId: string;
  clients: BrokerCommissionClientRow[];
}

export interface BrokerCommissionReport extends BrokerCommissionAmounts {
  brokers: BrokerCommissionBrokerRow[];
  range: Partial<MonthRange> | null;
  /** Ledger entries in the period carried by the agency only (no policy, or an unassigned policy). */
  agencyOnlyEntries: number;
  /** Entries without a stored allocation whose broker share came from the policy's current broker. */
  legacyEntries: number;
  /** Past-policy entries in the period with no broker attributed (attribute them in Statement Matching). */
  unattributedPastEntries: number;
}

const NO_POLICY = '__no_policy__';
const NO_CLIENT = '__no_client__';
const PAST = '__past__:';
const STATUSES: readonly ReportPolicyStatus[] = ['active', 'pending', 'cancelled', 'expired', 'unknown'];
const asStatus = (s: string | null | undefined): ReportPolicyStatus => (STATUSES as readonly string[]).includes(s ?? '') ? (s as ReportPolicyStatus) : 'unknown';
const norm = (x: string) => x.trim().replace(/\s+/g, ' ').toUpperCase();

export function advanceMonth(a: Pick<AdvanceForReport, 'paymentDate' | 'termEffectiveDate'>): Month {
  return (a.paymentDate ?? a.termEffectiveDate).slice(0, 7);
}

const amounts = (received: Cents, owed: Cents, paid: Cents): BrokerCommissionAmounts => ({ receivedCents: received, owedCents: owed, paidCents: paid, differenceCents: paid - owed });
const add = (xs: BrokerCommissionAmounts[]) => amounts(xs.reduce((s, x) => s + x.receivedCents, 0), xs.reduce((s, x) => s + x.owedCents, 0), xs.reduce((s, x) => s + x.paidCents, 0));

export function brokerCommissionReport(input: {
  entries: Iterable<ReportEntry>;
  advances: Iterable<AdvanceForReport>;
  policies: Iterable<PolicyForReport>;
  legacyBroker?: LegacyBrokerFn;
  /** Standard broker share, used for past policies (no stored allocation). Missing = 0. */
  brokerShareBps?: (brokerId: string) => BasisPoints | null | undefined;
  range?: Partial<MonthRange> | null;
  /** Limit to one broker. */
  brokerId?: string | null;
  /** Limit to policies with these statuses (default: every status). */
  policyStatuses?: readonly ReportPolicyStatus[] | null;
}): BrokerCommissionReport {
  const range = input.range && (input.range.from || input.range.to) ? input.range : null;
  const policyById = new Map<string, PolicyForReport>();
  for (const p of input.policies) policyById.set(p.id, p);
  const wanted = (b: string | null | undefined): b is string => !!b && b !== UNASSIGNED_BROKER_ID && (!input.brokerId || b === input.brokerId);

  // broker → client → policy → { entries, advances }
  type Cell = { entries: ReportEntry[]; past: ReportEntry[]; advances: AdvanceForReport[]; assigned: boolean };
  const tree = new Map<string, Map<string, Map<string, Cell>>>();
  const cell = (b: string, c: string, p: string): Cell => {
    let cm = tree.get(b);
    if (!cm) tree.set(b, (cm = new Map()));
    let pm = cm.get(c);
    if (!pm) cm.set(c, (pm = new Map()));
    let x = pm.get(p);
    if (!x) pm.set(p, (x = { entries: [], past: [], advances: [], assigned: false }));
    return x;
  };

  // Accounts currently assigned to each broker (listed even with no activity in the period).
  for (const p of policyById.values()) {
    if (wanted(p.brokerId)) cell(p.brokerId, p.clientId || NO_CLIENT, p.id).assigned = true;
  }

  let agencyOnly = 0;
  let legacy = 0;
  let unattributedPast = 0;
  const pastInfo = new Map<string, { status: ReportPolicyStatus; policyNumber: string; insuredName: string; carrierId: string | null }>();
  for (const e of input.entries) {
    if (!isReportable(e) || !inRange(e, range)) continue;
    const h = e.historical;
    if (h && !e.policyId) {
      // Past policy (cancelled / expired, not in the book): broker comes from the person's attribution.
      if (!h.attributedBrokerId || h.attributedBrokerId === UNASSIGNED_BROKER_ID) { unattributedPast++; agencyOnly++; continue; }
      if (!wanted(h.attributedBrokerId)) continue;
      const clientId = h.clientId || `${PAST}${norm(h.insuredName)}`;
      const policyKey = `${PAST}${h.carrierId ?? ''}:${norm(h.policyNumber)}`;
      cell(h.attributedBrokerId, clientId, policyKey).past.push(e);
      pastInfo.set(policyKey, { status: asStatus(h.policyStatus), policyNumber: h.policyNumber, insuredName: h.insuredName, carrierId: h.carrierId });
      continue;
    }
    const b = entryBrokerId(e, input.legacyBroker);
    if (!b || b === UNASSIGNED_BROKER_ID) { agencyOnly++; continue; }
    if (!wanted(b)) continue;
    if (typeof e.brokerCents !== 'number') legacy++;
    const clientId = e.clientId ?? (e.policyId ? policyById.get(e.policyId)?.clientId : null) ?? NO_CLIENT;
    cell(b, clientId, e.policyId ?? NO_POLICY).entries.push(e);
  }

  for (const a of input.advances) {
    if (a.status !== 'active' || !wanted(a.brokerId)) continue;
    const m = advanceMonth(a);
    if (range?.from && m < range.from) continue;
    if (range?.to && m > range.to) continue;
    const clientId = a.clientId || policyById.get(a.policyId)?.clientId || NO_CLIENT;
    cell(a.brokerId, clientId, a.policyId || NO_POLICY).advances.push(a);
  }

  const brokers: BrokerCommissionBrokerRow[] = [];
  for (const [brokerId, cm] of tree) {
    const clients: BrokerCommissionClientRow[] = [];
    for (const [clientId, pm] of cm) {
      const policies: BrokerCommissionPolicyRow[] = [];
      let insuredName: string | null = null;
      for (const [policyId, c] of pm) {
        const t = ledgerTotals(c.entries, input.legacyBroker);
        const pastGross = c.past.reduce((s, e) => s + e.amountCents, 0);
        const pastBroker = brokerSplit(pastGross, input.brokerShareBps?.(brokerId) ?? 0).broker;
        const info = pastInfo.get(policyId);
        if (info && clientId.startsWith(PAST)) insuredName = info.insuredName;
        policies.push({
          policyId, assigned: c.assigned, ledgerEntries: c.entries.length + c.past.length, advanceRecords: c.advances.length,
          policyStatus: info ? info.status : asStatus(policyById.get(policyId)?.status ?? (policyId === NO_POLICY ? 'unknown' : 'active')),
          past: info ? { policyNumber: info.policyNumber, insuredName: info.insuredName, carrierId: info.carrierId } : null,
          ...amounts(t.grossCents + pastGross, t.brokerCents + pastBroker, c.advances.reduce((s, a) => s + a.amountPaidCents, 0)),
        });
      }
      if (input.policyStatuses?.length) {
        const keep = new Set(input.policyStatuses);
        for (let i = policies.length - 1; i >= 0; i--) if (!keep.has(policies[i].policyStatus)) policies.splice(i, 1);
        if (!policies.length) continue;
      }
      const statusCounts: Partial<Record<ReportPolicyStatus, number>> = {};
      for (const p of policies) if (p.policyId !== NO_POLICY) statusCounts[p.policyStatus] = (statusCounts[p.policyStatus] ?? 0) + 1;
      policies.sort((x, y) => x.policyId.localeCompare(y.policyId));
      clients.push({
        clientId, policies, insuredName, statusCounts,
        assignedPolicies: policies.filter((p) => p.assigned).length,
        ledgerEntries: policies.reduce((s, p) => s + p.ledgerEntries, 0),
        advanceRecords: policies.reduce((s, p) => s + p.advanceRecords, 0),
        ...add(policies),
      });
    }
    if (input.policyStatuses?.length && !clients.length) continue;
    brokers.push({ brokerId, clients, ...add(clients) });
  }
  brokers.sort((x, y) => x.brokerId.localeCompare(y.brokerId));
  return { brokers, range, agencyOnlyEntries: agencyOnly, legacyEntries: legacy, unattributedPastEntries: unattributedPast, ...add(brokers) };
}

export type DifferenceStatus = 'balanced' | 'overpaid' | 'underpaid';
export function differenceStatus(d: Cents): DifferenceStatus {
  return d === 0 ? 'balanced' : d > 0 ? 'overpaid' : 'underpaid';
}
export const DIFFERENCE_STATUS_LABELS: Record<DifferenceStatus, string> = {
  balanced: 'Balanced',
  overpaid: 'Paid more than owed',
  underpaid: 'Broker is owed',
};

export const BROKER_COMMISSION_CSV_HEADERS = [
  'broker', 'customer', 'row_type', 'policy_number', 'policies_assigned', 'commission_received', 'should_have_been_paid', 'actually_paid', 'difference_paid_minus_owed', 'status', 'policy_status',
] as const;

export interface BrokerCommissionCsvLookups {
  brokerName: (id: string) => string;
  clientName: (id: string) => string;
  policyNumber: (id: string) => string;
}

/** Internal CSV (contains broker information — never give it to the buyer). Customer rows, optional policy rows, broker subtotals and a grand total. */
export function brokerCommissionCsv(report: BrokerCommissionReport, lookups: BrokerCommissionCsvLookups, opts: { policyRows?: boolean } = {}): string {
  const money = (c: Cents) => csvCell(centsToDecimal(c), 'number');
  const line = (broker: string, customer: string, type: string, policy: string, assigned: number | '', a: BrokerCommissionAmounts, policyStatus = '') =>
    [csvCell(broker), csvCell(customer), csvCell(type), csvCell(policy), csvCell(assigned === '' ? '' : String(assigned), 'number'),
      money(a.receivedCents), money(a.owedCents), money(a.paidCents), money(a.differenceCents), csvCell(DIFFERENCE_STATUS_LABELS[differenceStatus(a.differenceCents)]), csvCell(policyStatus)].join(',');
  const pastLabel = (p: BrokerCommissionPolicyRow) => (p.past ? `${p.past.policyNumber} (past policy, not in book)` : p.policyId === NO_POLICY ? '(no policy)' : lookups.policyNumber(p.policyId));
  const out = [BROKER_COMMISSION_CSV_HEADERS.join(',')];
  for (const b of report.brokers) {
    const bn = lookups.brokerName(b.brokerId);
    for (const c of b.clients) {
      const cn = customerLabel(c, lookups.clientName);
      out.push(line(bn, cn, 'customer', '', c.assignedPolicies, c, statusSummary(c.statusCounts)));
      if (opts.policyRows) for (const p of c.policies) out.push(line(bn, cn, 'policy', pastLabel(p), p.assigned ? 1 : 0, p, POLICY_STATUS_LABELS[p.policyStatus]));
    }
    out.push(line(bn, '', 'broker_total', '', b.clients.reduce((s, c) => s + c.assignedPolicies, 0), b));
  }
  out.push(line('', '', 'grand_total', '', report.brokers.reduce((s, b) => s + b.clients.reduce((t, c) => t + c.assignedPolicies, 0), 0), report));
  return `﻿${out.join('\r\n')}\r\n`;
}

export const POLICY_STATUS_LABELS: Record<ReportPolicyStatus, string> = { active: 'Active', pending: 'Pending', cancelled: 'Cancelled', expired: 'Expired', unknown: 'Status not known' };
export function statusSummary(c: Partial<Record<ReportPolicyStatus, number>>): string {
  return STATUSES.filter((s) => c[s]).map((s) => `${POLICY_STATUS_LABELS[s]} ${c[s]}`).join(', ');
}
/** Customer name, or the insured name of a past policy not linked to a customer record. */
export function customerLabel(c: Pick<BrokerCommissionClientRow, 'clientId' | 'insuredName'>, clientName: (id: string) => string): string {
  if (c.clientId === NO_CLIENT) return '(no customer)';
  if (c.clientId.startsWith(PAST)) return `${c.insuredName ?? c.clientId.slice(PAST.length)} (not in customer list)`;
  return clientName(c.clientId);
}
export const isPastKey = (id: string) => id.startsWith(PAST);
export const isNoClient = (id: string) => id === NO_CLIENT;
export const isNoPolicy = (id: string) => id === NO_POLICY;
