/**
 * Send / balance / history API layer.
 * Replaces the C++ HTTP routes /api/send, /api/balance, /api/history, /api/tx, /api/fee.
 */
import type {
  RpcClient,
  BalanceInfo,
  HistoryEntry,
  HistoryPage,
  FeeSchedule,
  SubmitTxResult,
} from '../rpc/client';
import type { Wallet } from '../wallet/wallet';
import {
  signTransaction,
  buildTxJson,
  parseAmountRaw,
  recommendedOu,
  nowTs,
  type Transaction,
  type TransactionFields,
} from '../tx/builder';
import { isValidAddress } from '../crypto/address';
import { putTxCache, listTxCache, getTxCache } from '../wallet/storage';
import { fetchNextNonce } from './nonce';
import { assertCanSign } from '../wallet/watch-only';
import { applyPage } from '../wallet/ph-store';
import { applyTransactionTerms, historyRow, type Frame, type TermsSource } from './public-history';
import { resolveSigningOptionsFromRpc } from '../stealth/v5';

export interface SendInputs {
  to: string;
  amount: string; // human-readable, e.g., "1.5"
  pin: string; // not used here (already verified by caller) but kept for API parity
  message?: string;
  /** Pre-fetched nonce (e.g. shown in the confirm dialog). When omitted the
   *  pending-aware next nonce is fetched from the network. */
  nonce?: number;
  ou?: string; // override fee
}

export interface SendResult {
  tx: Transaction;
  submitResult: SubmitTxResult;
}

/**
 * Send a standard transfer.
 * Mirrors C++ /api/send:
 *   1. Validate `to` address
 *   2. Parse amount → raw integer string
 *   3. Fetch sender nonce from RPC
 *   4. Build & sign Transaction with op_type="standard"
 *   5. Submit to RPC
 *   6. Cache tx locally
 */
export async function sendStandard(
  wallet: Wallet,
  rpc: RpcClient,
  inputs: SendInputs,
): Promise<SendResult> {
  // Refused before any network call: a watch-only account has no keys, and the
  // failure should read as "this account cannot spend", not as a crypto error.
  assertCanSign(wallet, 'send transactions');
  if (!isValidAddress(inputs.to)) {
    throw new Error(`Invalid recipient address: ${inputs.to}`);
  }
  if (inputs.to === wallet.addr) {
    throw new Error('Cannot send to self via standard transfer (use encrypt/decrypt instead)');
  }
  const amountRaw = parseAmountRaw(inputs.amount);
  const raw = BigInt(amountRaw);
  if (raw <= 0n) throw new Error('Amount must be positive');

  // Fetch nonce (pending-aware so it never collides with a staging tx). The
  // caller may pass the nonce it already fetched (and displayed in the confirm
  // dialog) so the signed transaction matches what the user approved.
  const nonce = inputs.nonce ?? (await fetchNextNonce(rpc, wallet.addr));

  // Determine fee
  const ou = inputs.ou ?? recommendedOu('standard', raw);

  // Build tx
  const fields: TransactionFields = {
    from: wallet.addr,
    to: inputs.to,
    amount: amountRaw,
    nonce,
    ou,
    timestamp: nowTs(),
    op_type: 'standard',
  };
  if (inputs.message) fields.message = inputs.message;

  // Signing options follow the wallet's settings (spec A call-site rule).
  // resolveSigningOptionsFromRpc reads settings defensively, returns undefined
  // when no non-empty chainId is configured (legacy signature, byte-identical
  // to the historical canonical JSON), and THROWS when a configured profile
  // cannot be verified against the node — the error surfaces here instead of
  // silently signing legacy on mainnet.
  const signOptions = await resolveSigningOptionsFromRpc(rpc);

  const tx = signTransaction(
    {
      secretKey: wallet.sk,
      publicKeyB64: wallet.pubB64,
      fields,
    },
    signOptions,
  );

  // Submit
  const submitResult = await rpc.submitTx(JSON.parse(buildTxJson(tx)));
  if (!submitResult.ok || !submitResult.result) {
    throw new Error(`Submit failed: ${submitResult.error ?? 'unknown'}`);
  }

  // Cache locally
  await putTxCache({
    key: `${wallet.addr}:${tx.hash}`,
    addr: wallet.addr,
    hash: tx.hash,
    tx,
    receivedAt: Date.now(),
  });

  return { tx, submitResult: submitResult.result };
}

/** Fetch balance info for an address.
 * Handles "sender not found" gracefully (new account with no on-chain history).
 */
export async function getBalance(rpc: RpcClient, addr: string): Promise<BalanceInfo> {
  const r = await rpc.getBalance(addr);
  if (!r.ok || !r.result) {
    // "sender not found" or similar means the account exists but has no on-chain state yet.
    // Return a zero-balance placeholder instead of throwing.
    if (r.error && /sender not found/i.test(r.error)) {
      return {
        addr,
        balance: '0',
        balance_raw: '0',
        nonce: 0,
        encrypted_balance: '0',
        has_public_key: false,
      };
    }
    throw new Error(`getBalance failed: ${r.error ?? 'unknown'}`);
  }
  return r.result;
}

/** Fetch fee schedule. */
export async function getFeeSchedule(rpc: RpcClient): Promise<FeeSchedule> {
  const r = await rpc.getFee();
  if (!r.ok || !r.result) throw new Error(`getFee failed: ${r.error ?? 'unknown'}`);
  return r.result;
}

/** A history page served from the local cache because the node was
 * unreachable. Callers must surface this (stale-data banner) instead of
 * presenting the rows as fresh. */
export class HistoryFromCacheError extends Error {
  readonly page: HistoryPage;
  constructor(page: HistoryPage) {
    super('history served from the local cache — the node is unreachable');
    this.name = 'HistoryFromCacheError';
    this.page = page;
  }
}

/** Fetch history. When the node is unreachable and caching is allowed, the
 * cache rows are returned inside a HistoryFromCacheError so the caller can
 * show them AND flag them as stale. */
export async function getHistory(
  rpc: RpcClient,
  addr: string,
  opts: { limit?: number; offset?: number; useCache?: boolean; chainId?: string } = {},
): Promise<HistoryPage> {
  const r = await rpc.getHistory(addr, opts.limit ?? 50, opts.offset ?? 0);
  if (r.ok && r.result) {
    // Persist to the public-history store when the node reports the full
    // (indexed) history for this page. Wrapped in try/catch: the public store
    // is an accelerator, never a dependency of the history view.
    if (opts.chainId) {
      try {
        const limit = opts.limit ?? 50;
        const offset = opts.offset ?? 0;
        const confirmed = r.result.transactions.slice(0, limit).filter((t) => t.hash);
        const frame: Frame = {
          total: r.result.total,
          offset,
          count: confirmed.length,
          limit,
        };
        if (confirmed.length > 0 && confirmed.length === r.result.transactions.length) {
          await applyPage(
            opts.chainId,
            addr,
            frame,
            confirmed.map((t) => historyRow(t as unknown as Record<string, unknown>, asStatus(t))),
          );
        }
      } catch {
        // Never fail a successful history fetch because the cache refused.
      }
    }
    return r.result;
  }
  if (opts.useCache !== false) {
    const cached = await listTxCache(addr, opts.limit ?? 100);
    if (cached.length > 0) {
      const transactions = cached.map((c) => c.tx as HistoryEntry);
      throw new HistoryFromCacheError({
        transactions,
        total: transactions.length,
        offset: opts.offset ?? 0,
        limit: opts.limit ?? 50,
        hasMore: false,
      });
    }
  }
  throw new Error(`getHistory failed: ${r.error ?? 'unknown'}`);
}

function asStatus(t: HistoryEntry): string {
  return typeof t.status === 'string' && t.status ? t.status : 'pending';
}

/** Rows worth a follow-up octra_transaction lookup while they settle. */
function isPendingLike(row: Record<string, unknown>): boolean {
  const status = typeof row.status === 'string' ? row.status : '';
  if (status === 'pending' || status === 'unknown' || status === 'dropped') return true;
  if (status === 'unaccepted' && row.retryable === true) return true;
  return false;
}

/**
 * Re-check pending-like rows via octra_transaction and fold what the node now
 * knows back into the rows (lookup wins), then re-put the tx cache. Returns
 * the updated rows in input order; rows the lookup did not resolve are
 * returned unchanged.
 */
export async function refreshHistoryRows(
  rpc: RpcClient,
  addr: string,
  rows: HistoryEntry[],
): Promise<HistoryEntry[]> {
  const out: HistoryEntry[] = [];
  for (const row of rows) {
    const raw = row as unknown as Record<string, unknown>;
    const hash = typeof raw.hash === 'string' ? raw.hash : '';
    if (!hash || !isPendingLike(raw)) {
      out.push(row);
      continue;
    }
    let merged: HistoryEntry | null = null;
    try {
      const r = await rpc.rpcCall<unknown>('octra_transaction', [hash]);
      if (r.ok && r.result && typeof r.result === 'object') {
        const lookup = r.result as Record<string, unknown>;
        const status = typeof lookup.status === 'string' ? lookup.status : '';
        if (status && status !== 'pending') {
          merged = mergeLookup(raw, lookup, hash);
        }
      }
    } catch {
      // Lookups are best-effort; keep the row as-is on transport faults.
    }
    const nextRow = merged ?? row;
    out.push(nextRow);
    // Re-put tx cache so the offline fallback path sees the same facts.
    try {
      const existing = await getTxCache(addr, hash);
      await putTxCache({
        key: `${addr}:${hash}`,
        addr,
        hash,
        tx: nextRow,
        receivedAt: existing?.receivedAt ?? Date.now(),
      });
    } catch {
      // Cache write failures must not break the caller's state update.
    }
  }
  return out;
}

/** Lookup-wins merge of a raw row with a fresh octra_transaction result. */
function mergeLookup(
  raw: Record<string, unknown>,
  lookup: Record<string, unknown>,
  hash: string,
): HistoryEntry {
  const ts =
    typeof lookup.timestamp === 'number'
      ? lookup.timestamp
      : typeof lookup.rejected_at === 'number'
        ? lookup.rejected_at
        : raw.timestamp;
  const err = (lookup.error ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...raw, ...lookup };
  merged.hash = (typeof lookup.tx_hash === 'string' && lookup.tx_hash) || hash;
  merged.timestamp = ts;
  if (typeof err.reason === 'string') merged.reject_reason = err.reason;
  if (typeof err.type === 'string') merged.reject_type = err.type;
  const view = merged as unknown as HistoryEntry;
  applyTransactionTerms(view as unknown as Record<string, unknown>, lookup, hash);
  return view;
}

/** Fetch a single transaction by hash. */
export async function getTx(rpc: RpcClient, hash: string): Promise<HistoryEntry> {
  const r = await rpc.getTx(hash);
  if (!r.ok || !r.result) throw new Error(`getTx failed: ${r.error ?? 'unknown'}`);
  applyTransactionTerms(
    r.result as unknown as Record<string, unknown>,
    r.result as unknown as TermsSource,
    hash,
  );
  return r.result;
}
