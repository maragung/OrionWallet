import { describe, it, expect } from 'vitest';
import { formatAmount } from '../../src/tx/builder';

/**
 * Regression cover for the History panel going blank white.
 *
 * Root cause: neither the node response nor the local tx cache is
 * schema-validated — `listTxCache` casts blindly (`c.tx as HistoryEntry`). A
 * missing `hash` or a numeric `amount` threw mid-render, React 18 unmounted the
 * whole tree, `#root` went empty, and index.html's
 * `#root:empty::before { content: 'Loading Orion Wallet…' }` took over.
 *
 * HistoryView now normalises every row before render. These tests mirror that
 * normalisation so the invariant — "no field access can throw" — stays covered.
 */

interface SafeEntry {
  key: string;
  hash: string;
  from: string;
  recipient: string;
  amount: string;
  fee: string;
  opType: string;
  status: string;
  timestamp: number | null;
  /** Optional settlement terms surfaced by octra_transaction lookups. */
  stageStatus: string;
  maxFee: string;
  feeCharged: string;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function normalizeEntry(raw: unknown, index: number): SafeEntry {
  const tx = (raw ?? {}) as Record<string, unknown>;
  const hash = asString(tx.hash);
  const rawTs = typeof tx.timestamp === 'number' ? tx.timestamp : Number(tx.timestamp);
  const stage = asString(tx.stage_status);
  const maxFeeRaw = tx.max_fee;
  const feeChargedRaw = tx.fee_charged_raw;
  return {
    key: hash || `entry-${index}`,
    hash,
    from: asString(tx.from),
    recipient: asString(tx.to_ ?? tx.to),
    amount: formatAmount(tx.amount),
    // '' when the row carries no ou: a formatted '0' is truthy and would mask
    // the max_fee fallback in displayFee (mirrors the component).
    fee: asString(tx.ou) === '' ? '' : formatAmount(tx.ou),
    opType: asString(tx.op_type) || 'unknown',
    status: asString(tx.status) || 'pending',
    timestamp: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : null,
    stageStatus: stage,
    maxFee: typeof maxFeeRaw === 'string' && maxFeeRaw ? formatAmount(maxFeeRaw) : '',
    feeCharged:
      typeof feeChargedRaw === 'string' && feeChargedRaw ? formatAmount(feeChargedRaw) : '',
  };
}

/** Fee shown in the UI: charged fee, else the declared ou, else the cap. */
function displayFee(tx: SafeEntry): string {
  return tx.feeCharged || tx.fee || tx.maxFee;
}

function shortenHash(hash: string): string {
  if (!hash) return '—';
  return hash.length > 10 ? `${hash.slice(0, 10)}…` : hash;
}

function shortenAddr(addr: string): string {
  if (!addr) return '—';
  return addr.length > 8 ? `${addr.slice(0, 8)}…` : addr;
}

function formatTimestamp(ts: number | null): string {
  if (ts === null) return '—';
  const date = new Date(ts * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric' });
}

/** Every derived field the table touches, exercised end to end. */
function renderRow(entry: SafeEntry): string {
  return [
    shortenHash(entry.hash),
    shortenAddr(entry.from),
    shortenAddr(entry.recipient),
    entry.amount,
    entry.fee,
    entry.opType,
    entry.status,
    formatTimestamp(entry.timestamp),
  ].join('|');
}

const MALFORMED: [string, unknown][] = [
  ['null entry', null],
  ['undefined entry', undefined],
  ['empty object', {}],
  ['missing hash', { from: 'octaaa', amount: '1000000' }],
  ['numeric amount', { hash: 'h1', amount: 1500000, ou: 10000 }],
  ['non-numeric amount', { hash: 'h2', amount: 'abc', ou: 'xyz' }],
  ['null fields', { hash: null, from: null, to_: null, amount: null, ou: null }],
  ['missing timestamp', { hash: 'h3', amount: '1' }],
  ['string timestamp', { hash: 'h4', timestamp: 'not-a-date' }],
  ['negative timestamp', { hash: 'h5', timestamp: -1 }],
  ['nested object amount', { hash: 'h6', amount: { value: 1 } }],
  ['array amount', { hash: 'h7', amount: [] }],
  ['short hash', { hash: 'ab' }],
  ['short addresses', { hash: 'h8', from: 'oct', to_: 'oct' }],
];

describe('HistoryView row normalisation', () => {
  it.each(MALFORMED)('does not throw while rendering: %s', (_label, raw) => {
    expect(() => renderRow(normalizeEntry(raw, 0))).not.toThrow();
  });

  it('normalises a whole malformed list without throwing', () => {
    const rows = MALFORMED.map(([, raw]) => raw);
    expect(() => rows.map((r, i) => renderRow(normalizeEntry(r, i)))).not.toThrow();
  });

  it('always produces a unique, non-empty React key', () => {
    const keys = MALFORMED.map(([, raw], i) => normalizeEntry(raw, i).key);
    for (const k of keys) expect(k).not.toBe('');
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('falls back to placeholders rather than empty cells', () => {
    const row = normalizeEntry({}, 0);
    expect(shortenHash(row.hash)).toBe('—');
    expect(shortenAddr(row.from)).toBe('—');
    expect(formatTimestamp(row.timestamp)).toBe('—');
    expect(row.opType).toBe('unknown');
    expect(row.status).toBe('pending');
  });

  it('reads the node\'s "to_" field and the cache\'s legacy "to" alias', () => {
    expect(normalizeEntry({ to_: 'octNODE' }, 0).recipient).toBe('octNODE');
    expect(normalizeEntry({ to: 'octCACHE' }, 0).recipient).toBe('octCACHE');
    // to_ wins when both are present
    expect(normalizeEntry({ to_: 'octNODE', to: 'octCACHE' }, 0).recipient).toBe('octNODE');
  });

  it('still formats well-formed rows correctly', () => {
    const row = normalizeEntry(
      {
        hash: 'abcdef0123456789',
        from: 'octSENDERADDRESS',
        to_: 'octRECIPIENTADDR',
        amount: '1500000',
        ou: '10000',
        op_type: 'standard',
        status: 'confirmed',
        timestamp: 1_700_000_000,
      },
      0,
    );
    expect(row.amount).toBe('1.5');
    expect(row.fee).toBe('0.01');
    expect(row.opType).toBe('standard');
    expect(row.status).toBe('confirmed');
    expect(shortenHash(row.hash)).toBe('abcdef0123…');
    expect(row.timestamp).toBe(1_700_000_000);
  });
});

/**
 * Spec E §3 extension: settlement terms (stage_status, max_fee/vm_budget,
 * fee_charged_raw) surface on rows refreshed via octra_transaction lookups.
 */
describe('HistoryView settlement terms', () => {
  it('reads stage_status and formats max_fee / fee_charged_raw', () => {
    const row = normalizeEntry(
      {
        hash: 't1',
        status: 'pending',
        stage_status: 'waiting_nonce',
        max_fee: '1000000',
        fee_charged_raw: '10000',
      },
      0,
    );
    expect(row.stageStatus).toBe('waiting_nonce');
    expect(row.maxFee).toBe('1');
    expect(row.feeCharged).toBe('0.01');
  });

  it('leaves the terms blank for rows without them (never throws)', () => {
    const row = normalizeEntry({ hash: 't2', status: 'confirmed' }, 0);
    expect(row.stageStatus).toBe('');
    expect(row.maxFee).toBe('');
    expect(row.feeCharged).toBe('');
  });

  it('displayFee falls back feeCharged → ou → maxFee; unknown is blank', () => {
    const charged = normalizeEntry(
      { hash: 'a', ou: '10000', max_fee: '20000', fee_charged_raw: '5000' },
      0,
    );
    const noCharge = normalizeEntry({ hash: 'b', ou: '10000', max_fee: '20000' }, 0);
    const capOnly = normalizeEntry({ hash: 'c', max_fee: '20000' }, 0);
    const nothing = normalizeEntry({ hash: 'd' }, 0);
    expect(displayFee(charged)).toBe('0.005');
    expect(displayFee(noCharge)).toBe('0.01');
    expect(displayFee(capOnly)).toBe('0.02');
    // No fee facts at all → blank, not a misleading "0".
    expect(displayFee(nothing)).toBe('');
  });

  it('non-string or empty term values are ignored, not stringified', () => {
    const row = normalizeEntry(
      { hash: 't3', max_fee: 12345, fee_charged_raw: null, stage_status: undefined },
      0,
    );
    expect(row.maxFee).toBe('');
    expect(row.feeCharged).toBe('');
    expect(row.stageStatus).toBe('');
  });

  it('keeps rows without terms render-safe when mixed with rows that have them', () => {
    const rows: unknown[] = [
      { hash: 'x', status: 'pending', stage_status: 'ready' },
      null,
      {},
      { hash: 'y', status: 'pending' },
    ];
    expect(() => rows.map((r, i) => displayFee(normalizeEntry(r, i)))).not.toThrow();
  });
});

/**
 * Spec E §3: fire-and-forget refreshPending re-checks pending-like rows.
 * The filter here mirrors the component's predicate exactly.
 */
describe('refreshPending filter (pending-like rows)', () => {
  function isPendingLike(t: unknown): boolean {
    if (!t || typeof t !== 'object') return false;
    const rec = t as Record<string, unknown>;
    const s = asString(rec.status);
    if (s === 'pending' || s === 'unknown' || s === 'dropped') return true;
    if (s === 'unaccepted' && rec.retryable === true) return true;
    return false;
  }

  it('accepts pending, unknown, dropped', () => {
    for (const status of ['pending', 'unknown', 'dropped']) {
      expect(isPendingLike({ status })).toBe(true);
    }
  });
  it('accepts unaccepted only when retryable', () => {
    expect(isPendingLike({ status: 'unaccepted', retryable: true })).toBe(true);
    expect(isPendingLike({ status: 'unaccepted', retryable: false })).toBe(false);
    expect(isPendingLike({ status: 'unaccepted' })).toBe(false);
  });
  it('skips terminal and unknown-shape rows', () => {
    expect(isPendingLike({ status: 'confirmed' })).toBe(false);
    expect(isPendingLike({ status: 'rejected' })).toBe(false);
    expect(isPendingLike({})).toBe(false); // no status → '' → not pending-like
    expect(isPendingLike(null)).toBe(false);
  });
});
