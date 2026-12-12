/** No emitter decides the same thing in both targets: scripts/near.ts finds no pair above its threshold (GP-19). */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("no near-duplicate emitters across the Python and TypeScript targets", () => {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/near.ts"), "--top", "0"]);
  expect(r.stderr.toString()).toBe("");
  expect(r.exitCode).toBe(0);
}, 60_000);
