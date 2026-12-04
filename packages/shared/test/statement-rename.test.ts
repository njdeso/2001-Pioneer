import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATEMENT_NAME_MAX, statementRename } from '../src/statements/rename.ts';

const ok = (input: unknown, type: string) => { const r = statementRename(input, type); assert.ok(r.ok, JSON.stringify(r)); return r.ok ? r.fileName : ''; };

test('keeps the stored file type: adds a missing extension, replaces a different one', () => {
  assert.equal(ok('Security Mutual Nov 2025', 'pdf'), 'Security Mutual Nov 2025.pdf');
  assert.equal(ok('Security Mutual Nov 2025.pdf', 'pdf'), 'Security Mutual Nov 2025.pdf');
  assert.equal(ok('Utica Oct 2025.pdf', 'xlsx'), 'Utica Oct 2025.xlsx');
  assert.equal(ok('Utica Oct 2025.XLSX', 'xlsx'), 'Utica Oct 2025.xlsx');
  assert.equal(ok('Travelers PL 10.2025', 'csv'), 'Travelers PL 10.2025.csv', 'a dot inside the name is kept');
});

test('cleans the name: no path, no odd characters, single spaces', () => {
  assert.equal(ok('C:\\Users\\nick\\Downloads\\SMIC Nov 26.pdf', 'pdf'), 'SMIC Nov 26.pdf');
  assert.equal(ok('  Travelers / CL:  "Oct"  ', 'pdf'), 'Travelers CL Oct.pdf');
  assert.equal(ok('Hanover (Commercial) & Personal', 'pdf'), 'Hanover (Commercial) & Personal.pdf');
});

test('refuses empty names and caps the length', () => {
  for (const bad of ['', '   ', '.pdf', '///', 42, null]) assert.equal(statementRename(bad, 'pdf').ok, false, String(bad));
  const long = ok('x'.repeat(500), 'xlsx');
  assert.equal(long.length, STATEMENT_NAME_MAX);
  assert.ok(long.endsWith('.xlsx'));
});
