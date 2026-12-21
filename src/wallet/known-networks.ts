/**
 * The two Octra networks the wallet knows end-to-end: their RPC endpoint,
 * transaction chain id, and signing domain. Port of webcli's
 * lib/known_networks.hpp (0.07.00).
 *
 * Single source of truth: networks.ts fills its presets from these constants
 * and storage.ts normalizes settings against them, so the chain id shown in
 * the UI, the identity recorded in settings, and the domain used at signing
 * time can never drift apart.
 */

/** One fully known network: endpoint plus transaction identity. */
export interface KnownNetwork {
  /** Canonical RPC endpoint (no trailing slash). */
  rpc: string;
  /** Transaction chain id, e.g. 'octra-mainnet'. */
  chain: string;
  /** Signing domain; equals the chain id on both known networks. */
  domain: string;
}

export const MAINNET_NETWORK: KnownNetwork = {
  rpc: 'https://octra.network/rpc',
  chain: 'octra-mainnet',
  domain: 'octra-mainnet',
};

export const DEVNET_NETWORK: KnownNetwork = {
  rpc: 'https://devnet.octrascan.io/rpc',
  chain: 'octra-devnet-9871-cluster',
  domain: 'octra-devnet-9871-cluster',
};

/** The known networks, mainnet first (webcli's table order). */
const KNOWN_NETWORKS: KnownNetwork[] = [MAINNET_NETWORK, DEVNET_NETWORK];

/**
 * Look up a known network by RPC endpoint (webcli `known_network`).
 *
 * Exactly ONE trailing '/' is stripped, so 'https://octra.network/rpc/' still
 * matches but 'https://octra.network/rpc//' does not. The match itself is
 * exact: no case folding, no host-only matching.
 */
export function knownNetwork(rpc: string): KnownNetwork | null {
  const trimmed = rpc.endsWith('/') ? rpc.slice(0, -1) : rpc;
  const hit = KNOWN_NETWORKS.find((n) => n.rpc === trimmed);
  return hit ?? null;
}

/** A network identity as it is passed around (and stored) piecemeal. */
export interface NetworkFields {
  rpc: string;
  chain: string;
  domain: string;
}

/**
 * Resolve a possibly-partial identity into a complete one (webcli
 * `known_fields`).
 *
 * An empty rpc means mainnet's endpoint. chain+domain are filled from the
 * table ONLY when the rpc is known AND both are empty — never a partial fill:
 * a half-remembered identity is exactly how a cross-network signature happens.
 * The rpc is returned as given in every case.
 */
export function knownFields(fields: {
  rpc: string;
  chain?: string;
  domain?: string;
}): NetworkFields {
  const rpc = fields.rpc === '' ? MAINNET_NETWORK.rpc : fields.rpc;
  const chain = fields.chain ?? '';
  const domain = fields.domain ?? '';
  const known = knownNetwork(rpc);
  if (known && chain === '' && domain === '') {
    return { rpc, chain: known.chain, domain: known.domain };
  }
  return { rpc, chain, domain };
}

/**
 * Assign a complete identity onto a settings-like state object (webcli
 * `fill_network`). All three fields come from `knownFields`.
 */
export function fillNetwork<T extends { rpcUrl: string; chainId: string; signingDomain: string }>(
  state: T,
): T {
  const f = knownFields({ rpc: state.rpcUrl, chain: state.chainId, domain: state.signingDomain });
  return { ...state, rpcUrl: f.rpc, chainId: f.chain, signingDomain: f.domain };
}

/**
 * Apply a new RPC endpoint to a settings-like state (webcli `apply_rpc_url`).
 *
 * No-op when the new value is empty or already current. Otherwise rpcUrl
 * always moves; chain id and signing domain are adopted ONLY when the new
 * endpoint is a known network — an unknown endpoint KEEPS the previous
 * identity, because a custom node cannot tell us what it is.
 */
export function applyRpcUrl<T extends { rpcUrl: string; chainId: string; signingDomain: string }>(
  state: T,
  rpc: string,
): T {
  if (rpc === '' || rpc === state.rpcUrl) return state;
  const known = knownNetwork(rpc);
  if (!known) return { ...state, rpcUrl: rpc };
  return { ...state, rpcUrl: rpc, chainId: known.chain, signingDomain: known.domain };
}

/**
 * The signing domain previously used for `chain` (webcli `remembered_domain`).
 *
 * A per-network entry in `signingDomains` wins. Failing that, the current
 * settings' domain applies only when `chain` is the active chain id; any other
 * chain has nothing remembered.
 */
export function rememberedDomain(
  s: { chainId?: string; signingDomain?: string; signingDomains?: Record<string, string> },
  chain: string,
): string {
  const map = s.signingDomains ?? {};
  const hit = Object.prototype.hasOwnProperty.call(map, chain) ? map[chain] : undefined;
  if (hit !== undefined) return hit;
  if (chain === (s.chainId ?? '')) return s.signingDomain ?? '';
  return '';
}

/**
 * Full network-identity equality: endpoint, chain, domain, and every
 * remembered per-network domain (webcli `network_same`).
 */
export function networkSame(
  a: {
    rpcUrl: string;
    chainId: string;
    signingDomain: string;
    signingDomains?: Record<string, string>;
  },
  b: {
    rpcUrl: string;
    chainId: string;
    signingDomain: string;
    signingDomains?: Record<string, string>;
  },
): boolean {
  if (a.rpcUrl !== b.rpcUrl || a.chainId !== b.chainId || a.signingDomain !== b.signingDomain) {
    return false;
  }
  const am = a.signingDomains ?? {};
  const bm = b.signingDomains ?? {};
  const aKeys = Object.keys(am);
  if (aKeys.length !== Object.keys(bm).length) return false;
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bm, k) && bm[k] === am[k]);
}
