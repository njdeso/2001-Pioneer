import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brokerCommissionCsv, brokerCommissionReport, differenceStatus, type AdvanceForReport, type PolicyForReport } from '../src/brokerPay/commissionReport.ts';
import type { LegacyBrokerFn, ReportEntry } from '../src/reports/ledger.ts';

// Synthetic data only. B1 (50 %), B2 (40 % standard; P4 has a 60 % per-policy override stored on its entries).
const policies: PolicyForReport[] = [
  { id: 'P1', clientId: 'C1', brokerId: 'B1', status: 'active' },
  { id: 'P2', clientId: 'C1', brokerId: 'B1', status: 'active' },
  { id: 'P3', clientId: 'C2', brokerId: 'B1', status: 'active' }, // assigned, no activity
  { id: 'P4', clientId: 'C3', brokerId: 'B2', status: 'active' },
  { id: 'P5', clientId: 'C4', brokerId: 'UNASSIGNED', status: 'active' },
];
let n = 0;
const e = (o: Partial<ReportEntry>): ReportEntry => ({ id: `E${++n}`, amountCents: 0, statementPeriod: '2026-06', postingStatus: 'posted', ...o });
const a = (o: Partial<AdvanceForReport>): AdvanceForReport => ({ id: `A${++n}`, brokerId: 'B1', policyId: 'P1', clientId: 'C1', amountPaidCents: 0, paymentDate: '2026-06-05', termEffectiveDate: '2026-06-01', status: 'active', ...o });

const entries: ReportEntry[] = [
  e({ policyId: 'P1', clientId: 'C1', amountCents: 10000, brokerId: 'B1', brokerCents: 5000 }),
  e({ policyId: 'P2', clientId: 'C1', amountCents: 2000, brokerId: 'B1', brokerCents: 1000, statementPeriod: '2026-07' }),
  // reversed posting nets to zero
  e({ id: 'R0', policyId: 'P2', clientId: 'C1', amountCents: 3000, brokerId: 'B1', brokerCents: 1500, postingStatus: 'reversed' }),
  e({ policyId: 'P2', clientId: 'C1', amountCents: -3000, brokerId: 'B1', brokerCents: -1500, reversalOf: 'R0' }),
  e({ policyId: 'P4', clientId: 'C3', amountCents: 10000, brokerId: 'B2', brokerCents: 6000 }),
  e({ policyId: 'P5', clientId: 'C4', amountCents: 999, brokerId: 'UNASSIGNED', brokerCents: 0 }),
  e({ amountCents: 50000 }), // carrier-level bonus: agency only
  e({ policyId: 'P1', clientId: 'C1', amountCents: 777, postingStatus: 'pending' as never, brokerId: 'B1', brokerCents: 388 }), // not reportable
];
const advances: AdvanceForReport[] = [
  a({ amountPaidCents: 6000 }),
  a({ amountPaidCents: 9999, status: 'voided' }),
  a({ brokerId: 'B2', policyId: 'P4', clientId: 'C3', amountPaidCents: 4000, paymentDate: null, termEffectiveDate: '2026-08-01' }),
];

test('received, owed (stored allocation), actually paid and difference per broker and customer', () => {
  const r = brokerCommissionReport({ entries, advances, policies });
  assert.deepEqual(r.brokers.map((b) => b.brokerId), ['B1', 'B2']);
  const b1 = r.brokers[0];
  const c1 = b1.clients.find((c) => c.clientId === 'C1')!;
  assert.deepEqual([c1.receivedCents, c1.owedCents, c1.paidCents, c1.differenceCents], [12000, 6000, 6000, 0]);
  assert.equal(c1.assignedPolicies, 2);
  const c2 = b1.clients.find((c) => c.clientId === 'C2')!;
  assert.deepEqual([c2.receivedCents, c2.owedCents, c2.paidCents, c2.assignedPolicies], [0, 0, 0, 1]);
  const b2 = r.brokers[1];
  assert.deepEqual([b2.receivedCents, b2.owedCents, b2.paidCents, b2.differenceCents], [10000, 6000, 4000, -2000]);
  assert.equal(differenceStatus(b2.differenceCents), 'underpaid');
  assert.deepEqual([r.receivedCents, r.owedCents, r.paidCents, r.differenceCents], [22000, 12000, 10000, -2000]);
  assert.equal(r.agencyOnlyEntries, 2);
});

test('period filter: ledger by statement month, advances by payment (or term) month', () => {
  const r = brokerCommissionReport({ entries, advances, policies, range: { from: '2026-07', to: '2026-08' } });
  const b1 = r.brokers.find((b) => b.brokerId === 'B1')!;
  assert.deepEqual([b1.receivedCents, b1.owedCents, b1.paidCents], [2000, 1000, 0]);
  const b2 = r.brokers.find((b) => b.brokerId === 'B2')!;
  assert.deepEqual([b2.receivedCents, b2.paidCents], [0, 4000]);
});

test('broker filter and legacy entries without a stored allocation', () => {
  const legacy: LegacyBrokerFn = (x) => (x.policyId === 'P1' ? { brokerId: 'B1', shareBps: 5000 } : null);
  const r = brokerCommissionReport({ entries: [e({ policyId: 'P1', clientId: 'C1', amountCents: 1001 })], advances, policies, legacyBroker: legacy, brokerId: 'B1' });
  assert.deepEqual(r.brokers.map((b) => b.brokerId), ['B1']);
  const c1 = r.brokers[0].clients.find((c) => c.clientId === 'C1')!;
  assert.deepEqual([c1.receivedCents, c1.owedCents, c1.paidCents], [1001, 500, 6000]); // 500.5 → 500 half-even
  assert.equal(r.legacyEntries, 1);
});

test('CSV has customer rows, broker subtotal and grand total', () => {
  const r = brokerCommissionReport({ entries, advances, policies });
  const csv = brokerCommissionCsv(r, { brokerName: (id) => `Broker ${id}`, clientName: (id) => `=Client ${id}`, policyNumber: (id) => id }, { policyRows: true });
  const lines = csv.trim().split('\r\n');
  assert.match(lines[0], /broker,customer,row_type/);
  assert.ok(lines.some((l) => l.startsWith("Broker B2,'=Client C3,customer,,1,100.00,60.00,40.00,-20.00,Broker is owed")));
  assert.ok(lines.some((l) => l.startsWith('Broker B2,,broker_total')));
  assert.ok(lines.at(-1)!.startsWith(',,grand_total,,4,220.00,120.00,100.00,-20.00'));
});
