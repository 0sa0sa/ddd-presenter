/**
 * One saved document (a board, the model, a layout) kept in step with the server, outside React.
 *
 * The store owns the server's last known version (`base`) and what the user sees (`local`), so saving keeps working
 * after the view that edited it is gone. Saves are single-flight; a 409 is merged (or raised for the user); only
 * errors that can pass (offline, 429, 5xx) are retried; polling never replaces an edit made while it was in flight.
 * A document whose server merges each change into its current value (boards) has no 409: `rebase` replays the edits
 * made during a save onto what the server stored.
 */
import { ApiError, describeError } from "../api.ts";

export interface Doc<T> {
  version: number;
  value: T;
}

export interface Remote<T> extends Doc<T> {
  by?: string | null;
  at?: string | null;
}

export interface SyncError {
  message: string;
  status: number;
  /** True while a retry is scheduled; false when saving stopped until the user edits or retries. */
  retrying: boolean;
}

export interface SyncState<T> {
  /** The server's version as we last saw it. Undefined until loaded. */
  base?: Doc<T>;
  /** What the user sees and edits. */
  local?: T;
  dirty: boolean;
  saving: boolean;
  loadError?: string;
  error?: SyncError;
  /** Someone else saved and this document is not merged automatically: the user chooses. */
  conflict?: Doc<T>;
  /** Bumped whenever the server's value replaced the local one (load, poll, taking theirs). */
  remote: { rev: number; by?: string | null; at?: string | null };
}

export type SaveOutcome<R> = { saved: true; version: number; response?: R } | { saved: false };

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface SyncOptions<T, R extends { version: number }> {
  load: () => Promise<Remote<T>>;
  /** `base` is the server's value the save builds on. */
  save: (value: T, baseVersion: number, label: string | undefined, base: T) => Promise<R>;
  /** The server's value from a 409 answer. */
  theirs?: (body: Record<string, unknown>) => T;
  /** The value the server stored, read from a save's answer (default: what was sent). */
  stored?: (response: R) => T;
  /** Automatic merge on 409. Without it a 409 becomes `conflict`. */
  merge?: (base: T, local: T, theirs: T) => T;
  /** The user's edits made while `sent` was being saved, replayed onto what the server stored (default: keep the local value). */
  rebase?: (sent: T, local: T, stored: T) => T;
  equals?: (a: T, b: T) => boolean;
  /** Debounce in ms after an edit; without it the document saves only when asked. */
  autosave?: number;
  /** Poll interval in ms while someone is subscribed. */
  poll?: number;
  timers?: Timers;
  visible?: () => boolean;
}

/** Offline, rate limited or a server error: trying again later can work. Anything else needs the user. */
export const retryable = (e: unknown): boolean => !(e instanceof ApiError) || e.status === 0 || e.status === 429 || e.status >= 500;

const MAX_RETRIES = 6;
const MAX_MERGES = 5;
const backoff = (n: number) => Math.min(30_000, 2_000 * 2 ** n);

const jsonEquals = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export class DocSync<T, R extends { version: number } = { version: number }> {
  private state: SyncState<T> = { dirty: false, saving: false, remote: { rev: 0 } };
  private listeners = new Set<() => void>();
  private watchers = 0;
  private loading?: Promise<void>;
  private inFlight?: Promise<SaveOutcome<R>>;
  private again = false;
  private saveTimer: unknown;
  private pollTimer: unknown;
  private pollGen = 0;
  private pollStopped = false;
  private retries = 0;
  private merges = 0;
  private held = false;
  private closed = false;
  /** Version the next save claims to be based on, when it is not `base` (a restored draft, "save mine anyway"). */
  private claimBase?: number;
  private readonly timers: Timers;
  private readonly equals: (a: T, b: T) => boolean;

  constructor(private readonly opts: SyncOptions<T, R>) {
    this.timers = opts.timers ?? realTimers;
    this.equals = opts.equals ?? jsonEquals;
  }

  get = (): SyncState<T> => this.state;

  /** Subscribing starts loading and polling; the last unsubscribe stops polling and saves what is pending now. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    this.watchers++;
    if (this.watchers === 1) this.start();
    return () => {
      if (!this.listeners.delete(fn)) return;
      this.watchers--;
      if (this.watchers === 0) this.stop();
    };
  };

  /** Listen without counting as a viewer (no polling, no flush on leave). */
  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  ready(): Promise<void> {
    this.loading ??= this.opts.load().then(
      (r) => this.applyRemote(r),
      (e) => {
        this.loading = undefined;
        this.set({ loadError: describeError(e) });
      },
    );
    return this.loading;
  }

  edit(next: T | ((prev: T) => T)): void {
    const prev = this.state.local;
    if (prev === undefined || !this.state.base) return;
    const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
    if (value === prev) return;
    // A stopped save (session expired, size limit) is tried again with the next edit.
    this.set({ local: value, error: this.state.error?.retrying ? this.state.error : undefined });
    this.schedule();
  }

  /** Puts a value whose base is an older version (a restored draft): saving it raises the normal conflict check. */
  restore(value: T, baseVersion: number): void {
    if (!this.state.base) return;
    this.claimBase = baseVersion === this.state.base.version ? undefined : baseVersion;
    this.set({ local: value });
  }

  /** The version the next save claims to build on (an older one after restoring a draft). */
  savesOnto(): number | undefined {
    return this.claimBase ?? this.state.base?.version;
  }

  /** Saves now. While a save runs, a second call waits for it and saves once more only if there are newer edits. */
  save(label?: string): Promise<SaveOutcome<R>> {
    this.timers.clear(this.saveTimer);
    if (this.closed) return Promise.resolve({ saved: false });
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const s = this.state;
    if (s.local === undefined || !s.base || s.conflict || (!s.dirty && this.claimBase === undefined)) return Promise.resolve({ saved: false });
    const run = this.run(s.local, s.base, label);
    this.inFlight = run;
    void run.finally(() => {
      this.inFlight = undefined;
      const again = this.again;
      this.again = false;
      // After an error the retry timer (or the user) decides when to try again.
      if (!this.state.dirty || this.state.conflict || this.state.error) return;
      if (again) void this.save(label);
      else this.schedule(this.watchers === 0 ? 0 : undefined);
    });
    return run;
  }

  /** Try again now after an error. */
  retry(): Promise<SaveOutcome<R>> {
    this.retries = 0;
    this.merges = 0;
    this.set({ error: undefined });
    return this.save();
  }

  /** Conflict: take the other version and drop ours. */
  takeTheirs(): void {
    const c = this.state.conflict;
    if (!c) return;
    this.claimBase = undefined;
    this.set({ base: c, local: c.value, conflict: undefined, remote: { rev: this.state.remote.rev + 1 } });
  }

  /** Conflict: save ours on top of the other version. */
  keepMine(label?: string): Promise<SaveOutcome<R>> {
    const c = this.state.conflict;
    if (!c) return Promise.resolve({ saved: false });
    this.claimBase = c.version;
    this.set({ conflict: undefined });
    return this.save(label);
  }

  /** Drops what we have and shows the server's version (a save the server refuses for good, such as a 403). */
  async reload(): Promise<void> {
    if (this.inFlight || this.closed) return;
    let r: Remote<T>;
    try {
      r = await this.opts.load();
    } catch (e) {
      this.set({ loadError: describeError(e) });
      return;
    }
    this.retries = 0;
    this.merges = 0;
    this.set({ error: undefined, conflict: undefined });
    this.applyRemote(r);
  }

  /** Another user signed in: nothing of this document is sent any more, and its pending edits are dropped. */
  close(): void {
    this.closed = true;
    this.timers.clear(this.saveTimer);
    this.timers.clear(this.pollTimer);
    this.pollGen++;
  }

  dismissConflict(): void {
    this.set({ conflict: undefined });
  }

  /** While held (for example a sticky's text is being typed), polling does not replace the document. */
  hold(on: boolean): void {
    this.held = on;
  }

  /** Fetch the server's version now and show it if nothing local would be lost. */
  async refresh(): Promise<void> {
    const s = this.state;
    if (!s.base || s.dirty || s.saving || this.inFlight || this.held || s.conflict || this.closed) return;
    const before = s.local;
    let r: Remote<T>;
    try {
      r = await this.opts.load();
    } catch (e) {
      if (!retryable(e)) this.pollStopped = true;
      return;
    }
    // The user edited (or a save started) while the request was out: keep theirs for the next save's merge.
    if (this.state.local !== before || this.inFlight || this.held || !this.state.base) return;
    if (r.version > this.state.base.version) this.applyRemote(r);
  }

  private start(): void {
    this.pollStopped = false;
    if (!this.state.base) void this.ready();
    else if (this.state.error && !this.state.error.retrying && this.state.dirty) void this.retry();
    else void this.refresh();
    this.schedulePoll();
  }

  private stop(): void {
    this.timers.clear(this.pollTimer);
    this.pollGen++;
    if (this.opts.autosave !== undefined && this.state.dirty && !this.state.error) void this.save();
  }

  private schedulePoll(): void {
    const every = this.opts.poll;
    if (every === undefined) return;
    const gen = this.pollGen;
    this.pollTimer = this.timers.set(async () => {
      if (gen !== this.pollGen) return;
      if (!this.pollStopped && (this.opts.visible?.() ?? true)) await this.refresh();
      if (gen === this.pollGen) this.schedulePoll();
    }, every);
  }

  private schedule(delay = this.opts.autosave): void {
    if (delay === undefined || this.state.error || this.closed) return;
    this.timers.clear(this.saveTimer);
    this.saveTimer = this.timers.set(() => void this.save(), delay);
  }

  private applyRemote(r: Remote<T>): void {
    this.claimBase = undefined;
    this.set({ base: { version: r.version, value: r.value }, local: r.value, loadError: undefined, remote: { rev: this.state.remote.rev + 1, by: r.by, at: r.at } });
  }

  private async run(sent: T, base: Doc<T>, label?: string): Promise<SaveOutcome<R>> {
    this.set({ saving: true });
    const claimed = this.claimBase ?? base.version;
    try {
      const response = await this.opts.save(sent, claimed, label, base.value);
      this.claimBase = undefined;
      this.retries = 0;
      this.merges = 0;
      const value = this.opts.stored?.(response) ?? sent;
      const now = this.state.local;
      const local = now === sent || now === undefined ? value : (this.opts.rebase?.(sent, now, value) ?? now);
      // The server merged other people's changes into ours: shown as a remote change (undo would revert them).
      const merged = !this.equals(value, sent);
      this.set({ saving: false, base: { version: response.version, value }, local, error: undefined, ...(merged ? { remote: { rev: this.state.remote.rev + 1 } } : {}) });
      return { saved: true, version: response.version, response };
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && this.opts.theirs) return this.onConflict(sent, base, e);
      const retrying = this.opts.autosave !== undefined && retryable(e) && this.retries < MAX_RETRIES;
      this.set({ saving: false, error: { message: describeError(e), status: e instanceof ApiError ? e.status : 0, retrying } });
      if (retrying) this.saveTimer = this.timers.set(() => void this.save(), backoff(this.retries++));
      return { saved: false };
    }
  }

  private onConflict(sent: T, base: Doc<T>, e: ApiError): SaveOutcome<R> {
    const theirs = this.opts.theirs!(e.body);
    const version = Number(e.body.current_version);
    this.claimBase = undefined;
    // Our own earlier save of the same content (a double submit): that is a success, not a conflict.
    if (this.equals(theirs, sent)) {
      this.set({ saving: false, base: { version, value: theirs }, error: undefined });
      return { saved: true, version };
    }
    const merge = this.opts.merge;
    if (!merge) {
      this.set({ saving: false, conflict: { version, value: theirs } });
      return { saved: false };
    }
    if (++this.merges > MAX_MERGES) {
      this.set({ saving: false, error: { message: "ほかの人の保存が続いているため、合わせられませんでした。少し待ってから再試行してください", status: 409, retrying: false } });
      return { saved: false };
    }
    // Merge against what the user has now, which may be newer than what was sent.
    this.set({ saving: false, base: { version, value: theirs }, local: merge(base.value, this.state.local ?? sent, theirs) });
    this.again = true;
    return { saved: false };
  }

  private set(patch: Partial<SyncState<T>>): void {
    const next = { ...this.state, ...patch };
    next.dirty = next.local !== undefined && next.base !== undefined && (this.claimBase !== undefined || !this.equals(next.local, next.base.value));
    this.state = next;
    for (const fn of [...this.listeners]) fn();
  }
}
