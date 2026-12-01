import { useEffect, useState } from 'react';
import { useWalletStore } from '../store/wallet-store';
import { ProcessingModal } from './ProcessingModal';
import { usePanelLoading } from '../hooks/usePanelLoading';
import {
  listAccounts,
  unlockAccount,
  deriveNewHdAccount,
  removeAccount,
  addWatchOnlyAccount,
  openWatchOnlyAccount,
  importMnemonic,
  importPrivateKey,
} from '../api/wallet-api';
import type { ManifestEntry } from '../wallet/storage';
import { isValidAddress } from '../crypto/address';
import { PinModal } from './PinModal';
import { ConfirmDialog } from './ConfirmDialog';
import { Icon } from './icons';
import { InfoHint } from './Tooltip';

export function AccountSwitcher() {
  const { wallet, setWallet, lock, pushToast } = useWalletStore();
  const panelLoading = usePanelLoading();
  const [accounts, setAccounts] = useState<ManifestEntry[]>([]);
  const [showDerive, setShowDerive] = useState(false);
  const [showWatch, setShowWatch] = useState(false);
  const [watchAddr, setWatchAddr] = useState('');
  const [watchName, setWatchName] = useState('');
  /** Import panel: seed phrase or raw private key, persisted as a new account. */
  const [showImport, setShowImport] = useState(false);
  const [importMode, setImportMode] = useState<'phrase' | 'key'>('phrase');
  const [importName, setImportName] = useState('');
  const [importMaterial, setImportMaterial] = useState('');
  const [importPin, setImportPin] = useState('');
  const [importConfirmPin, setImportConfirmPin] = useState('');
  const [newName, setNewName] = useState('');
  /** Next free HD index: 0 would re-derive the parent's own address and the
   * storage layer's replace-by-addr dedup would silently rename it. */
  const [newIndex, setNewIndex] = useState(0);
  const [pin, setPin] = useState('');
  /** Account awaiting a PIN before it can become active. */
  const [pendingSwitch, setPendingSwitch] = useState<ManifestEntry | null>(null);
  /** Account awaiting confirmation before it is deleted from the manifest. */
  const [pendingRemove, setPendingRemove] = useState<ManifestEntry | null>(null);

  const refresh = async () => {
    try {
      const list = await listAccounts();
      setAccounts(list);
    } catch (e) {
      pushToast('error', `Failed to list accounts: ${(e as Error).message}`);
    }
  };

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet]);

  if (!wallet) return null;

  const handleSwitch = async (acct: ManifestEntry) => {
    if (!isValidAddress(acct.addr)) return pushToast('error', 'Invalid address');
    // A watch-only account has no keystore, so there is nothing to decrypt and
    // no PIN to ask for.
    if (acct.watchOnly) {
      panelLoading.show('Switching account', `Loading ${acct.name}…`);
      try {
        setWallet(await openWatchOnlyAccount(acct.addr));
        pushToast('success', `Switched to ${acct.name} (watch-only)`);
        await refresh();
      } catch (e) {
        pushToast('error', `Switch failed: ${(e as Error).message}`);
      } finally {
        panelLoading.hide();
      }
      return;
    }
    // Switching needs the account's signing keys, which only exist after a
    // decrypt, so ask for the PIN in a modal instead of silently updating the
    // manifest and leaving the old account live in memory.
    setPendingSwitch(acct);
  };

  const handleAddWatch = async () => {
    panelLoading.show('Adding account', 'Recording the address in your manifest…');
    try {
      const entry = await addWatchOnlyAccount(watchAddr, watchName);
      setShowWatch(false);
      setWatchAddr('');
      setWatchName('');
      await refresh();
      pushToast('success', `Now watching ${entry.name}`);
    } catch (e) {
      pushToast('error', `Could not add: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const confirmSwitch = async (enteredPin: string) => {
    const acct = pendingSwitch;
    if (!acct) return;
    panelLoading.show('Switching account', `Loading ${acct.name}…`);
    try {
      const w = await unlockAccount(acct.addr, enteredPin);
      // Pushing the wallet into the store re-renders every subscriber (header,
      // balance, this table), so the active account updates everywhere at once.
      setWallet(w);
      setPendingSwitch(null);
      pushToast('success', `Switched to ${w.name} (${w.addr.slice(0, 12)}…)`);
      await refresh();
    } finally {
      panelLoading.hide();
    }
  };

  const resetImportForm = () => {
    setImportMode('phrase');
    setImportName('');
    setImportMaterial('');
    setImportPin('');
    setImportConfirmPin('');
  };

  const handleImport = async () => {
    if (!importName.trim()) return pushToast('error', 'Account name required');
    if (!importMaterial.trim()) {
      return pushToast(
        'error',
        importMode === 'phrase' ? 'Enter the seed phrase' : 'Enter the private key',
      );
    }
    if (!importPin) return pushToast('error', 'Enter a PIN for this account');
    if (importPin !== importConfirmPin) return pushToast('error', 'PINs do not match');
    panelLoading.show('Importing account', 'Deriving keys and encrypting…');
    try {
      // The account gets its own keystore entry and its own PIN — nothing on
      // this device is touched unless the phrase was already imported before.
      const w =
        importMode === 'phrase'
          ? await importMnemonic(importMaterial, importName.trim(), importPin)
          : await importPrivateKey(importMaterial, importName.trim(), importPin);
      setWallet(w);
      pushToast('success', `Imported ${w.name} (${w.addr.slice(0, 12)}…)`);
      setShowImport(false);
      resetImportForm();
      await refresh();
    } catch (e) {
      pushToast('error', `Import failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const openDerive = async () => {
    setShowDerive(true);
    // Default to the first index no normal account uses — never 0, which
    // re-derives the parent and silently renames it via replace-by-addr.
    try {
      const list = await listAccounts();
      const used = new Set(list.filter((a) => !a.watchOnly).map((a) => a.index));
      let next = 0;
      while (used.has(next)) next++;
      setNewIndex(next);
    } catch {
      setNewIndex(0);
    }
  };

  const handleDerive = async () => {
    if (!pin) return pushToast('error', 'PIN required to derive new account');
    if (!newName.trim()) return pushToast('error', 'Account name required');
    panelLoading.show('Deriving account', 'Deriving a new HD account from the seed…');
    try {
      const newWallet = await deriveNewHdAccount(wallet, newIndex, newName, pin);
      setWallet(newWallet);
      pushToast('success', `Derived account ${newWallet.addr.slice(0, 12)}…`);
      setShowDerive(false);
      setNewName('');
      setNewIndex(0);
      setPin('');
      await refresh();
    } catch (e) {
      pushToast('error', `Derive failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const handleRemove = async (addr: string) => {
    setPendingRemove(null);
    panelLoading.show('Removing account', 'Deleting the account from local storage…');
    try {
      await removeAccount(addr);
      // Removing the account that is currently open has to close it too, or its
      // keys would live on in memory — and in the unlock session, which would
      // bring the deleted account back on the next reload.
      if (addr === wallet.addr) {
        lock();
        pushToast('success', 'Account removed — wallet locked');
        return;
      }
      await refresh();
      pushToast('success', 'Account removed');
    } catch (e) {
      pushToast('error', `Remove failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const shortAddr = (a: string) => `${a.slice(0, 12)}…${a.slice(-8)}`;
  const watchInvalid = Boolean(watchAddr.trim()) && !isValidAddress(watchAddr.trim());

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            <Icon name="users" size={18} /> HD Accounts
          </div>
          <div className="row tight">
            <button
              className="ghost btn-sm"
              onClick={() => {
                setShowImport(!showImport);
                setShowWatch(false);
                setShowDerive(false);
              }}
            >
              {showImport ? (
                'Cancel'
              ) : (
                <>
                  <Icon name="upload" size={14} /> Import
                </>
              )}
            </button>
            <button
              className="ghost btn-sm"
              onClick={() => {
                setShowWatch(!showWatch);
                setShowDerive(false);
                setShowImport(false);
              }}
            >
              {showWatch ? (
                'Cancel'
              ) : (
                <>
                  <Icon name="eye" size={14} /> Watch Address
                </>
              )}
            </button>
            <button
              className="ghost btn-sm"
              onClick={() => {
                // Opening the derive form picks the next free HD index; a
                // colliding one would silently rename the existing account.
                if (!showDerive) void openDerive();
                else setShowDerive(false);
                setShowWatch(false);
                setShowImport(false);
              }}
            >
              {showDerive ? (
                'Cancel'
              ) : (
                <>
                  <Icon name="plus" size={14} /> Derive New
                </>
              )}
            </button>
          </div>
        </div>

        {showWatch && (
          <div className="inset-panel">
            <div className="card-desc">
              Track any Octra address without its keys. Balance, tokens and history work; sending
              and signing are refused.
            </div>
            <div className="form-row">
              <label htmlFor="waddr">Address</label>
              <input
                id="waddr"
                className="mono"
                value={watchAddr}
                onChange={(e) => setWatchAddr(e.target.value)}
                placeholder="oct..."
                autoComplete="off"
                spellCheck={false}
                aria-invalid={watchInvalid}
                data-invalid={watchInvalid ? 'true' : undefined}
              />
            </div>
            <div className="form-row">
              <label htmlFor="wname">Label</label>
              <input
                id="wname"
                value={watchName}
                onChange={(e) => setWatchName(e.target.value)}
                placeholder="Cold storage"
                maxLength={64}
              />
            </div>
            <div className="form-actions">
              <button
                className="primary"
                onClick={handleAddWatch}
                disabled={!isValidAddress(watchAddr.trim()) || !watchName.trim()}
              >
                Add Watch-Only Account
              </button>
            </div>
          </div>
        )}

        {showImport && (
          <div className="inset-panel">
            <div className="card-desc">
              Add an account from another recovery phrase or a raw private key. It gets its own
              keystore entry and its own PIN — accounts already stored on this device are left
              untouched, and the imported account becomes active once it is saved.
            </div>
            <div className="tab-bar" role="tablist" aria-label="Import mode">
              <button
                type="button"
                role="tab"
                aria-selected={importMode === 'phrase'}
                className={`tab ${importMode === 'phrase' ? 'active' : ''}`}
                onClick={() => setImportMode('phrase')}
              >
                <Icon name="upload" size={16} /> Seed Phrase
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={importMode === 'key'}
                className={`tab ${importMode === 'key' ? 'active' : ''}`}
                onClick={() => setImportMode('key')}
              >
                <Icon name="key" size={16} /> Private Key
              </button>
            </div>
            {importMode === 'phrase' ? (
              <div className="form-row">
                <label htmlFor="imp-mnemonic">
                  Seed Phrase (12/15/18/21/24 words){' '}
                  <InfoHint text="Enter your BIP39 mnemonic phrase. Words must be separated by spaces. The mnemonic is processed locally and never sent to any server." />
                </label>
                <textarea
                  id="imp-mnemonic"
                  className="mono resize-y"
                  rows={3}
                  value={importMaterial}
                  onChange={(e) => setImportMaterial(e.target.value)}
                  placeholder="abandon ability able about above absent absorb abstract absurd abuse access accident"
                  spellCheck={false}
                />
              </div>
            ) : (
              <div className="form-row">
                <label htmlFor="imp-key">
                  Private Key{' '}
                  <InfoHint text="Hex or base64, encoding a 32-byte seed or a 64-byte secret key. An account imported this way has no recovery phrase — the key itself is the only backup, so store it safely." />
                </label>
                <input
                  id="imp-key"
                  type="password"
                  className="mono"
                  value={importMaterial}
                  onChange={(e) => setImportMaterial(e.target.value)}
                  placeholder="hex or base64…"
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
            )}
            <div className="form-row">
              <label htmlFor="imp-name">Account Name</label>
              <input
                id="imp-name"
                value={importName}
                onChange={(e) => setImportName(e.target.value)}
                placeholder="Ledger, Trading, …"
                maxLength={64}
              />
            </div>
            <div className="grid-2">
              <div className="form-row">
                <label htmlFor="imp-pin">
                  PIN (for this account){' '}
                  <InfoHint text="Any characters you like — minimum 6. This PIN unlocks only the account being imported; your other accounts keep their own PINs." />
                </label>
                <input
                  id="imp-pin"
                  type="password"
                  className="mono"
                  value={importPin}
                  onChange={(e) => setImportPin(e.target.value)}
                  autoComplete="new-password"
                />
              </div>
              <div className="form-row">
                <label htmlFor="imp-pin2">Confirm PIN</label>
                <input
                  id="imp-pin2"
                  type="password"
                  className="mono"
                  value={importConfirmPin}
                  onChange={(e) => setImportConfirmPin(e.target.value)}
                  autoComplete="new-password"
                  aria-invalid={Boolean(importConfirmPin) && importPin !== importConfirmPin}
                  data-invalid={
                    Boolean(importConfirmPin) && importPin !== importConfirmPin ? 'true' : undefined
                  }
                />
                {Boolean(importConfirmPin) && importPin !== importConfirmPin && (
                  <div className="field-error">
                    <Icon name="alert-triangle" size={12} /> The two PINs do not match.
                  </div>
                )}
              </div>
            </div>
            <div className="form-actions">
              <button
                className="primary"
                onClick={handleImport}
                disabled={
                  !importName.trim() ||
                  !importMaterial.trim() ||
                  !importPin ||
                  importPin !== importConfirmPin
                }
              >
                <Icon name="upload" size={16} /> Import Account
              </button>
            </div>
          </div>
        )}

        {showDerive && (
          <div className="inset-panel">
            <div className="form-row">
              <label htmlFor="dname">Account Name</label>
              <input
                id="dname"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Account 2"
              />
            </div>
            <div className="form-row">
              <label htmlFor="didx">Account Index</label>
              <input
                id="didx"
                type="number"
                min={0}
                max={1000}
                value={newIndex}
                onChange={(e) => setNewIndex(parseInt(e.target.value, 10) || 0)}
              />
            </div>
            <div className="form-row">
              <label htmlFor="dpin">PIN (for the new account)</label>
              <input
                id="dpin"
                type="password"
                className="mono"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
              />
            </div>
            <div className="form-actions">
              <button className="primary" onClick={handleDerive} disabled={!pin || !newName.trim()}>
                Derive Account
              </button>
            </div>
          </div>
        )}

        {accounts.length === 0 ? (
          <div className="empty-state compact">
            <div className="icon">
              <Icon name="users" size={28} />
            </div>
            <div className="title">No accounts in manifest</div>
          </div>
        ) : (
          <>
            {/* Phones get cards, wider screens get the table. Both are rendered and CSS
                picks one, so there is no JS breakpoint to keep in step with the queries. */}
            <div className="list-rows list-only-phone">
              {accounts.map((a) => {
                const isActive = a.addr === wallet.addr;
                return (
                  <div key={a.addr} className="list-row">
                    <span className={`list-mark ${isActive ? 'in' : ''}`}>
                      <Icon name={a.watchOnly ? 'eye' : 'user'} size={16} />
                    </span>
                    <div className="list-main">
                      <div className="list-line">
                        <span className="list-title">{a.name}</span>
                        {isActive && <span className="tag ok">active</span>}
                        {a.watchOnly && (
                          <span className="tag warn" title="No keys — cannot sign">
                            watch-only
                          </span>
                        )}
                      </div>
                      <div className="list-sub mono" title={a.addr}>
                        {shortAddr(a.addr)}
                      </div>
                      <div className="list-sub">
                        {a.watchOnly ? 'Address only' : `HD index ${a.index}`}
                      </div>
                    </div>
                    <div className="list-actions">
                      {!isActive && (
                        <button className="ghost btn-sm" onClick={() => void handleSwitch(a)}>
                          Switch
                        </button>
                      )}
                      <button
                        className="icon-btn plain danger"
                        onClick={() => setPendingRemove(a)}
                        aria-label={`Remove ${a.name} from manifest`}
                        title="Remove from manifest"
                      >
                        <Icon name="trash" size={16} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="table-scroll table-only-wide">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Address</th>
                    <th>Index</th>
                    <th>Active</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <tr key={a.addr}>
                      <td>
                        <span className="row tight">
                          {a.name}
                          {a.watchOnly && (
                            <span className="tag warn" title="No keys — cannot sign">
                              <Icon name="eye" size={12} /> watch-only
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="mono" title={a.addr}>
                        {shortAddr(a.addr)}
                      </td>
                      <td className="mono">{a.watchOnly ? '—' : a.index}</td>
                      <td>
                        {a.addr === wallet.addr ? (
                          <span className="tag ok">active</span>
                        ) : (
                          <button className="ghost btn-sm" onClick={() => void handleSwitch(a)}>
                            Switch
                          </button>
                        )}
                      </td>
                      <td>
                        <button
                          className="icon-btn plain danger"
                          onClick={() => setPendingRemove(a)}
                          aria-label={`Remove ${a.name} from manifest`}
                          title="Remove from manifest"
                        >
                          <Icon name="trash" size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <div className="info-box spaced-top">
          <Icon name="info" size={16} />
          <div className="info-box-body">
            Accounts can come from different recovery phrases or raw private keys — use Import
            (above) to add one without touching the accounts already stored. Each account has its
            own PIN, so switching asks for the PIN of the account being opened (the signing keys
            must be decrypted before an account can become active). Watch-only entries are just
            addresses — removing one never deletes key material, because it holds none.
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={pendingRemove !== null}
        title="Remove account"
        message={
          pendingRemove?.watchOnly
            ? `Remove "${pendingRemove.name}" from your manifest? It holds no keys, so nothing is destroyed — you can add the address back at any time.`
            : `Remove "${pendingRemove?.name}" from your manifest and delete its encrypted wallet data from this device? You can restore it from your recovery phrase.`
        }
        details={pendingRemove?.addr}
        confirmLabel="Remove"
        icon="trash"
        danger
        onConfirm={() => void handleRemove(pendingRemove!.addr)}
        onCancel={() => setPendingRemove(null)}
      />
      <PinModal
        open={pendingSwitch !== null}
        title="Switch account"
        description={
          pendingSwitch
            ? `Enter the PIN for "${pendingSwitch.name}" (${pendingSwitch.addr.slice(0, 12)}…) to ` +
              'switch to it. The signing keys must be decrypted before this account can become active.'
            : undefined
        }
        confirmLabel="Switch"
        busyLabel="Switching…"
        onSubmit={confirmSwitch}
        onCancel={() => setPendingSwitch(null)}
      />
      <ProcessingModal
        open={panelLoading.loading}
        title={panelLoading.title}
        message={panelLoading.message}
        dismissible
        onClose={panelLoading.hide}
      />
    </>
  );
}
