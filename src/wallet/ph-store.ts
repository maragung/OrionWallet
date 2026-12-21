/**
 * Public-history persistence layer (own IndexedDB database).
 *
 * Ported from webcli's LevelDB-backed public history store. This is a
 * SEPARATE database ("orion-public-history") from wallet/storage.ts's
 * "orion-wallet" — the two must never share stores or upgrades.
 *
 * Object stores:
 *   - span: key `${chainId}:${addr}`            → Span
 *   - pos:  key `${chainId}:${addr}:${place(position)}` → hash
 *   - row:  key `${chainId}:${hash}`            → PublicHistoryRow
 *
 * Positions are zero-padded to 15 digits (`place`) so an IDB key-range
 * query over the `${chainId}:${addr}:` prefix enumerates them in numeric
 * order.
 */

import { openDB, type IDBPDatabase } from 'idb';
import {
  type Span,
  type Frame,
  type Fit,
  frameTop,
  validFrame,
  merge,
  resetSpan,
  place,
} from '../api/public-history';

const DB_NAME = 'orion-public-history';
const DB_VERSION = 1;

/** One stored history row. `status` and optional fields are carried verbatim. */
export interface PublicHistoryRow {
  hash: string;
  from: string;
  to: string;
  amount_raw: string;
  op_type: string;
  status: string;
  timestamp?: number;
  reject_reason?: string;
  encrypted_data?: string;
  [key: string]: unknown;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('span')) db.createObjectStore('span');
        if (!db.objectStoreNames.contains('pos')) db.createObjectStore('pos');
        if (!db.objectStoreNames.contains('row')) db.createObjectStore('row');
      },
    });
  }
  return dbPromise;
}

/** Reset the cached connection (tests only). */
export async function closePhDb(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

// ----- keys -----------------------------------------------------------------

const spanKey = (chainId: string, addr: string): string => `${chainId}:${addr}`;
const posKey = (chainId: string, addr: string, position: number): string =>
  `${chainId}:${addr}:${place(position)}`;
const rowKey = (chainId: string, hash: string): string => `${chainId}:${hash}`;

// ----- span -----------------------------------------------------------------

/** Read the cached span, enforcing its invariants; null when absent/invalid. */
export async function readSpan(chainId: string, addr: string): Promise<Span | null> {
  const db = await getDb();
  const raw = (await db.get('span', spanKey(chainId, addr))) as Span | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const { lo, hi, total, older_lo, older_hi } = raw;
  if (typeof lo !== 'number' || typeof hi !== 'number' || typeof total !== 'number') return null;
  if (typeof older_lo !== 'number' || typeof older_hi !== 'number') return null;
  if (lo < 0 || lo > hi || hi > total) return null;
  if (older_lo < 0 || older_lo > older_hi) return null;
  const hasOlder = older_lo > 0 || older_hi > 0;
  if (hasOlder && older_hi > lo) return null;
  return raw;
}

// ----- applyPage -------------------------------------------------------------

export type ApplyResult = { hasValue: true; span: Span } | null;

/**
 * Persist one fetched page against the cached state, in a single readwrite
 * transaction. Returns null when the page is refused (precondition failure or
 * merge chose a reset that could not be computed) — in that case NOTHING is
 * written. A reset clears every pos key of the scope but keeps rows.
 */
export async function applyPage(
  chainId: string,
  addr: string,
  frame: Frame,
  rows: Record<string, unknown>[],
): Promise<ApplyResult> {
  // Preconditions — checked before opening the transaction.
  if (!Array.isArray(rows) || rows.length !== frame.count) return null;
  if (!validFrame(frame)) return null;
  for (const r of rows) {
    if (!r || typeof r !== 'object') return null;
    const h = (r as Record<string, unknown>).hash;
    if (typeof h !== 'string' || h.length === 0) return null;
  }

  const db = await getDb();
  const scopePrefix = `${chainId}:${addr}:`;

  const tx = db.transaction(['span', 'pos', 'row'], 'readwrite');
  try {
    const held = (await tx.objectStore('span').get(spanKey(chainId, addr))) as Span | null;

    // Fit: compare each incoming row against the hash already cached at that
    // position. Row k (index within the page) lands at position top-1-k.
    const top = frameTop(frame);
    let conflict = false;
    let anchored = false;
    let older = false;
    let older_conflict = false;
    for (let k = 0; k < rows.length; k++) {
      const position = top - 1 - k;
      const hash = rows[k].hash as string;
      const known = (await tx.objectStore('pos').get(posKey(chainId, addr, position))) as
        string | undefined;
      const inside = held ? position >= held.lo && position < held.hi : false;
      const inOlder = held ? position >= held.older_lo && position < held.older_hi : false;
      const same = known === hash;
      if (inside) {
        if (same) anchored = true;
        else conflict = true;
      }
      if (inOlder) {
        if (same) older = true;
        else older_conflict = true;
      }
    }
    const fit: Fit = { conflict, anchored, older, older_conflict };

    const next = merge(held, frame, fit);
    const doReset = !!held && resetSpan(held, frame, fit);

    // A reset drops every cached position of this scope.
    if (doReset) {
      const posStore = tx.objectStore('pos');
      const range = IDBKeyRange.bound(scopePrefix, scopePrefix + '\uffff');
      let cursor = await posStore.openCursor(range);
      while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
    }

    // Rows: put only-if-absent.
    const rowStore = tx.objectStore('row');
    const posStore = tx.objectStore('pos');
    for (let k = 0; k < rows.length; k++) {
      const position = frameTop(frame) - 1 - k;
      const hash = rows[k].hash as string;
      const existing = await rowStore.get(rowKey(chainId, hash));
      if (existing === undefined) {
        await rowStore.put(rows[k], rowKey(chainId, hash));
      }
      await posStore.put(hash, posKey(chainId, addr, position));
    }

    await tx.objectStore('span').put(next, spanKey(chainId, addr));
    await tx.done;
    return { hasValue: true, span: next };
  } catch {
    await tx.done.catch(() => undefined);
    return null;
  }
}

// ----- viewPage --------------------------------------------------------------

/**
 * Read cached rows for the window [start, hi-offset). Positions are read
 * from `hi - offset - 1` downward to `start(span, offset, limit)`; any hole
 * yields [] (the caller must sync and retry).
 */
export async function viewPage(
  chainId: string,
  addr: string,
  offset: number,
  limit: number,
): Promise<PublicHistoryRow[]> {
  const db = await getDb();
  const held = await readSpan(chainId, addr);
  if (!held) return [];
  const from = Math.max(held.lo, held.hi - offset - limit);
  const out: PublicHistoryRow[] = [];
  for (let position = held.hi - offset - 1; position >= from; position--) {
    if (position < held.lo || position >= held.hi) return [];
    const hash = (await db.get('pos', posKey(chainId, addr, position))) as string | undefined;
    if (!hash) return [];
    const row = (await db.get('row', rowKey(chainId, hash))) as PublicHistoryRow | undefined;
    if (!row) return [];
    out.push(row);
  }
  return out;
}
