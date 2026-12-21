import { describe, it, expect } from 'vitest';
import {
  MAINNET_NETWORK,
  DEVNET_NETWORK,
  knownNetwork,
  knownFields,
  fillNetwork,
  applyRpcUrl,
  rememberedDomain,
  networkSame,
} from '../../src/wallet/known-networks';

/**
 * Parity tests for the known-networks table (port of webcli
 * lib/known_networks.hpp). The slash rule, the no-partial-fill rule and the
 * unknown-endpoint-keeps-identity rule are the three that protect a signature
 * from crossing networks.
 */

describe('knownNetwork', () => {
  it('matches exact endpoints', () => {
    expect(knownNetwork(MAINNET_NETWORK.rpc)).toEqual(MAINNET_NETWORK);
    expect(knownNetwork(DEVNET_NETWORK.rpc)).toEqual(DEVNET_NETWORK);
  });

  it('strips exactly ONE trailing slash', () => {
    expect(knownNetwork('https://octra.network/rpc/')).toEqual(MAINNET_NETWORK);
    expect(knownNetwork('https://devnet.octrascan.io/rpc/')).toEqual(DEVNET_NETWORK);
    // Two trailing slashes are NOT the canonical endpoint.
    expect(knownNetwork('https://octra.network/rpc//')).toBeNull();
  });

  it('requires an exact match — no case folding, no host-only matching', () => {
    expect(knownNetwork('https://OCTRA.network/rpc')).toBeNull();
    expect(knownNetwork('https://octra.network')).toBeNull();
    expect(knownNetwork('https://octra.network/rpc?x=1')).toBeNull();
    expect(knownNetwork('http://127.0.0.1:8080')).toBeNull();
    expect(knownNetwork('')).toBeNull();
  });
});

describe('knownFields', () => {
  it('treats an empty rpc as mainnet', () => {
    expect(knownFields({ rpc: '' })).toEqual({
      rpc: MAINNET_NETWORK.rpc,
      chain: MAINNET_NETWORK.chain,
      domain: MAINNET_NETWORK.domain,
    });
  });

  it('fills chain+domain only when BOTH are empty', () => {
    expect(knownFields({ rpc: DEVNET_NETWORK.rpc, chain: '', domain: '' })).toEqual({
      rpc: DEVNET_NETWORK.rpc,
      chain: DEVNET_NETWORK.chain,
      domain: DEVNET_NETWORK.domain,
    });
  });

  it('never partially fills — a non-empty chain blocks the table fill', () => {
    // The 0.07.00 regression shape: half-remembered identity must not be
    // silently completed from the table.
    expect(knownFields({ rpc: DEVNET_NETWORK.rpc, chain: 'octra-mainnet', domain: '' })).toEqual({
      rpc: DEVNET_NETWORK.rpc,
      chain: 'octra-mainnet',
      domain: '',
    });
    expect(knownFields({ rpc: DEVNET_NETWORK.rpc, chain: '', domain: 'custom' })).toEqual({
      rpc: DEVNET_NETWORK.rpc,
      chain: '',
      domain: 'custom',
    });
  });

  it('returns the rpc as given for unknown endpoints', () => {
    expect(knownFields({ rpc: 'http://10.0.0.5:8080/', chain: '', domain: '' })).toEqual({
      rpc: 'http://10.0.0.5:8080/',
      chain: '',
      domain: '',
    });
  });
});

describe('fillNetwork', () => {
  it('assigns all three fields from knownFields', () => {
    const state = { rpcUrl: '', chainId: '', signingDomain: '', extra: 1 };
    const filled = fillNetwork(state);
    expect(filled).toEqual({
      rpcUrl: MAINNET_NETWORK.rpc,
      chainId: MAINNET_NETWORK.chain,
      signingDomain: MAINNET_NETWORK.domain,
      extra: 1,
    });
  });

  it('leaves an unknown endpoint unconfigured', () => {
    const state = { rpcUrl: 'http://node.local/rpc', chainId: 'x-chain', signingDomain: 'x-dom' };
    expect(fillNetwork(state)).toEqual(state);
  });
});

describe('applyRpcUrl — the carry-over rule', () => {
  const base = () => ({
    rpcUrl: DEVNET_NETWORK.rpc,
    chainId: DEVNET_NETWORK.chain,
    signingDomain: DEVNET_NETWORK.domain,
  });

  it('is a no-op on empty or same rpc', () => {
    expect(applyRpcUrl(base(), '')).toEqual(base());
    expect(applyRpcUrl(base(), DEVNET_NETWORK.rpc)).toEqual(base());
  });

  it('always moves rpcUrl and adopts identity for a known target', () => {
    const next = applyRpcUrl(base(), MAINNET_NETWORK.rpc);
    expect(next).toEqual({
      rpcUrl: MAINNET_NETWORK.rpc,
      chainId: MAINNET_NETWORK.chain,
      signingDomain: MAINNET_NETWORK.domain,
    });
  });

  it('KEEPS the previous identity for an unknown target (explicit test)', () => {
    // A custom node cannot tell us its chain id: keeping the devnet identity
    // would sign those transactions under devnet. The rule is that the
    // PREVIOUS identity survives and the user configures it by hand.
    const next = applyRpcUrl(base(), 'http://192.168.1.50:8080');
    expect(next.rpcUrl).toBe('http://192.168.1.50:8080');
    expect(next.chainId).toBe(DEVNET_NETWORK.chain);
    expect(next.signingDomain).toBe(DEVNET_NETWORK.domain);
  });
});

describe('rememberedDomain', () => {
  const settings = {
    chainId: 'octra-devnet-9871-cluster',
    signingDomain: 'octra-devnet-9871-cluster',
    signingDomains: { 'octra-devnet-9871-cluster': 'remembered-devnet' },
  };

  it('prefers an explicit map entry', () => {
    expect(rememberedDomain(settings, 'octra-devnet-9871-cluster')).toBe('remembered-devnet');
  });

  it('falls back to the active domain only for the active chain', () => {
    const noMap = { chainId: 'c1', signingDomain: 'd1' };
    expect(rememberedDomain(noMap, 'c1')).toBe('d1');
  });

  it('returns "" for any other chain', () => {
    expect(rememberedDomain(settings, 'octra-mainnet')).toBe('');
    expect(rememberedDomain({}, '')).toBe('');
  });
});

describe('networkSame', () => {
  const a = {
    rpcUrl: 'https://octra.network/rpc',
    chainId: 'octra-mainnet',
    signingDomain: 'octra-mainnet',
    signingDomains: { 'octra-mainnet': 'octra-mainnet' },
  };

  it('is true for identical identities', () => {
    expect(networkSame(a, { ...a })).toBe(true);
  });

  it('is false when rpc, chain, domain or the map differs', () => {
    expect(networkSame(a, { ...a, rpcUrl: 'https://devnet.octrascan.io/rpc' })).toBe(false);
    expect(networkSame(a, { ...a, chainId: 'other' })).toBe(false);
    expect(networkSame(a, { ...a, signingDomain: 'other' })).toBe(false);
    expect(networkSame(a, { ...a, signingDomains: { 'octra-mainnet': 'changed' } })).toBe(false);
    expect(networkSame(a, { ...a, signingDomains: {} })).toBe(false);
  });
});
