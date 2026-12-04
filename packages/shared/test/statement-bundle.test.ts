import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { bundleDownloadName, bundleSelection, carrierCoverage, monthsBetween, periodLabel, rollingTwelvePeriod } from '../src/external/statementBundleSelect.ts';
import { buildStatementBundle, COVER_FIRST_ROWS, coverPageCount, linesPageCount, LINES_ROWS_PER_PAGE, type BundleItem } from '../src/external/statementBundle.ts';
import type { ReviewerStatement, ReviewerStatementDetail } from '../src/external/reviewerViews.ts';

/**
 * Bulk printing of commission statements (reviewer portal): selection by carrier and rolling 12 months,
 * month coverage per carrier, and the combined PDF (index, separators, carrier pages unchanged,
 * spreadsheet statements printed from lines, unreadable files listed — never dropped). Synthetic data only.
 */

let seq = 0;
const st = (o: Partial<ReviewerStatement>): ReviewerStatement => ({
  id: `s${++seq}`, payer: 'Travelers', statementMonth: '2025-06', statementDate: null, status: 'posted', statusLabel: 'Posted',
  carrierTotalCents: 10000, extractedCents: 10000, postedCents: 10000, reconciled: true, checks: [], hasOriginal: true, fileType: 'pdf', ...o,
});

async function pdf(pages: number, label: string): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) d.addPage([612, 792]).drawText(`${label} page ${i + 1}`, { x: 50, y: 700, size: 12, font: f });
  return d.save();
}

const detail = (s: ReviewerStatement, lines: number): ReviewerStatementDetail => ({
  statement: s,
  carrierPrinted: { commissionCents: 500, statementTotalCents: 450, premiumForCommissionCents: null, transactionPremiumCents: null, feeCents: null, paymentReceivedCents: null },
  lines: Array.from({ length: lines }, (_, i) => ({
    lineNo: i + 1, page: 1, insured: `Synthetic Insured ${i + 1}`, policyNumber: `POL-${i}`, transactionCode: 'NEW', transactionType: 'new_business', effectiveDate: '2025-06-01',
    premiumForCommissionCents: 100000, transactionPremiumCents: 100000, rateBps: 1000, commissionCents: 10000, termCommissionCents: null, feeCents: null, paymentReceivedCents: null,
    matchedPolicyNumber: null, matchedClient: null, matched: false,
  })),
  adjustments: [{ label: 'MVR charges', kind: 'MVR / CLUE charge', amountCents: -50 }],
  totals: { lines, commissionCents: 10000 * lines, adjustmentsCents: -50, premiumForCommissionCents: 0, transactionPremiumCents: 0, feeCents: 0 },
});

test('rolling 12 = the snapshot window when set, else the 12 complete months before today', () => {
  assert.deepEqual(rollingTwelvePeriod({ snapshotStartMonth: '2024-11', snapshotMonths: 12 }, '2026-12-03'), { from: '2024-11', to: '2025-10' });
  assert.deepEqual(rollingTwelvePeriod({ snapshotStartMonth: null, snapshotMonths: 12 }, '2026-12-03'), { from: '2025-12', to: '2026-11' });
  assert.deepEqual(rollingTwelvePeriod(null, '2026-01-15'), { from: '2025-01', to: '2025-12' });
  assert.equal(monthsBetween({ from: '2025-01', to: '2025-12' }), 12);
  assert.equal(periodLabel({ from: '2025-01', to: '2025-12' }), 'Jan 2025 – Dec 2025');
  assert.equal(periodLabel(null), 'All months');
});

test('selection: one carrier, rolling 12 months, posted only; carrier then month order; both monthly statements kept', () => {
  const rows = [
    st({ payer: 'Utica', statementMonth: '2025-03' }),
    st({ payer: 'Travelers', statementMonth: '2025-05', statementDate: '2025-05-20' }),
    st({ payer: 'Travelers', statementMonth: '2025-05', statementDate: '2025-05-10' }), // Personal + Commercial in one month
    st({ payer: 'Travelers', statementMonth: '2024-12' }), // before the period
    st({ payer: 'Travelers', statementMonth: null }), // undated
    st({ payer: 'Travelers', statementMonth: '2025-02', status: 'disputed', statusLabel: 'Disputed', postedCents: 0 }),
  ];
  const period = { from: '2025-01', to: '2025-12' };
  const trav = bundleSelection(rows, { payer: 'Travelers', period, postedOnly: false });
  assert.deepEqual(trav.map((r) => [r.statementMonth, r.statementDate]), [['2025-02', null], ['2025-05', '2025-05-10'], ['2025-05', '2025-05-20']]);
  assert.equal(bundleSelection(rows, { payer: 'Travelers', period, postedOnly: true }).length, 2);
  const all = bundleSelection(rows, { payer: null, period: null, postedOnly: false });
  assert.equal(all.length, 6);
  assert.deepEqual(all.map((r) => r.payer), ['Travelers', 'Travelers', 'Travelers', 'Travelers', 'Travelers', 'Utica']);
  assert.equal(all[4].statementMonth, null, 'undated statements print last within the carrier');
});

test('coverage per carrier lists the months of the period with no statement', () => {
  const rows = [st({ payer: 'Utica', statementMonth: '2025-01' }), st({ payer: 'Utica', statementMonth: '2025-01' }), st({ payer: 'Utica', statementMonth: '2025-03', hasOriginal: false })];
  const [u] = carrierCoverage(rows, { period: { from: '2025-01', to: '2025-04' }, postedOnly: false });
  assert.equal(u.statements, 3);
  assert.equal(u.withOriginal, 2);
  assert.equal(u.monthsCovered, 2);
  assert.deepEqual(u.missingMonths, ['2025-02', '2025-04']);
  assert.deepEqual(carrierCoverage(rows, { period: null, postedOnly: false })[0].missingMonths, []);
});

test('download name is neutral and file-system safe', () => {
  assert.equal(bundleDownloadName('Travelers / CL', { from: '2025-01', to: '2025-12' }, '2026-12-03'), 'Commission statements Travelers CL 2025-01 to 2025-12 2026-12-03.pdf');
  assert.equal(bundleDownloadName(null, null, '2026-12-03'), 'Commission statements all carriers all months 2026-12-03.pdf');
});

test('combined PDF: index, separators, carrier pages copied unchanged, spreadsheet printed from lines, unreadable listed', async () => {
  const a = st({ statementMonth: '2025-01' });
  const b = st({ statementMonth: '2025-02' });
  const x = st({ payer: 'Utica', statementMonth: '2025-02', fileType: 'xlsx' });
  const bad = st({ payer: 'Utica', statementMonth: '2025-03' });
  const none = st({ payer: 'Utica', statementMonth: '2025-04', hasOriginal: false });
  const items: BundleItem[] = [
    { statement: a, source: { kind: 'pdf', bytes: await pdf(2, 'A') } },
    { statement: b, source: { kind: 'pdf', bytes: await pdf(3, 'B') } },
    { statement: x, source: { kind: 'lines', detail: detail(x, 40) } },
    { statement: bad, source: { kind: 'pdf', bytes: new TextEncoder().encode('not a pdf at all') } },
    { statement: none, source: { kind: 'missing', reason: 'Original not stored.' } },
  ];
  const r = await buildStatementBundle(items, { agencyName: 'Synthetic Agency', scope: 'All carriers', periodLabel: 'Jan 2025 – Dec 2025', preparedFor: 'Independent Due Diligence Company', generatedAt: '2026-12-03T12:00:00.000Z', separators: true });
  const linesPages = linesPageCount(detail(x, 40));
  assert.equal(linesPages, Math.ceil((40 + 2 + 1) / LINES_ROWS_PER_PAGE));
  // cover (1) + 3 separators + 2 + 3 + lines pages
  assert.equal(r.pages, 1 + 3 + 2 + 3 + linesPages);
  assert.equal(r.included, 3);
  assert.equal(r.printedFromLines, 1);
  assert.deepEqual(r.notIncluded.map((n) => n.statement.id), [bad.id, none.id]);
  assert.match(r.notIncluded[0].reason, /Unreadable PDF/);
  const out = await PDFDocument.load(r.bytes);
  assert.equal(out.getPageCount(), r.pages);
  // The carrier pages keep their size; the lines printout is landscape.
  assert.deepEqual(out.getPage(2).getSize(), { width: 612, height: 792 });
  assert.deepEqual(out.getPage(r.pages - 1).getSize(), { width: 792, height: 612 });
});

test('without separators, and an index longer than one page', async () => {
  const items: BundleItem[] = [];
  for (let i = 0; i < COVER_FIRST_ROWS + 5; i++) items.push({ statement: st({ payer: `Carrier ${String(i).padStart(2, '0')}` }), source: { kind: 'pdf', bytes: await pdf(1, `C${i}`) } });
  const r = await buildStatementBundle(items, { agencyName: 'A', scope: 'All carriers', periodLabel: 'All months', preparedFor: 'Pioneer Bank', generatedAt: '2026-12-03T00:00:00Z', separators: false });
  assert.equal(coverPageCount(items.length), 2);
  assert.equal(r.pages, 2 + items.length);
  assert.equal((await PDFDocument.load(r.bytes)).getPageCount(), r.pages);
});

test('nothing printable still produces an index that says so', async () => {
  const s = st({ hasOriginal: false });
  const r = await buildStatementBundle([{ statement: s, source: { kind: 'missing', reason: 'Original not stored.' } }], { agencyName: 'A', scope: 'Travelers', periodLabel: 'All months', preparedFor: 'Pioneer Bank', generatedAt: '2026-12-03T00:00:00Z', separators: true });
  assert.equal(r.pages, 1);
  assert.equal(r.included, 0);
  assert.equal(r.notIncluded.length, 1);
});
