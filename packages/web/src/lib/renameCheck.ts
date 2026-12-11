import { addedErrors, validateModelText } from "@ddd/core";

/** The first error a rename from `before` to `after` adds, if any (the multi-file rename refuses the same way). */
export function renameAddsError(before: string, after: string, from: string, to: string): string | undefined {
  return addedErrors(validateModelText(before).diagnostics, validateModelText(after).diagnostics, { from, to })[0]?.message;
}
