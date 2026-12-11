/**
 * Expensive derived work (Z3 proofs, AI model processes): bounded concurrency and queues, single-flight by key, and a
 * deadline with an AbortSignal. Nothing is cached here; results that are a pure function of a stored version are kept
 * in `version_artifacts` (artifacts.ts), and failures are never kept.
 */

/** Thrown when a queue is full; the server answers 429 "busy". */
export class BusyError extends Error {
  constructor() {
    super("The queue is full");
  }
}

/** The job did not finish within its deadline (it may still be running: a query inside Z3 cannot be interrupted). */
export class DeadlineError extends Error {
  constructor() {
    super("The job ran past its deadline");
  }
}

/** At most `max` tasks at a time and at most `maxQueue` waiting; a waiting task gives up when its signal aborts. */
export function limiter(max: number, maxQueue = Infinity) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async function run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (running >= max) {
      if (queue.length >= maxQueue) throw new BusyError();
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          const i = queue.indexOf(go);
          if (i >= 0) queue.splice(i, 1);
          reject(new Error("aborted"));
        };
        queue.push(go);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    running++;
    try {
      return await task();
    } finally {
      running--;
      queue.shift()?.();
    }
  };
}

export interface JobQueue {
  /** The unfinished job of a key (waiting, running, or past its deadline but not yet ended). */
  get<T>(key: string): Promise<T> | undefined;
  /**
   * Starts the job of `key`, or joins it when one is unfinished. The answer rejects with BusyError when the queue is
   * full, and with DeadlineError at the deadline; the work's signal is aborted then, but the work keeps its slot and its
   * key until it ends, so a key never runs twice at once.
   */
  run<T>(key: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export function jobQueue(options: { concurrency: number; queue: number; deadlineMs: number }): JobQueue {
  const slot = limiter(options.concurrency, options.queue);
  const jobs = new Map<string, Promise<unknown>>();
  return {
    get: <T>(key: string) => jobs.get(key) as Promise<T> | undefined,
    run<T>(key: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const unfinished = jobs.get(key);
      if (unfinished) return unfinished as Promise<T>;
      let settle!: { resolve: (v: T) => void; reject: (e: unknown) => void };
      const answer = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
      answer.catch(() => undefined);
      jobs.set(key, answer);
      slot(async () => {
        const stop = new AbortController();
        const timer = setTimeout(() => {
          settle.reject(new DeadlineError());
          stop.abort();
        }, options.deadlineMs);
        try {
          settle.resolve(await work(stop.signal));
        } finally {
          clearTimeout(timer);
        }
      })
        .catch((e) => settle.reject(e))
        .finally(() => jobs.delete(key));
      return answer;
    },
  };
}
