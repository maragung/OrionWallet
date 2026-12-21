/**
 * Tests for circle deploy gating + payload construction (src/tx/circle.ts).
 * Pure functions only — no React, no RPC.
 */
import { describe, expect, it } from 'vitest';
import {
  circleDeployAllowed,
  deployPayload,
  deployResourceMode,
  defaultResourceMode,
  validCircleId,
  CIRCLE_ID_RE,
} from '../../src/tx/circle';

describe('circleDeployAllowed', () => {
  const cases: Array<[string, string, boolean, string]> = [
    ['public', 'public_resources', true, 'public class may publish resources'],
    ['public', 'sealed_read', true, 'public class may seal resources'],
    ['sealed', 'public_resources', true, 'sealed class is not scoped/circle'],
    ['sealed', 'sealed_read', true, 'sealed class sealed read'],
    ['scoped', 'public_resources', false, 'scoped class cannot publish resources'],
    ['circle', 'public_resources', false, 'circle class cannot publish resources'],
  ];
  for (const [pc, rm, allowed, name] of cases) {
    it(`${pc}/${rm} → ${allowed} (${name})`, () => {
      expect(circleDeployAllowed(pc, rm)).toBe(allowed);
    });
  }
});

describe('deployPayload', () => {
  it('builds the default body with exact key order for public/public_resources', () => {
    const body = deployPayload('public', 'public_resources');
    expect(Object.keys(body)).toEqual([
      'runtime',
      'privacy_class',
      'browser_mode',
      'resource_mode',
      'code_b64',
      'policy_hash',
      'members_root',
      'export_policy',
      'limits',
    ]);
    expect(body.runtime).toBe('octb');
    expect(body.privacy_class).toBe('public');
    expect(body.browser_mode).toBe('native_sealed');
    expect(body.resource_mode).toBe('public_resources');
    expect(body.code_b64).toBeNull();
    expect(body.policy_hash).toBeNull();
    expect(body.members_root).toBeNull();
    expect(body.export_policy).toBeNull();
    expect(body.limits).toEqual({
      max_stable_bytes: '33554432',
      max_assets_bytes: '33554432',
      max_inline_value: '65536',
      max_wasm_bytes: '33554432',
    });
  });

  it('accepts code_b64 and echoes it through', () => {
    const body = deployPayload('public', 'public_resources', { codeB64: 'QUJD' });
    expect(body.code_b64).toBe('QUJD');
  });

  it('nulls unknown optional fields by default but keeps explicit values', () => {
    const body = deployPayload('sealed', 'sealed_read', {
      policyHash: 'aa'.repeat(32),
      membersRoot: 'bb'.repeat(32),
    });
    expect(body.policy_hash).toBe('aa'.repeat(32));
    expect(body.members_root).toBe('bb'.repeat(32));
    expect(body.export_policy).toBeNull();
  });

  it('throws the three byte-exact errors', () => {
    expect(() => deployPayload('open', 'public_resources')).toThrowError(
      'circle.deploy privacy class is invalid',
    );
    expect(() => deployPayload('public', 'open_resources')).toThrowError(
      'circle.deploy resource mode is invalid',
    );
    expect(() => deployPayload('scoped', 'public_resources')).toThrowError(
      'private circle cannot publish resources',
    );
    expect(() => deployPayload('circle', 'public_resources')).toThrowError(
      'private circle cannot publish resources',
    );
  });
});

describe('deployResourceMode coercion', () => {
  it('coerces scoped/circle + public_resources to sealed_read', () => {
    expect(deployResourceMode('scoped', 'public_resources')).toBe('sealed_read');
    expect(deployResourceMode('circle', 'public_resources')).toBe('sealed_read');
  });
  it('passes other combinations through untouched', () => {
    expect(deployResourceMode('public', 'public_resources')).toBe('public_resources');
    expect(deployResourceMode('public', 'sealed_read')).toBe('sealed_read');
    expect(deployResourceMode('sealed', 'sealed_read')).toBe('sealed_read');
    expect(deployResourceMode('scoped', 'sealed_read')).toBe('sealed_read');
  });
});

describe('defaultResourceMode', () => {
  it('public → public_resources, everything else → sealed_read', () => {
    expect(defaultResourceMode('public')).toBe('public_resources');
    expect(defaultResourceMode('sealed')).toBe('sealed_read');
    expect(defaultResourceMode('scoped')).toBe('sealed_read');
    expect(defaultResourceMode('circle')).toBe('sealed_read');
  });
});

describe('validCircleId', () => {
  it('accepts oct + 44 base58 chars (excluding 0 O I l)', () => {
    expect(validCircleId('oct' + '2'.repeat(44))).toBe(true);
    expect(
      validCircleId(
        'oct' + 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'.repeat(2).slice(0, 44),
      ),
    ).toBe(true);
  });
  it('rejects bad prefix, length, and alphabet', () => {
    expect(validCircleId('oct' + '2'.repeat(43))).toBe(false);
    expect(validCircleId('oct' + '2'.repeat(45))).toBe(false);
    expect(validCircleId('ot' + '2'.repeat(45))).toBe(false);
    expect(validCircleId('oct' + '0'.repeat(44))).toBe(false); // 0 not in alphabet
    expect(validCircleId('oct' + 'O'.repeat(44))).toBe(false); // O not in alphabet
    expect(validCircleId('oct' + 'I'.repeat(44))).toBe(false); // I not in alphabet
    expect(validCircleId('oct' + 'l'.repeat(44))).toBe(false); // l not in alphabet
    expect(validCircleId('')).toBe(false);
    // Wrong prefix entirely ('ot', not 'oct') — must be rejected even at 47 chars.
    expect(validCircleId('ot' + '2'.repeat(45))).toBe(false);
    // Note: 'octx' + 43 class chars IS accepted by the spec regex — there is
    // no separator, so the 44-char class window may start with 'x'. Not a bug.
    // Exact 47-char id: 'oct' + 44 base58 chars.
    const ok47 = 'oct' + '123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJK';
    expect(ok47.length).toBe(47);
    expect(validCircleId(ok47)).toBe(true);
  });
  it('CIRCLE_ID_RE matches the exported regex behaviour', () => {
    expect(CIRCLE_ID_RE.test('oct' + 'z'.repeat(44))).toBe(true);
    expect(CIRCLE_ID_RE.test('oct' + 'z'.repeat(43))).toBe(false);
  });
});
