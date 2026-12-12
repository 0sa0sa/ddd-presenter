/**
 * The generator version moves whenever the generated code does (`ddd.lock` pins it, docs/09 §3). output-stamp.json
 * records the version and a hash of what the example models and test fixtures generate. Changing the output without
 * bumping `version` in packages/generator/package.json fails here; after a bump, `UPDATE_STAMP=1 bun test
 * packages/generator/test/output-stamp.test.ts` records the new hashes (it refuses while the version is unchanged).
 */
import { describe, expect, test } from "bun:test";
import { validateModelText } from "@ddd/core";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generate, GENERATOR_VERSION } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const STAMP = join(import.meta.dir, "output-stamp.json");
const FIXTURES = join(import.meta.dir, "fixtures");

interface Stamp {
  version: string;
  outputs: Record<string, string>;
}

/** Model files whose output is stamped, by a stable label. */
function models(): Record<string, string> {
  const out: Record<string, string> = {
    "examples/cleaning-platform": join(ROOT, "examples/cleaning-platform/model.ddd.yaml"),
    "examples/cleaning-platform-ts": join(ROOT, "examples/cleaning-platform-ts/model.ddd.yaml"),
  };
  for (const f of readdirSync(FIXTURES).filter((x) => x.endsWith(".ddd.yaml")).sort()) out[`fixtures/${f}`] = join(FIXTURES, f);
  return out;
}

function hashes(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [label, path] of Object.entries(models())) {
    const text = readFileSync(path, "utf8");
    const r = validateModelText(text);
    if (!r.ok) throw new Error(`${label} does not validate`);
    const h = createHash("sha256");
    for (const f of [...generate(r.analysis!, text).files].sort((a, b) => a.path.localeCompare(b.path))) {
      // The manifest names the version itself; the stamp is about the code.
      if (f.path.endsWith("model_manifest.json")) continue;
      h.update(`${f.path}\0${f.content}\0`);
    }
    out[label] = h.digest("hex");
  }
  return out;
}

const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();

describe("the generator version stamps its output", () => {
  test("generated output changes only together with a version bump", () => {
    const now = hashes();
    const stamp: Stamp | undefined = existsSync(STAMP) ? JSON.parse(readFileSync(STAMP, "utf8")) : undefined;
    const diff = stamp ? changed(stamp.outputs, now) : Object.keys(now);
    const sameVersion = stamp?.version === GENERATOR_VERSION;
    if (process.env.UPDATE_STAMP) {
      if (diff.length && sameVersion) {
        throw new Error(`the output of ${diff.join(", ")} changed but the version is still ${GENERATOR_VERSION}: bump it in packages/generator/package.json first`);
      }
      writeFileSync(STAMP, JSON.stringify({ version: GENERATOR_VERSION, outputs: now } satisfies Stamp, null, 2) + "\n");
      return;
    }
    expect({ version: stamp?.version, changedWithoutBump: sameVersion ? diff : [] }).toEqual({ version: GENERATOR_VERSION, changedWithoutBump: [] });
  });
});
