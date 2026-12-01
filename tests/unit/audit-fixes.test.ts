/**
 * Regression tests for the security-audit fixes (Dec 2026 audit):
 *
 *  1. `markStealthClaimPending` must be atomic (single readwrite tx) and
 *     treat a STALE pending row as recoverable, not a permanent lock.
 *  2. `settleStealthClaim('failed')` must never clobber a 'confirmed' row.
 *  3. `getFeeForOp` must refuse out-of-bounds / malformed node fees.
 *  4. `rpcBatch` must refuse write methods.
 *  5. `rpcPause` must clamp Retry-After 0 to the ladder floor.
 *  6. `trustSite` must refuse to persist non-loopback http origins.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ReadableStream } from 'node:stream/web';
import { rpcPause, RPC_PAUSES } from '../../src/rpc/retry';
import { RpcClient } from '../../src/rpc/client';
import { trustSite } from '../../src/connect/trusted-sites';

const DB_NAME = 'orion-wallet';
const STORE = 'stealth-claims';

async function withDb<T>(fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'key' });
    };
  });
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

async function readRow(key: string) {
  return withDb(async (db) => {
    const tx = db.transaction(STORE, 'readonly');
    return new Promise<{ status?: string } | null>((resolve, reject) => {
      const r = tx.objectStore(STORE).get(key);
      r.onsuccess = () => resolve(r.result ?? null);
      r.onerror = () => reject(r.error);
    });
  });
}

async function writeRow(row: Record<string, unknown>) {
  await withDb(async (db) => {
    const tx = db.transaction(STORE, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      tx.objectStore(STORE).put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
}

describe('audit fixes: stealth claim journal', () => {
  beforeEach(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });

  it('markStealthClaimPending: fresh acquire → true, second acquire → false (atomic guard)', async () => {
    const { markStealthClaimPending } = await import('../../src/wallet/storage');
    const addr = 'oct1test';
    // Two concurrent acquires — both must observe the same journal state.
    const [a, b] = await Promise.all([
      markStealthClaimPending(addr, 7),
      markStealthClaimPending(addr, 7),
    ]);
    // At most ONE may win; with the atomic readwrite tx exactly one does.
    expect(a !== b).toBe(true);
    const row = await readRow(`${addr}:7`);
    expect(row?.status).toBe('pending');
  });

  it('markStealthClaimPending: stale pending row is recoverable, fresh pending is not', async () => {
    const { markStealthClaimPending, STEALTH_CLAIM_STALE_SEC } =
      await import('../../src/wallet/storage');
    const addr = 'oct1test';
    const now = Math.floor(Date.now() / 1000);
    await writeRow({
      key: `${addr}:1`,
      addr,
      outputId: 1,
      status: 'pending',
      updatedAt: now - (STEALTH_CLAIM_STALE_SEC + 60),
    });
    await writeRow({
      key: `${addr}:2`,
      addr,
      outputId: 2,
      status: 'pending',
      updatedAt: now,
    });
    // Stale → recovery allowed (returns true and takes over the row).
    expect(await markStealthClaimPending(addr, 1)).toBe(true);
    // Fresh → refused.
    expect(await markStealthClaimPending(addr, 2)).toBe(false);
    // Confirmed → always refused.
    await writeRow({
      key: `${addr}:3`,
      addr,
      outputId: 3,
      status: 'confirmed',
      updatedAt: now,
    });
    expect(await markStealthClaimPending(addr, 3)).toBe(false);
  });

  it('settleStealthClaim: failed never overwrites confirmed', async () => {
    const { settleStealthClaim } = await import('../../src/wallet/storage');
    const addr = 'oct1test';
    await writeRow({
      key: `${addr}:9`,
      addr,
      outputId: 9,
      status: 'confirmed',
      txHash: 'abc',
      updatedAt: Math.floor(Date.now() / 1000),
    });
    await settleStealthClaim(addr, 9, 'failed', { error: 'loser race' });
    const row = await readRow(`${addr}:9`);
    expect(row?.status).toBe('confirmed'); // not clobbered
  });
});

// ─── getFeeForOp + rpcBatch ────────────────────────────────────────────────

function clientWithFeeResponse(payload: unknown, status = 200): RpcClient {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const fetchImpl = (async () =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
  return new RpcClient({ url: 'https://node.test/rpc', fetchImpl });
}

describe('audit fixes: getFeeForOp bounds', () => {
  it('accepts an in-bounds node fee', async () => {
    const c = clientWithFeeResponse({ jsonrpc: '2.0', result: { recommended: '5000' }, id: 1 });
    const r = await c.getFeeForOp('encrypt', '100000');
    expect(r).toEqual({ ou: '5000', source: 'rpc' });
  });

  it('rejects an absurd node fee (falls back, never signs it)', async () => {
    const c = clientWithFeeResponse({
      jsonrpc: '2.0',
      result: { recommended: '999999999999' },
      id: 1,
    });
    const r = await c.getFeeForOp('encrypt', '100000');
    expect(r).toEqual({ ou: '100000', source: 'fallback' });
  });

  it('rejects non-decimal / exponent / negative node fees', async () => {
    for (const bad of ['1e30', '-5', '0.5', '12abc', '']) {
      const c = clientWithFeeResponse({ jsonrpc: '2.0', result: { recommended: bad }, id: 1 });
      const r = await c.getFeeForOp('encrypt', '100000');
      expect(r.source).toBe('fallback');
    }
  });

  it('rejects a fee below the node minimum (5000)', async () => {
    const c = clientWithFeeResponse({ jsonrpc: '2.0', result: { recommended: '3000' }, id: 1 });
    const r = await c.getFeeForOp('claim', '5000');
    expect(r).toEqual({ ou: '5000', source: 'fallback' });
  });
});

describe('audit fixes: rpcBatch refuses writes', () => {
  it('throws when a write method is batched', async () => {
    const c = clientWithFeeResponse({ jsonrpc: '2.0', result: [], id: 1 });
    await expect(
      c.rpcBatch([
        { method: 'octra_balance', params: ['oct1x'] },
        { method: 'octra_submit', params: [{}] },
      ]),
    ).rejects.toThrow(/write method/);
  });

  it('allows read-only batches', async () => {
    // Echo the request ids back so the client's id correlation matches.
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const batch = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      return new Response(
        JSON.stringify(batch.map((b) => ({ jsonrpc: '2.0', result: { balance: '1' }, id: b.id }))),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const c = new RpcClient({ url: 'https://node.test/rpc', fetchImpl });
    const out = await c.rpcBatch([
      { method: 'octra_balance', params: ['oct1a'] },
      { method: 'octra_balance', params: ['oct1b'] },
    ]);
    expect(out).toHaveLength(2);
    expect(out.every((r) => r.ok)).toBe(true);
  });
});

// ─── rpcPause clamp ────────────────────────────────────────────────────────

describe('audit fixes: rpcPause Retry-After clamp', () => {
  it('Retry-After: 0 is clamped to the ladder floor (no hot loop)', () => {
    expect(rpcPause(1, 0, 0)).toBeGreaterThanOrEqual(RPC_PAUSES[0]);
  });
  it('huge Retry-After stays capped', () => {
    expect(rpcPause(1, 1e9, 0)).toBeLessThanOrEqual(5 * 1.2);
  });
});

// ─── trusted sites: http persistence ──────────────────────────────────────

describe('audit fixes: trustSite http persistence', () => {
  it('refuses to persist a non-loopback http origin', async () => {
    await expect(trustSite('http://dapp.example')).rejects.toThrow(/https/);
  });

  it('allows loopback http and https', async () => {
    await expect(trustSite('http://localhost:5173')).resolves.toBeUndefined();
    await expect(trustSite('https://dapp.example')).resolves.toBeUndefined();
  });
});

// keep the ReadableStream import referenced for jsdom polyfill parity
void ReadableStream;
