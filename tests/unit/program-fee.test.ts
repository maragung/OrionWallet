/**
 * Tests for program pricing: parseCost, wasmOu/amlOu, constantCost,
 * over-limit message, paymentTerms, assetFeeOfB64Len (src/tx/circle.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  parseCost,
  wasmOu,
  amlOu,
  constantCost,
  overLimitMessage,
  octFormat,
  paymentTerms,
  assetFeeOfB64Len,
  assertUnderOuLimit,
  WALLET_OU_LIMIT,
} from '../../src/tx/circle';

// Synthetic OCPG envelope builder.
// header: 'OCPG' | u16 ver | u16 flags | u32 code_size | u32 cert_size
// code: 'OCTB' | ... | u16 constCount @offset6 | entries from offset 12:
//       u8 tag | u32 len | bytes
function mergeU8(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

interface EnvOpts {
  magic?: string;
  codeMagic?: string;
  lenDelta?: number;
  countOverride?: number;
  certSize?: number;
}

function buildEnvelope(
  constants: Array<{ tag: number; data: Uint8Array }>,
  opts: EnvOpts = {},
): Uint8Array {
  const code = new Uint8Array(12);
  code.set(new TextEncoder().encode(opts.codeMagic ?? 'OCTB'), 0);
  const count = opts.countOverride ?? constants.length;
  new DataView(code.buffer).setUint16(6, count, false);
  const entries: Uint8Array[] = [];
  for (const c of constants) {
    const head = new Uint8Array(5);
    head[0] = c.tag;
    new DataView(head.buffer).setUint32(1, c.data.length, false);
    entries.push(head, c.data);
  }
  const codeBytes = mergeU8(code, ...entries);
  const certSize = opts.certSize ?? 0;
  const header = new Uint8Array(16);
  header.set(new TextEncoder().encode(opts.magic ?? 'OCPG'), 0);
  new DataView(header.buffer).setUint32(8, codeBytes.length, false);
  new DataView(header.buffer).setUint32(12, certSize, false);
  const out = mergeU8(header, codeBytes, new Uint8Array(certSize));
  const delta = opts.lenDelta ?? 0;
  if (delta > 0) return mergeU8(out, new Uint8Array(delta));
  if (delta < 0) return out.slice(0, out.length + delta);
  return out;
}

describe('parseCost', () => {
  it('len 0 -> 0 units -> 0', () => {
    expect(parseCost(0)).toBe(0);
  });
  it('len 32 -> 1 unit -> 2', () => {
    expect(parseCost(32)).toBe(2);
  });
  it('len 33 -> 2 units -> 6', () => {
    expect(parseCost(33)).toBe(6);
  });
  it('len 64 -> 2 units -> 6', () => {
    expect(parseCost(64)).toBe(6);
  });
  it('len 1 -> 1 unit -> 2', () => {
    expect(parseCost(1)).toBe(2);
  });
});

describe('wasmOu / amlOu', () => {
  it('wasm: max(minimum, 16*b64len)', () => {
    expect(wasmOu(200000, 1000)).toBe(200000);
    expect(wasmOu(200000, 20000)).toBe(320000);
    expect(wasmOu(0, 5)).toBe(80);
  });
  it('aml: max(minimum, 16*b64len + 4*parse(source) + constantCost)', () => {
    const env = buildEnvelope([]);
    const ou = amlOu(200000, 1000, 100, env);
    expect(ou).toBe(Math.max(200000, 16 * 1000 + 4 * parseCost(100) + 0));
    expect(ou).toBe(200000);
  });
  it('aml uses the constants table for the envelope cost', () => {
    const env = buildEnvelope([{ tag: 0, data: new Uint8Array(64) }]);
    const cc = constantCost(env);
    expect(cc).toBe(parseCost(64));
    expect(amlOu(0, 0, 0, env)).toBe(cc);
  });
});

describe('constantCost synthetic envelopes', () => {
  it('accepts a well-formed envelope', () => {
    const env = buildEnvelope([{ tag: 0, data: new Uint8Array(64) }]);
    expect(constantCost(env)).toBe(parseCost(64));
  });
  it('bad magic -> "the program envelope is not OCPG"', () => {
    const env = buildEnvelope([], { magic: 'OCXG' });
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: the program envelope is not OCPG',
    );
    expect(() => constantCost(new Uint8Array(8))).toThrowError(
      'cannot price the compiled program: the program envelope is not OCPG',
    );
  });
  it('length mismatch -> "the program envelope length does not match its header"', () => {
    const env = buildEnvelope([], { lenDelta: 1 });
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: the program envelope length does not match its header',
    );
    const env2 = buildEnvelope([], { lenDelta: -1 });
    expect(() => constantCost(env2)).toThrowError(
      'cannot price the compiled program: the program envelope length does not match its header',
    );
  });
  it('bad code magic -> "the bytecode is not OCTB"', () => {
    const env = buildEnvelope([], { codeMagic: 'OCTX' });
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: the bytecode is not OCTB',
    );
  });
  it('too many constants -> "declares more than 32768 constants"', () => {
    const env = buildEnvelope([], { countOverride: 32769 });
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: the bytecode declares more than 32768 constants',
    );
  });
  it('truncated constant -> "a bytecode constant is truncated"', () => {
    const env = buildEnvelope([], { countOverride: 1 });
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: a bytecode constant is truncated',
    );
  });
  it('oversized integer constant -> "an integer constant is longer than 65536 bytes"', () => {
    const env = buildEnvelope([{ tag: 0, data: new Uint8Array(65537) }]);
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: an integer constant is longer than 65536 bytes',
    );
  });
  it('a truncated constant body also errors', () => {
    const code = new Uint8Array(12);
    code.set(new TextEncoder().encode('OCTB'), 0);
    new DataView(code.buffer).setUint16(6, 1, false);
    const entry = new Uint8Array(5);
    entry[0] = 0;
    new DataView(entry.buffer).setUint32(1, 100, false);
    const codeBytes = mergeU8(code, entry);
    const header = new Uint8Array(16);
    header.set(new TextEncoder().encode('OCPG'), 0);
    new DataView(header.buffer).setUint32(8, codeBytes.length, false);
    const env = mergeU8(header, codeBytes);
    expect(() => constantCost(env)).toThrowError(
      'cannot price the compiled program: a bytecode constant is truncated',
    );
  });
  it('cert bytes are covered by the header but not walked as constants', () => {
    const env = buildEnvelope([{ tag: 0, data: new Uint8Array(64) }], { certSize: 128 });
    expect(constantCost(env)).toBe(parseCost(64));
  });
});

describe('over-limit message', () => {
  it('formats the exact string', () => {
    expect(overLimitMessage(10500000)).toBe(
      'the program needs 10500000 ou (10.5 OCT), over the wallet limit of 10000000 ou (10 OCT) for one transaction',
    );
  });
  it('assertUnderOuLimit passes at and under the limit, throws above', () => {
    expect(() => assertUnderOuLimit(WALLET_OU_LIMIT)).not.toThrow();
    expect(() => assertUnderOuLimit(100)).not.toThrow();
    expect(() => assertUnderOuLimit(10000001)).toThrowError(overLimitMessage(10000001));
  });
});

describe('octFormat', () => {
  it('pads the fraction then strips trailing zeros', () => {
    expect(octFormat('10000000')).toBe('10');
    expect(octFormat('10500000')).toBe('10.5');
    expect(octFormat('1500000')).toBe('1.5');
    expect(octFormat('1000000')).toBe('1');
    expect(octFormat('2000')).toBe('0.002');
    expect(octFormat('200000000')).toBe('200');
  });
});

describe('paymentTerms', () => {
  it('formats fee and total debit lines', () => {
    // reference 400000: 5x = 2000000, fee is NOT > 5x, so no warning.
    expect(paymentTerms('2000000', '0', 1, '400000')).toBe(
      'fee: 2000000 ou (2 OCT)\ntotal OCT debit: 2',
    );
  });
  it('includes amount and count in the total', () => {
    expect(paymentTerms('2000000', '1500000', 2, '400000')).toBe(
      'fee: 2000000 ou (2 OCT)\ntotal OCT debit: 5.5',
    );
  });
  it('appends the warning when fee > 5 x reference', () => {
    const out = paymentTerms('2000000', '0', 1, '100000');
    expect(out).toContain(
      'WARNING: fee exceeds 5 x local reference (0.1 OCT). Check the fee before approving.',
    );
  });
  it('no warning at exactly 5 x reference', () => {
    expect(paymentTerms('2000000', '0', 1, '400000')).not.toContain('WARNING');
  });
  it('throws "invalid transaction fee" on malformed or over-limit fees', () => {
    for (const bad of ['0', '012', 'abc', '', '10000001', '99999999999', '-5']) {
      expect(() => paymentTerms(bad)).toThrowError('invalid transaction fee');
    }
  });
  it('accepts up to 8 digits with a non-zero lead', () => {
    expect(() => paymentTerms('9999999')).not.toThrow();
    expect(() => paymentTerms('10000000')).not.toThrow();
  });
});

describe('assetFeeOfB64Len tiers', () => {
  // Independent reimplementation of the spec formula: the test pins the
  // semantics (rawLimit = ceil(len/4)*3, then threshold tiers) without
  // sharing code with the implementation.
  function expectedFee(len: number): number {
    const rawLimit = Math.ceil(len / 4) * 3;
    if (rawLimit <= 4096) return 5000;
    if (rawLimit <= 16384) return 10000;
    if (rawLimit <= 32768) return 20000;
    if (rawLimit <= 131072) return 40000;
    if (rawLimit <= 524288) return 80000;
    if (rawLimit <= 2097152) return 160000;
    if (rawLimit <= 8388608) return 320000;
    return 640000;
  }
  // Boundary lengths: rawLimit 4095 (1365*3) vs 4098 (1366*3) straddles the
  // 4096 threshold; likewise each tier edge is probed from both sides.
  const lens = [
    1, 5460, 5461, 21844, 21845, 43688, 43689, 174762, 174763, 699050, 699051, 2796202, 2796203,
    11184810, 11184811,
  ];
  for (const len of lens) {
    it(`b64len ${len} (rawLimit ${Math.ceil(len / 4) * 3}) -> ${expectedFee(len)} ou`, () => {
      expect(assetFeeOfB64Len(len)).toBe(expectedFee(len));
    });
  }
  it('hand-computed spot checks', () => {
    // 5460: ceil/4=1365, rawLimit 4095 <= 4096 -> 5000
    expect(assetFeeOfB64Len(5460)).toBe(5000);
    // 5461: ceil/4=1366, rawLimit 4098 > 4096, <= 16384 -> 10000
    expect(assetFeeOfB64Len(5461)).toBe(10000);
    // 43688: ceil/4=10922, rawLimit 32766 <= 32768 -> 20000
    expect(assetFeeOfB64Len(43688)).toBe(20000);
    // 43689: ceil/4=10923, rawLimit 32769 > 32768 -> 40000
    expect(assetFeeOfB64Len(43689)).toBe(40000);
  });
});
