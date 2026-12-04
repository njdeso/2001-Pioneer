import { createHash } from 'node:crypto';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { originalFileAccess, originalFileDisposition, statementRename } from '@asm/shared';
import { defineSecret } from 'firebase-functions/params';
import { getStorage } from 'firebase-admin/storage';
import type { DocumentData, DocumentReference, WriteBatch } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  type AiValueCorrection,
  DEFAULT_AI_MODEL, AI_PROMPT_VERSION, DETAILED_STATEMENT_READER, TRAVELERS_PL_PARSER, applyUticaDirectBillRules, extractWithClaude, isUticaDirectBill, readDetailedStatement, isTravelersPlStatement, normalizeName, sniffError, sniffSpreadsheet,
  parseCsv, parseTravelersPl, reconcileStatement, suggestPayerFromFileName, tableToText,
  MANUAL_METHOD, manualDraftToStatement, manualEditBlocker, manualLineChanges, validateManualDraft,
  type PayerSuggestion, type ReconciliationResult,
  type ExtractedStatement, type ExtractionMethod,
  type DupLine,
} from '@asm/shared';
import { audit, db, FieldValue, idParam, meta, parse, requireRole, type Actor } from '../lib/core.js';
import { duplicateFindings } from '../lib/duplicates.js';
import { recordAiCorrections, replaceLines } from '../lib/statementLines.js';

/**
 * Stage 3A — statement upload, extraction and reconciliation.
 * Nothing here posts commission or touches the ledger, clients or policies.
 *
 *   registerStatementUpload → browser uploads to incoming/{uid}/{statementId}/… →
 *   processStatement (verify file, preserve original, extract, validate, reconcile, store lines)
 */

export const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
/** processStatement runs for at most 540 s; a run older than this is treated as abandoned. */
const STALE_PROCESSING_MS = 12 * 60 * 1000;
const MAX_BYTES = 20 * 1024 * 1024;
/** Rows (incl. sheet markers) the statement reader receives from one spreadsheet; more is refused, never truncated. */
const TABLE_MAX_ROWS = 3000;
const FILE_TYPES = { pdf: 'pdf', xlsx: 'xlsx', xlsm: 'xlsx', csv: 'csv' } as const;
type FileType = 'pdf' | 'xlsx' | 'csv';

const registerInput = z.object({
  fileName: z.string().trim().min(1).max(200),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(1).max(MAX_BYTES),
});

function fileTypeOf(name: string): FileType | null {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return (FILE_TYPES as Record<string, FileType>)[ext] ?? null;
}

function safeName(name: string): string {
  return name.replace(/[^\w.\- ()&]/g, '_').slice(0, 120);
}

/** Step 1: reserve the file fingerprint and hand back a one-time upload path. */
export const registerStatementUpload = onCall(async (req) => {
  const actor = requireRole(req);
  const input = parse(registerInput, req.data);
  const type = fileTypeOf(input.fileName);
  if (!type) throw new HttpsError('invalid-argument', 'Upload a PDF, Excel (.xlsx) or CSV statement.');

  const result = await db.runTransaction(async (tx) => {
    const keyRef = db.collection('statementKeys').doc(input.sha256);
    const key = await tx.get(keyRef);
    if (key.exists) {
      const existingId = key.get('statementId') as string;
      const existingRef = db.collection('statements').doc(existingId);
      const existing = await tx.get(existingRef);
      // An earlier upload of this exact file was registered but the file never reached
      // Storage (e.g. the upload was interrupted or blocked by Storage permissions).
      // Let the same file be uploaded into that same statement record instead of
      // reporting a duplicate. Nothing else in the record is changed.
      const neverStored = existing.exists && !existing.get('originalPath')
        && (existing.get('status') === 'awaiting_upload'
          || (existing.get('status') === 'extraction_failed' && ['not_uploaded', 'file_mismatch', 'wrong_type'].includes(String(existing.get('failure.code') ?? ''))));
      if (neverStored) {
        const uploadPath = `incoming/${actor.uid}/${existingId}/upload.${type}`;
        tx.update(existingRef, { status: 'awaiting_upload', uploadPath, fileName: safeName(input.fileName), fileType: type, size: input.size, failure: null, ...meta(actor, false) });
        audit(tx, actor, { action: 'resume_upload', entityType: 'statement', entityId: existingId, summary: 'Resumed an upload that never reached storage' });
        return { duplicate: false as const, resumed: true as const, statementId: existingId, uploadPath };
      }
      return { duplicate: true as const, statementId: existingId };
    }
    const ref = db.collection('statements').doc();
    const uploadPath = `incoming/${actor.uid}/${ref.id}/upload.${type}`;
    tx.set(keyRef, { statementId: ref.id, at: FieldValue.serverTimestamp() });
    tx.set(ref, {
      status: 'awaiting_upload',
      fileName: safeName(input.fileName),
      fileType: type,
      size: input.size,
      sha256: input.sha256,
      uploadPath,
      originalPath: null,
      postedCents: 0,
      ...meta(actor, true),
    });
    audit(tx, actor, { action: 'register_upload', entityType: 'statement', entityId: ref.id, summary: `Registered statement upload (${type})` });
    return { duplicate: false as const, statementId: ref.id, uploadPath };
  });
  // A resumed upload goes to a create-only Storage path; clear any partial object left there
  // by the interrupted attempt so the browser's upload is not refused as an overwrite.
  if ('resumed' in result && result.resumed) {
    await getStorage().bucket().file(result.uploadPath).delete({ ignoreNotFound: true });
  }
  return result;
});

function magicOk(type: FileType, buf: Buffer): boolean {
  if (type === 'pdf') return buf.subarray(0, 5).toString('latin1') === '%PDF-';
  if (type === 'xlsx') return buf[0] === 0x50 && buf[1] === 0x4b; // zip container
  // CSV: must be text (no NUL bytes in the first 4 KB)
  return !buf.subarray(0, 4096).includes(0);
}

interface RunOutcome {
  statement: ExtractedStatement | null;
  method: ExtractionMethod | null;
  model: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  attempts: number;
  failure: FailureInfo | null;
  /** AI-extracted figures corrected by a carrier reading rule (permanent audit log). */
  corrections?: AiValueCorrection[];
}

/** Stored on the statement and the extraction run so the real cause is visible later. */
interface FailureInfo {
  code: string;
  message: string;
  /** Technical detail (parser message, sheet list …) shown under the message for support. */
  detail?: string;
  httpStatus?: number;
  errorType?: string | null;
  apiMessage?: string | null;
  requestId?: string | null;
}

async function reserveAiCall(limit: number): Promise<void> {
  const month = new Date().toISOString().slice(0, 7);
  await db.runTransaction(async (tx) => {
    const ref = db.collection('aiUsage').doc(month);
    const snap = await tx.get(ref);
    const calls = (snap.get('calls') as number | undefined) ?? 0;
    if (calls >= limit) {
      throw new HttpsError('resource-exhausted', `The monthly AI limit (${limit} statements) has been reached. Raise it in Settings to continue.`);
    }
    tx.set(ref, { calls: calls + 1, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
}

async function recordAiUsage(usage: { inputTokens: number; outputTokens: number } | null): Promise<void> {
  if (!usage) return;
  const month = new Date().toISOString().slice(0, 7);
  await db.collection('aiUsage').doc(month).set({
    inputTokens: FieldValue.increment(usage.inputTokens),
    outputTokens: FieldValue.increment(usage.outputTokens),
  }, { merge: true });
}

async function extract(buf: Buffer, type: FileType, fileName: string, force: 'auto' | 'ai'): Promise<RunOutcome> {
  const settings = (await db.collection('settings').doc('app').get()).data() ?? {};
  const aiEnabled = settings.aiEnabled === true;
  const model = typeof settings.aiModel === 'string' && settings.aiModel ? settings.aiModel : DEFAULT_AI_MODEL;
  const limit = typeof settings.aiMonthlyCallLimit === 'number' ? settings.aiMonthlyCallLimit : 100;
  const none: RunOutcome = { statement: null, method: null, model: null, usage: null, attempts: 0, failure: null };

  let aiInput: Parameters<typeof extractWithClaude>[0]['input'];
  if (type === 'pdf') {
    const { pdfToTextLines } = await import('@asm/shared/pdf');
    let text: Awaited<ReturnType<typeof pdfToTextLines>>;
    try {
      text = await pdfToTextLines(new Uint8Array(buf));
    } catch {
      return { ...none, failure: { code: 'pdf_unreadable', message: 'The PDF could not be opened (damaged, encrypted, or over the page limit).' } };
    }
    if (force === 'auto' && text.hasText && isTravelersPlStatement(text.pages)) {
      return { ...none, statement: parseTravelersPl(text.pages), method: TRAVELERS_PL_PARSER };
    }
    // Scanned / rotated statements: the PDF is sent exactly as stored (never rotated or rewritten); the reader
    // is told from the page geometry that pages are images and which ones are rotated or landscape.
    const scan = { imageOnly: !text.hasText, layout: text.layout ?? [] };
    if (scan.imageOnly || scan.layout.some((l) => l.rotate !== 0 || l.landscape)) {
      logger.info('PDF layout', { fileName, imageOnly: scan.imageOnly, rotated: scan.layout.filter((l) => l.rotate !== 0).map((l) => l.page), landscape: scan.layout.filter((l) => l.landscape).map((l) => l.page) });
    }
    aiInput = { kind: 'pdf', base64: buf.toString('base64'), pageCount: text.pageCount, scan };
  } else {
    let rows: string[][];
    let sheets: { name: string; rows: string[][] }[] = [];
    try {
      if (type === 'csv') rows = parseCsv(new TextDecoder('utf-8').decode(buf));
      else {
        const { readXlsxDetailed } = await import('@asm/shared/excel');
        const r = await readXlsxDetailed(new Uint8Array(buf));
        // Which reader succeeded, and why exceljs did not (if it did not): no document content is logged.
        logger.info('Spreadsheet read', { fileName, reader: r.reader, exceljsError: r.exceljsError, sheets: r.allSheets, rows: r.sheets.map((s) => ({ name: s.name, rows: s.rows.length })) });
        sheets = r.sheets;
        rows = r.sheets.flatMap((s) => [[`# Sheet: ${s.name}`], ...s.rows]);
      }
    } catch (err) {
      // A specific, actionable reason (old .xls, encrypted, HTML export, damaged, no visible data, …).
      const e = err as { name?: string; code?: string; message?: string; detail?: string };
      const specific = e?.name === 'SpreadsheetError' && typeof e.code === 'string';
      logger.warn('Spreadsheet unreadable', { fileName, type, code: specific ? e.code : 'unexpected', detail: specific ? e.detail : String(e?.message ?? err).slice(0, 300) });
      return {
        ...none,
        failure: specific
          ? { code: e.code!, message: e.message!, detail: e.detail ?? '' }
          : { code: 'table_unreadable', message: `The ${type === 'csv' ? 'CSV file' : 'spreadsheet'} could not be read: ${String(e?.message ?? err).slice(0, 200)}`, detail: '' },
      };
    }
    if (!rows.length) return { ...none, failure: { code: 'table_empty', message: `The ${type === 'csv' ? 'CSV file' : 'spreadsheet'} has no rows of data.` } };
    // Never cut a statement short: the statement reader receives at most TABLE_MAX_ROWS rows.
    if (rows.length > TABLE_MAX_ROWS) return { ...none, failure: { code: 'table_too_large', message: `The ${type === 'csv' ? 'CSV file' : 'spreadsheet'} has ${rows.length} rows; at most ${TABLE_MAX_ROWS} can be read in one statement. Split it (for example by month or line of business) and upload each part.`, detail: `${rows.length} rows` } };
    // Carrier DetailedStatement workbooks (Detailed + Summary sheets, Gross Comm / Net Due Agent): read
    // deterministically — brokers on gross, MVR charges as agency-only adjustments — and NEVER by the AI,
    // even on "read again with AI": an ambiguous file is refused or held as a discrepancy, not guessed.
    if (type === 'xlsx') {
      const det = readDetailedStatement(sheets);
      if (det.kind === 'incomplete') return { ...none, method: DETAILED_STATEMENT_READER, failure: { code: det.code, message: det.message, detail: det.detail } };
      if (det.kind === 'statement') {
        logger.info('DetailedStatement read', { fileName, rows: det.statement.sourceAccounting, columns: Object.fromEntries(Object.entries(det.report.columns).map(([k, v]) => [k, v.header])), checks: det.report.checks.map((c) => ({ key: c.key, ok: c.ok })) });
        return { ...none, statement: det.statement, method: DETAILED_STATEMENT_READER };
      }
    }
    aiInput = { kind: 'table', text: tableToText(rows, TABLE_MAX_ROWS), fileName };
  }

  if (!aiEnabled) {
    return { ...none, failure: { code: 'ai_disabled', message: 'No built-in parser recognizes this layout, and the AI reader is turned off in Settings.' } };
  }
  await reserveAiCall(limit);
  const res = await extractWithClaude({ apiKey: ANTHROPIC_API_KEY.value(), model, input: aiInput, deadlineMs: 450_000 });
  await recordAiUsage(res.ok ? res.usage : res.usage ?? null);
  if (!res.ok) {
    const h = res.http;
    // Logged for Cloud Logging: status and Anthropic's reason only — never the key or document.
    logger.warn('Claude extraction failed', { code: res.code, model, attempts: res.attempts, httpStatus: h?.status ?? null, kind: h?.kind ?? null, errorType: h?.errorType ?? null, apiMessage: h?.apiMessage ?? null, requestId: h?.requestId ?? null });
    const failure: FailureInfo = {
      code: h ? `ai_${h.kind}` : `ai_${res.code}`,
      message: res.message,
      ...(h ? { httpStatus: h.status, errorType: h.errorType, apiMessage: h.apiMessage, requestId: h.requestId } : {}),
    };
    return { ...none, method: type === 'pdf' ? 'ai' : 'table-ai', model, attempts: res.attempts, usage: res.usage ?? null, failure };
  }
  // Carrier-specific reading rules for what the AI copied exactly as printed (Utica direct bill only).
  let statement = res.statement;
  let corrections: AiValueCorrection[] = [];
  if (statement && isUticaDirectBill(statement)) {
    const u = applyUticaDirectBillRules(statement);
    statement = u.statement;
    logger.info('Utica direct-bill rules', { fileName, applied: u.report.applied, evidenceRows: u.report.evidenceRows, contradicting: u.report.contradictingRows, filled: u.report.filledRows.length, outsideTotals: u.report.rowsOutsideTotals, netSignCorrected: u.report.netSignCorrectedRows, reversedSignCorrected: u.report.reversedSignCorrectedRows, reversedSignSuspect: u.report.reversedSignSuspectRows });
    corrections = u.report.corrections;
  }
  return { statement, method: type === 'pdf' ? 'ai' : 'table-ai', model, usage: res.usage, attempts: res.attempts, failure: null, corrections };
}

/**
 * Match the statement's carrier name / agency code to a set-up carrier or wholesaler.
 * When the statement prints no carrier name, the file name may SUGGEST a carrier (never applied: payerId stays
 * null until someone confirms it on the review screen).
 */
async function resolvePayer(s: ExtractedStatement, fileName: string): Promise<{ payerId: string | null; note: string; suggestion: PayerSuggestion | null }> {
  const carriers = (await db.collection('carriers').get()).docs.map((d) => ({ id: d.id, ...(d.data() as { name: string; code: string; aliases?: string[]; agencyCodes?: string[]; status?: string }) }));
  const code = (s.agencyCode ?? '').toUpperCase();
  const byCode = code ? carriers.filter((c) => (c.agencyCodes ?? []).includes(code)) : [];
  if (byCode.length === 1) return { payerId: byCode[0].id, note: `Matched by agency code ${code}`, suggestion: null };
  const n = normalizeName(s.carrierName);
  const byName = n ? carriers.filter((c) => normalizeName(c.name) === n || normalizeName(c.code) === n || (c.aliases ?? []).some((a) => normalizeName(a) === n)) : [];
  if (byName.length === 1) return { payerId: byName[0].id, note: `Matched by name "${s.carrierName}"`, suggestion: null };
  // Utica National prints its statements as "Utica Mutual Ins Co. - ERO" / "Utica Mutual Insurance Co. - ERO".
  // When no name or alias matches exactly, a Utica statement goes to the ONE set-up carrier whose name or
  // alias contains "Utica" (e.g. Utica National Insurance Group). Never creates a carrier; if there are
  // several, the carrier is chosen on the review screen as before.
  if (!byName.length && !byCode.length && isUticaDirectBill(s)) {
    const utica = carriers.filter((c) => c.status !== 'inactive' && [c.name, ...(c.aliases ?? [])].some((n) => /\butica\b/i.test(n ?? '')));
    if (utica.length === 1) return { payerId: utica[0].id, note: `Matched Utica statement "${s.carrierName}" to ${utica[0].name}`, suggestion: null };
  }
  if (byCode.length > 1 || byName.length > 1) return { payerId: null, note: 'More than one carrier matches; choose the carrier on the review screen', suggestion: null };
  // No carrier name printed (e.g. a scanned statement): suggest from the file name and existing aliases only.
  if (!n) {
    const hint = suggestPayerFromFileName(fileName, carriers);
    return { payerId: null, note: `${hint.note}${code ? ` (agency code ${code} is not set up on any carrier)` : ''}`, suggestion: hint.kind === 'suggested' ? hint.suggestion : null };
  }
  return { payerId: null, note: `No carrier set up for "${s.carrierName}"${code ? ` / agency code ${code}` : ''}; add it or choose one on the review screen`, suggestion: null };
}

async function claimForProcessing(id: string, actor: Actor, prepareManual = false): Promise<DocumentData> {
  return db.runTransaction(async (tx) => {
    const ref = db.collection('statements').doc(id);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Statement not found.');
    const status = snap.get('status');
    const updatedMs = (snap.get('updatedAt') as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
    const abandoned = status === 'processing' && Date.now() - updatedMs > STALE_PROCESSING_MS;
    if (prepareManual && status !== 'awaiting_upload' && !abandoned) {
      throw new HttpsError('failed-precondition', 'Open the existing statement to enter or correct its lines.');
    }
    if (!abandoned && !['awaiting_upload', 'extraction_failed', 'needs_review', 'discrepancy'].includes(status)) {
      throw new HttpsError('failed-precondition', `This statement is ${status}.`);
    }
    if ((snap.get('postedCents') ?? 0) !== 0) throw new HttpsError('failed-precondition', 'Lines from this statement have been posted.');
    // A statement that was ever posted (even if since reversed) keeps its extracted lines: they are the
    // source of ledger entries in the audit trail, and re-reading would delete and rewrite them.
    if ((snap.get('postingSeq') ?? 0) > 0 || ((snap.get('reversals') as unknown[] | undefined) ?? []).length > 0) {
      throw new HttpsError('failed-precondition', 'This statement has posting history, so its extracted lines are kept as the source of those ledger entries. To read the file again, discard this statement and upload the file as a new statement.');
    }
    tx.update(ref, { status: 'processing', ...meta(actor, false) });
    return snap.data()!;
  });
}


/**
 * Store a statement that has been read (by a parser, the AI reader, or manual reconciliation): duplicate check,
 * lines, extraction run, statement fields and audit entry. One code path for every method, so a manually
 * reconciled statement is stored exactly like an AI-read one and flows through matching, approval and posting
 * unchanged. Never touches the ledger, clients or policies.
 */
async function storeReadStatement(a: {
  ref: DocumentReference; statementId: string; doc: DocumentData; s: ExtractedStatement; rec: ReconciliationResult;
  payer: { payerId: string | null; note: string; suggestion: PayerSuggestion | null };
  actor: Actor; started: number; method: ExtractionMethod | typeof MANUAL_METHOD | null;
  run: Record<string, unknown>;
  /** Extra writes committed with the run (e.g. the permanent AI-correction history). */
  stage?: (b: WriteBatch, runId: string) => void;
  extraFields?: Record<string, unknown>;
  auditEntry: { action: string; summary: string; detail?: Record<string, unknown> };
}) {
  const { ref, statementId, doc, s, rec, payer, actor, started } = a;
  // ---- Other statements from this payer for this month (compared by content) ----
  // Several statements a month are normal (e.g. Personal and Commercial Lines). This is informational;
  // approval and posting always re-check (functions/src/lib/duplicates.ts). The old carrier+agency+month
  // identity records (statementIdentity) are left as they are and no longer used.
  const dupCheck = await duplicateFindings(statementId, {
    status: rec.reconciled ? 'needs_review' : 'discrepancy', fileName: doc.fileName, payerId: payer.payerId, statementMonth: s.statementMonth,
    classification: doc.classification ?? null, agencyCode: s.agencyCode, officeCode: s.officeCode, statementDate: s.statementDate, title: s.title,
    statementTotalCents: s.stated.monthCommissionPayableCents ?? s.stated.commissionPayableCents, postedCents: 0, separateConfirmations: doc.separateConfirmations ?? {},
  }, s.lines as unknown as DupLine[]);
  const possibleDuplicateOf: string | null = dupCheck.findings.find((f) => !f.confirmed)?.otherId ?? null;

  await replaceLines(ref, s, payer.payerId);
  const runRef = db.collection('extractionRuns').doc();
  const b = db.batch();
  b.set(runRef, { ...a.run, ok: true, reconciled: rec.reconciled, lineCount: s.lines.length, durationMs: Date.now() - started, at: FieldValue.serverTimestamp(), by: actor.uid });
  a.stage?.(b, runRef.id);
  b.update(ref, {
    status: rec.reconciled ? 'needs_review' : 'discrepancy',
    failure: null,
    method: a.method,
    carrierName: s.carrierName,
    agencyCode: s.agencyCode,
    officeCode: s.officeCode,
    statementMonth: s.statementMonth,
    statementDate: s.statementDate,
    pageCount: s.pageCount,
    stated: s.stated,
    sections: s.sections ?? [],
    adjustments: s.adjustments,
    statementIssues: s.issues,
    sourceAccounting: s.sourceAccounting ?? null,
    reconciliation: rec,
    reconciled: rec.reconciled,
    payerId: payer.payerId,
    payerNote: payer.note,
    payerSuggestion: payer.suggestion,
    possibleDuplicateOf,
    title: s.title,
    contentDigest: dupCheck.current.digest,
    duplicateCheck: { at: new Date().toISOString(), others: dupCheck.findings.length, sameStatement: dupCheck.findings.filter((f) => f.hard).length, unconfirmed: dupCheck.findings.filter((f) => !f.hard && !f.confirmed).length },
    statementTotalCents: s.stated.monthCommissionPayableCents ?? s.stated.commissionPayableCents,
    extractedCommissionCents: rec.totals.commissionCents,
    postedCents: 0,
    pendingCents: rec.totals.commissionCents,
    lastRunId: runRef.id,
    matching: null, // lines were replaced; matching starts again
    extractedAt: FieldValue.serverTimestamp(),
    ...(a.extraFields ?? {}),
    ...meta(actor, false),
  });
  audit(b, actor, { action: a.auditEntry.action, entityType: 'statement', entityId: statementId, summary: a.auditEntry.summary, ...(a.auditEntry.detail ? { detail: a.auditEntry.detail } : {}) });
  await b.commit();
  return { status: rec.reconciled ? 'needs_review' : 'discrepancy', reconciled: rec.reconciled, lines: s.lines.length, possibleDuplicateOf };
}

const processInput = z.object({ statementId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), method: z.enum(['auto', 'ai', 'prepare_manual']).default('auto') });

/** Step 2: verify the uploaded file, preserve it, extract, validate and reconcile. */
export const processStatement = onCall(
  { secrets: [ANTHROPIC_API_KEY], memory: '1GiB', timeoutSeconds: 540 },
  async (req) => {
    const actor = requireRole(req);
    // Manual reconciliation goes through this same function (no new function to deploy): save unfinished work,
    // or apply keyed / corrected lines. It never calls the AI reader.
    if ((req.data as { method?: unknown } | null)?.method === MANUAL_METHOD) return processManual(actor, req.data);
    const { statementId, method: force } = parse(processInput, req.data);
    const doc = await claimForProcessing(statementId, actor, force === 'prepare_manual');
    const ref = db.collection('statements').doc(statementId);
    const started = Date.now();
    const bucket = getStorage().bucket();
    const fail = async (code: string, message: string, extra: Record<string, unknown> = {}, details: Partial<FailureInfo> = {}) => {
      const failure: FailureInfo = { ...details, code, message };
      const b = db.batch();
      b.update(ref, { status: 'extraction_failed', failure, ...meta(actor, false) });
      b.set(db.collection('extractionRuns').doc(), { statementId, ok: false, errorCode: code, failure, durationMs: Date.now() - started, at: FieldValue.serverTimestamp(), by: actor.uid, ...extra });
      audit(b, actor, { action: 'extract_failed', entityType: 'statement', entityId: statementId, summary: `Extraction failed: ${code}` });
      await b.commit();
      return { status: 'extraction_failed', failure };
    };

    try {
      // ---- File: verify and preserve the original exactly as uploaded ----
      const type = doc.fileType as FileType;
      let buf: Buffer;
      let originalPath = doc.originalPath as string | null;
      if (!originalPath) {
        const incoming = bucket.file(String(doc.uploadPath));
        const [exists] = await incoming.exists();
        if (!exists) return await fail('not_uploaded', 'The file has not finished uploading.');
        [buf] = await incoming.download();
        const sha = createHash('sha256').update(buf).digest('hex');
        if (buf.length > MAX_BYTES || buf.length !== doc.size || sha !== doc.sha256) {
          await incoming.delete({ ignoreNotFound: true });
          return await fail('file_mismatch', 'The uploaded file does not match the registered fingerprint.');
        }
        if (!magicOk(type, buf)) {
          await incoming.delete({ ignoreNotFound: true });
          // Name what the file really is (old .xls, encrypted workbook, HTML/XML export, CSV …). The code stays
          // 'wrong_type' so the corrected file can be uploaded into the same record.
          const sniff = type === 'xlsx' ? sniffSpreadsheet(new Uint8Array(buf)) : null;
          const specific = sniff ? sniffError(sniff.kind, sniff.detail) : null;
          return await fail('wrong_type', specific?.message ?? `The file is not a valid ${type.toUpperCase()}.`, {}, specific ? { detail: `${specific.code}: ${specific.detail}` } : {});
        }
        originalPath = `statements/${statementId}/original.${type}`;
        await incoming.copy(bucket.file(originalPath), { preconditionOpts: { ifGenerationMatch: 0 } });
        await incoming.delete({ ignoreNotFound: true });
        await ref.update({ originalPath, originalStoredAt: FieldValue.serverTimestamp() });
      } else {
        [buf] = await bucket.file(originalPath).download();
      }

      // ---- Extract ----
      if (force === 'prepare_manual') {
        // Use the existing unread state to keep approval and posting blocked until entry is complete.
        const b = db.batch();
        b.update(ref, {
          status: 'extraction_failed',
          failure: { code: 'manual_entry_pending', message: 'Original saved. Enter the statement lines and printed totals below.' },
          ...meta(actor, false),
        });
        audit(b, actor, { action: 'manual_entry_prepared', entityType: 'statement', entityId: statementId, summary: 'Original saved for manual entry' });
        await b.commit();
        return { status: 'manual_entry_pending' };
      }
      const out = await extract(buf, type, String(doc.fileName), force);
      const runBase = { statementId, method: out.method, model: out.model, promptVersion: out.method === TRAVELERS_PL_PARSER || out.method === DETAILED_STATEMENT_READER ? null : AI_PROMPT_VERSION, attempts: out.attempts, usage: out.usage };
      if (out.failure || !out.statement) return await fail(out.failure?.code ?? 'unknown', out.failure?.message ?? 'Extraction failed.', runBase, out.failure ?? {});
      const s = out.statement;

      // ---- Validate and reconcile (exact to the cent) ----
      const rec = reconcileStatement(s);
      const payer = await resolvePayer(s, String(doc.fileName));

      return await storeReadStatement({
        ref, statementId, doc, s, rec, payer, actor, started,
        run: { ...runBase, aiValuesCorrected: out.corrections?.length ?? 0 },
        method: out.method,
        stage: (b, runId) => recordAiCorrections(b, actor, statementId, runId, out.corrections ?? []),
        auditEntry: {
          action: 'extract',
          summary: `Extracted ${s.lines.length} lines by ${out.method}; ${rec.reconciled ? 'reconciled exactly' : `not reconciled (${rec.blockingReasons.length} issue${rec.blockingReasons.length === 1 ? '' : 's'})`}`,
        },
      });
    } catch (err) {
      if (err instanceof HttpsError) {
        await fail(err.code, err.message);
        throw err;
      }
      logger.error('processStatement stopped unexpectedly', { statementId, name: (err as Error)?.name, message: String((err as Error)?.message ?? err).slice(0, 300) });
      return await fail('internal', 'Processing stopped unexpectedly. Try again.');
    }
  },
);


// ---------------------------------------------------------------- manual reconciliation

const manualInput = z.object({
  statementId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  method: z.literal(MANUAL_METHOD),
  action: z.enum(['save_draft', 'apply']),
  draft: z.unknown(),
}).strict();

/**
 * Manual reconciliation of a statement from its preserved original, when automatic reading fails or reads it
 * wrongly. The lines and printed totals are validated by the shared rules (validateManualDraft: a closed list of
 * fields, no broker data), then stored by the SAME code as an AI read (storeReadStatement): reconciliation
 * exact to the cent, duplicate check, matching starts again, approval and posting unchanged.
 *
 *   save_draft: keep unfinished work on the statement (manualDraft) to resume later. Lines are not changed.
 *   apply:      replace the statement's (unposted) lines with the manual ones and reconcile.
 *
 * Refused when anything from the statement was approved or posted, or ever had posting history
 * (manualEditBlocker + claimForProcessing), so posted financial records are never changed. Every save and apply
 * is in the audit log; apply records the reason and a line-by-line list of what changed.
 */
async function processManual(actor: Actor, data: unknown) {
  const { statementId, action, draft: raw } = parse(manualInput, data);
  const v = validateManualDraft(raw, action === 'apply' ? 'apply' : 'draft');
  if (!v.ok) throw new HttpsError('invalid-argument', v.errors.slice(0, 10).join(' '), { manualErrors: v.errors.slice(0, 50) });
  const d = v.draft;
  const ref = db.collection('statements').doc(statementId);

  if (action === 'save_draft') {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', 'Statement not found.');
      const blocker = manualEditBlocker(snap.data()!);
      if (blocker) throw new HttpsError('failed-precondition', blocker);
      tx.update(ref, { manualDraft: { ...d, savedAt: FieldValue.serverTimestamp(), savedBy: actor.email, appliedAt: null }, ...meta(actor, false) });
      audit(tx, actor, { action: 'manual_draft_saved', entityType: 'statement', entityId: statementId, summary: `Saved unfinished manual reconciliation (${d.lines.length} line${d.lines.length === 1 ? '' : 's'})` });
      return { status: String(snap.get('status')), saved: true, lines: d.lines.length };
    });
  }

  const pre = await ref.get();
  if (!pre.exists) throw new HttpsError('not-found', 'Statement not found.');
  const blocker = manualEditBlocker(pre.data()!);
  if (blocker) throw new HttpsError('failed-precondition', blocker);
  const carrier = await db.collection('carriers').doc(d.payerId).get();
  if (!carrier.exists) throw new HttpsError('not-found', 'Carrier not found. Choose an existing carrier or wholesaler.');
  const s = manualDraftToStatement(d, String(carrier.get('name') ?? ''));
  const rec = reconcileStatement(s);
  const before = (await ref.collection('lines').get()).docs.map((x) => x.data() as { lineNo: number });
  const changes = manualLineChanges(before, s.lines);

  // Same claim as a re-read: re-checks the status and posting history atomically and marks it processing.
  const doc = await claimForProcessing(statementId, actor);
  const started = Date.now();
  if (manualEditBlocker({ ...doc, status: pre.get('status') }) || doc.status !== pre.get('status')) {
    await ref.update({ status: doc.status, ...meta(actor, false) }); // put it back exactly as it was
    throw new HttpsError('failed-precondition', 'The statement changed while saving. Reload and try again; your manual work is kept if you saved it.');
  }
  try {
    return await storeReadStatement({
      ref, statementId, doc, s, rec, actor, started,
      method: MANUAL_METHOD,
      payer: { payerId: d.payerId, note: `Chosen by ${actor.email} (manual reconciliation)`, suggestion: null },
      run: { statementId, method: MANUAL_METHOD, model: null, promptVersion: null, attempts: 0, usage: null, manual: { reason: d.reason, basedOn: d.basedOn } },
      extraFields: {
        manualDraft: { ...d, savedAt: FieldValue.serverTimestamp(), savedBy: actor.email, appliedAt: FieldValue.serverTimestamp() },
        manualReconciliation: { by: actor.email, at: FieldValue.serverTimestamp(), reason: d.reason, basedOn: d.basedOn, linesBefore: changes.before, linesAfter: changes.after, changedLines: changes.changedLines },
      },
      auditEntry: {
        action: 'manual_reconcile',
        summary: `Reconciled manually (${d.basedOn === 'extracted' ? 'corrected the extracted lines' : 'entered from the original'}): ${s.lines.length} lines; ${rec.reconciled ? 'reconciled exactly' : `not reconciled (${rec.blockingReasons.length} issue${rec.blockingReasons.length === 1 ? '' : 's'})`}. Reason: ${d.reason}`,
        detail: { reason: d.reason, basedOn: d.basedOn, previousStatus: pre.get('status') ?? null, previousMethod: pre.get('method') ?? null, lineChanges: changes },
      },
    });
  } catch (err) {
    // The draft is kept, so applying again is one click. Nothing was posted: posting is impossible from these statuses.
    const message = err instanceof HttpsError ? err.message : 'Saving the manual lines stopped unexpectedly. Apply again; your manual work is kept.';
    logger.error('manual reconciliation stopped', { statementId, message: String((err as Error)?.message ?? err).slice(0, 300) });
    const b = db.batch();
    b.update(ref, { status: 'extraction_failed', failure: { code: 'manual_store_failed', message }, ...meta(actor, false) });
    audit(b, actor, { action: 'manual_reconcile_failed', entityType: 'statement', entityId: statementId, summary: `Manual reconciliation stopped: ${message}` });
    await b.commit().catch(() => undefined);
    throw err instanceof HttpsError ? err : new HttpsError('internal', message);
  }
}

/** Choose the carrier/wholesaler a statement belongs to when it could not be matched automatically. */
export const setStatementPayer = onCall(async (req) => {
  const actor = requireRole(req);
  const body = (req.data ?? {}) as { statementId?: unknown; payerId?: unknown };
  const statementId = idParam(body.statementId, 'statement');
  const payerId = idParam(body.payerId, 'carrier');
  if (!statementId || !payerId) throw new HttpsError('invalid-argument', 'Statement and carrier are required.');
  return db.runTransaction(async (tx) => {
    const ref = db.collection('statements').doc(statementId);
    const [snap, carrier] = await Promise.all([tx.get(ref), tx.get(db.collection('carriers').doc(payerId))]);
    if (!snap.exists) throw new HttpsError('not-found', 'Statement not found.');
    if (!carrier.exists) throw new HttpsError('not-found', 'Carrier not found.');
    if (!['needs_review', 'discrepancy'].includes(snap.get('status'))) throw new HttpsError('failed-precondition', 'The statement must be extracted first.');
    const lines = await tx.get(ref.collection('lines'));
    // Matches were scoped to the previous payer: keep them, but flag the summary for a re-run.
    const suggested = snap.get('payerSuggestion') as PayerSuggestion | null | undefined;
    const note = suggested?.payerId === payerId
      ? `Confirmed by ${actor.email} (suggested from the file name "${suggested.fileName}")`
      : `Chosen by ${actor.email}`;
    tx.update(ref, { payerId, payerNote: note, ...(snap.get('matching') ? { 'matching.stale': true } : {}), ...meta(actor, false) });
    lines.docs.forEach((d) => tx.update(d.ref, { payerId }));
    audit(tx, actor, { action: 'set_payer', entityType: 'statement', entityId: statementId, summary: `Statement carrier set to ${carrier.get('name')}`, changes: { payerId: { before: snap.get('payerId') ?? null, after: payerId } } });
    return { ok: true };
  });
});

const renameInput = z.object({
  statementId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  fileName: z.string().max(500),
}).strict();

/**
 * Rename an uploaded statement (its name in the agency's lists). A label only: the stored original, its
 * fingerprint, lines, matching, approval and posting are unchanged, so it is allowed in every status —
 * posted included — except while the statement is being read. The first uploaded name is kept as
 * originalFileName; every rename is in the audit log. External reviewers never see this name.
 */
export const renameStatement = onCall(async (req) => {
  const actor = requireRole(req);
  const input = parse(renameInput, req.data);
  return db.runTransaction(async (tx) => {
    const ref = db.collection('statements').doc(input.statementId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Statement not found.');
    if (snap.get('status') === 'processing') throw new HttpsError('failed-precondition', 'The statement is being read. Rename it when reading has finished.');
    const r = statementRename(input.fileName, snap.get('fileType') as string | undefined);
    if (!r.ok) throw new HttpsError('invalid-argument', r.error, { fieldErrors: { fileName: r.error } });
    const before = String(snap.get('fileName') ?? '');
    if (r.fileName === before) return { fileName: before, changed: false };
    tx.update(ref, { fileName: r.fileName, originalFileName: snap.get('originalFileName') ?? before, renamedAt: FieldValue.serverTimestamp(), renamedBy: actor.email, ...meta(actor, false) });
    audit(tx, actor, { action: 'rename_statement', entityType: 'statement', entityId: input.statementId, summary: `Statement renamed from "${before}" to "${r.fileName}"`, changes: { fileName: { before, after: r.fileName } } });
    return { fileName: r.fileName, changed: true };
  });
});

/** Set a statement aside. The original file and extracted lines are kept; the same file may be uploaded again. */
export const discardStatement = onCall(async (req) => {
  const actor = requireRole(req);
  const body = (req.data ?? {}) as { statementId?: unknown; reason?: unknown };
  const statementId = idParam(body.statementId, 'statement');
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (!statementId) throw new HttpsError('invalid-argument', 'Statement is required.');
  if (!reason) throw new HttpsError('invalid-argument', 'A reason is required.', { fieldErrors: { reason: 'Required' } });
  return db.runTransaction(async (tx) => {
    const ref = db.collection('statements').doc(statementId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Statement not found.');
    if ((snap.get('postedCents') ?? 0) !== 0) throw new HttpsError('failed-precondition', 'A statement with posted lines cannot be discarded.');
    if (snap.get('status') === 'processing') throw new HttpsError('failed-precondition', 'The statement is being processed.');
    if (['approved', 'posted'].includes(snap.get('status'))) throw new HttpsError('failed-precondition', 'An approved or posted statement cannot be discarded. Return it to review (or reverse it) first.');
    tx.update(ref, { status: 'discarded', discardReason: reason, discardedAt: FieldValue.serverTimestamp(), ...meta(actor, false) });
    tx.delete(db.collection('statementKeys').doc(String(snap.get('sha256'))));
    audit(tx, actor, { action: 'discard', entityType: 'statement', entityId: statementId, summary: `Statement discarded: ${reason}` });
    return { ok: true };
  });
});

/** Short-lived link to view the preserved original. */
export const getStatementFileUrl = onCall(async (req) => {
  // Every status, including approved and posted: the original is evidence and viewing it changes nothing.
  const actor = requireRole(req, ['admin', 'staff']);
  const data = req.data as { statementId?: unknown; download?: unknown } | undefined;
  const statementId = idParam(data?.statementId, 'statement');
  if (!statementId) throw new HttpsError('invalid-argument', 'Statement is required.');
  const download = data?.download === true;
  const snap = await db.collection('statements').doc(statementId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'The statement was not found.');
  const access = originalFileAccess({ status: String(snap.get('status') ?? ''), originalPath: snap.get('originalPath') as string | null | undefined });
  if (!access.available) throw new HttpsError('not-found', access.reason);
  const path = snap.get('originalPath') as string;
  const file = getStorage().bucket().file(path);
  const [exists] = await file.exists();
  if (!exists) throw new HttpsError('not-found', 'The original file is recorded for this statement but is missing from storage. Upload the statement again if you need the file.');
  const [url] = await file.getSignedUrl({
    version: 'v4', action: 'read', expires: Date.now() + 5 * 60 * 1000,
    responseDisposition: originalFileDisposition(snap.get('fileName'), download),
  });
  const b = db.batch();
  audit(b, actor, download
    ? { action: 'download_original', entityType: 'statement', entityId: statementId, summary: 'Downloaded original statement file' }
    : { action: 'view_original', entityType: 'statement', entityId: statementId, summary: 'Viewed original statement file' });
  await b.commit();
  return { url, expiresInSeconds: 300 };
});
