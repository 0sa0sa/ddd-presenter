/**
 * A proof report in words (docs/09 §29): the review questions, the warnings and the Markdown. The report and its types
 * are in `@ddd/core` (proofs.ts); `@ddd/verify` runs the solver that makes one.
 */
import { formatPath, proofFingerprint, type AggregateIR, type Analysis, type ContextIR, type Diagnostic, type Path, type ProofExample, type ProofOutcome, type ProofReport, type ProofResult, type ProofSource, type ProofSourceKind } from "@ddd/core";

const SOURCE_JA: Record<ProofSourceKind, string> = {
  invariant: "Invariant",
  "entity-invariant": "エンティティの Invariant",
  "vo-invariant": "値オブジェクトの Invariant",
  constraint: "フィールドの制約",
  initial: "操作のあとに確かめる Invariant",
  division: "割り算",
};

/** `「description」（name）` or `name`. */
const called = (x: { name: string; description?: string }) => {
  const d = x.description?.trim().split("\n")[0]?.replace(/[。.]$/, "");
  return d ? `「${d}」（${x.name}）` : x.name;
};

/** The rule a source stands for, in words. */
export function proofSourceText(s: ProofSource): string {
  if (s.kind === "constraint") return `${s.owner}.${s.name} の制約（${s.expression}）`;
  if (s.kind === "division") return `割り算の割る数が 0 でないこと（${s.expression}）`;
  const d = s.description?.trim().split("\n")[0]?.replace(/[。.]$/, "");
  return d ? `「${d}」（${s.owner}.${s.name}）` : `「${s.expression}」（${s.owner}.${s.name}）`;
}

function element(analysis: Analysis, r: { context: string; aggregate: string; name: string; kind: "factory" | "operation" }): { ctx?: ContextIR; ag?: AggregateIR; op?: { name: string; description?: string } } {
  const ctx = analysis.model.contexts.find((c) => c.name === r.context);
  const ag = ctx?.aggregates.find((a) => a.name === r.aggregate);
  const op = r.kind === "factory" ? ag?.factories.find((f) => f.name === r.name) : ag?.operations.find((o) => o.name === r.name);
  return { ctx, ag, op };
}

/** One line of example values: `status=open, discount=5.00 / 引数 line_id=1`. */
export function exampleText(x: ProofExample | undefined): string {
  if (!x) return "";
  const show = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "string") return v === "" ? '""' : v;
    if (Array.isArray(v)) return v.length > 3 ? `[${v.slice(0, 2).map(show).join(", ")}, …（全 ${v.length} 件）]` : `[${v.map(show).join(", ")}]`;
    if (typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).map(([k, w]) => `${k}: ${show(w)}`).join(", ")}}`;
    return String(v);
  };
  const part = (r: Record<string, unknown> | undefined) => (r ? Object.entries(r).map(([k, v]) => `${k}=${show(v)}`).join(", ") : "");
  const focus = x.focus && x.state ? Object.fromEntries(Object.entries(x.state).filter(([k]) => x.focus!.includes(k))) : x.state;
  const state = part(focus);
  const args = part(x.args);
  return [state && `前の状態 ${state}`, args && `引数 ${args}`].filter(Boolean).join(" / ");
}

/**
 * Questions for the review (category `proofs`): one per counterexample ("this operation can be refused because of
 * this rule; is that intended?") and one per operation that can never succeed. Proven results are not asked: the
 * rule itself is already a question ("いつでも … が成り立つ"), and the proof shows the model keeps it.
 */
export function proofQuestions(analysis: Analysis, report: ProofReport): { id: string; text: string; modelAnswer: "yes" | "no"; basis: string; ifDifferent: string; element: string; path: Path }[] {
  const out: ReturnType<typeof proofQuestions> = [];
  for (const r of report.results) {
    if (r.outcome !== "counterexample") continue;
    const { op } = element(analysis, r);
    const what = op ? called(op) : r.name;
    const when = r.kind === "factory" ? "作るとき" : "するとき";
    const reached = r.trace?.length ? `手順 ${r.trace.join(" → ")} でたどり着く。` : "この前の状態にたどり着けるかは確かめていない（たどり着けないなら Invariant が足りない）。";
    const text =
      r.source.kind === "initial"
        ? `${what}で作った直後は、${proofSourceText(r.source)}が成り立たないことがある（次の操作で ${r.source.error} になる）。`
        : `${what}を${when}、${proofSourceText(r.source)}を守れなくなることがあり、そのときは ${r.source.error} で断られる。`;
    out.push({
      id: r.id,
      text,
      modelAnswer: "yes",
      basis: `反例（Z3）: ${exampleText(r.example)}。${r.kind === "operation" ? reached : ""}${r.bound ? `リストは ${r.bound} 個までで調べた。` : ""}`,
      ifDifferent:
        r.source.kind === "initial"
          ? `Factory の fields を直すか、${r.source.name} の check_on に construct を足す。`
          : `断られてはいけないなら、${r.name} の changes を直すか、require にガードを足して先に理由を示す。この前の状態が業務で起きないなら、それを Invariant として足す（反例が消える）。`,
      element: `${r.context} › ${r.aggregate} › ${r.name}`,
      path: r.path,
    });
  }
  for (const run of report.runs) {
    if (run.canSucceed !== false) continue;
    const { op } = element(analysis, run);
    out.push({
      id: `proof:never:${run.context}.${run.aggregate}.${run.name}:${proofFingerprint(formatPath(run.path))}`,
      text: `${op ? called(op) : run.name}は、どんな状態・引数でも成功しない。`,
      modelAnswer: "yes",
      basis: `ガードとチェックを全部満たす状態と引数がない（Z3${run.bound ? `、リストは ${run.bound} 個まで` : ""}）。`,
      ifDifferent: `${run.name} の require・changes か、それが破る Invariant を直す。`,
      element: `${run.context} › ${run.aggregate} › ${run.name}`,
      path: run.path,
    });
  }
  return out;
}

/** Warnings: an operation or factory that can never succeed (`never-succeeds`). */
export function proofDiagnostics(report: ProofReport): Diagnostic[] {
  return report.runs
    .filter((r) => r.canSucceed === false)
    .map((r) => ({
      severity: "warning" as const,
      code: "never-succeeds",
      message: `${r.kind === "factory" ? "Factory" : "Operation"} ${r.name} can never succeed: no state and arguments pass every guard and check${r.bound ? ` (lists of at most ${r.bound} elements)` : ""}`,
      path: r.path,
      element: `${r.context} › ${r.aggregate} › ${r.name}`,
      hint: "Check its require guards and changes against the invariants they must keep",
    }));
}

const OUTCOME_JA: Record<ProofOutcome, string> = { proven: "証明", counterexample: "反例", unknown: "不明" };

/** The report as Markdown (`ddd verify`). */
export function proofsMarkdown(project: string, report: ProofReport): string {
  const lines: string[] = [`# ${project}: モデルの証明`, ""];
  const n = (o: ProofOutcome) => report.results.filter((r) => r.outcome === o).length;
  lines.push(`${report.solver}。証明 ${n("proven")}・反例 ${n("counterexample")}・不明 ${n("unknown")}（${(report.elapsedMs / 1000).toFixed(1)} 秒）。`, "");
  lines.push("## 前提", "", ...report.assumptions.map((a) => `- ${a}`), "");
  const never = report.runs.filter((r) => r.canSucceed === false);
  if (never.length) {
    lines.push("## 成功しない操作", "");
    for (const r of never) lines.push(`- ${r.context}.${r.aggregate}.${r.name}${r.bound ? `（リスト ${r.bound} 個まで）` : ""}`);
    lines.push("");
  }
  const groups = new Map<string, ProofResult[]>();
  for (const r of report.results) groups.set(`${r.context}.${r.aggregate}`, [...(groups.get(`${r.context}.${r.aggregate}`) ?? []), r]);
  for (const [name, rs] of groups) {
    lines.push(`## ${name}`, "");
    lines.push("| 操作 | チェック | 結果 | 補足 |", "|---|---|---|---|");
    for (const r of rs) {
      const note = [
        r.lean?.status === "proven" ? "Lean で証明（リストの長さに上限なし）" : r.lean ? "Lean の証明は未完了" : "",
        r.outcome === "counterexample" ? exampleText(r.example) : "",
        r.trace?.length ? `手順: ${r.trace.join(" → ")}` : "",
        r.bound ? `リスト ${r.bound} 個まで` : "",
        r.note ?? "",
      ]
        .filter(Boolean)
        .join("。")
        .replace(/\|/g, "\\|");
      lines.push(`| ${r.kind === "factory" ? "Factory " : ""}${r.name} | ${SOURCE_JA[r.source.kind]} ${r.source.owner}.${r.source.name}（${r.source.error}） | ${OUTCOME_JA[r.outcome]} | ${note} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
