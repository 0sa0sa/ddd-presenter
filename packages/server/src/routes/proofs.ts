/** Z3 proofs of stored versions (docs/09 §29). */
import type { Analysis, ProofReport } from "@ddd/core";
import { verifyModel } from "@ddd/verify";
import type { Hono } from "hono";
import { AiBusyError, limiter } from "../ai.ts";
import type { Deps } from "../deps.ts";
import { errorBody, fail, type Env } from "../http.ts";

const PROOF_BUSY = "Another proof is running; try again shortly";

export function proofsRoutes(app: Hono<Env>, deps: Deps): void {
  const { options, loadProject, latestVersion, versionYaml, validate } = deps;

  type ProofOutcome = { report: ProofReport | null; reason?: "invalid" | "failed" | "timeout" | "busy" };
  const proofOptions = options.proofs ?? {};
  const verify = proofOptions.verify ?? ((analysis: Analysis, limits: { deadlineMs: number; signal: AbortSignal }) => verifyModel(analysis, limits));
  /** How long a request waits for a running proof before answering "running" (Bun closes idle requests after 10 s). */
  const proofWaitMs = proofOptions.waitMs ?? 8000;
  const proofBudgetMs = proofOptions.budgetMs ?? 60_000;
  /** Z3 runs one query at a time per process: one job runs, a few wait, more are refused. */
  const proofSlot = limiter(1, proofOptions.queue ?? 4);
  /**
   * Finished reports by the SHA-256 of the model text (a report depends on nothing else, so the same text in another
   * version or project is not proved again); the most recent 50 are kept.
   */
  const proofReports = new Map<string, ProofOutcome>();
  /** Jobs not finished yet, by key and by the project that started them. They are never evicted, so a key never runs twice at once. */
  const proofJobs = new Map<string, Promise<ProofOutcome>>();
  const proofJobOfProject = new Map<string, string>();
  const keepReport = (key: string, outcome: ProofOutcome) => {
    proofReports.set(key, outcome);
    while (proofReports.size > 50) proofReports.delete(proofReports.keys().next().value!);
  };

  /**
   * Starts the proof of a version. The verifier stops asking new questions at the budget and returns a `partial`
   * report; a query already in Z3 cannot be interrupted, so after a grace period the answer is "timeout" and the job
   * keeps its slot until it ends (a complete report that arrives late is still kept).
   * Partial reports, failures, timeouts and a full queue are not kept: the next request tries again.
   */
  const startProof = (projectId: string, key: string, analysis: Analysis): Promise<ProofOutcome> => {
    let answer!: (o: ProofOutcome) => void;
    const outcome = new Promise<ProofOutcome>((r) => (answer = r));
    proofJobs.set(key, outcome);
    proofJobOfProject.set(projectId, key);
    proofSlot(async () => {
      const stop = new AbortController();
      const timer = setTimeout(() => {
        answer({ report: null, reason: "timeout" });
        stop.abort();
      }, proofBudgetMs + Math.min(proofBudgetMs, 5000));
      try {
        const report = await verify(analysis, { deadlineMs: proofBudgetMs, signal: stop.signal });
        if (!report.partial) keepReport(key, { report });
        answer({ report });
      } catch (e) {
        console.error("verification failed:", (e as Error).message);
        answer({ report: null, reason: "failed" });
      } finally {
        clearTimeout(timer);
      }
    })
      .catch((e) => answer({ report: null, reason: e instanceof AiBusyError ? "busy" : "failed" }))
      .finally(() => {
        proofJobs.delete(key);
        if (proofJobOfProject.get(projectId) === key) proofJobOfProject.delete(projectId);
      });
    return outcome;
  };

  app.get("/api/projects/:projectId/proofs", async (c) => {
    const { project } = loadProject(c);
    const q = c.req.query("version");
    const version = q === undefined ? latestVersion(project.id)!.version : Number(q);
    if (!Number.isInteger(version) || version < 1) fail(400, "invalid_request", "version must be a positive integer");
    if (proofOptions.enabled === false) return c.json({ version, report: null, reason: "off" });
    const yaml = versionYaml(project.id, version);
    const key = new Bun.CryptoHasher("sha256").update(yaml).digest("hex");
    const kept = proofReports.get(key);
    if (kept) return c.json({ version, ...kept });
    let job = proofJobs.get(key);
    if (!job) {
      const r = validate(yaml);
      if (!r.ok || !r.analysis) {
        keepReport(key, { report: null, reason: "invalid" });
        return c.json({ version, report: null, reason: "invalid" });
      }
      if (proofJobOfProject.has(project.id)) return c.json({ version, report: null, reason: "busy", ...errorBody("busy", PROOF_BUSY) }, 429);
      job = startProof(project.id, key, r.analysis);
    }
    const done = await Promise.race([job, new Promise<undefined>((r) => setTimeout(r, proofWaitMs, undefined))]);
    if (!done) return c.json({ version, report: null, reason: "running" }, 202);
    if (done.reason === "busy") return c.json({ version, ...done, ...errorBody("busy", PROOF_BUSY) }, 429);
    return c.json({ version, ...done });
  });
}
