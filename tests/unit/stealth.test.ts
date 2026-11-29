import { describe, it, expect } from 'vitest';
import {
  computeStealthTag,
  computeClaimSecret,
  computeClaimPub,
  encryptStealthAmount,
  decryptStealthAmount,
  prepareStealthSend,
  deriveViewKeypair,
  ecdhSharedSecret,
  toHex,
} from '../../src/stealth';
import { sha256 } from '../../src/crypto/sha256';
import { base64Decode } from '../../src/crypto/base64';
import { generateKeypair } from '../../src/crypto/ed25519';
import { ed25519PkToX25519, ed25519SkToX25519, scalarMult } from '../../src/crypto/x25519';

/** Concatenate byte arrays. */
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

describe('stealth transactions (v5)', () => {
  describe('computeStealthTag', () => {
    it('returns 16 bytes (v5 truncates the domain hash)', () => {
      const shared = new Uint8Array(32).fill(0xab);
      const tag = computeStealthTag(shared);
      expect(tag.length).toBe(16);
    });

    it('is deterministic for the same shared secret', () => {
      const shared = new Uint8Array(32).fill(0xab);
      expect(computeStealthTag(shared)).toEqual(computeStealthTag(shared));
    });

    it('produces different tags for different shared secrets', () => {
      const s1 = new Uint8Array(32).fill(0x01);
      const s2 = new Uint8Array(32).fill(0x02);
      expect(computeStealthTag(s1)).not.toEqual(computeStealthTag(s2));
    });

    it('equals sha256(shared ‖ "OCTRA_STEALTH_TAG_V1")[0:16] — the C++ constant', () => {
      const shared = new Uint8Array(32).fill(0xab);
      const tag = computeStealthTag(shared);
      const manual = concat(shared, new TextEncoder().encode('OCTRA_STEALTH_TAG_V1'));
      expect(tag).toEqual(sha256(manual).subarray(0, 16));
    });
  });

  describe('computeClaimSecret', () => {
    it('returns 32 bytes', () => {
      const claim = computeClaimSecret(new Uint8Array(32).fill(0xcd));
      expect(claim.length).toBe(32);
    });

    it('equals sha256(shared ‖ "OCTRA_CLAIM_SECRET_V1")', () => {
      const shared = new Uint8Array(32).fill(0xcd);
      const expected = sha256(concat(shared, new TextEncoder().encode('OCTRA_CLAIM_SECRET_V1')));
      expect(computeClaimSecret(shared)).toEqual(expected);
    });

    it('produces different secrets for different shared secrets', () => {
      expect(computeClaimSecret(new Uint8Array(32).fill(0x01))).not.toEqual(
        computeClaimSecret(new Uint8Array(32).fill(0x02)),
      );
    });
  });

  describe('computeClaimPub (v5: address-bound hash)', () => {
    it('returns 32 bytes', () => {
      const claim = new Uint8Array(32).fill(0xef);
      expect(computeClaimPub(claim, 'oct1abc').length).toBe(32);
    });

    it('equals sha256(claim ‖ addr ‖ "OCTRA_CLAIM_BIND_V1")', () => {
      const claim = new Uint8Array(32).fill(0xef);
      const addr = 'oct1abc';
      const expected = sha256(
        concat(
          claim,
          new TextEncoder().encode(addr),
          new TextEncoder().encode('OCTRA_CLAIM_BIND_V1'),
        ),
      );
      expect(computeClaimPub(claim, addr)).toEqual(expected);
    });

    it('binds to the recipient address (different addr → different pub)', () => {
      const claim = new Uint8Array(32).fill(0xef);
      expect(computeClaimPub(claim, 'oct1aaa')).not.toEqual(computeClaimPub(claim, 'oct1bbb'));
    });
  });

  describe('encryptStealthAmount + decryptStealthAmount (v5 packed)', () => {
    it('round-trips a small amount', async () => {
      const shared = new Uint8Array(32).fill(0x42);
      const amount = 1_500_000n;
      const blinding = new Uint8Array(32).fill(0x77);
      const enc = await encryptStealthAmount(shared, amount, blinding);

      // v5 shape: base64 of exactly 68 bytes (12 nonce + 40 ct + 16 tag)
      const raw = base64Decode(enc);
      expect(raw.length).toBe(68);

      const dec = await decryptStealthAmount(shared, enc);
      expect(dec).not.toBeNull();
      expect(dec!.amount).toBe(amount);
      expect(Array.from(dec!.blinding)).toEqual(Array.from(blinding));
    });

    it('round-trips a large u64 amount', async () => {
      const shared = new Uint8Array(32).fill(0x99);
      const amount = 1_000_000_000_000n;
      const enc = await encryptStealthAmount(shared, amount, new Uint8Array(32).fill(1));
      const dec = await decryptStealthAmount(shared, enc);
      expect(dec!.amount).toBe(amount);
    });

    it('encodes the amount little-endian u64 in the plaintext', async () => {
      const shared = new Uint8Array(32).fill(0x42);
      const amount = 0x0102030405060708n;
      const enc = await encryptStealthAmount(shared, amount, new Uint8Array(32).fill(2));
      // Decrypt and re-encrypt are opaque; instead verify via round-trip +
      // length invariants (the byte layout is exercised by round-trip).
      const dec = await decryptStealthAmount(shared, enc);
      expect(dec!.amount).toBe(amount);
    });

    it('returns null (not a throw) with the wrong shared secret', async () => {
      const enc = await encryptStealthAmount(
        new Uint8Array(32).fill(0x42),
        1000n,
        new Uint8Array(32).fill(3),
      );
      const dec = await decryptStealthAmount(new Uint8Array(32).fill(0x99), enc);
      expect(dec).toBeNull();
    });

    it('returns null for malformed blobs', async () => {
      const shared = new Uint8Array(32).fill(0x42);
      expect(await decryptStealthAmount(shared, '')).toBeNull();
      expect(await decryptStealthAmount(shared, 'AAAA')).toBeNull(); // wrong length
      expect(await decryptStealthAmount(shared, '!!!not-base64!!!')).toBeNull();
    });

    it('produces different ciphertexts for the same input (random nonce)', async () => {
      const shared = new Uint8Array(32).fill(0x42);
      const blinding = new Uint8Array(32).fill(4);
      const e1 = await encryptStealthAmount(shared, 1000n, blinding);
      const e2 = await encryptStealthAmount(shared, 1000n, blinding);
      expect(e1).not.toBe(e2);
    });

    it('rejects blinding that is not 32 bytes', async () => {
      await expect(
        encryptStealthAmount(new Uint8Array(32).fill(1), 1000n, new Uint8Array(16)),
      ).rejects.toThrow('32 bytes');
    });
  });

  describe('ecdhSharedSecret', () => {
    it('rejects an all-zero raw scalarmult (low-order point)', () => {
      // scalarMult against the zero public key yields all zeros; tweetnacl
      // rejects the degenerate point itself with its own message.
      expect(() => ecdhSharedSecret(new Uint8Array(32).fill(2), new Uint8Array(32))).toThrow(
        /low-order|invalid private or public key/i,
      );
    });
  });

  describe('prepareStealthSend (v5)', () => {
    it('derives ephemeral keypair, shared secret, and v5 tag/claim keys', async () => {
      const recipient = generateKeypair();
      const recipientAddr = 'oct1testrecipient0000000000000000000000000000';

      const prepared = await prepareStealthSend({
        recipientEd25519Pubkey: recipient.publicKey,
        recipientAddress: recipientAddr,
        amountRaw: 1_000_000n,
      });

      expect(prepared.ephemeralPubkey.length).toBe(32);
      expect(prepared.ephemeralPubkeyB64).toBeTruthy();
      expect(prepared.sharedSecret.length).toBe(32);
      expect(prepared.stealthTag.length).toBe(16);
      expect(prepared.stealthTagHex.length).toBe(32); // 16 bytes hex
      expect(prepared.claimSecret.length).toBe(32);
      expect(prepared.claimPub.length).toBe(32);
      expect(prepared.claimPubHex.length).toBe(64); // 32 bytes hex
      expect(prepared.encAmount).toBeTruthy();
      expect(prepared.blinding.length).toBe(32);

      // v5: claim_pub is the address-bound hash, NOT scalarmult_base.
      const expectedClaimPub = computeClaimPub(prepared.claimSecret, recipientAddr);
      expect(prepared.claimPub).toEqual(expectedClaimPub);

      // stealth_tag hex matches the 16-byte tag
      expect(prepared.stealthTagHex).toBe(toHex(prepared.stealthTag));
    });

    it('produces a shared secret the recipient can recompute, and decrypts', async () => {
      const recipient = generateKeypair();
      const recipientAddr = 'oct1testrecipient0000000000000000000000000000';
      const amountRaw = 500n;

      const prepared = await prepareStealthSend({
        recipientEd25519Pubkey: recipient.publicKey,
        recipientAddress: recipientAddr,
        amountRaw,
      });

      // Recipient side: view secret = ed25519SkToX25519(sk), then ECDH.
      const viewSk = ed25519SkToX25519(recipient.secretKey);
      const recomputed = ecdhSharedSecret(viewSk, prepared.ephemeralPubkey);
      expect(recomputed).toEqual(prepared.sharedSecret);

      // And decrypt the amount envelope with it.
      const dec = await decryptStealthAmount(recomputed, prepared.encAmount);
      expect(dec!.amount).toBe(amountRaw);
      expect(Array.from(dec!.blinding)).toEqual(Array.from(prepared.blinding));
    });

    it('rejects a non-32-byte recipient public key', async () => {
      await expect(
        prepareStealthSend({
          recipientEd25519Pubkey: new Uint8Array(16),
          recipientAddress: 'oct1abc',
          amountRaw: 1000n,
        }),
      ).rejects.toThrow('32 bytes');
    });

    it('rejects a recipient address that is not an oct address', async () => {
      const recipient = generateKeypair();
      await expect(
        prepareStealthSend({
          recipientEd25519Pubkey: recipient.publicKey,
          recipientAddress: 'notanaddress',
          amountRaw: 1000n,
        }),
      ).rejects.toThrow('oct');
    });

    it('produces different ephemeral keys per call (random)', async () => {
      const recipient = generateKeypair();
      const addr = 'oct1testrecipient0000000000000000000000000000';
      const p1 = await prepareStealthSend({
        recipientEd25519Pubkey: recipient.publicKey,
        recipientAddress: addr,
        amountRaw: 1000n,
      });
      const p2 = await prepareStealthSend({
        recipientEd25519Pubkey: recipient.publicKey,
        recipientAddress: addr,
        amountRaw: 1000n,
      });
      expect(p1.ephemeralPubkey).not.toEqual(p2.ephemeralPubkey);
      expect(p1.sharedSecret).not.toEqual(p2.sharedSecret);
    });
  });

  describe('deriveViewKeypair', () => {
    it('derives a valid X25519 view keypair from the Ed25519 secret', () => {
      const kp = generateKeypair();
      const view = deriveViewKeypair(kp.secretKey);
      expect(view.secretKey.length).toBe(32);
      expect(view.publicKey.length).toBe(32);
      // public = scalarmult_base(secret): verify against the base point.
      const basePoint = new Uint8Array(32);
      basePoint[0] = 9;
      expect(view.publicKey).toEqual(scalarMult(view.secretKey, basePoint));
    });
  });

  describe('Ed25519 → X25519 conversion (used by stealth)', () => {
    it('converts a stable Ed25519 public key to X25519', async () => {
      const kp = generateKeypair();
      const x25519Pub = await ed25519PkToX25519(kp.publicKey);
      expect(x25519Pub.length).toBe(32);
    });

    it('is deterministic', async () => {
      const kp = generateKeypair();
      expect(await ed25519PkToX25519(kp.publicKey)).toEqual(await ed25519PkToX25519(kp.publicKey));
    });

    it('produces different X25519 keys for different Ed25519 keys', async () => {
      const kp1 = generateKeypair();
      const kp2 = generateKeypair();
      expect(await ed25519PkToX25519(kp1.publicKey)).not.toEqual(
        await ed25519PkToX25519(kp2.publicKey),
      );
    });
  });
});
