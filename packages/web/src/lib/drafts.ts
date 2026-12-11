/** Unsaved model edits kept in this browser, so leaving the page or the project never loses them. */
export interface ModelDraft {
  yaml: string;
  /** Model version the draft was based on (a newer saved version means someone changed it meanwhile). */
  baseVersion: number;
  savedAt: string;
}

/** Per user as well as per project: one person's unsaved edits are never offered to, or saved by, another. */
const key = (user: string, projectId: string) => `ddd.draft.${user}.${projectId}`;

export function readDraft(user: string, projectId: string, storage: Pick<Storage, "getItem"> = localStorage): ModelDraft | undefined {
  try {
    const raw = storage.getItem(key(user, projectId));
    if (!raw) return undefined;
    const d = JSON.parse(raw) as ModelDraft;
    return typeof d.yaml === "string" && typeof d.baseVersion === "number" ? d : undefined;
  } catch {
    return undefined;
  }
}

export function writeDraft(user: string, projectId: string, draft: ModelDraft, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(key(user, projectId), JSON.stringify(draft));
  } catch {
    // Storage full or blocked (private mode): the in-page draft still exists until the page is left.
  }
}

export function clearDraft(user: string, projectId: string, storage: Pick<Storage, "removeItem"> = localStorage): void {
  try {
    storage.removeItem(key(user, projectId));
  } catch {
    // Nothing to clear.
  }
}
