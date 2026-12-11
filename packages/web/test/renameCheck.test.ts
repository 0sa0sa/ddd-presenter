import { describe, expect, test } from "bun:test";
import { applyEdits } from "@ddd/core";
import { renameAddsError } from "../src/lib/renameCheck.ts";

const SAMPLE_MODEL = await Bun.file(new URL("../../../examples/cleaning-platform/model.ddd.yaml", import.meta.url)).text();

const rename = (to: string) => {
  const r = applyEdits(SAMPLE_MODEL, [{ op: "renameType", context: "CleaningStaff", from: "CleaningStaffInvitation", to }]);
  if (!r.ok) throw new Error(r.error);
  return r.text;
};

describe("a rename that adds errors", () => {
  test("is reported with the new error", () => {
    expect(renameAddsError(SAMPLE_MODEL, rename("invitation"), "CleaningStaffInvitation", "invitation")).toContain("must be PascalCase");
    expect(renameAddsError(SAMPLE_MODEL, rename("String"), "CleaningStaffInvitation", "String")).toContain("reserved");
  });

  test("a clean rename passes", () => {
    expect(renameAddsError(SAMPLE_MODEL, rename("Invitation"), "CleaningStaffInvitation", "Invitation")).toBeUndefined();
  });
});
