/**
 * PVAC WASM bridge — real implementation backed by the Emscripten-compiled module.
 *
 * Mirrors octra::PvacBridge from the reference webcli (lib/pvac_bridge.hpp):
 *   encode_bound_cipher(ct)  = "hfhe_v1|" + base64(pvac_serialize_cipher(ct))
 *   encode_zero_proof(zp)    = "zkzp_v2|" + base64(pvac_serialize_zero_proof(zp))
 *   encode_bound_range_proof = "rp_v1|"   + base64(pvac_serialize_bound_range_proof(zp))
 *
 * MEMORY MODEL:
 *   - pvac_keygen_from_seed writes opaque pk/sk handles into out-pointers
 *   - serialize_* return a malloc'd buffer + write the length into a size_t*
 *     out-param; the buffer MUST be released with pvac_free_bytes
 *   - Every _malloc MUST be paired with _free
 */
import { base64Decode, base64Encode } from '../crypto/base64';
import { sha256 } from '../crypto/sha256';
import { randomBytes } from '../crypto/random';
import type { PvacCipher, PvacCommitment, PvacZeroProof, IPvacBridge } from './index';

export const HFHE_PREFIX = 'hfhe_v1|';
export const RP_PREFIX = 'rp_v1|';
export const ZKZP_PREFIX = 'zkzp_v2|';

/**
 * Size ceiling for untrusted serialized blobs (ciphers, pubkeys, proofs)
 * before they are copied into the WASM heap. Legitimate hfhe_v1 ciphers are
 * a few hundred KB; anything larger is a hostile or broken node and is
 * refused before _malloc rather than allowed to OOM the tab.
 */
export const MAX_CIPHER_BLOB_BYTES = 2 * 1024 * 1024;

/** Emscripten module shape (subset we use). */
interface PvacModule {
  ready?: Promise<void>;
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  getValue(ptr: number, type: string): number | bigint;
  setValue(ptr: number, value: number | bigint, type: string): void;

  _pvac_default_params(): number;
  _pvac_free_params(p: number): void;
  _pvac_keygen_from_seed(prm: number, seedPtr: number, pkOut: number, skOut: number): void;
  _pvac_free_pubkey(pk: number): void;
  _pvac_free_seckey(sk: number): void;

  _pvac_enc_value_seeded(pk: number, sk: number, val: bigint, seedPtr: number): number;
  _pvac_enc_zero_seeded(pk: number, sk: number, seedPtr: number): number;
  _pvac_dec_value_i64(pk: number, sk: number, ct: number, valueOut: number): number;
  _pvac_ct_sub(pk: number, a: number, b: number): number;
  _pvac_ct_add(pk: number, a: number, b: number): number;
  _pvac_free_cipher(ct: number): void;

  _pvac_pedersen_commit_v2(
    amount: bigint,
    blindingPtr: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;
  _pvac_commit_ct_v2(
    pk: number,
    ct: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;

  _pvac_make_zero_proof_bound(
    pk: number,
    sk: number,
    ct: number,
    amount: bigint,
    blindingPtr: number,
  ): number;
  _pvac_make_bound_range_proof(
    pk: number,
    sk: number,
    ct: number,
    amount: bigint,
    blindingPtr: number,
  ): number;
  _pvac_verify_zero_bound(pk: number, ct: number, proof: number, commitPtr: number): number;
  _pvac_verify_bound_range_commitment(
    pk: number,
    ct: number,
    proof: number,
    commitPtr: number,
  ): number;
  _pvac_free_zero_proof(zp: number): void;

  _pvac_serialize_cipher(ct: number, lenPtr: number): number;
  _pvac_deserialize_cipher(dataPtr: number, len: number): number;
  _pvac_serialize_pubkey(pk: number, lenPtr: number): number;
  _pvac_deserialize_pubkey(dataPtr: number, len: number): number;
  _pvac_serialize_zero_proof(zp: number, lenPtr: number): number;
  _pvac_serialize_bound_range_proof(zp: number, lenPtr: number): number;
  _pvac_free_bytes(buf: number): void;

  _pvac_cipher_base_layer_count(ct: number): number;
  _pvac_pubkey_is_key_bound_extension(legacy: number, bound: number): number;
  _pvac_aes_kat?(outPtr: number, outCap: number): number;

  // ── Generation-2 API (webcli a9a6ce6, Nov 2026) ──
  // Unified prove/verify entry points + key-material checks + lane control.
  // All optional at the type level: a legacy WASM build (pre-Nov-2026) simply
  // leaves them undefined and the bridge falls back to the legacy functions.
  _pvac_prove_amount?(
    pk: number,
    sk: number,
    ct: number,
    amount: bigint,
    blindingPtr: number,
    kind: number,
    rule: number,
  ): number;
  _pvac_verify_amount?(
    pk: number,
    ct: number,
    proof: number,
    commitPtr: number,
    kind: number,
    rule: number,
  ): number;
  _pvac_set_lanes?(total: number): number;
  _pvac_ready_build?(points: number): number;
  _pvac_ready_sums?(): number;
  _pvac_dec_value_legacy_i64?(pk: number, sk: number, ct: number, valueOut: number): number;
  _pvac_cipher_has_key_bound_material?(ct: number): number;
  _pvac_cipher_has_canonical_r_com?(pk: number, ct: number): number;
  _pvac_commit_ct_v2(
    pk: number,
    ct: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;
}

/** Proof kinds for pvac_prove_amount (pvac_proof_kind in pvac_c_api.h). */
export const PVAC_PROOF_KIND = {
  AMOUNT: 0,
  REFRESH: 1,
  RANGE: 2,
  HISTORY: 3,
} as const;

/** Proof-rule mask: 1 = wide scalar math, 2 = keyed transcript. */
export type PvacProofRule = number;

let modulePromise: Promise<PvacModule> | null = null;

/**
 * Why the PVAC module could not be loaded.
 *
 * These map to distinct user-facing remedies, so they must stay distinguishable.
 * Previously every failure was swallowed by an empty `catch {}` and surfaced as
 * a generic "module not found", which made the problem impossible to diagnose.
 */
export type PvacFailureReason =
  | 'not-built' // /wasm/pvac.js is missing (404) — run npm run build:wasm
  | 'csp-blocked' // CSP lacks 'wasm-unsafe-eval' — WebAssembly compilation refused
  | 'missing-exports' // module loaded but lacks required functions — stale build
  | 'init-failed' // module loaded but FHE keygen from the wallet seed failed
  | 'unknown';

/** A load failure carrying its classified cause plus an actionable remedy. */
export class PvacLoadError extends Error {
  readonly reason: PvacFailureReason;
  readonly remedy: string;

  constructor(reason: PvacFailureReason, message: string, remedy: string) {
    super(message);
    this.name = 'PvacLoadError';
    this.reason = reason;
    this.remedy = remedy;
  }
}

const REMEDIES: Record<PvacFailureReason, string> = {
  'not-built':
    'The WASM module has not been compiled. Run `npm run build:wasm` to generate public/wasm/pvac.js.',
  'csp-blocked':
    "The Content-Security-Policy is blocking WebAssembly. Add 'wasm-unsafe-eval' to script-src in index.html.",
  'missing-exports': 'The compiled module is out of date. Rebuild it with `npm run build:wasm`.',
  'init-failed':
    'The module loaded but FHE key generation failed. Check the browser console for details.',
  unknown: 'Check the browser console for the underlying error.',
};

/** Build a classified error, attaching the matching remedy. */
function pvacError(reason: PvacFailureReason, message: string): PvacLoadError {
  return new PvacLoadError(reason, message, REMEDIES[reason]);
}

/**
 * Detect a CSP rejection of WebAssembly compilation.
 *
 * Chromium throws `EvalError`/`CompileError` mentioning CSP when `script-src`
 * lacks `'wasm-unsafe-eval'`; Firefox and Safari word it differently, so match
 * on the substrings all engines share.
 */
function isCspFailure(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return (
    /content security policy|unsafe-eval|wasm-eval|EvalError/i.test(msg) ||
    (err instanceof WebAssembly.CompileError && /csp|policy/i.test(msg))
  );
}

/**
 * Verify the glue script is actually served before importing it.
 *
 * A bare dynamic import of a missing file throws a generic module-resolution
 * error that looks identical to a CSP rejection. Probing first lets us tell
 * "never built" apart from "blocked", which need different fixes.
 */
async function assertModuleReachable(url: string): Promise<void> {
  try {
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) {
      throw pvacError('not-built', `PVAC: ${url} returned HTTP ${res.status}`);
    }
  } catch (err) {
    if (err instanceof PvacLoadError) throw err;
    // A network-layer failure here means the asset is not being served.
    throw pvacError('not-built', `PVAC: cannot reach ${url} (${String(err)})`);
  }
}

/**
 * Load the PVAC WASM module. Returns a singleton promise.
 * The Emscripten glue + wasm binary are served from <base>/wasm/pvac.js.
 */
export async function loadPvacModule(): Promise<PvacModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      // Must use an ABSOLUTE URL: a bare specifier fails to resolve, and a
      // relative './wasm/pvac.js' resolves against the bundled asset location
      // (/assets/) → 404. Anchor to Vite's base so it works under sub-paths.
      const base = import.meta.env.BASE_URL || '/';
      const path = `${base}/wasm/pvac.js`.replace(/\/{2,}/g, '/');
      const url = new URL(path, window.location.origin).href;

      // Probe first so "never built" is distinguishable from "blocked by CSP" —
      // a plain dynamic import reports both as an opaque resolution failure.
      await assertModuleReachable(url);

      const factory = (await import(/* @vite-ignore */ url)) as unknown as {
        default: (opts?: Record<string, unknown>) => Promise<PvacModule>;
      };
      // The Emscripten factory is what actually compiles the .wasm binary, so
      // this is where a CSP rejection surfaces.
      const mod = await factory.default();
      if (mod.ready) await mod.ready;
      return mod;
    })().catch((err) => {
      // Reset the singleton so a later retry (e.g. the Reload PVAC button) can
      // try again instead of replaying a cached rejection forever.
      modulePromise = null;
      throw err;
    });
  }
  return modulePromise;
}

/**
 * Short identity fingerprint of a wallet seed (FNV-1a, hex). Not a secret —
 * only used to detect that the bridge singleton is holding a keypair derived
 * from a DIFFERENT wallet than the one now active, so it never needs to be
 * cryptographically strong; it just has to collide never in practice.
 */
function seedFingerprint(seed: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Allocate a buffer in the WASM heap and copy bytes in. */
function writeBytes(mod: PvacModule, bytes: Uint8Array): number {
  const ptr = mod._malloc(bytes.length || 1);
  if (bytes.length) mod.HEAPU8.set(bytes, ptr);
  return ptr;
}

/** Copy bytes out of the WASM heap. */
function readBytes(mod: PvacModule, ptr: number, length: number): Uint8Array {
  return mod.HEAPU8.slice(ptr, ptr + length);
}

/** Free any number of pointers (ignores 0/undefined). */
function freeAll(mod: PvacModule, ...ptrs: (number | undefined)[]): void {
  for (const p of ptrs) if (p) mod._free(p);
}

/** Real WASM-backed PVAC bridge. */
export class WasmPvacBridge implements IPvacBridge {
  private mod: PvacModule | null = null;
  private prm = 0;
  private pk = 0;
  private sk = 0;
  private initialized = false;
  /** Fingerprint of the seed the current keypair was derived from (hex). */
  private initSeedFingerprint = '';
  /** Current proof rule mask (1=wide, 2=keyed); 0 = legacy build. */
  private proofRule: PvacProofRule = 0;

  /** Max representable balance (matches the reference bridge domain check). */
  private static readonly MAX_BALANCE_RAW = 1_000_000_000n * 1_000_000n;

  private require(): PvacModule {
    if (!this.mod || !this.pk || !this.sk) throw new Error('PVAC: not initialized');
    return this.mod;
  }

  /**
   * Whether the loaded WASM build exports the Nov-2026 unified proof API.
   * When false (legacy build), prove/verify fall back to the bound functions
   * and the proof rule is ignored.
   */
  hasUnifiedProofApi(): boolean {
    return (
      !!this.mod &&
      typeof this.mod._pvac_prove_amount === 'function' &&
      typeof this.mod._pvac_verify_amount === 'function'
    );
  }

  /** Set the proof rule mask negotiated from the network (see migration.ts). */
  setProofRule(rule: PvacProofRule): void {
    this.proofRule = rule & 3;
  }

  /** Current proof rule mask. */
  getProofRule(): PvacProofRule {
    return this.proofRule;
  }

  async init(privB64: string): Promise<boolean> {
    // Free any keypair from a previous wallet (account switch) first — the
    // bridge is a singleton, so keeping the old handles would leak account
    // A's FHE keys into account B's operations.
    this.destroy();

    this.mod = await loadPvacModule();

    this.prm = this.mod._pvac_default_params();
    if (!this.prm) throw new Error('PVAC: pvac_default_params returned 0');

    // Seed = first 32 bytes of the decoded priv_b64 (matches PvacBridge::init)
    const skBytes = base64Decode(privB64);
    if (skBytes.length < 32) throw new Error('PVAC: privB64 too short (need >= 32 bytes)');
    const seed = skBytes.subarray(0, 32);

    const seedPtr = writeBytes(this.mod, seed);
    const pkPtr = this.mod._malloc(4);
    const skPtr = this.mod._malloc(4);
    try {
      this.mod._pvac_keygen_from_seed(this.prm, seedPtr, pkPtr, skPtr);
      this.pk = this.mod.getValue(pkPtr, 'i32') as number;
      this.sk = this.mod.getValue(skPtr, 'i32') as number;
      if (!this.pk || !this.sk) throw new Error('PVAC: keygen returned null handle');
      // Identity the keypair was derived for — guards re-init on account switch.
      this.initSeedFingerprint = seedFingerprint(seed);
      this.initialized = true;
      // Pin lanes to 1: the browser runs the module single-threaded (the
      // precompute pool must not try to spawn workers that do not exist).
      this.setLanes(1);
      return true;
    } finally {
      freeAll(this.mod, seedPtr, pkPtr, skPtr);
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Whether the bridge holds a keypair derived from THIS wallet's seed.
   * `isInitialized()` alone is not enough: the singleton survives account
   * switches, and reusing account A's FHE keys for account B would bind the
   * wrong key on-chain (see the requireBridge/autoLoadPvac callers).
   */
  isInitializedFor(privB64: string): boolean {
    if (!this.initialized) return false;
    const skBytes = base64Decode(privB64);
    if (skBytes.length < 32) return false;
    return this.initSeedFingerprint === seedFingerprint(skBytes.subarray(0, 32));
  }

  /**
   * Wipe the keypair and free the WASM handles. Called on wallet lock (the
   * FHE secret key must not outlive the unlock session) and before a re-init
   * for a different wallet. Idempotent.
   */
  destroy(): void {
    if (this.mod) {
      if (this.pk) {
        try {
          this.mod._pvac_free_pubkey(this.pk);
        } catch {
          /* module may already be gone */
        }
      }
      if (this.sk) {
        try {
          this.mod._pvac_free_seckey(this.sk);
        } catch {
          /* module may already be gone */
        }
      }
      if (this.prm) {
        try {
          this.mod._pvac_free_params(this.prm);
        } catch {
          /* module may already be gone */
        }
      }
    }
    this.pk = 0;
    this.sk = 0;
    this.prm = 0;
    this.initialized = false;
    this.initSeedFingerprint = '';
    // A stale negotiated proof policy must not leak into the next wallet.
    this.proofRule = 0;
  }

  // ─── serialization helpers ────────────────────────────────────────────

  /** Call a `uint8_t* fn(handle, size_t* len)` export and copy the result out. */
  private serializePtr(fn: (handle: number, lenPtr: number) => number, handle: number): Uint8Array {
    const mod = this.require();
    const lenPtr = mod._malloc(4);
    let bufPtr = 0;
    try {
      bufPtr = fn(handle, lenPtr);
      if (!bufPtr) throw new Error('PVAC: serialize returned null');
      const len = mod.getValue(lenPtr, 'i32') as number;
      if (len <= 0) throw new Error('PVAC: serialize returned empty buffer');
      return readBytes(mod, bufPtr, len);
    } finally {
      if (bufPtr) mod._pvac_free_bytes(bufPtr);
      mod._free(lenPtr);
    }
  }

  serializeCipher(ctHandle: number): Uint8Array {
    const mod = this.require();
    return this.serializePtr((h, l) => mod._pvac_serialize_cipher(h, l), ctHandle);
  }

  serializeZeroProof(zpHandle: number): Uint8Array {
    const mod = this.require();
    return this.serializePtr((h, l) => mod._pvac_serialize_zero_proof(h, l), zpHandle);
  }

  serializeBoundRangeProof(zpHandle: number): Uint8Array {
    const mod = this.require();
    return this.serializePtr((h, l) => mod._pvac_serialize_bound_range_proof(h, l), zpHandle);
  }

  serializePubkeyBytes(): Uint8Array {
    const mod = this.require();
    return this.serializePtr((h, l) => mod._pvac_serialize_pubkey(h, l), this.pk);
  }

  serializePubkeyB64(): string {
    return base64Encode(this.serializePubkeyBytes());
  }

  // ─── low-level FHE ops (handle-based) ─────────────────────────────────

  /** Encrypt a value → raw cipher handle. Caller must freeCipherHandle(). */
  encryptHandle(amount: bigint, seed?: Uint8Array): number {
    const mod = this.require();
    const useSeed = seed ?? randomBytes(32);
    if (useSeed.length !== 32) throw new Error('PVAC: seed must be 32 bytes');
    const amountNum = Number(amount);
    if (!Number.isSafeInteger(amountNum) || amountNum < 0) {
      throw new Error('PVAC: amount out of supported range (0 .. 2^53)');
    }
    const seedPtr = writeBytes(mod, useSeed);
    try {
      const ct = mod._pvac_enc_value_seeded(this.pk, this.sk, BigInt(amountNum), seedPtr);
      if (!ct) throw new Error('PVAC: encrypt returned null');
      return ct;
    } finally {
      mod._free(seedPtr);
    }
  }

  /** Deserialize a cipher from a "hfhe_v1|<b64>" string → handle (0 if empty). */
  decodeCipherHandle(s: string): number {
    const mod = this.require();
    if (!s || s === '0') return 0;
    if (!s.startsWith(HFHE_PREFIX)) {
      throw new Error('PVAC: cipher missing hfhe_v1 prefix');
    }
    const raw = base64Decode(s.slice(HFHE_PREFIX.length));
    // The cipher comes from an RPC response: refuse absurdly large blobs
    // before _malloc — a hostile node must not be able to OOM the tab
    // (legitimate hfhe_v1 ciphers are a few hundred KB at most).
    if (raw.length > MAX_CIPHER_BLOB_BYTES) {
      throw new Error('PVAC: cipher blob too large');
    }
    const dataPtr = writeBytes(mod, raw);
    try {
      const ct = mod._pvac_deserialize_cipher(dataPtr, raw.length);
      if (!ct) throw new Error('PVAC: cannot decode cipher');
      return ct;
    } finally {
      mod._free(dataPtr);
    }
  }

  freeCipherHandle(ct: number): void {
    if (ct && this.mod) this.mod._pvac_free_cipher(ct);
  }

  freeZeroProofHandle(zp: number): void {
    if (zp && this.mod) this.mod._pvac_free_zero_proof(zp);
  }

  /** Homomorphic subtraction on handles: a - b → new handle. */
  ctSubHandle(a: number, b: number): number {
    const mod = this.require();
    const out = mod._pvac_ct_sub(this.pk, a, b);
    if (!out) throw new Error('PVAC: ct_sub returned null');
    return out;
  }

  /**
   * Commitment over a ciphertext (pvac_commit_ct_v2) — binds the cipher to a
   * ristretto point without revealing the value. Used by stealth v5.
   */
  commitCtHandle(ct: number): Uint8Array {
    const mod = this.require();
    const outPtr = mod._malloc(32);
    const outLenPtr = mod._malloc(4);
    try {
      const rc = mod._pvac_commit_ct_v2(this.pk, ct, outPtr, 32, outLenPtr);
      const outLen = mod.getValue(outLenPtr, 'i32') as number;
      if (rc !== 0 || outLen !== 32) throw new Error('PVAC: commit_ct_v2 failed');
      return readBytes(mod, outPtr, 32);
    } finally {
      freeAll(mod, outPtr, outLenPtr);
    }
  }

  /** Decrypt a cipher handle to an int64. Returns null if outside the valid domain. */
  decryptHandle(ct: number): bigint | null {
    const mod = this.require();
    const outPtr = mod._malloc(8);
    try {
      const ok = mod._pvac_dec_value_i64(this.pk, this.sk, ct, outPtr);
      if (!ok) return null;
      const lo = BigInt(mod.getValue(outPtr, 'i32') as number) & 0xffffffffn;
      const hi = BigInt(mod.getValue(outPtr + 4, 'i32') as number);
      let v = (hi << 32n) | lo;
      // Interpret as signed 64-bit
      if (v >= 1n << 63n) v -= 1n << 64n;
      if (v < 0n || v > WasmPvacBridge.MAX_BALANCE_RAW) return null;
      return v;
    } finally {
      mod._free(outPtr);
    }
  }

  /** Pedersen commitment (32 bytes) over amount + blinding. */
  pedersenCommitBytes(amount: bigint, blinding: Uint8Array): Uint8Array {
    const mod = this.require();
    if (blinding.length !== 32) throw new Error('PVAC: blinding must be 32 bytes');
    const amountNum = Number(amount);
    if (!Number.isSafeInteger(amountNum) || amountNum < 0) {
      throw new Error('PVAC: amount out of supported range');
    }
    const blindingPtr = writeBytes(mod, blinding);
    const outPtr = mod._malloc(32);
    const outLenPtr = mod._malloc(4);
    try {
      const rc = mod._pvac_pedersen_commit_v2(
        BigInt(amountNum),
        blindingPtr,
        outPtr,
        32,
        outLenPtr,
      );
      const outLen = mod.getValue(outLenPtr, 'i32') as number;
      if (rc !== 0 || outLen !== 32) throw new Error('PVAC: pedersen_commit_v2 failed');
      return readBytes(mod, outPtr, 32);
    } finally {
      freeAll(mod, blindingPtr, outPtr, outLenPtr);
    }
  }

  /** Zero-knowledge proof bound to a cipher + amount + blinding → handle. */
  makeZeroProofBoundHandle(ct: number, amount: bigint, blinding: Uint8Array): number {
    return this.proveAmountHandle(ct, amount, blinding, PVAC_PROOF_KIND.AMOUNT);
  }

  /** Bound range proof over a cipher (used for the new balance in decrypt) → handle. */
  makeBoundRangeProofHandle(ct: number, amount: bigint, blinding: Uint8Array): number {
    return this.proveAmountHandle(ct, amount, blinding, PVAC_PROOF_KIND.RANGE);
  }

  /**
   * Unified proof generation (webcli make_cipher_proof / make_range_proof):
   * pvac_prove_amount on a Nov-2026 build, legacy bound functions otherwise.
   */
  proveAmountHandle(
    ct: number,
    amount: bigint,
    blinding: Uint8Array,
    kind: number,
    rule?: PvacProofRule,
  ): number {
    const mod = this.require();
    if (blinding.length !== 32) throw new Error('PVAC: blinding must be 32 bytes');
    const amountNum = Number(amount);
    if (!Number.isSafeInteger(amountNum) || amountNum < 0) {
      throw new Error('PVAC: amount out of supported range');
    }
    const blindingPtr = writeBytes(mod, blinding);
    try {
      if (this.hasUnifiedProofApi()) {
        const zp = mod._pvac_prove_amount!(
          this.pk,
          this.sk,
          ct,
          BigInt(amountNum),
          blindingPtr,
          kind,
          rule ?? this.proofRule,
        );
        if (!zp) throw new Error('PVAC: prove_amount returned null');
        return zp;
      }
      // Legacy build — no rule parameter exists on this path.
      // Check the INSTALLED rule, not just the argument: when negotiation
      // installed a non-legacy policy (wide/keyed) this build cannot honour
      // it, and silently producing a mask-0 proof would be a downgrade the
      // node will reject after the tx is already signed and broadcast.
      if (this.proofRule !== 0 || (rule !== undefined && rule !== 0)) {
        throw new Error(
          'PVAC: network requires the Nov 2026 proof policy — rebuild the WASM module (npm run build:wasm) against the updated webcli pvac/ sources',
        );
      }
      const fn =
        kind === PVAC_PROOF_KIND.RANGE
          ? mod._pvac_make_bound_range_proof
          : mod._pvac_make_zero_proof_bound;
      const zp = fn(this.pk, this.sk, ct, BigInt(amountNum), blindingPtr);
      if (!zp) throw new Error('PVAC: proof generation returned null');
      return zp;
    } finally {
      mod._free(blindingPtr);
    }
  }

  /**
   * Unified proof verification (webcli verify_cipher_proof / verify_range_proof):
   * pvac_verify_amount on a Nov-2026 build, legacy verify otherwise.
   */
  verifyAmountHandle(
    ct: number,
    zp: number,
    commitment: Uint8Array,
    kind: number,
    rule?: PvacProofRule,
  ): boolean {
    const mod = this.require();
    if (commitment.length !== 32) return false;
    const commitPtr = writeBytes(mod, commitment);
    try {
      if (this.hasUnifiedProofApi()) {
        return (
          mod._pvac_verify_amount!(this.pk, ct, zp, commitPtr, kind, rule ?? this.proofRule) !== 0
        );
      }
      const fn =
        kind === PVAC_PROOF_KIND.RANGE
          ? mod._pvac_verify_bound_range_commitment
          : mod._pvac_verify_zero_bound;
      return fn(this.pk, ct, zp, commitPtr) !== 0;
    } finally {
      mod._free(commitPtr);
    }
  }

  /** Verify a bound range proof against a commitment. */
  verifyBoundRangeCommitment(ct: number, zp: number, commitment: Uint8Array): boolean {
    return this.verifyAmountHandle(ct, zp, commitment, PVAC_PROOF_KIND.RANGE);
  }

  /** Number of base layers in a cipher (used by refresh policy checks). */
  baseLayerCount(ct: number): number {
    const mod = this.require();
    return mod._pvac_cipher_base_layer_count(ct);
  }

  /**
   * Whether the cipher carries key-bound proof material (Nov-2026 API).
   * Returns false on a legacy build — callers treat that as "unknown", not
   * "missing", and skip the privacy-refresh gate rather than blocking.
   */
  /** Whether the loaded build can report key-bound proof material at all. */
  hasKeyProofSupport(): boolean {
    return typeof this.require()._pvac_cipher_has_key_bound_material === 'function';
  }

  /** Whether the loaded build can report canonical-r commitments at all. */
  hasCommittedRSupport(): boolean {
    return typeof this.require()._pvac_cipher_has_canonical_r_com === 'function';
  }

  hasKeyProofHandle(ct: number): boolean {
    const mod = this.require();
    if (typeof mod._pvac_cipher_has_key_bound_material !== 'function') return false;
    return mod._pvac_cipher_has_key_bound_material(ct) === 1;
  }

  /**
   * Whether the cipher's r is canonically committed (Nov-2026 API).
   * Same legacy-build caveat as hasKeyProofHandle.
   */
  hasCommittedRHandle(ct: number): boolean {
    const mod = this.require();
    if (typeof mod._pvac_cipher_has_canonical_r_com !== 'function') return false;
    return mod._pvac_cipher_has_canonical_r_com(this.pk, ct) === 1;
  }

  /**
   * Decrypt with the legacy v1 mask as a fallback when the current decoder
   * fails (old ciphers from before the profile change). Mirrors
   * pvac_dec_value_legacy_i64 in the reference bridge.
   */
  decryptLegacyHandle(ct: number): bigint | null {
    const mod = this.require();
    if (typeof mod._pvac_dec_value_legacy_i64 !== 'function') return null;
    const outPtr = mod._malloc(8);
    try {
      const ok = mod._pvac_dec_value_legacy_i64(this.pk, this.sk, ct, outPtr);
      if (!ok) return null;
      const lo = BigInt(mod.getValue(outPtr, 'i32') as number) & 0xffffffffn;
      const hi = BigInt(mod.getValue(outPtr + 4, 'i32') as number);
      let v = (hi << 32n) | lo;
      if (v >= 1n << 63n) v -= 1n << 64n;
      if (v < 0n || v > WasmPvacBridge.MAX_BALANCE_RAW) return null;
      return v;
    } finally {
      mod._free(outPtr);
    }
  }

  /** Whether a remote (legacy) pubkey is a key-bound extension of the local one. */
  pubkeyExtendsLocal(legacyB64: string): boolean {
    const mod = this.require();
    let legacy = 0;
    let dataPtr = 0;
    try {
      const raw = base64Decode(legacyB64);
      if (raw.length > MAX_CIPHER_BLOB_BYTES) return false;
      dataPtr = writeBytes(mod, raw);
      legacy = mod._pvac_deserialize_pubkey(dataPtr, raw.length);
      if (!legacy) return false;
      return mod._pvac_pubkey_is_key_bound_extension(legacy, this.pk) === 1;
    } catch {
      return false;
    } finally {
      if (legacy) mod._pvac_free_pubkey(legacy);
      if (dataPtr) mod._free(dataPtr);
    }
  }

  // ─── transport encoding (matches the reference bridge) ────────────────

  /** "hfhe_v1|" + base64(serialize_cipher(ct)) */
  encodeBoundCipherHandle(ct: number): string {
    return HFHE_PREFIX + base64Encode(this.serializeCipher(ct));
  }

  /** "zkzp_v2|" + base64(serialize_zero_proof(zp)) */
  encodeZeroProofHandle(zp: number): string {
    return ZKZP_PREFIX + base64Encode(this.serializeZeroProof(zp));
  }

  /** "rp_v1|" + base64(serialize_bound_range_proof(zp)) */
  encodeBoundRangeProofHandle(zp: number): string {
    return RP_PREFIX + base64Encode(this.serializeBoundRangeProof(zp));
  }

  /**
   * Decrypt an on-chain encrypted-balance cipher string to a raw amount.
   * Returns 0n for an empty balance, or null when the value is outside the
   * valid balance domain (i.e. a legacy blob that needs an upgrade).
   *
   * Mirrors PvacBridge::get_balance: both the current and legacy v1 decoders
   * run; when both succeed with DIFFERENT values the profile is ambiguous and
   * the caller must refuse rather than guess.
   */
  tryGetBalance(cipherStr: string): bigint | null {
    if (!cipherStr || cipherStr === '0') return 0n;
    let ct = 0;
    try {
      ct = this.decodeCipherHandle(cipherStr);
      if (!ct) return 0n;
      const current = this.decryptHandle(ct);
      const legacy = this.decryptLegacyHandle(ct);
      if (current !== null && legacy !== null && current !== legacy) {
        throw new Error('encrypted balance mask profile is ambiguous');
      }
      if (current !== null) return current;
      if (legacy !== null) return legacy;
      return null;
    } catch (e) {
      // Ambiguity is a hard error, not a silent null.
      if (e instanceof Error && e.message.includes('ambiguous')) throw e;
      return null;
    } finally {
      this.freeCipherHandle(ct);
    }
  }

  /**
   * Cap the library's worker-lane count. The browser build runs the WASM on a
   * single thread, so lanes must be pinned to 1 to avoid the library spawning
   * pthreads that cannot exist (webcli calls this at startup).
   */
  setLanes(total = 1): void {
    const mod = this.require();
    if (typeof mod._pvac_set_lanes === 'function') mod._pvac_set_lanes(total);
  }

  // ─── IPvacBridge surface (object-based, for compatibility) ────────────

  encrypt(amount: bigint, seed?: Uint8Array): PvacCipher {
    const ct = this.encryptHandle(amount, seed);
    try {
      return { version: 'hfhe_v1', bytes: this.serializeCipher(ct) };
    } finally {
      this.freeCipherHandle(ct);
    }
  }

  decrypt(cipher: PvacCipher): bigint | null {
    let ct = 0;
    try {
      ct = this.decodeCipherHandle(this.encodeBoundCipher(cipher));
      if (!ct) return 0n;
      return this.decryptHandle(ct);
    } catch {
      return null;
    } finally {
      this.freeCipherHandle(ct);
    }
  }

  getBalance(cipherStr: string): bigint {
    return this.tryGetBalance(cipherStr) ?? 0n;
  }

  pedersenCommit(amount: bigint, blinding: Uint8Array): PvacCommitment {
    return { bytes: this.pedersenCommitBytes(amount, blinding) };
  }

  makeZeroProofBound(cipher: PvacCipher, amount: bigint, blinding: Uint8Array): PvacZeroProof {
    let ct = 0;
    let zp = 0;
    try {
      ct = this.decodeCipherHandle(this.encodeBoundCipher(cipher));
      zp = this.makeZeroProofBoundHandle(ct, amount, blinding);
      return { bytes: this.serializeZeroProof(zp) };
    } finally {
      this.freeZeroProofHandle(zp);
      this.freeCipherHandle(ct);
    }
  }

  verifyZeroProof(cipher: PvacCipher, proof: PvacZeroProof, commitment: PvacCommitment): boolean {
    const mod = this.require();
    let ct = 0;
    let zp = 0;
    let dataPtr = 0;
    let commitPtr = 0;
    try {
      ct = this.decodeCipherHandle(this.encodeBoundCipher(cipher));
      dataPtr = writeBytes(mod, proof.bytes);
      zp = (
        mod as unknown as {
          _pvac_deserialize_zero_proof(d: number, l: number): number;
        }
      )._pvac_deserialize_zero_proof(dataPtr, proof.bytes.length);
      if (!ct || !zp) return false;
      commitPtr = writeBytes(mod, commitment.bytes);
      return mod._pvac_verify_zero_bound(this.pk, ct, zp, commitPtr) !== 0;
    } catch {
      return false;
    } finally {
      this.freeZeroProofHandle(zp);
      this.freeCipherHandle(ct);
      freeAll(mod, dataPtr, commitPtr);
    }
  }

  encodeBoundCipher(cipher: PvacCipher): string {
    return `${cipher.version}|${base64Encode(cipher.bytes)}`;
  }

  decodeCipher(s: string): PvacCipher {
    if (s === '0' || s === '') return { version: 'hfhe_v1', bytes: new Uint8Array(0) };
    const idx = s.indexOf('|');
    if (idx < 0) throw new Error('decodeCipher: missing version separator');
    return { version: s.slice(0, idx), bytes: base64Decode(s.slice(idx + 1)) };
  }

  encodeZeroProof(proof: PvacZeroProof): string {
    return `zkzp_v2|${base64Encode(proof.bytes)}`;
  }

  decodeZeroProof(s: string): PvacZeroProof {
    const idx = s.indexOf('|');
    if (idx < 0) throw new Error('decodeZeroProof: missing version separator');
    return { bytes: base64Decode(s.slice(idx + 1)) };
  }

  ctSub(a: PvacCipher, b: PvacCipher): PvacCipher {
    let ha = 0;
    let hb = 0;
    let hout = 0;
    try {
      ha = this.decodeCipherHandle(this.encodeBoundCipher(a));
      hb = this.decodeCipherHandle(this.encodeBoundCipher(b));
      hout = this.ctSubHandle(ha, hb);
      return { version: 'hfhe_v1', bytes: this.serializeCipher(hout) };
    } finally {
      this.freeCipherHandle(hout);
      this.freeCipherHandle(hb);
      this.freeCipherHandle(ha);
    }
  }

  encryptZero(seed?: Uint8Array): PvacCipher {
    const mod = this.require();
    const useSeed = seed ?? randomBytes(32);
    if (useSeed.length !== 32) throw new Error('PVAC: seed must be 32 bytes');
    const seedPtr = writeBytes(mod, useSeed);
    let ct = 0;
    try {
      ct = mod._pvac_enc_zero_seeded(this.pk, this.sk, seedPtr);
      if (!ct) throw new Error('PVAC: encrypt_zero returned null');
      return { version: 'hfhe_v1', bytes: this.serializeCipher(ct) };
    } finally {
      this.freeCipherHandle(ct);
      mod._free(seedPtr);
    }
  }
}

/**
 * Attempt to load the PVAC WASM module and replace the global bridge.
 * Returns true if loaded successfully.
 *
 * On failure the classified reason is logged, and the thrown `PvacLoadError`
 * is available to callers that want to surface the remedy in the UI.
 */
export async function loadPvacWasm(_wasmUrl?: string): Promise<boolean> {
  try {
    await loadPvacWasmOrThrow();
    return true;
  } catch (err) {
    if (err instanceof PvacLoadError) {
      console.error(`[PVAC] ${err.reason}: ${err.message}\n  → ${err.remedy}`);
    } else {
      console.error('[PVAC] Unexpected load failure:', err);
    }
    return false;
  }
}

/**
 * Same as `loadPvacWasm` but throws a classified `PvacLoadError` instead of
 * returning false, so the caller can present the precise cause and remedy.
 */
export async function loadPvacWasmOrThrow(): Promise<void> {
  let mod: PvacModule;
  try {
    mod = await loadPvacModule();
  } catch (err) {
    if (err instanceof PvacLoadError) throw err;
    if (isCspFailure(err)) {
      throw pvacError('csp-blocked', `PVAC: WebAssembly blocked by CSP (${String(err)})`);
    }
    throw pvacError('unknown', `PVAC: module load failed (${String(err)})`);
  }

  // Verify the exports we actually depend on are present. The serialization
  // functions were missing from earlier builds, which silently broke
  // encrypt/decrypt (the node rejected the tx as "malformed").
  const required: (keyof PvacModule)[] = [
    '_pvac_default_params',
    '_pvac_keygen_from_seed',
    '_pvac_enc_value_seeded',
    '_pvac_serialize_cipher',
    '_pvac_deserialize_cipher',
    '_pvac_serialize_zero_proof',
    '_pvac_serialize_bound_range_proof',
    '_pvac_pedersen_commit_v2',
    '_pvac_make_zero_proof_bound',
    '_pvac_make_bound_range_proof',
    '_pvac_dec_value_i64',
    '_pvac_ct_sub',
    '_pvac_free_bytes',
  ];
  const missing = required.filter((fn) => typeof mod[fn] !== 'function');
  if (missing.length > 0) {
    throw pvacError(
      'missing-exports',
      `PVAC: compiled module is missing ${missing.length} export(s): ${missing.join(', ')}`,
    );
  }

  const { setPvacBridge, getPvacBridge } = await import('./index');
  // Tear down the outgoing bridge's WASM handles before the swap — dropping
  // the singleton reference alone would leak its keypair and params handles.
  try {
    (getPvacBridge() as WasmPvacBridge).destroy();
  } catch {
    /* outgoing bridge may be the stub */
  }
  setPvacBridge(new WasmPvacBridge());
}

export { sha256, randomBytes };
