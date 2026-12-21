/**
 * Octra RPC client (JSON-RPC 2.0 over HTTP POST).
 *
 * The Octra RPC uses JSON-RPC 2.0 protocol:
 *   POST to RPC URL
 *   Body: {"jsonrpc":"2.0","method":"<method>","params":[<params>],"id":<id>}
 *   Response: {"jsonrpc":"2.0","result":<data>,"id":<id>}
 *             or {"jsonrpc":"2.0","error":{"code":<code>,"message":<msg>},"id":<id>}
 *
 * Key methods (from original rpc_client.hpp + octrascan explorer):
 *   - octra_balance(addr) → {balance, nonce, encrypted_balance, ...}
 *   - octra_account(addr, limit) → transaction history
 *   - octra_transaction(hash) → single transaction
 *   - octra_submit(tx) → submit signed transaction
 *   - octra_publicKey(addr) → recipient's public key (for stealth)
 *   - node_status() → network status
 *   - octra_recommendedFee(op?) → fee schedule (per-operation since Nov 2026)
 *
 * Retry: transport-level faults (capacity / network / state-changed) are
 * retried by the policy ported from webcli lib/rpc_retry.hpp — see
 * rpcWithRetry() in rpc/retry.ts. WRITE methods are only repeated when the
 * request provably never reached the node.
 */
import { rpcWithRetry, rpcWrite } from './retry';
import { feeAllowed } from '../pvac/migration';

export interface RpcClientOptions {
  /** RPC URL (e.g., "https://devnet.octrascan.io/rpc"). */
  url: string;
  /** Optional CORS proxy prefix (e.g., "https://cors.example.com/?url="). */
  proxyUrl?: string;
  /** Request timeout in ms. */
  timeoutMs?: number;
  /**
   * Explanation appended when a request never leaves the browser (fetch throws
   * rather than returning a status). Mixed content and CSP both fail that way
   * with nothing but "Failed to fetch", so the caller supplies the reason it
   * already knows — see wallet/endpoint-policy.ts.
   */
  unreachableHint?: string;
  /** Fetch implementation (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /**
   * Total retry window in seconds for transient faults (capacity/network/
   * state-changed). Default 25 per the webcli policy; set 0 to disable
   * retrying entirely (each request gets exactly one transport attempt).
   */
  retryWindowSec?: number;
}

export interface RpcResult<T = unknown> {
  ok: boolean;
  status: number;
  result?: T;
  error?: string;
  /** JSON-RPC error code from the response envelope (dropped before; estimate flows branch on it, e.g. 110/118). */
  code?: number;
  /** Raw response text — lets retry surfaces quote the node verbatim. */
  body?: string;
}

let rpcIdCounter = 1;

/**
 * Maximum calls per batch request.
 *
 * The node's hard limit is 100 (verified on both devnet and mainnet: sending
 * 101 returns `-32602 "batch size 101 exceeds limit 100"` and discards the
 * entire batch). We use half of that so a future tightening of the server
 * limit degrades throughput rather than breaking outright.
 */
export const BATCH_MAX = 50;

/**
 * Pull a JSON-RPC error message out of a response envelope.
 * Returns null when the envelope carries no error.
 */
function extractRpcError(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) return null;
  const err = (parsed as { error: unknown }).error;
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; data?: unknown };
    // Liberalized (webcli rpc_io): accept any non-empty message-like value,
    // then append `data` verbatim (string) or JSON-stringified (non-string).
    const base = e.message ?? `RPC error`;
    let out = String(base);
    let detail = '';
    if (typeof e.data === 'string') detail = e.data;
    else if (e.data !== undefined && e.data !== null) {
      try {
        detail = JSON.stringify(e.data);
      } catch {
        detail = '';
      }
    }
    if (detail && detail !== out) out = `${out}: ${detail}`;
    return out;
  }
  return String(err);
}

export class RpcClient {
  readonly url: string;
  readonly proxyUrl?: string;
  readonly timeoutMs: number;
  readonly unreachableHint?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retryWindowSec: number;

  constructor(opts: RpcClientOptions) {
    this.url = opts.url.replace(/\/+$/, '');
    this.proxyUrl = opts.proxyUrl;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.unreachableHint = opts.unreachableHint;
    this.fetchImpl = opts.fetchImpl ?? fetch.bind(globalThis);
    this.retryWindowSec = opts.retryWindowSec ?? 25;
  }

  /**
   * Message for a fetch that threw. A `TypeError` from `fetch` means the
   * request was never sent — blocked by CSP, mixed content, DNS or a dead
   * socket — so that is where the caller's hint belongs.
   */
  private failureMessage(err: Error): string {
    if (err.name === 'AbortError') return `Request timed out after ${this.timeoutMs}ms`;
    if (this.unreachableHint && err.name === 'TypeError') {
      return `${err.message} — ${this.unreachableHint}`;
    }
    return err.message;
  }

  /** Build the final URL (with optional proxy prefix). */
  private endpoint(): string {
    if (this.proxyUrl) {
      return `${this.proxyUrl}${encodeURIComponent(this.url)}`;
    }
    return this.url;
  }

  /**
   * Send a JSON-RPC 2.0 request, retrying transient transport faults
   * (capacity / network / state-changed) per the webcli retry policy.
   * @param method RPC method name (e.g., "octra_balance")
   * @param params Array of parameters
   * @param timeoutMs Per-call timeout override (defaults to this.timeoutMs)
   */
  async rpcCall<T = unknown>(
    method: string,
    params: unknown[] = [],
    timeoutMs?: number,
  ): Promise<RpcResult<T>> {
    const { result } = await rpcWithRetry<T>(
      method,
      () => this.rawCall<T>(method, params, timeoutMs),
      {
        windowSec: this.retryWindowSec,
      },
    );
    return result;
  }

  /**
   * Single transport attempt with no retry. Wrapped by rpcCall; kept private
   * because callers should not bypass the retry policy.
   */
  private async rawCall<T = unknown>(
    method: string,
    params: unknown[],
    timeoutMs?: number,
  ): Promise<
    | { kind: 'result'; result: RpcResult<T> }
    | {
        kind: 'outcome';
        threw: boolean;
        errorName?: string;
        status: number;
        body: string;
        headers?: Headers;
        message?: string;
      }
  > {
    const id = rpcIdCounter++;
    const body = JSON.stringify({ jsonrpc: '2.0', method, params, id });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);

    try {
      const init: RequestInit = {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
      };

      // For proxied requests, send the RPC body directly (proxy forwards it)
      const targetUrl = this.endpoint();
      const res = await this.fetchImpl(targetUrl, init);
      const text = await res.text();

      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // Non-JSON response (e.g., HTML error page) — classified as a
        // network outcome only when it is gateway-shaped; otherwise terminal.
        if (res.status === 429 || res.status === 503 || (res.status >= 520 && res.status <= 524)) {
          return {
            kind: 'outcome',
            threw: false,
            status: res.status,
            body: '',
            headers: res.headers,
          };
        }
        return {
          kind: 'result',
          result: {
            ok: false,
            status: res.status,
            error: `Non-JSON response (${res.status}): ${text.slice(0, 200)}`,
            body: text,
          },
        };
      }

      if (!res.ok) {
        // Hand HTTP-level transients to the retry classifier; everything else
        // is terminal. 403 goes to the classifier too: retry.ts makes it a
        // never-retried, distinctly-worded unavailability.
        if (
          res.status === 403 ||
          res.status === 429 ||
          res.status === 503 ||
          (res.status >= 520 && res.status <= 524)
        ) {
          return {
            kind: 'outcome',
            threw: false,
            status: res.status,
            body: text,
            headers: res.headers,
          };
        }
        const errMsg =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? typeof (parsed as { error: unknown }).error === 'object'
              ? ((parsed as { error: { message?: string } }).error?.message ?? `HTTP ${res.status}`)
              : String((parsed as { error: unknown }).error)
            : `HTTP ${res.status}`;
        return {
          kind: 'result',
          result: { ok: false, status: res.status, error: errMsg, body: text },
        };
      }

      // Check for JSON-RPC error
      if (parsed && typeof parsed === 'object' && 'error' in parsed) {
        const rpcErr = (parsed as { error: { code?: number; message?: string } }).error;
        // -32012 (committed state changed) on an otherwise-clean 200 is
        // retryable for reads — forward the body to the classifier.
        if (rpcErr?.code === -32012) {
          return {
            kind: 'outcome',
            threw: false,
            status: res.status,
            body: text,
            headers: res.headers,
          };
        }
        return {
          kind: 'result',
          result: {
            ok: false,
            status: res.status,
            error: extractRpcError(parsed) ?? `RPC error code ${rpcErr?.code}`,
            code: typeof rpcErr?.code === 'number' ? rpcErr.code : undefined,
            body: text,
          },
        };
      }

      // Extract result
      const result = (parsed as { result?: T })?.result;
      return { kind: 'result', result: { ok: true, status: res.status, result: result as T } };
    } catch (e) {
      const err = e as Error;
      // Transport-level failure — classify; a TypeError never left the
      // browser, so writes may be safely repeated.
      return {
        kind: 'outcome',
        threw: true,
        errorName: err.name,
        status: 0,
        body: '',
        message: this.failureMessage(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send a JSON-RPC 2.0 BATCH request (array body).
   *
   * The node enforces a hard batch limit of 100 and rejects the WHOLE batch
   * with `-32602 "batch size N exceeds limit 100"` when exceeded — so an
   * oversized batch loses every call in it, not just the overflow. We cap at
   * BATCH_MAX (50, deliberately half the limit) and chunk above that.
   *
   * Responses are correlated by `id` and returned in REQUEST order, because
   * JSON-RPC explicitly permits a server to reply out of order. A missing id
   * yields an error entry rather than a silent hole: for balance probing, a
   * dropped response would masquerade as "no holding" and hide real funds.
   */
  async rpcBatch<T = unknown>(
    calls: ReadonlyArray<{ method: string; params?: unknown[] }>,
  ): Promise<Array<RpcResult<T>>> {
    if (calls.length === 0) return [];

    // Write methods must go through rpcCall: only that path runs the retry
    // classifier, whose write-safety rule (never replay a request that may
    // have reached the node) is the whole point of the ported rpc_retry.hpp.
    // Batching a write here would silently drop that protection.
    for (const c of calls) {
      if (rpcWrite(c.method)) {
        throw new Error(
          `rpcBatch refuses write method "${c.method}" — use rpcCall (retry/write-safety policy applies)`,
        );
      }
    }

    const out: Array<RpcResult<T>> = [];
    for (let offset = 0; offset < calls.length; offset += BATCH_MAX) {
      const chunk = calls.slice(offset, offset + BATCH_MAX);
      out.push(...(await this.batchChunk<T>(chunk)));
    }
    return out;
  }

  /** Execute one batch chunk (already <= BATCH_MAX). */
  private async batchChunk<T>(
    chunk: ReadonlyArray<{ method: string; params?: unknown[] }>,
  ): Promise<Array<RpcResult<T>>> {
    // Tag each call with a unique id so responses can be matched even if the
    // node reorders them.
    const ids = chunk.map(() => rpcIdCounter++);
    const body = JSON.stringify(
      chunk.map((c, i) => ({
        jsonrpc: '2.0',
        method: c.method,
        params: c.params ?? [],
        id: ids[i],
      })),
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(this.endpoint(), {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
      });
      const text = await res.text();

      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        return this.batchFailure<T>(
          chunk.length,
          res.status,
          `Non-JSON response (${res.status}): ${text.slice(0, 200)}`,
        );
      }

      // A batch-level error (not an array) fails every call in the chunk —
      // this is what an over-limit batch returns.
      if (!Array.isArray(parsed)) {
        const errMsg = extractRpcError(parsed) ?? `HTTP ${res.status}`;
        return this.batchFailure<T>(chunk.length, res.status, errMsg);
      }

      const byId = new Map<number, unknown>();
      for (const entry of parsed) {
        const id = (entry as { id?: unknown })?.id;
        if (typeof id === 'number') byId.set(id, entry);
      }

      return ids.map((id) => {
        const entry = byId.get(id);
        if (entry === undefined) {
          // Never coerce a missing response into a successful empty result.
          return { ok: false, status: res.status, error: 'No response for batch id' };
        }
        const err = extractRpcError(entry);
        if (err !== null) return { ok: false, status: res.status, error: err };
        return { ok: true, status: res.status, result: (entry as { result?: T }).result };
      });
    } catch (e) {
      const err = e as Error;
      return this.batchFailure<T>(chunk.length, 0, this.failureMessage(err));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Build a uniform failure array so callers always get one result per call. */
  private batchFailure<T>(n: number, status: number, error: string): Array<RpcResult<T>> {
    return Array.from({ length: n }, () => ({ ok: false, status, error }));
  }

  // ===== High-level RPC methods =====

  /** Get the wallet's public balance, encrypted balance, and nonce. */
  async getBalance(addr: string): Promise<RpcResult<BalanceInfo>> {
    return this.rpcCall<BalanceInfo>('octra_balance', [addr]);
  }

  /**
   * List every deployed contract on the chain.
   *
   * Returns the full set in a single call (~2k entries on mainnet, ~6.5k on
   * devnet), so callers should cache it rather than refetching per view.
   */
  async listContracts(): Promise<RpcResult<ContractListEntry[]>> {
    const r = await this.rpcCall<{ contracts?: ContractListEntry[] }>('octra_listContracts', []);
    if (!r.ok) return { ok: false, status: r.status, error: r.error };
    const contracts = r.result?.contracts;
    if (!Array.isArray(contracts)) {
      return { ok: false, status: r.status, error: 'Malformed listContracts response' };
    }
    return { ok: true, status: r.status, result: contracts };
  }

  /**
   * Get transaction history for an address (paginated).
   *
   * Primary method is the official `octra_transactionsByAddress(addr, limit,
   * offset)` (per octrascan.io/docs), which returns a paginated envelope:
   *   { address, total, count, offset, limit, has_more, transactions[], rejected[] }
   *
   * Older/alternate providers instead expose `octra_account(addr, limit)`,
   * which returns a bare array (or an object with a `transactions` array) and
   * has no pagination metadata. We try the official method first and fall back,
   * normalising every shape into one `HistoryPage`.
   *
   * `rejected[]` entries are merged in with `status: 'failed'` so the history
   * stays a complete audit trail (pending / confirmed / rejected), as the
   * Octra docs describe the History tab.
   */
  async getHistory(
    addr: string,
    limit: number = 50,
    offset: number = 0,
  ): Promise<RpcResult<HistoryPage>> {
    const primary = await this.rpcCall<unknown>('octra_transactionsByAddress', [
      addr,
      limit,
      offset,
    ]);
    if (primary.ok) {
      return {
        ok: true,
        status: primary.status,
        result: normalizeHistoryPage(primary.result, limit, offset),
      };
    }

    // Fall back to the legacy method (bare array, no pagination metadata).
    // `octra_account` has no offset parameter, so it can only ever return the
    // first page. Force `hasMore: false` so the UI never offers a "Load More"
    // that would just re-fetch page 0 in a loop.
    const legacy = await this.rpcCall<unknown>('octra_account', [addr, limit]);
    if (legacy.ok) {
      const page = normalizeHistoryPage(legacy.result, limit, offset);
      return {
        ok: true,
        status: legacy.status,
        result: { ...page, hasMore: false },
      };
    }

    // Surface the primary error — it is the more informative one.
    return { ok: false, status: primary.status, error: primary.error ?? legacy.error };
  }

  /** Look up a single transaction by hash. */
  async getTx(hash: string): Promise<RpcResult<HistoryEntry>> {
    return this.rpcCall<HistoryEntry>('octra_transaction', [hash]);
  }

  /** Submit a signed transaction. */
  async submitTx(tx: unknown): Promise<RpcResult<SubmitTxResult>> {
    return this.rpcCall<SubmitTxResult>('octra_submit', [tx]);
  }

  /** Get a public key for an address (used by stealth send). */
  async getPublicKey(addr: string): Promise<RpcResult<{ public_key: string }>> {
    return this.rpcCall<{ public_key: string }>('octra_publicKey', [addr]);
  }

  /** Get encrypted balance ciphertext for an address.
   *
   * Requires a signed request: sig_b64 = ed25519("octra_encryptedBalance|<addr>").
   * Mirrors RpcClient::get_encrypted_balance in the reference webcli.
   */
  async getEncryptedBalance(
    addr: string,
    sigB64: string,
    pubB64: string,
    timeoutMs: number = 25_000,
  ): Promise<RpcResult<{ cipher: string }>> {
    return this.cipherReply(
      this.rpcCall<{ cipher: string }>('octra_encryptedBalance', [addr, sigB64, pubB64], timeoutMs),
      addr,
    );
  }

  /** Get the unauthenticated encrypted cipher for an address. */
  async getEncryptedCipher(
    addr: string,
    timeoutMs: number = 25_000,
  ): Promise<RpcResult<{ cipher: string }>> {
    return this.cipherReply(
      this.rpcCall<{ cipher: string }>('octra_encryptedCipher', [addr], timeoutMs),
      addr,
    );
  }

  /**
   * Post-validate an encrypted-balance/cipher reply (webcli rpc_io.hpp):
   * an ok result must carry a `cipher` string, and when the node echoes an
   * `address` it must be a string equal to the wallet's — otherwise the body
   * belongs to a different account and must not be decrypted into this wallet.
   * A missing `address` is fine (some nodes omit it).
   */
  private async cipherReply<T extends { cipher?: unknown; address?: unknown }>(
    call: Promise<RpcResult<T>>,
    addr: string,
  ): Promise<RpcResult<T>> {
    const r = await call;
    if (!r.ok || !r.result) return r;
    const { cipher, address } = r.result;
    if (typeof cipher !== 'string' || !cipher) {
      return {
        ...r,
        ok: false,
        result: undefined,
        error: 'invalid encrypted balance response for this wallet',
      };
    }
    if (address !== undefined && address !== null) {
      if (typeof address !== 'string' || address !== addr) {
        return {
          ...r,
          ok: false,
          result: undefined,
          error: 'invalid encrypted balance response for this wallet',
        };
      }
    }
    return r;
  }

  /** Get the registered PVAC (FHE) public key for an address. */
  async getPvacPubkey(addr: string): Promise<RpcResult<{ pvac_pubkey: string | null }>> {
    return this.rpcCall<{ pvac_pubkey: string | null }>('octra_pvacPubkey', [addr]);
  }

  /** Register the wallet's PVAC public key on-chain. */
  async registerPvacPubkey(
    addr: string,
    pkB64: string,
    sigB64: string,
    pubB64: string,
    aesKatHex: string = '',
  ): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_registerPvacPubkey', [
      addr,
      pkB64,
      sigB64,
      pubB64,
      aesKatHex,
    ]);
  }

  /** Get the recommended fee schedule for a specific operation class.
   *
   * The Nov 2026 node serves per-operation fees: octra_recommendedFee(["encrypt"]),
   * (["key_switch"]), ([{program_hash, ...}]) etc. Calling it without a
   * parameter still returns the base schedule (backwards compatible).
   */
  async getFee(op?: string): Promise<RpcResult<FeeSchedule>> {
    return this.rpcCall<FeeSchedule>('octra_recommendedFee', op ? [op] : []);
  }

  /**
   * Per-operation recommended fee with a local fallback.
   *
   * Primary: octra_recommendedFee([op]) → schedule.recommended (raw OU).
   * Fallback: the static table in tx/builder.ts when the RPC fails or omits
   * the field — mirrors webcli's "table only when RPC is down" behaviour.
   * The returned value is validated against the node's private-op bounds
   * (5,000..10,000,000 OU) when the schedule serves one.
   */
  async getFeeForOp(
    op: string,
    fallbackOu: string,
  ): Promise<{ ou: string; source: 'rpc' | 'fallback' }> {
    const r = await this.getFee(op);
    if (r.ok && r.result) {
      const rec = r.result.recommended ?? r.result.base_fee ?? r.result.minimum;
      if (rec !== undefined && rec !== null && String(rec).trim() !== '') {
        const ou = String(rec).trim();
        // Sanity bound from the node policy — ignore absurd answers.
        // The value is signed into a transaction, so a malicious or broken
        // node must not be able to burn the balance as a fee: accept only
        // plain decimal integers within the node's private-op bounds.
        if (/^\d+$/.test(ou) && feeAllowed(BigInt(ou))) return { ou, source: 'rpc' };
      }
    }
    return { ou: fallbackOu, source: 'fallback' };
  }

  /**
   * Read the network's proof policy for an address.
   * Added Nov 2026 — see src/pvac/migration.ts for the negotiation logic.
   */
  async getPvacMigrationStatus(addr: string): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_pvacMigrationStatus', [addr]);
  }

  /**
   * Read the network runtime identity (schema, chain_id, profile hash).
   * Used as the fallback proof-policy source on nodes that do not serve
   * octra_pvacMigrationStatus yet.
   */
  async getRuntimeVersion(): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_runtimeVersion', []);
  }

  /** Read the current validator set with its epoch proof. */
  async getValidatorSetProof(): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_validatorSetProof', []);
  }

  /**
   * Fetch one page of stealth outputs for the scanning window.
   * `beforeId` = -1 starts from the newest; the response carries
   * { outputs[], has_more, next_before_id }.
   */
  async getStealthOutputsPage(
    fromEpoch: number,
    beforeId: number,
    limit = 256,
    timeoutSec = 10,
  ): Promise<RpcResult<StealthOutputsPage>> {
    return this.rpcCall<StealthOutputsPage>(
      'octra_stealthOutputsPage',
      [fromEpoch, beforeId, limit],
      timeoutSec * 1000,
    );
  }

  /**
   * Fetch specific stealth outputs by id — used to check the spent/claimed
   * state of an output before claiming it.
   */
  async getStealthOutputsById(
    ids: number[],
    timeoutSec = 10,
  ): Promise<RpcResult<{ complete?: boolean; outputs?: StealthOutput[] }>> {
    return this.rpcCall<{ complete?: boolean; outputs?: StealthOutput[] }>(
      'octra_stealthOutputsById',
      [ids],
      timeoutSec * 1000,
    );
  }

  /**
   * Submit a batch of signed transactions atomically (single nonce sequence).
   * Returns one SubmitTxResult per entry.
   */
  async submitBatch(txs: unknown[]): Promise<RpcResult<SubmitTxResult[]>> {
    return this.rpcCall<SubmitTxResult[]>('octra_submitBatch', [txs]);
  }

  /** Get node status (network info). */
  async getNodeStatus(): Promise<RpcResult<NodeStatus>> {
    return this.rpcCall<NodeStatus>('node_status', []);
  }

  /** Get recent transactions (network-wide). */
  async getRecentTransactions(
    limit: number = 20,
  ): Promise<RpcResult<{ transactions: HistoryEntry[] }>> {
    return this.rpcCall<{ transactions: HistoryEntry[] }>('octra_recentTransactions', [limit]);
  }

  /** Compile AML source code on the RPC node. */
  async compileAml(source: string): Promise<RpcResult<{ bytecode: string; abi?: unknown }>> {
    return this.rpcCall<{ bytecode: string; abi?: unknown }>('octra_compileAml', [{ source }]);
  }

  /** Compile an AML project (multiple files). */
  async compileProject(
    files: Record<string, string>,
  ): Promise<RpcResult<{ bytecode: string; abi?: unknown }>> {
    return this.rpcCall<{ bytecode: string; abi?: unknown }>('octra_compileAmlMulti', [files]);
  }

  /** Get a contract's storage value for a specific key.
   *
   * The node's octra_contractStorage requires BOTH the address AND a storage
   * key ([addr, key] or [addr, key, limit]) — calling it with just [addr]
   * returns "invalid params". Mirrors RpcClient::contract_storage.
   */
  async getContractStorage(
    addr: string,
    key: string,
    limit?: string,
  ): Promise<RpcResult<{ value: unknown; size?: number; truncated?: boolean; limit?: number }>> {
    const params = limit ? [addr, key, limit] : [addr, key];
    return this.rpcCall<{ value: unknown; size?: number; truncated?: boolean; limit?: number }>(
      'octra_contractStorage',
      params,
    );
  }

  /** Get program info for a contract address. */
  async getProgramInfo(addr: string): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('vm_contract', [addr]);
  }

  /** Get supply info. */
  async getSupply(): Promise<RpcResult<SupplyInfo>> {
    return this.rpcCall<SupplyInfo>('octra_supply', []);
  }

  /** Get staging area view (pending transactions). */
  async getStagingView(): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('staging_view', []);
  }

  // ===== Call work estimates & quotes (webcli 0.07.00, measure_call) =====

  /**
   * Call work estimate for a plain contract call.
   * Mirrors RpcClient::get_call_work_estimate → octra_programInfo
   * [addr,'call_work',method,params,caller,amount]; 10 s budget.
   */
  async getCallWorkEstimate(
    addr: string,
    method: string,
    params: string,
    caller: string,
    amount: string,
  ): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>(
      'octra_programInfo',
      [addr, 'call_work', method, params, caller, amount],
      10_000,
    );
  }

  /**
   * Call work estimate for a circle program call.
   * Mirrors RpcClient::get_circle_call_work_estimate → octra_circleInfo
   * [circleId,'call_work',method,params,caller,amount]; 10 s budget.
   */
  async getCircleCallWorkEstimate(
    circleId: string,
    method: string,
    params: string,
    caller: string,
    amount: string,
  ): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>(
      'octra_circleInfo',
      [circleId, 'call_work', method, params, caller, amount],
      10_000,
    );
  }

  /** Recommended fee for a contract call: octra_recommendedFee(['call']). */
  async getCallQuote(): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_recommendedFee', ['call'], 10_000);
  }

  /** Recommended fee for a circle program call: octra_recommendedFee(['circle_call']). */
  async getCircleCallQuote(): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_recommendedFee', ['circle_call'], 10_000);
  }

  /** Circle info (identity, work caps, OU policy): octra_circleInfo([circleId]). */
  async getCircleInfo(circleId: string): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_circleInfo', [circleId]);
  }

  /**
   * Authenticated circle program info.
   * `sig` is produced by the caller over the circleClient frameV2 framing
   * (see src/api/call-estimate.ts circleProgramInfoSig), which this method
   * only forwards — the client never sees the wallet keys.
   */
  async getCircleProgramInfoAuth(
    circleId: string,
    addr: string,
    pubB64: string,
    sig: string,
  ): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_circleProgramInfoAuth', [circleId, addr, pubB64, sig]);
  }

  /** Authenticated circle view call (read-only program method). */
  async circleViewAuth(
    circleId: string,
    method: string,
    paramsJson: string,
    addr: string,
    pubB64: string,
    sig: string,
  ): Promise<RpcResult<unknown>> {
    return this.rpcCall<unknown>('octra_circleViewAuth', [
      circleId,
      method,
      paramsJson,
      addr,
      pubB64,
      sig,
      false,
    ]);
  }

  /**
   * Compile AML with the program flag set. `program: true` is what makes the
   * node return `deploy_payload` — required by the deploy flow. The legacy
   * compileAml (no flag) is kept for callers that only need bytecode+abi.
   */
  async compileAmlProgram(
    source: string,
  ): Promise<RpcResult<{ bytecode?: string; abi?: unknown; deploy_payload?: unknown }>> {
    return this.rpcCall<{ bytecode?: string; abi?: unknown; deploy_payload?: unknown }>(
      'octra_compileAml',
      [{ source, program: true }],
    );
  }

  /** Look up a transaction by hash (alias of getTx, for outcome polling). */
  async getTxByHash(hash: string): Promise<RpcResult<HistoryEntry>> {
    return this.rpcCall<HistoryEntry>('octra_transaction', [hash]);
  }
}

// ===== RPC types (mirrors Octra schema) =====

export interface BalanceInfo {
  addr?: string;
  balance: string; // human-readable OCT (e.g., "94.231308")
  balance_raw?: string; // raw integer string (e.g., "94231308")
  nonce: number;
  pending_nonce?: number;
  encrypted_balance?: string; // cipher string or "0"
  has_public_key?: boolean;
  pending?: boolean;
}

export interface FeeSchedule {
  minimum: string;
  base_fee: string;
  recommended: string;
  fast: string;
  staging_size?: number;
  staging_ou?: string;
  epoch_capacity?: string;
  usage_pct?: number;
  stealth_class?: boolean;
  [key: string]: unknown; // allow additional fields
}

export interface SubmitTxResult {
  hash: string;
  nonce: number;
  accepted: boolean;
  message?: string;
}

export interface HistoryEntry {
  hash: string;
  from: string;
  to_: string; // node serializes recipient as "to_" (trailing underscore)
  to?: string; // alias kept for local cached entries built before this fix
  amount: string;
  nonce: number;
  ou: string;
  timestamp: number;
  op_type: string;
  signature: string;
  public_key: string;
  message?: string;
  encrypted_data?: string;
  status?: 'pending' | 'confirmed' | 'failed';
  block_height?: number;
}

/**
 * One page of transaction history, normalised across every response shape the
 * node might return. `total` and `hasMore` drive the "Load More" UI; when the
 * provider gives no pagination metadata (legacy bare-array shape) `total`
 * falls back to the number of rows and `hasMore` is inferred from the page
 * being full.
 */
export interface HistoryPage {
  transactions: HistoryEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

/** Coerce one raw row into a HistoryEntry, tagging its status. */
function coerceHistoryRow(raw: unknown, status?: HistoryEntry['status']): HistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const tx = raw as Record<string, unknown>;
  const hash =
    typeof tx.hash === 'string' ? tx.hash : typeof tx.tx_hash === 'string' ? tx.tx_hash : '';
  const entry = { ...(tx as Partial<HistoryEntry>) } as HistoryEntry;
  entry.hash = hash;
  // The node uses `to_`; keep a `to` alias too so downstream code that reads
  // either field keeps working.
  if (typeof tx.to_ === 'string') entry.to_ = tx.to_;
  else if (typeof tx.to === 'string') entry.to_ = tx.to;
  if (status && !entry.status) entry.status = status;
  return entry;
}

/**
 * Normalise any history response into a HistoryPage. Accepts:
 *   - the official envelope { transactions[], rejected[], total, has_more, ... }
 *   - a `{ transactions: [...] }` object with no pagination metadata
 *   - a bare array (oldest providers)
 */
export function normalizeHistoryPage(raw: unknown, limit: number, offset: number): HistoryPage {
  // Bare array — no metadata available.
  if (Array.isArray(raw)) {
    const txs = raw.map((r) => coerceHistoryRow(r)).filter((e): e is HistoryEntry => e !== null);
    return {
      transactions: txs,
      total: offset + txs.length,
      offset,
      limit,
      hasMore: txs.length >= limit,
    };
  }

  if (!raw || typeof raw !== 'object') {
    return { transactions: [], total: offset, offset, limit, hasMore: false };
  }

  const obj = raw as Record<string, unknown>;
  const confirmedRaw = Array.isArray(obj.transactions) ? obj.transactions : [];
  const rejectedRaw = Array.isArray(obj.rejected) ? obj.rejected : [];

  const confirmed = confirmedRaw
    .map((r) => coerceHistoryRow(r))
    .filter((e): e is HistoryEntry => e !== null);
  const rejected = rejectedRaw
    .map((r) => coerceHistoryRow(r, 'failed'))
    .filter((e): e is HistoryEntry => e !== null);

  // Rejected entries belong at the top of the first page only (they have no
  // stable ordering key), so they are not duplicated as more pages load.
  const transactions = offset === 0 ? [...rejected, ...confirmed] : confirmed;

  const total =
    typeof obj.total === 'number' && Number.isFinite(obj.total)
      ? obj.total
      : offset + confirmed.length;
  const hasMore =
    typeof obj.has_more === 'boolean' ? obj.has_more : offset + confirmed.length < total;

  return { transactions, total, offset, limit, hasMore };
}

export interface NodeStatus {
  chain_id?: string;
  current_epoch?: number;
  current_height?: number;
  total_accounts?: number;
  total_transactions?: number;
  total_supply?: string;
  finalized_height?: number;
  peers?: number;
  version?: string;
}

export interface SupplyInfo {
  circulating?: string;
  burned?: string;
  total?: string;
}

/** One stealth output row served by octra_stealthOutputsPage / ...ById. */
export interface StealthOutput {
  id: number;
  epoch_id?: number;
  eph_pub?: string; // base64 X25519 ephemeral pubkey
  stealth_tag?: string; // hex (16 bytes)
  enc_amount?: string; // base64 nonce‖ciphertext‖tag
  amount_commitment?: string; // base64 Pedersen commitment
  claim_pub?: string; // hex
  claimed?: number; // 1 when already claimed
  tx_hash?: string;
}

/** One page from octra_stealthOutputsPage. */
export interface StealthOutputsPage {
  outputs: StealthOutput[];
  has_more: boolean;
  next_before_id?: number | string;
}

/**
 * Normalize a page cursor (number or numeric string) to a non-negative id.
 * Returns null for missing/invalid cursors, mirroring stealth_cursor().
 */
export function parseStealthCursor(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

/** One entry from `octra_listContracts`. */
export interface ContractListEntry {
  address: string;
  owner: string;
  code_hash: string;
  version?: string;
  /** Native OCT balance held BY the contract (not a token balance). */
  balance?: string;
}

/** Health-check the RPC endpoint. */
export async function pingRpc(url: string, fetchImpl?: typeof fetch): Promise<boolean> {
  const client = new RpcClient({ url, fetchImpl, timeoutMs: 5000 });
  const r = await client.getNodeStatus();
  return r.ok;
}
