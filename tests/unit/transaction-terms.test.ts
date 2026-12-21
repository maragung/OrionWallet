import { describe, it, expect } from 'vitest';
import {
  applyTransactionTerms,
  type TermsView,
  type TermsSource,
} from '../../src/api/public-history';

/**
 * One row per rule of applyTransactionTerms (display_values.hpp port):
 *   - no-op guards (status mismatch, hash mismatch, non-objects)
 *   - stage_status copying for pending views
 *   - raw amount validation ('007', '-5', '1.5', '1e3', non-string, '0' ok)
 *   - max_fee + vm_budget pair rule; 'ou' present blocks fee fields
 *   - one invalid term → neither copied
 *   - fee_charged_raw ≤ max_fee (length-then-lex), terminal statuses only
 *   - pending never gets fee_charged_raw
 */

const view = (over: Record<string, unknown> = {}): TermsView => ({
  hash: 't1',
  status: 'pending',
  ...over,
});
const source = (over: Record<string, unknown> = {}): TermsSource => ({
  hash: 't1',
  status: 'pending',
  ...over,
});

describe('applyTransactionTerms — guards', () => {
  it('is a no-op when the view is not an object', () => {
    const src = source({ stage_status: 'ready' });
    applyTransactionTerms(null, src, 't1');
    applyTransactionTerms(undefined, src, 't1');
    applyTransactionTerms(42 as unknown as TermsView, src, 't1');
  });
  it('is a no-op when the source is not an object', () => {
    const v = view();
    applyTransactionTerms(v, null, 't1');
    applyTransactionTerms(v, undefined, 't1');
    applyTransactionTerms(v, 'str' as unknown as TermsSource, 't1');
    expect(v.stage_status).toBeUndefined();
  });
  it('is a no-op on status mismatch', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({ status: 'pending', stage_status: 'ready', max_fee: '5', vm_budget: '5' }),
      't1',
    );
    expect(v.stage_status).toBeUndefined();
    expect(v.max_fee).toBeUndefined();
  });
  it('is a no-op when source.hash (when present) differs from the hash argument', () => {
    const v = view();
    applyTransactionTerms(v, source({ hash: 'OTHER', stage_status: 'ready' }), 't1');
    expect(v.stage_status).toBeUndefined();
  });
  it('is a no-op when source.tx_hash (when present) differs from the hash argument', () => {
    const v = view();
    applyTransactionTerms(v, source({ tx_hash: 'OTHER', stage_status: 'ready' }), 't1');
    expect(v.stage_status).toBeUndefined();
  });
  it('matches when hash/tx_hash equal the argument, and when absent', () => {
    const a: TermsView = view();
    applyTransactionTerms(a, source({ hash: 't1', stage_status: 'ready' }), 't1');
    expect(a.stage_status).toBe('ready');
    const b: TermsView = view();
    applyTransactionTerms(b, source({ tx_hash: 't1', stage_status: 'ready' }), 't1');
    expect(b.stage_status).toBe('ready');
    const c: TermsView = view();
    applyTransactionTerms(c, source({ stage_status: 'ready' }), 't1');
    expect(c.stage_status).toBe('ready');
  });
});

describe('applyTransactionTerms — stage_status', () => {
  const STAGES = ['ready', 'waiting_price', 'waiting_nonce', 'waiting_preview', 'nonce_used'];
  it.each(STAGES)('copies pending stage_status %s onto the view', (stage) => {
    const v = view();
    applyTransactionTerms(v, source({ stage_status: stage }), 't1');
    expect(v.stage_status).toBe(stage);
  });
  it('skips a non-pending view even for a known stage', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(v, source({ status: 'confirmed', stage_status: 'ready' }), 't1');
    expect(v.stage_status).toBeUndefined();
  });
  it('ignores an unknown stage_status value', () => {
    const v = view();
    applyTransactionTerms(v, source({ stage_status: 'banana' }), 't1');
    expect(v.stage_status).toBeUndefined();
  });
});

describe('applyTransactionTerms — raw validation on max_fee/vm_budget', () => {
  const BAD: [string, unknown][] = [
    ["'007' leading zero multi-digit", '007'],
    ["'-5' negative", '-5'],
    ["'1.5' decimal", '1.5'],
    ["'1e3' exponent", '1e3'],
    ['non-string number', 5],
    ['non-string object', { v: '5' }],
    ['empty string', ''],
  ];
  it.each(BAD)('rejects max_fee %s', (_l, value) => {
    const v = view();
    applyTransactionTerms(v, source({ max_fee: value, vm_budget: '5' }), 't1');
    expect(v.max_fee).toBeUndefined();
    expect(v.vm_budget).toBeUndefined();
  });
  it.each(BAD)('rejects vm_budget %s (single invalid term → neither set)', (_l, value) => {
    const v = view();
    applyTransactionTerms(v, source({ max_fee: '5', vm_budget: value }), 't1');
    expect(v.max_fee).toBeUndefined();
    expect(v.vm_budget).toBeUndefined();
  });
  it("accepts '0' and plain digits", () => {
    const v = view();
    applyTransactionTerms(v, source({ max_fee: '0', vm_budget: '12345' }), 't1');
    expect(v.max_fee).toBe('0');
    expect(v.vm_budget).toBe('12345');
  });
  it('does not set fee fields when the source carries an ou key', () => {
    const v = view();
    applyTransactionTerms(v, source({ max_fee: '5', vm_budget: '5', ou: '7' }), 't1');
    expect(v.max_fee).toBeUndefined();
    expect(v.vm_budget).toBeUndefined();
  });
});

describe('applyTransactionTerms — fee_charged_raw', () => {
  it('copies a valid fee at or below max_fee on confirmed rows', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({ status: 'confirmed', max_fee: '100', vm_budget: '10', fee_charged_raw: '100' }),
      't1',
    );
    expect(v.fee_charged_raw).toBe('100');
    expect(v.max_fee).toBe('100');
  });
  it('copies on rejected rows too', () => {
    const v = view({ status: 'rejected' });
    applyTransactionTerms(
      v,
      source({ status: 'rejected', max_fee: '100', vm_budget: '10', fee_charged_raw: '9' }),
      't1',
    );
    expect(v.fee_charged_raw).toBe('9');
  });
  it('rejects a fee over the ceiling via length-then-lex', () => {
    // 9 chars > 3 chars: 999999999 > 100 by length alone.
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({
        status: 'confirmed',
        max_fee: '100',
        vm_budget: '10',
        fee_charged_raw: '999999999',
      }),
      't1',
    );
    expect(v.fee_charged_raw).toBeUndefined();
  });
  it('rejects a longer-but-equal-looking fee at equal width (lex tie-break)', () => {
    // Same length, 999 > 100 lexicographically.
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({ status: 'confirmed', max_fee: '100', vm_budget: '10', fee_charged_raw: '999' }),
      't1',
    );
    expect(v.fee_charged_raw).toBeUndefined();
  });
  it('requires a valid fee_charged_raw string', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({ status: 'confirmed', max_fee: '100', vm_budget: '10', fee_charged_raw: '007' }),
      't1',
    );
    expect(v.fee_charged_raw).toBeUndefined();
  });
  it('needs a valid max_fee as the ceiling', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(
      v,
      source({ status: 'confirmed', max_fee: 'abc', vm_budget: '10', fee_charged_raw: '5' }),
      't1',
    );
    expect(v.fee_charged_raw).toBeUndefined();
  });
  it('never sets fee_charged_raw on a pending row', () => {
    const v = view({ status: 'pending' });
    applyTransactionTerms(
      v,
      source({ status: 'pending', max_fee: '100', vm_budget: '10', fee_charged_raw: '5' }),
      't1',
    );
    expect(v.fee_charged_raw).toBeUndefined();
  });
  it('terminal row without a max_fee ceiling still skips the fee', () => {
    const v = view({ status: 'confirmed' });
    applyTransactionTerms(v, source({ status: 'confirmed', fee_charged_raw: '5' }), 't1');
    expect(v.fee_charged_raw).toBeUndefined();
  });
});
