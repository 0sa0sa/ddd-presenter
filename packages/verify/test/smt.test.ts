import { expect, test } from "bun:test";
import { Session, Smt, SmtError } from "../src/smt.ts";

test("a command Z3 rejects fails the query instead of being dropped from it", async () => {
  const smt = new Smt();
  const x = smt.Int.const("x");
  smt.assert(x.gt(0));
  smt.assert(smt.make("(> undeclared 1)", "Bool"));
  const s = await Session.open(smt, 1000);
  try {
    await expect(s.check([x.lt(0)])).rejects.toBeInstanceOf(SmtError);
  } finally {
    s.close();
  }
});
