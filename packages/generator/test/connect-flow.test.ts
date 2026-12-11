/**
 * Both targets serve a procedure through the service plan's flow (service-plan.ts, docs/13 §2.4): rate limits per
 * client IP or for everyone before authentication, then authentication, then rate limits per principal. The same
 * anonymous flood goes to the generated TypeScript Connect handler and the generated Python Connect WSGI app; each
 * reports the Connect status, code and RateLimit header of every reply and how often the authenticator ran.
 */
import { describe, expect, test } from "bun:test";
import { validateModelText } from "@ddd/core";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generate } from "../src/index.ts";
import { TS_API_DEPENDENCIES, TS_DEPENDENCIES, TS_PROPERTY_DEPENDENCIES, TS_SECURITY_DEPENDENCIES } from "../src/typescript/index.ts";
import { installDependencies, run, writeProject } from "./ts-project.ts";

const VENV = join(import.meta.dir, "../../../examples/cleaning-platform/.venv/bin/python");
/** The same dependency cache as cross-target.test.ts. */
const DEPS = installDependencies({ ...TS_DEPENDENCIES, ...TS_API_DEPENDENCIES, ...TS_SECURITY_DEPENDENCIES, ...TS_PROPERTY_DEPENDENCIES }, "ddd-ts-deps");

const useCase = (name: string, by: string) => `      - name: ${name}
        command: ${name.replace(/(^|_)(\w)/g, (_, __, c: string) => c.toUpperCase())}
        authorize: { roles: [staff] }
        rate_limit: { requests: 2, per: minute, by: ${by} }
        input: [{ name: job_id, type: UUID }]
        steps:
          - load: { aggregate: Job, by: job_id, as: job, not_found: JobNotFound }
          - return: job.open
`;

const MODEL = (target: "python" | "typescript") => `schema_version: 1
project: limits
generation:
  package: limits
  target: ${target}
  python: { connect: true, base_path: /rpc }
  typescript:
    api: { base_path: /rpc, connect: true }
security:
  roles: [staff]
  principal: { id: String }
  authentication: { scheme: bearer_jwt, issuer: https://auth.example.com/, audience: limits, algorithms: [RS256] }
contexts:
  - name: L
    errors:
      - { name: JobNotFound, code: job_not_found, message: job not found }
    aggregates:
      - name: Job
        identity: id
        authorize: { roles: [staff] }
        fields:
          - { name: id, type: UUID }
          - { name: open, type: Boolean }
    use_cases:
${useCase("by_ip", "ip")}${useCase("by_global", "global")}${useCase("by_principal", "principal")}`;

const PROCEDURES = ["ByIp", "ByGlobal", "ByPrincipal"].map((m) => `/rpc/l.v1.LService/${m}`);
const FLOOD = 3;

function files(target: "python" | "typescript") {
  const text = MODEL(target);
  const r = validateModelText(text);
  expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return generate(r.analysis!, text).files;
}

const TS_SCRIPT = `
import { createConnectHandler } from "./src/limits/generated/api/connect.js";
const out: Record<string, unknown> = {};
for (const path of JSON.parse(process.argv[2]!) as string[]) {
  let authentications = 0;
  const handler = createConnectHandler({}, {
    authenticate: async () => {
      authentications += 1;
      return null;
    },
    clientIp: () => "203.0.113.9",
  });
  const replies = [];
  for (let i = 0; i < ${FLOOD}; i++) {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    const response = await handler(new Request("http://localhost" + path, init));
    const body = (await response.json()) as { code: string };
    replies.push([response.status, body.code, response.headers.get("ratelimit")]);
  }
  out[path] = { replies, authentications };
}
console.log(JSON.stringify(out));
`;

const PY_SCRIPT = `
import io, json, sys
from limits.generated.connect import create_connect_app, PROCEDURES

out = {}
for path in json.loads(sys.argv[1]):
    calls = []
    app = create_connect_app(
        {p.service: object() for p in PROCEDURES.values()},
        authenticate=lambda authorization: calls.append(authorization),
    )
    replies = []
    for _ in range(${FLOOD}):
        seen = {}
        environ = {
            "REQUEST_METHOD": "POST",
            "PATH_INFO": path,
            "CONTENT_TYPE": "application/json",
            "CONTENT_LENGTH": "2",
            "REMOTE_ADDR": "203.0.113.9",
            "wsgi.input": io.BytesIO(b"{}"),
        }
        body = b"".join(app(environ, lambda status, headers: seen.update(status=status, headers=headers)))
        headers = {k.lower(): v for k, v in seen["headers"]}
        replies.append([int(seen["status"].split()[0]), json.loads(body)["code"], headers.get("ratelimit")])
    out[path] = {"replies": replies, "authentications": len(calls)}
print(json.dumps(out))
`;

function runTypeScript(): unknown {
  const dir = writeProject([...files("typescript"), { path: "flood.ts", content: TS_SCRIPT }], DEPS.dir!, "ddd-flow-ts-");
  try {
    const r = run(["bun", "flood.ts", JSON.stringify(PROCEDURES)], dir);
    expect(r.code).toBe(0);
    return JSON.parse(r.out.trim().split("\n").at(-1)!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPython(): unknown {
  const dir = mkdtempSync(join(tmpdir(), "ddd-flow-py-"));
  try {
    for (const f of [...files("python"), { path: "flood.py", content: PY_SCRIPT }]) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    const r = run([VENV, "flood.py", JSON.stringify(PROCEDURES)], dir, { PYTHONPATH: join(dir, "src") });
    expect(r.out).not.toContain("Traceback");
    expect(r.code).toBe(0);
    const pytest = run([VENV, "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests/generated/test_connect.py", "-k", "limit"], dir, { PYTHONPATH: join(dir, "src") });
    expect(pytest.out).toContain("2 passed");
    return JSON.parse(r.out.trim().split("\n").at(-1)!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!DEPS.dir || !existsSync(VENV))("the generated TypeScript and Python Connect servers follow the service plan", () => {
  test("an anonymous flood: limits per IP or for everyone refuse it before the authenticator runs, a limit per principal never counts it", () => {
    const limited = (name: string) => ({
      replies: [
        [401, "unauthenticated", `"${name}";r=1;t=30`],
        [401, "unauthenticated", `"${name}";r=0;t=60`],
        [429, "resource_exhausted", `"${name}";r=0;t=30`],
      ],
      authentications: 2,
    });
    const expected = {
      [PROCEDURES[0]!]: limited("by_ip"),
      [PROCEDURES[1]!]: limited("by_global"),
      [PROCEDURES[2]!]: { replies: Array(FLOOD).fill([401, "unauthenticated", null]), authentications: FLOOD },
    };
    expect({ typescript: runTypeScript(), python: runPython() }).toEqual({ typescript: expected, python: expected });
  }, 300_000);
});
