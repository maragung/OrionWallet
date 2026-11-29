import { describe, it, expect } from 'vitest';
import {
  proofPolicy,
  proofPolicyParts,
  proofPolicyMask,
  requireProofPolicy,
  ProofPolicyChangedError,
  ProofPolicyUnavailableError,
  profileMath,
  cipherRoute,
  feeAllowed,
  refreshBeforePrivateSpend,
  claimCapacity,
  depositAllowed,
  resetAllowed,
  MIN_FEE_RAW,
  MAX_FEE_RAW,
} from '../../src/pvac/migration';

describe('proof policy negotiation (port of pvac_migration.hpp)', () => {
  describe('proofPolicy', () => {
    it('maps wide+keyed → 3', () => {
      expect(proofPolicy({ proof_math: 'wide', proof_key: true })).toBe(3);
    });
    it('maps wide+unkeyed → 1', () => {
      expect(proofPolicy({ proof_math: 'wide', proof_key: false })).toBe(1);
    });
    it('maps prior+keyed → 2', () => {
      expect(proofPolicy({ proof_math: 'prior', proof_key: true })).toBe(2);
    });
    it('maps prior+unkeyed → 0', () => {
      expect(proofPolicy({ proof_math: 'prior', proof_key: false })).toBe(0);
    });
    it('throws when proof_math is missing', () => {
      expect(() => proofPolicy({ proof_key: true })).toThrow(ProofPolicyUnavailableError);
    });
    it('throws when proof_math is an unknown value', () => {
      expect(() => proofPolicy({ proof_math: 'sideways', proof_key: true })).toThrow(
        ProofPolicyUnavailableError,
      );
    });
    it('throws when proof_key is missing or not boolean', () => {
      expect(() => proofPolicy({ proof_math: 'wide' })).toThrow(ProofPolicyUnavailableError);
      expect(() => proofPolicy({ proof_math: 'wide', proof_key: 'yes' })).toThrow(
        ProofPolicyUnavailableError,
      );
    });
    it('throws on a non-object status', () => {
      expect(() => proofPolicy(null as never)).toThrow(ProofPolicyUnavailableError);
      expect(() => proofPolicy('wide' as never)).toThrow(ProofPolicyUnavailableError);
    });
  });

  describe('parts ↔ mask round-trip', () => {
    it('decodes and re-encodes every mask', () => {
      for (let m = 0; m <= 3; m++) {
        expect(proofPolicyMask(proofPolicyParts(m))).toBe(m);
      }
    });
    it('names the parts correctly', () => {
      expect(proofPolicyParts(3)).toEqual({ math: 'wide', keyed: true });
      expect(proofPolicyParts(0)).toEqual({ math: 'prior', keyed: false });
    });
  });

  describe('requireProofPolicy', () => {
    it('passes when the policy is unchanged', () => {
      expect(() => requireProofPolicy(3, 3)).not.toThrow();
      expect(() => requireProofPolicy(0, 0)).not.toThrow();
    });
    it('throws ProofPolicyChangedError when it shifted', () => {
      expect(() => requireProofPolicy(1, 3)).toThrow(ProofPolicyChangedError);
      expect(() => requireProofPolicy(0, 1)).toThrow(ProofPolicyChangedError);
    });
    it('carries the webcli message', () => {
      try {
        requireProofPolicy(1, 2);
        expect.unreachable('must throw');
      } catch (e) {
        expect((e as Error).message).toBe(
          'proof policy changed; nothing sent; prepare the transaction again',
        );
      }
    });
  });

  describe('profileMath (runtime fallback)', () => {
    const KNOWN_HASH = '86a3e354b18cad2cd2ec35c63a61924aa78363fef2e93e1b5f5b37badd7d0c0c';
    const base = {
      schema: 'octra-runtime-release-v1',
      chain_id: 'octra-devnet-9871-cluster',
      consensus_rules_id: 'finalized_rejection_commitment',
      consensus_profile: 16,
    };
    it('accepts the known devnet profile', () => {
      expect(profileMath({ ...base, runtime_profile_hash: KNOWN_HASH })).toBe(true);
    });
    it('accepts the second known profile', () => {
      expect(
        profileMath({
          ...base,
          runtime_profile_hash: '1d46b19e336be6978b7a27b3fc04eda930cd58114858fd8a822c29c2e96ff13a',
        }),
      ).toBe(true);
    });
    it('rejects an unknown profile hash', () => {
      expect(() => profileMath({ ...base, runtime_profile_hash: 'deadbeef' })).toThrow(
        ProofPolicyUnavailableError,
      );
    });
    it('rejects a wrong chain id', () => {
      expect(() =>
        profileMath({ ...base, chain_id: 'octra-other', runtime_profile_hash: KNOWN_HASH }),
      ).toThrow(ProofPolicyUnavailableError);
    });
    it('rejects a wrong consensus profile', () => {
      expect(() =>
        profileMath({ ...base, consensus_profile: 15, runtime_profile_hash: KNOWN_HASH }),
      ).toThrow(ProofPolicyUnavailableError);
    });
  });

  describe('cipherRoute', () => {
    it('is true for the full historical migration shape', () => {
      expect(
        cipherRoute({
          cipher_proof_rule: 'active',
          can_cipher_proof_migrate: true,
          cipher_format: 'proven',
          key_class: 'historical',
        }),
      ).toBe(true);
    });
    it('accepts the v3 class when cipher_format is absent', () => {
      expect(
        cipherRoute({
          cipher_proof_rule: 'active',
          can_cipher_proof_migrate: true,
          cipher_class: 'v3',
          key_class: 'historical',
        }),
      ).toBe(true);
    });
    it('is false when the rule is not active', () => {
      expect(
        cipherRoute({
          cipher_proof_rule: 'inactive',
          can_cipher_proof_migrate: true,
          cipher_format: 'proven',
          key_class: 'historical',
        }),
      ).toBe(false);
    });
    it('is false for a current key class', () => {
      expect(
        cipherRoute({
          cipher_proof_rule: 'active',
          can_cipher_proof_migrate: true,
          cipher_format: 'proven',
          key_class: 'current',
        }),
      ).toBe(false);
    });
  });
});

describe('upgrade policy gates (port of pvac_upgrade_policy.hpp)', () => {
  it('fee bounds match the node: 5,000..10,000,000', () => {
    expect(MIN_FEE_RAW).toBe(5000n);
    expect(MAX_FEE_RAW).toBe(10_000_000n);
    expect(feeAllowed(5000n)).toBe(true);
    expect(feeAllowed(10_000_000n)).toBe(true);
    expect(feeAllowed(4999n)).toBe(false);
    expect(feeAllowed(10_000_001n)).toBe(false);
  });

  it('refresh is required at >= 4 base layers', () => {
    expect(refreshBeforePrivateSpend(0)).toBe(false);
    expect(refreshBeforePrivateSpend(3)).toBe(false);
    expect(refreshBeforePrivateSpend(4)).toBe(true);
    expect(refreshBeforePrivateSpend(9)).toBe(true);
  });

  it('claim capacity counts remaining 2-layer steps up to 6', () => {
    expect(claimCapacity(0)).toBe(3);
    expect(claimCapacity(2)).toBe(2);
    expect(claimCapacity(4)).toBe(1);
    expect(claimCapacity(5)).toBe(0);
    expect(claimCapacity(6)).toBe(0);
  });

  it('deposits allowed only up to 4 layers', () => {
    expect(depositAllowed(0)).toBe(true);
    expect(depositAllowed(4)).toBe(true);
    expect(depositAllowed(5)).toBe(false);
    expect(depositAllowed(6)).toBe(false);
  });

  it('the reset phrase must match exactly', () => {
    expect(resetAllowed('RESET ENCRYPTED BALANCE')).toBe(true);
    expect(resetAllowed('reset encrypted balance')).toBe(false);
    expect(resetAllowed('')).toBe(false);
  });
});
