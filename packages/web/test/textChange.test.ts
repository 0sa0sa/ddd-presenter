import { describe, expect, test } from "bun:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import { textChange } from "../src/lib/textChange.ts";

const doc = "contexts:\n  Billing:\n    aggregates:\n      Invoice:\n        fields: {}\n";

describe("external edits in the YAML editor", () => {
  test("renaming something above the cursor keeps the cursor on the same text", () => {
    const cursorAt = doc.indexOf("fields");
    const state = EditorState.create({ doc, selection: EditorSelection.cursor(cursorAt) });
    const next = doc.replace("Billing", "Invoicing");
    const after = state.update({ changes: textChange(doc, next) }).state;
    expect(after.doc.toString()).toBe(next);
    expect(after.doc.sliceString(after.selection.main.head, after.selection.main.head + 6)).toBe("fields");
  });

  test("an edit below the cursor does not move it", () => {
    const state = EditorState.create({ doc, selection: EditorSelection.cursor(5) });
    const after = state.update({ changes: textChange(doc, doc + "  Shipping: {}\n") }).state;
    expect(after.selection.main.head).toBe(5);
  });

  for (const [before, after] of [
    ["", "abc"],
    ["abc", ""],
    ["aaa", "aa"],
    ["abcabc", "abXabc"],
    ["same", "same"],
  ]) {
    test(`applying the change turns ${JSON.stringify(before)} into ${JSON.stringify(after)}`, () => {
      const c = textChange(before!, after!);
      expect(before!.slice(0, c.from) + c.insert + before!.slice(c.to)).toBe(after!);
    });
  }
});
