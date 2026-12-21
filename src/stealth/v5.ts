/**
 * Stealth v5 — full FHE private-spend envelope, scanner and claim.
 *
 * Port of the /api/stealth/send, /api/stealth/scan and /api/stealth/claim
 * handlers from webcli main.cpp (a9a6ce6, Nov 2026). The v5 envelope:
 *
 *   stealth_data = {
 *     version: 5,
 *     delta_cipher:        "hfhe_v1|…"  FHE(amount) — subtracted from the sender's
 *                                          encrypted balance homomorphically
 *     commitment:          b64(commit_ct(delta_cipher))
 *     range_proof_delta:   "rp_v1|…"    range proof over the delta cipher
 *     range_proof_balance: "rp_v1|…"    range proof over the new balance cipher
 *     eph_pub:             b64 X25519 ephemeral public key
 *     stealth_tag:         hex(16)      SHA-256(shared ‖ OCTRA_STEALTH_TAG_V1)[0:16]
 *     enc_amount:          b68          AES-GCM(amount u64 LE ‖ blinding[32])
 *     claim_pub:           hex(32)      SHA-256(claim_secret ‖ to ‖ OCTRA_CLAIM_BIND_V1)
 *     amount_commitment:   b64          Pedersen(amount, blinding)
 *     send_zero_proof:     "zkzp_v2|…"  amount proof over the delta cipher
 *   }
 *
 * The transaction carrying it is to_="stealth", amount="0" — neither the
 * recipient nor the amount is visible on-chain.
 *
 * claim_data (op_type "claim", to_ = self):
 *   { version: 5, output_id, claim_cipher, commitment, claim_secret(hex), zero_proof }
 */
import type { RpcClient, StealthOutput } from '../rpc/client';
import { parseStealthCursor } from '../rpc/client';
import type { Wallet } from '../wallet/wallet';
import {
  signTransaction,
  buildTxJson,
  nowTs,
  type Transaction,
  type SignOptions,
} from '../tx/builder';
import { base64Decode, base64Encode } from '../crypto/base64';
import { randomBytes } from '../crypto/random';
import { getPvacBridge, isPvacWasmAvailable } from '../pvac';
import type { WasmPvacBridge } from '../pvac/wasm-bridge';
import { PVAC_PROOF_KIND } from '../pvac/wasm-bridge';
import {
  readProofPolicy,
  requireProofPolicy,
  balanceNeedsPrivacyRefresh,
  refreshBeforePrivateSpend,
  feeAllowed,
  MIN_FEE_RAW,
  MAX_FEE_RAW,
  type ProofPolicy,
} from '../pvac/migration';
import {
  ecdhSharedSecret,
  computeStealthTag,
  computeClaimSecret,
  decryptStealthAmount,
  deriveViewKeypair,
  toHex,
} from './index';

/** Scan limits — mirror lib/stealth_scan.hpp. */
const PAGE_LIMIT = 256;
const OUTPUT_LIMIT = 65_536;
const PAGE_COUNT_LIMIT = 1024;

/**
 * Resolve signing options from wallet settings + RPC (spec A call-site rule).
 * Settings fields `chainId`/`signingDomain` are read defensively (Agent B adds
 * them to the Settings type); when absent or empty the result is undefined and
 * every signature stays legacy/historical. A context-resolution failure is
 * surfaced as an error — signing under an unverifiable profile would defeat
 * the purpose of the domain check.
 */
export async function resolveSigningOptionsFromRpc(
  rpc: RpcClient,
): Promise<SignOptions | undefined> {
  let settings: { chainId?: string; signingDomain?: string } | null;
  try {
    const { useWalletStore } = await import('../store/wallet-store');
    settings = (useWalletStore.getState().settings ?? null) as {
      chainId?: string;
      signingDomain?: string;
    } | null;
  } catch {
    settings = null;
  }
  const chainId = settings?.chainId ?? '';
  if (!chainId) return undefined;
  const { resolveSigningContext } = await import('../tx/builder');
  const ctx = await resolveSigningContext(
    { chainId, signingDomain: settings?.signingDomain ?? '' },
    rpc,
  );
  return { profile: ctx.profile, runtime: ctx.runtime, format: ctx.format };
}

/**
 * Default claim fee. Webcli shipped "3000", but the Nov-2026 node enforces a
 * 5,000 OU minimum for private operations (MIN_FEE_RAW in pvac/migration.ts),
 * so a 3,000 fee would be rejected on arrival. Callers should prefer the
 * node-served fee via rpc.getFeeForOp('claim', CLAIM_FEE_DEFAULT).
 */
export const CLAIM_FEE_DEFAULT = '5000';

/** Fetch every stealth output from `fromEpoch`, page by page. */
export async function fetchStealthOutputs(
  rpc: RpcClient,
  fromEpoch: number,
  timeoutSec = 5,
): Promise<{ ok: true; outputs: StealthOutput[]; pages: number } | { ok: false; error: string }> {
  const outputs: StealthOutput[] = [];
  let beforeId = -1;

  for (let pageIndex = 0; pageIndex < PAGE_COUNT_LIMIT; pageIndex++) {
    const page = await rpc.getStealthOutputsPage(fromEpoch, beforeId, PAGE_LIMIT, timeoutSec);
    if (!page.ok || !page.result) {
      return { ok: false, error: page.error ?? 'stealth page request failed' };
    }
    const result = page.result;
    if (!Array.isArray(result.outputs) || typeof result.has_more !== 'boolean') {
      return { ok: false, error: 'invalid stealth page response' };
    }
    if (
      result.outputs.length > PAGE_LIMIT ||
      outputs.length > OUTPUT_LIMIT - result.outputs.length
    ) {
      return { ok: false, error: 'stealth scan output limit exceeded' };
    }
    outputs.push(...result.outputs);

    if (!result.has_more) return { ok: true, outputs, pages: pageIndex + 1 };

    const next = parseStealthCursor(result.next_before_id);
    if (next === null || (beforeId >= 0 && next >= beforeId)) {
      return { ok: false, error: 'stealth page cursor invalid' };
    }
    beforeId = next;
  }
  return { ok: false, error: 'stealth scan page limit exceeded' };
}

/** A stealth output that belongs to this wallet (tag matched, amount decoded). */
export interface DiscoveredStealthOutput {
  id: number;
  epoch: number;
  amountRaw: bigint;
  blinding: Uint8Array;
  /** Result of checking the stored amount commitment (webcli claim_status). */
  claimStatus: 'ready' | 'amount_commitment_mismatch' | 'amount_commitment_missing';
}

/**
 * Scan outputs for this wallet: derive the view key, match stealth tags,
 * decrypt amounts, and verify the stored Pedersen commitment.
 * Port of /api/stealth/scan.
 */
export async function scanStealthOutputs(
  wallet: Wallet,
  rpc: RpcClient,
  fromEpoch: number,
  progress: (msg: string) => void = () => {},
): Promise<
  | { ok: true; mine: DiscoveredStealthOutput[]; scanned: number; skippedClaimed: number }
  | { ok: false; error: string }
> {
  const view = deriveViewKeypair(wallet.sk);

  const scan = await fetchStealthOutputs(rpc, fromEpoch);
  if (!scan.ok) return { ok: false, error: scan.error };
  progress(`fetched ${scan.outputs.length} outputs in ${scan.pages} page(s)`);

  const mine: DiscoveredStealthOutput[] = [];
  let skippedClaimed = 0;

  for (const out of scan.outputs) {
    if (out.claimed) {
      skippedClaimed++;
      continue;
    }
    try {
      const ephRaw = base64Decode(out.eph_pub ?? '');
      if (ephRaw.length !== 32) continue;
      const shared = ecdhSharedSecret(view.secretKey, ephRaw);
      const myTagHex = toHex(computeStealthTag(shared));
      if (myTagHex !== (out.stealth_tag ?? '')) continue;

      const dec = await decryptStealthAmount(shared, out.enc_amount ?? '');
      if (dec === null) continue;

      // Verify the stored commitment against the decrypted amount+blinding.
      let claimStatus: DiscoveredStealthOutput['claimStatus'] = 'amount_commitment_missing';
      if (isPvacWasmAvailable()) {
        try {
          const bridge = getPvacBridge() as WasmPvacBridge;
          const stored = base64Decode(out.amount_commitment ?? '');
          if (stored.length === 32) {
            const local = bridge.pedersenCommitBytes(dec.amount, dec.blinding);
            claimStatus = bytesEqual(local, stored) ? 'ready' : 'amount_commitment_mismatch';
          }
        } catch {
          // Commitment check is best-effort during scan; claim re-verifies.
        }
      }

      mine.push({
        id: out.id,
        epoch: out.epoch_id ?? 0,
        amountRaw: dec.amount,
        blinding: dec.blinding,
        claimStatus,
      });
    } catch {
      // Malformed row — skip, as the reference scanner does.
      continue;
    }
  }

  return { ok: true, mine, scanned: scan.outputs.length, skippedClaimed };
}

/** Build the v5 stealth_data envelope. Requires the PVAC bridge. */
export async function buildStealthV5Data(
  wallet: Wallet,
  rpc: RpcClient,
  prepared: {
    ephemeralPubkeyB64: string;
    stealthTagHex: string;
    encAmount: string;
    claimPubHex: string;
    blinding: Uint8Array;
  },
  amountRaw: bigint,
  progress: (msg: string) => void = () => {},
): Promise<{ encryptedData: string; proofPolicy: ProofPolicy | null }> {
  if (!isPvacWasmAvailable()) {
    throw new Error('stealth v5 requires the PVAC WASM module — reload with PVAC enabled');
  }
  const bridge = getPvacBridge() as WasmPvacBridge;

  // Negotiate the proof policy BEFORE producing proofs.
  const policy = await readProofPolicy(rpc, wallet.addr);
  // Install even when null: a network switch to a pre-policy node must
  // RESET the stale rule from the previous network, not keep it.
  bridge.setProofRule(policy ?? 0);

  // Read + gate the sender's encrypted balance (webcli steps 3/8).
  const sig = (await import('../tx/builder')).signBalanceRequest;
  const eb = await rpc.getEncryptedBalance(wallet.addr, sig(wallet.addr, wallet.sk), wallet.pubB64);
  if (!eb.ok || !eb.result) {
    throw new Error(`failed to fetch encrypted balance: ${eb.error ?? 'unknown'}`);
  }
  const ebCipher = eb.result.cipher ?? '0';
  if (!ebCipher || ebCipher === '0') {
    throw new Error('no encrypted balance available — encrypt funds before stealth send');
  }

  const refresh = balanceNeedsPrivacyRefresh(bridge, ebCipher);
  if (refresh.needed) throw new Error(refresh.reason);

  const currentCt = bridge.decodeCipherHandle(ebCipher);
  let currentEnc: bigint | null = null;
  try {
    currentEnc = bridge.decryptHandle(currentCt);
    if (currentEnc === null) {
      throw new Error('encrypted balance upgrade required before stealth send');
    }
  } finally {
    if (currentEnc === null) bridge.freeCipherHandle(currentCt);
  }
  if (currentEnc < amountRaw) {
    bridge.freeCipherHandle(currentCt);
    throw new Error(
      `insufficient encrypted balance: have ${currentEnc.toString()}, need ${amountRaw.toString()}`,
    );
  }
  let baseLayers = 0;
  try {
    baseLayers = bridge.baseLayerCount(currentCt);
  } catch {
    // Build without the layer-count export: treat as unknown (0) so the
    // layer gate is skipped, not a hard failure. currentCt is still freed
    // by the finally below.
  }
  if (refreshBeforePrivateSpend(baseLayers)) {
    bridge.freeCipherHandle(currentCt);
    throw new Error('encrypted balance compact refresh required before stealth send');
  }

  // FHE-encrypt the delta and compute all proofs.
  let ctDelta = 0;
  let newCt = 0;
  let rpDelta = 0;
  let rpBal = 0;
  let sendZkp = 0;
  try {
    progress('building FHE delta ciphertext');
    ctDelta = bridge.encryptHandle(amountRaw, randomBytes(32));
    const deltaCipherStr = bridge.encodeBoundCipherHandle(ctDelta);
    const commitment = bridge.commitCtHandle(ctDelta);
    const commitmentB64 = base64Encode(commitment);

    progress('computing new balance homomorphically');
    newCt = bridge.ctSubHandle(currentCt, ctDelta);
    const newVal = currentEnc - amountRaw;

    const deltaRangeBlind = randomBytes(32);
    const balanceRangeBlind = randomBytes(32);
    const deltaRangeCommit = bridge.pedersenCommitBytes(amountRaw, deltaRangeBlind);
    const balanceRangeCommit = bridge.pedersenCommitBytes(newVal, balanceRangeBlind);

    progress('generating range proofs (delta + new balance)');
    rpDelta = bridge.proveAmountHandle(ctDelta, amountRaw, deltaRangeBlind, PVAC_PROOF_KIND.RANGE);
    rpBal = bridge.proveAmountHandle(newCt, newVal, balanceRangeBlind, PVAC_PROOF_KIND.RANGE);
    sendZkp = bridge.proveAmountHandle(
      ctDelta,
      amountRaw,
      prepared.blinding,
      PVAC_PROOF_KIND.AMOUNT,
    );

    // Self-check before broadcasting (webcli verify_each gate).
    if (
      !bridge.verifyAmountHandle(ctDelta, rpDelta, deltaRangeCommit, PVAC_PROOF_KIND.RANGE) ||
      !bridge.verifyAmountHandle(newCt, rpBal, balanceRangeCommit, PVAC_PROOF_KIND.RANGE)
    ) {
      throw new Error('local delta range proof self-check failed');
    }

    const rpDeltaStr = bridge.encodeBoundRangeProofHandle(rpDelta);
    const rpBalStr = bridge.encodeBoundRangeProofHandle(rpBal);
    const sendZpStr = bridge.encodeZeroProofHandle(sendZkp);

    // Pedersen commitment over the amount with the envelope blinding.
    const amtCommit = bridge.pedersenCommitBytes(amountRaw, prepared.blinding);
    const amtCommitB64 = base64Encode(amtCommit);

    const stealthData = {
      version: 5,
      delta_cipher: deltaCipherStr,
      commitment: commitmentB64,
      range_proof_delta: rpDeltaStr,
      range_proof_balance: rpBalStr,
      eph_pub: prepared.ephemeralPubkeyB64,
      stealth_tag: prepared.stealthTagHex,
      enc_amount: prepared.encAmount,
      claim_pub: prepared.claimPubHex,
      amount_commitment: amtCommitB64,
      send_zero_proof: sendZpStr,
    };
    return { encryptedData: JSON.stringify(stealthData), proofPolicy: policy };
  } finally {
    bridge.freeZeroProofHandle(sendZkp);
    bridge.freeZeroProofHandle(rpBal);
    bridge.freeZeroProofHandle(rpDelta);
    bridge.freeCipherHandle(newCt);
    bridge.freeCipherHandle(ctDelta);
    bridge.freeCipherHandle(currentCt);
  }
}

/** A prepared, signed claim transaction (pre-submit). */
export interface PreparedClaim {
  tx: Transaction;
  txJson: unknown;
  outputId: number;
  amountRaw: bigint;
  proofPolicy: ProofPolicy | null;
}

/**
 * Build the claim transaction for one discovered output.
 * Port of /api/stealth/claim (single-output variant).
 *
 * Verifies the stored commitment first (mismatch → refuse, webcli semantics),
 * then re-derives the claim secret from the ECDH shared secret.
 */
export async function prepareClaim(
  wallet: Wallet,
  rpc: RpcClient,
  out: StealthOutput,
  viewSecret: Uint8Array,
  fee: string = CLAIM_FEE_DEFAULT,
  nonce: number,
  options?: SignOptions,
): Promise<PreparedClaim> {
  if (!isPvacWasmAvailable()) {
    throw new Error('claim requires the PVAC WASM module');
  }
  const bridge = getPvacBridge() as WasmPvacBridge;

  // The fee is signed into the transaction, so it must satisfy the node's
  // private-op bounds before anything is built. A caller-supplied or
  // node-supplied value outside them is refused outright.
  if (!/^\d+$/.test(fee) || !feeAllowed(BigInt(fee))) {
    throw new Error(
      `claim fee ${fee} is outside the node's private-operation bounds (${MIN_FEE_RAW}..${MAX_FEE_RAW} OU)`,
    );
  }

  const policy = await readProofPolicy(rpc, wallet.addr);
  // Install even when null: a network switch to a pre-policy node must
  // RESET the stale rule from the previous network, not keep it.
  bridge.setProofRule(policy ?? 0);

  const ephRaw = base64Decode(out.eph_pub ?? '');
  if (ephRaw.length !== 32) throw new Error('bad eph_pub');
  const shared = ecdhSharedSecret(viewSecret, ephRaw);
  const dec = await decryptStealthAmount(shared, out.enc_amount ?? '');
  if (dec === null) throw new Error('decrypt failed');

  const cs = computeClaimSecret(shared);
  const storedCommitment = base64Decode(out.amount_commitment ?? '');
  if (storedCommitment.length !== 32) {
    throw new Error('stored amount commitment missing');
  }
  const localCommitment = bridge.pedersenCommitBytes(dec.amount, dec.blinding);
  if (!bytesEqual(localCommitment, storedCommitment)) {
    throw new Error('stored amount commitment does not match decrypted stealth envelope');
  }

  let ctClaim = 0;
  let zkp = 0;
  try {
    ctClaim = bridge.encryptHandle(dec.amount, randomBytes(32));
    const claimCipherStr = bridge.encodeBoundCipherHandle(ctClaim);
    const commit = bridge.commitCtHandle(ctClaim);
    const commitB64 = base64Encode(commit);

    zkp = bridge.proveAmountHandle(ctClaim, dec.amount, dec.blinding, PVAC_PROOF_KIND.AMOUNT);
    // Self-check (webcli pvac_local_self_check gate).
    if (!bridge.verifyAmountHandle(ctClaim, zkp, localCommitment, PVAC_PROOF_KIND.AMOUNT)) {
      throw new Error('local claim proof self-check failed');
    }
    const zpStr = bridge.encodeZeroProofHandle(zkp);

    const claimData = {
      version: 5,
      output_id: out.id,
      claim_cipher: claimCipherStr,
      commitment: commitB64,
      claim_secret: toHex(cs),
      zero_proof: zpStr,
    };

    const tx = signTransaction(
      {
        secretKey: wallet.sk,
        publicKeyB64: wallet.pubB64,
        fields: {
          from: wallet.addr,
          to: wallet.addr,
          amount: '0',
          // `nonce` follows the fetchNextNonce convention: it already IS the
          // next usable nonce (pending-aware). Do not add 1 here — callers that
          // pass fetchNextNonce()'s result would otherwise skip a nonce.
          nonce,
          ou: fee,
          timestamp: nowTs(),
          op_type: 'claim',
          encrypted_data: JSON.stringify(claimData),
        },
      },
      options,
    );
    return {
      tx,
      txJson: JSON.parse(buildTxJson(tx)),
      outputId: out.id,
      amountRaw: dec.amount,
      proofPolicy: policy,
    };
  } finally {
    bridge.freeZeroProofHandle(zkp);
    bridge.freeCipherHandle(ctClaim);
  }
}

/**
 * Submit-with-policy-gate: re-reads the network proof policy immediately
 * before broadcasting and aborts when it shifted since preparation
 * (webcli check_proof_policy — "nothing sent; prepare again").
 */
export async function submitWithPolicyGate(
  rpc: RpcClient,
  addr: string,
  preparedPolicy: ProofPolicy | null,
  txJson: unknown,
): Promise<{ ok: true; hash: string; nonce: number } | { ok: false; error: string }> {
  if (preparedPolicy !== null) {
    const current = await readProofPolicy(rpc, addr);
    if (current === null) {
      return {
        ok: false,
        error: 'proof policy became unreadable — nothing sent; prepare again',
      };
    }
    requireProofPolicy(preparedPolicy, current);
  }
  const r = await rpc.submitTx(txJson);
  if (!r.ok || !r.result) return { ok: false, error: r.error ?? 'node rejected the transaction' };
  return { ok: true, hash: r.result.hash, nonce: r.result.nonce };
}

/** Constant-time-ish byte equality (length checked first). */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Claim one discovered output end-to-end with the double-claim guard:
 *
 *   1. journal: mark pending (refuse when already pending or confirmed)
 *   2. check the output is still unspent on-chain (octra_stealthOutputsById)
 *   3. build the claim tx (commitment verification inside prepareClaim)
 *   4. broadcast through the proof-policy gate
 *   5. journal: settle confirmed/failed
 *
 * The pre-check in step 2 and the staging acceptance in step 5 both come from
 * a single untrusted RPC response, so neither may write the terminal
 * 'confirmed' state on its own: 'confirmed' is reserved for an acceptance of
 * OUR broadcast. A node-reported "already claimed" settles as 'failed'
 * (retryable) — a lying or lagging node must not be able to permanently lock
 * an output in this wallet's journal.
 *
 * The pending row survives a reload; a stale pending row (older than
 * STEALTH_CLAIM_STALE_SEC) is treated as an interrupted claim and can be
 * re-checked and retried deliberately via listStealthClaims(addr).
 */
export async function claimStealthOutput(
  wallet: Wallet,
  rpc: RpcClient,
  out: StealthOutput,
  viewSecret: Uint8Array,
  nonce: number,
  fee: string = CLAIM_FEE_DEFAULT,
  options?: SignOptions,
): Promise<
  { ok: true; hash: string; nonce: number; amountRaw: bigint } | { ok: false; error: string }
> {
  // Signing context (spec A): when wallet settings carry a chain id, resolve
  // the node's signing profile once and sign under it. Absent settings keep
  // the legacy historical signature — no behavior change for existing users.
  let signingOptions = options;
  if (!signingOptions) {
    signingOptions = await resolveSigningOptionsFromRpc(rpc);
  }
  // 1. Double-claim guard.
  const { markStealthClaimPending, settleStealthClaim } = await import('../wallet/storage');
  const acquired = await markStealthClaimPending(wallet.addr, out.id);
  if (!acquired) {
    return { ok: false, error: `claim for output ${out.id} is already pending or confirmed` };
  }

  try {
    // 2. Spent-state check (webcli re-checks by id before claiming). The
    // result is advisory and untrusted: settle as 'failed' (retryable), never
    // as terminal 'confirmed'.
    const live = await rpc.getStealthOutputsById([out.id]);
    if (live.ok && live.result) {
      const row = (live.result.outputs ?? []).find((o) => o.id === out.id);
      if (!row || row.claimed === 1) {
        await settleStealthClaim(wallet.addr, out.id, 'failed', {
          error: 'output reported claimed by node — verify on an explorer',
        });
        return { ok: false, error: `output ${out.id} is already claimed on-chain` };
      }
    }

    // 3. Build the claim transaction (fee validated against the node's
    // private-op bounds; a node-supplied fee outside them is refused rather
    // than signed).
    const prepared = await prepareClaim(wallet, rpc, out, viewSecret, fee, nonce, signingOptions);

    // 4. Broadcast through the proof-policy gate.
    const submitted = await submitWithPolicyGate(
      rpc,
      wallet.addr,
      prepared.proofPolicy,
      prepared.txJson,
    );
    if (!submitted.ok) {
      await settleStealthClaim(wallet.addr, out.id, 'failed', { error: submitted.error });
      return { ok: false, error: submitted.error };
    }

    // 5. Settle in the journal. The node accepted OUR transaction into
    // staging — the claiming tx hash is recorded; if it never lands, the
    // recovery flow re-checks and retries.
    await settleStealthClaim(wallet.addr, out.id, 'confirmed', { txHash: submitted.hash });
    return {
      ok: true,
      hash: submitted.hash,
      nonce: submitted.nonce,
      amountRaw: prepared.amountRaw,
    };
  } catch (e) {
    const msg = (e as Error).message;
    await settleStealthClaim(wallet.addr, out.id, 'failed', { error: msg });
    return { ok: false, error: msg };
  }
}
