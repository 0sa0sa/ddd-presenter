import { DEFAULT_VOTES, type Board, type BoardComment } from "@ddd/core";

/**
 * Checks a board save against the stored board for the signed-in user (`me`): votes and comments of other people
 * stay as they were on every sticky that is kept, new comments are signed with `me`, and `me` places at most the
 * workshop's votes per person (or keeps the votes placed before the limit was lowered). Deleting a sticky takes
 * its votes and comments with it.
 * Returns the board to store, or the reason the save is refused.
 */
export function checkAuthorship(stored: Board, next: Board, username: string): { board: Board } | { error: string } {
  // normalizeBoard cuts names to 64 characters.
  const me = username.slice(0, 64);
  const before = new Map(stored.items.map((i) => [i.id, i]));
  const storedComments = new Map<string, BoardComment>();
  for (const i of stored.items) for (const c of i.comments ?? []) storedComments.set(c.id, c);
  const tally = (votes: string[] | undefined) => {
    const n = new Map<string, number>();
    for (const v of votes ?? []) n.set(v, (n.get(v) ?? 0) + 1);
    return n;
  };
  const items = [];
  for (const item of next.items) {
    const old = before.get(item.id);
    const was = tally(old?.votes);
    const now = tally(item.votes);
    for (const who of new Set([...was.keys(), ...now.keys()])) {
      if (who !== me && (was.get(who) ?? 0) !== (now.get(who) ?? 0)) return { error: `Only ${who} can change their own votes` };
    }
    const comments: BoardComment[] = [];
    for (const c of item.comments ?? []) {
      const prior = storedComments.get(c.id);
      if (!prior || prior.author === me) comments.push({ ...c, author: me });
      else if (c.text === prior.text && c.author === prior.author && c.at === prior.at) comments.push(c);
      else return { error: `Only ${prior.author} can change their comment` };
    }
    if (old) {
      const kept = new Set(comments.map((c) => c.id));
      const lost = (old.comments ?? []).find((c) => c.author !== me && !kept.has(c.id));
      if (lost) return { error: `Only ${lost.author} can remove their comment` };
    }
    items.push(comments.length ? { ...item, comments } : item);
  }
  const mine = (b: Board) => b.items.reduce((n, i) => n + (i.votes ?? []).filter((v) => v === me).length, 0);
  // The stricter of the stored and the new limit: raising it and voting past the old one take two saves.
  const allowed = Math.min(stored.workshop?.votesPerPerson ?? DEFAULT_VOTES, next.workshop?.votesPerPerson ?? DEFAULT_VOTES);
  if (mine(next) > Math.max(allowed, mine(stored))) return { error: `Each person may place up to ${allowed} votes` };
  return { board: { ...next, items } };
}
