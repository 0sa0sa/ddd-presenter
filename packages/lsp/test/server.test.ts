/** Speaks LSP (JSON-RPC over stdio) to the real server process, as VS Code does. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { splitModelText } from "@ddd/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");
const SOURCE = join(import.meta.dir, "../src/server.ts");
const BUNDLE = join(import.meta.dir, "../../vscode/dist/server.cjs");
const URI = "file:///tmp/model.ddd.yaml";

/** A text with LSP text edits applied (the edits of one file do not overlap). */
function applyLspEdits(text: string, edits: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]): string {
  const lines = text.split("\n");
  const offset = (p: { line: number; character: number }) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  return [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start)).reduce((t, e) => t.slice(0, offset(e.range.start)) + e.newText + t.slice(offset(e.range.end)), text);
}

class Client {
  private buf = Buffer.alloc(0);
  private id = 0;
  private pending = new Map<number, (msg: any) => void>();
  readonly notifications: any[] = [];
  private waiters: ((msg: any) => boolean)[] = [];

  constructor(readonly proc: ChildProcessWithoutNullStreams) {
    proc.stdout.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const sep = this.buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const len = Number(/Content-Length: (\d+)/i.exec(this.buf.subarray(0, sep).toString())![1]);
        if (this.buf.length < sep + 4 + len) return;
        const msg = JSON.parse(this.buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
        this.buf = this.buf.subarray(sep + 4 + len);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)!(msg);
          this.pending.delete(msg.id);
        } else if (msg.method) {
          this.notifications.push(msg);
          this.waiters = this.waiters.filter((w) => !w(msg));
        }
      }
    });
  }

  private write(msg: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }

  request(method: string, params: unknown): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  waitFor(pred: (msg: any) => boolean, timeoutMs = 5000): Promise<any> {
    const found = this.notifications.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for notification")), timeoutMs);
      this.waiters.push((msg) => {
        if (!pred(msg)) return false;
        clearTimeout(timer);
        resolve(msg);
        return true;
      });
    });
  }
}

function positionOf(text: string, needle: string, delta: number): { line: number; character: number } {
  const offset = text.indexOf(needle) + delta;
  const before = text.slice(0, offset).split("\n");
  return { line: before.length - 1, character: before[before.length - 1]!.length };
}

const runs: [string, string[]][] = [["TypeScript source (bun)", ["bun", SOURCE, "--stdio"]]];
if (existsSync(BUNDLE)) runs.push(["VS Code bundle (node)", ["node", BUNDLE, "--stdio"]]);

describe.each(runs)("language server: %s", (_label, cmd) => {
  let client: Client;

  beforeAll(async () => {
    client = new Client(spawn(cmd[0]!, cmd.slice(1), { stdio: "pipe" }));
    const init = await client.request("initialize", { processId: null, rootUri: null, capabilities: {} });
    expect(init.result.capabilities.completionProvider).toBeDefined();
    client.notify("initialized", {});
    client.notify("textDocument/didOpen", { textDocument: { uri: URI, languageId: "ddd-yaml", version: 1, text: SAMPLE } });
  });

  afterAll(() => client.proc.kill());

  test("publishes diagnostics on open and on change", async () => {
    const first = await client.waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 1);
    expect(first.params.diagnostics.filter((d: any) => d.severity === 1)).toEqual([]);
    const broken = SAMPLE.replace("error: InvitationNotDeliverable", "error: Missing");
    client.notify("textDocument/didChange", { textDocument: { uri: URI, version: 2 }, contentChanges: [{ text: broken }] });
    const second = await client.waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 2);
    const err = second.params.diagnostics.find((d: any) => d.code === "unknown-error");
    expect(err.severity).toBe(1);
    expect(err.range.start.line).toBe(positionOf(broken, "error: Missing", 0).line);
    client.notify("textDocument/didChange", { textDocument: { uri: URI, version: 3 }, contentChanges: [{ text: SAMPLE }] });
    await client.waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 3);
  });

  test("completion of enum values inside a rule expression", async () => {
    const r = await client.request("textDocument/completion", { textDocument: { uri: URI }, position: positionOf(SAMPLE, "expression: status == pending\n            error: InvitationAlreadyClosed", 22) });
    const labels = r.result.items.map((i: any) => i.label);
    expect(labels.slice(0, 3).sort()).toEqual(["accepted", "pending", "revoked"]);
    expect(r.result.items[0].textEdit.range.start).toBeDefined();
  });

  test("hover and definition", async () => {
    const pos = positionOf(SAMPLE, "error: InvitationNotDeliverable", 12);
    const h = await client.request("textDocument/hover", { textDocument: { uri: URI }, position: pos });
    expect(h.result.contents.value).toContain("invitation_not_deliverable");
    const d = await client.request("textDocument/definition", { textDocument: { uri: URI }, position: pos });
    expect(d.result.range.start.line).toBe(positionOf(SAMPLE, "- name: InvitationNotDeliverable", 0).line);
  });

  test("prepareRename and rename", async () => {
    const pos = positionOf(SAMPLE, "raises: InvitationAlreadyClosed", 10);
    const prep = await client.request("textDocument/prepareRename", { textDocument: { uri: URI }, position: pos });
    expect(prep.result.placeholder).toBe("InvitationAlreadyClosed");
    const r = await client.request("textDocument/rename", { textDocument: { uri: URI }, position: pos, newName: "InvitationClosed" });
    // Only the names change: one edit per reference.
    expect(r.result.changes[URI].every((e: { newText: string }) => e.newText === "InvitationClosed")).toBe(true);
    const newText = applyLspEdits(SAMPLE, r.result.changes[URI]);
    expect(newText).not.toContain("InvitationAlreadyClosed");
    expect(newText.split("\n").length).toBe(SAMPLE.split("\n").length);
    const bad = await client.request("textDocument/prepareRename", { textDocument: { uri: URI }, position: positionOf(SAMPLE, "name: search_invitations", 8) });
    expect(bad.error.message).toContain("型");
  });

  describe("multi-file model", () => {
    const dir = mkdtempSync(join(tmpdir(), "ddd-lsp-split-"));
    const files = splitModelText(SAMPLE).files;
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    const FLOW = files["cleaning_staff.flow"]!;
    const flowUri = pathToFileURL(join(dir, "cleaning_staff.flow")).toString();
    const protoUri = pathToFileURL(join(dir, "cleaning_staff/v1/cleaning_staff.proto")).toString();
    const diagsFor = (uri: string, pred: (ds: any[]) => boolean) =>
      client.waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri && pred(m.params.diagnostics));

    test("validates the whole project and reports into the file that has the problem", async () => {
      client.notify("textDocument/didOpen", { textDocument: { uri: flowUri, languageId: "ddd-flow", version: 1, text: FLOW } });
      await diagsFor(flowUri, (ds) => ds.length === 0);
      await diagsFor(protoUri, (ds) => ds.length === 0);
      const broken = FLOW.replace("fail EmailBlocked", "fail EmailBlockd");
      client.notify("textDocument/didChange", { textDocument: { uri: flowUri, version: 2 }, contentChanges: [{ text: broken }] });
      const r = await diagsFor(flowUri, (ds) => ds.some((d) => d.code === "unknown-error"));
      expect(r.params.diagnostics[0].range.start.line).toBe(positionOf(broken, "fail EmailBlockd", 0).line);
      client.notify("textDocument/didChange", { textDocument: { uri: flowUri, version: 3 }, contentChanges: [{ text: FLOW }] });
      await diagsFor(flowUri, (ds) => ds.length === 0);
    });

    test("completion, hover and definition across files", async () => {
      const pos = positionOf(FLOW, "fail EmailBlocked", 7);
      const c = await client.request("textDocument/completion", { textDocument: { uri: flowUri }, position: pos });
      const labels = c.result.items.map((i: any) => i.label);
      expect(labels).toContain("EmailBlocked");
      expect(labels).toContain("publish");
      // The names come from the symbol index: fields, enum values and commands too, with what hover shows.
      expect(labels).toEqual(expect.arrayContaining(["expires_at", "pending", "IssueInvitation"]));
      const blocked = c.result.items.find((i: any) => i.label === "EmailBlocked");
      expect(blocked.detail).toBe("error EmailBlocked");
      expect(blocked.documentation.value).toContain("email_blocked");
      const h = await client.request("textDocument/hover", { textDocument: { uri: flowUri }, position: pos });
      expect(h.result.contents.value).toContain("email_blocked");
      const d = await client.request("textDocument/definition", { textDocument: { uri: flowUri }, position: pos });
      expect(d.result.uri).toBe(protoUri);
      expect(d.result.range.start.line).toBe(positionOf(files["cleaning_staff/v1/cleaning_staff.proto"]!, "message EmailBlocked", 0).line);
      const refs = await client.request("textDocument/references", { textDocument: { uri: flowUri }, position: pos, context: { includeDeclaration: true } });
      expect(refs.result.map((x: any) => x.uri.split("/").pop()).sort()).toEqual(["cleaning_staff.flow", "cleaning_staff.proto", "cleaning_staff.scenarios.yaml"]);
    });

    test("a file with a syntax error keeps its names for hover", async () => {
      const domainUri = pathToFileURL(join(dir, "cleaning_staff.domain")).toString();
      const DOMAIN = files["cleaning_staff.domain"]!;
      client.notify("textDocument/didOpen", { textDocument: { uri: domainUri, languageId: "ddd-domain", version: 1, text: DOMAIN + "\naggregate {\n" } });
      await diagsFor(domainUri, (ds) => ds.some((d) => d.code === "syntax"));
      const h = await client.request("textDocument/hover", { textDocument: { uri: flowUri }, position: positionOf(FLOW, "invitation.is_open", 12) });
      expect(h.result.contents.value).toContain("**is_open**() — State guard");
      client.notify("textDocument/didClose", { textDocument: { uri: domainUri } });
      await diagsFor(domainUri, (ds) => ds.length === 0);
    });

    test("a syntax error in the .flow keeps the semantic errors of the .domain", async () => {
      const domainUri = pathToFileURL(join(dir, "cleaning_staff.domain")).toString();
      const DOMAIN = files["cleaning_staff.domain"]!;
      const badDomain = DOMAIN.replace("else InvitationAlreadyClosed", "else InvitationAlreadyClosd");
      client.notify("textDocument/didOpen", { textDocument: { uri: domainUri, languageId: "ddd-domain", version: 1, text: badDomain } });
      await diagsFor(domainUri, (ds) => ds.some((d) => d.code === "unknown-error"));
      const from = client.notifications.length;
      const after = (uri: string) => (m: any) => client.notifications.indexOf(m) >= from && m.method === "textDocument/publishDiagnostics" && m.params.uri === uri;
      const badFlow = FLOW.replace("fail EmailBlocked", "fail EmailBlocked extra");
      client.notify("textDocument/didChange", { textDocument: { uri: flowUri, version: 10 }, contentChanges: [{ text: badFlow }] });
      // Opening the .domain also republishes the (still clean) .flow; wait for the publish that carries this change.
      const flowDiags = await client.waitFor((m) => after(flowUri)(m) && m.params.diagnostics.length > 0);
      expect(flowDiags.params.diagnostics.map((d: any) => [d.code, d.range.start.line])).toEqual([["syntax", positionOf(badFlow, "extra", 0).line]]);
      const domainDiags = await client.waitFor(after(domainUri));
      expect(domainDiags.params.diagnostics.map((d: any) => [d.code, d.range.start.line])).toEqual([["unknown-error", positionOf(badDomain, "InvitationAlreadyClosd", 0).line]]);
      client.notify("textDocument/didChange", { textDocument: { uri: flowUri, version: 11 }, contentChanges: [{ text: FLOW }] });
      client.notify("textDocument/didClose", { textDocument: { uri: domainUri } });
      await diagsFor(flowUri, (ds) => ds.length === 0);
      await diagsFor(domainUri, (ds) => ds.length === 0);
    });

    test("definition goes to the field of the receiver's type, in the file's own context", async () => {
      const staffingUri = pathToFileURL(join(dir, "staffing.flow")).toString();
      const STAFFING = files["staffing.flow"]!;
      client.notify("textDocument/didOpen", { textDocument: { uri: staffingUri, languageId: "ddd-flow", version: 1, text: STAFFING } });
      const d = await client.request("textDocument/definition", { textDocument: { uri: staffingUri }, position: positionOf(STAFFING, "return staff.id", 13) });
      const proto = files["staffing/v1/staffing.proto"]!;
      expect(d.result.uri.endsWith("staffing/v1/staffing.proto")).toBe(true);
      expect(d.result.range.start).toEqual(positionOf(proto, "id = 1", 0));
    });

    test("a nested project is not part of the enclosing one", async () => {
      const nested = join(dir, "nested");
      for (const [p, c] of Object.entries(files)) {
        mkdirSync(dirname(join(nested, p)), { recursive: true });
        writeFileSync(join(nested, p), c);
      }
      const from = client.notifications.length;
      client.notify("textDocument/didChange", { textDocument: { uri: flowUri, version: 4 }, contentChanges: [{ text: FLOW + "\n" }] });
      const r = await client.waitFor((m) => client.notifications.indexOf(m) >= from && m.method === "textDocument/publishDiagnostics" && m.params.uri === flowUri);
      expect(r.params.diagnostics).toEqual([]);
      const leaked = client.notifications.slice(from).filter((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri.includes("/nested/") && m.params.diagnostics.length);
      expect(leaked).toEqual([]);
    });

    test("rename changes every file that names the element", async () => {
      const pos = positionOf(FLOW, "fail EmailBlocked", 7);
      const prep = await client.request("textDocument/prepareRename", { textDocument: { uri: flowUri }, position: pos });
      expect(prep.result.placeholder).toBe("EmailBlocked");
      const r = await client.request("textDocument/rename", { textDocument: { uri: flowUri }, position: pos, newName: "EmailRefused" });
      const uris = Object.keys(r.result.changes).sort();
      expect(uris).toEqual([flowUri, pathToFileURL(join(dir, "cleaning_staff.scenarios.yaml")).toString(), protoUri].sort());
      expect(applyLspEdits(files["cleaning_staff/v1/cleaning_staff.proto"]!, r.result.changes[protoUri])).toContain("message EmailRefused {");
      const bad = await client.request("textDocument/prepareRename", { textDocument: { uri: flowUri }, position: positionOf(FLOW, "(email, valid_until)", 2) });
      expect(bad.error.message).toBeDefined();
    });
  });
});
