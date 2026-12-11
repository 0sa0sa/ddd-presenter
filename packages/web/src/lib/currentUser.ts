/** Who is signed in, for state that must never cross users (unsaved edits, drafts). Kept apart from the project
 * sessions so the sign-in page can set it without loading the editor. */
let current: string | undefined;
const listeners = new Set<() => void>();

export const currentUser = (): string | undefined => current;

/** An expired session (401) keeps the user; signing out sets undefined; a sign-in sets who it is. */
export function setCurrentUser(id: string | undefined): void {
  if (id === current) return;
  current = id;
  for (const fn of [...listeners]) fn();
}

export function onUserChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
