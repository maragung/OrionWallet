/**
 * Stealth transaction primitives — v5 envelope (webcli a9a6ce6, Nov 2026).
 *
 * Ported from lib/stealth.hpp:
 *   ecdh_shared_secret   = SHA-256(scalarmult(eph_sk, their_vpub))  [reject all-zero]
 *   compute_stealth_tag  = SHA-256(shared ‖ "OCTRA_STEALTH_TAG_V1")[0:16]
 *   compute_claim_secret = SHA-256(shared ‖ "OCTRA_CLAIM_SECRET_V1")
 *   compute_claim_pub    = SHA-256(claim_secret ‖ addr ‖ "OCTRA_CLAIM_BIND_V1")
 *   encrypt_stealth_amount = AES-256-GCM(key=shared, nonce=rand12,
 *                          plaintext = amount u64 LE ‖ blinding[32]) → b64(nonce‖ct‖tag)
 *
 * v5 breaking changes vs the pre-Nov-2026 Orion format:
 *   - domain strings are the C++ OCTRA_* constants (were "octra-stealth-tag"…)
 *   - claim_pub is a HASH bound to the recipient address (was scalarmult_base)
 *   - the amount payload is a packed 68-byte base64 blob, not {nonce,ct,blind}
 *   - the envelope carries FHE delta proofs — see stealth/v5.ts for the full
 *     stealth_data JSON
 */
import { sha256 } from '../crypto/sha256';
import { randomBytes } from '../crypto/random';
import {
  ed25519PkToX25519,
  ed25519SkToX25519,
  scalarMult,
  scalarMultBase,
  generateX25519Keypair,
} from '../crypto/x25519';
import { aesGcmEncrypt, aesGcmDecrypt } from '../crypto/aes';
import { base64Encode, base64Decode } from '../crypto/base64';
import {
  noopProgress,
  shorten,
  b64Size,
  type ProgressReporter,
  type StepDescriptor,
} from '../utils/progress';

/** Domain-separation constants — byte-for-byte the C++ ones. */
const DOMAIN_STEALTH_TAG = 'OCTRA_STEALTH_TAG_V1';
const DOMAIN_CLAIM_SECRET = 'OCTRA_CLAIM_SECRET_V1';
const DOMAIN_CLAIM_BIND = 'OCTRA_CLAIM_BIND_V1';

/** Concatenate bytes (small helper used by every domain hash). */
function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** SHA-256 over (a ‖ b) where b is an ASCII domain string. */
function domainHash(shared: Uint8Array, domain: string): Uint8Array {
  return sha256(concat(shared, new TextEncoder().encode(domain)));
}

/** Lowercase hex. */
export function toHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
}

/** ECDH shared secret with the all-zero (low-order point) rejection. */
export function ecdhSharedSecret(mySk: Uint8Array, theirPub: Uint8Array): Uint8Array {
  const raw = scalarMult(mySk, theirPub);
  let any = 0;
  for (let i = 0; i < 32; i++) any |= raw[i]!;
  if (any === 0) throw new Error('x25519 low-order public key rejected');
  return sha256(raw);
}

/** Stealth tag: first 16 bytes of SHA-256(shared ‖ OCTRA_STEALTH_TAG_V1). */
export function computeStealthTag(sharedSecret: Uint8Array): Uint8Array {
  return domainHash(sharedSecret, DOMAIN_STEALTH_TAG).subarray(0, 16);
}

/** Claim secret: SHA-256(shared ‖ OCTRA_CLAIM_SECRET_V1). */
export function computeClaimSecret(sharedSecret: Uint8Array): Uint8Array {
  return domainHash(sharedSecret, DOMAIN_CLAIM_SECRET);
}

/** Claim pubkey: SHA-256(claim_secret ‖ recipientAddr ‖ OCTRA_CLAIM_BIND_V1). */
export function computeClaimPub(claimSecret: Uint8Array, addr: string): Uint8Array {
  return sha256(
    concat(
      claimSecret,
      new TextEncoder().encode(addr),
      new TextEncoder().encode(DOMAIN_CLAIM_BIND),
    ),
  );
}

/** A decrypted stealth amount envelope. */
export interface StealthAmount {
  amount: bigint;
  blinding: Uint8Array;
}

/**
 * Encrypt the amount for the recipient: AES-256-GCM over
 * (amount u64 LE ‖ blinding[32]), output b64(nonce[12] ‖ ct[40] ‖ tag[16]).
 * Port of octra::encrypt_stealth_amount.
 */
export async function encryptStealthAmount(
  sharedSecret: Uint8Array,
  amount: bigint,
  blinding: Uint8Array,
): Promise<string> {
  if (blinding.length !== 32) throw new Error('encryptStealthAmount: blinding must be 32 bytes');
  if (amount < 0n || amount > 0xffffffffffffffffn) {
    throw new Error('encryptStealthAmount: amount out of u64 range');
  }
  const nonce = randomBytes(12);
  const plaintext = new Uint8Array(40);
  const view = new DataView(plaintext.buffer);
  view.setBigUint64(0, amount, true); // little-endian
  plaintext.set(blinding, 8);
  const ct = await aesGcmEncrypt(plaintext, sharedSecret, nonce);
  // WebCrypto appends the 16-byte tag at the end → already nonce‖ct‖tag (68).
  const packed = new Uint8Array(12 + ct.length);
  packed.set(nonce, 0);
  packed.set(ct, 12);
  if (packed.length !== 68) throw new Error('encryptStealthAmount: unexpected packed size');
  return base64Encode(packed);
}

/**
 * Decrypt a v5 enc_amount blob. Returns null on any integrity failure
 * (wrong key, tampering, wrong length) — mirrors the C++ optional<>.
 */
export async function decryptStealthAmount(
  sharedSecret: Uint8Array,
  encB64: string,
): Promise<StealthAmount | null> {
  let raw: Uint8Array;
  try {
    raw = base64Decode(encB64);
  } catch {
    return null;
  }
  if (raw.length !== 68) return null;
  const nonce = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  let plaintext: Uint8Array;
  try {
    plaintext = await aesGcmDecrypt(ct, sharedSecret, nonce);
  } catch {
    return null;
  }
  if (plaintext.length !== 40) return null;
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const amount = view.getBigUint64(0, true);
  const blinding = plaintext.slice(8);
  return { amount, blinding };
}

/** Derive the wallet's X25519 view keypair from its Ed25519 secret key. */
export function deriveViewKeypair(edSk: Uint8Array): {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
} {
  const secretKey = ed25519SkToX25519(edSk);
  const publicKey = scalarMultBase(secretKey);
  return { secretKey, publicKey };
}

export interface StealthSendInputs {
  recipientEd25519Pubkey: Uint8Array; // 32 bytes — fetched via RPC getPublicKey
  recipientAddress: string; // "oct..." — bound into claim_pub (v5)
  amountRaw: bigint;
}

/**
 * Steps performed inside `prepareStealthSend`, in execution order. Exported so
 * the UI can seed its step list; the ids match the `progress` calls below.
 */
export const STEALTH_PREPARE_STEPS: StepDescriptor[] = [
  {
    id: 'convert-key',
    label: 'Converting recipient key to X25519',
    description: 'Mapping the Ed25519 signing key onto the Montgomery curve',
  },
  {
    id: 'ephemeral',
    label: 'Generating ephemeral keypair',
    description: 'One-time X25519 key, discarded after this transaction',
  },
  {
    id: 'ecdh',
    label: 'Deriving ECDH shared secret',
    description: 'scalarmult(ephemeral_sk, recipient_vpub) hashed with SHA-256',
  },
  {
    id: 'stealth-tag',
    label: 'Computing stealth tag',
    description: 'SHA-256(shared ‖ OCTRA_STEALTH_TAG_V1) — first 16 bytes, hex',
  },
  {
    id: 'claim-key',
    label: 'Deriving one-time claim key',
    description: 'SHA-256(shared ‖ OCTRA_CLAIM_SECRET_V1) → address-bound claim pubkey',
  },
  {
    id: 'encrypt-amount',
    label: 'Encrypting the amount',
    description: 'AES-256-GCM over amount ‖ blinding — packed v5 envelope',
  },
];

export interface StealthSendPrepared {
  ephemeralPubkey: Uint8Array; // 32-byte X25519 public
  ephemeralPubkeyB64: string;
  sharedSecret: Uint8Array;
  stealthTag: Uint8Array; // 16 bytes
  stealthTagHex: string; // 32 hex chars
  claimSecret: Uint8Array;
  claimPub: Uint8Array;
  claimPubHex: string; // v5: hex
  encAmount: string; // v5 packed base64
  blinding: Uint8Array;
}

/**
 * Prepare the cryptographic half of a v5 stealth send: ephemeral ECDH, tag /
 * claim-key derivation, amount encryption. The FHE half (delta cipher + range
 * proofs) lives in stealth/v5.ts because it needs the PVAC bridge.
 */
export async function prepareStealthSend(
  inputs: StealthSendInputs,
  progress: ProgressReporter = noopProgress,
): Promise<StealthSendPrepared> {
  if (inputs.recipientEd25519Pubkey.length !== 32) {
    throw new Error(
      `prepareStealthSend: recipient pubkey must be 32 bytes, got ${inputs.recipientEd25519Pubkey.length}`,
    );
  }
  if (!inputs.recipientAddress.startsWith('oct')) {
    throw new Error('prepareStealthSend: recipientAddress must be an oct... address');
  }

  // Step 1: Ed25519 → X25519 (recipient)
  await progress.begin('convert-key');
  const theirVpub = await ed25519PkToX25519(inputs.recipientEd25519Pubkey);
  await progress.done('convert-key', `View key ${shorten(base64Encode(theirVpub))}`);

  // Step 2: ephemeral X25519 keypair
  await progress.begin('ephemeral');
  const eph = generateX25519Keypair();
  await progress.done('ephemeral', `Ephemeral pubkey ${shorten(base64Encode(eph.publicKey))}`);

  // Step 3: ECDH shared secret (with low-order rejection)
  await progress.begin('ecdh');
  const shared = ecdhSharedSecret(eph.secretKey, theirVpub);
  await progress.done('ecdh', '32-byte shared secret derived (kept local, never sent)');

  // Step 4-5: derive stealth/claim keys
  await progress.begin('stealth-tag');
  const stealthTag = computeStealthTag(shared);
  const stealthTagHex = toHex(stealthTag);
  await progress.done('stealth-tag', `Tag ${shorten(stealthTagHex, 16, 8)}`);

  await progress.begin('claim-key');
  const claimSecret = computeClaimSecret(shared);
  const claimPub = computeClaimPub(claimSecret, inputs.recipientAddress);
  const claimPubHex = toHex(claimPub);
  await progress.done('claim-key', `Claim pubkey ${shorten(claimPubHex, 16, 8)} (address-bound)`);

  // Step 6: encrypt amount (v5 packed envelope)
  await progress.begin('encrypt-amount');
  const blinding = randomBytes(32);
  const encAmount = await encryptStealthAmount(shared, inputs.amountRaw, blinding);
  await progress.done(
    'encrypt-amount',
    `Ciphertext ${b64Size(encAmount)} · 12-byte nonce · AES-256-GCM · u64 LE amount`,
  );

  return {
    ephemeralPubkey: eph.publicKey,
    ephemeralPubkeyB64: base64Encode(eph.publicKey),
    sharedSecret: shared,
    stealthTag,
    stealthTagHex,
    claimSecret,
    claimPub,
    claimPubHex,
    encAmount,
    blinding,
  };
}

export {
  ed25519PkToX25519,
  ed25519SkToX25519,
  scalarMult,
  scalarMultBase,
  generateX25519Keypair,
  aesGcmEncrypt,
  aesGcmDecrypt,
};
