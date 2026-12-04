import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BundleItem } from '@asm/shared/statement-bundle';
import {
  formatMonth, DILIGENCE_CATEGORY_LABELS, isMonth,
  bundleDownloadName, bundleSelection, carrierCoverage, monthsBetween, periodLabel, rollingTwelvePeriod, type BundlePeriod,
  type ReviewerBook, type ReviewerCarrier, type ReviewerOverview, type ReviewerStatement, type ReviewerStatementDetail, type ReviewerTransaction, type ReviewerView, type ReviewerExport,
} from '@asm/shared';
import { api } from '../api';
import { useAuth } from '../auth';
import { Footer } from '../layout';
import { Badge, Button, Card, DataTable, ErrorNote, Money, Stat, cx } from '../ui';

/**
 * Read-only portal for external due-diligence reviewers (Pioneer Bank; the independent due-diligence
 * company). Everything shown comes from the reviewer callables, which return allowlisted data only —
 * no broker information of any kind. Nothing here can change a record. The owner can open the same
 * portal as a preview (Administration → External Reviewer Access → Preview).
 */

const TABS: { view: ReviewerView; label: string }[] = [
  { view: 'overview', label: 'Commission summary' },
  { view: 'statements', label: 'Statements' },
  { view: 'book', label: 'Clients & policies' },
  { view: 'carriers', label: 'Carriers' },
  { view: 'transactions', label: 'Posted transactions' },
];
const EXPORTS: { kind: ReviewerExport; label: string }[] = [
  { kind: 'summary', label: 'Commission summary (CSV)' },
  { kind: 'statements', label: 'Statements & reconciliation (CSV)' },
  { kind: 'statementLines', label: 'All statement lines & adjustments (CSV)' },
  { kind: 'book', label: 'Clients & policies, every status (CSV)' },
  { kind: 'transactions', label: 'Posted transactions (CSV)' },
];

type Payload = { organization: string; overview?: ReviewerOverview; statements?: ReviewerStatement[]; book?: ReviewerBook; carriers?: ReviewerCarrier[]; transactions?: ReviewerTransaction[]; settings?: { agencyName: string; snapshotStartMonth: string | null; snapshotMonths: number } };

const STATUS_TONE: Record<ReviewerStatement['status'], 'green' | 'blue' | 'amber' | 'red' | 'slate'> = {
  posted: 'green', approved_not_posted: 'blue', reconciled_not_posted: 'amber', disputed: 'red', not_yet_read: 'slate',
};
const STATUS_SHORT: Record<ReviewerStatement['status'], string> = {
  posted: 'Posted', approved_not_posted: 'Approved — not posted', reconciled_not_posted: 'Reconciled — not posted', disputed: 'Disputed', not_yet_read: 'Not yet read',
};

function saveBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const download = (name: string, text: string) => saveBlob(name, new Blob([text], { type: 'text/csv;charset=utf-8' }));
/** The original file's exact bytes (decoded from the response; never altered). */
function originalBlob(r: { base64: string; contentType: string }): Blob {
  const bin = atob(r.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: r.contentType });
}

export function ReviewerPortal({ preview = false }: { preview?: boolean }) {
  const { user, logout } = useAuth();
  const [tab, setTab] = useState<ReviewerView>('overview');
  const [data, setData] = useState<Partial<Record<ReviewerView, Payload>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = async (view: ReviewerView) => {
    setError(null); setBusy(view);
    try { const d = await api.getReviewerData<Payload>(view); setData((x) => ({ ...x, [view]: d })); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load'); } finally { setBusy(null); }
  };
  useEffect(() => { if (!data[tab]) void load(tab); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportCsv = async (kind: ReviewerExport) => {
    setError(null); setBusy(kind);
    try { const r = await api.getReviewerExport(kind); download(r.downloadName, r.csv); } catch (e) { setError(e instanceof Error ? e.message : 'Download failed'); } finally { setBusy(null); }
  };

  const d = data[tab];
  const org = d?.organization ?? Object.values(data)[0]?.organization ?? '';
  return (
    <div className="min-h-screen bg-slate-50">
      {!preview && (
        <header className="border-b border-slate-200 bg-white px-6 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-ink">Acquisition due diligence — read-only</div>
              <div className="text-xs text-slate-500">{org || 'Loading…'} · {user?.email}</div>
            </div>
            <Button size="sm" variant="secondary" onClick={() => void logout()}>Sign out</Button>
          </div>
        </header>
      )}
      <main className="mx-auto max-w-7xl space-y-4 p-6">
        {preview && <p className="rounded border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">Owner preview: this is exactly what external reviewers see. It contains no broker information.</p>}
        <nav className="flex flex-wrap gap-2">
          {TABS.map((t) => (
            <button key={t.view} onClick={() => setTab(t.view)} className={cx('rounded-full px-3 py-1 text-sm', tab === t.view ? 'bg-ink text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200')}>{t.label}</button>
          ))}
          <span className="flex-1" />
          <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void load(tab)}>{busy === tab ? 'Refreshing…' : 'Refresh'}</Button>
        </nav>
        <ErrorNote message={error} />
        {!d ? <p className="text-sm text-slate-500">{busy ? 'Loading…' : ''}</p> : (
          <>
            {tab === 'overview' && d.overview && <OverviewView o={d.overview} />}
            {tab === 'statements' && d.statements && <StatementsView rows={d.statements} settings={d.settings} organization={org} />}
            {tab === 'book' && d.book && <BookView b={d.book} />}
            {tab === 'carriers' && d.carriers && <CarriersView rows={d.carriers} />}
            {tab === 'transactions' && d.transactions && <TransactionsView rows={d.transactions} />}
          </>
        )}
        <Card title="Downloads">
          <div className="flex flex-wrap gap-2">
            {EXPORTS.map((x) => <Button key={x.kind} size="sm" variant="secondary" disabled={!!busy} onClick={() => void exportCsv(x.kind)}>{busy === x.kind ? 'Preparing…' : x.label}</Button>)}
          </div>
          <p className="mt-2 text-xs text-slate-500">Prepared live from the agency's records at the time of download. Confidential — use only under the applicable confidentiality agreement.</p>
        </Card>
      </main>
      {!preview && <Footer />}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) { return <Card title={title}>{children}</Card>; }

function OverviewView({ o }: { o: ReviewerOverview }) {
  const tone = o.status === 'READY' ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : o.status === 'CHECKS_FAILED' || o.status === 'NO_PERIOD' ? 'border-red-300 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900';
  return (
    <div className="space-y-4">
      <div className={cx('rounded border p-3 text-sm', tone)}>
        <div className="font-semibold">{o.statusLabel}</div>
        <div>{o.statusText}</div>
        {o.notices.map((n, i) => <div key={i} className="mt-1 text-xs">{n}</div>)}
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat tone="gold" label={`Posted commission ${o.from ? `${formatMonth(o.from)} – ${formatMonth(o.to)}` : ''}`} value={<Money cents={o.postedTotal.total ?? 0} />} sub="Rolling 12 months, posted ledger only" />
        {o.notPosted.filter((x) => x.count).map((x) => (
          <Stat key={x.status} label={`${STATUS_SHORT[x.status]} (${x.count})`} value={<Money cents={x.carrierTotalCents} />} sub="Carrier printed total — NOT included" />
        ))}
      </div>
      <Section title="Posted commission by category">
        <table className="min-w-full text-sm"><tbody>
          {Object.entries(o.postedTotal).filter(([k]) => k !== 'total').map(([k, v]) => (
            <tr key={k} className="border-t border-slate-100"><td className="py-1">{DILIGENCE_CATEGORY_LABELS[k as keyof typeof DILIGENCE_CATEGORY_LABELS] ?? k}</td><td className="text-right"><Money cents={v} /></td></tr>
          ))}
          <tr className="border-t border-slate-300 font-semibold"><td className="py-1">Total</td><td className="text-right"><Money cents={o.postedTotal.total ?? 0} /></td></tr>
        </tbody></table>
      </Section>
      <Section title="Monthly posted commission">
        <table className="min-w-full text-sm"><thead><tr className="text-left text-xs uppercase text-slate-500"><th>Month</th><th className="text-right">Posted</th><th className="text-right">Posted statements</th></tr></thead><tbody>
          {o.byMonth.map((m) => <tr key={m.month} className="border-t border-slate-100"><td className="py-1">{formatMonth(m.month)}</td><td className="text-right"><Money cents={m.totalCents} /></td><td className="text-right">{m.hasPostedStatement ? 'Yes' : <Badge tone="amber">None posted</Badge>}</td></tr>)}
        </tbody></table>
      </Section>
      <Section title="By paying carrier / wholesaler">
        <table className="min-w-full text-sm"><thead><tr className="text-left text-xs uppercase text-slate-500"><th>Carrier / wholesaler</th><th>Kind</th><th className="text-right">Posted</th><th className="text-right">Months with postings</th></tr></thead><tbody>
          {o.byPayer.map((p) => <tr key={p.name} className="border-t border-slate-100"><td className="py-1">{p.name}</td><td>{p.kind}</td><td className="text-right"><Money cents={p.totalCents} /></td><td className="text-right">{p.monthsWithPostings}</td></tr>)}
        </tbody></table>
      </Section>
      <Section title="By underlying carrier">
        <table className="min-w-full text-sm"><tbody>{o.byCarrier.map((c) => <tr key={c.name} className="border-t border-slate-100"><td className="py-1">{c.name}</td><td className="text-right"><Money cents={c.totalCents} /></td></tr>)}</tbody></table>
      </Section>
      <Section title="Reconciliation checks">
        <table className="min-w-full text-sm"><tbody>{o.checks.map((c) => <tr key={c.name} className="border-t border-slate-100 align-top"><td className="py-1 pr-3">{c.pass ? <Badge tone="green">PASS</Badge> : <Badge tone="red">FAIL</Badge>}</td><td className="pr-3">{c.name}</td><td className="text-xs text-slate-500">{c.detail}</td></tr>)}</tbody></table>
      </Section>
    </div>
  );
}

function StatementsView({ rows, settings, organization }: { rows: ReviewerStatement[]; settings?: Payload['settings']; organization: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const toggle = (id: string) => setOpenId((cur) => (cur === id ? null : id));
  return (
    <div className="space-y-4">
      <BulkPrintPanel rows={rows} settings={settings} organization={organization} />
      <Section title="Commission statements">
        <p className="mb-2 text-xs text-slate-600">Only <b>Posted</b> statements are included in the commission totals. Disputed statements do not reconcile to the carrier's printed total and are shown with both figures. Open a statement for its commission lines and the carrier's original document.</p>
        {/* A row click opens the statement (as on the internal Statements page); so does the Open button. */}
        <DataTable rows={rows} searchText={(r) => `${r.payer} ${r.statementMonth ?? ''} ${STATUS_SHORT[r.status]}`} pageSize={50}
          onRowClick={(r) => toggle(r.id)}
          columns={[
            { key: 'open', header: '', render: (r) => <Button size="sm" variant={openId === r.id ? 'primary' : 'secondary'} onClick={(e) => { e.stopPropagation(); toggle(r.id); }}>{openId === r.id ? 'Close' : 'Open'}</Button> },
            { key: 'month', header: 'Month', render: (r) => (r.statementMonth ? formatMonth(r.statementMonth) : '—'), sort: (r) => r.statementMonth ?? '' },
            { key: 'payer', header: 'Carrier / wholesaler', render: (r) => r.payer, sort: (r) => r.payer },
            { key: 'status', header: 'Status', render: (r) => <Badge tone={STATUS_TONE[r.status]}>{STATUS_SHORT[r.status]}</Badge>, sort: (r) => r.status },
            { key: 'carrier', header: 'Carrier printed total', align: 'right', render: (r) => <Money cents={r.carrierTotalCents} /> },
            { key: 'extracted', header: 'Extracted', align: 'right', render: (r) => <Money cents={r.extractedCents} /> },
            { key: 'posted', header: 'Posted', align: 'right', render: (r) => <Money cents={r.postedCents} /> },
          ]} />
      </Section>
      {openId && <StatementDetailView key={openId} statementId={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- bulk print

const base64Bytes = (b64: string): Uint8Array => { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const isoToday = () => new Date().toISOString().slice(0, 10);

/**
 * Print many statements at once: one carrier's rolling 12 months (or all carriers, or a chosen range)
 * combined into a single PDF in the browser — an index, a separator page per statement, and each carrier
 * PDF unchanged. Built only from the reviewer callables (each original fetched is audited as usual).
 */
function BulkPrintPanel({ rows, settings, organization }: { rows: ReviewerStatement[]; settings?: Payload['settings']; organization: string }) {
  const rolling = useMemo(() => rollingTwelvePeriod(settings ?? null, isoToday()), [settings]);
  const [mode, setMode] = useState<'rolling' | 'all' | 'custom'>('rolling');
  const [from, setFrom] = useState(rolling.from);
  const [to, setTo] = useState(rolling.to);
  const [postedOnly, setPostedOnly] = useState(false);
  const [separators, setSeparators] = useState(true);
  const [job, setJob] = useState<{ scope: string; done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ url: string; blob: Blob; name: string; summary: string; missing: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const shownUrl = useRef<string | null>(null);
  useEffect(() => { shownUrl.current = result?.url ?? null; }, [result]);
  useEffect(() => () => { if (shownUrl.current) URL.revokeObjectURL(shownUrl.current); }, []);

  const customOk = isMonth(from) && isMonth(to) && from <= to;
  const period: BundlePeriod | null = mode === 'rolling' ? rolling : mode === 'custom' ? (customOk ? { from, to } : null) : null;
  const invalid = mode === 'custom' && !customOk;
  const coverage = useMemo(() => (invalid ? [] : carrierCoverage(rows, { period, postedOnly })), [rows, period?.from, period?.to, postedOnly, invalid]); // eslint-disable-line react-hooks/exhaustive-deps
  const totalSelected = coverage.reduce((a, c) => a + c.statements, 0);

  const build = async (payer: string | null) => {
    const sel = bundleSelection(rows, { payer, period, postedOnly });
    if (!sel.length) { setError('No statements match this choice.'); return; }
    setError(null); cancelled.current = false;
    setResult((r) => { if (r) URL.revokeObjectURL(r.url); return null; });
    const scope = payer ?? 'All carriers';
    setJob({ scope, done: 0, total: sel.length });
    try {
      const mod = await import('@asm/shared/statement-bundle');
      const items: BundleItem[] = new Array(sel.length);
      let done = 0, next = 0;
      const fetchOne = async (i: number) => {
        const st = sel[i];
        try {
          if (!st.hasOriginal) items[i] = { statement: st, source: { kind: 'missing', reason: 'Original not stored - contact the agency.' } };
          else if (st.fileType === 'xlsx' || st.fileType === 'csv') {
            const r = await api.getReviewerData<{ statement: ReviewerStatementDetail }>('statement', st.id);
            items[i] = { statement: st, source: { kind: 'lines', detail: r.statement } };
          } else {
            const f = await api.getReviewerStatementFile(st.id);
            items[i] = { statement: st, source: f.contentType === 'application/pdf' ? { kind: 'pdf', bytes: base64Bytes(f.base64) } : { kind: 'missing', reason: 'Not a PDF - use Download original.' } };
          }
        } catch (e) {
          items[i] = { statement: st, source: { kind: 'missing', reason: `Could not be loaded (${e instanceof Error ? e.message.slice(0, 60) : 'error'}) - try again.` } };
        }
        done += 1;
        setJob({ scope, done, total: sel.length });
      };
      // Three at a time: quick, without flooding the functions.
      await Promise.all(Array.from({ length: Math.min(3, sel.length) }, async () => {
        while (next < sel.length && !cancelled.current) await fetchOne(next++);
      }));
      if (cancelled.current) return;
      const r = await mod.buildStatementBundle(items, {
        agencyName: settings?.agencyName ?? 'Agency', scope, periodLabel: periodLabel(period), preparedFor: organization || 'due diligence',
        generatedAt: new Date().toISOString(), separators,
      });
      const name = bundleDownloadName(payer, period, isoToday());
      const blob = new Blob([r.bytes as BlobPart], { type: 'application/pdf' });
      setResult({
        url: URL.createObjectURL(blob), blob, name,
        summary: `${r.included} statement${r.included === 1 ? '' : 's'} · ${r.pages} pages${r.printedFromLines ? ` · ${r.printedFromLines} spreadsheet statement${r.printedFromLines === 1 ? '' : 's'} printed from lines` : ''}`,
        missing: r.notIncluded.map((n) => `${n.statement.payer} ${n.statement.statementMonth ? formatMonth(n.statement.statementMonth) : 'undated'}: ${n.reason}`),
      });
    } catch (e) {
      setError(e instanceof Error ? `The PDF could not be prepared: ${e.message}` : 'The PDF could not be prepared.');
    } finally {
      setJob(null);
    }
  };
  const print = () => {
    try { frame.current?.contentWindow?.focus(); frame.current?.contentWindow?.print(); } catch { setError('Use the printer button in the viewer, or download the PDF and print it.'); }
  };

  return (
    <Section title="Print statements in bulk">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Period</span>
          <select className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="rolling">Rolling 12 months ({periodLabel(rolling)})</option>
            <option value="all">All months</option>
            <option value="custom">Choose months…</option>
          </select>
        </label>
        {mode === 'custom' && (
          <>
            <label className="block"><span className="mb-1 block text-xs font-medium text-slate-600">From</span><input type="month" className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="block"><span className="mb-1 block text-xs font-medium text-slate-600">To</span><input type="month" className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          </>
        )}
        <label className="flex items-center gap-2 pb-2"><input type="checkbox" checked={postedOnly} onChange={(e) => setPostedOnly(e.target.checked)} /> Posted statements only</label>
        <label className="flex items-center gap-2 pb-2"><input type="checkbox" checked={separators} onChange={(e) => setSeparators(e.target.checked)} /> Separator page before each statement</label>
        <span className="flex-1" />
        <Button disabled={!!job || invalid || !totalSelected} onClick={() => void build(null)}>All carriers — one PDF ({totalSelected})</Button>
      </div>
      {invalid && <p className="mt-2 text-xs text-red-700">Choose a From month on or before the To month.</p>}
      <p className="mt-2 text-xs text-slate-500">Each PDF starts with an index (carrier, month, status, carrier total, posted, page). Carrier PDFs are reproduced unchanged; Excel/CSV statements are printed from their lines. Statements are in carrier and month order.</p>
      <ErrorNote message={error} />
      {job && (
        <div className="mt-3 flex items-center gap-3 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
          <span>Preparing {job.scope}: {job.done} of {job.total} statements…</span>
          <Button size="sm" variant="ghost" onClick={() => { cancelled.current = true; }}>Cancel</Button>
        </div>
      )}
      {result && (
        <div className="mt-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <b>{result.name}</b><span className="text-slate-600">{result.summary}</span>
            <span className="flex-1" />
            <Button size="sm" onClick={print}>Print</Button>
            <Button size="sm" variant="secondary" onClick={() => saveBlob(result.name, result.blob)}>Download PDF</Button>
            <Button size="sm" variant="ghost" onClick={() => setResult((r) => { if (r) URL.revokeObjectURL(r.url); return null; })}>Close</Button>
          </div>
          {result.missing.length > 0 && (
            <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <b>Not included ({result.missing.length}) — also listed on the PDF's index:</b>
              {result.missing.map((m, i) => <div key={i}>{m}</div>)}
            </div>
          )}
          <iframe ref={frame} title="Statements to print" src={result.url} className="h-[75vh] w-full rounded border border-slate-200" />
        </div>
      )}
      <table className="mt-4 min-w-full text-sm">
        <thead><tr className="text-left text-xs uppercase text-slate-500"><th>Carrier / wholesaler</th><th className="text-right">Statements</th><th className="text-right">Months with a statement</th><th>Months with none</th><th /></tr></thead>
        <tbody>
          {coverage.map((c) => (
            <tr key={c.payer} className="border-t border-slate-100 align-top">
              <td className="py-1.5">{c.payer}</td>
              <td className="text-right">{c.statements}{c.withOriginal < c.statements && <span className="text-xs text-amber-700"> ({c.statements - c.withOriginal} without original)</span>}</td>
              <td className="text-right">{period ? `${c.monthsCovered} of ${monthsBetween(period)}` : c.monthsCovered}</td>
              <td className="px-3 text-xs text-slate-600">{c.missingMonths.length ? c.missingMonths.map(formatMonth).join(', ') : period ? '—' : ''}</td>
              <td className="text-right"><Button size="sm" variant="secondary" disabled={!!job} onClick={() => void build(c.payer)}>{job?.scope === c.payer ? 'Preparing…' : 'Print PDF'}</Button></td>
            </tr>
          ))}
          {!coverage.length && <tr><td colSpan={5} className="py-2 text-sm text-slate-500">No statements in this period.</td></tr>}
        </tbody>
      </table>
    </Section>
  );
}

function StatementDetailView({ statementId, onClose }: { statementId: string; onClose: () => void }) {
  const [d, setD] = useState<ReviewerStatementDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>('load');
  const [viewer, setViewer] = useState<string | null>(null);
  // The detail opens below the statement list: bring it into view, so opening never looks like nothing happened.
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => { panel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [statementId]);
  useEffect(() => {
    api.getReviewerData<{ statement: ReviewerStatementDetail }>('statement', statementId)
      .then((r) => setD(r.statement)).catch((e) => setError(e instanceof Error ? e.message : 'Could not load')).finally(() => setBusy(null));
    return () => { setViewer((u) => { if (u) URL.revokeObjectURL(u); return null; }); };
  }, [statementId]);
  const original = async (mode: 'view' | 'download') => {
    setError(null); setBusy(mode);
    try {
      const r = await api.getReviewerStatementFile(statementId);
      const blob = originalBlob(r);
      if (mode === 'download' || r.contentType !== 'application/pdf') saveBlob(r.downloadName, blob);
      else setViewer((u) => { if (u) URL.revokeObjectURL(u); return URL.createObjectURL(blob); });
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not open the original'); } finally { setBusy(null); }
  };
  const csv = async () => {
    setError(null); setBusy('csv');
    try { const r = await api.getReviewerExport('statement', statementId); download(r.downloadName, r.csv); } catch (e) { setError(e instanceof Error ? e.message : 'Download failed'); } finally { setBusy(null); }
  };
  const st = d?.statement;
  return (
    <div ref={panel} className="scroll-mt-4">
    <Card title={st ? `${st.payer} — ${st.statementMonth ? formatMonth(st.statementMonth) : 'undated'}` : 'Statement'}
      actions={<div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={!!busy || !st?.hasOriginal} title={st && !st.hasOriginal ? 'The original document was not stored for this statement.' : undefined} onClick={() => void original('view')}>{busy === 'view' ? 'Opening…' : 'View original'}</Button>
        <Button size="sm" variant="secondary" disabled={!!busy || !st?.hasOriginal} onClick={() => void original('download')}>{busy === 'download' ? 'Preparing…' : 'Download original'}</Button>
        <Button size="sm" variant="secondary" disabled={!!busy || !d} onClick={() => void csv()}>{busy === 'csv' ? 'Preparing…' : 'Statement detail (CSV)'}</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>}>
      <ErrorNote message={error} />
      {busy === 'load' && <p className="text-sm text-slate-500">Loading…</p>}
      {st && !st.hasOriginal && <p className="mb-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">The carrier's original document was not stored for this statement. Contact the agency for a copy.</p>}
      {viewer && <iframe title="Original statement" src={viewer} className="mb-3 h-[75vh] w-full rounded border border-slate-200" />}
      {d && st && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Badge tone={STATUS_TONE[st.status]}>{STATUS_SHORT[st.status]}</Badge>
            <span>Carrier printed total <b><Money cents={d.carrierPrinted.statementTotalCents} /></b></span>
            <span>Extracted <b><Money cents={st.extractedCents} /></b></span>
            <span>Posted <b><Money cents={st.postedCents} /></b></span>
            <span>{st.reconciled ? <Badge tone="green">Reconciles to carrier total</Badge> : <Badge tone="red">Does not reconcile</Badge>}</span>
          </div>
          {st.checks.length > 0 && (
            <table className="min-w-full text-sm"><thead><tr className="text-left text-xs uppercase text-slate-500"><th>Check</th><th className="text-right">Carrier printed</th><th className="text-right">Extracted</th><th className="text-right">Difference</th><th /></tr></thead><tbody>
              {st.checks.map((c, i) => <tr key={i} className="border-t border-slate-100"><td className="py-1">{c.label}</td><td className="text-right"><Money cents={c.carrierPrintedCents} /></td><td className="text-right"><Money cents={c.extractedCents} /></td><td className="text-right"><Money cents={c.differenceCents} /></td><td className="pl-2">{c.ok ? <Badge tone="green">OK</Badge> : <Badge tone="red">Differs</Badge>}</td></tr>)}
            </tbody></table>
          )}
          <DataTable rows={d.lines.map((l) => ({ ...l, id: String(l.lineNo) }))} searchText={(l) => `${l.insured} ${l.policyNumber} ${l.transactionCode} ${l.matchedClient ?? ''}`} pageSize={100}
            columns={[
              { key: 'n', header: 'Line', render: (l) => l.lineNo, sort: (l) => l.lineNo },
              { key: 'ins', header: 'Insured (as printed)', render: (l) => l.insured || '—', sort: (l) => l.insured },
              { key: 'pol', header: 'Policy', render: (l) => l.policyNumber || '—' },
              { key: 'code', header: 'Transaction', render: (l) => l.transactionCode || l.transactionType },
              { key: 'eff', header: 'Effective', render: (l) => l.effectiveDate ?? '—' },
              { key: 'pfc', header: 'Premium for commission', align: 'right', render: (l) => <Money cents={l.premiumForCommissionCents} /> },
              { key: 'tp', header: 'Transaction premium', align: 'right', render: (l) => <Money cents={l.transactionPremiumCents} /> },
              { key: 'rate', header: 'Rate', align: 'right', render: (l) => (l.rateBps === null ? '—' : `${(l.rateBps / 100).toFixed(2)}%`) },
              { key: 'comm', header: 'Commission', align: 'right', render: (l) => <Money cents={l.commissionCents} />, sort: (l) => l.commissionCents ?? 0 },
              { key: 'fee', header: 'Fee', align: 'right', render: (l) => <Money cents={l.feeCents} /> },
              { key: 'm', header: 'Matched policy', render: (l) => (l.matched ? `${l.matchedPolicyNumber ?? ''} · ${l.matchedClient ?? ''}` : <Badge tone="slate">Not matched</Badge>) },
            ]} />
          {d.adjustments.length > 0 && (
            <table className="min-w-full text-sm"><thead><tr className="text-left text-xs uppercase text-slate-500"><th>Adjustment</th><th>Kind</th><th className="text-right">Amount</th></tr></thead><tbody>
              {d.adjustments.map((a, i) => <tr key={i} className="border-t border-slate-100"><td className="py-1">{a.label}</td><td>{a.kind}</td><td className="text-right"><Money cents={a.amountCents} /></td></tr>)}
            </tbody></table>
          )}
          <p className="text-xs text-slate-600">{d.totals.lines} lines · commission <Money cents={d.totals.commissionCents} /> · adjustments <Money cents={d.totals.adjustmentsCents} /> · premium for commission <Money cents={d.totals.premiumForCommissionCents} />. Commission amounts are the full amounts paid by the carrier.</p>
        </div>
      )}
    </Card>
    </div>
  );
}

function BookView({ b }: { b: ReviewerBook }) {
  return (
    <Section title={`Policies (${b.policies.length}: ${Object.entries(b.policiesByStatus).map(([k, v]) => `${v} ${k}`).join(', ')}) · clients (${b.clients.length})`}>
      <DataTable rows={b.policies} searchText={(p) => `${p.client} ${p.policyNumber} ${p.carrier} ${p.policyType} ${p.statusLabel}`} pageSize={50}
        columns={[
          { key: 'client', header: 'Client', render: (p) => p.client, sort: (p) => p.client },
          { key: 'num', header: 'Policy', render: (p) => p.policyNumber, sort: (p) => p.policyNumber },
          { key: 'carrier', header: 'Carrier', render: (p) => p.carrier + (p.wholesaler ? ` (via ${p.wholesaler})` : ''), sort: (p) => p.carrier },
          { key: 'type', header: 'Type', render: (p) => p.policyType || p.line },
          { key: 'term', header: 'Term', render: (p) => `${p.effectiveDate ?? '—'} → ${p.expirationDate ?? '—'}` },
          { key: 'status', header: 'Status', render: (p) => <Badge tone={p.status === 'active' ? 'green' : p.status === 'pending' ? 'blue' : 'slate'}>{p.statusLabel}</Badge>, sort: (p) => p.status },
          { key: 'prem', header: 'Annual premium', align: 'right', render: (p) => <Money cents={p.annualPremiumCents} /> },
          { key: 'comm', header: 'Posted commission (period)', align: 'right', render: (p) => <Money cents={p.windowCommissionCents} />, sort: (p) => p.windowCommissionCents },
        ]} />
    </Section>
  );
}

function CarriersView({ rows }: { rows: ReviewerCarrier[] }) {
  return (
    <Section title="Insurance carriers and wholesalers">
      <DataTable rows={rows} searchText={(c) => c.name} pageSize={50}
        columns={[
          { key: 'name', header: 'Name', render: (c) => c.name, sort: (c) => c.name },
          { key: 'kind', header: 'Kind', render: (c) => c.kind },
          { key: 'method', header: 'Commission paid', render: (c) => (c.commissionMethod === 'retained' ? 'Retained from premium' : 'By statement') },
          { key: 'status', header: 'Status', render: (c) => c.status },
        ]} />
    </Section>
  );
}

function TransactionsView({ rows }: { rows: ReviewerTransaction[] }) {
  return (
    <Section title={`Posted transactions in the reporting period (${rows.length})`}>
      <DataTable rows={rows} searchText={(t) => `${t.payer} ${t.client} ${t.policyNumber} ${t.category}`} pageSize={50}
        columns={[
          { key: 'period', header: 'Period', render: (t) => formatMonth(t.statementPeriod), sort: (t) => t.statementPeriod },
          { key: 'payer', header: 'Paid by', render: (t) => t.payer, sort: (t) => t.payer },
          { key: 'client', header: 'Client', render: (t) => t.client || '—' },
          { key: 'policy', header: 'Policy', render: (t) => t.policyNumber || '—' },
          { key: 'cat', header: 'Category', render: (t) => t.category },
          { key: 'amt', header: 'Amount', align: 'right', render: (t) => <Money cents={t.amountCents} />, sort: (t) => t.amountCents },
          { key: 'st', header: '', render: (t) => (t.isReversal ? <Badge tone="slate">Reversal</Badge> : t.postingStatus === 'reversed' ? <Badge tone="slate">Reversed</Badge> : null) },
        ]} />
    </Section>
  );
}
