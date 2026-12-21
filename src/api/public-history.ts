/**
 * Public history port (webcli 0.07.00 lib/public_history.hpp, main.cpp:4773-4952,
 * main.cpp:766-770, display_values.hpp transaction_terms).
 *
 * Two layers:
 *  1. Pure geometry + mapping helpers (this file, upper section) — no I/O.
 *  2. Networked sync drivers (this file, lower section) + the IndexedDB
 *     persistence layer (src/wallet/ph-store.ts).
 *
 * Positions count from the BOTTOM of history: position 0 is the oldest
 * transaction. A `Span` records which positions are cached locally.
 */

import type { RpcClient } from '../rpc/client';
import { isValidAddress } from '../crypto/address';
import { applyPage, readSpan, type PublicHistoryRow } from '../wallet/ph-store';

// ---------------------------------------------------------------------------
// Geometry types
// ---------------------------------------------------------------------------

export interface Span {
  /** Positions count from the BOTTOM of history (0 = oldest). */
  lo: number;
  hi: number;
  /** Total number of transactions the node reports for the address. */
  total: number;
  /** Second (older) cached band that may sit below `lo`. */
  older_lo: number;
  older_hi: number;
}

export interface Frame {
  total: number;
  offset: number;
  count: number;
  limit: number;
}

export interface Fit {
  conflict: boolean;
  anchored: boolean;
  older: boolean;
  older_conflict: boolean;
}

// ---------------------------------------------------------------------------
// Frame helpers (pure)
// ---------------------------------------------------------------------------

export function frameTop(f: Frame): number {
  return f.total - f.offset;
}

export function frameBottom(f: Frame): number {
  return frameTop(f) - f.count;
}

export function validFrame(f: Frame): boolean {
  if (f.total < 0 || f.offset < 0 || f.count < 0) return false;
  if (f.limit <= 0) return false;
  if (f.count > f.limit) return false;
  const bottom = frameBottom(f);
  if (bottom < 0) return false;
  // A short page must reach the bottom of history; a full page is fine
  // wherever it lands.
  return f.count === f.limit || bottom === 0;
}

export function frameHead(f: Frame): boolean {
  return f.offset === 0 && f.count > 0;
}

/** Where `viewPage` should start reading for a span + page request. */
export function start(s: Span, offset: number, limit: number): number {
  return Math.max(s.lo, s.hi - offset - limit);
}

export function covers(held: Span | null, offset: number, limit: number): boolean {
  if (!held || offset < 0 || limit < 1) return false;
  const want = held.hi - offset;
  if (want <= 0) return true;
  return want - limit >= held.lo || held.lo === 0;
}

export function complete(held: Span | null): boolean {
  return !!held && held.lo === 0 && held.hi === held.total;
}

/** Zero-pad a position so lexicographic IDB key order matches numeric order. */
export function place(pos: number): string {
  return String(pos).padStart(15, '0');
}

// ---------------------------------------------------------------------------
// merge / settle / reset (pure)
// ---------------------------------------------------------------------------

export function settle(span: Span, fit: Fit): Span {
  // 1. The older band being empty or conflicting clears it.
  if (fit.older_conflict || (span.older_lo === 0 && span.older_hi === 0)) {
    return { ...span, older_lo: 0, older_hi: 0 };
  }
  // 2. Held band already sits at or above the older band — disjoint, keep both.
  if (span.lo >= span.older_hi) return span;
  // 3. Frames extend below into the older band: fuse them into the main band.
  if (fit.older) {
    return {
      lo: Math.min(span.lo, span.older_lo),
      hi: span.hi,
      total: span.total,
      older_lo: 0,
      older_hi: 0,
    };
  }
  // 4. Overlap without an extension trigger: drop the ambiguous older band.
  return { ...span, older_lo: 0, older_hi: 0 };
}

export function resetSpan(held: Span | null, frame: Frame, fit: Fit): boolean {
  return (
    !!held &&
    (fit.conflict ||
      (frameHead(frame) && !fit.anchored && !fit.older && frameTop(frame) <= held.hi))
  );
}

export function merge(held: Span | null, frame: Frame, fit: Fit): Span {
  // a. First page ever (or after a reset): the frame alone is the new span.
  if (!held || resetSpan(held, frame, fit)) {
    return {
      lo: frameBottom(frame),
      hi: frameTop(frame),
      total: frame.total,
      older_lo: 0,
      older_hi: 0,
    };
  }
  const bottom = frameBottom(frame);
  const top = frameTop(frame);
  // b. Frame rows match the cached positions exactly — widen around them.
  if (fit.anchored) {
    return settle(
      {
        lo: Math.min(held.lo, bottom),
        hi: Math.max(held.hi, top),
        total: Math.max(held.total, frame.total),
        older_lo: held.older_lo,
        older_hi: held.older_hi,
      },
      fit,
    );
  }
  // c. Head page extends above the held band: keep the unaffected prefix as
  //    the new older band.
  if (frameHead(frame) && top > held.hi) {
    const kept = Math.min(held.hi, bottom);
    if (kept > held.lo) {
      return { lo: bottom, hi: top, total: held.total, older_lo: held.lo, older_hi: kept };
    }
    return { lo: bottom, hi: top, total: held.total, older_lo: 0, older_hi: 0 };
  }
  // d. Head page that reaches down into the older band: promote it.
  if (frameHead(frame) && fit.older) {
    return {
      lo: Math.min(held.older_lo, bottom),
      hi: Math.max(held.older_hi, top),
      total: frame.total,
      older_lo: 0,
      older_hi: 0,
    };
  }
  // e. Plain below/inside page: extend the main band, then reconcile the
  //    older band.
  return settle(
    {
      lo: held.lo,
      hi: Math.max(held.hi, top),
      total: Math.max(held.total, frame.total),
      older_lo: held.older_lo,
      older_hi: held.older_hi,
    },
    fit,
  );
}

/** Rows with topBound > stamp >= bottomBound, sorted by timestamp DESC (stable). */
export function window(
  rows: PublicHistoryRow[],
  topBound: number,
  bottomBound: number,
): PublicHistoryRow[] {
  const stamped = rows.map((r) => ({
    row: r,
    stamp: typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
  }));
  return stamped
    .filter((s) => s.stamp < topBound && s.stamp >= bottomBound)
    .sort((a, b) => b.stamp - a.stamp)
    .map((s) => s.row);
}

/** Map a raw node row (already validated to have a hash) to the stored shape. */
export function historyRow(raw: Record<string, unknown>, status: string): PublicHistoryRow {
  const hash = typeof raw.hash === 'string' ? raw.hash : String(raw.hash ?? '');
  const opType = typeof raw.op_type === 'string' && raw.op_type ? raw.op_type : 'standard';
  const rawTo = raw.to ?? raw.to_;
  let recipient = '';
  if (typeof rawTo === 'string') {
    if (isValidAddress(rawTo)) recipient = rawTo;
    else if ((rawTo === '' || rawTo) && (opType === 'stealth' || opType === 'multi_exec'))
      recipient = rawTo;
  }
  const rawAmount = raw.amount ?? raw.amount_raw;
  const row: PublicHistoryRow = {
    hash,
    from: typeof raw.from === 'string' ? raw.from : '',
    to: recipient,
    amount_raw:
      typeof rawAmount === 'string'
        ? rawAmount
        : typeof rawAmount === 'number' && Number.isFinite(rawAmount)
          ? String(rawAmount)
          : '0',
    op_type: opType,
    status,
  };
  const ts = raw.timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts)) row.timestamp = ts;
  const reason = raw.reason ?? raw.reject_reason;
  if (typeof reason === 'string' && reason) row.reject_reason = reason;
  // op_type 'call' with encrypted_data 'transfer' → 'transfer' + message.
  const enc = raw.encrypted_data;
  if (opType === 'call' && enc === 'transfer' && typeof raw.message === 'string' && raw.message) {
    row.encrypted_data = 'transfer' + raw.message;
  }
  return row;
}

// ---------------------------------------------------------------------------
// applyTransactionTerms (display_values.hpp)
// ---------------------------------------------------------------------------

const STAGE_STATUSES = new Set([
  'ready',
  'waiting_price',
  'waiting_nonce',
  'waiting_preview',
  'nonce_used',
]);

/** String, non-empty, digits only; no leading zero unless the value is "0". */
function validRawAmount(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!/^\d+$/.test(value)) return false;
  if (value.length > 1 && value.startsWith('0')) return false;
  return true;
}

/** Length-first, then lexicographic — correct for equal-width digit strings. */
function leqRaw(a: string, b: string): boolean {
  if (a.length !== b.length) return a.length < b.length;
  return a <= b;
}

export type TermsView = {
  hash?: string;
  status?: string;
  [key: string]: unknown;
};

export type TermsSource = {
  hash?: string;
  tx_hash?: string;
  status?: string;
  stage_status?: string;
  [key: string]: unknown;
};

/**
 * Copy display terms (stage_status, max_fee/vm_budget, fee_charged_raw) from a
 * lookup result onto a view row. No-op unless both are objects, their statuses
 * are equal, and the source's hash/tx_hash (when present) matches `hash`.
 */
export function applyTransactionTerms(
  view: TermsView | null | undefined,
  source: TermsSource | null | undefined,
  hash: string,
): void {
  if (!view || !source || typeof view !== 'object' || typeof source !== 'object') return;
  if (view.status !== source.status) return;
  const srcHash = typeof source.hash === 'string' ? source.hash : undefined;
  const srcTxHash = typeof source.tx_hash === 'string' ? source.tx_hash : undefined;
  if (srcHash !== undefined && srcHash !== hash) return;
  if (srcTxHash !== undefined && srcTxHash !== hash) return;

  // Pending rows pick up their pipeline stage.
  if (view.status === 'pending' && typeof source.stage_status === 'string') {
    if (STAGE_STATUSES.has(source.stage_status)) {
      (view as Record<string, unknown>).stage_status = source.stage_status;
    }
  }

  const hasOu = 'ou' in source;
  const maxFee = source.max_fee;
  const vmBudget = source.vm_budget;
  const bothValid = validRawAmount(maxFee) && validRawAmount(vmBudget);
  if (bothValid && !hasOu) {
    (view as Record<string, unknown>).max_fee = maxFee;
    (view as Record<string, unknown>).vm_budget = vmBudget;
  }

  // Fee charged on terminal rows, capped by max_fee.
  const status = view.status;
  if ((status === 'confirmed' || status === 'rejected') && validRawAmount(source.fee_charged_raw)) {
    const ceiling = validRawAmount(maxFee) ? (maxFee as string) : null;
    if (ceiling !== null && leqRaw(source.fee_charged_raw as string, ceiling)) {
      (view as Record<string, unknown>).fee_charged_raw = source.fee_charged_raw;
    }
  }
}

// ---------------------------------------------------------------------------
// Networked page fetchers
// ---------------------------------------------------------------------------

const INT_MAX = 2_147_483_647;

export interface FetchedPage {
  total: number;
  offset: number;
  count: number;
  limit: number;
  rows: Record<string, unknown>[];
  whole: boolean;
}

/** True when the raw envelope is a usable octra_transactionsByAddress page. */
function parsePublicPage(raw: unknown): { total: number; transactions: unknown[] } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.transactions)) return null;
  const t = obj.total;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 0 || t > INT_MAX) return null;
  for (const r of obj.transactions) {
    if (!r || typeof r !== 'object') return null;
    const h = (r as Record<string, unknown>).hash;
    if (typeof h !== 'string' || h.length === 0) return null;
  }
  return { total: t, transactions: obj.transactions };
}

/** Scanner code 110 — the address's history is not indexed yet. */
const PENDING_CODE = 110;
const PENDING_MESSAGE = 'address history pending';

/** True when an RPC error is the code-110 address-history-pending condition. */
function isPendingHistoryError(error: string | undefined): boolean {
  if (!error) return false;
  if (error.includes(PENDING_MESSAGE)) return true;
  // When the node sends only the code, the JSON-RPC layer renders the error
  // as "RPC error code 110" — accept that exact form too.
  return error === `RPC error code ${PENDING_CODE}`;
}

export class PublicHistoryPendingError extends Error {
  constructor() {
    super(PENDING_MESSAGE);
    this.name = 'PublicHistoryPendingError';
  }
}

/** Fetch one page; throws PublicHistoryPendingError for code 110. */
export async function fetchPublicPage(
  rpc: RpcClient,
  addr: string,
  limit: number,
  offset: number,
): Promise<FetchedPage> {
  const r = await rpc.rpcCall<unknown>('octra_transactionsByAddress', [addr, limit, offset]);
  if (!r.ok) {
    if (isPendingHistoryError(r.error)) throw new PublicHistoryPendingError();
    throw new Error(`octra_transactionsByAddress failed: ${r.error ?? 'unknown'}`);
  }
  const parsed = parsePublicPage(r.result);
  if (!parsed) throw new Error('octra_transactionsByAddress returned a malformed page');
  return {
    total: parsed.total,
    offset,
    count: parsed.transactions.length,
    limit,
    rows: parsed.transactions as Record<string, unknown>[],
    whole: false,
  };
}

/** Fetch all rejected rows (up to 10 pages of 100, offset 0..900 step 100). */
export async function fetchRejected(
  rpc: RpcClient,
  addr: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; offset <= 900; offset += 100) {
    if (out.length >= 1000) break;
    const r = await rpc.rpcCall<unknown>('octra_rejectedByAddress', [addr, 100, offset]);
    if (!r.ok || !r.result) break;
    const raw = r.result;
    const rows: unknown[] = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).rejected)
        ? ((raw as Record<string, unknown>).rejected as unknown[])
        : [];
    if (rows.length === 0) break;
    const hasMore =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).has_more !== false
        : true;
    for (const row of rows) {
      if (row && typeof row === 'object') out.push(row as Record<string, unknown>);
    }
    if (hasMore === false) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sync drivers
// ---------------------------------------------------------------------------

export interface SyncedPage extends FetchedPage {
  stored: boolean;
}

/** Map node rows to the stored PublicHistoryRow shape before persisting. */
function mapRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((r) =>
    historyRow(r, typeof r.status === 'string' && r.status ? r.status : 'confirmed'),
  );
}

/**
 * Fetch pages downward from the head until the cached span is covered.
 * Returns the first (newest) page fetched, with `stored` set when it was
 * persisted. Returns null when the first fetch already fails.
 */
export async function syncPublicHead(
  rpc: RpcClient,
  chainId: string,
  addr: string,
  limit: number,
): Promise<SyncedPage | null> {
  const held = await readSpan(chainId, addr);
  const pages: SyncedPage[] = [];
  let offset = 0;
  for (let round = 0; round <= 5; round++) {
    const size = round === 0 ? Math.max(limit, 50) : 200;
    let page: FetchedPage;
    try {
      page = await fetchPublicPage(rpc, addr, size, offset);
    } catch {
      break;
    }
    pages.push({ ...page, stored: false });
    if (!held) break;
    if (page.count < size) break;
    if (frameBottom({ total: page.total, offset, count: page.count, limit: size }) < held.hi) break;
    offset += page.count - 1; // ONE-ROW OVERLAP
  }
  // Apply pages in REVERSE order (oldest first) so merge sees them bottom-up.
  let stored = false;
  for (let i = pages.length - 1; i >= 0; i--) {
    const p = pages[i];
    const applied = await applyPage(chainId, addr, p, mapRows(p.rows));
    p.stored = !!applied;
    if (!stored && p.stored) stored = true;
  }
  return pages.length > 0 ? pages[0] : null;
}

/** One downward step below the held span. */
export type StepOutcome = 'MOVED' | 'STUCK' | 'FAILED';

export async function stepBelow(
  rpc: RpcClient,
  chainId: string,
  addr: string,
  held: Span,
): Promise<StepOutcome> {
  let page: FetchedPage | null;
  try {
    page = await fetchPublicPage(rpc, addr, 200, held.total - held.lo - 1);
  } catch {
    return 'FAILED';
  }
  if (page && page.total !== held.total) {
    if (page.total <= held.lo) return 'STUCK';
    try {
      page = await fetchPublicPage(rpc, addr, 200, page.total - held.lo - 1);
    } catch {
      return 'FAILED';
    }
  }
  if (!page) return 'FAILED';
  const applied = await applyPage(chainId, addr, page, mapRows(page.rows));
  if (!applied) return 'STUCK';
  const next = await readSpan(chainId, addr);
  if (!next) return 'STUCK';
  return next.lo < held.lo ? 'MOVED' : 'STUCK';
}

/** Walk the span downward until it covers the requested window. */
export async function syncPublicBelow(
  rpc: RpcClient,
  chainId: string,
  addr: string,
  offset: number,
  limit: number,
): Promise<'REACHED' | 'FAILED'> {
  let reach: 'REACHED' | 'FAILED' = 'REACHED';
  for (let round = 0; round < 5; round++) {
    const held = await readSpan(chainId, addr);
    if (!held) return reach;
    if (covers(held, offset, limit)) break;
    const step = await stepBelow(rpc, chainId, addr, held);
    if (step === 'FAILED') return reach;
    reach = 'REACHED';
    if (step !== 'MOVED') break;
  }
  return reach;
}
