/**
 * Signing-domain layer for Octra transactions.
 *
 * Port of webcli lib/tx_signing.hpp (0.07.00): profile validation, the
 * tx_format decision table, signing-bytes framing (4-byte BE length
 * prefixes), operation labels, fee-order signing and program-quote checks.
 *
 * The framing rules are security-critical: the `opening` signing profile
 * signs over `put(label) put(chain) put(domain) put(body)` rather than the
 * bare canonical JSON, and the label is derived from the operation family.
 */

import { sign } from '../crypto/ed25519';
import { base64Encode } from '../crypto/base64';
import { deriveAddressFromPubkey } from '../crypto/address';
import { signingJson } from './canonical-json';
import type { TransactionFields } from './canonical-json';

/** Error thrown for invalid transaction settings / profiles. */
export class TxInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TxInputError';
  }
}

/** Wallet-side signing profile: chain id + explicit domain (chain when empty). */
export interface TxProfile {
  chain: string;
  domain: string;
}

/** Signing profile negotiated with the node. */
export type TxFormat = 'historical' | 'opening';

/** Fee-order limits (replaces the legacy exact-`ou` field). */
export interface FeeLimits {
  max_fee: string;
  vm_budget: string;
}

/** Labels are bounded the same way chain ids are (known_networks.hpp). */
const MAX_TEXT = 1024;
const TEXT_RE = /^[A-Za-z0-9._-]+$/;

/** A valid label/chain: non-empty, <=1024, restricted charset. */
export function txLabel(v: string): boolean {
  return v.length > 0 && v.length <= MAX_TEXT && TEXT_RE.test(v);
}

/** Build a profile. Empty domain means "chain is the domain" (single-network). */
export function txProfile(chain: string, domain: string): TxProfile {
  return { chain, domain };
}

/** The effective signing domain: pin.domain || pin.chain. */
export function txSigningDomain(pin: TxProfile): string {
  return pin.domain || pin.chain;
}

/** Validate wallet signing settings; throws TxInputError with exact messages. */
export function validateTxSettings(pin: TxProfile): void {
  if (!pin.chain) {
    throw new TxInputError('Transaction chain id is not configured in wallet settings');
  }
  const chainOk = txLabel(pin.chain);
  const domainOk = pin.domain === '' ? true : txLabel(pin.domain);
  if (!chainOk || !domainOk) {
    throw new TxInputError('Transaction signing settings are invalid');
  }
}

/**
 * Read a field from an RPC runtime report for error messages.
 * Missing key -> '<missing>'; empty string -> '<historical>'; else JSON text.
 */
export function txReportValue(report: unknown, field: string): string {
  if (typeof report !== 'object' || report === null) return '<missing>';
  const v = (report as Record<string, unknown>)[field];
  if (v === undefined || v === null) return '<missing>';
  if (typeof v === 'string') {
    if (v === '') return '<historical>';
    return v;
  }
  return JSON.stringify(v);
}

const MISMATCH_SUFFIX = ', set chain id and signing domain in wallet settings';

function mismatchMessage(rpcChain: string, rpcDomain: string, pin: TxProfile): string {
  return (
    `transaction RPC profile differs: rpc chain = ${rpcChain}, wallet chain = ${pin.chain}, ` +
    `rpc domain = ${rpcDomain}, wallet domain = ${pin.domain}${MISMATCH_SUFFIX}`
  );
}

/**
 * Decide the signing format for a tx (tx_format decision table).
 * Exact order: validate -> mismatch pre-check -> chain match -> no-tx_signing
 * -> non-object tx_signing -> mode/domain requirements.
 */
export function txFormat(pin: TxProfile, runtime: unknown, feeOrder: boolean): TxFormat {
  // 1. Wallet settings must be present and valid.
  validateTxSettings(pin);

  // 2. Build the report values for mismatch messages.
  const rpcChain = txReportValue(runtime, 'chain_id');
  const signing =
    typeof runtime === 'object' && runtime !== null
      ? (runtime as Record<string, unknown>).tx_signing
      : undefined;
  const rpcDomain = txReportValue(signing ?? {}, 'domain');

  // 3. Runtime must be an object whose chain_id matches the wallet's chain.
  const mismatch = mismatchMessage(rpcChain, rpcDomain, pin);
  if (typeof runtime !== 'object' || runtime === null) throw new TxInputError(mismatch);
  const rt = runtime as Record<string, unknown>;
  if (rt.chain_id !== pin.chain) throw new TxInputError(mismatch);

  // 4. No tx_signing key at all.
  if (rt.tx_signing === undefined || rt.tx_signing === null) {
    if (pin.chain === 'octra-mainnet') {
      throw new TxInputError(
        `transaction signing profile unavailable: wallet chain = ${pin.chain}, ` +
          'mainnet RPC must report the opening signing profile, update the node or set another RPC',
      );
    }
    if (feeOrder) {
      throw new TxInputError(
        `Program fee order requires the opening signing profile: wallet chain = ${pin.chain}, ` +
          'rpc signing = historical',
      );
    }
    return 'historical';
  }

  // 5. tx_signing present but not an object.
  if (typeof rt.tx_signing !== 'object' || rt.tx_signing === null) {
    throw new TxInputError(
      `transaction signing profile unavailable: wallet chain = ${pin.chain}, wallet domain = ${pin.domain}`,
    );
  }

  // 6. Require mode==='opening' and a matching effective domain.
  const ts = rt.tx_signing as Record<string, unknown>;
  const mode = ts.mode;
  const dom = ts.domain;
  const domainOk =
    typeof dom === 'string' && (dom === '' ? pin.chain : dom) === txSigningDomain(pin);
  if (mode !== 'opening' || !domainOk) {
    throw new TxInputError(mismatch);
  }
  return 'opening';
}

const PROGRAM_OPS = new Set([
  'call',
  'program_deploy',
  'program_exec',
  'multi_exec',
  'upgrade',
  'program_upgrade',
]);

/**
 * Operation label for framing (tx_operation_label).
 * Check ORDER matters: deploy throws, then program, then circle (incl.
 * deploy_circle and any `circle_` prefix), then stealth, then claim, else ''.
 * `program_call` is intentionally NOT part of the program family.
 */
export function txOperationLabel(op: string, feeOrder: boolean): string {
  if (op === 'deploy') throw new TxInputError('program package required');
  if (PROGRAM_OPS.has(op)) {
    return feeOrder ? 'octra:fee_order:program' : 'octra:transaction:program';
  }
  if (op === 'deploy_circle' || op.startsWith('circle_')) {
    return feeOrder ? 'octra:fee_order:circle' : 'octra:transaction:circle';
  }
  if (op === 'stealth') {
    return feeOrder ? 'octra:fee_order:stealth' : 'octra:transaction:stealth';
  }
  if (op === 'claim') {
    return feeOrder ? 'octra:fee_order:claim' : 'octra:transaction:claim';
  }
  return '';
}

/** Append `put(field)`: 4-byte BIG-ENDIAN u32 length + UTF-8 bytes. */
function put(out: number[], text: string): void {
  const bytes = new TextEncoder().encode(text);
  out.push((bytes.length >>> 24) & 0xff);
  out.push((bytes.length >>> 16) & 0xff);
  out.push((bytes.length >>> 8) & 0xff);
  out.push(bytes.length & 0xff);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]!);
}

/**
 * Signing bytes for the opening profile (tx_signing_bytes).
 * Label selection: family (if non-'' from txOperationLabel) > fee_limit
 * (limits without a family label) > network (effective domain === chain)
 * > scope.
 * The network case emits label, domain, body — no chain field (the domain IS
 * the chain for a single-network profile, so a chain field would repeat it).
 * All other cases emit label, chain, domain, body.
 */
export function txSigningBytes(
  pin: TxProfile,
  tx: TransactionFields,
  limits?: FeeLimits | null,
): Uint8Array {
  const family = txOperationLabel(tx.op_type, limits != null);
  const out: number[] = [];
  if (family !== '') {
    put(out, family);
    put(out, pin.chain);
  } else if (limits) {
    put(out, 'octra:transaction:fee_limit');
    put(out, pin.chain);
  } else if (pin.chain === txSigningDomain(pin)) {
    put(out, 'octra:transaction:network');
    // NO chain field: the effective domain already equals the chain.
  } else {
    put(out, 'octra:transaction:scope');
    put(out, pin.chain);
  }
  put(out, txSigningDomain(pin));
  put(out, new TextDecoder().decode(signingJson(tx, limits)));
  return new Uint8Array(out);
}

/**
 * Sign a tx for a known network (sign_for_network).
 * Historical: sign the raw signing JSON. Opening: sign the framed bytes.
 * Both write base64(sig) onto tx.signature.
 */
export function signForNetwork(
  tx: TransactionFields & { signature?: string },
  sk: Uint8Array,
  pin: TxProfile,
  runtime: unknown,
): void {
  const fmt = txFormat(pin, runtime, false);
  const msg = fmt === 'opening' ? txSigningBytes(pin, tx, null) : signingJson(tx, null);
  tx.signature = base64Encode(sign(msg, sk));
}

/**
 * Sign the fee-order variant of a tx (sign_fee_fields).
 * Sender check: public_key must match the signing key and from must be the
 * address derived from it — a fee order is submitted by the program, so it
 * must not silently be signed by a different identity.
 */
export function signFeeFields(
  tx: TransactionFields & {
    signature?: string;
    public_key?: string;
    from: string;
  },
  limits: FeeLimits,
  sk: Uint8Array,
  pin: TxProfile,
): void {
  const expectedPub = base64Encode(sk.subarray(32));
  const expectedFrom = deriveAddressFromPubkey(sk.subarray(32));
  if (tx.public_key !== expectedPub || tx.from !== expectedFrom) {
    throw new TxInputError('fee order sender differs from signing key');
  }
  tx.signature = base64Encode(sign(txSigningBytes(pin, tx, limits), sk));
}

/**
 * Build a complete fee-order record (sign_fee_order): signs the fee fields
 * and returns the wire-ready object (build_tx_json shape with limits).
 */
export function signFeeOrder(
  tx: TransactionFields & { public_key?: string },
  limits: FeeLimits,
  sk: Uint8Array,
  pin: TxProfile,
): Record<string, unknown> {
  const record: Record<string, unknown> = { ...tx };
  signFeeFields(record as Parameters<typeof signFeeFields>[0], limits, sk, pin);
  return record;
}

const POSITIVE_DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * Validate a program quote against the approved terms (check_program_offer).
 * The quote must carry EXACTLY the 8 expected keys; the reservation must
 * equal max(floor, unit_price*vm_budget) via BigInt; it must not exceed the
 * approved max_fee.
 */
export function checkProgramOffer(quote: unknown, op: string, limits: FeeLimits): void {
  const badTerms = () => {
    throw new TxInputError('Program quote differs from the requested terms');
  };
  if (typeof quote !== 'object' || quote === null) {
    throw new TxInputError('Program price cannot be read');
  }
  const q = quote as Record<string, unknown>;
  if (
    q.operation !== op ||
    q.fee_format !== 'measured_program' ||
    q.vm_budget !== limits.vm_budget
  ) {
    badTerms();
  }
  const keys = Object.keys(q);
  if (keys.length !== 8) badTerms();
  const epoch = q.parent_epoch;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
    throw new TxInputError('Program quote is missing a price term');
  }
  const root = q.parent_root;
  if (typeof root !== 'string' || (!/^[0-9a-f]{64}$/.test(root) && !/^[0-9a-f]{128}$/.test(root))) {
    throw new TxInputError('Program price has no valid parent root');
  }
  const floorRaw = q.operation_floor_raw;
  const unitRaw = q.unit_price_raw;
  const resvRaw = q.reservation_raw;
  for (const t of [floorRaw, unitRaw, resvRaw]) {
    if (
      typeof t !== 'string' ||
      t.length === 0 ||
      t.length > MAX_TEXT ||
      !POSITIVE_DECIMAL_RE.test(t) ||
      /^0\d/.test(t)
    ) {
      throw new TxInputError('Program price needs positive decimal terms');
    }
  }
  const vmBudget = BigInt(limits.vm_budget);
  const unit = BigInt(unitRaw as string);
  const floor = BigInt(floorRaw as string);
  const expected = floor > unit * vmBudget ? floor : unit * vmBudget;
  if (BigInt(resvRaw as string) !== expected) {
    throw new TxInputError('Program reservation differs from its price and budget');
  }
  if (BigInt(resvRaw as string) > BigInt(limits.max_fee)) {
    throw new TxInputError('Program reservation exceeds the approved fee');
  }
}

export { signFeeOrder as signFeeOrderRecord };
