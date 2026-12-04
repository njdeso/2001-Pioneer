import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { money, pdfSafe } from '../buyout/render.js';
import { formatMonth } from '../period.js';
import type { ReviewerStatement, ReviewerStatementDetail } from './reviewerViews.js';

/**
 * One printable PDF of many commission statements, for the reviewer portal's bulk print.
 * Imported on demand via '@asm/shared/statement-bundle' (pdf-lib is not in the main bundle).
 *
 *   cover + index  →  for each statement: [separator page]  →  the carrier's original pages, unchanged
 *
 * The carrier's PDF pages are copied as they are: nothing is drawn on them. Statements whose original is a
 * workbook (Excel / CSV) are printed from the statement's lines as read, and labelled so. Statements that
 * cannot be included (no stored original, a protected or unreadable PDF) are listed on the index with the
 * reason, never silently dropped. Contains only what the reviewer portal already shows.
 */

export type BundleSource =
  | { kind: 'pdf'; bytes: Uint8Array }
  /** A spreadsheet original, printed from the statement's lines (the reviewer statement detail). */
  | { kind: 'lines'; detail: ReviewerStatementDetail }
  | { kind: 'missing'; reason: string };

export interface BundleItem { statement: ReviewerStatement; source: BundleSource }

export interface BundleOptions {
  agencyName: string;
  /** e.g. "Travelers" or "All carriers". */
  scope: string;
  /** e.g. "Jan 2025 – Dec 2025" or "All months". */
  periodLabel: string;
  preparedFor: string;
  /** ISO timestamp. */
  generatedAt: string;
  /** A slip sheet before each statement (easier to separate a printed stack). */
  separators: boolean;
}

export interface BundleResult {
  bytes: Uint8Array;
  pages: number;
  /** Statements in the PDF (originals + printed from lines). */
  included: number;
  printedFromLines: number;
  notIncluded: { statement: ReviewerStatement; reason: string }[];
}

// ---------------------------------------------------------------- layout constants

const PW = 612, PH = 792; // US Letter portrait (cover, separators)
const LW = 792, LH = 612; // US Letter landscape (statement lines)
const M = 40;
const ROW = 14;
const INK = rgb(0.1, 0.12, 0.16), MUTED = rgb(0.4, 0.43, 0.48), RULE = rgb(0.82, 0.84, 0.87), WARN = rgb(0.6, 0.25, 0.05);
/** Index rows on the first cover page (below the title block) and on each following page. */
export const COVER_FIRST_ROWS = 34;
export const COVER_NEXT_ROWS = 48;
/** Table rows on each page of a statement printed from its lines. */
export const LINES_ROWS_PER_PAGE = 32;

type CoverRow = { kind: 'head'; text: string } | { kind: 'item'; n: number; st: ReviewerStatement; page: number | null; note: string } | { kind: 'missing'; st: ReviewerStatement; reason: string };

export function coverPageCount(rows: number): number {
  return rows <= COVER_FIRST_ROWS ? 1 : 1 + Math.ceil((rows - COVER_FIRST_ROWS) / COVER_NEXT_ROWS);
}

function linesRows(d: ReviewerStatementDetail): number {
  return d.lines.length + (d.adjustments.length ? d.adjustments.length + 1 : 0) + 1; // + totals row
}
export function linesPageCount(d: ReviewerStatementDetail): number {
  return Math.max(1, Math.ceil(linesRows(d) / LINES_ROWS_PER_PAGE));
}

const monthOf = (st: ReviewerStatement) => (st.statementMonth ? formatMonth(st.statementMonth) : 'Undated');
const cents = (c: number | null | undefined) => (c === null || c === undefined ? '—' : money(c));

function fit(s: string, f: PDFFont, size: number, width: number): string {
  let t = pdfSafe(s);
  if (f.widthOfTextAtSize(t, size) <= width) return t;
  while (t.length > 1 && f.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1);
  return `${t}...`;
}

class Writer {
  constructor(public doc: PDFDocument, public font: PDFFont, public bold: PDFFont, private footer: string) {}
  text(page: PDFPage, s: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; width?: number; right?: boolean } = {}) {
    const size = o.size ?? 9, f = o.bold ? this.bold : this.font;
    const t = o.width ? fit(s, f, size, o.width) : pdfSafe(s);
    const dx = o.right && o.width ? o.width - f.widthOfTextAtSize(t, size) : 0;
    page.drawText(t, { x: x + dx, y, size, font: f, color: o.color ?? INK });
  }
  rule(page: PDFPage, y: number, w: number) { page.drawLine({ start: { x: M, y }, end: { x: w - M, y }, thickness: 0.5, color: RULE }); }
  foot(page: PDFPage, pageNo: number, total: number) {
    const { width } = page.getSize();
    this.text(page, this.footer, M, 22, { size: 7, color: MUTED, width: width - 2 * M - 90 });
    this.text(page, `Page ${pageNo} of ${total}`, width - M - 80, 22, { size: 7, color: MUTED, width: 80, right: true });
  }
}

export async function buildStatementBundle(items: BundleItem[], o: BundleOptions): Promise<BundleResult> {
  // 1. Load every PDF first: page counts decide the index, and an unreadable file is listed, not dropped.
  type Ready = { item: BundleItem; pdf?: PDFDocument; pages: number };
  const ready: Ready[] = [];
  const notIncluded: BundleResult['notIncluded'] = [];
  for (const item of items) {
    const src = item.source;
    if (src.kind === 'missing') { notIncluded.push({ statement: item.statement, reason: src.reason }); continue; }
    if (src.kind === 'lines') { ready.push({ item, pages: linesPageCount(src.detail) }); continue; }
    try {
      const pdf = await PDFDocument.load(src.bytes, { updateMetadata: false });
      const pages = pdf.getPageCount();
      if (!pages) { notIncluded.push({ statement: item.statement, reason: 'The original PDF has no pages.' }); continue; }
      ready.push({ item, pdf, pages });
    } catch (err) {
      const encrypted = /encrypt/i.test(String((err as Error)?.message ?? err));
      notIncluded.push({ statement: item.statement, reason: encrypted ? 'Password-protected PDF - use Download original.' : 'Unreadable PDF - use Download original.' });
    }
  }

  // 2. Page numbers.
  const rowsCount = ready.length + (notIncluded.length ? notIncluded.length + 1 : 0) + (ready.length ? 0 : 1);
  const coverPages = coverPageCount(rowsCount);
  let next = coverPages + 1;
  const starts: number[] = [];
  for (const r of ready) {
    if (o.separators) next += 1;
    starts.push(next);
    next += r.pages;
  }
  const total = next - 1;

  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(`Commission statements - ${o.scope} - ${o.periodLabel}`));
  doc.setProducer('Agency Sale Manager'); doc.setCreator('Agency Sale Manager');
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold),
    `${o.agencyName} · Commission statements · ${o.scope} · ${o.periodLabel} · Confidential — prepared for ${o.preparedFor}`);
  let pageNo = 0;

  // 3. Cover and index.
  const rows: CoverRow[] = ready.map((r, i) => ({
    kind: 'item', n: i + 1, st: r.item.statement, page: starts[i],
    note: r.item.source.kind === 'lines' ? `lines (${(r.item.statement.fileType ?? 'xlsx').toUpperCase()})` : `${r.pages} pg`,
  }));
  if (!ready.length) rows.push({ kind: 'head', text: 'No statement could be included.' });
  if (notIncluded.length) {
    rows.push({ kind: 'head', text: `Not included in this PDF (${notIncluded.length})` });
    for (const x of notIncluded) rows.push({ kind: 'missing', st: x.statement, reason: x.reason });
  }
  const COLS = { n: M, month: M + 22, payer: M + 82, status: M + 236, total: M + 332, posted: M + 402, page: M + 466 };
  let y = 0;
  let page!: PDFPage;
  const header = () => {
    w.text(page, '#', COLS.n, y, { size: 7.5, bold: true, color: MUTED });
    w.text(page, 'Month', COLS.month, y, { size: 7.5, bold: true, color: MUTED });
    w.text(page, 'Carrier / wholesaler', COLS.payer, y, { size: 7.5, bold: true, color: MUTED });
    w.text(page, 'Status', COLS.status, y, { size: 7.5, bold: true, color: MUTED });
    w.text(page, 'Carrier total', COLS.total, y, { size: 7.5, bold: true, color: MUTED, width: 66, right: true });
    w.text(page, 'Posted', COLS.posted, y, { size: 7.5, bold: true, color: MUTED, width: 58, right: true });
    w.text(page, 'Page', COLS.page, y, { size: 7.5, bold: true, color: MUTED, width: PW - M - COLS.page });
    y -= 4; w.rule(page, y, PW); y -= ROW - 4;
  };
  let used = 0, cap = 0;
  const newCover = (first: boolean) => {
    page = doc.addPage([PW, PH]); pageNo += 1;
    y = PH - M - 10;
    if (first) {
      w.text(page, o.agencyName, M, y, { size: 10, color: MUTED }); y -= 24;
      w.text(page, 'Commission statements', M, y, { size: 20, bold: true }); y -= 22;
      w.text(page, `${o.scope} · ${o.periodLabel}`, M, y, { size: 12 }); y -= 16;
      w.text(page, `Prepared for ${o.preparedFor} · generated ${o.generatedAt.slice(0, 16).replace('T', ' ')} UTC`, M, y, { size: 8.5, color: MUTED }); y -= 13;
      const printed = ready.filter((r) => r.item.source.kind === 'lines').length;
      w.text(page, `${ready.length} statement${ready.length === 1 ? '' : 's'} · ${total} pages${notIncluded.length ? ` · ${notIncluded.length} not included (listed below)` : ''}`, M, y, { size: 8.5, color: MUTED }); y -= 13;
      w.text(page, 'Carrier PDFs are reproduced unchanged. Only Posted statements are in the commission totals.', M, y, { size: 8.5, color: MUTED }); y -= 13;
      if (printed) { w.text(page, `${printed} spreadsheet statement${printed === 1 ? ' is' : 's are'} printed from the lines as read; the original workbook is available with Download original.`, M, y, { size: 8.5, color: MUTED }); y -= 13; }
      y -= 10;
      cap = COVER_FIRST_ROWS;
    } else {
      w.text(page, 'Index (continued)', M, y, { size: 11, bold: true }); y -= 22;
      cap = COVER_NEXT_ROWS;
    }
    used = 0;
    header();
  };
  newCover(true);
  for (const r of rows) {
    if (used >= cap) newCover(false);
    if (r.kind === 'head') {
      w.text(page, r.text, M, y, { size: 9, bold: true, color: r.text.startsWith('Not') ? WARN : INK });
    } else if (r.kind === 'item') {
      w.text(page, String(r.n), COLS.n, y, { size: 8.5 });
      w.text(page, monthOf(r.st), COLS.month, y, { size: 8.5, width: 58 });
      w.text(page, r.st.payer, COLS.payer, y, { size: 8.5, width: 150 });
      w.text(page, r.st.statusLabel, COLS.status, y, { size: 8.5, width: 92 });
      w.text(page, cents(r.st.carrierTotalCents), COLS.total, y, { size: 8.5, width: 66, right: true });
      w.text(page, cents(r.st.postedCents), COLS.posted, y, { size: 8.5, width: 58, right: true });
      w.text(page, `${r.page}  ·  ${r.note}`, COLS.page, y, { size: 7.5, color: MUTED, width: PW - M - COLS.page });
    } else {
      w.text(page, `${monthOf(r.st)} · ${r.st.payer} · ${r.st.statusLabel}`, COLS.month, y, { size: 8.5, width: 230 });
      w.text(page, r.reason, COLS.month + 236, y, { size: 7.5, color: WARN, width: PW - M - COLS.month - 236 });
    }
    y -= ROW; used += 1;
  }
  const coverPagesDrawn = pageNo;
  if (coverPagesDrawn !== coverPages) throw new Error(`cover layout mismatch (${coverPagesDrawn} vs ${coverPages})`);

  // 4. Statements.
  let printedFromLines = 0;
  for (let i = 0; i < ready.length; i++) {
    const r = ready[i];
    const st = r.item.statement;
    if (o.separators) {
      const sp = doc.addPage([PW, PH]); pageNo += 1;
      let sy = PH / 2 + 80;
      w.text(sp, `Statement ${i + 1} of ${ready.length}`, M, sy, { size: 10, color: MUTED }); sy -= 30;
      w.text(sp, st.payer, M, sy, { size: 22, bold: true, width: PW - 2 * M }); sy -= 26;
      w.text(sp, `${monthOf(st)}${st.statementDate ? ` · dated ${st.statementDate}` : ''}`, M, sy, { size: 13 }); sy -= 24;
      w.text(sp, `Status: ${st.statusLabel}`, M, sy, { size: 10 }); sy -= 15;
      w.text(sp, `Carrier printed total: ${cents(st.carrierTotalCents)}    Posted: ${cents(st.postedCents)}`, M, sy, { size: 10 }); sy -= 15;
      w.text(sp, r.item.source.kind === 'lines'
        ? `Original is a ${(st.fileType ?? 'spreadsheet').toUpperCase()} workbook: printed from the lines as read (${r.pages} page${r.pages === 1 ? '' : 's'}).`
        : `Carrier's original document follows, unchanged (${r.pages} page${r.pages === 1 ? '' : 's'}, starting page ${starts[i]}).`, M, sy, { size: 9, color: MUTED });
      w.foot(sp, pageNo, total);
    }
    if (r.pdf) {
      const copied = await doc.copyPages(r.pdf, r.pdf.getPageIndices());
      for (const p of copied) { doc.addPage(p); pageNo += 1; }
    } else if (r.item.source.kind === 'lines') {
      pageNo = drawLines(w, r.item.source.detail, pageNo, total);
      printedFromLines += 1;
    }
  }
  if (pageNo !== total) throw new Error(`page count mismatch (${pageNo} vs ${total})`);
  // Footers on the cover pages (drawn last so they show the final total).
  doc.getPages().slice(0, coverPages).forEach((p, i) => w.foot(p, i + 1, total));

  return { bytes: await doc.save(), pages: total, included: ready.length, printedFromLines, notIncluded };
}

function drawLines(w: Writer, d: ReviewerStatementDetail, pageNo: number, total: number): number {
  const st = d.statement;
  const C = [
    { h: 'Line', x: M, w: 24, r: true }, { h: 'Insured (as printed)', x: M + 30, w: 160 }, { h: 'Policy', x: M + 196, w: 90 },
    { h: 'Transaction', x: M + 292, w: 66 }, { h: 'Effective', x: M + 362, w: 54 }, { h: 'Prem. for comm.', x: M + 420, w: 66, r: true },
    { h: 'Txn premium', x: M + 492, w: 62, r: true }, { h: 'Rate', x: M + 560, w: 34, r: true }, { h: 'Commission', x: M + 600, w: 62, r: true },
    { h: 'Fee', x: M + 666, w: 46, r: true },
  ];
  type Row = string[] | { label: string; amount: string; bold?: boolean };
  const rows: Row[] = d.lines.map((l) => [
    String(l.lineNo), l.insured || '—', l.policyNumber || '—', l.transactionCode || l.transactionType, l.effectiveDate ?? '—',
    cents(l.premiumForCommissionCents), cents(l.transactionPremiumCents), l.rateBps === null ? '—' : `${(l.rateBps / 100).toFixed(2)}%`,
    cents(l.commissionCents), cents(l.feeCents),
  ]);
  if (d.adjustments.length) {
    rows.push({ label: 'Adjustments', amount: '', bold: true });
    for (const a of d.adjustments) rows.push({ label: `${a.label} (${a.kind})`, amount: cents(a.amountCents) });
  }
  rows.push({ label: `Totals: ${d.totals.lines} lines · commission ${cents(d.totals.commissionCents)} · adjustments ${cents(d.totals.adjustmentsCents)} · carrier printed total ${cents(d.carrierPrinted.statementTotalCents)}`, amount: '', bold: true });
  const pages = linesPageCount(d);
  for (let p = 0; p < pages; p++) {
    const page = w.doc.addPage([LW, LH]); pageNo += 1;
    let y = LH - M;
    w.text(page, `${st.payer} — ${monthOf(st)}${st.statementDate ? ` (dated ${st.statementDate})` : ''}`, M, y, { size: 12, bold: true, width: LW - 2 * M }); y -= 14;
    w.text(page, `Printed from the lines as read from the carrier's ${(st.fileType ?? 'spreadsheet').toUpperCase()} statement — the original workbook is available with Download original. Status: ${st.statusLabel}.${pages > 1 ? ` Part ${p + 1} of ${pages}.` : ''}`, M, y, { size: 7.5, color: MUTED, width: LW - 2 * M }); y -= 18;
    for (const c of C) w.text(page, c.h, c.x, y, { size: 7, bold: true, color: MUTED, width: c.w, right: c.r });
    y -= 4; w.rule(page, y, LW); y -= ROW - 4;
    for (const row of rows.slice(p * LINES_ROWS_PER_PAGE, (p + 1) * LINES_ROWS_PER_PAGE)) {
      if (Array.isArray(row)) C.forEach((c, i) => w.text(page, row[i], c.x, y, { size: 7.5, width: c.w, right: c.r }));
      else {
        w.text(page, row.label, M, y, { size: 7.5, bold: row.bold, width: 600 });
        if (row.amount) w.text(page, row.amount, C[8].x, y, { size: 7.5, width: C[8].w, right: true });
      }
      y -= ROW;
    }
    w.foot(page, pageNo, total);
  }
  return pageNo;
}
