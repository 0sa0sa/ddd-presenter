/**
 * Lints and type-checks the Python runtime sources (packages/generator/src/python/templates) where they are written,
 * with ruff and mypy from the example's virtualenv. The settings are in that directory's pyproject.toml.
 */
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const templates = join(root, "packages/generator/src/python/templates");
const bin = join(root, "examples/cleaning-platform/.venv/bin");
if (!existsSync(join(bin, "mypy"))) {
  console.error(`No virtualenv with ruff and mypy at ${bin} (see examples/cleaning-platform/pyproject.toml).`);
  process.exit(1);
}

let failed = false;
for (const cmd of [[join(bin, "ruff"), "check", "."], [join(bin, "ruff"), "format", "--check", "."], [join(bin, "mypy")]]) {
  const r = await $`${cmd}`.cwd(templates).nothrow();
  if (r.exitCode !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
