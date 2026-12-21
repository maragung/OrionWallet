/**
 * Circle deploy & program-upgrade transaction helpers.
 * Ported from webcli 0.07.00: lib/circle_deploy.hpp, lib/circle_relay.hpp,
 * static/circle_program_fee.js, static/circle_bridge_policy.js.
 *
 * Pure functions only — no React, no RPC calls. The panel layer
 * (CirclesPanel.tsx) composes these with the RPC client.
 */
import { sha256 } from '../crypto/sha256';
import { hexEncode } from '../crypto/hex';
import { base58Encode } from '../crypto/base58';

// ---------------------------------------------------------------------------
// Framing (identical scheme to src/browser/sealed.ts h256Hex):
//   sha256( utf8(tag) || 0x00 || for each part: u32be(len) || part )
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

function mergeBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function framed(tag: string, parts: Uint8Array[]): Uint8Array {
  let out = mergeBytes(enc.encode(tag), new Uint8Array([0]));
  for (const part of parts) {
    out = mergeBytes(out, u32be(part.length), part);
  }
  return out;
}

function sha256Hex(bytes: Uint8Array): string {
  return hexEncode(sha256(bytes));
}

// ---------------------------------------------------------------------------
// Deploy gating + payload (circle_deploy.hpp)
// ---------------------------------------------------------------------------

export type CirclePrivacyClass = 'public' | 'sealed' | 'scoped' | 'circle';
export type CircleResourceMode = 'public_resources' | 'sealed_read';

const PRIVACY_CLASSES: CirclePrivacyClass[] = ['public', 'sealed', 'scoped', 'circle'];
const RESOURCE_MODES: CircleResourceMode[] = ['public_resources', 'sealed_read'];

export const DEFAULT_DEPLOY_LIMITS = {
  max_stable_bytes: '33554432',
  max_assets_bytes: '33554432',
  max_inline_value: '65536',
  max_wasm_bytes: '33554432',
} as const;

export interface DeployPayloadOpts {
  /** Raw base64 bytecode. When absent the body carries `code_b64: null`. */
  codeB64?: string | null;
  /** 64-hex resource policy hash. null unless explicitly provided. */
  policyHash?: string | null;
  /** 64-hex members root hash for scoped/circle classes. */
  membersRoot?: string | null;
  /** 64-hex export policy hash. */
  exportPolicy?: string | null;
}

export interface DeployLimits {
  max_stable_bytes: string;
  max_assets_bytes: string;
  max_inline_value: string;
  max_wasm_bytes: string;
}

export interface DeployBody {
  runtime: 'octb';
  privacy_class: CirclePrivacyClass;
  browser_mode: 'native_sealed';
  resource_mode: CircleResourceMode;
  code_b64: string | null;
  policy_hash: string | null;
  members_root: string | null;
  export_policy: string | null;
  limits: DeployLimits;
}

/**
 * `public_resources` is forbidden for scoped/circle classes: their assets
 * are member-scoped by construction and must stay sealed (circle_deploy.hpp).
 */
export function circleDeployAllowed(privacyClass: string, resourceMode: string): boolean {
  return !(
    resourceMode === 'public_resources' &&
    (privacyClass === 'scoped' || privacyClass === 'circle')
  );
}

/**
 * Resource-mode coercion: scoped/circle classes always deploy with
 * `sealed_read` resources, regardless of the requested mode.
 */
export function deployResourceMode(privacyClass: string, mode: string): CircleResourceMode {
  if ((privacyClass === 'scoped' || privacyClass === 'circle') && mode === 'public_resources') {
    return 'sealed_read';
  }
  return mode as CircleResourceMode;
}

/**
 * Build the deploy-circle message body. Key order is fixed and matches the
 * node's canonical acceptance order:
 * runtime, privacy_class, browser_mode, resource_mode, code_b64,
 * policy_hash, members_root, export_policy, limits.
 */
export function deployPayload(
  privacyClass: string,
  resourceMode: string,
  opts: DeployPayloadOpts = {},
): DeployBody {
  const pc = String(privacyClass ?? '')
    .trim()
    .toLowerCase();
  if (!PRIVACY_CLASSES.includes(pc as CirclePrivacyClass)) {
    throw new Error('circle.deploy privacy class is invalid');
  }
  const rm = String(resourceMode ?? '')
    .trim()
    .toLowerCase();
  if (!RESOURCE_MODES.includes(rm as CircleResourceMode)) {
    throw new Error('circle.deploy resource mode is invalid');
  }
  if (rm === 'public_resources' && (pc === 'scoped' || pc === 'circle')) {
    throw new Error('private circle cannot publish resources');
  }
  const codeB64 = opts.codeB64 === undefined ? null : opts.codeB64;
  return {
    runtime: 'octb',
    privacy_class: pc as CirclePrivacyClass,
    browser_mode: 'native_sealed',
    resource_mode: rm as CircleResourceMode,
    code_b64: codeB64,
    policy_hash: opts.policyHash === undefined ? null : opts.policyHash,
    members_root: opts.membersRoot === undefined ? null : opts.membersRoot,
    export_policy: opts.exportPolicy === undefined ? null : opts.exportPolicy,
    limits: { ...DEFAULT_DEPLOY_LIMITS },
  };
}

/** Default resource mode for a privacy class: public → public_resources, else sealed_read. */
export function defaultResourceMode(privacyClass: string): CircleResourceMode {
  return privacyClass === 'public' ? 'public_resources' : 'sealed_read';
}

// ---------------------------------------------------------------------------
// Circle id (circle_deploy.hpp derive_circle_id)
// ---------------------------------------------------------------------------

const CIRCLE_ID_MIN = 3 + 44;

/** `oct` + 44 base58 chars (excl. 0, O, I, l). */
export const CIRCLE_ID_RE = /^oct[1-9A-HJ-NP-Za-km-z]{44}$/;

export function validCircleId(id: string): boolean {
  return typeof id === 'string' && CIRCLE_ID_RE.test(id);
}

function u64be(value: number): Uint8Array {
  const out = new Uint8Array(8);
  const v = BigInt(Math.max(0, Math.floor(value)));
  new DataView(out.buffer).setBigUint64(0, v, false);
  return out;
}

/**
 * Deterministic circle id derived from (deployer, nonce, payload).
 *
 * payloadHashHex = sha256hex(framed('octra:circle_deploy_payload:v1', [deployBodyJson]))
 * seed           = sha256(framed('octra:circle_deploy_id:v1', [addr, nonce_be8, payloadHashHex]))
 * part           = base58(seed) truncated/cycled to 44 chars ('1'x44 when empty)
 */
export function deriveCircleId(addr: string, nonce: number, deployBodyJson: string): string {
  const payloadHashHex = sha256Hex(
    framed('octra:circle_deploy_payload:v1', [enc.encode(deployBodyJson)]),
  );
  const seed = sha256(
    framed('octra:circle_deploy_id:v1', [
      enc.encode(addr),
      u64be(nonce),
      enc.encode(payloadHashHex),
    ]),
  );
  const b58 = base58Encode(seed);
  let part: string;
  if (b58.length >= CIRCLE_ID_MIN - 3) {
    part = b58.slice(0, CIRCLE_ID_MIN - 3);
  } else if (b58.length === 0) {
    part = '1'.repeat(44);
  } else {
    // base58(sha256) is 43..44 chars; short output means leading zero bytes.
    // Repeat-cycle to keep 44 chars of base58 alphabet (mirrors the C++
    // left-pad-with-'1' convention of address.ts).
    part = b58.repeat(Math.ceil(44 / b58.length)).slice(0, 44);
  }
  return 'oct' + part;
}

// ---------------------------------------------------------------------------
// Program pricing (static/circle_program_fee.js)
// ---------------------------------------------------------------------------

export const WALLET_OU_LIMIT = 10_000_000;

/** parse(len): units = ceil(len/32); units + units*units. */
export function parseCost(len: number): number {
  const units = Math.ceil(len / 32);
  return units + units * units;
}

/** WASM program fee lane: max(lane minimum, 16 * base64 length). */
export function wasmOu(minimum: number, b64len: number): number {
  return Math.max(minimum, 16 * b64len);
}

/**
 * AML program fee lane: max(lane minimum, 16*b64len + 4*parse(source) +
 * constantCost(envelope)). `constantCost` throws the 'cannot price the
 * compiled program: …' errors on malformed envelopes.
 */
export function amlOu(
  minimum: number,
  b64len: number,
  sourceBytes: number,
  envelope: Uint8Array,
): number {
  return Math.max(minimum, 16 * b64len + 4 * parseCost(sourceBytes) + constantCost(envelope));
}

/** Throw the over-limit error when `ou` exceeds the single-tx wallet limit. */
export function assertUnderOuLimit(ou: number): void {
  if (ou > WALLET_OU_LIMIT) {
    throw new Error(overLimitMessage(ou));
  }
}

/**
 * OCPG envelope constant cost. Layout (circle_program_fee.js constant_cost):
 *   magic[4]='OCPG' | u16 ver | u16 flags | u32 code_size | u32 cert_size
 *   code (starts 'OCTB') at offset 12; constants table: u16 count at code[6],
 *   entries from code offset 12: u8 tag (0=integer), u32 length, bytes.
 */
export function constantCost(envelope: Uint8Array): number {
  // Header: 'OCPG' | u16 ver | u16 flags | u32 code_size | u32 cert_size
  if (envelope.length < 16 || latin1(envelope.subarray(0, 4)) !== 'OCPG') {
    throw new Error('cannot price the compiled program: the program envelope is not OCPG');
  }
  const dv = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const codeSize = dv.getUint32(8, false);
  const certSize = dv.getUint32(12, false);
  if (envelope.length !== 16 + codeSize + certSize) {
    throw new Error(
      'cannot price the compiled program: the program envelope length does not match its header',
    );
  }
  const code = envelope.subarray(16, 16 + codeSize);
  if (latin1(code.subarray(0, 4)) !== 'OCTB') {
    throw new Error('cannot price the compiled program: the bytecode is not OCTB');
  }
  const count = code.length >= 8 ? dv2(code).getUint16(6, false) : 0;
  if (count > 32768) {
    throw new Error(
      'cannot price the compiled program: the bytecode declares more than 32768 constants',
    );
  }
  // Constants table starts at code offset 12: u8 tag (0 = integer, priced),
  // u32 length, bytes. Integer constants over 65536 bytes are rejected.
  let cost = 0;
  let off = 12;
  for (let i = 0; i < count; i++) {
    if (off + 5 > code.length) {
      throw new Error('cannot price the compiled program: a bytecode constant is truncated');
    }
    const tag = code[off]!;
    const len = new DataView(code.buffer, code.byteOffset + off + 1, 4).getUint32(0, false);
    off += 5;
    if (off + len > code.length) {
      throw new Error('cannot price the compiled program: a bytecode constant is truncated');
    }
    if (tag === 0) {
      if (len > 65536) {
        throw new Error(
          'cannot price the compiled program: an integer constant is longer than 65536 bytes',
        );
      }
      cost += parseCost(len);
    }
    off += len;
  }
  return cost;
}

function latin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function dv2(code: Uint8Array): DataView {
  return new DataView(code.buffer, code.byteOffset, code.byteLength);
}

// ---------------------------------------------------------------------------
// Over-limit message
// ---------------------------------------------------------------------------

/** oct(raw): 7-digit fraction, strip trailing zeros. */
export function octFormat(raw: number | string): string {
  const s = typeof raw === 'number' ? String(Math.floor(raw)) : String(raw);
  const v = BigInt(s || '0');
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0');
  return (neg ? '-' : '') + `${whole}.${frac}`.replace(/0+$/, '').replace(/\.$/, '');
}

export function overLimitMessage(ou: number): string {
  return `the program needs ${ou} ou (${octFormat(ou)} OCT), over the wallet limit of ${WALLET_OU_LIMIT} ou (${octFormat(WALLET_OU_LIMIT)} OCT) for one transaction`;
}

// ---------------------------------------------------------------------------
// paymentTerms + assetFeeOfB64Len (circle_program_fee.js)
// ---------------------------------------------------------------------------

const FEE_RE = /^[1-9][0-9]{0,7}$/;

/**
 * Human-readable fee terms for confirm dialogs. Throws 'invalid transaction
 * fee' when the fee is not 1..8 digits with a non-zero leading digit, or
 * exceeds the 10,000,000 ou wallet limit.
 */
export function paymentTerms(fee: string, amount = '0', count = 1, reference = '1000'): string {
  if (!FEE_RE.test(fee) || Number(fee) > 10_000_000) {
    throw new Error('invalid transaction fee');
  }
  const total = Number(fee) * count + Number(amount || 0);
  const lines = [`fee: ${fee} ou (${octFormat(fee)} OCT)`, `total OCT debit: ${octFormat(total)}`];
  if (Number(fee) > 5 * Number(reference)) {
    lines.push(
      `WARNING: fee exceeds 5 x local reference (${octFormat(reference)} OCT). Check the fee before approving.`,
    );
  }
  return lines.join('\n');
}

/** Circle asset storage fee tiers by base64 length (circle_program_fee.js). */
export function assetFeeOfB64Len(b64len: number): number {
  const rawLimit = Math.ceil(b64len / 4) * 3;
  if (rawLimit <= 4096) return 5000;
  if (rawLimit <= 16384) return 10000;
  if (rawLimit <= 32768) return 20000;
  if (rawLimit <= 131072) return 40000;
  if (rawLimit <= 524288) return 80000;
  if (rawLimit <= 2097152) return 160000;
  if (rawLimit <= 8388608) return 320000;
  return 640000;
}

// ---------------------------------------------------------------------------
// Relay helpers (circle_relay.hpp)
// ---------------------------------------------------------------------------

export type EpochValue = string;

/** epoch values: JSON unsigned int ≤ INT64_MAX, JSON int ≥ 0, or decimal string ≤ 18 digits, no leading zeros. */
export function epochValue(v: unknown): EpochValue | null {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0 || v > Number.MAX_SAFE_INTEGER) return null;
    return String(v);
  }
  if (typeof v === 'string') {
    if (!/^[1-9][0-9]{0,17}$/.test(v) && !/^0$/.test(v)) return null;
    return v;
  }
  return null;
}

export function claimSubject(
  circle: string,
  intent: string,
  relay: string,
  epoch: string,
  expiry: string,
): string {
  return `octra_circle_relay_claim|${circle}|${intent}|${relay}|${epoch}|${expiry}`;
}

export function cancelSubject(
  circle: string,
  intent: string,
  relay: string,
  epoch: string,
  expiry: string,
  reason: string,
  key: string,
): string {
  return `octra_circle_relay_cancel|${circle}|${intent}|${relay}|${epoch}|${expiry}|${reason}|${key}`;
}

export interface IngressPayload {
  intent_id: string;
  relay_id: string;
  ingress_nonce: string;
  result_code: number | string;
  response_payload_hash: string;
  response_size_bytes: string;
  signature: string;
  response_ciphertext_blob_hash?: string;
  external_receipt_hash?: string;
}

export function buildIngressPayload(p: IngressPayload): Record<string, unknown> {
  const out: Record<string, unknown> = {
    intent_id: p.intent_id,
    relay_id: p.relay_id,
    ingress_nonce: p.ingress_nonce,
    result_code: p.result_code,
    response_payload_hash: p.response_payload_hash,
    response_size_bytes: p.response_size_bytes,
    signature: p.signature,
  };
  if (p.response_ciphertext_blob_hash !== undefined) {
    out.response_ciphertext_blob_hash = p.response_ciphertext_blob_hash;
  }
  if (p.external_receipt_hash !== undefined) {
    out.external_receipt_hash = p.external_receipt_hash;
  }
  return out;
}

/**
 * chooseLead: per (mode, intent_id) pair, last-wins.
 * `seen` is the accumulated map; returns it updated in place.
 */
export function chooseLead(
  seen: Map<string, { mode: string; intentId: string; relayId: string }>,
  mode: string,
  intentId: string,
  relayId: string,
): Map<string, { mode: string; intentId: string; relayId: string }> {
  const key = `${mode}|${intentId}`;
  seen.set(key, { mode, intentId, relayId });
  return seen;
}

/** observedLead: landed > head → min(landed - head, 8), else null. */
export function observedLead(head: number, landed: number): number | null {
  if (landed > head) return Math.min(landed - head, 8);
  return null;
}

/** claimExpiry: epoch + max(1, window), capped by intentExpiry. */
export function claimExpiry(epoch: number, window: number, intentExpiry: number): number {
  const exp = epoch + Math.max(1, window);
  return Math.min(exp, intentExpiry);
}

/** ownerMessage: offer → {offer: next}, accept → {accept: true}, renounce → {renounce: true}. */
export function ownerMessage(
  action: 'offer' | 'accept' | 'renounce',
  next?: string,
): Record<string, unknown> {
  if (action === 'offer') return { offer: next ?? '' };
  if (action === 'accept') return { accept: true };
  return { renounce: true };
}

// ---------------------------------------------------------------------------
// Cancel reasons (circle_relay.hpp)
// ---------------------------------------------------------------------------

export const CANCEL_REASONS = [
  'relay_cancelled',
  'owner_cancelled',
  'intent_expired',
  'claim_expired',
  'claim_set_exhausted',
  'delivery_key_inactive',
  'delivery_key_expired',
  'delivery_key_revoked',
  'delivery_key_erased',
] as const;

export type CancelReason = (typeof CANCEL_REASONS)[number];

export function validCancelReason(reason: string): boolean {
  return (CANCEL_REASONS as readonly string[]).includes(reason);
}

// ---------------------------------------------------------------------------
// metadataOu (circle_bridge_policy.js)
// ---------------------------------------------------------------------------

export const METADATA_OU_FALLBACKS: Record<string, string> = {
  circle_relay_claim: '3000',
  circle_relay_cancel: '3000',
  circle_ingress_commit: '3000',
  circle_owner: '1000',
  deploy_circle: '200000',
  circle_program_update: '200000',
};

export function metadataOu(
  quote: { recommended?: string | number } | null | undefined,
  fallback: string,
): string {
  const rec = quote?.recommended;
  if (rec === undefined || rec === null) return fallback;
  const recN = typeof rec === 'number' ? rec : Number(rec);
  if (!Number.isFinite(recN) || recN <= 0) return fallback;
  const fbN = Number(fallback);
  return String(Math.max(recN, fbN));
}
