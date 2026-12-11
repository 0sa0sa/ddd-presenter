import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseFlow, validateModelFiles, validateModelText } from "../src/index.ts";

const docs = (name: string) => readFileSync(join(import.meta.dir, "../../../docs", name), "utf8");

describe("tutorial documentation", () => {
  test("the YAML the tutorial asks learners to write is a valid model", () => {
    const md = docs("12-tutorial.md");
    const block = md.split("ステップ 8〜10 の書き足しの例")[1]!.split("```yaml\n")[1]!.split("```")[0]!;
    const model = `schema_version: 1\nproject: staff\ngeneration:\n  package: staff\ncontexts:\n  - name: StaffInvitation\n${block}`;
    const r = validateModelText(model);
    expect(r.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
  });
});

describe("DSL reference §12 (multi-file format)", () => {
  test("the .proto, .domain, .flow and scenario examples form a valid model", () => {
    const md = docs("reference/dsl.md").split("## 12. 複数ファイル形式")[1]!;
    const block = (lang: string) => md.split("```" + lang + "\n")[1]!.split("```")[0]!;
    const r = validateModelFiles({
      "ddd.yaml": "schema_version: 1\nproject: shop\nsecurity: { roles: [clerk] }\ncontexts: [Ordering]\n",
      "ordering.proto": md.split("### 12.2")[1]!.split("```proto\n")[1]!.split("```")[0]!,
      "ordering.domain": block("ddd-domain"),
      "ordering.flow": block("ddd-flow"),
      "ordering.scenarios.yaml": md.split("### 12.5")[1]!.split("```yaml\n")[1]!.split("```")[0]!,
    });
    expect(r.diagnostics.filter((d) => d.severity !== "info").map((d) => `${d.file}:${d.line} ${d.code} ${d.message}`)).toEqual([]);
  });

  test("the query and policy example parses", () => {
    const md = docs("reference/dsl.md").split("## 12. 複数ファイル形式")[1]!;
    const second = md.split("```ddd-flow\n")[2]!.split("```")[0]!;
    const f = parseFlow(`context CleaningStaff\n${second}`).ast!;
    expect(f.queries[0]).toMatchObject({ name: "search_invitations", from: "Invitation", returns: ["id", "email", "status"] });
    expect(f.queries[0]!.where.map((w) => [w.field, w.op, w.param ?? w.principal ?? w.value])).toEqual([
      ["status", "eq", "status"],
      ["created_at", "gt", "created_after"],
      ["company_id", "eq", "company_id"],
      ["archived", "eq", false],
    ]);
    expect(f.policies[0]).toMatchObject({ name: "register_staff_on_acceptance", event: "CleaningStaff.InvitationAccepted", run: "register_staff", doc: "Registers the staff member when an invitation is accepted." });
  });
});

const repo = join(import.meta.dir, "../../..");
/** Every Markdown file of the docs: README.md and docs/ with its subdirectories. */
const markdownFiles = (): string[] => ["README.md", ...readdirSync(join(repo, "docs"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];

describe("documentation links", () => {
  test("every relative link points at a file or directory that exists", () => {
    const broken: string[] = [];
    for (const file of markdownFiles()) {
      const text = readFileSync(join(repo, file), "utf8").replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
      for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#)/.test(target!)) continue;
        const path = decodeURIComponent(target!.split("#")[0]!);
        if (!existsSync(join(repo, dirname(file), path))) broken.push(`${file}: ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });
});

/** Their code blocks are hand-written model and shell examples, not excerpts; dsl.md §12 is checked by the tests above. */
const authoredExamples = new Set(["dsl.md", "discovery-and-editing.md"]);

describe("reference documentation (docs/reference)", () => {
  test("every code block is an excerpt, byte for byte, of the file its excerpt comment names", () => {
    const files = readdirSync(join(repo, "docs/reference")).filter((f) => f.endsWith(".md") && !authoredExamples.has(f));
    expect(files.length).toBeGreaterThan(0);
    const problems: string[] = [];
    let blocks = 0;
    for (const f of files) {
      const text = readFileSync(join(repo, "docs/reference", f), "utf8");
      for (const m of text.matchAll(/(?:^|\n)([^\n]*)\n```[^\n]*\n([\s\S]*?)```/g)) {
        blocks++;
        const source = m[1]!.match(/^<!-- excerpt: (\S+) -->$/)?.[1];
        if (!source) problems.push(`${f}: a block without <!-- excerpt: path --> before it: ${m[2]!.split("\n")[0]}`);
        else if (!existsSync(join(repo, source))) problems.push(`${f}: ${source} does not exist`);
        else if (!readFileSync(join(repo, source), "utf8").includes(m[2]!)) problems.push(`${f}: not in ${source}: ${m[2]!.split("\n")[0]}`);
      }
    }
    expect(problems).toEqual([]);
    expect(blocks).toBeGreaterThan(0);
  });
});
