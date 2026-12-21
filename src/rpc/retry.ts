/**
 * RPC retry layer — port of lib/rpc_retry.hpp from the reference webcli
 * (a9a6ce6, Nov 2026).
 *
 * Classifies every failed transport attempt and decides whether it is safe to
 * repeat, with how much delay:
 *
 *   capacity  — node answered 429/503 with "capacity" in the message (may
 *               honour Retry-After), or an explicit capacity error
 *   network   — connect refused/reset, timeout, or gateway statuses
 *               (408/425/502/504/520-524)
 *   state     — HTTP 200 carrying JSON-RPC error -32012 ("committed state
 *               changed during read"): safe to repeat reads, never writes
 *               that might already be applied
 *
 * Backoff ladder is 0.25/0.5/1/2/4 s with ±20% jitter, capped by a 25 s
 * total window; a server Retry-After is honoured up to 5 s.
 */
import type { RpcResult } from './client';
export type { RpcResult };

/** Fault classes that may justify a retry. */
export type RpcFault = 'capacity' | 'network' | 'busy' | 'deadline' | 'state';

/** Backoff ladder in seconds (webcli rpc_pauses). */
export const RPC_PAUSES = [0.25, 0.5, 1, 2, 4] as const;

/** Total retry window in seconds (webcli rpc_retry_window). */
export const RPC_RETRY_WINDOW = 25;

/** Maximum honoured Retry-After in seconds (webcli rpc_retry_after_cap). */
export const RPC_RETRY_AFTER_CAP = 5;

/** ±spread applied to the base pause for jitter (webcli rpc_pause_spread). */
export const RPC_PAUSE_SPREAD = 0.2;

/** JSON-RPC error code the node uses for "committed state changed". */
export const RPC_STATE_CHANGED_CODE = -32012;

/**
 * Methods that MUTATE node state. A repeat is only safe when we are certain
 * the request never reached the node (unsent); otherwise a replay could
 * double-apply. Port of octra::rpc_write.
 */
const WRITE_METHODS: ReadonlySet<string> = new Set([
  'octra_submit',
  'octra_submitBatch',
  'staging_remove',
  'octra_registerPublicKey',
  'octra_registerPvacPubkey',
  'octra_privateTransfer',
  'octra_circleComputeSubmit',
  'contract_verify',
  'octra_programVerify',
  'contract_saveAbi',
  'octra_programSaveAbi',
]);

/** Whether a method mutates node state. */
export function rpcWrite(method: string): boolean {
  return WRITE_METHODS.has(method);
}

/** One classified transport attempt. */
export interface RpcStep {
  /** Fault class, or null when the reply is clean. */
  fault: RpcFault | null;
  /**
   * True when the request provably never reached the node (fetch threw before
   * any bytes were sent, or the connection could not be opened). Only then is
   * repeating a WRITE method safe.
   */
  unsent: boolean;
  /** Short status token for logs ("429", "timeout", "state_changed", ...). */
  status: string;
}

/** Parse a JSON-RPC error envelope out of a body, or null. */
function rpcReplyError(text: string): { code?: number; message?: string } | null {
  if (!text) return null;
  // Refuse absurdly large error bodies before parsing.
  if (text.length > 1_000_000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) return null;
  const err = (parsed as { error: unknown }).error;
  if (!err || typeof err !== 'object') return null;
  return err as { code?: number; message?: string };
}

/** Whether the body is a "committed state changed" error (code -32012). */
export function rpcStateChanged(text: string): boolean {
  const err = rpcReplyError(text);
  return typeof err?.code === 'number' && err.code === RPC_STATE_CHANGED_CODE;
}

/** Whether the body mentions "capacity" (case-insensitive) in its message. */
export function rpcCapacityMessage(text: string): boolean {
  const err = rpcReplyError(text);
  return typeof err?.message === 'string' && /capacity/i.test(err.message);
}

/** Gateway-style HTTP statuses that indicate a transient network fault. */
export function rpcGateway(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 502 ||
    status === 504 ||
    (status >= 520 && status <= 524)
  );
}

/**
 * Classify an attempt from a raw transport outcome.
 *
 * Mirrors octra::rpc_step, adapted to the browser fetch model: a thrown
 * TypeError means the request never left the browser (unsent), an
 * AbortError is a timeout, and any HTTP response was "answered".
 */
export function rpcStep(outcome: {
  threw: boolean;
  errorName?: string;
  status: number;
  body: string;
}): RpcStep {
  if (outcome.threw) {
    if (outcome.errorName === 'AbortError')
      return { fault: 'network', unsent: false, status: 'timeout' };
    // fetch throws TypeError for DNS/CSP/mixed-content/dead-socket: the
    // request may or may not have left the browser, but no reply came back,
    // so treat it as a reset (not provably unsent → conservative).
    return { fault: 'network', unsent: false, status: 'reset' };
  }
  const { status, body } = outcome;
  // An ANSWERED 403 means the node deliberately refuses this method: never
  // retried, and worded as unavailability rather than a transport fault. This
  // check precedes capacity/gateway so a 403 body mentioning "capacity" is
  // not misread as a queue-able 429.
  if (!outcome.threw && status === 403) {
    return { fault: null, unsent: true, status: '403' };
  }
  const capacity = rpcCapacityMessage(body);
  // 429 with a capacity message means the node saw but queued the request —
  // unsent for our purposes (it was not applied).
  if (status === 429 || status === 503) {
    return { fault: 'capacity', unsent: capacity && status === 429, status: String(status) };
  }
  if (rpcGateway(status)) return { fault: 'network', unsent: false, status: String(status) };
  if (capacity) return { fault: 'capacity', unsent: false, status: 'capacity' };
  if (status === 200 && rpcStateChanged(body)) {
    return { fault: 'state', unsent: false, status: 'state_changed' };
  }
  return { fault: null, unsent: false, status: '' };
}

/** Whether a classified step should be repeated for this method. */
export function rpcRepeat(step: RpcStep, write: boolean): boolean {
  return step.fault !== null && (!write || step.unsent);
}

/**
 * Compute the pause before the next attempt, in seconds.
 * Port of octra::rpc_pause: Retry-After (capped) wins over the ladder; the
 * result is spread by ±20% using `draw` (0..1).
 */
export function rpcPause(attempt: number, retryAfterSec: number | null, draw: number): number {
  const idx = Math.min(Math.max(attempt, 1), RPC_PAUSES.length) - 1;
  // A server Retry-After of 0 must not turn the pause into a hot loop:
  // clamp the honoured value between the ladder's smallest step and the cap.
  const base =
    retryAfterSec !== null
      ? Math.min(Math.max(retryAfterSec, RPC_PAUSES[0]!), RPC_RETRY_AFTER_CAP)
      : RPC_PAUSES[idx]!;
  const d = Math.min(Math.max(draw, 0), 1);
  return base * (1 + RPC_PAUSE_SPREAD * d);
}

/** Remaining budget within the retry window, in seconds. */
export function rpcWindow(elapsedSec: number): number {
  return Math.max(0, Math.min(RPC_RETRY_WINDOW, RPC_RETRY_WINDOW - elapsedSec));
}

/** Human condition per fault class (webcli rpc_condition). */
export function rpcCondition(fault: RpcFault): string {
  switch (fault) {
    case 'capacity':
      return 'rpc capacity reached';
    case 'busy':
      return 'wallet rpc slots busy';
    case 'deadline':
      return 'request deadline reached';
    case 'state':
      return 'committed state changed during read, retry';
    default:
      return 'network unreachable';
  }
}

/**
 * Terminal message for an answered HTTP 403 (webcli rpc_unavailable).
 * Quotes the node's own error.message when the body is a small, parseable
 * JSON-RPC error envelope — anything else stays silent, so a huge or
 * non-JSON 403 page never lands in a toast.
 */
export function rpcUnavailable(method: string, body: string): string {
  let out = `${method} is not available on this RPC (HTTP 403), choose another RPC in settings`;
  if (body && body.length <= 4096) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const err = (parsed as { error: unknown }).error;
      if (err && typeof err === 'object') {
        const msg = (err as { message?: unknown }).message;
        if (typeof msg === 'string' && msg) out += `, RPC reply: ${msg}`;
      }
    }
  }
  return out;
}

/** One retry log line: `event = rpc_retry method = ... attempt = ...`. */
export function rpcRetryLine(
  method: string,
  attempt: number,
  status: string,
  wait: number,
): string {
  return `event = rpc_retry method = ${method} attempt = ${attempt} status = ${status} wait = ${wait.toFixed(2)}`;
}

/** Parse a Retry-After header value (seconds form only; HTTP-dates ignored). */
export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Run `attempt()` under the retry policy.
 *
 * attempt() must resolve to either a clean RpcResult (throw nothing) or a
 * classified raw outcome (see rpcStep). The wrapper returns the final
 * RpcResult and a log of retries performed.
 *
 * The deadline is enforced across attempts: once the 25 s window is spent,
 * the last outcome is returned as a failure.
 */
export async function rpcWithRetry<T>(
  method: string,
  attempt: () => Promise<
    | { kind: 'result'; result: RpcResult<T> }
    | {
        kind: 'outcome';
        threw: boolean;
        errorName?: string;
        status: number;
        body: string;
        headers?: Headers;
        /** Original client-facing message (from a thrown fetch) — kept verbatim on terminal failure. */
        message?: string;
      }
  >,
  opts: { sleep?: (ms: number) => Promise<void>; random?: () => number; windowSec?: number } = {},
): Promise<{ result: RpcResult<T>; retries: string[] }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const windowSec = opts.windowSec ?? RPC_RETRY_WINDOW;
  const write = rpcWrite(method);
  const retries: string[] = [];

  const started = Date.now();
  let attemptNo = 0;

  // Attempt 0 is the initial call; retries are attempts 1..N.
  for (;;) {
    attemptNo += 1;
    const raw = await attempt();

    if (raw.kind === 'result') return { result: raw.result, retries };

    const headers = raw.headers;
    const retryAfter = parseRetryAfter(headers?.get('retry-after') ?? null);
    const step = rpcStep({
      threw: raw.threw,
      errorName: raw.errorName,
      status: raw.status,
      body: raw.body,
    });

    if (!rpcRepeat(step, write)) {
      // Terminal: prefer the caller's original message (which may carry the
      // endpoint-policy hint) over the generic condition wording. An answered
      // 403 is worded as method unavailability; a WRITE that provably never
      // left the browser says so explicitly (comma, webcli 0.07.00 wording).
      let message: string;
      if (step.status === '403') {
        message = rpcUnavailable(method, raw.body);
      } else if (raw.message) {
        message = raw.message;
      } else if (step.fault) {
        message = `${rpcCondition(step.fault)}: ${step.status}`;
      } else {
        message = `RPC failed: ${step.status || 'no reply'}`;
      }
      if (write && step.unsent) message += ', nothing was sent';
      const result: RpcResult<T> = { ok: false, status: raw.status, error: message };
      if (raw.body) result.body = raw.body;
      return { result, retries };
    }

    const elapsed = (Date.now() - started) / 1000;
    const wait = rpcPause(attemptNo, retryAfter, random());
    if (elapsed + wait > windowSec) {
      retries.push(
        `event = rpc_retry_stop method = ${method} attempt = ${attemptNo} status = ${step.status} reason = window_exhausted`,
      );
      return {
        result: {
          ok: false,
          status: raw.status,
          error: raw.message ?? `${rpcCondition(step.fault!)}: ${step.status}`,
        },
        retries,
      };
    }

    retries.push(rpcRetryLine(method, attemptNo, step.status, wait));
    await sleep(wait * 1000);
  }
}
