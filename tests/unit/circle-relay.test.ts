/**
 * Tests for circle relay helpers (src/tx/circle.ts, ported from
 * lib/circle_relay.hpp): epochValue, subject strings, ingress payload keys,
 * chooseLead/observedLead/claimExpiry, ownerMessage, cancel reasons,
 * metadataOu.
 */
import { describe, expect, it } from 'vitest';
import {
  epochValue,
  claimSubject,
  cancelSubject,
  buildIngressPayload,
  chooseLead,
  observedLead,
  claimExpiry,
  ownerMessage,
  CANCEL_REASONS,
  validCancelReason,
  METADATA_OU_FALLBACKS,
  metadataOu,
} from '../../src/tx/circle';

describe('epochValue', () => {
  it('accepts unsigned JSON integers within int64 range', () => {
    expect(epochValue(0)).toBe('0');
    expect(epochValue(42)).toBe('42');
    expect(epochValue(Number.MAX_SAFE_INTEGER)).toBe(String(Number.MAX_SAFE_INTEGER));
  });
  it('accepts numeric strings up to 18 digits, no leading zeros', () => {
    expect(epochValue('123')).toBe('123');
    expect(epochValue('999999999999999999')).toBe('999999999999999999');
    expect(epochValue('0')).toBe('0');
  });
  it('rejects negatives, floats, leading zeros, too-long, wrong types', () => {
    expect(epochValue(-1)).toBeNull();
    expect(epochValue(1.5)).toBeNull();
    expect(epochValue('0123')).toBeNull();
    expect(epochValue('')).toBeNull();
    expect(epochValue('9999999999999999999')).toBeNull(); // 19 digits
    expect(epochValue(null)).toBeNull();
    expect(epochValue(undefined)).toBeNull();
    expect(epochValue({})).toBeNull();
  });
});

describe('relay subject strings', () => {
  it('claimSubject joins with pipes in order circle|intent|relay|epoch|expiry', () => {
    expect(claimSubject('octX', 'intent-1', 'relay-9', '100', '200')).toBe(
      'octra_circle_relay_claim|octX|intent-1|relay-9|100|200',
    );
  });
  it('cancelSubject appends reason and key', () => {
    expect(
      cancelSubject('octX', 'intent-1', 'relay-9', '100', '200', 'owner_cancelled', 'k1'),
    ).toBe('octra_circle_relay_cancel|octX|intent-1|relay-9|100|200|owner_cancelled|k1');
  });
});

describe('ingress payload keys', () => {
  it('always carries the 7 mandatory keys in order', () => {
    const p = buildIngressPayload({
      intent_id: 'i1',
      relay_id: 'r1',
      ingress_nonce: '5',
      result_code: 0,
      response_payload_hash: 'ab'.repeat(32),
      response_size_bytes: '128',
      signature: 'sig',
    });
    expect(Object.keys(p)).toEqual([
      'intent_id',
      'relay_id',
      'ingress_nonce',
      'result_code',
      'response_payload_hash',
      'response_size_bytes',
      'signature',
    ]);
    expect(p.ingress_nonce).toBe('5');
    expect(p.response_size_bytes).toBe('128');
  });
  it('adds optional keys only when present', () => {
    const base = {
      intent_id: 'i1',
      relay_id: 'r1',
      ingress_nonce: '5',
      result_code: 0,
      response_payload_hash: 'ab'.repeat(32),
      response_size_bytes: '128',
      signature: 'sig',
    };
    const withCt = buildIngressPayload({ ...base, response_ciphertext_blob_hash: 'cd'.repeat(32) });
    expect(withCt.response_ciphertext_blob_hash).toBe('cd'.repeat(32));
    expect(withCt.external_receipt_hash).toBeUndefined();
    const withExt = buildIngressPayload({ ...base, external_receipt_hash: 'ef'.repeat(32) });
    expect(withExt.external_receipt_hash).toBe('ef'.repeat(32));
    expect(withExt.response_ciphertext_blob_hash).toBeUndefined();
  });
});

describe('chooseLead / observedLead / claimExpiry', () => {
  it('chooseLead: last-wins per (mode, intentId)', () => {
    const seen = new Map();
    chooseLead(seen, 'claim', 'i1', 'r1');
    chooseLead(seen, 'claim', 'i1', 'r2');
    chooseLead(seen, 'cancel', 'i1', 'r3');
    expect(seen.get('claim|i1')?.relayId).toBe('r2'); // last wins
    expect(seen.get('cancel|i1')?.relayId).toBe('r3');
    expect(seen.size).toBe(2);
  });
  it('observedLead: landed>head → min(landed-head,8), else null', () => {
    expect(observedLead(10, 12)).toBe(2);
    expect(observedLead(10, 20)).toBe(8); // capped
    expect(observedLead(10, 10)).toBeNull();
    expect(observedLead(12, 10)).toBeNull();
  });
  it('claimExpiry: epoch + max(1,window), capped by intentExpiry', () => {
    expect(claimExpiry(100, 5, 200)).toBe(105);
    expect(claimExpiry(100, 0, 200)).toBe(101); // window clamped to 1
    expect(claimExpiry(100, 5, 103)).toBe(103); // capped by intent expiry
    expect(claimExpiry(100, 0, 100)).toBe(100); // cap equals epoch → 100? max(1,0)=1 → 101 capped to 100
  });
});

describe('ownerMessage', () => {
  it('offer → {offer: next}', () => {
    expect(ownerMessage('offer', 'octNext')).toEqual({ offer: 'octNext' });
  });
  it('accept → {accept: true}', () => {
    expect(ownerMessage('accept')).toEqual({ accept: true });
  });
  it('renounce → {renounce: true}', () => {
    expect(ownerMessage('renounce')).toEqual({ renounce: true });
  });
});

describe('cancel-reason whitelist', () => {
  it('contains exactly the 9 whitelisted reasons', () => {
    expect(CANCEL_REASONS).toHaveLength(9);
    expect(CANCEL_REASONS).toContain('relay_cancelled');
    expect(CANCEL_REASONS).toContain('delivery_key_erased');
  });
  it('validCancelReason accepts whitelisted, rejects others', () => {
    for (const r of CANCEL_REASONS) expect(validCancelReason(r)).toBe(true);
    expect(validCancelReason('nope')).toBe(false);
    expect(validCancelReason('')).toBe(false);
    expect(validCancelReason('Owner_Cancelled')).toBe(false); // case-sensitive
  });
});

describe('metadataOu', () => {
  it('fallback table has the spec values', () => {
    expect(METADATA_OU_FALLBACKS).toEqual({
      circle_relay_claim: '3000',
      circle_relay_cancel: '3000',
      circle_ingress_commit: '3000',
      circle_owner: '1000',
      deploy_circle: '200000',
      circle_program_update: '200000',
    });
  });
  it('returns max(quote.recommended, fallback)', () => {
    expect(metadataOu({ recommended: '3500' }, '3000')).toBe('3500');
    expect(metadataOu({ recommended: '2000' }, '3000')).toBe('3000');
    expect(metadataOu({ recommended: 5000 }, '1000')).toBe('5000');
    expect(metadataOu(null, '200000')).toBe('200000');
    expect(metadataOu({}, '3000')).toBe('3000');
    expect(metadataOu({ recommended: 'abc' }, '3000')).toBe('3000');
    expect(metadataOu({ recommended: 0 }, '3000')).toBe('3000');
  });
});
