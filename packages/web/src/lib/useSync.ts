import { useSyncExternalStore } from "react";
import type { DocSync, SyncState } from "./sync.ts";

/** Subscribes a view to a store: while any view is subscribed the store loads, polls and saves. */
export function useSync<T, R extends { version: number }>(store: DocSync<T, R>): SyncState<T> {
  return useSyncExternalStore(store.subscribe, store.get);
}
