import { useState } from 'react';
import { useWalletStore } from '../store/wallet-store';
import { ProcessingModal } from './ProcessingModal';
import { usePanelLoading } from '../hooks/usePanelLoading';
import {
  signTransaction,
  resolveSigningContext,
  buildTxJson,
  parseAmountRaw,
  recommendedOu,
  nowTs,
  formatAmount,
} from '../tx/builder';
import { isValidAddress } from '../crypto/address';
import { fetchNextNonce } from '../api/nonce';
import { measureCall, decideCallFee, terms, withDefault } from '../api/call-estimate';
import type { CallEstimate } from '../api/call-estimate';
import { ConfirmDialog } from './ConfirmDialog';
import { extractMethods } from '../tx/abi';
import { PanelSkeleton } from './PanelSkeleton';
import { PageHead } from './PageHead';
import { Icon } from './icons/Icon';
import { copyText } from '../utils/clipboard';

export function ContractPanel() {
  const { wallet, rpc, settings, pushToast } = useWalletStore();
  const panelLoading = usePanelLoading();
  const [tab, setTab] = useState<'deploy' | 'call'>('deploy');
  const [source, setSource] = useState(
    '// AML contract source\ncontract Main {\n  field balance: map<address, u64>;\n}',
  );
  const [contractAddr, setContractAddr] = useState('');
  const [method, setMethod] = useState('');
  const [methodList, setMethodList] = useState<string[]>([]);
  const [loadingMethods, setLoadingMethods] = useState(false);
  const [args, setArgs] = useState('{}');
  const [amount, setAmount] = useState('0');
  const [pin, setPin] = useState('');
  const [deployOu, setDeployOu] = useState('');
  const [callOu, setCallOu] = useState('');
  const [confirmAction, setConfirmAction] = useState<'deploy' | 'call' | null>(null);
  const [result, setResult] = useState<string | null>(null);
  /** Latest accepted call estimate (drives the confirm-dialog terms block). */
  const [callEstimate, setCallEstimate] = useState<CallEstimate | null>(null);
  /** Round counter for the confirm-dialog loop (max 2 re-opens on 'increase'). */
  const [callRounds, setCallRounds] = useState(0);

  if (!wallet) return <PanelSkeleton title="Contracts" rows={3} />;

  /**
   * Canonical params text for the estimate call: the args field is user-typed
   * JSON (object, array or scalar); the RPC wants a JSON ARRAY text. Reuses
   * the same normalization as the existing sign path (encrypted_data), so
   * what was estimated is exactly what gets signed.
   */
  const buildParamsJson = (argsText: string): string => {
    try {
      const v = argsText.trim() ? JSON.parse(argsText) : undefined;
      return JSON.stringify(v === undefined ? [] : Array.isArray(v) ? v : [v]);
    } catch {
      return '[]';
    }
  };

  // Fee: use the custom OU if the user set one, else the recommended default.
  const deployFee = deployOu.trim() || recommendedOu('program_deploy', 0n);
  const callFee = callOu.trim() || recommendedOu('program_call', 0n);
  const deployFeeRaw = deployFee;
  const callFeeRaw = callFee;

  /** Fetch the contract's ABI/methods when a valid address is entered. */
  const fetchMethods = async () => {
    if (!rpc) return pushToast('error', 'RPC not initialized');
    if (!isValidAddress(contractAddr)) return pushToast('error', 'Invalid contract address');
    setLoadingMethods(true);
    setMethodList([]);
    try {
      const r = await rpc.getProgramInfo(contractAddr);
      if (!r.ok) {
        pushToast('warning', `Contract info: ${r.error ?? 'not found'}`);
        return;
      }
      const methods = extractMethods(r.result);
      setMethodList(methods);
      if (methods.length === 0) {
        pushToast('info', 'No methods found in contract ABI — type the method name manually');
      } else {
        pushToast('success', `Found ${methods.length} method${methods.length === 1 ? '' : 's'}`);
        if (!method && methods[0]) setMethod(methods[0]);
      }
    } catch (e) {
      pushToast('error', `Fetch methods failed: ${(e as Error).message}`);
    } finally {
      setLoadingMethods(false);
    }
  };

  const requestDeploy = () => {
    if (!rpc) return pushToast('error', 'RPC not initialized');
    if (!pin) return pushToast('error', 'PIN required');
    if (!source.trim()) return pushToast('error', 'Source is empty');
    setConfirmAction('deploy');
  };

  const requestCall = async () => {
    if (!rpc) return pushToast('error', 'RPC not initialized');
    if (!wallet) return pushToast('error', 'Wallet not unlocked');
    if (!isValidAddress(contractAddr)) return pushToast('error', 'Invalid contract address');
    if (!method) return pushToast('error', 'Method name required');
    if (!pin) return pushToast('error', 'PIN required');

    setCallRounds(0);
    panelLoading.show('Estimating call', 'Fetching the call work estimate…');
    try {
      const est = await measureCall(
        rpc,
        wallet.addr,
        '',
        contractAddr,
        method,
        buildParamsJson(args),
        parseAmountRaw(amount || '0'),
      );
      if (!est.ok) {
        if (est.code === 110 && callOu.trim()) {
          pushToast('warning', 'Call work estimate is unavailable, explicit OU was signed');
          setCallEstimate(null);
          setConfirmAction('call');
        } else {
          pushToast('error', `Call failed: ${est.error ?? 'Call work estimate is unavailable'}`);
        }
        return;
      }
      setCallEstimate(est.estimate);
      setConfirmAction('call');
    } catch (e) {
      pushToast('error', `Call failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const handleDeploy = async () => {
    setConfirmAction(null);
    if (!rpc) return pushToast('error', 'RPC not initialized');
    if (!pin) return pushToast('error', 'PIN required');
    if (!source.trim()) return pushToast('error', 'Source is empty');

    panelLoading.show(
      'Deploying contract',
      'Compiling AML source and submitting the deploy transaction…',
    );
    try {
      // Step 1: compile on RPC node
      const compile = await rpc.compileAml(source);
      if (!compile.ok || !compile.result) {
        throw new Error(`Compile failed: ${compile.error}`);
      }
      const bytecode = compile.result.bytecode;

      // Step 2: build & sign program_deploy tx
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      const fee = deployFeeRaw;
      const encryptedData = JSON.stringify({ bytecode });

      const tx = signTransaction({
        secretKey: wallet.sk,
        publicKeyB64: wallet.pubB64,
        fields: {
          from: wallet.addr,
          to: wallet.addr,
          amount: '0',
          nonce,
          ou: fee,
          timestamp: nowTs(),
          op_type: 'program_deploy',
          encrypted_data: encryptedData,
        },
      });

      const submit = await rpc.submitTx(JSON.parse(buildTxJson(tx)));
      if (!submit.ok || !submit.result) throw new Error(`Submit failed: ${submit.error}`);

      setResult(tx.hash);
      pushToast('success', `Contract deployed (hash=${tx.hash.slice(0, 12)}...)`);
    } catch (e) {
      pushToast('error', `Deploy failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const handleCall = async () => {
    setConfirmAction(null);
    if (!rpc || !wallet) return pushToast('error', 'RPC or wallet unavailable');
    if (!isValidAddress(contractAddr)) return pushToast('error', 'Invalid contract address');
    if (!method) return pushToast('error', 'Method name required');
    if (!pin) return pushToast('error', 'PIN required');

    panelLoading.show('Calling contract', 'Estimating call work and signing…');
    try {
      let argsObj: unknown = undefined;
      try {
        argsObj = args.trim() ? JSON.parse(args) : undefined;
      } catch {
        throw new Error('Args must be valid JSON');
      }
      const amountRaw = parseAmountRaw(amount || '0');
      const paramsJson = buildParamsJson(args);
      const explicitOu = callOu.trim();
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      const encryptedData = JSON.stringify({ method, args: argsObj });

      // 1. Fresh estimate before signing (the chain may have moved since the
      // dialog was shown). The estimate shown in the dialog (callEstimate) is
      // the "previous" round for the gate.
      const est = await measureCall(
        rpc,
        wallet.addr,
        '',
        contractAddr,
        method,
        paramsJson,
        amountRaw,
      );
      const estimate = est.ok ? est.estimate : undefined;
      if (!est.ok) {
        if (est.code === 110 && explicitOu) {
          pushToast('warning', 'Call work estimate is unavailable, explicit OU was signed');
        } else {
          throw new Error(est.error ?? 'Call work estimate is unavailable');
        }
      }

      // 2. Gate. 'below'/'invalid' abort; 'increase' re-fetches and re-opens
      // the dialog with the new default (max 2 rounds); 'accept' signs.
      if (estimate) {
        const gate = decideCallFee(
          estimate.ou_needed,
          estimate.parent_root,
          callEstimate ? callEstimate.parent_root : '',
          callEstimate ? callEstimate.ou_needed : '',
          explicitOu,
        );
        if (gate.state === 'below') {
          throw new Error(
            `selected ${explicitOu} OU is below ou_needed ${estimate.ou_needed} OU, the transaction was not sent`,
          );
        }
        if (gate.state === 'invalid') {
          throw new Error('Invalid confirmed call fee or estimate');
        }
        if (gate.state === 'increase') {
          if (callRounds >= 2) throw new Error('Invalid confirmed call fee or estimate');
          panelLoading.show('Estimating call', 'Call work changed, re-fetching the estimate…');
          const re = await measureCall(
            rpc,
            wallet.addr,
            '',
            contractAddr,
            method,
            paramsJson,
            amountRaw,
          );
          if (!re.ok) throw new Error(re.error ?? 'Call work estimate is unavailable');
          setCallEstimate(re.estimate);
          setCallRounds((n) => n + 1);
          setConfirmAction('call');
          return; // the finally block hides the loading modal
        }
      }

      // 3. Fee: explicit OU wins; empty field falls back to the fresh
      // estimate's ou_needed (withDefault semantics).
      const fee = estimate ? withDefault(explicitOu, estimate) : explicitOu || callFeeRaw;

      // 4. Sign. Thread SignOptions when settings carry a non-empty chain id;
      // resolve errors surface to the user — no silent fallback.
      let signOpts: Parameters<typeof signTransaction>[1] | undefined;
      const s = (settings ?? {}) as { chainId?: string; signingDomain?: string };
      const chainId = (s.chainId ?? '').trim();
      if (chainId !== '') {
        const ctx = await resolveSigningContext(
          { chainId, signingDomain: (s.signingDomain ?? '').trim() || chainId },
          rpc,
        );
        signOpts = { profile: ctx.profile, runtime: ctx.runtime, format: ctx.format };
      }

      const tx = signTransaction(
        {
          secretKey: wallet.sk,
          publicKeyB64: wallet.pubB64,
          fields: {
            from: wallet.addr,
            to: contractAddr,
            amount: amountRaw,
            nonce,
            ou: fee,
            timestamp: nowTs(),
            op_type: 'program_call',
            encrypted_data: encryptedData,
          },
        },
        signOpts,
      );

      const submit = await rpc.submitTx(JSON.parse(buildTxJson(tx)));
      if (!submit.ok || !submit.result) throw new Error(`Submit failed: ${submit.error}`);

      setResult(tx.hash);
      setCallEstimate(null);
      setCallRounds(0);
      pushToast('success', `Contract called (hash=${tx.hash.slice(0, 12)}...)`);
    } catch (e) {
      pushToast('error', `Call failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  };

  const addrInvalid = Boolean(contractAddr.trim()) && !isValidAddress(contractAddr.trim());

  return (
    <div className="page">
      <PageHead
        icon="file-text"
        title="Smart Contracts (AML)"
        sub="Compile and deploy an AML contract, or call a method on one that is already on-chain."
      />

      <div className="card">
        {/* Real buttons, not clickable divs: these switch the whole form, and a
            keyboard user could not reach them before. */}
        <div className="tab-bar" role="tablist" aria-label="Contract action">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'deploy'}
            className={`tab ${tab === 'deploy' ? 'active' : ''}`}
            onClick={() => setTab('deploy')}
          >
            <Icon name="rocket" size={16} /> Deploy
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'call'}
            className={`tab ${tab === 'call' ? 'active' : ''}`}
            onClick={() => setTab('call')}
          >
            <Icon name="send" size={16} /> Call
          </button>
        </div>

        {tab === 'deploy' ? (
          <>
            <div className="form-row">
              <label htmlFor="source">AML Source Code</label>
              <textarea
                id="source"
                className="mono"
                rows={12}
                value={source}
                onChange={(e) => setSource(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div className="form-row">
              <label htmlFor="deploy-ou">Gas Fee (OU) — optional custom override</label>
              <input
                id="deploy-ou"
                className="mono"
                value={deployOu}
                onChange={(e) => setDeployOu(e.target.value.replace(/[^\d]/g, ''))}
                placeholder={recommendedOu('program_deploy', 0n)}
                inputMode="numeric"
              />
              <div className="field-note">
                {deployOu.trim()
                  ? `Custom: ${deployFeeRaw} raw ≈ ${formatAmount(deployFeeRaw)} OCT`
                  : `Default: ${recommendedOu('program_deploy', 0n)} raw ≈ ${formatAmount(
                      recommendedOu('program_deploy', 0n),
                    )} OCT`}
              </div>
            </div>
            <div className="form-row">
              <label htmlFor="pin">PIN</label>
              <input
                id="pin"
                type="password"
                className="mono"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
              />
            </div>
            <div className="form-actions">
              <button className="primary" onClick={requestDeploy} disabled={!source || !pin}>
                <Icon name="rocket" size={18} /> Compile &amp; Deploy
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="form-row">
              <label htmlFor="addr">Contract Address</label>
              <div className="input-row">
                <input
                  id="addr"
                  className="mono"
                  value={contractAddr}
                  onChange={(e) => {
                    setContractAddr(e.target.value);
                    setMethodList([]);
                  }}
                  placeholder="oct..."
                  aria-invalid={addrInvalid}
                  data-invalid={addrInvalid ? 'true' : undefined}
                />
                <button
                  type="button"
                  className="ghost"
                  onClick={fetchMethods}
                  disabled={!isValidAddress(contractAddr) || loadingMethods}
                  title="Fetch callable methods from the contract ABI"
                >
                  {loadingMethods ? (
                    <>
                      <Icon name="loader" size={16} className="icon-spin" /> Fetch methods
                    </>
                  ) : (
                    <>
                      <Icon name="download" size={16} /> Fetch methods
                    </>
                  )}
                </button>
              </div>
            </div>
            <div className="form-row">
              <label htmlFor="method">Method Name</label>
              {methodList.length > 0 ? (
                <select
                  id="method"
                  className="mono"
                  value={methodList.includes(method) ? method : '__custom__'}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') setMethod('');
                    else setMethod(e.target.value);
                  }}
                >
                  {methodList.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value="__custom__">Custom…</option>
                </select>
              ) : (
                <input
                  id="method"
                  className="mono"
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                  placeholder="transfer"
                />
              )}
              {methodList.length > 0 && !methodList.includes(method) && (
                <input
                  className="mono spaced-top"
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                  placeholder="Enter custom method name"
                  aria-label="Custom method name"
                />
              )}
            </div>
            <div className="form-row">
              <label htmlFor="args">Arguments (JSON)</label>
              <textarea
                id="args"
                className="mono"
                rows={4}
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div className="form-row">
              <label htmlFor="amt">Amount (OCT, sent with call)</label>
              <input
                id="amt"
                className="mono"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0"
                inputMode="decimal"
              />
            </div>
            <div className="form-row">
              <label htmlFor="call-ou">Gas Fee (OU) — optional custom override</label>
              <input
                id="call-ou"
                className="mono"
                value={callOu}
                onChange={(e) => setCallOu(e.target.value.replace(/[^\d]/g, ''))}
                placeholder={recommendedOu('program_call', 0n)}
                inputMode="numeric"
              />
              <div className="field-note">
                {callOu.trim()
                  ? `Custom: ${callFeeRaw} raw ≈ ${formatAmount(callFeeRaw)} OCT`
                  : `Default: ${recommendedOu('program_call', 0n)} raw ≈ ${formatAmount(
                      recommendedOu('program_call', 0n),
                    )} OCT`}
              </div>
            </div>
            <div className="form-row">
              <label htmlFor="pin2">PIN</label>
              <input
                id="pin2"
                type="password"
                className="mono"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
              />
            </div>
            <div className="form-actions">
              <button
                className="primary"
                onClick={requestCall}
                disabled={!contractAddr || !method || !pin}
              >
                <Icon name="signature" size={18} /> Sign &amp; Call
              </button>
            </div>
          </>
        )}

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
        open={confirmAction === 'deploy'}
        icon="file-text"
        title="Confirm Contract Deploy"
        message="Deploying a contract compiles and broadcasts it to the network and incurs a network fee. This action cannot be undone."
        confirmLabel="Compile & Deploy"
        cancelLabel="Cancel"
        onConfirm={handleDeploy}
        onCancel={() => setConfirmAction(null)}
        details={[
          `Action:  Deploy contract`,
          `Fee:     ${formatAmount(deployFee)} OCT`,
          `Source:  ${source.length} chars`,
        ].join('\n')}
      />

      <ConfirmDialog
        open={confirmAction === 'call'}
        icon="file-text"
        title="Confirm Contract Call"
        message="Calling a contract broadcasts a transaction and incurs a network fee, plus any amount you attach. This action cannot be undone."
        confirmLabel="Sign & Call"
        cancelLabel="Cancel"
        onConfirm={handleCall}
        onCancel={() => setConfirmAction(null)}
        details={
          [
            `Contract: ${contractAddr}`,
            `Method:   ${method}`,
            `Amount:   ${amount || '0'} OCT`,
            `Fee:      ${formatAmount(callFee)} OCT`,
          ].join('\n') +
          (callEstimate ? terms(callEstimate, callOu.trim() || callEstimate.ou_needed) : '')
        }
      />
      <ProcessingModal
        open={panelLoading.loading}
        title={panelLoading.title}
        message={panelLoading.message}
        dismissible
        onClose={panelLoading.hide}
      />
    </div>
  );
}
