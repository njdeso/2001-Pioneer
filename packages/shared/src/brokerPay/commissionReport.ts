import { isReportable } from '../aggregate.js';
import type { Cents } from '../money.js';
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

export interface BrokerCommissionPolicyRow extends BrokerCommissionAmounts {
  policyId: string;
  /** The policy is currently assigned to this broker. */
  assigned: boolean;
  ledgerEntries: number;
  advanceRecords: number;
}

export interface BrokerCommissionClientRow extends BrokerCommissionAmounts {
  clientId: string;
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
}

const NO_POLICY = '__no_policy__';
const NO_CLIENT = '__no_client__';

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
  range?: Partial<MonthRange> | null;
  /** Limit to one broker. */
  brokerId?: string | null;
}): BrokerCommissionReport {
  const range = input.range && (input.range.from || input.range.to) ? input.range : null;
  const policyById = new Map<string, PolicyForReport>();
  for (const p of input.policies) policyById.set(p.id, p);
  const wanted = (b: string | null | undefined): b is string => !!b && b !== UNASSIGNED_BROKER_ID && (!input.brokerId || b === input.brokerId);

  // broker → client → policy → { entries, advances }
  type Cell = { entries: ReportEntry[]; advances: AdvanceForReport[]; assigned: boolean };
  const tree = new Map<string, Map<string, Map<string, Cell>>>();
  const cell = (b: string, c: string, p: string): Cell => {
    let cm = tree.get(b);
    if (!cm) tree.set(b, (cm = new Map()));
    let pm = cm.get(c);
    if (!pm) cm.set(c, (pm = new Map()));
    let x = pm.get(p);
    if (!x) pm.set(p, (x = { entries: [], advances: [], assigned: false }));
    return x;
  };

  // Accounts currently assigned to each broker (listed even with no activity in the period).
  for (const p of policyById.values()) {
    if (wanted(p.brokerId)) cell(p.brokerId, p.clientId || NO_CLIENT, p.id).assigned = true;
  }

  let agencyOnly = 0;
  let legacy = 0;
  for (const e of input.entries) {
    if (!isReportable(e) || !inRange(e, range)) continue;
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
      for (const [policyId, c] of pm) {
        const t = ledgerTotals(c.entries, input.legacyBroker);
        policies.push({
          policyId, assigned: c.assigned, ledgerEntries: c.entries.length, advanceRecords: c.advances.length,
          ...amounts(t.grossCents, t.brokerCents, c.advances.reduce((s, a) => s + a.amountPaidCents, 0)),
        });
      }
      policies.sort((x, y) => x.policyId.localeCompare(y.policyId));
      clients.push({
        clientId, policies,
        assignedPolicies: policies.filter((p) => p.assigned).length,
        ledgerEntries: policies.reduce((s, p) => s + p.ledgerEntries, 0),
        advanceRecords: policies.reduce((s, p) => s + p.advanceRecords, 0),
        ...add(policies),
      });
    }
    brokers.push({ brokerId, clients, ...add(clients) });
  }
  brokers.sort((x, y) => x.brokerId.localeCompare(y.brokerId));
  return { brokers, range, agencyOnlyEntries: agencyOnly, legacyEntries: legacy, ...add(brokers) };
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
  'broker', 'customer', 'row_type', 'policy_number', 'policies_assigned', 'commission_received', 'should_have_been_paid', 'actually_paid', 'difference_paid_minus_owed', 'status',
] as const;

export interface BrokerCommissionCsvLookups {
  brokerName: (id: string) => string;
  clientName: (id: string) => string;
  policyNumber: (id: string) => string;
}

/** Internal CSV (contains broker information — never give it to the buyer). Customer rows, optional policy rows, broker subtotals and a grand total. */
export function brokerCommissionCsv(report: BrokerCommissionReport, lookups: BrokerCommissionCsvLookups, opts: { policyRows?: boolean } = {}): string {
  const money = (c: Cents) => csvCell(centsToDecimal(c), 'number');
  const line = (broker: string, customer: string, type: string, policy: string, assigned: number | '', a: BrokerCommissionAmounts) =>
    [csvCell(broker), csvCell(customer), csvCell(type), csvCell(policy), csvCell(assigned === '' ? '' : String(assigned), 'number'),
      money(a.receivedCents), money(a.owedCents), money(a.paidCents), money(a.differenceCents), csvCell(DIFFERENCE_STATUS_LABELS[differenceStatus(a.differenceCents)])].join(',');
  const clientName = (id: string) => (id === NO_CLIENT ? '(no customer)' : lookups.clientName(id));
  const policyNumber = (id: string) => (id === NO_POLICY ? '(no policy)' : lookups.policyNumber(id));
  const out = [BROKER_COMMISSION_CSV_HEADERS.join(',')];
  for (const b of report.brokers) {
    const bn = lookups.brokerName(b.brokerId);
    for (const c of b.clients) {
      out.push(line(bn, clientName(c.clientId), 'customer', '', c.assignedPolicies, c));
      if (opts.policyRows) for (const p of c.policies) out.push(line(bn, clientName(c.clientId), 'policy', policyNumber(p.policyId), p.assigned ? 1 : 0, p));
    }
    out.push(line(bn, '', 'broker_total', '', b.clients.reduce((s, c) => s + c.assignedPolicies, 0), b));
  }
  out.push(line('', '', 'grand_total', '', report.brokers.reduce((s, b) => s + b.clients.reduce((t, c) => t + c.assignedPolicies, 0), 0), report));
  return `﻿${out.join('\r\n')}\r\n`;
}

export const isNoClient = (id: string) => id === NO_CLIENT;
export const isNoPolicy = (id: string) => id === NO_POLICY;
