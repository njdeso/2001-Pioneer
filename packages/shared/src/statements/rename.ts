/**
 * Renaming an uploaded statement. The name is a label for the agency's own lists: it never changes the
 * stored original, its fingerprint, the lines, the posting or anything shown to external reviewers (they
 * see a neutral carrier + month name). The file extension always stays that of the stored file.
 */

export const STATEMENT_NAME_MAX = 120;
const EXT: Record<string, string> = { pdf: 'pdf', xlsx: 'xlsx', csv: 'csv' };

export type StatementRenameResult = { ok: true; fileName: string } | { ok: false; error: string };

/**
 * Clean a new name typed by the user: characters the upload allows (letters, digits, space . _ - ( ) &),
 * single spaces, no path. The extension is the stored file's — added when left off, replaced if different
 * (renaming "x.xlsx" to "x.pdf" would misdescribe the file).
 */
export function statementRename(input: unknown, fileType: string | null | undefined): StatementRenameResult {
  if (typeof input !== 'string') return { ok: false, error: 'Enter a name.' };
  const ext = EXT[String(fileType ?? '')] ?? null;
  let base = input.replace(/^.*\\/, '').trim(); // a pasted Windows path: keep the file name
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && /^[A-Za-z0-9]{2,5}$/.test(base.slice(dot + 1)) && (!ext || ['pdf', 'xlsx', 'xlsm', 'xls', 'csv'].includes(base.slice(dot + 1).toLowerCase()))) base = base.slice(0, dot);
  base = base.replace(/[^\w.\- ()&]/g, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
  if (!base) return { ok: false, error: 'Enter a name with at least one letter or number.' };
  const suffix = ext ? `.${ext}` : '';
  base = base.slice(0, STATEMENT_NAME_MAX - suffix.length).trim();
  return { ok: true, fileName: `${base}${suffix}` };
}
