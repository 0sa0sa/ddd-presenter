/**
 * Everything of one project that is saved to the server (model, boards, layouts), kept for the life of the page.
 * Views come and go; the stores stay, so leaving a view or signing in again as the same person never drops an
 * unsaved edit. The sessions belong to the signed-in user: when someone else signs in, they are closed.
 */
import type { Board } from "@ddd/core";
import { api as realApi } from "../api.ts";
import { applyRenames, type Rename } from "./boardRenames.ts";
import { mergeBoards, type MergeConflict } from "./boardMerge.ts";
import { currentUser, onUserChange } from "./currentUser.ts";
import { clearDraft, readDraft, writeDraft, type ModelDraft } from "./drafts.ts";
import { DocSync, type Timers } from "./sync.ts";

export type Positions = Record<string, { x: number; y: number }>;
export type Api = Pick<typeof realApi, "model" | "saveModel" | "board" | "saveBoard" | "boards" | "layout" | "saveLayout" | "architectureLayout" | "saveArchitectureLayout">;

export interface BoardMergeNote {
  conflicts: MergeConflict[];
  theirs: Board;
}

export type ModelSync = DocSync<string, Awaited<ReturnType<Api["saveModel"]>>>;
export type BoardSync = DocSync<Board, { version: number; board: Board }, BoardMergeNote>;
export type LayoutSync = DocSync<Positions>;

export interface SessionOptions {
  /** The signed-in user the unsaved work belongs to (drafts are stored under it). */
  user: string;
  api?: Api;
  timers?: Timers;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

const DRAFT_DELAY = 400;

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

export class ProjectSession {
  readonly model: ModelSync;
  /** Positions on the model diagram (the server keeps no version for them: last write wins). */
  readonly layout: LayoutSync;
  private readonly boards = new Map<string, BoardSync>();
  private readonly arch = new Map<string, LayoutSync>();
  private archLevels?: Promise<Awaited<ReturnType<Api["architectureLayout"]>>["levels"]>;
  private readonly api: Api;
  private readonly timers?: Timers;
  /** Unsaved model edits left from an earlier visit, offered for restore until the user decides. */
  draftOffer?: ModelDraft;
  /** Type renames since the last model save; applied to the boards' stickies once the model is saved. */
  readonly pendingRenames: Rename[] = [];
  /** Writes the pending model draft now (leaving the page). */
  readonly flushDraft: () => void;
  readonly user: string;
  private stopDrafts: () => void = () => undefined;

  constructor(
    readonly id: string,
    options: SessionOptions,
  ) {
    this.user = options.user;
    const api = (this.api = options.api ?? realApi);
    const timers = (this.timers = options.timers);
    this.model = new DocSync({
      load: async () => {
        const r = await api.model(id);
        return { version: r.version, value: r.yaml };
      },
      save: (yaml, base, message) => api.saveModel(id, yaml, base, message ?? ""),
      theirs: (body) => String(body.yaml),
      timers,
    });
    this.layout = new DocSync<Positions>({
      load: async () => ({ version: 0, value: (await api.layout(id)).positions }),
      save: async (positions, base) => {
        await api.saveLayout(id, positions);
        return { version: base + 1 };
      },
      autosave: 400,
      timers,
    });
    this.flushDraft = this.keepDrafts(options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage));
  }

  /** Restore (true) or discard (false) the offered draft. */
  resolveDraftOffer(restore: boolean): void {
    const offer = this.draftOffer;
    if (!offer) return;
    this.draftOffer = undefined;
    if (restore) this.model.restore(offer.yaml, offer.baseVersion);
    else if (!this.model.get().dirty) clearDraft(this.user, this.id, this.storage!);
  }

  private storage?: SessionOptions["storage"];

  /** Unsaved model text is kept in the browser (debounced) until it is saved, so closing the tab never loses it. */
  private keepDrafts(storage: SessionOptions["storage"]): () => void {
    this.storage = storage;
    if (!storage) return () => undefined;
    const t = this.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as number) };
    let pending: ModelDraft | undefined;
    let timer: unknown;
    let first = true;
    const flush = () => {
      t.clear(timer);
      if (pending) writeDraft(this.user, this.id, pending, storage);
      pending = undefined;
    };
    this.model.listen(() => {
      const s = this.model.get();
      if (!s.base || s.local === undefined) return;
      if (first) {
        first = false;
        const draft = readDraft(this.user, this.id, storage);
        if (draft && draft.yaml !== s.base.value) this.draftOffer = draft;
        else if (draft) clearDraft(this.user, this.id, storage);
      }
      if (s.dirty) {
        pending = { yaml: s.local, baseVersion: this.model.savesOnto() ?? s.base.version, savedAt: new Date().toISOString() };
        t.clear(timer);
        timer = t.set(flush, DRAFT_DELAY);
      } else {
        t.clear(timer);
        pending = undefined;
        // An offered draft stays stored until the user restores or discards it.
        if (!this.draftOffer) clearDraft(this.user, this.id, storage);
      }
    });
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", flush);
      this.stopDrafts = () => window.removeEventListener("pagehide", flush);
    }
    return flush;
  }

  /**
   * Another user signed in: nothing of this session reaches the server any more. Unsaved model text stays in this
   * browser under this session's user (offered again when that user returns); unsaved board and layout edits are dropped.
   */
  close(): void {
    this.flushDraft();
    this.stopDrafts();
    for (const s of [this.model, this.layout, ...this.boards.values(), ...this.arch.values()]) s.close();
  }

  board(boardId: string): BoardSync {
    let s = this.boards.get(boardId);
    if (!s) {
      const { api, id } = this;
      s = new DocSync<Board, { version: number; board: Board }, BoardMergeNote>({
        load: async () => {
          const r = await api.board(id, boardId);
          return { version: r.version, value: r.board, by: r.updated_by, at: r.updated_at };
        },
        save: (b, base) => api.saveBoard(id, b, base, boardId),
        theirs: (body) => body.board as Board,
        // The server signs new comments with the session user.
        stored: (r) => r.board,
        merge: (base, local, theirs) => {
          const m = mergeBoards(base, local, theirs);
          return { value: m.board, note: m.conflicts.length ? { conflicts: m.conflicts, theirs } : undefined };
        },
        autosave: 800,
        poll: 4000,
        visible,
        timers: this.timers,
      });
      this.boards.set(boardId, s);
    }
    return s;
  }

  /** Positions on one level of the architecture diagram; someone else's positions are kept for nodes we did not place. */
  archLayout(level: string): LayoutSync {
    let s = this.arch.get(level);
    if (!s) {
      const { api, id } = this;
      s = new DocSync<Positions>({
        load: async () => {
          this.archLevels ??= api.architectureLayout(id).then(
            (r) => r.levels,
            (e) => {
              this.archLevels = undefined;
              throw e;
            },
          );
          const l = (await this.archLevels)[level];
          return { version: l?.version ?? 0, value: l?.positions ?? {} };
        },
        save: (positions, base) => api.saveArchitectureLayout(id, level, positions, base),
        theirs: (body) => (body.positions ?? {}) as Positions,
        merge: (_base, local, theirs) => ({ value: { ...theirs, ...local } }),
        autosave: 400,
        timers: this.timers,
      });
      this.arch.set(level, s);
    }
    return s;
  }

  /** After a model save: stickies that pointed at a renamed type follow the new name on every board. Returns how many changed. */
  async renameOnBoards(renames: Rename[]): Promise<number> {
    if (!renames.length) return 0;
    const { boards } = await this.api.boards(this.id);
    let updated = 0;
    for (const summary of boards) {
      const s = this.board(summary.id);
      await s.ready();
      const before = s.get().local;
      if (!before) throw new Error(s.get().loadError ?? "board not loaded");
      const next = applyRenames(before, renames);
      if (next === before) continue;
      updated += next.items.filter((i, k) => i.codeName !== before.items[k]?.codeName).length + next.frames.filter((f, k) => f.codeName !== before.frames[k]?.codeName).length;
      s.edit(next);
      void s.save();
    }
    return updated;
  }
}

const sessions = new Map<string, ProjectSession>();

// Signing out, or someone else signing in after a session expired, ends the sessions: one person's unsaved work is
// never saved under another's name. The same person signing in again keeps them.
onUserChange(() => {
  for (const s of sessions.values()) s.close();
  sessions.clear();
});

/** The page-lifetime session of a project for the signed-in user (the same object on every visit, so unsaved work survives navigation). */
export function projectSession(id: string, options: Omit<SessionOptions, "user"> = {}): ProjectSession {
  let s = sessions.get(id);
  if (!s) sessions.set(id, (s = new ProjectSession(id, { ...options, user: currentUser() ?? "" })));
  return s;
}
