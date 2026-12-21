import { describe, it, expect, afterAll } from 'vitest';
import { openDB } from 'idb';
import {
  type Span,
  type Frame,
  type Fit,
  frameTop,
  frameBottom,
  validFrame,
  frameHead,
  start,
  covers,
  complete,
  place,
  settle,
  resetSpan,
  merge,
  window,
  historyRow,
} from '../../src/api/public-history';
import {
  applyPage,
  readSpan,
  viewPage,
  closePhDb,
  type PublicHistoryRow,
} from '../../src/wallet/ph-store';
import { deriveAddressFromPubkey } from '../../src/crypto/address';

// ----- fixtures ---------------------------------------------------------------

const fr = (total: number, offset: number, count: number, limit: number): Frame => ({
  total,
  offset,
  count,
  limit,
});
const sp = (lo: number, hi: number, total: number, older_lo = 0, older_hi = 0): Span => ({
  lo,
  hi,
  total,
  older_lo,
  older_hi,
});
const ft = (over: Partial<Fit> = {}): Fit => ({
  conflict: false,
  anchored: false,
  older: false,
  older_conflict: false,
  ...over,
});

// ---------------------------------------------------------------------------
// Pure geometry: valid / top / bottom / head
// ---------------------------------------------------------------------------

describe('validFrame', () => {
  const CASES: [string, Frame, boolean][] = [
    ['full page at head', fr(10, 0, 5, 5), true],
    ['full page mid-history', fr(10, 3, 5, 5), true],
    ['short page reaching the bottom', fr(10, 8, 2, 5), true],
    ['whole history in one short page', fr(3, 0, 3, 5), true],
    ['single-row history', fr(1, 0, 1, 1), true],
    ['short page NOT reaching the bottom', fr(10, 3, 2, 5), false],
    ['count above limit', fr(10, 0, 6, 5), false],
    ['negative total', fr(-1, 0, 1, 1), false],
    ['negative offset', fr(10, -1, 5, 5), false],
    ['zero limit', fr(10, 0, 0, 0), false],
    ['bottom below zero', fr(3, 1, 5, 5), false],
    ['zero count with positive limit', fr(10, 0, 0, 5), false],
  ];
  it.each(CASES)('%s', (_l, f, expected) => {
    expect(validFrame(f)).toBe(expected);
  });
});

describe('top / bottom / head', () => {
  it('top = total - offset, bottom = top - count', () => {
    const f = fr(100, 30, 20, 50);
    expect(frameTop(f)).toBe(70);
    expect(frameBottom(f)).toBe(50);
  });
  it('bottom of a head page reaching the oldest row is 0', () => {
    expect(frameBottom(fr(7, 0, 7, 7))).toBe(0);
  });
  it('head means offset 0 AND at least one row', () => {
    expect(frameHead(fr(7, 0, 3, 3))).toBe(true);
    expect(frameHead(fr(7, 0, 0, 3))).toBe(false);
    expect(frameHead(fr(7, 2, 3, 3))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// start / covers / complete / place
// ---------------------------------------------------------------------------

describe('start', () => {
  it('clamps the window start to the span floor', () => {
    expect(start(sp(5, 20, 20), 0, 10)).toBe(10);
    expect(start(sp(5, 20, 20), 8, 5)).toBe(7);
    expect(start(sp(5, 20, 20), 15, 10)).toBe(5);
    expect(start(sp(0, 20, 20), 0, 10)).toBe(10);
  });
});

describe('covers', () => {
  const held = sp(5, 10, 10);
  const CASES: [string, Span | null, number, number, boolean][] = [
    ['no span', null, 0, 5, false],
    ['negative offset', held, -1, 5, false],
    ['zero limit', held, 0, 0, false],
    ['window entirely above the head', held, 10, 5, true],
    ['window above the head, overshooting', held, 25, 5, true],
    ['window inside the band', held, 0, 5, true],
    ['window peeking below the band', held, 2, 5, false],
    ['span from the very bottom always covers', sp(0, 10, 10), 9, 1, true],
  ];
  it.each(CASES)('%s', (_l, h, offset, limit, expected) => {
    expect(covers(h, offset, limit)).toBe(expected);
  });
});

describe('complete', () => {
  it('is true only for a whole-history span', () => {
    expect(complete(sp(0, 10, 10))).toBe(true);
    expect(complete(sp(2, 10, 10))).toBe(false);
    expect(complete(sp(0, 8, 10))).toBe(false);
    expect(complete(null)).toBe(false);
  });
});

describe('place', () => {
  it('zero-pads positions to 15 digits', () => {
    expect(place(0)).toBe('000000000000000');
    expect(place(42)).toBe('000000000000042');
    expect(place(999)).toHaveLength(15);
  });
  it('leaves 15-digit positions untouched', () => {
    expect(place(123456789012345)).toBe('123456789012345');
  });
  it('is monotonic: numeric order equals lexicographic order', () => {
    expect(place(7) < place(8)).toBe(true);
    expect(place(9) < place(10)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// settle — all four outcomes
// ---------------------------------------------------------------------------

describe('settle', () => {
  it('1a. empty older band is cleared (identity for the band fields)', () => {
    expect(settle(sp(8, 10, 10, 0, 0), ft())).toEqual(sp(8, 10, 10, 0, 0));
  });
  it('1b. older_conflict clears the band even when it is populated', () => {
    expect(settle(sp(8, 10, 10, 2, 6), ft({ older_conflict: true }))).toEqual(sp(8, 10, 10, 0, 0));
  });
  it('2. held band above the older band keeps both bands', () => {
    expect(settle(sp(6, 10, 10, 2, 6), ft())).toEqual(sp(6, 10, 10, 2, 6));
  });
  it('3. fit.older fuses the older band into the main band', () => {
    expect(settle(sp(5, 10, 10, 2, 6), ft({ older: true }))).toEqual(sp(2, 10, 10, 0, 0));
  });
  it('4. ambiguous overlap without extension drops the older band', () => {
    expect(settle(sp(5, 10, 10, 2, 6), ft())).toEqual(sp(5, 10, 10, 0, 0));
  });
});

// ---------------------------------------------------------------------------
// resetSpan
// ---------------------------------------------------------------------------

describe('resetSpan', () => {
  it('never resets without a held span', () => {
    expect(resetSpan(null, fr(10, 0, 3, 3), ft({ conflict: true }))).toBe(false);
  });
  it('resets on conflict regardless of the frame', () => {
    expect(resetSpan(sp(4, 9, 9), fr(9, 2, 5, 5), ft({ conflict: true }))).toBe(true);
  });
  it('resets when an unanchored head page stays at or below held.hi', () => {
    // head frame, top == held.hi, none of the rows known
    expect(resetSpan(sp(5, 10, 10), fr(10, 0, 3, 3), ft())).toBe(true);
  });
  it('does not reset when the head page reaches above held.hi', () => {
    expect(resetSpan(sp(5, 10, 10), fr(20, 0, 5, 5), ft())).toBe(false);
  });
  it('does not reset when the head page is anchored or extends the older band', () => {
    expect(resetSpan(sp(5, 10, 10), fr(10, 0, 3, 3), ft({ anchored: true }))).toBe(false);
    expect(resetSpan(sp(5, 10, 10, 2, 5), fr(10, 0, 3, 3), ft({ older: true }))).toBe(false);
  });
  it('does not reset for a plain below page without conflict', () => {
    expect(resetSpan(sp(5, 10, 10), fr(10, 3, 5, 5), ft())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// merge — every branch
// ---------------------------------------------------------------------------

describe('merge', () => {
  it('a. no held span: the frame alone becomes the span, fit is ignored', () => {
    expect(merge(null, fr(10, 3, 5, 5), ft({ conflict: true }))).toEqual(sp(2, 7, 10, 0, 0));
    expect(merge(null, fr(10, 0, 5, 5), ft())).toEqual(sp(5, 10, 10, 0, 0));
  });

  it('b. reset via conflict: the conflicting page replaces everything', () => {
    const held = sp(4, 9, 9);
    const out = merge(held, fr(9, 2, 5, 5), ft({ conflict: true }));
    expect(out).toEqual(sp(2, 7, 9, 0, 0));
  });

  it('c. reset via unanchored head at or below held.hi', () => {
    const held = sp(5, 10, 10);
    const out = merge(held, fr(10, 0, 3, 3), ft());
    expect(out).toEqual(sp(7, 10, 10, 0, 0));
  });

  it('d. anchored union widens around the matching rows (settle keeps band)', () => {
    const held = sp(5, 10, 11, 2, 5);
    const out = merge(held, fr(11, 0, 5, 5), ft({ anchored: true }));
    // anchored first: union then settle rule 2 (lo 5 >= older_hi 5) keeps band
    expect(out).toEqual(sp(5, 11, 11, 2, 5));
  });

  it('d2. anchored union without an older band', () => {
    const held = sp(5, 10, 10);
    const out = merge(held, fr(10, 3, 5, 5), ft({ anchored: true }));
    expect(out).toEqual(sp(2, 10, 10, 0, 0));
  });

  it('e. head extension above held.hi — sub-case 1: page fully above the band', () => {
    const held = sp(2, 5, 20);
    const out = merge(held, fr(20, 0, 5, 5), ft());
    // kept = min(5, 15) = 5 > lo 2 → band {older_lo: 2, older_hi: 5}
    expect(out).toEqual(sp(15, 20, 20, 2, 5));
  });

  it('e2. head extension — sub-case 2: page bottom inside the band (kept = bottom)', () => {
    const held = sp(1, 18, 20);
    const out = merge(held, fr(20, 0, 5, 5), ft());
    expect(out).toEqual(sp(15, 20, 20, 1, 15));
  });

  it('e3. head extension — boundary kept === lo drops the band (older_hi would equal lo)', () => {
    const held = sp(15, 18, 20);
    const out = merge(held, fr(20, 0, 5, 5), ft());
    expect(out).toEqual(sp(15, 20, 20, 0, 0));
  });

  it('f. head page that reaches into the older band promotes it', () => {
    const held = sp(6, 20, 20, 2, 6);
    const out = merge(held, fr(20, 0, 4, 4), ft({ older: true }));
    expect(out).toEqual(sp(2, 20, 20, 0, 0));
  });

  it('g. fallback: plain below page extends the band, settle keeps a disjoint older band', () => {
    const held = sp(5, 10, 10, 2, 5);
    const out = merge(held, fr(12, 1, 5, 5), ft());
    expect(out).toEqual(sp(5, 11, 12, 2, 5));
  });

  it('g2. fallback anchored-into-older fuse path (settle rule 3 through merge)', () => {
    const held = sp(6, 10, 20, 2, 6);
    const out = merge(held, fr(20, 10, 5, 5), ft({ anchored: true, older: true }));
    // union lo = min(6, 5) = 5 < older_hi 6, fit.older → fuse
    expect(out).toEqual(sp(2, 10, 20, 0, 0));
  });

  it('g3. fallback drops the older band when the union becomes ambiguous', () => {
    const held = sp(5, 10, 10, 2, 6);
    const out = merge(held, fr(10, 3, 5, 5), ft());
    // fallback widens hi only; lo 5 < older_hi 6 and no extension trigger
    expect(out).toEqual(sp(5, 10, 10, 0, 0));
  });
});

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

describe('window', () => {
  const row = (hash: string, timestamp?: number): PublicHistoryRow => ({
    hash,
    from: '',
    to: '',
    amount_raw: '0',
    op_type: 'standard',
    status: 'confirmed',
    ...(timestamp !== undefined ? { timestamp } : {}),
  });
  const rows = [row('a', 10), row('b', 7), row('c', 5), row('d'), row('e', 0)];

  it('selects topBound > stamp >= bottomBound', () => {
    expect(window(rows, 100, 4).map((r) => r.hash)).toEqual(['a', 'b', 'c']);
    // b stamp 7, c stamp 5: a 6-bound keeps both (7 < 6? no → both in)…
    expect(window(rows, 8, 6).map((r) => r.hash)).toEqual(['b']);
    // …while an 11/0 window takes everything stamped below 11.
    expect(window(rows, 11, 0).map((r) => r.hash)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
  it('treats a missing timestamp as 0', () => {
    expect(window(rows, 11, 0).map((r) => r.hash)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
  it('topBound is exclusive, bottomBound inclusive', () => {
    expect(window(rows, 10, 0).map((r) => r.hash)).toEqual(['b', 'c', 'd', 'e']);
    expect(window(rows, 100, 5).map((r) => r.hash)).toEqual(['a', 'b', 'c']);
  });
  it('sorts by timestamp DESC and is stable for equal stamps', () => {
    // d (stamp 0) precedes e (stamp 0) in the input; the sort must keep them.
    const out = window(rows, 11, 0);
    expect(out.map((r) => r.hash)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

// ---------------------------------------------------------------------------
// historyRow mapping
// ---------------------------------------------------------------------------

describe('historyRow', () => {
  it('maps a node row onto the stored shape with defaults', () => {
    const out = historyRow({ hash: 'h1', from: 'octF' }, 'confirmed');
    expect(out).toMatchObject({
      hash: 'h1',
      from: 'octF',
      to: '',
      amount_raw: '0',
      op_type: 'standard',
      status: 'confirmed',
    });
  });
  it('keeps a blank recipient unless the op type may carry one', () => {
    expect(historyRow({ hash: 'h', to: 'not-an-address' }, 'confirmed').to).toBe('');
    expect(
      historyRow({ hash: 'h', to: 'not-an-address', op_type: 'stealth' }, 'confirmed').to,
    ).toBe('not-an-address');
  });
  it('accepts the to_ alias and prefers a valid address', () => {
    // A genuinely valid address (derived from a real public key) passes
    // isValidAddress; 'octVALID' would fail the base58/length checks.
    const valid = deriveAddressFromPubkey(new Uint8Array(32).fill(7));
    expect(valid.startsWith('oct')).toBe(true);
    expect(historyRow({ hash: 'h', to_: valid }, 'confirmed').to).toBe(valid);
  });
  it('falls back through amount ?? amount_raw ?? "0"', () => {
    expect(historyRow({ hash: 'h', amount: '5' }, 'confirmed').amount_raw).toBe('5');
    expect(historyRow({ hash: 'h', amount_raw: 7 }, 'confirmed').amount_raw).toBe('7');
    expect(historyRow({ hash: 'h' }, 'confirmed').amount_raw).toBe('0');
  });
  it('carries reject_reason and builds the transfer memo', () => {
    const out = historyRow(
      {
        hash: 'h',
        op_type: 'call',
        encrypted_data: 'transfer',
        message: ' memo',
        reason: 'low fee',
      },
      'rejected',
    );
    expect(out.reject_reason).toBe('low fee');
    expect(out.encrypted_data).toBe('transfer memo');
  });
});

// ---------------------------------------------------------------------------
// ph-store — fake-indexeddb integration
// ---------------------------------------------------------------------------

const mkRow = (hash: string, status = 'confirmed'): PublicHistoryRow => ({
  hash,
  from: 'octF',
  to: 'octT',
  amount_raw: '1000000',
  op_type: 'standard',
  status,
  timestamp: 1_700_000_000,
});

describe('ph-store (fake-indexeddb)', () => {
  afterAll(async () => {
    await closePhDb();
  });

  it('round-trips two pages with a one-row overlap into a complete span', async () => {
    const chainId = 'rt';
    const addr = 'octRT';
    // total 9; page A = positions 8..4, page B = positions 4..0 (overlap at 4).
    const pageA = ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h));
    const first = await applyPage(chainId, addr, fr(9, 0, 5, 5), pageA);
    expect(first).not.toBeNull();
    expect(first && first.span).toEqual(sp(4, 9, 9));

    // One-row overlap: offset advances by count - 1.
    const pageB = ['h4', 'h3', 'h2', 'h1', 'h0'].map((h: string) => mkRow(h));
    const second = await applyPage(chainId, addr, fr(9, 4, 5, 5), pageB);
    expect(second).not.toBeNull();
    expect(second && second.span).toEqual(sp(0, 9, 9));
    expect(complete(second ? second.span : null)).toBe(true);

    expect(await readSpan(chainId, addr)).toEqual(sp(0, 9, 9));
    // Newest first, all nine positions resolvable.
    expect((await viewPage(chainId, addr, 0, 9)).map((r) => r.hash)).toEqual([
      'h8',
      'h7',
      'h6',
      'h5',
      'h4',
      'h3',
      'h2',
      'h1',
      'h0',
    ]);
    // A subwindow inside the band.
    expect((await viewPage(chainId, addr, 2, 3)).map((r) => r.hash)).toEqual(['h6', 'h5', 'h4']);
  });

  it('returns [] for a window with a hole below the band', async () => {
    const chainId = 'hole';
    const addr = 'octHOLE';
    await applyPage(
      chainId,
      addr,
      fr(9, 0, 5, 5),
      ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h)),
    );
    // Window fully inside the band works…
    expect((await viewPage(chainId, addr, 0, 5)).map((r) => r.hash)).toEqual([
      'h8',
      'h7',
      'h6',
      'h5',
      'h4',
    ]);
    // …but a window older than the band (offset beyond the band floor) has its
    // start position below lo and yields []. For a complete history the caller
    // must sync below first (syncPublicBelow); viewPage never fabricates rows.
    expect(await viewPage(chainId, addr, 7, 3)).toEqual([]);
    // A full-window request (0, 9) is CLAMPED to the band floor: start() =
    // max(lo, hi-offset-limit) = 4, so it returns the 5 cached rows, not [].
    expect((await viewPage(chainId, addr, 0, 9)).map((r) => r.hash)).toEqual([
      'h8',
      'h7',
      'h6',
      'h5',
      'h4',
    ]);
    // A genuine hole inside the band: delete one pos entry via raw IDB.
    const db = await openDB('orion-public-history', 1);
    await db.delete('pos', `hole:octHOLE:${place(6)}`);
    db.close();
    expect(await viewPage(chainId, addr, 0, 5)).toEqual([]);
  });

  it('returns [] when no span exists for the scope', async () => {
    expect(await viewPage('missing', 'octMISSING', 0, 10)).toEqual([]);
    expect(await readSpan('missing', 'octMISSING')).toBeNull();
  });

  it('conflicting page resets: pos cleared and rewritten, rows retained', async () => {
    const chainId = 'cf';
    const addr = 'octCF';
    await applyPage(
      chainId,
      addr,
      fr(9, 0, 5, 5),
      ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h)),
    );
    expect(await readSpan(chainId, addr)).toEqual(sp(4, 9, 9));

    // Same frame, entirely different hashes at the same positions → conflict.
    const res = await applyPage(
      chainId,
      addr,
      fr(9, 0, 5, 5),
      ['x8', 'x7', 'x6', 'x5', 'x4'].map((h: string) => mkRow(h)),
    );
    expect(res).not.toBeNull();
    expect(res && res.span).toEqual(sp(4, 9, 9));

    // The span was rebuilt from the new page alone.
    expect((await viewPage(chainId, addr, 0, 5)).map((r) => r.hash)).toEqual([
      'x8',
      'x7',
      'x6',
      'x5',
      'x4',
    ]);

    // Inspect the raw stores: old pos entries replaced, old row retained.
    const db = await openDB('orion-public-history', 1);
    expect(await db.get('pos', `cf:octCF:${place(8)}`)).toBe('x8');
    expect(await db.get('row', 'cf:h8')).toMatchObject({ hash: 'h8' });
    expect(await db.get('row', 'cf:x8')).toMatchObject({ hash: 'x8' });
    db.close();
  });

  it('refused applyPage leaves the state untouched', async () => {
    const chainId = 'rf';
    const addr = 'octRF';
    await applyPage(
      chainId,
      addr,
      fr(9, 0, 5, 5),
      ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h)),
    );
    const before = sp(4, 9, 9);

    // Row count does not match the frame.
    const shortRows = ['h3', 'h2', 'h1', 'h0'].map((h: string) => mkRow(h));
    expect(await applyPage(chainId, addr, fr(9, 0, 5, 5), shortRows)).toBeNull();
    // Invalid frame (short page that does not reach the bottom).
    expect(
      await applyPage(
        chainId,
        addr,
        fr(9, 0, 3, 5),
        ['a', 'b', 'c'].map((h: string) => mkRow(h)),
      ),
    ).toBeNull();
    // A row without a hash.
    const hashless = ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h));
    delete (hashless[2] as Record<string, unknown>).hash;
    expect(await applyPage(chainId, addr, fr(9, 0, 5, 5), hashless)).toBeNull();

    expect(await readSpan(chainId, addr)).toEqual(before);
    expect((await viewPage(chainId, addr, 0, 5)).map((r) => r.hash)).toEqual([
      'h8',
      'h7',
      'h6',
      'h5',
      'h4',
    ]);
  });

  it('rows are put only-if-absent (first write wins)', async () => {
    const chainId = 'oo';
    const addr = 'octOO';
    await applyPage(
      chainId,
      addr,
      fr(9, 0, 5, 5),
      ['h8', 'h7', 'h6', 'h5', 'h4'].map((h: string) => mkRow(h)),
    );
    // Re-apply the same positions with a different status: row store untouched.
    const changed = ['h8', 'h7', 'h6', 'h5', 'h4'].map((h) => mkRow(h, 'rejected'));
    const res = await applyPage(chainId, addr, fr(9, 0, 5, 5), changed);
    expect(res).not.toBeNull();
    const db = await openDB('orion-public-history', 1);
    expect(await db.get('row', 'oo:h8')).toMatchObject({ status: 'confirmed' });
    db.close();
  });
});
