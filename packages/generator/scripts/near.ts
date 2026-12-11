/**
 * Near-duplicate emitters across the two targets: every function in `src/python` paired with every function in
 * `src/typescript`, scored by the token similarity of their bodies. A pair that scores high is one decision written
 * twice; the shared part belongs in a plan both targets render (`test-plan.ts`, `policy-plan.ts`, `shared.ts`, …).
 *
 *   bun packages/generator/scripts/near.ts [--top N] [--min-tokens N] [--fail-above X] [--src DIR]
 *
 * Functions are `function` declarations and block-bodied arrows bound by `const`, nested ones included. Each string
 * and each template chunk is one token with its text, numbers become NUM, comments are dropped. Score =
 * 2 * LCS / (|a| + |b|) over the body tokens, the ratio of Python's difflib. Functions shorter than --min-tokens
 * (default 40) are skipped: short helpers match by accident.
 *
 * Exit 1 when a pair not in ALLOWED scores above --fail-above (default 0.85). Two functions that do different jobs
 * reach 0.80 from the shared idioms alone (`c.line`, `imp.from`, a file's assembly: python useCasesFile ~ typescript
 * aggregatesFile), and two renderers of one shared plan land between 0.70 and 0.83. Every pair measured above 0.85
 * decided something twice, except the two in ALLOWED.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const SRC = args.includes("--src") ? args[args.indexOf("--src") + 1]! : join(import.meta.dir, "../src");
const opt = (name: string, fallback: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const top = opt("--top", 15);
const minTokens = opt("--min-tokens", 40);
const failAbove = opt("--fail-above", 0.85);

/** Pairs above the threshold that only render: the decision is shared already, what is left is target syntax. */
const ALLOWED: { py: string; ts: string; reason: string }[] = [
  { py: "python/tests.ts:importError", ts: "typescript/tests.ts:importError", reason: "renders errorHome (shared.ts) as an import" },
  { py: "python/application.ts:useCasesFile", ts: "typescript/application.ts:useCasesFile", reason: "file assembly; an unrelated file function scores 0.80" },
];
const allowed = (p: { py: Fn; ts: Fn }) => ALLOWED.find((a) => a.py === p.py.label && a.ts === p.ts.label);

const PUNCT = ["===", "!==", "...", "**=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "**"];
const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "&&", "||", "??", "return", "=>"]);

/** Tokens of TypeScript source: a string or template chunk is one token, a number is NUM, comments are dropped. */
function tokenize(src: string): string[] {
  const out: string[] = [];
  /** Brace depth per open template `${`, so the matching `}` resumes the template. */
  const templates: number[] = [];
  let braces = 0;
  let i = 0;
  const template = () => {
    const start = i;
    for (; i < src.length; i++) {
      if (src[i] === "\\") i++;
      else if (src[i] === "`") return out.push(`\`${src.slice(start, i++)}\``);
      else if (src[i] === "$" && src[i + 1] === "{") {
        out.push(`\`${src.slice(start, i)}\${`);
        i += 2;
        templates.push(braces);
        return;
      }
    }
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) i++;
    else if (src.startsWith("//", i)) i = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
    else if (src.startsWith("/*", i)) i = src.indexOf("*/", i + 2) + 2;
    else if (ch === '"' || ch === "'") {
      const start = i;
      for (i++; src[i] !== ch; i++) if (src[i] === "\\") i++;
      out.push(src.slice(start, ++i));
    } else if (ch === "`") {
      i++;
      template();
    } else if (ch === "}" && templates.length > 0 && templates[templates.length - 1] === braces) {
      templates.pop();
      i++;
      template();
    } else if (/[0-9]/.test(ch)) {
      i = i + /^[0-9][0-9_a-zA-Z.]*/.exec(src.slice(i))![0].length;
      out.push("NUM");
    } else if (/[A-Za-z_$]/.test(ch)) {
      const word = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))![0];
      out.push(word);
      i += word.length;
    } else if (ch === "/" && (out.length === 0 || REGEX_AFTER.has(out[out.length - 1]!))) {
      for (i++; src[i] !== "/"; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") while (src[++i] !== "]") if (src[i] === "\\") i++;
      }
      i = i + 1 + /^[a-z]*/.exec(src.slice(i + 1))![0].length;
      out.push("REGEX");
    } else {
      const p = PUNCT.find((x) => src.startsWith(x, i)) ?? ch;
      if (p === "{") braces++;
      if (p === "}") braces--;
      out.push(p);
      i += p.length;
    }
  }
  return out;
}

interface Fn {
  readonly label: string;
  readonly tokens: string[];
}

/** Index one past the bracket that closes the one at `open`. */
function close(tokens: string[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i] === "(" || tokens[i] === "[" || tokens[i] === "{") depth++;
    else if (tokens[i] === ")" || tokens[i] === "]" || tokens[i] === "}") if (--depth === 0) return i + 1;
  }
  return tokens.length;
}

/** The body `{` after a parameter list ending at `from`: the first `{` at depth 0 that does not open an object type. */
function bodyStart(tokens: string[], from: number): number {
  for (let i = from; i < tokens.length; ) {
    const t = tokens[i]!;
    if (t === "{" && !([":", "|", "&", "<", ","] as string[]).includes(tokens[i - 1]!)) return i;
    if (t === "(" || t === "[" || t === "{") i = close(tokens, i);
    else if (t === ";" || t === "=") return -1;
    else i++;
  }
  return -1;
}

function functions(dir: string): Fn[] {
  const found: Fn[] = [];
  for (const name of readdirSync(join(SRC, dir)).sort()) {
    if (!name.endsWith(".ts")) continue;
    const tokens = tokenize(readFileSync(join(SRC, dir, name), "utf8"));
    const add = (fnName: string, start: number) => {
      if (start >= 0) found.push({ label: `${dir}/${name}:${fnName}`, tokens: tokens.slice(start, close(tokens, start)) });
    };
    for (let i = 0; i < tokens.length - 3; i++) {
      if (tokens[i] === "function" && tokens[i + 1] !== "(") {
        const params = tokens.indexOf("(", i);
        add(tokens[i + 1]!, bodyStart(tokens, close(tokens, params)));
      } else if ((tokens[i] === "const" || tokens[i] === "let") && tokens[i + 2] === "=" && (tokens[i + 3] === "(" || tokens[i + 3] === "async")) {
        const params = tokens.indexOf("(", i);
        let j = close(tokens, params);
        if (tokens[j] === ":") j = tokens.indexOf("=>", j);
        if (tokens[j] === "=>" && tokens[j + 1] === "{") add(tokens[i + 1]!, j + 1);
      }
    }
  }
  return found.filter((f) => f.tokens.length >= minTokens);
}

function counts(tokens: number[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/** Upper bound of the ratio from the multiset intersection (difflib's quick_ratio). */
function quickRatio(a: Map<number, number>, b: Map<number, number>, total: number): number {
  let common = 0;
  for (const [t, n] of a) common += Math.min(n, b.get(t) ?? 0);
  return (2 * common) / total;
}

function lcs(a: number[], b: number[]): number {
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}

const ids = new Map<string, number>();
const encoded = (dir: string) =>
  functions(dir).map((f) => {
    const enc = f.tokens.map((t) => ids.get(t) ?? (ids.set(t, ids.size), ids.size - 1));
    return { f, enc, counts: counts(enc) };
  });
const py = encoded("python");
const tsFns = encoded("typescript");

const floor = 0.3;
const pairs: { py: Fn; ts: Fn; score: number }[] = [];
for (const p of py) {
  for (const t of tsFns) {
    const total = p.enc.length + t.enc.length;
    if ((2 * Math.min(p.enc.length, t.enc.length)) / total < floor || quickRatio(p.counts, t.counts, total) < floor) continue;
    pairs.push({ py: p.f, ts: t.f, score: (2 * lcs(p.enc, t.enc)) / total });
  }
}
pairs.sort((x, y) => y.score - x.score || x.py.label.localeCompare(y.py.label));
const identical = pairs.filter((p) => p.score === 1).length;

console.log(`${py.length} Python and ${tsFns.length} TypeScript functions of ${minTokens}+ tokens; ${identical} identical bodies`);
console.log("score  tokens py/ts  python ~ typescript");
for (const p of pairs.slice(0, top)) {
  const allow = allowed(p);
  console.log(`${p.score.toFixed(2)}   ${String(p.py.tokens.length).padStart(5)}/${String(p.ts.tokens.length).padEnd(5)}  ${p.py.label} ~ ${p.ts.label}${allow ? `  (allowed: ${allow.reason})` : ""}`);
}
const over = pairs.filter((p) => p.score > failAbove && !allowed(p));
if (over.length > 0) {
  console.error(`${over.length} pair(s) above ${failAbove}: ${over.map((p) => `${p.py.label} ~ ${p.ts.label}`).join(", ")}`);
  process.exit(1);
}
