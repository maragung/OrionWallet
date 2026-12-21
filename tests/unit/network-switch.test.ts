import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { useWalletStore } from '../../src/store/wallet-store';
import {
  loadSettings,
  saveSettings,
  wipeEverything,
  closeDb,
  getDb,
  type Settings,
} from '../../src/wallet/storage';
import { getNetworkDef } from '../../src/wallet/networks';

/**
 * Regression tests for the top-bar network switcher.
 *
 * The pill used to be dead in two ways: the component skipped the switch
 * whenever the store had no settings yet (one failed read at boot was enough),
 * and it wrote a whole settings snapshot back, reverting anything another writer
 * had changed meanwhile. Both live in the store's `switchNetwork` now.
 */

const devnet = getNetworkDef('devnet')!;
const mainnet = getNetworkDef('mainnet')!;

const baseSettings: Settings = {
  id: 'settings',
  rpcUrl: devnet.rpcUrl,
  network: 'devnet',
  theme: 'dark',
  explorerUrl: devnet.explorerUrl,
};

describe('wallet store — switchNetwork', () => {
  beforeAll(async () => {
    if (typeof indexedDB === 'undefined') {
      await import('fake-indexeddb/auto');
    }
  });

  beforeEach(async () => {
    await wipeEverything();
    useWalletStore.setState({ wallet: null, isUnlocked: false, settings: null, rpcWarning: null });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('switches even when settings were never loaded into the store', async () => {
    await saveSettings(baseSettings);
    expect(useWalletStore.getState().settings).toBeNull();

    await useWalletStore.getState().switchNetwork(mainnet);

    const stored = await loadSettings();
    expect(stored.network).toBe('mainnet');
    expect(stored.rpcUrl).toBe(mainnet.rpcUrl);
    expect(useWalletStore.getState().settings?.network).toBe('mainnet');
  });

  it('points the RPC client at the new endpoint', async () => {
    await saveSettings(baseSettings);
    useWalletStore.setState({ settings: baseSettings });

    await useWalletStore.getState().switchNetwork(mainnet);

    // The client is rebuilt rather than reconfigured, so compare the URL it uses.
    const rpc = useWalletStore.getState().rpc;
    expect(rpc).not.toBeNull();
    expect(JSON.stringify(rpc)).toContain(mainnet.rpcUrl);
  });

  it('keeps fields another writer changed since the store read them', async () => {
    // The store holds a snapshot from before the language switcher wrote.
    useWalletStore.setState({ settings: { ...baseSettings, language: 'en' } });
    await saveSettings({ ...baseSettings, language: 'id', autoLockMinutes: 7 });

    await useWalletStore.getState().switchNetwork(mainnet);

    const stored = await loadSettings();
    expect(stored.network).toBe('mainnet');
    expect(stored.language).toBe('id');
    expect(stored.autoLockMinutes).toBe(7);
  });

  it('writes nothing when the requested network is already active', async () => {
    await saveSettings({ ...baseSettings, language: 'id' });
    useWalletStore.setState({ settings: { ...baseSettings, language: 'id' } });

    await useWalletStore.getState().switchNetwork(devnet);

    const stored = await loadSettings();
    expect(stored.network).toBe('devnet');
    expect(stored.language).toBe('id');
  });

  it('adopts the stored network when the store guessed the default', async () => {
    // Nothing loaded settings, so the pill was showing devnet while mainnet was
    // stored. Asking for mainnet must publish the truth, not stay on the guess.
    await saveSettings({ ...baseSettings, network: 'mainnet', rpcUrl: mainnet.rpcUrl });

    await useWalletStore.getState().switchNetwork(mainnet);

    expect(useWalletStore.getState().settings?.network).toBe('mainnet');
    expect((await loadSettings()).network).toBe('mainnet');
  });

  // ── Transaction identity (spec B) ──────────────────────────────────────────

  it('switchNetwork sets chainId + signingDomain and records the map', async () => {
    await saveSettings(baseSettings);
    useWalletStore.setState({ settings: baseSettings });

    await useWalletStore.getState().switchNetwork(mainnet);

    const stored = await loadSettings();
    expect(stored.chainId).toBe('octra-mainnet');
    expect(stored.signingDomain).toBe('octra-mainnet');
    expect(stored.signingDomains?.['octra-mainnet']).toBe('octra-mainnet');
  });

  it('switchNetwork falls back to a remembered domain when the network def has none', async () => {
    // Spec order: net.signingDomain ?? rememberedDomain(...). A preset always
    // carries its own domain, so the map only matters for a custom network
    // added without one — exactly when the user's earlier choice must survive.
    await saveSettings({
      ...baseSettings,
      signingDomains: { 'my-chain': 'my-remembered-domain' },
    });
    const customNet = {
      id: 'home',
      name: 'Home node',
      rpcUrl: 'http://10.0.0.5:8080',
      explorerUrl: 'http://10.0.0.5:8080',
      chainId: 'my-chain',
    };
    await useWalletStore.getState().switchNetwork(customNet);

    const stored = await loadSettings();
    expect(stored.chainId).toBe('my-chain');
    expect(stored.signingDomain).toBe('my-remembered-domain');
    expect(stored.signingDomains?.['my-chain']).toBe('my-remembered-domain');
  });

  it('fires ensureTxCacheIdentity when the identity changes', async () => {
    await saveSettings(baseSettings);
    useWalletStore.setState({ settings: baseSettings });
    // Seed a tx-cache meta row for the devnet identity.
    const { ensureTxCacheIdentity, TX_CACHE_SCHEMA } = await import('../../src/wallet/storage');
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, devnet.rpcUrl, devnet.chainId ?? '');

    await useWalletStore.getState().switchNetwork(mainnet);

    // publishSettings fired the identity check fire-and-forget; wait for it.
    await new Promise((r) => setTimeout(r, 50));
    const db = await getDb();
    const meta = (await db.get('tx-cache', 'meta:identity')) as {
      rpcUrl?: string;
      chainId?: string;
    };
    expect(meta?.rpcUrl).toBe(mainnet.rpcUrl);
    expect(meta?.chainId).toBe('octra-mainnet');
  });

  it('fires ensureTxCacheIdentity on a chain-only change (same rpc)', async () => {
    // The 0.07.00 regression: chain changed, rpc kept — the cache must still
    // be re-stamped.
    await saveSettings({ ...baseSettings, chainId: 'octra-devnet-9871-cluster' });
    useWalletStore.setState({
      settings: { ...baseSettings, chainId: 'octra-devnet-9871-cluster' },
    });
    const { ensureTxCacheIdentity, TX_CACHE_SCHEMA } = await import('../../src/wallet/storage');
    await ensureTxCacheIdentity(TX_CACHE_SCHEMA, devnet.rpcUrl, 'octra-devnet-9871-cluster');

    // Same rpc, different chain id, through a raw patch (Settings-panel path).
    await useWalletStore
      .getState()
      .patchSettingsStore({ chainId: 'octra-mainnet', signingDomain: 'octra-mainnet' });
    await new Promise((r) => setTimeout(r, 50));

    const db = await getDb();
    const meta = (await db.get('tx-cache', 'meta:identity')) as { chainId?: string };
    expect(meta?.chainId).toBe('octra-mainnet');
  });
});
