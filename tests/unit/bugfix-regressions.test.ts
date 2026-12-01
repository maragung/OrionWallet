import { describe, expect, it } from 'vitest';
import {
  deriveAddressFromPubkey,
  isValidAddress,
  addressToPayload,
} from '../../src/crypto/address';
import { sha256 } from '../../src/crypto/sha256';
import { parseAmountRaw } from '../../src/tx/builder';

/** Derive a pubkey whose sha256 hash starts with a zero byte (S1 class). */
function pubkeyWithLeadingZeroHash(): Uint8Array {
  for (let i = 0; i < 100_000; i++) {
    const pk = new Uint8Array(32);
    // cheap deterministic probe
    new DataView(pk.buffer).setUint32(28, i);
    const h = sha256(pk);
    if (h[0] === 0) return pk;
  }
  throw new Error('no probe found');
}

describe('S1 regression: addresses whose hash starts with 0x00 are valid', () => {
  it('derives → validates → payload round-trips', () => {
    const pk = pubkeyWithLeadingZeroHash();
    expect(sha256(pk)[0]).toBe(0);
    const addr = deriveAddressFromPubkey(pk);
    expect(isValidAddress(addr)).toBe(true);
    const payload = addressToPayload(addr);
    expect(Array.from(payload)).toEqual(Array.from(sha256(pk)));
  });

  it('accepts a wide sample of random pubkeys', () => {
    for (let i = 0; i < 500; i++) {
      const pk = sha256(new Uint8Array([i, i + 1, i + 2]));
      const addr = deriveAddressFromPubkey(pk);
      expect(isValidAddress(addr)).toBe(true);
    }
  });

  it('still rejects malformed addresses', () => {
    const pk = sha256(new Uint8Array([9, 9, 9]));
    const good = deriveAddressFromPubkey(pk);
    expect(isValidAddress(good.slice(0, 46))).toBe(false); // too short
    expect(isValidAddress('oct1' + good.slice(5))).toBe(false); // corrupt payload
  });
});

describe('S4 regression: parseAmountRaw number path matches the string path', () => {
  it('truncates (never rounds up) and agrees with the string path', () => {
    expect(parseAmountRaw(0.1234567)).toBe(parseAmountRaw('0.1234567'));
    expect(parseAmountRaw(0.1234567)).toBe('123456');
    expect(parseAmountRaw(1.5)).toBe('1500000');
    expect(parseAmountRaw(0)).toBe('0');
  });

  it('keeps precision for large values', () => {
    // float64 cannot hold 90071992547409.93 exactly — its true value is
    // 90071992547409.9375, and the number path now extracts exactly that
    // (the old Math.round path produced ...9940000, 0.000025 OCT off).
    // The literal is lossy ON PURPOSE — that is what this test documents.
    // eslint-disable-next-line no-loss-of-precision
    const lossy = 90071992547409.93;
    expect(parseAmountRaw(lossy)).toBe('90071992547409937500');
    // Same story one tier down: 1234.567891's nearest float64 is
    // 1234.5678909999…, so the number path faithfully truncates it while the
    // string path (exact decimal) keeps the 1. Both are correct for their
    // input; the point of the fix is no silent rounding-UP.
    expect(parseAmountRaw(1234.567891)).toBe('1234567890');
    expect(parseAmountRaw('1234.567891')).toBe('1234567891');
  });

  it('rejects non-finite and negative numbers', () => {
    expect(() => parseAmountRaw(-1)).toThrow();
    expect(() => parseAmountRaw(NaN)).toThrow();
    expect(() => parseAmountRaw(Infinity)).toThrow();
  });
});
