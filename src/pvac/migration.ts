/**
 * Proof-policy negotiation and upgrade gates — port of lib/pvac_migration.hpp
 * and lib/pvac_upgrade_policy.hpp from the reference webcli (a9a6ce6, Nov 2026).
 *
 * WHY THIS EXISTS: the node now serves a per-network proof policy
 * (`octra_pvacMigrationStatus`) that decides HOW proofs must be produced:
 *
 *   proof_math = "wide" → ScalarRule::Wide (no 128-bit scalar truncation)
 *   proof_math = "prior" → legacy scalar rule
 *   proof_key  = true    → keyed transcript (pk digest bound into bulletproof)
 *
 * The two flags combine into a 2-bit mask (1 = wide math, 2 = keyed
 * transcript) that is threaded through pvac_prove_amount / pvac_verify_amount.
 * A proof produced under the wrong mask is rejected by the node, and the
 * wallet must re-prepare the transaction instead of blindly resending:
 *
 *   require_proof_policy(prepared, current)
 *     → "proof policy changed; nothing sent; prepare the transaction again"
 */
import type { RpcClient } from '../rpc/client';
import type { WasmPvacBridge } from './wasm-bridge';

/** Bitmask: 1 = wide scalar math, 2 = keyed transcript. 0 = fully legacy. */
export type ProofPolicy = number;

/** Human-readable parts of a negotiated policy, for logs and UI. */
export interface ProofPolicyParts {
  math: 'wide' | 'prior';
  keyed: boolean;
}

/** Decode a policy mask into its named parts. */
export function proofPolicyParts(policy: ProofPolicy): ProofPolicyParts {
  return {
    math: (policy & 1) !== 0 ? 'wide' : 'prior',
    keyed: (policy & 2) !== 0,
  };
}

/** Re-encode named parts into the mask. */
export function proofPolicyMask(parts: ProofPolicyParts): ProofPolicy {
  return (parts.math === 'wide' ? 1 : 0) | (parts.keyed ? 2 : 0);
}

/**
 * Thrown when the network's proof policy shifted between transaction
 * preparation and submission. Mirrors octra::RpcStateError in webcli.
 */
export class ProofPolicyChangedError extends Error {
  constructor() {
    super('proof policy changed; nothing sent; prepare the transaction again');
    this.name = 'ProofPolicyChangedError';
  }
}

/**
 * Thrown when the migration status cannot be understood at all — the wallet
 * must refuse to produce proofs rather than guess a policy.
 */
export class ProofPolicyUnavailableError extends Error {
  constructor(detail: string) {
    super(`network proof arithmetic is unavailable: ${detail}`);
    this.name = 'ProofPolicyUnavailableError';
  }
}

/** Raw shape of `octra_pvacMigrationStatus` as served by the node. */
export interface PvacMigrationStatus {
  proof_math?: unknown;
  proof_key?: unknown;
  cipher_proof_rule?: unknown;
  can_cipher_proof_migrate?: unknown;
  cipher_format?: unknown;
  cipher_class?: unknown;
  key_class?: unknown;
  [key: string]: unknown;
}

/**
 * Compute the proof policy mask from a migration-status object.
 * Port of octra::proof_policy — throws (never guesses) when the fields are
 * missing or of the wrong type.
 */
export function proofPolicy(status: PvacMigrationStatus): ProofPolicy {
  if (!status || typeof status !== 'object') {
    throw new ProofPolicyUnavailableError('status is not an object');
  }
  const math = status.proof_math;
  let wide: boolean;
  if (math === 'wide') wide = true;
  else if (math === 'prior') wide = false;
  else throw new ProofPolicyUnavailableError('proof_math is missing or unknown');

  const key = status.proof_key;
  if (typeof key !== 'boolean') {
    throw new ProofPolicyUnavailableError('proof_key is missing or not a boolean');
  }
  return (wide ? 1 : 0) | (key ? 2 : 0);
}

/**
 * Gate between preparation and submission. Throws ProofPolicyChangedError so
 * the caller aborts BEFORE signing/broadcasting (webcli semantics: nothing is
 * sent; the user re-prepares).
 */
export function requireProofPolicy(prepared: ProofPolicy, current: ProofPolicy): void {
  if (prepared !== current) throw new ProofPolicyChangedError();
}

/** Raw shape of `octra_runtimeVersion`. */
export interface RuntimeVersion {
  schema?: unknown;
  chain_id?: unknown;
  consensus_rules_id?: unknown;
  consensus_profile?: unknown;
  runtime_profile_hash?: unknown;
}

/**
 * Known devnet runtime profile hashes that imply "wide" math, from webcli's
 * profile_math(). A runtime that matches one of these serves the wide rule.
 */
const WIDE_RUNTIME_PROFILES = new Set([
  '86a3e354b18cad2cd2ec35c63a61924aa78363fef2e93e1b5f5b37badd7d0c0c',
  '1d46b19e336be6978b7a27b3fc04eda930cd58114858fd8a822c29c2e96ff13a',
]);

/**
 * Derive the wide-math flag from `octra_runtimeVersion` — the fallback when a
 * node predates `octra_pvacMigrationStatus`. Port of octra::profile_math.
 */
export function profileMath(runtime: RuntimeVersion): boolean {
  if (
    runtime &&
    typeof runtime === 'object' &&
    runtime.schema === 'octra-runtime-release-v1' &&
    runtime.chain_id === 'octra-devnet-9871-cluster' &&
    runtime.consensus_rules_id === 'finalized_rejection_commitment' &&
    runtime.consensus_profile === 16
  ) {
    const hash = runtime.runtime_profile_hash;
    if (typeof hash === 'string' && WIDE_RUNTIME_PROFILES.has(hash)) return true;
  }
  throw new ProofPolicyUnavailableError('runtime profile not recognized');
}

/**
 * Whether the stored cipher sits on the historical-key migration route: the
 * node requires a cipher-proof migration (key switch) before new proofs can
 * be produced against this ciphertext. Port of octra::cipher_route.
 */
export function cipherRoute(status: PvacMigrationStatus): boolean {
  return Boolean(
    status &&
    typeof status === 'object' &&
    status.cipher_proof_rule === 'active' &&
    status.can_cipher_proof_migrate === true &&
    (status.cipher_format === 'proven' ||
      (status.cipher_format === undefined && status.cipher_class === 'v3')) &&
    status.key_class === 'historical',
  );
}

/**
 * Negotiate the current proof policy for an address.
 *
 * Order (mirrors webcli's read_proof_policy):
 *   1. `octra_pvacMigrationStatus(addr)` — authoritative when present.
 *   2. `octra_runtimeVersion()` — devnet fallback via profile hash.
 *
 * Returns null when neither method is served by the node (older node) — the
 * caller then falls back to the legacy proof path rather than failing hard,
 * matching the bridge's dual-generation behaviour.
 */
export async function readProofPolicy(rpc: RpcClient, addr: string): Promise<ProofPolicy | null> {
  const status = await rpc.getPvacMigrationStatus(addr);
  if (status.ok && status.result) {
    try {
      return proofPolicy(status.result as PvacMigrationStatus);
    } catch (e) {
      if (e instanceof ProofPolicyUnavailableError) throw e;
      throw new ProofPolicyUnavailableError('malformed migration status');
    }
  }

  const runtime = await rpc.getRuntimeVersion();
  if (runtime.ok && runtime.result) {
    try {
      // Runtime fallback implies wide math; no key-binding information is
      // available on this route, so the transcript stays unkeyed (mask bit 0).
      return profileMath(runtime.result as RuntimeVersion) ? 1 : 0;
    } catch (e) {
      if (e instanceof ProofPolicyUnavailableError) {
        // An unrecognized runtime profile is "no information", not an error:
        // fall back to the legacy proof path instead of failing every
        // private operation on the node.
        return null;
      }
      throw e;
    }
  }

  return null;
}

// ─── upgrade policy gates (lib/pvac_upgrade_policy.hpp) ───────────────────

/** Fee bounds the node enforces for private operations. */
export const MIN_FEE_RAW = 5000n;
export const MAX_FEE_RAW = 10_000_000n;

/** Base layers at/above which a private spend demands a refresh first. */
export const PRIVATE_SPEND_REFRESH_BASE_LAYERS = 4;
/** Base layers the node keeps private results under. */
export const PRIVATE_RESULT_LAYERS = 6;
/** Layers each claim adds on top of the stored cipher. */
export const CLAIM_DELTA_LAYERS = 2;

/** The exact phrase the node requires to reset an encrypted balance. */
export const ENCRYPTED_BALANCE_RESET_PHRASE = 'RESET ENCRYPTED BALANCE';

/** Validate a fee against the node's private-operation bounds. */
export function feeAllowed(feeRaw: bigint): boolean {
  return feeRaw >= MIN_FEE_RAW && feeRaw <= MAX_FEE_RAW;
}

/** Whether a compact refresh must run before the next private spend. */
export function refreshBeforePrivateSpend(baseLayers: number): boolean {
  return baseLayers >= PRIVATE_SPEND_REFRESH_BASE_LAYERS;
}

/** How many more claims the stored cipher can absorb right now. */
export function claimCapacity(baseLayers: number): number {
  if (baseLayers >= PRIVATE_RESULT_LAYERS) return 0;
  return Math.floor((PRIVATE_RESULT_LAYERS - baseLayers) / CLAIM_DELTA_LAYERS);
}

/** Whether an encrypt (deposit) is still allowed at this layer count. */
export function depositAllowed(baseLayers: number): boolean {
  return baseLayers <= PRIVATE_RESULT_LAYERS - CLAIM_DELTA_LAYERS;
}

/** Whether the typed phrase matches the node's reset phrase. */
export function resetAllowed(value: string): boolean {
  return value === ENCRYPTED_BALANCE_RESET_PHRASE;
}

/**
 * Whether the stored encrypted balance needs a privacy refresh before it can
 * back a private spend. Port of pvac_balance_needs_privacy_refresh (main.cpp):
 * the cipher must carry key-bound proof material AND a committed r.
 */
export function balanceNeedsPrivacyRefresh(
  bridge: WasmPvacBridge,
  cipher: string,
): { needed: boolean; reason?: string } {
  if (!cipher || cipher === '0') return { needed: false };
  let ct = 0;
  try {
    ct = bridge.decodeCipherHandle(cipher);
    if (!ct) return { needed: false };
    if (!bridge.hasKeyProofSupport() || !bridge.hasCommittedRSupport()) {
      // Legacy build: the answer is "unknown", not "missing" — skip the gate
      // rather than blocking every private spend with a refresh demand no
      // operation in this app can satisfy.
      return { needed: false };
    }
    if (!bridge.hasKeyProofHandle(ct)) {
      return {
        needed: true,
        reason: 'encrypted balance privacy refresh required before private spend',
      };
    }
    if (!bridge.hasCommittedRHandle(ct)) {
      return {
        needed: true,
        reason: 'encrypted balance privacy refresh required before private spend',
      };
    }
    return { needed: false };
  } catch {
    // An undecodable cipher is a hard upgrade case, not a refresh case.
    return { needed: false };
  } finally {
    bridge.freeCipherHandle(ct);
  }
}
