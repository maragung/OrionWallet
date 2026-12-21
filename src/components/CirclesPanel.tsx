import { useEffect, useState, type ChangeEvent } from 'react';
import { useWalletStore } from '../store/wallet-store';
import { PanelSkeleton } from './PanelSkeleton';
import { ProcessingModal } from './ProcessingModal';
import { usePanelLoading } from '../hooks/usePanelLoading';
import { JsonTreeView } from './JsonTreeView';
import { PageHead } from './PageHead';
import { Icon } from './icons/Icon';
import { ConfirmDialog } from './ConfirmDialog';
import { copyText } from '../utils/clipboard';
import { signTransaction, buildTxJson, nowTs } from '../tx/builder';
import { resolveSigningOptionsFromRpc } from '../stealth/v5';
import { fetchNextNonce } from '../api/nonce';
import { base64Encode } from '../crypto/base64';
import {
  deployPayload,
  deployResourceMode,
  defaultResourceMode,
  deriveCircleId,
  validCircleId,
  amlOu,
  wasmOu,
  assertUnderOuLimit,
  paymentTerms,
  metadataOu,
  octFormat,
  METADATA_OU_FALLBACKS,
} from '../tx/circle';
import type { CirclePrivacyClass, CircleResourceMode, DeployBody } from '../tx/circle';

interface CircleInfo {
  id: string;
  addr: string;
  type: string;
  created_at: number;
  program?: unknown;
}

interface CircleProgramInfo {
  id: string;
  privacy_class?: string;
  resource_mode?: string;
  runtime?: string;
  owner?: string;
  ownership_status?: string;
  [key: string]: unknown;
}

interface DeployReview {
  body: DeployBody;
  bodyJson: string;
  circleId: string;
  nonce: number;
  fee: string;
  laneMin: number;
  programOu: number | null;
  kind: 'none' | 'aml' | 'wasm';
  terms: string;
}

interface ProgramReview {
  circleId: string;
  codeB64: string;
  fee: string;
  laneMin: number;
  programOu: number;
  terms: string;
}

interface DeployedCircle {
  id: string;
  hash: string;
  at: number;
}

// ---------------------------------------------------------------------------
// Module-level pure helpers (no React)
// ---------------------------------------------------------------------------

const FINAL_TX_STATUSES = new Set([
  'confirmed',
  'rejected',
  'dropped',
  'replaced',
  'unaccepted',
  'discarded',
]);

const HEX_RE = /^[0-9a-fA-F]+$/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localStorageKey(addr: string): string {
  return `orion.circles.${addr}`;
}

function loadDeployed(addr: string): DeployedCircle[] {
  try {
    const raw = localStorage.getItem(localStorageKey(addr));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is DeployedCircle =>
        !!e && typeof (e as DeployedCircle).id === 'string' && (e as DeployedCircle).id !== '',
    );
  } catch {
    return [];
  }
}

function persistDeployed(addr: string, entry: DeployedCircle): void {
  const list = loadDeployed(addr);
  if (list.some((e) => e.id === entry.id)) return;
  list.push(entry);
  try {
    localStorage.setItem(localStorageKey(addr), JSON.stringify(list));
  } catch {
    // Quota/private-mode failures must not break the deploy flow.
  }
}

function hexDecode(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Decode the OCPG program envelope: hex when it looks like hex, else base64. */
function decodeEnvelopeBytes(spec: unknown): Uint8Array {
  if (typeof spec !== 'string' || !spec) return new Uint8Array(0);
  if (spec.length % 2 === 0 && HEX_RE.test(spec)) {
    try {
      return hexDecode(spec);
    } catch {
      return new Uint8Array(0);
    }
  }
  return new Uint8Array(0);
}

/** deploy_payload may be a bare b64 string or an object carrying code_b64. */
function extractCodeB64(dp: unknown): string | null {
  if (typeof dp === 'string' && dp) return dp;
  if (dp && typeof dp === 'object') {
    const c = (dp as { code_b64?: unknown }).code_b64;
    if (typeof c === 'string' && c) return c;
  }
  return null;
}

function readRecommended(result: unknown): number | null {
  if (typeof result === 'number' && Number.isFinite(result)) return result;
  if (result && typeof result === 'object') {
    const o = result as Record<string, unknown>;
    for (const key of ['recommended', 'fast']) {
      const v = o[key];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
    }
  }
  return null;
}

function pickStatus(result: unknown): string | null {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const o = result as Record<string, unknown>;
    for (const key of ['status', 'state']) {
      const v = o[key];
      if (typeof v === 'string' && v) return v;
    }
  }
  return null;
}

function pickCircleId(result: unknown): string | null {
  if (result && typeof result === 'object') {
    const o = result as Record<string, unknown>;
    for (const key of ['circle_id', 'id']) {
      const v = o[key];
      if (typeof v === 'string' && v) return v;
    }
  }
  return null;
}

async function readWasmFile(file: File): Promise<{ name: string; b64: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d
  ) {
    throw new Error('the file is not a wasm module');
  }
  return { name: file.name, b64: base64Encode(bytes) };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function CirclesPanel() {
  const { wallet, rpc, pushToast } = useWalletStore();
  const [tab, setTab] = useState<'mine' | 'deploy' | 'program'>('mine');
  const [circles, setCircles] = useState<CircleInfo[]>([]);
  const [selectedCircle, setSelectedCircle] = useState<CircleInfo | null>(null);
  const panelLoading = usePanelLoading();
  const { run, isMounted } = panelLoading;
  const loading = panelLoading.loading;

  // --- Deploy wizard state ---
  const [privacy, setPrivacy] = useState<CirclePrivacyClass>('public');
  const [resource, setResource] = useState<CircleResourceMode>(defaultResourceMode('public'));
  const [kind, setKind] = useState<'none' | 'aml' | 'wasm'>('none');
  const [amlSource, setAmlSource] = useState('');
  const [wasmFile, setWasmFile] = useState<{ name: string; b64: string } | null>(null);
  const [deployStep, setDeployStep] = useState<'configure' | 'review' | 'done'>('configure');
  const [deployReview, setDeployReview] = useState<DeployReview | null>(null);
  const [confirmDeployOpen, setConfirmDeployOpen] = useState(false);
  const [deployDone, setDeployDone] = useState<{
    circleId: string;
    hash: string;
    status: string;
  } | null>(null);

  // --- Program tab state ---
  const [circleIdInput, setCircleIdInput] = useState('');
  const [circleInfo, setCircleInfo] = useState<CircleProgramInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [programAml, setProgramAml] = useState('');
  const [programWasm, setProgramWasm] = useState<{ name: string; b64: string } | null>(null);
  const [programReview, setProgramReview] = useState<ProgramReview | null>(null);
  const [confirmProgramOpen, setConfirmProgramOpen] = useState(false);
  const [programDone, setProgramDone] = useState<{ hash: string; status: string } | null>(null);

  const refresh = async () => {
    if (!wallet || !rpc) return;
    await run(
      'Fetching circles',
      async () => {
        // Try to get circles info for this address
        const r = await rpc.rpcCall<CircleInfo[]>('octra_circleInfo', [wallet.addr]);
        if (!isMounted()) return;
        if (r.ok && r.result) {
          const list = Array.isArray(r.result) ? r.result : [];
          // There is no list-RPC for "circles deployed by this wallet", so the
          // locally persisted ids are merged in (deduped by id).
          const known = new Set(list.map((c) => c.id));
          const stored = loadDeployed(wallet.addr)
            .filter((s) => !known.has(s.id))
            .map<CircleInfo>((s) => ({
              id: s.id,
              addr: wallet.addr,
              type: 'deployed',
              created_at: Math.floor(s.at / 1000),
            }));
          setCircles([...list, ...stored]);
        } else if (!r.ok) {
          const errLower = (r.error ?? '').toLowerCase();
          // "not found" means no circles for this address — treat as empty, not an error.
          if (!errLower.includes('not found') && r.status !== 404) {
            pushToast('error', `Failed to fetch circles: ${r.error ?? 'unknown'}`);
          }
        }
      },
      'Reading encrypted on-chain objects…',
    );
  };

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, rpc]);

  if (!wallet) return <PanelSkeleton title="Circles" rows={2} />;

  // -------------------------------------------------------------------------
  // Shared RPC helpers
  // -------------------------------------------------------------------------

  /** Lane minimum for an op: max(node recommended, spec fallback). */
  async function fetchLaneMin(op: 'deploy_circle' | 'circle_program_update'): Promise<number> {
    const r = await rpc!.rpcCall<unknown>('octra_recommendedFee', [op]);
    const rec = r.ok ? readRecommended(r.result) : null;
    const merged = metadataOu(
      rec === null ? null : { recommended: String(rec) },
      METADATA_OU_FALLBACKS[op] ?? '10000',
    );
    return Number(merged);
  }

  /** Compile AML with program:true — returns {code_b64, envelope}. */
  async function compileAmlProgram(
    source: string,
  ): Promise<{ codeB64: string; envelope: Uint8Array }> {
    const r = await rpc!.rpcCall<{ deploy_payload?: unknown; program_envelope?: unknown }>(
      'octra_compileAml',
      [{ source, program: true }],
    );
    if (!r.ok || !r.result) {
      throw new Error(`Compile failed: ${r.error ?? 'unknown'}`);
    }
    const codeB64 = extractCodeB64(r.result.deploy_payload);
    if (!codeB64) throw new Error('the compiler returned no program package');
    return { codeB64, envelope: decodeEnvelopeBytes(r.result.program_envelope) };
  }

  /** Poll octra_transaction every 3s for up to ~60s. Returns the final status. */
  async function pollTx(hash: string, onWait: () => void): Promise<string> {
    for (let i = 0; i < 20; i++) {
      if (i > 0) await sleep(3000);
      onWait();
      try {
        const r = await rpc!.rpcCall<unknown>('octra_transaction', [hash]);
        if (r.ok && r.result) {
          const s = pickStatus(r.result);
          if (s && FINAL_TX_STATUSES.has(s)) return s;
        }
      } catch {
        // Transient RPC failure — keep polling.
      }
    }
    return 'pending';
  }

  // -------------------------------------------------------------------------
  // Deploy wizard
  // -------------------------------------------------------------------------

  function onPrivacyChange(next: CirclePrivacyClass) {
    setPrivacy(next);
    // scoped/circle classes require sealed_read resources (deployResourceMode
    // coercion) — reflect it in the select immediately.
    if ((next === 'scoped' || next === 'circle') && resource === 'public_resources') {
      setResource('sealed_read');
    }
  }

  async function onPickWasmFile(
    e: ChangeEvent<HTMLInputElement>,
    set: (w: { name: string; b64: string } | null) => void,
  ) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      set(await readWasmFile(file));
    } catch (err) {
      set(null);
      pushToast('error', (err as Error).message);
    }
  }

  async function onPickAmlFile(e: ChangeEvent<HTMLInputElement>, set: (s: string) => void) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      set(await file.text());
    } catch (err) {
      pushToast('error', `Could not read file: ${(err as Error).message}`);
    }
  }

  async function runDeployCheck() {
    if (!rpc || !wallet) return pushToast('error', 'RPC not initialized');
    const effectiveMode = deployResourceMode(privacy, resource);
    if (kind === 'aml' && !amlSource.trim()) return pushToast('error', 'AML source is empty');
    if (kind === 'wasm' && !wasmFile) return pushToast('error', 'Select a wasm file first');

    panelLoading.show('Checking deploy', 'Fetching the fee lane and compiling…');
    try {
      const laneMin = await fetchLaneMin('deploy_circle');
      let codeB64: string | null = null;
      let programOu: number | null = null;

      if (kind === 'aml') {
        const compiled = await compileAmlProgram(amlSource);
        codeB64 = compiled.codeB64;
        programOu = amlOu(laneMin, codeB64.length, amlSource.length, compiled.envelope);
      } else if (kind === 'wasm') {
        if (!wasmFile) throw new Error('Select a wasm file first');
        codeB64 = wasmFile.b64;
        programOu = wasmOu(laneMin, codeB64.length);
      }

      const fee = programOu === null ? laneMin : programOu;
      assertUnderOuLimit(fee);

      const body = deployPayload(privacy, effectiveMode, { codeB64 });
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      const bodyJson = JSON.stringify(body);
      const circleId = deriveCircleId(wallet.addr, nonce, bodyJson);

      setDeployReview({
        body,
        bodyJson,
        circleId,
        nonce,
        fee: String(fee),
        laneMin,
        programOu,
        kind,
        terms: paymentTerms(String(fee)),
      });
      setDeployDone(null);
      setDeployStep('review');
    } catch (e) {
      pushToast('error', `Deploy check failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  }

  async function confirmDeploy() {
    setConfirmDeployOpen(false);
    if (!rpc || !wallet || !deployReview) return;
    panelLoading.show('Deploying circle', 'Signing and broadcasting the deploy transaction…');
    try {
      const rv = deployReview;
      // Signing context (spec A): resolve the node's signing profile when
      // wallet settings carry a chain id; absent settings sign the legacy way.
      const options = await resolveSigningOptionsFromRpc(rpc);
      const tx = signTransaction(
        {
          secretKey: wallet.sk,
          publicKeyB64: wallet.pubB64,
          fields: {
            from: wallet.addr,
            to: rv.circleId,
            amount: '0',
            nonce: rv.nonce,
            ou: rv.fee,
            timestamp: nowTs(),
            op_type: 'deploy_circle',
            message: rv.bodyJson,
          },
        },
        options,
      );
      const submit = await rpc.submitTx(JSON.parse(buildTxJson(tx)));
      if (!submit.ok || !submit.result) throw new Error(`Submit failed: ${submit.error}`);

      const returned = pickCircleId(submit.result);
      let finalId = rv.circleId;
      if (returned) {
        if (!validCircleId(returned)) throw new Error('circle deploy returned invalid id');
        finalId = returned;
      }

      const status = await pollTx(tx.hash, () =>
        panelLoading.show('Deploying circle', 'waiting for confirmation'),
      );

      persistDeployed(wallet.addr, { id: finalId, hash: tx.hash, at: Date.now() });
      setCircles((prev) =>
        prev.some((c) => c.id === finalId)
          ? prev
          : [
              ...prev,
              {
                id: finalId,
                addr: wallet.addr,
                type: 'deployed',
                created_at: Math.floor(Date.now() / 1000),
              },
            ],
      );
      setDeployDone({ circleId: finalId, hash: tx.hash, status });
      setDeployStep('done');

      if (status === 'confirmed') {
        pushToast('success', `Circle deployed (${finalId.slice(0, 14)}…)`);
      } else if (status === 'pending') {
        pushToast('warning', 'not confirmed yet, check the transaction later');
      } else {
        pushToast('warning', `Transaction ${status}`);
      }
    } catch (e) {
      pushToast('error', `Deploy failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  }

  function resetDeploy() {
    setDeployStep('configure');
    setDeployReview(null);
    setDeployDone(null);
  }

  // -------------------------------------------------------------------------
  // Program (upgrade) tab
  // -------------------------------------------------------------------------

  async function fetchCircleInfo() {
    if (!rpc) return pushToast('error', 'RPC not initialized');
    const id = circleIdInput.trim();
    if (!validCircleId(id))
      return pushToast('error', 'Invalid circle id (expected oct + 44 base58 chars)');
    setLoadingInfo(true);
    setCircleInfo(null);
    try {
      const r = await rpc.rpcCall<CircleProgramInfo>('octra_circleInfo', [id]);
      if (!r.ok || !r.result) {
        pushToast('warning', `Circle info: ${r.error ?? 'not found'}`);
        return;
      }
      setCircleInfo(r.result);
    } catch (e) {
      pushToast('error', `Fetch circle info failed: ${(e as Error).message}`);
    } finally {
      setLoadingInfo(false);
    }
  }

  /** Owner-only gate: 'this wallet <addr> is not the owner of this circle, only <owner> can <action>'. */
  function ownerGate(action: string): string | null {
    if (!circleInfo || !wallet) return null;
    const owner = circleInfo.owner ?? '';
    if (owner && owner !== wallet.addr) {
      return `this wallet ${wallet.addr} is not the owner of this circle, only ${owner} can ${action}`;
    }
    return null;
  }

  async function runProgramCheck() {
    if (!rpc || !wallet) return pushToast('error', 'RPC not initialized');
    const id = circleIdInput.trim();
    if (!validCircleId(id)) return pushToast('error', 'Invalid circle id');
    const gate = ownerGate('update its program');
    if (gate) return pushToast('error', gate);
    const runtime = circleInfo?.runtime ?? 'octb';
    if (runtime === 'octb' && !programAml.trim()) {
      return pushToast('error', 'AML source is empty');
    }
    if (runtime !== 'octb' && !programWasm) {
      return pushToast('error', 'Select a .wasm file first');
    }

    panelLoading.show('Checking program update', 'Fetching the fee lane…');
    try {
      const laneMin = await fetchLaneMin('circle_program_update');
      let programOu: number;
      let codeB64: string;
      if (runtime === 'octb') {
        const compiled = await compileAmlProgram(programAml);
        codeB64 = compiled.codeB64;
        programOu = amlOu(laneMin, codeB64.length, programAml.length, compiled.envelope);
      } else {
        if (!programWasm) throw new Error('Select a .wasm file first');
        codeB64 = programWasm.b64;
        programOu = wasmOu(laneMin, codeB64.length);
      }
      assertUnderOuLimit(programOu);

      setProgramReview({
        circleId: id,
        codeB64,
        fee: String(programOu),
        laneMin,
        programOu,
        terms: paymentTerms(String(programOu)),
      });
      setProgramDone(null);
      setConfirmProgramOpen(true);
    } catch (e) {
      pushToast('error', `Program check failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  }

  async function confirmProgram() {
    setConfirmProgramOpen(false);
    if (!rpc || !wallet || !programReview) return;
    panelLoading.show('Updating circle program', 'Signing and broadcasting…');
    try {
      const nonce = await fetchNextNonce(rpc, wallet.addr);
      const message = JSON.stringify({ code_b64: programReview.codeB64 });
      // Signing context (spec A): same profile resolution as the deploy path.
      const options = await resolveSigningOptionsFromRpc(rpc);
      const tx = signTransaction(
        {
          secretKey: wallet.sk,
          publicKeyB64: wallet.pubB64,
          fields: {
            from: wallet.addr,
            to: programReview.circleId,
            amount: '0',
            nonce,
            ou: programReview.fee,
            timestamp: nowTs(),
            op_type: 'circle_program_update',
            message,
          },
        },
        options,
      );
      const submit = await rpc.submitTx(JSON.parse(buildTxJson(tx)));
      if (!submit.ok || !submit.result) throw new Error(`Submit failed: ${submit.error}`);

      const status = await pollTx(tx.hash, () =>
        panelLoading.show('Updating circle program', 'waiting for confirmation'),
      );
      setProgramDone({ hash: tx.hash, status });
      if (status === 'confirmed') {
        pushToast('success', 'Circle program updated');
      } else if (status === 'pending') {
        pushToast('warning', 'not confirmed yet, check the transaction later');
      } else {
        pushToast('warning', `Transaction ${status}`);
      }
    } catch (e) {
      pushToast('error', `Program update failed: ${(e as Error).message}`);
    } finally {
      panelLoading.hide();
    }
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const wasmAccept = '.wasm';
  const amlAccept = '.aml,.txt';
  const deployFeeLabel = deployReview
    ? `${deployReview.fee} ou ≈ ${octFormat(deployReview.fee)} OCT`
    : '—';

  return (
    <div className="page">
      <PageHead
        icon="circle-dot"
        title="Circles"
        sub="Encrypted on-chain objects backed by homomorphic encryption."
        actions={
          <button className="ghost" onClick={refresh} disabled={loading}>
            <Icon
              name={loading ? 'loader' : 'refresh'}
              size={16}
              className={loading ? 'icon-spin' : undefined}
            />{' '}
            Refresh
          </button>
        }
      />

      <div className="card">
        <div className="info-box spaced">
          <Icon name="info" size={18} />
          <div className="info-box-body">
            <strong>What are Circles?</strong>
            <span>
              Circles are encrypted on-chain objects/assets backed by HFHE (Homomorphic Encryption).
              They enable private state, sealed slots, key-grant access control, and cross-circle
              relays.
            </span>
          </div>
        </div>

        <div className="info-box warn spaced">
          <Icon name="alert-triangle" size={18} />
          <div className="info-box-body">Requires PVAC WASM for full functionality</div>
        </div>

        <div className="tab-bar" role="tablist" aria-label="Circles action">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'mine'}
            className={`tab ${tab === 'mine' ? 'active' : ''}`}
            onClick={() => setTab('mine')}
          >
            <Icon name="circle-dot" size={16} /> My Circles
          </button>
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
            aria-selected={tab === 'program'}
            className={`tab ${tab === 'program' ? 'active' : ''}`}
            onClick={() => setTab('program')}
          >
            <Icon name="file-text" size={16} /> Program
          </button>
        </div>

        {tab === 'mine' && (
          <>
            {circles.length === 0 ? (
              <div className="empty-state compact">
                <div className="icon">
                  <Icon name="circle-dot" size={28} />
                </div>
                <div className="title">{loading ? 'Loading circles…' : 'No circles yet'}</div>
                <div className="desc">
                  {loading
                    ? 'Reading encrypted on-chain objects for this address.'
                    : 'No circles deployed by this wallet.'}
                </div>
              </div>
            ) : (
              <>
                {/* Phones get rows, wider screens get the table. Both are rendered and
                    one is hidden per breakpoint, so there is no JS width to drift. */}
                <div className="list-rows list-only-phone">
                  {circles.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="list-row interactive"
                      onClick={() => setSelectedCircle(c)}
                    >
                      <div className="list-mark">
                        <Icon name="circle-dot" size={16} />
                      </div>
                      <div className="list-main">
                        <div className="list-line">
                          <span className="list-title mono">{c.id.slice(0, 16)}…</span>
                          <span className="tag">{c.type}</span>
                        </div>
                        <div className="list-sub">
                          {new Date(c.created_at * 1000).toLocaleString()}
                        </div>
                      </div>
                      <Icon name="chevron-right" size={16} />
                    </button>
                  ))}
                </div>

                <div className="table-scroll table-only-wide">
                  <table className="history-table">
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>Type</th>
                        <th>Created</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {circles.map((c) => (
                        <tr key={c.id}>
                          <td className="mono">{c.id.slice(0, 16)}…</td>
                          <td>
                            <span className="tag">{c.type}</span>
                          </td>
                          <td className="mono muted">
                            {new Date(c.created_at * 1000).toLocaleString()}
                          </td>
                          <td>
                            <button
                              className="ghost btn-sm"
                              onClick={() => setSelectedCircle(c)}
                              aria-label={`View circle ${c.id.slice(0, 16)}`}
                            >
                              View <Icon name="chevron-right" size={14} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}

        {tab === 'deploy' && (
          <>
            {deployStep === 'configure' && (
              <>
                <div className="form-row">
                  <label htmlFor="privacy">Privacy class</label>
                  <select
                    id="privacy"
                    value={privacy}
                    onChange={(e) => onPrivacyChange(e.target.value as CirclePrivacyClass)}
                  >
                    <option value="public">public</option>
                    <option value="sealed">sealed</option>
                    <option value="scoped">scoped</option>
                    <option value="circle">circle</option>
                  </select>
                </div>
                <div className="form-row">
                  <label htmlFor="resource">Resource mode</label>
                  <select
                    id="resource"
                    value={deployResourceMode(privacy, resource)}
                    onChange={(e) => setResource(e.target.value as CircleResourceMode)}
                  >
                    <option value="public_resources">public_resources</option>
                    <option value="sealed_read">sealed_read</option>
                  </select>
                  <div className="field-note">
                    scoped and circle classes require sealed_read resources
                  </div>
                </div>
                <div className="form-row">
                  <label htmlFor="kind">Program kind</label>
                  <select
                    id="kind"
                    value={kind}
                    onChange={(e) => setKind(e.target.value as 'none' | 'aml' | 'wasm')}
                  >
                    <option value="none">none (no program)</option>
                    <option value="aml">aml (compiled on the node)</option>
                    <option value="wasm">wasm (uploaded file)</option>
                  </select>
                </div>
                {kind === 'aml' && (
                  <div className="form-row">
                    <label htmlFor="aml-source">AML Source</label>
                    <textarea
                      id="aml-source"
                      className="mono"
                      rows={10}
                      value={amlSource}
                      onChange={(e) => setAmlSource(e.target.value)}
                      spellCheck={false}
                      placeholder="contract Main { … }"
                    />
                    <div className="input-row spaced-top">
                      <input
                        type="file"
                        accept={amlAccept}
                        onChange={(e) => onPickAmlFile(e, setAmlSource)}
                        aria-label="Load AML source from file"
                      />
                    </div>
                  </div>
                )}
                {kind === 'wasm' && (
                  <div className="form-row">
                    <label htmlFor="wasm-file">Wasm file</label>
                    <input
                      id="wasm-file"
                      type="file"
                      accept={wasmAccept}
                      onChange={(e) => onPickWasmFile(e, setWasmFile)}
                    />
                    {wasmFile && (
                      <div className="field-note">
                        {wasmFile.name} — {wasmFile.b64.length} base64 chars
                      </div>
                    )}
                  </div>
                )}
                <div className="form-actions">
                  <button
                    className="primary"
                    onClick={runDeployCheck}
                    disabled={
                      loading ||
                      (kind === 'aml' && !amlSource.trim()) ||
                      (kind === 'wasm' && !wasmFile)
                    }
                  >
                    <Icon name="search" size={16} /> Check deploy
                  </button>
                </div>
              </>
            )}

            {deployStep === 'review' && deployReview && (
              <>
                <div className="form-row">
                  <div className="info-box">
                    <Icon name="check-circle" size={18} />
                    <div className="info-box-body">
                      <strong>Derived circle id</strong>
                      <div className="mono mono-line">{deployReview.circleId}</div>
                    </div>
                  </div>
                </div>
                <div className="form-row">
                  <div className="info-box">
                    <Icon name="info" size={18} />
                    <div className="info-box-body">
                      <strong>Deploy body</strong>
                      <div className="mono mono-line">{deployReview.bodyJson}</div>
                    </div>
                  </div>
                </div>
                <div className="form-row">
                  <div className="info-box">
                    <Icon name="wallet" size={18} />
                    <div className="info-box-body">
                      <strong>Fee</strong>
                      <div className="mono mono-line">{deployReview.terms}</div>
                      <div className="field-note">Lane minimum: {deployReview.laneMin} ou</div>
                    </div>
                  </div>
                </div>
                <div className="form-actions">
                  <button className="ghost" onClick={resetDeploy}>
                    <Icon name="arrow-left" size={16} /> Back
                  </button>
                  <button className="primary" onClick={() => setConfirmDeployOpen(true)}>
                    <Icon name="signature" size={16} /> Confirm deploy
                  </button>
                </div>
              </>
            )}

            {deployStep === 'done' && deployDone && (
              <div className="info-box ok spaced-top">
                <Icon name="check-circle" size={18} />
                <div className="info-box-body">
                  <strong className="ok-text">Circle deployed</strong>
                  <div className="mono mono-line">{deployDone.circleId}</div>
                  <div className="field-note">
                    Status: {deployDone.status} · tx {deployDone.hash.slice(0, 16)}…
                  </div>
                  <button
                    className="ghost btn-sm self-start"
                    onClick={() => {
                      copyText(deployDone.circleId);
                      pushToast('success', 'Circle id copied');
                    }}
                  >
                    <Icon name="copy" size={14} /> Copy circle id
                  </button>
                  <button className="ghost btn-sm self-start" onClick={resetDeploy}>
                    <Icon name="plus" size={14} /> Deploy another
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'program' && (
          <>
            <div className="form-row">
              <label htmlFor="circle-id">Circle id</label>
              <div className="input-row">
                <input
                  id="circle-id"
                  className="mono"
                  value={circleIdInput}
                  onChange={(e) => {
                    setCircleIdInput(e.target.value);
                    setCircleInfo(null);
                    setProgramDone(null);
                  }}
                  placeholder="oct…"
                  aria-invalid={
                    Boolean(circleIdInput.trim()) && !validCircleId(circleIdInput.trim())
                  }
                  data-invalid={
                    Boolean(circleIdInput.trim()) && !validCircleId(circleIdInput.trim())
                      ? 'true'
                      : undefined
                  }
                />
                <button
                  type="button"
                  className="ghost"
                  onClick={fetchCircleInfo}
                  disabled={!validCircleId(circleIdInput.trim()) || loadingInfo}
                >
                  {loadingInfo ? (
                    <>
                      <Icon name="loader" size={16} className="icon-spin" /> Fetching…
                    </>
                  ) : (
                    <>
                      <Icon name="download" size={16} /> Fetch info
                    </>
                  )}
                </button>
              </div>
              {Boolean(circleIdInput.trim()) && !validCircleId(circleIdInput.trim()) && (
                <div className="field-note">Invalid circle id (expected oct + 44 base58 chars)</div>
              )}
            </div>

            {circleInfo && (
              <>
                <div className="form-row">
                  <div className="info-box">
                    <Icon name="info" size={18} />
                    <div className="info-box-body">
                      <strong>Circle</strong>
                      <div className="mono mono-line">
                        class={circleInfo.privacy_class ?? '?'} · resources=
                        {circleInfo.resource_mode ?? '?'} · runtime={circleInfo.runtime ?? '?'} ·
                        owner={circleInfo.owner ?? '?'} · ownership=
                        {circleInfo.ownership_status ?? '?'}
                      </div>
                    </div>
                  </div>
                </div>
                {ownerGate('update its program') && (
                  <div className="info-box warn">
                    <Icon name="alert-triangle" size={18} />
                    <div className="info-box-body">{ownerGate('update its program')}</div>
                  </div>
                )}
                {(circleInfo.runtime ?? 'octb') === 'octb' ? (
                  <div className="form-row">
                    <label htmlFor="program-aml">AML program (octb runtime)</label>
                    <textarea
                      id="program-aml"
                      className="mono"
                      rows={10}
                      value={programAml}
                      onChange={(e) => setProgramAml(e.target.value)}
                      spellCheck={false}
                      placeholder="contract Main { … }"
                    />
                  </div>
                ) : (
                  <div className="form-row">
                    <label htmlFor="program-wasm">Wasm program (.wasm)</label>
                    <input
                      id="program-wasm"
                      type="file"
                      accept={wasmAccept}
                      onChange={(e) => onPickWasmFile(e, setProgramWasm)}
                    />
                    {programWasm && (
                      <div className="field-note">
                        {programWasm.name} — {programWasm.b64.length} base64 chars
                      </div>
                    )}
                  </div>
                )}
                <div className="form-actions">
                  <button
                    className="primary"
                    onClick={runProgramCheck}
                    disabled={loading || !circleInfo}
                  >
                    <Icon name="search" size={16} /> Check update
                  </button>
                </div>
              </>
            )}

            {programDone && (
              <div className="info-box ok spaced-top">
                <Icon name="check-circle" size={18} />
                <div className="info-box-body">
                  <strong className="ok-text">Program update sent</strong>
                  <div className="mono mono-line">{programDone.hash}</div>
                  <div className="field-note">Status: {programDone.status}</div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {selectedCircle && tab === 'mine' && (
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <Icon name="circle-dot" size={18} /> Circle Details:{' '}
              <span className="mono">{selectedCircle.id.slice(0, 16)}…</span>
            </div>
            <button
              className="icon-btn"
              onClick={() => setSelectedCircle(null)}
              aria-label="Close circle details"
              title="Close"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          {/* The tree, not a raw `<pre>`: a circle carries a nested program object,
              and the flat blob was unreadable past the first few keys. */}
          <JsonTreeView data={selectedCircle} />
        </div>
      )}

      <ConfirmDialog
        open={confirmDeployOpen}
        icon="rocket"
        title="Confirm Circle Deploy"
        message="Deploying a circle creates a new on-chain object and broadcasts a transaction. This action cannot be undone."
        confirmLabel="Deploy"
        cancelLabel="Cancel"
        onConfirm={confirmDeploy}
        onCancel={() => setConfirmDeployOpen(false)}
        details={[
          `Circle:  ${deployReview?.circleId ?? ''}`,
          `Privacy: ${deployReview?.body.privacy_class ?? ''} / ${deployReview?.body.resource_mode ?? ''}`,
          `Program: ${deployReview?.kind ?? 'none'}`,
          `Fee:     ${deployFeeLabel}`,
          '',
          deployReview?.terms ?? '',
        ].join('\n')}
      />

      <ConfirmDialog
        open={confirmProgramOpen}
        icon="file-text"
        title="Confirm Program Update"
        message="Updating the circle program replaces its on-chain program and broadcasts a transaction. This action cannot be undone."
        confirmLabel="Update program"
        cancelLabel="Cancel"
        onConfirm={confirmProgram}
        onCancel={() => setConfirmProgramOpen(false)}
        details={[
          `Circle: ${programReview?.circleId ?? ''}`,
          `Code:   ${programReview?.codeB64.length ?? 0} base64 chars`,
          `Fee:    ${programReview ? `${programReview.fee} ou ≈ ${octFormat(programReview.fee)} OCT` : ''}`,
          '',
          programReview?.terms ?? '',
        ].join('\n')}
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
