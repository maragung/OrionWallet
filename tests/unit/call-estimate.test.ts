import { describe, it, expect, vi } from 'vitest';
import {
  callDecimal,
  callRoot,
  inspectCallEstimate,
  decideCallFee,
  measureCall,
  feeQuote,
  terms,
  withDefault,
  validCallParams,
} from '../../src/api/call-estimate';
import type { RpcResult } from '../../src/rpc/client';

const ROOT = 'a'.repeat(64);
const OTHER_ROOT = 'b'.repeat(64);

/** A fully valid non-circle estimate. */
function baseEstimate(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: 'octabc',
    method: 'transfer',
    caller: 'octcaller',
    amount: '0',
    parent_root: ROOT,
    parent_epoch: 7,
    work: '0',
    work_per_raw: '1',
    ou_needed: '1000',
    ...over,
  };
}

const INPUT = { target: 'octabc', method: 'transfer', caller: 'octcaller', amount: '0' };

describe('callDecimal', () => {
  it('accepts canonical decimals', () => {
    expect(callDecimal('123', false)).toBe(true);
    expect(callDecimal('0', false)).toBe(true);
    expect(callDecimal('1', true)).toBe(true);
  });
  it('rejects "0" when positive', () => expect(callDecimal('0', true)).toBe(false));
  it('rejects leading zeros', () => expect(callDecimal('007', false)).toBe(false));
  it('rejects non-digits', () => expect(callDecimal('12a', false)).toBe(false));
  it('rejects empty and non-strings', () => {
    expect(callDecimal('', false)).toBe(false);
    expect(callDecimal(null, false)).toBe(false);
    expect(callDecimal(12, false)).toBe(false);
  });
  it('rejects >1024 chars', () => {
    expect(callDecimal('1'.repeat(1025), false)).toBe(false);
    expect(callDecimal('1'.repeat(1024), false)).toBe(true);
  });
});

describe('callRoot', () => {
  it('accepts 64 lowercase hex', () => expect(callRoot(ROOT)).toBe(true));
  it('rejects uppercase, short, non-hex', () => {
    expect(callRoot(ROOT.toUpperCase())).toBe(false);
    expect(callRoot('abc')).toBe(false);
    expect(callRoot('z'.repeat(64))).toBe(false);
    expect(callRoot(42)).toBe(false);
  });
});

describe('inspectCallEstimate (one case per rule, all "Call work estimate is invalid")', () => {
  const E = 'Call work estimate is invalid';
  it('accepts a valid estimate', () => {
    expect(inspectCallEstimate(baseEstimate(), INPUT)).toEqual({
      ok: true,
      estimate: baseEstimate(),
    });
  });
  it('non-object', () => {
    expect(inspectCallEstimate('x', INPUT)).toEqual({ ok: false, error: E });
  });
  it('identity mismatch', () => {
    expect(inspectCallEstimate(baseEstimate({ address: 'other' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('method mismatch', () => {
    expect(inspectCallEstimate(baseEstimate({ method: 'nope' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('caller mismatch', () => {
    expect(inspectCallEstimate(baseEstimate({ caller: 'nope' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('amount mismatch/invalid', () => {
    expect(inspectCallEstimate(baseEstimate({ amount: '999' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ amount: '007' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('bad parent_root', () => {
    expect(inspectCallEstimate(baseEstimate({ parent_root: 'zz' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('bad parent_epoch', () => {
    expect(inspectCallEstimate(baseEstimate({ parent_epoch: -1 }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ parent_epoch: 1.5 }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('bad work (0 allowed) / work_per_raw', () => {
    expect(inspectCallEstimate(baseEstimate({ work: 'x' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ work_per_raw: '0' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('ou_needed invalid or >8 digits', () => {
    expect(inspectCallEstimate(baseEstimate({ ou_needed: '0' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ ou_needed: '123456789' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
  });
  it('checks/check_price rules', () => {
    expect(inspectCallEstimate(baseEstimate({ checks: 2_000_000 }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ checks: 3, check_price: '0' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ checks: 3, check_price: 'abc' }), INPUT)).toEqual({
      ok: false,
      error: E,
    });
    expect(inspectCallEstimate(baseEstimate({ checks: 3, check_price: '2' }), INPUT).ok).toBe(true);
  });
  it('circle uses circle_id identity and requires work_cap', () => {
    const circleInput = { ...INPUT, target: 'circ1', circle: true as const };
    const circleEstimate = baseEstimate({ circle_id: 'circ1', work_cap: '10', address: undefined });
    expect(inspectCallEstimate(circleEstimate, circleInput).ok).toBe(true);
    expect(inspectCallEstimate(baseEstimate({ circle_id: 'circ1' }), circleInput)).toEqual({
      ok: false,
      error: E,
    });
  });
});

describe('decideCallFee', () => {
  it('accept when needed <= previous and selected covers', () => {
    expect(decideCallFee('100', ROOT, OTHER_ROOT, '100', '150')).toEqual({
      state: 'accept',
      rootChanged: true,
    });
  });
  it('increase when needed > previousNeeded', () => {
    expect(decideCallFee('500', ROOT, OTHER_ROOT, '100', '')).toEqual({
      state: 'increase',
      rootChanged: true,
    });
  });
  it('below when selected < needed', () => {
    expect(decideCallFee('500', ROOT, '', '', '200')).toEqual({
      state: 'below',
      rootChanged: false,
    });
  });
  it('invalid on malformed inputs', () => {
    expect(decideCallFee('007', ROOT, '', '', '').state).toBe('invalid');
    expect(decideCallFee('100', 'zz', '', '', '').state).toBe('invalid');
    expect(decideCallFee('100', ROOT, 'nothex', '', '').state).toBe('invalid');
    expect(decideCallFee('100', ROOT, '', '0', '').state).toBe('invalid');
    expect(decideCallFee('100', ROOT, '', '', '0').state).toBe('invalid');
  });
  it('numeric ordering: longer decimal wins', () => {
    expect(decideCallFee('5000', ROOT, '', '', '900').state).toBe('below');
    expect(decideCallFee('900', ROOT, '', '', '5000').state).toBe('accept');
    expect(decideCallFee('900', ROOT, '', '', '1000').state).toBe('accept');
  });
});

/** Mock RpcClient for measureCall: only the two estimate methods exist. */
function mockRpc(over: { result?: unknown; ok?: boolean; code?: number; error?: string }) {
  return {
    getCallWorkEstimate: vi.fn(async (): Promise<RpcResult<unknown>> =>
      'result' in over
        ? { ok: true, status: 200, result: over.result }
        : { ok: false, status: 200, error: over.error ?? 'boom', code: over.code },
    ),
    getCircleCallWorkEstimate: vi.fn(async () => ({ ok: true, status: 200, result: null })),
  } as unknown as import('../../src/rpc/client').RpcClient;
}

describe('measureCall', () => {
  it('110 + validator hint → "use a non-validator RPC: …" + 503', async () => {
    const rpc = mockRpc({
      code: 110,
      error: 'call work estimate needs a node outside the validator set',
    });
    const r = await measureCall(rpc, 'octcaller', '', 'octabc', 'transfer', '["a"]', '0');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(503);
    expect(r.error).toBe(
      'use a non-validator RPC: call work estimate needs a node outside the validator set',
    );
  });
  it('118 → 409', async () => {
    const rpc = mockRpc({ code: 118, error: 'conflict' });
    const r = await measureCall(rpc, 'octcaller', '', 'octabc', 'transfer', '["a"]', '0');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(409);
  });
  it('other code → 502', async () => {
    const rpc = mockRpc({ code: 1, error: 'nope' });
    const r = await measureCall(rpc, 'octcaller', '', 'octabc', 'transfer', '["a"]', '0');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(502);
  });
  it('invalid params → 400 "invalid program params"', async () => {
    const r = await measureCall(
      mockRpc({ code: 1 }),
      'octcaller',
      '',
      'octabc',
      'transfer',
      '{not array}',
      '0',
    );
    expect(r).toEqual({ ok: false, status: 400, error: 'invalid program params', code: 400 });
  });
  it('ok estimate passes through', async () => {
    const rpc = mockRpc({ result: baseEstimate() });
    const r = await measureCall(rpc, 'octcaller', '', 'octabc', 'transfer', '["a"]', '0');
    expect(r.ok).toBe(true);
    expect(r.estimate?.ou_needed).toBe('1000');
  });
  it('ok transport but invalid estimate → 502 "Call work estimate is invalid"', async () => {
    const rpc = mockRpc({ result: baseEstimate({ work: 'zz' }) });
    const r = await measureCall(rpc, 'octcaller', '', 'octabc', 'transfer', '["a"]', '0');
    expect(r).toEqual({ ok: false, status: 502, error: 'Call work estimate is invalid' });
  });
});

describe('validCallParams', () => {
  it('accepts canonical arrays', () => {
    expect(validCallParams('["oct123",2500000]')).toBe(true);
    expect(validCallParams('[]')).toBe(true);
    expect(validCallParams('[1,2,{"nested":[3]}]')).toBe(true);
  });
  it('rejects non-array, floats, oversized', () => {
    expect(validCallParams('{"a":1}')).toBe(false);
    expect(validCallParams('[1.5]')).toBe(false);
    // 1e3 parses to the integer 1000 and is re-encoded canonically — accepted
    expect(validCallParams('[1e3]')).toBe(true);
    expect(validCallParams('["x'.repeat(1_048_577 / 1) + '"]')).toBe(false);
    expect(validCallParams('[1,\u0000]')).toBe(false);
  });
});

describe('feeQuote', () => {
  const base = { minimum: '10', recommended: '20', fast: '30', base_fee: '15' };
  it('orders and caps: valid quote returns recommended', () => {
    expect(feeQuote({ ...base, lane: 'circle_compute' }, 'circle_call')).toBe('20');
  });
  it('recommended < minimum → null', () => {
    expect(
      feeQuote(
        { ...base, minimum: '20', recommended: '10', lane: 'circle_compute' },
        'circle_call',
      ),
    ).toBeNull();
  });
  it('fast < recommended → null', () => {
    expect(feeQuote({ ...base, fast: '5', lane: 'circle_compute' }, 'circle_call')).toBeNull();
  });
  it('>10_000_000 or 0 → null', () => {
    expect(
      feeQuote({ ...base, minimum: '20000000', lane: 'circle_compute' }, 'circle_call'),
    ).toBeNull();
    expect(feeQuote({ ...base, minimum: '0', lane: 'circle_compute' }, 'circle_call')).toBeNull();
  });
  it('>8 digits → null', () => {
    expect(
      feeQuote({ ...base, minimum: '123456789', lane: 'circle_compute' }, 'circle_call'),
    ).toBeNull();
  });
  it('lane mismatch throws with the exact sentence', () => {
    expect(() => feeQuote({ ...base, lane: 'other' }, 'circle_call')).toThrow(
      'circle call fee unavailable',
    );
    expect(() => feeQuote({ ...base, lane: 'other' }, 'circle_metadata')).toThrow(
      'circle fee unavailable',
    );
  });
});

describe('terms / withDefault', () => {
  it('terms renders work, ou_needed, warning when below', () => {
    const e = baseEstimate({ ou_needed: '5000' }) as never;
    const t = terms(e, '1000');
    expect(t).toContain('\nwork: 0');
    expect(t).toContain('\nou_needed: 5000 OU');
    expect(t).toContain('WARNING: selected 1000 OU is below ou_needed 5000 OU.');
  });
  it('terms includes checks line when checks > 0', () => {
    const e = baseEstimate({ checks: 3, check_price: '2' }) as never;
    expect(terms(e, '5000')).toContain('checks: 3 x 2 OU');
  });
  it('invalid fee → "Invalid call fee"', () => {
    expect(terms(baseEstimate() as never, 'abc')).toBe('Invalid call fee');
  });
  it('withDefault: empty or unchanged → ou_needed', () => {
    const e = baseEstimate() as never;
    expect(withDefault('', e)).toBe('1000');
    expect(withDefault('1000', e, '1000')).toBe('1000'); // unchanged from previous
    expect(withDefault('777', e)).toBe('777');
  });
});
