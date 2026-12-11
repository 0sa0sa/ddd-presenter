import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { splitModelText } from "@ddd/core";
import type { Io } from "../src/commands.ts";
import { run } from "../src/main.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");

test("ddd validate on a multi-file model: a syntax error in a .flow keeps the semantic errors of the .domain", () => {
  const { files } = splitModelText(SAMPLE);
  files["cleaning_staff.domain"] = files["cleaning_staff.domain"]!.replace("else InvitationAlreadyClosed", "else InvitationAlreadyClosd");
  files["cleaning_staff.flow"] = files["cleaning_staff.flow"]!.replace("fail EmailBlocked", "fail EmailBlocked extra");
  const dir = mkdtempSync(join(tmpdir(), "ddd-cli-recovery-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  const err: string[] = [];
  const io: Io = { out: () => {}, err: (s) => err.push(s), color: false };
  expect(run(["validate", dir], io)).toBe(1);
  const lines = err.join("\n").split("\n");
  expect(lines.filter((l) => l.includes("cleaning_staff.flow") && l.includes("error [syntax]"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("cleaning_staff.domain") && l.includes("error [unknown-error]") && l.includes("InvitationAlreadyClosd"))).toHaveLength(1);
});
