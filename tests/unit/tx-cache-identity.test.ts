import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import {
  putTxCache,
  listTxCache,
  clearTxCache,
  ensureTxCacheIdentity,
  TX_CACHE_SCHEMA,
  wipeEverything,
  closeDb,
  getDb,
  type TxCacheEntry,
} from '../../src/wallet/storage';

/**
 * Tx-cache identity (port of webcli txcache.hpp ensure_identity).
 *
 * The 0.07.00 regression: switching the chain id while keeping the same RPC
 * silently served the old network's cached transactions. The identity meta row
 * now covers schema + rpcUrl + chainId, so ANY of the three changing clears.
 */

const RPC = 'https://devnet.octrascan.io/rpc';
const OTHER_RPC = 'https://octra.network/rpc';
const CHAIN = 'octra-devnet-9871-cluster';
const OTHER_CHAIN = 'octra-mainnet';

function tx(key: string, addr = 'octA'): TxCacheEntry {
  return { key, addr, hash: key.split(':')[1] ?? key, tx: { hash: key }, receivedAt: 1 };
}

async function seed(): Promise<void> {
  await putTxCache(tx('octA:h1'));
  await putTxCache(tx('octA:h2'));
}

describe('tx cache identity', () => {
  beforeAll(async () => {
    if (typeof indexedDB === 'undefined') {
      await import('fake-indexeddb/auto');
    }
  });

  beforeEach(async () => {
    await wipeEverything();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('first write reports cleared (no previous meta) and stamps the identity', async () => {
    await seed();
    // No meta yet: the stamp starts as a clear (nothing to match against), so
    // rows cached before any identity was recorded are dropped — the safe
    // direction, since their network is unknowable.
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN)).toBe('cleared');
    expect((await listTxCache('octA')).length).toBe(0);
    // The same identity on a later check keeps whatever was cached after it.
    await seed();
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN)).toBe('kept');
    expect((await listTxCache('octA')).length).toBe(2);
  });

  it('same identity on a later check keeps the cache', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN)).toBe('kept');
    expect((await listTxCache('octA')).length).toBe(2);
  });

  it('rpc change clears the cache', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, OTHER_RPC, CHAIN)).toBe('cleared');
    expect((await listTxCache('octA')).length).toBe(0);
  });

  it('chain change with the SAME rpc clears the cache (the 0.07.00 regression case)', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, OTHER_CHAIN)).toBe('cleared');
    expect((await listTxCache('octA')).length).toBe(0);
    // And the meta now records the new identity.
    expect(await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, OTHER_CHAIN)).toBe('kept');
  });

  it('schema bump clears the cache', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    expect(await ensureTxCacheIdentity('v2_idb_addr_hash_index', RPC, CHAIN)).toBe('cleared');
    expect((await listTxCache('octA')).length).toBe(0);
  });

  it('warns on mismatch when the previous meta is non-empty', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await ensureTxCacheIdentity(TX_CACHE_SCHEMA, OTHER_RPC, OTHER_CHAIN);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('txcache: identity mismatch');
    } finally {
      warn.mockRestore();
    }
  });

  it('never exposes the meta row through listTxCache', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    const rows = await listTxCache('octA');
    expect(rows.every((r) => !r.key.startsWith('meta:'))).toBe(true);
    expect(rows.length).toBe(2);
    // The meta row IS in the store — just not in the list.
    const db = await getDb();
    expect(await db.count('tx-cache')).toBe(3);
  });

  it('clearTxCache(addr) keeps the meta row; whole-store clear removes it', async () => {
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    await seed();
    await clearTxCache('octA');
    const db = await getDb();
    expect(await db.count('tx-cache')).toBe(1); // meta only
    // Whole-store clear (identity change path) removes meta too; ensure
    // rewrites it.
    await clearTxCache();
    expect(await db.count('tx-cache')).toBe(0);
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, RPC, CHAIN);
    expect(await db.count('tx-cache')).toBe(1);
  });
});
