/**
 * Call work estimation and confirmed-fee gating — port of webcli 0.07.00
 * lib/call_estimate.hpp + measure_call (main.cpp) + prepare_call_fee, plus
 * the fee_quote rule from display_values.hpp.
 *
 * The node returns a work estimate for a program call; the wallet then proves
 * the user actually saw ou_needed before signing (decideCallFee), so a stale
 * tab can silently sign a fee below what the call needs.
 */
import type { RpcClient, RpcResult } from '../rpc/client';
import { sign } from '../crypto/ed25519';
import { base64Encode } from '../crypto/base64';
import { frameV2, CIRCLE_AUTH_DOMAIN } from '../browser/circleClient';

/** Hard cap on params text (webcli call_estimate: 1 MB). */
const PARAMS_MAX_BYTES = 1_048_576;

/**
 * Canonical call-params decimal: non-empty string, <=1024 chars, digits only,
 * no leading zero when multi-digit; '0' is valid only when !positive.
 */
export function callDecimal(v: unknown, positive: boolean): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) return false;
  if (!/^\d+$/.test(v)) return false;
  if (v.length > 1 && v.startsWith('0')) return false;
  if (v === '0') return !positive;
  return true;
}

/** Canonical parent-root hex: /^[0-9a-f]{64}$/. */
export function callRoot(v: unknown): boolean {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
}

export interface InspectCallEstimateInput {
  target: string;
  method: string;
  caller: string;
  amount: string;
  circle?: boolean;
}

const ESTIMATE_INVALID = 'Call work estimate is invalid';

/**
 * Validate a node work estimate against what we asked for. Every failure maps
 * to the same opaque sentence — the node is untrusted, so it must not learn
 * which of its fields we considered wrong.
 */
export function inspectCallEstimate(
  value: unknown,
  input: InspectCallEstimateInput,
): { ok: true; estimate: CallEstimate } | { ok: false; error: string } {
  const fail = ESTIMATE_INVALID;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: fail };
  const e = value as Record<string, unknown>;
  const identityKey = input.circle ? 'circle_id' : 'address';
  // Identity echo: the estimate must be for exactly what we asked.
  if (e[identityKey] !== input.target) return { ok: false, error: fail };
  if (e.method !== input.method) return { ok: false, error: fail };
  if (e.caller !== input.caller) return { ok: false, error: fail };
  if (e.amount !== undefined && e.amount !== null) {
    // '0' is a legitimate call amount; only malformed decimals are rejected.
    if (!callDecimal(e.amount, false)) return { ok: false, error: fail };
    if (input.amount !== '' && e.amount !== input.amount) return { ok: false, error: fail };
  }
  if (!callRoot(e.parent_root)) return { ok: false, error: fail };
  const epoch = e.parent_epoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    return { ok: false, error: fail };
  }
  if (!callDecimal(e.work, false)) return { ok: false, error: fail };
  if (!callDecimal(e.work_per_raw, true)) return { ok: false, error: fail };
  if (input.circle && !callDecimal(e.work_cap, true)) return { ok: false, error: fail };
  if (!callDecimal(e.ou_needed, true)) return { ok: false, error: fail };
  if (typeof e.ou_needed !== 'string' || e.ou_needed.length > 8) {
    return { ok: false, error: fail };
  }
  const checks = e.checks;
  const hasChecks = checks !== undefined && checks !== null;
  if (hasChecks) {
    if (
      typeof checks !== 'number' ||
      !Number.isSafeInteger(checks) ||
      checks < 0 ||
      checks > 1_000_000
    ) {
      return { ok: false, error: fail };
    }
    if (!callDecimal(e.check_price, true)) return { ok: false, error: fail };
    if (checks > 0 && e.check_price === '0') return { ok: false, error: fail };
  }
  return { ok: true, estimate: e as unknown as CallEstimate };
}

/** The subset of estimate fields the UI and fee gate read. */
export interface CallEstimate {
  work: string;
  work_per_raw: string;
  ou_needed: string;
  parent_root: string;
  parent_epoch: number;
  amount: string;
  method: string;
  caller: string;
  address?: string;
  circle_id?: string;
  checks?: number;
  check_price?: string;
  work_cap?: string;
  [key: string]: unknown;
}

/**
 * Numeric greater-than for canonical decimals: longer string is larger; equal
 * length compares lexically (safe because both are digit-only, no leading
 * zeros, so this is the numeric order).
 */
function decimalGt(a: string, b: string): boolean {
  if (a.length !== b.length) return a.length > b.length;
  return a > b;
}

export interface DecideCallFeeResult {
  state: 'accept' | 'increase' | 'below' | 'invalid';
  rootChanged: boolean;
}

/**
 * Gate a confirmed call fee against the fresh estimate.
 *  - increase: the node now needs more than last time → re-estimate and re-ask.
 *  - below: what the user selected is under ou_needed → refuse to send.
 *  - accept: sign with `selected || estimate.ou_needed`.
 */
export function decideCallFee(
  needed: string,
  root: string,
  previousRoot: string,
  previousNeeded: string,
  selected: string,
): DecideCallFeeResult {
  if (!callDecimal(needed, true)) return { state: 'invalid', rootChanged: false };
  if (previousRoot !== '' && !callRoot(previousRoot)) {
    return { state: 'invalid', rootChanged: false };
  }
  if (previousNeeded !== '' && !callDecimal(previousNeeded, true)) {
    return { state: 'invalid', rootChanged: false };
  }
  if (selected !== '' && !callDecimal(selected, true)) {
    return { state: 'invalid', rootChanged: false };
  }
  if (!callRoot(root)) return { state: 'invalid', rootChanged: false };
  const rootChanged = previousRoot !== '' && previousRoot !== root;
  // 'increase' fires only when we actually showed the user a smaller estimate
  // before (an empty previous is "no earlier round", not "zero").
  if (previousNeeded !== '' && decimalGt(needed, previousNeeded)) {
    return { state: 'increase', rootChanged };
  }
  if (selected !== '' && decimalGt(needed, selected)) return { state: 'below', rootChanged };
  return { state: 'accept', rootChanged };
}

/** Params text rules shared by measureCall and the panel. */
export function validCallParams(paramsJson: string): boolean {
  if (typeof paramsJson !== 'string') return false;
  if (paramsJson.length === 0 || paramsJson.length > PARAMS_MAX_BYTES) return false;
  if (paramsJson.includes('\0')) return false;
  // Must parse as a JSON array.
  let parsed: unknown;
  try {
    parsed = JSON.parse(paramsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  // Bare integers must be canonical: no leading zeros (JSON.parse accepts
  // "01" textually? No — JSON.parse REJECTS leading zeros, so the parse above
  // already guarantees it; floats are rejected here explicitly).
  for (const item of parsed) {
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) return false; // float or >2^53
    } else if (typeof item === 'string') {
      if (item.includes('\0')) return false;
    }
    // booleans, null, nested objects/arrays are re-encoded by encodeCallArgs
    // at sign time; numbers inside nested structures follow JSON.parse rules.
  }
  // Textual check: split top-level items and verify no bare-float syntax
  // slipped past (JSON.parse already rejects 01, 1e3 stays a float → caught
  // by the Number.isSafeInteger leaf check only at the top level; nested
  // numbers are JSON.parse-legal floats, so check them too).
  const walk = (v: unknown): boolean => {
    if (typeof v === 'number') return Number.isSafeInteger(v);
    if (typeof v === 'string') return !v.includes('\0');
    if (Array.isArray(v)) return v.every(walk);
    if (v && typeof v === 'object') return Object.values(v).every(walk);
    return v === null || typeof v === 'boolean';
  };
  if (!parsed.every(walk)) return false;
  return true;
}

/** Status code map for a failed estimate call (webcli measure_call). */
function estimateFailureStatus(code: number | undefined): number {
  if (code === 118) return 409;
  if (code === 110) return 503;
  return 502;
}

const NON_VALIDATOR_HINT = 'work estimate needs a node outside the validator set';

export type MeasureCallResult =
  | { ok: false; status?: number; error?: string; code?: number; estimate?: undefined }
  | { ok: true; estimate: CallEstimate; status?: number; error?: undefined; code?: undefined };

/**
 * Fetch and validate a call work estimate (webcli measure_call).
 * Returns {ok:false,status,error,code} on failure, {ok:true,estimate} on success.
 */
export async function measureCall(
  rpc: RpcClient,
  walletAddr: string,
  circleId: string,
  address: string,
  method: string,
  params: string,
  amount: string,
): Promise<MeasureCallResult> {
  const circle = circleId !== '';
  // 2. validate params: canonical JSON array text.
  if (!validCallParams(params)) {
    return { ok: false, status: 400, error: 'invalid program params', code: 400 };
  }
  // 3. estimate RPC (client methods apply their own 10 s timeouts).
  const r: RpcResult<unknown> = circle
    ? await rpc.getCircleCallWorkEstimate(circleId, method, params, walletAddr, amount)
    : await rpc.getCallWorkEstimate(address, method, params, walletAddr, amount);
  // 4. !ok → typed failure; 110 with the validator hint gets the actionable prefix.
  if (!r.ok || r.result === undefined || r.result === null) {
    const reason = r.error || 'Call work estimate is unavailable';
    let error = reason;
    if (r.code === 110 && reason.includes(NON_VALIDATOR_HINT)) {
      error = `use a non-validator RPC: ${reason}`;
    }
    return { ok: false, status: estimateFailureStatus(r.code), error, code: r.code };
  }
  // 5. inspect the estimate.
  const inspected = inspectCallEstimate(r.result, {
    target: circle ? circleId : address,
    method,
    caller: walletAddr,
    amount,
    circle,
  });
  if (!inspected.ok) return { ok: false, status: 502, error: inspected.error };
  // 6. done.
  return { ok: true, estimate: inspected.estimate };
}

/**
 * Fee quote rule (display_values.hpp fee_quote): decimal <=8 digits, >0,
 * <=10_000_000, ordering recommended>=minimum, fast>=recommended, base_fee (or
 * minimum) same bounds. Lane check for circle ops: circle_metadata must carry
 * lane 'circle_metadata' (else throw 'circle fee unavailable'); circle_call
 * must carry 'circle_compute' (else 'circle call fee unavailable').
 */
export function feeQuote(reply: unknown, op: 'circle_metadata' | 'circle_call'): string | null {
  if (!reply || typeof reply !== 'object') return null;
  const r = reply as Record<string, unknown>;
  const dec = (v: unknown): boolean =>
    callDecimal(v, true) &&
    typeof v === 'string' &&
    v.length <= 8 &&
    BigInt(v as string) > 0n &&
    BigInt(v as string) <= 10_000_000n;
  const minimum = r.minimum;
  const recommended = r.recommended;
  const fast = r.fast;
  const base = r.base_fee ?? minimum;
  if (!dec(minimum) || !dec(recommended) || !dec(fast) || !dec(base)) return null;
  if (BigInt(recommended as string) < BigInt(minimum as string)) return null;
  if (BigInt(fast as string) < BigInt(recommended as string)) return null;
  const lane = r.lane;
  if (op === 'circle_metadata') {
    if (lane !== 'circle_metadata') throw new Error('circle fee unavailable');
  } else if (op === 'circle_call') {
    if (lane !== 'circle_compute') throw new Error('circle call fee unavailable');
  }
  return recommended as string;
}

/**
 * Human terms block for the confirm dialog (webcli prepare_call_fee).
 */
export function terms(estimate: CallEstimate, fee: string): string {
  const feeValid = callDecimal(fee, true);
  if (!feeValid) return 'Invalid call fee';
  let out = `\nwork: ${estimate.work}`;
  if (typeof estimate.checks === 'number' && estimate.checks > 0) {
    out += `\nchecks: ${estimate.checks} x ${estimate.check_price} OU`;
  }
  out += `\nou_needed: ${estimate.ou_needed} OU`;
  if (BigInt(fee) < BigInt(estimate.ou_needed)) {
    out += `\nWARNING: selected ${fee} OU is below ou_needed ${estimate.ou_needed} OU.`;
  }
  return out;
}

/**
 * Fee default: an empty or unchanged input falls back to the estimate's
 * ou_needed, so the user always sees a real number.
 */
export function withDefault(input: string, estimate: CallEstimate, previous = ''): string {
  if (input === '' || input === previous) return estimate.ou_needed;
  return input;
}

/**
 * Signature for getCircleProgramInfoAuth. Reuses the circleClient frameV2
 * framing exactly (verified present at src/browser/circleClient.ts): the
 * octra_circle_auth_v2 framing of ('octra_circle_program_info', circleId,
 * addr, '').
 */
export function circleProgramInfoSig(
  secretKey: Uint8Array,
  circleId: string,
  addr: string,
): string {
  const msg = frameV2(CIRCLE_AUTH_DOMAIN, ['octra_circle_program_info', circleId, addr, '']);
  return base64Encode(sign(msg, secretKey));
}
