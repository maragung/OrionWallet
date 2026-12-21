import { describe, it, expect } from 'vitest';
import {
  rpcWrite,
  rpcStep,
  rpcRepeat,
  rpcPause,
  rpcWindow,
  rpcCondition,
  parseRetryAfter,
  rpcStateChanged,
  rpcUnavailable,
  RPC_PAUSES,
  RPC_RETRY_AFTER_CAP,
  rpcWithRetry,
} from '../../src/rpc/retry';

const CAPACITY_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  error: { code: -32000, message: 'rpc capacity reached, retry later' },
});
const STATE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  error: { code: -32012, message: 'committed state changed during read' },
});
const ORDINARY_ERROR = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  error: { code: -1, message: 'bad params' },
});

describe('rpc retry (port of rpc_retry.hpp)', () => {
  describe('rpcWrite', () => {
    it('classifies mutating methods', () => {
      expect(rpcWrite('octra_submit')).toBe(true);
      expect(rpcWrite('octra_registerPvacPubkey')).toBe(true);
      expect(rpcWrite('octra_submitBatch')).toBe(true);
    });
    it('reads are not writes', () => {
      expect(rpcWrite('octra_balance')).toBe(false);
      expect(rpcWrite('octra_pvacMigrationStatus')).toBe(false);
    });
  });

  describe('rpcStateChanged', () => {
    it('detects code -32012 in a 200 body', () => {
      expect(rpcStateChanged(STATE_BODY)).toBe(true);
    });
    it('ignores other codes', () => {
      expect(rpcStateChanged(ORDINARY_ERROR)).toBe(false);
      expect(rpcStateChanged('not json')).toBe(false);
    });
  });

  describe('rpcStep', () => {
    it('classifies a 429 with a capacity message', () => {
      const step = rpcStep({ threw: false, status: 429, body: CAPACITY_BODY });
      expect(step.fault).toBe('capacity');
      expect(step.unsent).toBe(true);
      expect(step.status).toBe('429');
    });
    it('classifies gateway statuses as network', () => {
      for (const s of [502, 504, 520, 524]) {
        expect(rpcStep({ threw: false, status: s, body: '' }).fault).toBe('network');
      }
    });
    it('classifies an abort as a timeout', () => {
      const step = rpcStep({ threw: true, errorName: 'AbortError', status: 0, body: '' });
      expect(step.fault).toBe('network');
      expect(step.status).toBe('timeout');
    });
    it('classifies a fetch TypeError as a reset', () => {
      const step = rpcStep({ threw: true, errorName: 'TypeError', status: 0, body: '' });
      expect(step.fault).toBe('network');
      expect(step.status).toBe('reset');
    });
    it('classifies -32012 on a 200 as state', () => {
      const step = rpcStep({ threw: false, status: 200, body: STATE_BODY });
      expect(step.fault).toBe('state');
      expect(step.status).toBe('state_changed');
    });
    it('a clean reply has no fault', () => {
      const step = rpcStep({
        threw: false,
        status: 200,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      });
      expect(step.fault).toBeNull();
    });
    it('an ordinary 400 is terminal (no fault class)', () => {
      const step = rpcStep({ threw: false, status: 400, body: ORDINARY_ERROR });
      expect(step.fault).toBeNull();
    });
  });

  describe('rpcRepeat', () => {
    it('repeats read faults', () => {
      expect(rpcRepeat({ fault: 'network', unsent: false, status: 'x' }, false)).toBe(true);
      expect(rpcRepeat({ fault: 'state', unsent: false, status: 'x' }, false)).toBe(true);
    });
    it('repeats a write only when provably unsent', () => {
      expect(rpcRepeat({ fault: 'capacity', unsent: true, status: '429' }, true)).toBe(true);
      expect(rpcRepeat({ fault: 'network', unsent: false, status: 'reset' }, true)).toBe(false);
      expect(rpcRepeat({ fault: 'state', unsent: false, status: 'x' }, true)).toBe(false);
    });
    it('never repeats a clean step', () => {
      expect(rpcRepeat({ fault: null, unsent: false, status: '' }, false)).toBe(false);
    });
  });

  describe('rpcPause', () => {
    it('walks the ladder 0.25/0.5/1/2/4', () => {
      expect(RPC_PAUSES).toEqual([0.25, 0.5, 1, 2, 4]);
      expect(rpcPause(1, null, 0)).toBeCloseTo(0.25);
      expect(rpcPause(2, null, 0)).toBeCloseTo(0.5);
      expect(rpcPause(3, null, 0)).toBeCloseTo(1);
      expect(rpcPause(5, null, 0)).toBeCloseTo(4);
    });
    it('caps the ladder at the last rung', () => {
      expect(rpcPause(99, null, 0)).toBeCloseTo(4);
    });
    it('applies up to +20% jitter from the draw', () => {
      expect(rpcPause(1, null, 1)).toBeCloseTo(0.3); // 0.25 * 1.2
      expect(rpcPause(1, null, 0.5)).toBeCloseTo(0.275);
    });
    it('honours Retry-After capped at 5 s', () => {
      expect(rpcPause(1, 2, 0)).toBeCloseTo(2);
      expect(rpcPause(1, 100, 0)).toBeCloseTo(RPC_RETRY_AFTER_CAP);
    });
  });

  describe('rpcWindow', () => {
    it('shrinks to zero at the 25 s window', () => {
      expect(rpcWindow(0)).toBe(25);
      expect(rpcWindow(10)).toBe(15);
      expect(rpcWindow(30)).toBe(0);
    });
  });

  describe('parseRetryAfter', () => {
    it('parses seconds', () => {
      expect(parseRetryAfter('2')).toBe(2);
      expect(parseRetryAfter(' 3 ')).toBe(3);
    });
    it('null for missing/garbage values', () => {
      expect(parseRetryAfter(null)).toBeNull();
      expect(parseRetryAfter('')).toBeNull();
      expect(parseRetryAfter('Wed, 21 Oct 2026')).toBeNull();
      expect(parseRetryAfter('-1')).toBeNull();
    });
  });

  describe('rpcCondition', () => {
    it('uses the webcli wording', () => {
      expect(rpcCondition('capacity')).toBe('rpc capacity reached');
      expect(rpcCondition('state')).toBe('committed state changed during read, retry');
      expect(rpcCondition('network')).toBe('network unreachable');
    });
  });

  describe('rpcWithRetry', () => {
    it('returns the first clean result without retrying', async () => {
      let calls = 0;
      const { result, retries } = await rpcWithRetry('octra_balance', async () => {
        calls++;
        return { kind: 'result' as const, result: { ok: true, status: 200, result: 42 } };
      });
      expect(calls).toBe(1);
      expect(result.result).toBe(42);
      expect(retries).toEqual([]);
    });

    it('retries a capacity fault on a read until it succeeds', async () => {
      let calls = 0;
      const { result, retries } = await rpcWithRetry(
        'octra_balance',
        async () => {
          calls++;
          if (calls < 3) {
            return { kind: 'outcome' as const, threw: false, status: 429, body: CAPACITY_BODY };
          }
          return { kind: 'result' as const, result: { ok: true, status: 200, result: 'ok' } };
        },
        { sleep: async () => {}, random: () => 0 },
      );
      expect(calls).toBe(3);
      expect(result.result).toBe('ok');
      expect(retries).toHaveLength(2);
      expect(retries[0]).toContain('event = rpc_retry method = octra_balance attempt = 1');
    });

    it('does NOT repeat a write fault that may have been sent', async () => {
      let calls = 0;
      const { result } = await rpcWithRetry(
        'octra_submit',
        async () => {
          calls++;
          return { kind: 'outcome' as const, threw: false, status: 502, body: '' };
        },
        { sleep: async () => {}, random: () => 0 },
      );
      expect(calls).toBe(1);
      expect(result.ok).toBe(false);
    });

    it('does NOT repeat a write on an ambiguous TypeError (CORS may have delivered it)', async () => {
      let calls = 0;
      const { result } = await rpcWithRetry(
        'octra_submit',
        async () => {
          calls++;
          if (calls === 1) {
            return {
              kind: 'outcome' as const,
              threw: true,
              errorName: 'TypeError',
              status: 0,
              body: '',
            };
          }
          return {
            kind: 'result' as const,
            result: { ok: true, status: 200, result: { hash: 'h' } },
          };
        },
        { sleep: async () => {}, random: () => 0 },
      );
      // A browser TypeError covers both "never sent" (DNS) and "sent but
      // response blocked" (CORS) — the second can have applied the submit,
      // so the safe answer is: do not replay a write.
      expect(calls).toBe(1);
      expect(result.ok).toBe(false);
    });

    it('repeats a READ on an ambiguous TypeError', async () => {
      let calls = 0;
      const { result } = await rpcWithRetry(
        'octra_balance',
        async () => {
          calls++;
          if (calls === 1) {
            return {
              kind: 'outcome' as const,
              threw: true,
              errorName: 'TypeError',
              status: 0,
              body: '',
            };
          }
          return { kind: 'result' as const, result: { ok: true, status: 200, result: 7 } };
        },
        { sleep: async () => {}, random: () => 0 },
      );
      expect(calls).toBe(2);
      expect(result.result).toBe(7);
    });

    it('stops when the retry window is exhausted', async () => {
      let calls = 0;
      const { result, retries } = await rpcWithRetry(
        'octra_balance',
        async () => {
          calls++;
          return { kind: 'outcome' as const, threw: false, status: 429, body: CAPACITY_BODY };
        },
        { sleep: async () => {}, random: () => 0, windowSec: 0 },
      );
      expect(calls).toBe(1);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('rpc capacity reached');
      expect(retries.some((l) => l.includes('window_exhausted'))).toBe(true);
    });
  });
});

// ===== Extensions (webcli 0.07.00): 403 classification, rpcUnavailable =====

describe('403 classification (answered HTTP 403)', () => {
  it('classifies 403 as {fault:null, unsent:true, "403"} BEFORE capacity/gateway checks', () => {
    // Body mentions capacity — must still be 403, never misread as queue-able.
    const step = rpcStep({
      threw: false,
      status: 403,
      body: '{"error":{"message":"capacity: forbidden"}}',
    });
    expect(step).toEqual({ fault: null, unsent: true, status: '403' });
  });
  it('403 is never retried (read or write)', () => {
    const step = rpcStep({ threw: false, status: 403, body: '' });
    expect(rpcRepeat(step, false)).toBe(false);
    expect(rpcRepeat(step, true)).toBe(false);
  });
  it('non-403 paths are unchanged', () => {
    expect(rpcStep({ threw: false, status: 429, body: CAPACITY_BODY })).toEqual({
      fault: 'capacity',
      unsent: true,
      status: '429',
    });
  });
});

describe('rpcUnavailable', () => {
  it('base sentence', () => {
    expect(rpcUnavailable('octra_programInfo', '')).toBe(
      'octra_programInfo is not available on this RPC (HTTP 403), choose another RPC in settings',
    );
  });
  it('quotes a small JSON-RPC error.message', () => {
    const body = JSON.stringify({ error: { code: 403, message: 'method disabled on this node' } });
    expect(rpcUnavailable('octra_programInfo', body)).toBe(
      'octra_programInfo is not available on this RPC (HTTP 403), choose another RPC in settings, RPC reply: method disabled on this node',
    );
  });
  it('oversized body (>4096) stays silent', () => {
    const body = JSON.stringify({ error: { message: 'x'.repeat(5000) } });
    expect(rpcUnavailable('m', body)).toBe(
      'm is not available on this RPC (HTTP 403), choose another RPC in settings',
    );
  });
  it('non-JSON body stays silent', () => {
    expect(rpcUnavailable('m', '<html>forbidden</html>')).toBe(
      'm is not available on this RPC (HTTP 403), choose another RPC in settings',
    );
  });
  it('empty error.message is not quoted', () => {
    const body = JSON.stringify({ error: { message: '' } });
    expect(rpcUnavailable('m', body)).toBe(
      'm is not available on this RPC (HTTP 403), choose another RPC in settings',
    );
  });
});

describe('terminal message wording', () => {
  it('write + unsent → ", nothing was sent" (comma; the answered-403 classifier is the unsent producer)', async () => {
    const { result } = await rpcWithRetry(
      'octra_submit',
      async () => ({
        kind: 'outcome' as const,
        threw: false,
        status: 403,
        body: '',
        headers: new Headers(),
      }),
      { sleep: async () => {}, random: () => 0, windowSec: 25 },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe(
      'octra_submit is not available on this RPC (HTTP 403), choose another RPC in settings, nothing was sent',
    );
  });
  it('state message uses the comma', () => {
    expect(rpcCondition('state')).toBe('committed state changed during read, retry');
  });
  it('403 terminal error is rpcUnavailable(method, body) and carries the body', async () => {
    const body = JSON.stringify({ error: { message: 'denied here' } });
    const { result } = await rpcWithRetry(
      'octra_programInfo',
      async () => ({
        kind: 'outcome' as const,
        threw: false,
        status: 403,
        body,
        headers: new Headers(),
      }),
      { sleep: async () => {}, random: () => 0, windowSec: 25 },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe(
      'octra_programInfo is not available on this RPC (HTTP 403), choose another RPC in settings, RPC reply: denied here',
    );
    expect(result.body).toBe(body);
  });
});
