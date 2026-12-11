/** After the model is saved, stickies that pointed at a renamed type follow the new name on every board. */
import { renameOnBoard, type Board } from "@ddd/board";

export interface Rename {
  from: string;
  to: string;
  /** The context the renamed type belongs to: stickies framed in another context keep the name. */
  context?: string;
}

export function applyRenames(board: Board, renames: Rename[]): Board {
  return renames.reduce((b, r) => renameOnBoard(b, r.from, r.to, undefined, r.context ? { context: r.context } : undefined), board);
}
