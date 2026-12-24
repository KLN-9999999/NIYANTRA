import { clock, nodeTransport, type Clock, type Transport } from './transport';

export type Usage = {
  model: string;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  audioSeconds?: number;
};

// Per-client ceilings, including retries. Account-wide limits still apply.
const limits = {
  'sarvam-105b': { perMinute: 60, totalMs: 90_000 },
  gemma4: { perMinute: 50, totalMs: 90_000 },
  'saaras:v4': { perMinute: 30, totalMs: 30 * 60_000 },
  'bulbul:v4-flash': { perMinute: 30, totalMs: 120_000 },
};
type Model = keyof typeof limits;

type Code = 'input' | 'limit' | 'busy' | 'rate_limit' | 'protocol' | 'network'
  | 'provider' | 'session_ended' | 'cancelled' | 'timeout';

// Never include a provider body, close reason, parser exception, caller's abort
// reason or lower-level error (which may contain headers) in an outward error.
export class Failure extends Error {
  constructor(readonly code: Code, readonly status?: number) {
    super(`Sarvam: ${code}${status ? ` (${status})` : ''}`);
    this.name = code === 'cancelled' ? 'AbortError' : code === 'timeout' ? 'TimeoutError' : 'SarvamError';
  }
}

export function check(ok: unknown, code: Code = 'protocol'): asserts ok {
  if (!ok) throw new Failure(code);
}

export function sanitized(error: unknown, fallback: Code = 'protocol'): Failure {
  return error instanceof Failure ? error : new Failure(fallback);
}

// Created only for unambiguous rejections and failures before a connection
// was established. Never replay an accepted stream or a microphone chunk.
class Retryable extends Failure {
  constructor(code: Code, status?: number, readonly retryAt = 0) {
    super(code, status);
  }
}

export function connectFailure(error: unknown): Failure {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const transient = ['ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT', 'ENETUNREACH', 'EPIPE'];
  return typeof code === 'string' && transient.includes(code)
    ? new Retryable('network') : new Failure('network');
}

export function rejection(status: number | undefined, retryAfter: string | undefined, now: number): Failure {
  if (!status || ![429, 500, 502, 503, 504].includes(status)) return new Failure('provider', status);
  const value = retryAfter?.trim() ?? '';
  const retryAt = /^\d+(?:\.\d+)?$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return new Retryable(status === 429 ? 'rate_limit' : 'provider', status, retryAt || 0);
}

export interface Operation {
  readonly transport: Transport;
  readonly headers: Record<string, string>;
  readonly signal: AbortSignal;
  readonly usage: Omit<Usage, 'model' | 'durationMs'>;
  now(): number;
  deadline(ms: number): void;
  guard(): void;
}

function pause(time: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const cancel = time.after(ms, finish);
    function finish() {
      cancel();
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

type Budget = { active: boolean; starts: number[]; retryAt: number };

export class Runtime {
  readonly #key: string;
  readonly #budgets = new Map<Model, Budget>();

  constructor(
    key: string,
    private readonly onUsage?: (usage: Usage) => void,
    private readonly transport = nodeTransport,
    private readonly time = clock,
  ) {
    check(!('type' in process) || process.type === 'browser', 'input');
    check(typeof key === 'string' && /^[!-~]{1,1024}$/.test(key), 'input');
    this.#key = key;
  }

  async run<T>(model: Model, parent: AbortSignal, work: (op: Operation) => Promise<T>): Promise<T> {
    check(!parent.aborted, 'cancelled');
    const budget: Budget = this.#budgets.get(model) ?? { active: false, starts: [], retryAt: 0 };
    check(!budget.active, 'busy'); // One in flight per model; no unbounded wait queue.
    const start = this.time.now();
    const { totalMs, perMinute } = limits[model];
    const expiry = new AbortController();
    const signal = AbortSignal.any([parent, expiry.signal]);
    const expire = () => expiry.abort();
    const cancelTotal = this.time.after(totalMs, expire);
    let cancelPhase: (() => void) | undefined;
    const op: Operation = {
      transport: this.transport,
      headers: { 'api-subscription-key': this.#key },
      signal,
      usage: {},
      now: () => this.time.now(),
      deadline: ms => {
        cancelPhase?.();
        cancelPhase = this.time.after(ms, expire);
      },
      guard: () => {
        check(!parent.aborted, 'cancelled');
        check(!expiry.signal.aborted, 'timeout');
      },
    };
    this.#budgets.set(model, budget);
    budget.active = true;
    let attempts = 0;
    try {
      for (;;) {
        op.guard();
        const now = op.now();
        budget.starts = budget.starts.filter(t => t > now - 60_000);
        check(now >= budget.retryAt && budget.starts.length < perMinute, 'rate_limit');
        budget.starts.push(now);
        attempts++;
        op.deadline(10_000); // DNS, TCP and TLS / WebSocket upgrade
        try {
          const result = await work(op);
          op.guard();
          return result;
        } catch (error) {
          op.guard();
          if (!(error instanceof Retryable)) throw sanitized(error);
          budget.retryAt = Math.max(budget.retryAt, error.retryAt);
          const backoff = 250 * 2 ** (attempts - 1) * (1 + this.time.random());
          const wait = Math.ceil(Math.max(backoff, error.retryAt - op.now()));
          if (attempts >= 3 || wait > 10_000 || op.now() + wait >= start + totalMs) {
            throw new Failure(error.code, error.status);
          }
          cancelPhase?.();
          await pause(this.time, wait, signal);
        }
      }
    } finally {
      cancelPhase?.();
      cancelTotal();
      budget.active = false;
      if (attempts && this.onUsage) {
        try {
          this.onUsage({ model, durationMs: Math.round(op.now() - start), ...op.usage });
        } catch { /* Diagnostics must not affect delivery. */ }
      }
    }
  }
}
