import { addMonths, formatMonth, isMonth, trailingTwelveStart, windowMonths, type IsoDate, type Month } from '../period.js';
import type { ReviewerSettings, ReviewerStatement } from './reviewerViews.js';

/**
 * Bulk printing of commission statements in the reviewer portal: which statements go into a printable
 * bundle (carrier, period, posted only), and how completely each carrier's months are covered.
 * Pure functions on the allowlisted reviewer statement list — nothing here reads or writes data.
 */

export interface BundlePeriod { from: Month; to: Month }
export interface BundleFilter {
  /** Paying carrier / wholesaler name as listed to reviewers; null = every carrier. */
  payer: string | null;
  /** null = every month (undated statements included). */
  period: BundlePeriod | null;
  postedOnly: boolean;
}

/**
 * The rolling 12 months: the agency's snapshot window when it is set (the period the commission summary
 * covers), otherwise the 12 complete months before today.
 */
export function rollingTwelvePeriod(settings: Pick<ReviewerSettings, 'snapshotStartMonth' | 'snapshotMonths'> | null | undefined, today: IsoDate): BundlePeriod {
  const start = settings?.snapshotStartMonth && isMonth(settings.snapshotStartMonth) ? settings.snapshotStartMonth : trailingTwelveStart(today);
  const months = settings?.snapshotStartMonth && settings.snapshotMonths > 0 ? settings.snapshotMonths : 12;
  return { from: start, to: addMonths(start, months - 1) };
}

export function periodLabel(p: BundlePeriod | null): string {
  return p ? `${formatMonth(p.from)} – ${formatMonth(p.to)}` : 'All months';
}

const inPeriod = (m: Month | null, p: BundlePeriod | null) => (p ? !!m && isMonth(m) && m >= p.from && m <= p.to : true);

/** Print order: carrier, then month (oldest first), then statement date; undated statements last. */
export function bundleSelection(rows: ReviewerStatement[], f: BundleFilter): ReviewerStatement[] {
  return rows
    .filter((r) => (f.payer === null || r.payer === f.payer) && inPeriod(r.statementMonth, f.period) && (!f.postedOnly || r.status === 'posted'))
    .slice()
    .sort((a, b) => a.payer.localeCompare(b.payer)
      || (a.statementMonth ?? '9999-99').localeCompare(b.statementMonth ?? '9999-99')
      || (a.statementDate ?? '').localeCompare(b.statementDate ?? '')
      || a.id.localeCompare(b.id));
}

export interface CarrierCoverage {
  payer: string;
  statements: number;
  /** Statements whose original document is stored. */
  withOriginal: number;
  monthsCovered: number;
  /** Months of the period with no statement from this carrier (empty when the period is "all months"). */
  missingMonths: Month[];
}

/** One row per carrier with at least one statement matching the filter (payer ignored). */
export function carrierCoverage(rows: ReviewerStatement[], f: Omit<BundleFilter, 'payer'>): CarrierCoverage[] {
  const sel = bundleSelection(rows, { ...f, payer: null });
  const months = f.period ? windowMonths(f.period.from, monthsBetween(f.period)) : [];
  const by = new Map<string, ReviewerStatement[]>();
  for (const r of sel) by.set(r.payer, [...(by.get(r.payer) ?? []), r]);
  return [...by.entries()].map(([payer, list]) => {
    const have = new Set(list.map((r) => r.statementMonth).filter((m): m is Month => !!m));
    return {
      payer,
      statements: list.length,
      withOriginal: list.filter((r) => r.hasOriginal).length,
      monthsCovered: have.size,
      missingMonths: months.filter((m) => !have.has(m)),
    };
  }).sort((a, b) => a.payer.localeCompare(b.payer));
}

export function monthsBetween(p: BundlePeriod): number {
  const [fy, fm] = p.from.split('-').map(Number);
  const [ty, tm] = p.to.split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) + 1);
}

/** Download name for a bundle: neutral (carrier, period, date). */
export function bundleDownloadName(payer: string | null, p: BundlePeriod | null, date: IsoDate): string {
  const base = `Commission statements ${payer ?? 'all carriers'} ${p ? `${p.from} to ${p.to}` : 'all months'} ${date}`;
  return `${base.replace(/[^A-Za-z0-9 .&()-]+/g, ' ').replace(/\s+/g, ' ').trim()}.pdf`;
}
