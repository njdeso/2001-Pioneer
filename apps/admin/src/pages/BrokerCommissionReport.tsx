import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import {
  brokerCommissionCsv, brokerCommissionReport, customerLabel, differenceStatus, DIFFERENCE_STATUS_LABELS, displayName, isMonth, isNoClient, isNoPolicy, isPastKey, POLICY_STATUS_LABELS, statusSummary, UNASSIGNED_BROKER_ID,
  type BrokerAdvance, type BrokerCommissionAmounts, type BrokerCommissionClientRow, type BrokerCommissionPolicyRow, type ReportPolicyStatus, type LedgerEntry, type ReportEntry,
} from '@asm/shared';
import { db } from '../firebase';
import { useData } from '../data';
import { Badge, Button, Card, ErrorNote, Field, Money, Select, Stat, TextInput } from '../ui';

/**
 * Broker Commission Reconciliation (owners only, inside Broker Buyout). For each broker and each
 * customer: commission received (posted ledger), what the broker should have been paid (the broker
 * share stored on those ledger entries), what was actually paid (active advance records) and the
 * difference. Read-only; figures come from brokerCommissionReport in @asm/shared.
 */

function useLedger(from: string, to: string) {
  const [state, setState] = useState<{ rows: ReportEntry[]; loaded: boolean; error: string | null }>({ rows: [], loaded: false, error: null });
  useEffect(() => {
    const f = isMonth(from) ? from : null;
    const t = isMonth(to) ? to : null;
    if (f && t && f > t) { setState({ rows: [], loaded: true, error: null }); return; }
    setState((s) => ({ ...s, loaded: false }));
    const base = collection(db, 'ledger');
    const q = f && t ? query(base, where('statementPeriod', '>=', f), where('statementPeriod', '<=', t))
      : f ? query(base, where('statementPeriod', '>=', f))
        : t ? query(base, where('statementPeriod', '<=', t))
          : base;
    return onSnapshot(q,
      (snap) => setState({ rows: snap.docs.map((d) => ({ ...(d.data() as LedgerEntry), id: d.id }) as ReportEntry), loaded: true, error: null }),
      (err) => setState((s) => ({ ...s, loaded: true, error: err.message })));
  }, [from, to]);
  return state;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function StatusBadge({ cents }: { cents: number }) {
  const s = differenceStatus(cents);
  return <Badge tone={s === 'balanced' ? 'green' : s === 'overpaid' ? 'amber' : 'red'}>{DIFFERENCE_STATUS_LABELS[s]}</Badge>;
}

function PolicyStatusBadge({ status }: { status: ReportPolicyStatus }) {
  return <Badge tone={status === 'active' ? 'green' : status === 'cancelled' ? 'red' : status === 'expired' ? 'amber' : undefined}>{POLICY_STATUS_LABELS[status]}</Badge>;
}

function AmountCells({ a, bold }: { a: BrokerCommissionAmounts; bold?: boolean }) {
  const c = bold ? 'font-semibold' : '';
  return (
    <>
      <td className={`pr-3 text-right ${c}`}><Money cents={a.receivedCents} /></td>
      <td className={`pr-3 text-right ${c}`}><Money cents={a.owedCents} /></td>
      <td className={`pr-3 text-right ${c}`}><Money cents={a.paidCents} /></td>
      <td className={`pr-3 text-right ${c}`}><Money cents={a.differenceCents} /></td>
      <td className="pr-3"><StatusBadge cents={a.differenceCents} /></td>
    </>
  );
}

export function BrokerCommissionReport({ advances }: { advances: BrokerAdvance[] }) {
  const { policies, brokers, brokerById, clientById, policyById, carrierById, legacyBroker } = useData();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [brokerId, setBrokerId] = useState('');
  const [only, setOnly] = useState<'all' | 'differences' | 'activity'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const ledger = useLedger(from, to);

  const report = useMemo(
    () => brokerCommissionReport({ entries: ledger.rows, advances, policies, legacyBroker, brokerShareBps: (id) => brokerById.get(id)?.shareBps ?? 0, range: { from: from || undefined, to: to || undefined }, brokerId: brokerId || null,
      policyStatuses: statusFilter === 'all' ? null : statusFilter === 'inactive' ? ['cancelled', 'expired'] : ['active', 'pending', 'unknown'] }),
    [ledger.rows, advances, policies, legacyBroker, brokerById, from, to, brokerId, statusFilter],
  );

  const brokerName = (id: string) => brokerById.get(id)?.name ?? id;
  const clientName = (id: string) => (isNoClient(id) ? '(no customer on record)' : displayName(clientById.get(id)?.name) || id);
  const customerName = (c: Pick<BrokerCommissionClientRow, 'clientId' | 'insuredName'>) => customerLabel(c, clientName);
  const policyLabel = (row: Pick<BrokerCommissionPolicyRow, 'policyId' | 'past'>) => {
    const id = row.policyId;
    if (row.past) return `${row.past.policyNumber}${row.past.carrierId ? ` · ${carrierById.get(row.past.carrierId)?.name ?? ''}` : ''} (past policy, not in book)`;
    if (isNoPolicy(id)) return '(no policy)';
    const p = policyById.get(id);
    return p ? `${p.policyNumber}${p.carrierId ? ` · ${carrierById.get(p.carrierId)?.name ?? ''}` : ''}` : id;
  };
  const term = q.trim().toLowerCase();
  const visible = (c: BrokerCommissionClientRow) => {
    if (only === 'differences' && c.differenceCents === 0) return false;
    if (only === 'activity' && !c.ledgerEntries && !c.advanceRecords) return false;
    if (term && !`${customerName(c)} ${c.policies.map((p) => policyLabel(p)).join(' ')}`.toLowerCase().includes(term)) return false;
    return true;
  };
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const period = from || to ? `${from || 'start'}_to_${to || 'latest'}` : 'all-months';
  const exportCsv = (policyRows: boolean) => download(
    `broker-commission-reconciliation-INTERNAL-${period}${policyRows ? '-by-policy' : ''}.csv`,
    brokerCommissionCsv(report, { brokerName, clientName: (id) => clientName(id), policyNumber: (id) => policyById.get(id)?.policyNumber ?? id }, { policyRows }),
  );
  const underpaid = report.brokers.flatMap((b) => b.clients).filter((c) => c.differenceCents < 0).length;
  const overpaid = report.brokers.flatMap((b) => b.clients).filter((c) => c.differenceCents > 0).length;

  return (
    <div className="space-y-4">
      <Card title="Broker commission reconciliation">
        <p className="mb-3 text-xs text-slate-600">
          Commission received = posted ledger for the customer’s policies. Should have been paid = the broker share recorded on those ledger entries (per-policy % or the broker’s standard %).
          Includes every policy status — active, cancelled and expired — plus past policies (not in the book) recorded in Statement Matching and attributed to a broker; for those, the broker share is the broker’s standard %.
          Actually paid = active advance-payment records. Difference = actually paid − should have been paid. Brokers are paid the full-term share upfront while carriers may pay over the term,
          so a partial period can show timing differences; leave the months blank to compare everything on record. Internal only — never part of any Pioneer export.
        </p>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
          <Field label="From statement month" hint="Blank = earliest"><TextInput type="month" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To statement month" hint="Blank = latest"><TextInput type="month" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Field label="Broker"><Select value={brokerId} onChange={(e) => setBrokerId(e.target.value)} placeholder="All brokers" options={brokers.filter((b) => b.id !== UNASSIGNED_BROKER_ID).map((b) => ({ value: b.id, label: b.name }))} /></Field>
          <Field label="Show"><Select value={only} onChange={(e) => setOnly(e.target.value as typeof only)} options={[{ value: 'all', label: 'All assigned customers' }, { value: 'activity', label: 'Customers with activity' }, { value: 'differences', label: 'Only differences' }]} /></Field>
          <Field label="Policy status"><Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} options={[{ value: 'all', label: 'All (active, cancelled, expired)' }, { value: 'active', label: 'Active / pending' }, { value: 'inactive', label: 'Cancelled & expired only' }]} /></Field>
          <Field label="Search"><TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="Customer or policy" /></Field>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => exportCsv(false)}>Export CSV (by customer)</Button>
          <Button size="sm" variant="secondary" onClick={() => exportCsv(true)}>Export CSV (with policies)</Button>
          <Button size="sm" variant="ghost" onClick={() => window.print()}>Print</Button>
          {(from || to) && <Button size="sm" variant="ghost" onClick={() => { setFrom(''); setTo(''); }}>All months</Button>}
        </div>
        <ErrorNote message={ledger.error} />
      </Card>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Commission received" value={<Money cents={report.receivedCents} />} sub="Broker-assigned policies" />
        <Stat label="Should have been paid to brokers" value={<Money cents={report.owedCents} />} />
        <Stat label="Actually paid to brokers" value={<Money cents={report.paidCents} />} />
        <Stat tone={report.differenceCents ? 'gold' : undefined} label="Difference (paid − owed)" value={<Money cents={report.differenceCents} />} sub={`${underpaid} customer(s) owed · ${overpaid} paid more than owed`} />
      </div>

      {!ledger.loaded ? <p className="text-sm text-slate-500">Loading ledger…</p> : (
        <Card>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-slate-500">
                  <th className="py-1 pr-3">Broker / customer</th><th className="pr-3 text-right">Policies</th>
                  <th className="pr-3 text-right">Commission received</th><th className="pr-3 text-right">Should have been paid</th>
                  <th className="pr-3 text-right">Actually paid</th><th className="pr-3 text-right">Difference</th><th className="pr-3">Status</th>
                </tr>
              </thead>
              <tbody>
                {report.brokers.map((b) => {
                  const rows = b.clients.filter(visible).sort((x, y) => customerName(x).localeCompare(customerName(y)));
                  return (
                    <Fragment key={b.brokerId}>
                      <tr className="border-t-2 border-slate-300 bg-slate-50">
                        <td className="py-1.5 pr-3 font-semibold">{brokerName(b.brokerId)} <span className="text-xs font-normal text-slate-500">{b.clients.length} customer(s)</span></td>
                        <td className="pr-3 text-right">{b.clients.reduce((s, c) => s + c.assignedPolicies, 0)}</td>
                        <AmountCells a={b} bold />
                      </tr>
                      {rows.map((c) => {
                        const k = `${b.brokerId}|${c.clientId}`;
                        return (
                          <Fragment key={k}>
                            <tr className="border-t border-slate-100 align-top">
                              <td className="py-1 pl-4 pr-3">
                                <button type="button" className="mr-1 text-xs text-slate-500" onClick={() => toggle(k)} aria-label="Show policies">{open.has(k) ? '▾' : '▸'}</button>
                                {isNoClient(c.clientId) || isPastKey(c.clientId) ? customerName(c) : <Link className="hover:underline" to={`/clients/${c.clientId}`}>{customerName(c)}</Link>}
                                {(c.statusCounts.cancelled || c.statusCounts.expired) ? <span className="ml-2 text-xs text-slate-500">{statusSummary(c.statusCounts)}</span> : null}
                              </td>
                              <td className="pr-3 text-right">{c.assignedPolicies}</td>
                              <AmountCells a={c} />
                            </tr>
                            {open.has(k) && c.policies.map((p) => (
                              <tr key={`${k}|${p.policyId}`} className="text-xs text-slate-600">
                                <td className="py-0.5 pl-10 pr-3 font-mono">{policyLabel(p)}<span className="ml-1 font-sans"><PolicyStatusBadge status={p.policyStatus} /></span>{!p.assigned && !isNoPolicy(p.policyId) && !p.past && <span className="ml-1 font-sans"><Badge>not currently assigned</Badge></span>}<span className="ml-2 font-sans text-slate-400">{p.ledgerEntries} ledger · {p.advanceRecords} payment(s)</span></td>
                                <td />
                                <AmountCells a={p} />
                              </tr>
                            ))}
                          </Fragment>
                        );
                      })}
                    </Fragment>
                  );
                })}
                <tr className="border-t-2 border-slate-400">
                  <td className="py-1.5 pr-3 font-semibold">Total</td>
                  <td className="pr-3 text-right">{report.brokers.reduce((s, b) => s + b.clients.reduce((t, c) => t + c.assignedPolicies, 0), 0)}</td>
                  <AmountCells a={report} bold />
                </tr>
              </tbody>
            </table>
            {!report.brokers.length && <p className="mt-2 text-sm text-slate-500">No broker-assigned accounts, commission or payments for this selection.</p>}
          </div>
          <p className="mt-3 text-xs text-slate-500">
            {report.agencyOnlyEntries} ledger entr{report.agencyOnlyEntries === 1 ? 'y' : 'ies'} in this period belong to the agency only (carrier-level or unassigned policies) and are not shown.
            {report.legacyEntries ? ` ${report.legacyEntries} older entr${report.legacyEntries === 1 ? 'y has' : 'ies have'} no stored broker allocation; their share uses the policy’s current broker %.` : ''}
            {report.unattributedPastEntries ? ` ${report.unattributedPastEntries} past-policy entr${report.unattributedPastEntries === 1 ? 'y has' : 'ies have'} no broker attributed — attribute ${report.unattributedPastEntries === 1 ? 'it' : 'them'} in Statement Matching to include ${report.unattributedPastEntries === 1 ? 'it' : 'them'} here.` : ''}
            {' '}Voided payment records are excluded.
          </p>
        </Card>
      )}
    </div>
  );
}
