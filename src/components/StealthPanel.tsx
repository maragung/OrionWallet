import { useRef, useState } from 'react';
import { useWalletStore } from '../store/wallet-store';
import { signTransaction, buildTxJson, parseAmountRaw, recommendedOu, nowTs } from '../tx/builder';
import { isValidAddress } from '../crypto/address';
import { prepareStealthSend, STEALTH_PREPARE_STEPS } from '../stealth';
import {
  buildStealthV5Data,
  submitWithPolicyGate,
  scanStealthOutputs,
  claimStealthOutput,
  resolveSigningOptionsFromRpc,
  type DiscoveredStealthOutput,
} from '../stealth/v5';
import { base64Decode } from '../crypto/base64';
import { fetchNextNonce } from '../api/nonce';
import { deriveViewKeypair } from '../stealth';
import { formatAmount } from '../tx/builder';
import { copyText } from '../utils/clipboard';
import { putTxCache } from '../wallet/storage';
import { ConfirmDialog } from './ConfirmDialog';
import { ProcessingModal, useProcessingModal } from './ProcessingModal';
import { shorten, formatBytes, type StepDescriptor } from '../utils/progress';
import { PanelSkeleton } from './PanelSkeleton';
import { PageHead } from './PageHead';
import { Icon } from './icons/Icon';

/**
 * Full stealth-send sequence (v5 FHE private spend): the panel's own steps
 * wrapped around the key-derivation steps in `prepareStealthSend` and the
 * FHE envelope steps in `buildStealthV5Data`.
 */
const STEALTH_STEPS: StepDescriptor[] = [
  {
    id: 'validate',
    label: 'Validating request',
    description: 'Checking the recipient address and amount',
  },
  {
    id: 'fetch-pubkey',
    label: "Fetching recipient's public key",
    description: 'Required to derive the shared secret',
  },
  ...STEALTH_PREPARE_STEPS,
  {
    id: 'nonce',
    label: 'Fetching nonce & fee',
    description: 'Reading account state from the node',
  },
  {
    id: 'payload',
    label: 'Building v5 FHE envelope',
    description: 'Delta cipher, range proofs, Pedersen commitment — amount hidden on-chain',
  },
  {
    id: 'sign',
    label: 'Signing transaction',
    description: 'Ed25519 signature over the canonical transaction',
  },
  {
    id: 'submit',
    label: 'Broadcasting to network',
    description: 'Submitting the transaction to the Octra RPC',
  },
];

export function StealthPanel() {
  const { wallet, rpc, pushToast, pvacBridgeReady } = useWalletStore();
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [pin, setPin] = useState('');
  const [showConfirm, setShowConfirm] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  /** Fee fetched from the node while opening the confirm dialog — the exact
   * value displayed to the user AND signed into the transaction. */
  const [quotedFee, setQuotedFee] = useState<string | null>(null);
  const [fetchingFee, setFetchingFee] = useState(false);
  /** Re-entrancy guard: one broadcast at a time (double-click / Enter). */
  const inFlight = useRef(false);
  const modal = useProcessingModal();

  // ── Scan & claim incoming stealth payments (P2) ──
  const [scanning, setScanning] = useState(false);
  const [claimingId, setClaimingId] = useState<number | null>(null);
  const [found, setFound] = useState<DiscoveredStealthOutput[]>([]);
  const [scanInfo, setScanInfo] = useState<string | null>(null);

  const handleScan = async () => {
    if (!wallet || !rpc) return pushToast('error', 'Wallet or RPC not ready');
    setScanning(true);
    setFound([]);
    setScanInfo(null);
    try {
      // Epoch 0 = scan everything; the node caps how far back pages go.
      const res = await scanStealthOutputs(wallet, rpc, 0, () => {});
      if (!res.ok) {
        pushToast('error', `Scan failed: ${res.error}`);
        return;
      }
      setFound(res.mine);
      setScanInfo(
        `Scanned ${res.scanned} output(s) — ${res.mine.length} for this wallet, ` +
          `${res.skippedClaimed} already claimed.`,
      );
      if (res.mine.length === 0) pushToast('info', 'No unclaimed stealth payments found');
    } catch (e) {
      pushToast('error', `Scan failed: ${(e as Error).message}`);
    } finally {
      setScanning(false);
    }
  };

  const handleClaim = async (out: DiscoveredStealthOutput) => {
    if (!wallet || !rpc) return pushToast('error', 'Wallet or RPC not ready');
    if (out.claimStatus !== 'ready') {
      return pushToast(
        'error',
        'Amount commitment missing or mismatched — this output cannot be claimed safely',
      );
    }
    if (claimingId !== null) return;
    setClaimingId(out.id);
    try {
      const view = deriveViewKeypair(wallet.sk);
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      // Re-read the raw output row: claimStealthOutput needs the on-chain
      // fields (eph_pub, enc_amount, amount_commitment), not the scan digest.
      const page = await rpc.getStealthOutputsPage(0, -1, 1000, 10);
      if (!page.ok || !page.result) {
        throw new Error(page.error ?? 'could not re-fetch stealth outputs');
      }
      const row = (page.result.outputs ?? []).find((o) => o.id === out.id);
      if (!row) throw new Error(`output ${out.id} disappeared — scan again`);
      const res = await claimStealthOutput(wallet, rpc, row, view.secretKey, nonce);
      if (!res.ok) {
        pushToast('error', `Claim failed: ${res.error}`);
        return;
      }
      pushToast(
        'success',
        `Claimed ${formatAmount(res.amountRaw.toString())} OCT (hash=${res.hash.slice(0, 12)}…)`,
      );
      setFound((prev) => prev.filter((o) => o.id !== out.id));
    } catch (e) {
      pushToast('error', `Claim failed: ${(e as Error).message}`);
    } finally {
      setClaimingId(null);
    }
  };

  if (!wallet) return <PanelSkeleton title="Stealth Send" rows={3} />;

  const toInvalid = Boolean(to.trim()) && !isValidAddress(to.trim());

  const requestSend = async () => {
    if (!rpc) return pushToast('error', 'RPC not initialized');
    if (!isValidAddress(to)) return pushToast('error', 'Invalid recipient address');
    if (!amount) return pushToast('error', 'Amount required');
    if (!pin) return pushToast('error', 'PIN required');
    // Fetch the REAL fee before the dialog opens, so the confirmed amount and
    // the signed `ou` are the same value (a node-supplied fee must never
    // differ from what the user approved).
    setFetchingFee(true);
    try {
      const amountRaw = parseAmountRaw(amount);
      const feeResult = await rpc.getFeeForOp(
        'stealth',
        recommendedOu('stealth', BigInt(amountRaw)),
      );
      setQuotedFee(feeResult.ou);
      setShowConfirm(true);
    } catch {
      pushToast('error', 'Could not fetch the stealth fee — try again');
    } finally {
      setFetchingFee(false);
    }
  };

  const handleSend = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setShowConfirm(false);
    try {
      await doSend();
    } finally {
      inFlight.current = false;
    }
  };

  const doSend = async () => {
    if (!rpc || !wallet) return pushToast('error', 'RPC not initialized');
    if (!isValidAddress(to)) return pushToast('error', 'Invalid recipient address');
    if (!amount) return pushToast('error', 'Amount required');
    if (!pin) return pushToast('error', 'PIN required');

    setResult(null);
    modal.start(
      'Sending Stealth Transaction',
      STEALTH_STEPS,
      'Deriving one-time keys and encrypting the amount…',
    );
    const progress = modal.reporter;

    try {
      await progress.begin('validate');
      const amountRaw = parseAmountRaw(amount);
      if (BigInt(amountRaw) <= 0n) {
        progress.fail('validate', 'Amount must be greater than zero');
        throw new Error('Amount must be positive');
      }
      await progress.done(
        'validate',
        `${formatAmount(amountRaw)} OCT → ${to.slice(0, 10)}… (${amountRaw} raw)`,
      );

      // Step 1: Fetch recipient's Ed25519 public key
      await progress.begin('fetch-pubkey');
      const pkResp = await rpc.getPublicKey(to);
      if (!pkResp.ok || !pkResp.result?.public_key) {
        progress.fail('fetch-pubkey', pkResp.error ?? 'recipient has no published public key');
        throw new Error(`Cannot fetch recipient public key: ${pkResp.error ?? 'unknown'}`);
      }
      const recipientEdPub = base64Decode(pkResp.result.public_key);
      if (recipientEdPub.length !== 32) {
        progress.fail('fetch-pubkey', `Expected 32 bytes, got ${recipientEdPub.length}`);
        throw new Error('Recipient public key is not 32 bytes');
      }
      await progress.done(
        'fetch-pubkey',
        `Ed25519 key ${shorten(pkResp.result.public_key)} (32 bytes)`,
      );

      // Step 2: Prepare stealth send (ephemeral ECDH + amount encryption).
      // Reports the `STEALTH_PREPARE_STEPS` ids internally.
      const amountBig = BigInt(amountRaw);
      const prepared = await prepareStealthSend(
        {
          recipientEd25519Pubkey: recipientEdPub,
          recipientAddress: to,
          amountRaw: amountBig,
        },
        progress,
      );

      // Step 3: Fetch nonce (pending-aware). The fee was already quoted when
      // the confirm dialog opened — re-fetch and compare so the signed `ou`
      // is exactly the fee the user approved; abort when the node moved it.
      await progress.begin('nonce');
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      const feeNow = await rpc.getFeeForOp('stealth', recommendedOu('stealth', amountBig));
      if (quotedFee !== null && feeNow.ou !== quotedFee) {
        progress.fail('nonce', `fee changed since confirmation (${quotedFee} → ${feeNow.ou})`);
        throw new Error('The stealth fee changed — please confirm again');
      }
      const fee = feeNow.ou;
      await progress.done(
        'nonce',
        `Nonce ${nonce} · stealth fee ${formatAmount(fee)} OCT (${feeNow.source})`,
      );

      // Step 4: Build the v5 FHE envelope (delta cipher, range proofs,
      // Pedersen commitment, proof-policy negotiation).
      await progress.begin('payload');
      let encryptedData: string;
      let proofPolicy: number | null;
      if (pvacBridgeReady) {
        const v5 = await buildStealthV5Data(wallet, rpc, prepared, amountBig);
        encryptedData = v5.encryptedData;
        proofPolicy = v5.proofPolicy;
      } else {
        // Without PVAC the FHE envelope cannot be built — v5 requires it.
        progress.fail('payload', 'PVAC module unavailable — stealth v5 needs the FHE module');
        throw new Error(
          'stealth v5 requires the PVAC WASM module. Load the wallet with PVAC enabled and try again.',
        );
      }
      await progress.done(
        'payload',
        `v5 envelope: ${formatBytes(encryptedData.length)} · delta cipher + 2 range proofs + amount proof`,
      );

      // Step 5: Sign — v5 hides the recipient and amount on-chain. The signing
      // profile follows the node's reported domain when wallet settings carry
      // a chain id (spec A); absent settings keep the legacy signature.
      await progress.begin('sign');
      const stealthOptions = await resolveSigningOptionsFromRpc(rpc).catch((e: unknown) => {
        throw new Error(`cannot resolve signing profile: ${(e as Error).message}`);
      });
      const tx = signTransaction(
        {
          secretKey: wallet.sk,
          publicKeyB64: wallet.pubB64,
          fields: {
            from: wallet.addr,
            to: 'stealth', // v5: recipient is NOT visible on-chain
            amount: '0', // v5: amount is hidden inside the FHE envelope
            nonce,
            ou: fee,
            timestamp: nowTs(),
            op_type: 'stealth',
            encrypted_data: encryptedData,
          },
        },
        stealthOptions,
      );
      await progress.done('sign', `Signed · hash ${shorten(tx.hash, 12, 8)}`);

      // Step 6: Broadcast with the proof-policy gate (nothing sent when the
      // policy shifted since preparation).
      await progress.begin('submit');
      const submit = await submitWithPolicyGate(
        rpc,
        wallet.addr,
        proofPolicy,
        JSON.parse(buildTxJson(tx)),
      );
      if (!submit.ok) {
        progress.fail('submit', submit.error);
        throw new Error(`Submit failed: ${submit.error}`);
      }
      await progress.done('submit', `Accepted by node at nonce ${submit.nonce}`);

      // Record the private spend in the local history cache — the RPC
      // history endpoint cannot see stealth details, so without this the
      // spend leaves no local audit trail at all.
      await putTxCache({
        key: `${wallet.addr}:${tx.hash}`,
        addr: wallet.addr,
        hash: tx.hash,
        tx, // full signed Transaction — the wire form drops the hash
        receivedAt: Date.now(),
      });

      setResult(tx.hash);
      modal.setSuccess(
        [
          'Stealth transaction submitted (v5 private spend).',
          'Neither the recipient nor the amount is visible on-chain.',
          '',
          `Hash:        ${tx.hash}`,
          `Nonce:       ${submit.nonce}`,
          `Amount:      ${formatAmount(amountRaw)} OCT (FHE-encrypted on-chain)`,
          `Fee:         ${formatAmount(fee)} OCT`,
          `Stealth tag: ${prepared.stealthTagHex}`,
        ].join('\n'),
      );
      pushToast('success', `Stealth transaction submitted (hash=${tx.hash.slice(0, 12)}...)`);
      setTo('');
      setAmount('');
      setPin('');
    } catch (e) {
      const msg = (e as Error).message;
      modal.setError(msg);
      pushToast('error', `Stealth send failed: ${msg}`);
    }
  };

  return (
    <div className="page">
      <PageHead
        icon="eye-off"
        title="Stealth Send"
        sub="Send OCT so that only the recipient can see the amount, and nobody can link it to their address."
      />

      <div className="card">
        {/* The explanation is the first thing in the card rather than a tooltip on the
            title: nobody sends their first stealth transaction without reading what
            makes it different from an ordinary transfer. */}
        <div className="info-box spaced">
          <Icon name="info" size={18} />
          <div className="info-box-body">
            <span>
              <strong>How it works:</strong> Stealth sends use ephemeral X25519 ECDH to derive a
              one-time stealth tag and claim key. The amount is encrypted with AES-256-GCM and only
              the recipient can decrypt it (by scanning the chain for matching stealth tags).
            </span>
          </div>
        </div>

        {!pvacBridgeReady && (
          <div className="info-box warn spaced">
            <Icon name="alert-triangle" size={18} />
            <div className="info-box-body">
              PVAC bridge not ready — sender-side FHE balance subtraction is disabled. Stealth send
              still works for recipients with public balance.
            </div>
          </div>
        )}

        {/* Incoming payments: scan for stealth outputs addressed to this wallet
            and claim the ones whose commitment verifies (P2). */}
        <div className="form-row" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <button
            className="btn-sm"
            onClick={handleScan}
            disabled={scanning || !wallet || !rpc}
            aria-label="Scan for incoming stealth payments"
          >
            {scanning ? 'Scanning…' : 'Scan for stealth payments'}
          </button>
          {scanInfo && <span className="field-note">{scanInfo}</span>}
        </div>

        {found.length > 0 && (
          <div className="form-row">
            <label>Unclaimed stealth payments</label>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Output</th>
                    <th>Epoch</th>
                    <th>Amount</th>
                    <th>Status</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {found.map((o) => (
                    <tr key={o.id}>
                      <td className="mono">#{o.id}</td>
                      <td>{o.epoch}</td>
                      <td className="mono">{formatAmount(o.amountRaw.toString())} OCT</td>
                      <td>
                        {o.claimStatus === 'ready'
                          ? 'claimable'
                          : o.claimStatus === 'amount_commitment_mismatch'
                            ? 'commitment mismatch'
                            : 'no commitment'}
                      </td>
                      <td>
                        <button
                          className="ghost btn-sm"
                          onClick={() => handleClaim(o)}
                          disabled={o.claimStatus !== 'ready' || claimingId !== null}
                        >
                          {claimingId === o.id ? 'Claiming…' : 'Claim'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="form-row">
          <label htmlFor="sto">Recipient Address</label>
          <input
            id="sto"
            className="mono"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            placeholder="oct..."
            aria-invalid={toInvalid}
            data-invalid={toInvalid ? 'true' : undefined}
          />
        </div>

        <div className="form-row">
          <label htmlFor="samt">Amount (OCT, will be encrypted)</label>
          <input
            id="samt"
            className="mono"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="1.5"
            inputMode="decimal"
          />
        </div>

        <div className="form-row">
          <label htmlFor="spin">PIN</label>
          <input
            id="spin"
            type="password"
            className="mono"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        </div>

        <div className="form-actions">
          <button
            className="primary"
            onClick={requestSend}
            disabled={!to || !amount || !pin || fetchingFee}
          >
            <Icon name="eye-off" size={18} /> Send Stealth
          </button>
        </div>

        {result && (
          <div className="info-box ok spaced-top">
            <Icon name="check-circle" size={18} />
            <div className="info-box-body">
              <strong className="ok-text">Transaction Hash</strong>
              <div className="mono mono-line">{result}</div>
              <button
                className="ghost btn-sm self-start"
                onClick={() => {
                  copyText(result);
                  pushToast('success', 'Hash copied');
                }}
              >
                <Icon name="copy" size={14} /> Copy Hash
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={showConfirm}
        icon="eye-off"
        title="Confirm Stealth Send"
        message="The amount will be encrypted so only the recipient can decrypt it. Note the stealth fee is higher than a standard transfer. This action cannot be undone."
        confirmLabel="Send Stealth"
        cancelLabel="Cancel"
        onConfirm={handleSend}
        onCancel={() => setShowConfirm(false)}
        details={[
          `To:      ${to}`,
          `Amount:  ${amount} OCT (encrypted)`,
          `Fee:     ${quotedFee !== null ? `${formatAmount(quotedFee)} OCT` : '—'}`,
        ].join('\n')}
      />

      <ProcessingModal
        open={modal.open}
        title={modal.title}
        stages={modal.stages}
        message={modal.message}
        error={modal.error}
        success={modal.success}
        successMessage={modal.successMessage}
        successAction={{ label: 'Done', onClick: modal.close }}
        errorAction={{ label: 'Close', onClick: modal.close }}
        onClose={modal.close}
        dismissible={!!modal.success || !!modal.error}
      />
    </div>
  );
}
