import type { Extension } from "./types.ts";

/** Where pauses live. Share one store (e.g. Redis-backed) across processes to pause them together. */
export interface PauseStore {
  /** Milliseconds left of the pause on key; zero or less when not paused. */
  remainingMs(key: string): number | Promise<number>;
  pause(key: string, ms: number): void | Promise<void>;
}

export interface RateLimitOptions {
  /** Defaults to a store local to this extension instance. */
  readonly store?: PauseStore;
  /** Requests sharing a key share a pause. Defaults to the request URL's host. */
  readonly key?: (request: Request) => string;
  /** Pause applied when a 429 has no usable Retry-After. Defaults to 1000. */
  readonly defaultPauseMs?: number;
  /** Longer pauses reject with RateLimitedError instead of waiting. Defaults to Infinity. */
  readonly maxWaitMs?: number;
}

export class RateLimitedError extends Error {
  constructor(readonly request: Request, readonly remainingMs: number) {
    super(`Rate limited for another ${remainingMs}ms`);
    this.name = "RateLimitedError";
  }
}

export function memoryPauseStore(): PauseStore {
  const pausedUntil = new Map<string, number>();
  return {
    remainingMs: key => (pausedUntil.get(key) ?? 0) - Date.now(),
    pause(key, ms) { pausedUntil.set(key, Math.max(pausedUntil.get(key) ?? 0, Date.now() + ms)); },
  };
}

/** Retry-After is either delay-seconds or an HTTP date. */
function retryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Honors 429 responses: records the pause they ask for and holds every later
 * request with the same key until it ends. The 429 response itself is returned
 * unchanged, so status policies and match() still see it.
 */
export function rateLimit(options: RateLimitOptions = {}): Extension {
  const {
    store = memoryPauseStore(),
    key = (request: Request) => new URL(request.url).host,
    defaultPauseMs = 1000,
    maxWaitMs = Infinity,
  } = options;

  return {
    async request(context, next) {
      const pauseKey = key(context.request);
      let remaining = await store.remainingMs(pauseKey);
      while (remaining > 0) {
        if (remaining > maxWaitMs) throw new RateLimitedError(context.request, remaining);
        await sleep(remaining, context.request.signal);
        // Another 429 may have extended the pause while this request waited.
        remaining = await store.remainingMs(pauseKey);
      }
      const response = await next();
      if (response.status === 429) {
        await store.pause(pauseKey, retryAfterMs(response.headers.get("retry-after")) ?? defaultPauseMs);
      }
      return response;
    },
  };
}
