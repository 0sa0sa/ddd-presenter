/**
 * The server keeps proof reports keyed by `@ddd/verify` and this package's version (packages/server/src/artifacts.ts),
 * so a stored report is reused until the version moves. proof-stamp.json records the version and a hash of the report
 * for the example and the test fixtures. Changing the reports without bumping `version` in packages/verify/package.json
 * fails here; after a bump, `UPDATE_STAMP=1 bun test packages/verify/test/proof-stamp.test.ts` records the new hashes
 * (it refuses while the version is unchanged).
 */
import { describe, expect, test } from "bun:test";
import { validateModelText } from "@ddd/core";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import verifyPackage from "../package.json";
import { verifyModel } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const STAMP = join(import.meta.dir, "proof-stamp.json");
// ordering's counterexample search runs into its time budget, so its report depends on the machine's speed.
const UNSTAMPED = new Set(["fixtures/ordering.ddd.yaml"]);

interface Stamp {
  version: string;
  reports: Record<string, string>;
}

/** Valid model files whose report is stamped, by a stable label. */
function models(): Record<string, string> {
  const out: Record<string, string> = { "examples/cleaning-platform": join(ROOT, "examples/cleaning-platform/model.ddd.yaml") };
  for (const dir of ["packages/generator/test/fixtures", "packages/verify/test/fixtures"]) {
    for (const f of readdirSync(join(ROOT, dir)).filter((x) => x.endsWith(".ddd.yaml")).sort()) {
      const label = `${dir.startsWith("packages/verify") ? "verify-" : ""}fixtures/${f}`;
      if (!UNSTAMPED.has(label)) out[label] = join(ROOT, dir, f);
    }
  }
  return out;
}

async function hashes(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [label, path] of Object.entries(models())) {
    const r = validateModelText(readFileSync(path, "utf8"));
    if (!r.ok) continue;
    const { elapsedMs: _, ...report } = await verifyModel(r.analysis!);
    out[label] = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  }
  return out;
}

const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();

describe("the verifier version stamps its proof reports", () => {
  test("proof reports change only together with a version bump", async () => {
    const now = await hashes();
    const stamp: Stamp | undefined = existsSync(STAMP) ? JSON.parse(readFileSync(STAMP, "utf8")) : undefined;
    const diff = stamp ? changed(stamp.reports, now) : Object.keys(now);
    const sameVersion = stamp?.version === verifyPackage.version;
    if (process.env.UPDATE_STAMP) {
      if (diff.length && sameVersion) {
        throw new Error(`the reports of ${diff.join(", ")} changed but the version is still ${verifyPackage.version}: bump it in packages/verify/package.json first`);
      }
      writeFileSync(STAMP, JSON.stringify({ version: verifyPackage.version, reports: now } satisfies Stamp, null, 2) + "\n");
      return;
    }
    expect({ version: stamp?.version, changedWithoutBump: sameVersion ? diff : [] }).toEqual({ version: verifyPackage.version, changedWithoutBump: [] });
  }, 60_000);
});
