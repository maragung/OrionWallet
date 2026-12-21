import { describe, it, expect } from 'vitest';
import { RpcClient } from '../../src/rpc/client';

describe('RpcClient (JSON-RPC)', () => {
  /** Create a mock Response object for JSON-RPC */
  function mockResponse(data: unknown, status = 200): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(data),
      headers: new Headers({ 'Content-Type': 'application/json' }),
    } as Response;
  }

  it('constructs with URL and strips trailing slash', () => {
    const c = new RpcClient({ url: 'https://devnet.octrascan.io/rpc/' });
    expect(c.url).toBe('https://devnet.octrascan.io/rpc');
  });

  it('rpcCall sends JSON-RPC POST and returns result', async () => {
    let capturedBody = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return mockResponse({ jsonrpc: '2.0', result: { balance: '1000000', nonce: 5 }, id: 1 });
    }) as typeof fetch;

    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl, retryWindowSec: 0 });
    const r = await c.rpcCall('octra_balance', ['oct123']);

    const parsed = JSON.parse(capturedBody);
    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.method).toBe('octra_balance');
    expect(parsed.params).toEqual(['oct123']);

    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ balance: '1000000', nonce: 5 });
  });

  it('rpcCall handles JSON-RPC error response', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: (async () =>
        mockResponse({
          jsonrpc: '2.0',
          error: { code: -32601, message: 'method not found' },
          id: 1,
        })) as typeof fetch,
    });
    const r = await c.rpcCall('invalid_method', []);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('method not found');
  });

  it('rpcCall handles non-JSON response', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          text: async () => '<html>Not JSON</html>',
          headers: new Headers(),
        }) as Response) as typeof fetch,
    });
    const r = await c.rpcCall('node_status', []);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Non-JSON response');
  });

  it('rpcCall handles HTTP error status', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: (async () =>
        mockResponse(
          { jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: 1 },
          500,
        )) as typeof fetch,
    });
    const r = await c.rpcCall('octra_balance', ['oct123']);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('internal error');
  });

  it('aborts on timeout', async () => {
    // Mock fetch that respects the abort signal
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          if (signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }
        // Never resolve on its own
      });
    }) as typeof fetch;
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl,
      timeoutMs: 100,
      retryWindowSec: 0,
    });
    const start = Date.now();
    const r = await c.rpcCall('node_status', []);
    const elapsed = Date.now() - start;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('timed out');
    expect(elapsed).toBeLessThan(5000);
  }, 10000);

  it('wraps network errors', async () => {
    const fetchImpl = (async () => {
      throw new Error('Network unavailable');
    }) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl, retryWindowSec: 0 });
    const r = await c.rpcCall('node_status', []);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Network unavailable');
  });

  it('appends the unreachable hint when the request never left the browser', async () => {
    // A blocked fetch (CSP, mixed content) throws a TypeError with nothing but
    // "Failed to fetch" — the hint is what makes that actionable.
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const c = new RpcClient({
      url: 'http://10.0.0.5:8080/rpc',
      fetchImpl,
      unreachableHint: 'http://10.0.0.5:8080 is not on your trusted list',
      retryWindowSec: 0,
    });
    const r = await c.rpcCall('node_status', []);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Failed to fetch — http://10.0.0.5:8080 is not on your trusted list');
  });

  it('does not append the hint to an error the server did answer with', async () => {
    // Only a thrown fetch means "never sent"; a real error from the far end
    // must not be blamed on the endpoint policy.
    const fetchImpl = (async () => {
      throw new Error('socket hang up');
    }) as typeof fetch;
    const c = new RpcClient({
      url: 'http://10.0.0.5:8080/rpc',
      fetchImpl,
      unreachableHint: 'should not appear',
      retryWindowSec: 0,
    });
    const r = await c.rpcCall('node_status', []);
    expect(r.error).toBe('socket hang up');
  });

  it('keeps the timeout message even with a hint set', async () => {
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    }) as unknown as typeof fetch;
    const c = new RpcClient({
      url: 'http://10.0.0.5:8080/rpc',
      fetchImpl,
      timeoutMs: 50,
      unreachableHint: 'should not appear',
      retryWindowSec: 0,
    });
    const r = await c.rpcCall('node_status', []);
    expect(r.error).toContain('timed out');
    expect(r.error).not.toContain('should not appear');
  });

  it('applies proxy URL when set', async () => {
    let calledUrl = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      calledUrl = url.toString();
      return mockResponse({ jsonrpc: '2.0', result: {}, id: 1 });
    }) as typeof fetch;
    const c = new RpcClient({
      url: 'https://devnet.octrascan.io/rpc',
      proxyUrl: 'https://cors-proxy.example.com/?url=',
      fetchImpl,
    });
    await c.rpcCall('node_status', []);
    expect(calledUrl).toBe(
      'https://cors-proxy.example.com/?url=' +
        encodeURIComponent('https://devnet.octrascan.io/rpc'),
    );
  });

  it('getBalance calls octra_balance with address', async () => {
    let capturedBody = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return mockResponse({ jsonrpc: '2.0', result: { balance: '0', nonce: 0 }, id: 1 });
    }) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl, retryWindowSec: 0 });
    await c.getBalance('oct123');
    const parsed = JSON.parse(capturedBody);
    expect(parsed.method).toBe('octra_balance');
    expect(parsed.params).toEqual(['oct123']);
  });

  it('getFee calls octra_recommendedFee', async () => {
    let capturedMethod = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      capturedMethod = body.method;
      return mockResponse({
        jsonrpc: '2.0',
        result: { standard: '10000', encrypt: '1000000' },
        id: 1,
      });
    }) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl, retryWindowSec: 0 });
    await c.getFee();
    expect(capturedMethod).toBe('octra_recommendedFee');
  });

  it('submitTx calls octra_submit with transaction', async () => {
    let capturedParams: unknown;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      capturedParams = body.params;
      return mockResponse({
        jsonrpc: '2.0',
        result: { hash: 'abc', nonce: 1, accepted: true },
        id: 1,
      });
    }) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl, retryWindowSec: 0 });
    await c.submitTx({ from: 'oct123', to: 'oct456', amount: '1000' });
    expect(capturedParams).toEqual([{ from: 'oct123', to: 'oct456', amount: '1000' }]);
  });
});

// ===== Extensions (webcli 0.07.00 port): cipherReply, code/body, envelope =====

/** Local mockResponse for the extension blocks (the one above is describe-scoped). */
function mockJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
    headers: new Headers({ 'Content-Type': 'application/json' }),
  } as Response;
}

// ===== Extension describe blocks =====

describe('RpcClient cipherReply (post-validation)', () => {
  const CIPHER_ERR = 'invalid encrypted balance response for this wallet';
  function cipherFetch(data: unknown, status = 200): typeof fetch {
    return (async () => mockJsonResponse(data, status)) as typeof fetch;
  }

  it('passes a good reply through untouched', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({
        jsonrpc: '2.0',
        result: { cipher: 'abc', address: 'octabc' },
        id: 1,
      }),
    });
    const r = await c.getEncryptedBalance('octabc', 'sig', 'pub');
    expect(r.ok).toBe(true);
    expect(r.result?.cipher).toBe('abc');
  });

  it('missing cipher → exact error', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({ jsonrpc: '2.0', result: { address: 'octabc' }, id: 1 }),
    });
    const r = await c.getEncryptedBalance('octabc', 'sig', 'pub');
    expect(r.ok).toBe(false);
    expect(r.error).toBe(CIPHER_ERR);
  });

  it('address mismatch → exact error', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({
        jsonrpc: '2.0',
        result: { cipher: 'abc', address: 'octother' },
        id: 1,
      }),
    });
    const r = await c.getEncryptedBalance('octabc', 'sig', 'pub');
    expect(r.ok).toBe(false);
    expect(r.error).toBe(CIPHER_ERR);
  });

  it('non-string address → exact error', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({
        jsonrpc: '2.0',
        result: { cipher: 'abc', address: 42 },
        id: 1,
      }),
    });
    const r = await c.getEncryptedBalance('octabc', 'sig', 'pub');
    expect(r.ok).toBe(false);
    expect(r.error).toBe(CIPHER_ERR);
  });

  it('absent address is fine', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({ jsonrpc: '2.0', result: { cipher: 'abc' }, id: 1 }),
    });
    const r = await c.getEncryptedCipher('octabc');
    expect(r.ok).toBe(true);
    expect(r.result?.cipher).toBe('abc');
  });

  it('empty cipher string → exact error', async () => {
    const c = new RpcClient({
      url: 'https://example.com/rpc',
      fetchImpl: cipherFetch({ jsonrpc: '2.0', result: { cipher: '' }, id: 1 }),
    });
    const r = await c.getEncryptedCipher('octabc');
    expect(r.ok).toBe(false);
    expect(r.error).toBe(CIPHER_ERR);
  });
});

describe('RpcResult code + body populated', () => {
  it('JSON-RPC error carries code and raw body', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      error: { code: 110, message: 'estimate unavailable' },
      id: 1,
    });
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        text: async () => body,
        headers: new Headers(),
      }) as Response) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('octra_programInfo', []);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(110);
    expect(r.body).toBe(body);
    expect(r.error).toBe('estimate unavailable');
  });
});

describe('error envelope liberalization', () => {
  it('error-key envelope: message from `error` object', async () => {
    const fetchImpl = (async () =>
      mockJsonResponse({
        jsonrpc: '2.0',
        error: { code: -32601, message: 'method not found' },
        id: 1,
      })) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('nope', []);
    expect(r.error).toBe('method not found');
  });

  it('non-string data is JSON.stringify-ed and appended', async () => {
    const fetchImpl = (async () =>
      mockJsonResponse({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'invalid params', data: { why: 'batch too big' } },
        id: 1,
      })) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('nope', []);
    expect(r.error).toBe('invalid params: {"why":"batch too big"}');
  });

  it('string data is appended verbatim', async () => {
    const fetchImpl = (async () =>
      mockJsonResponse({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'invalid params', data: 'param 0 missing' },
        id: 1,
      })) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('nope', []);
    expect(r.error).toBe('invalid params: param 0 missing');
  });

  it('data identical to base is not duplicated', async () => {
    const fetchImpl = (async () =>
      mockJsonResponse({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'same', data: 'same' },
        id: 1,
      })) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('nope', []);
    expect(r.error).toBe('same');
  });

  it('string error envelope (non-object error)', async () => {
    const fetchImpl = (async () =>
      mockJsonResponse({ jsonrpc: '2.0', error: 'plain string error', id: 1 })) as typeof fetch;
    const c = new RpcClient({ url: 'https://example.com/rpc', fetchImpl });
    const r = await c.rpcCall('nope', []);
    expect(r.error).toBe('plain string error');
  });
});
