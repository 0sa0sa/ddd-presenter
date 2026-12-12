/** Z3 proofs of stored versions (docs/09 §29). */
import type { Analysis, ProofReport } from "@ddd/core";
import { verifyModel } from "@ddd/verify";
import type { Hono } from "hono";
import { type Artifact, modelHash } from "../artifacts.ts";
import type { Deps } from "../deps.ts";
import { errorBody, fail, type Env } from "../http.ts";
import { BusyError, DeadlineError, jobQueue } from "../jobs.ts";

const PROOF_BUSY = "Another proof is running; try again shortly";

type ProofOutcome = { report: ProofReport | null; reason?: "invalid" | "failed" | "timeout" | "busy" };

const outcomeOf = (a: Artifact): ProofOutcome => (a.ok ? { report: JSON.parse(a.json!) as ProofReport } : { report: null, reason: "invalid" });

export function proofsRoutes(app: Hono<Env>, deps: Deps): void {
  const { options, artifacts, loadProject, latestVersion, versionYaml, validate } = deps;

  const proofOptions = options.proofs ?? {};
  const verify = proofOptions.verify ?? ((analysis: Analysis, limits: { deadlineMs: number; signal: AbortSignal }) => verifyModel(analysis, limits));
  /** How long a request waits for a running proof before answering "running" (Bun closes idle requests after 10 s). */
  const proofWaitMs = proofOptions.waitMs ?? 8000;
  const proofBudgetMs = proofOptions.budgetMs ?? 60_000;
  /**
   * Z3 runs one query at a time per process: one job runs, a few wait, more are refused. Jobs are keyed by the hash of
   * the model text. The verifier stops asking new questions at the budget and returns a `partial` report; a query
   * already in Z3 cannot be interrupted, so after a grace period the answer is "timeout" and the job keeps its slot
   * until it ends (a complete report that arrives late is still stored).
   */
  const proofJobs = jobQueue({ concurrency: 1, queue: proofOptions.queue ?? 4, deadlineMs: proofBudgetMs + Math.min(proofBudgetMs, 5000) });
  /** The unfinished job each project started: one at a time per project, so one project cannot fill the queue. */
  const jobOfProject = new Map<string, string>();

  const settled = (job: Promise<ProofReport>): Promise<ProofOutcome> =>
    job.then(
      (report) => ({ report }),
      (e) => {
        if (e instanceof BusyError) return { report: null, reason: "busy" };
        if (e instanceof DeadlineError) return { report: null, reason: "timeout" };
        console.error("verification failed:", (e as Error).message);
        return { report: null, reason: "failed" };
      },
    );

  /** Only complete reports are stored; partial reports, failures, timeouts and a full queue are tried again next time. */
  const startProof = (projectId: string, version: number, hash: string, analysis: Analysis): Promise<ProofReport> => {
    jobOfProject.set(projectId, hash);
    const done = () => {
      if (jobOfProject.get(projectId) === hash) jobOfProject.delete(projectId);
    };
    const job = proofJobs.run(hash, async (signal) => {
      try {
        const report = await verify(analysis, { deadlineMs: proofBudgetMs, signal });
        if (!report.partial) artifacts.put(projectId, version, "proof", hash, { ok: true, json: JSON.stringify(report) });
        return report;
      } finally {
        done();
      }
    });
    job.catch((e) => e instanceof BusyError && done());
    return job;
  };

  /** A stored result of this version, or of the same text in another version or project (then stored for this one too). */
  const storedOutcome = (projectId: string, version: number, hash: string): ProofOutcome | undefined => {
    const own = artifacts.get(projectId, version, "proof");
    if (own) return outcomeOf(own);
    const same = artifacts.byHash("proof", hash);
    if (!same) return undefined;
    artifacts.put(projectId, version, "proof", hash, same);
    return outcomeOf(same);
  };

  app.get("/api/projects/:projectId/proofs", async (c) => {
    const { project } = loadProject(c);
    const q = c.req.query("version");
    const version = q === undefined ? latestVersion(project.id)!.version : Number(q);
    if (!Number.isInteger(version) || version < 1) fail(400, "invalid_request", "version must be a positive integer");
    if (proofOptions.enabled === false) return c.json({ version, report: null, reason: "off" });
    const yaml = versionYaml(project.id, version);
    const hash = modelHash(yaml);
    const stored = storedOutcome(project.id, version, hash);
    if (stored) return c.json({ version, ...stored });
    let job = proofJobs.get<ProofReport>(hash);
    if (!job) {
      const r = validate(yaml);
      if (!r.ok || !r.analysis) {
        artifacts.put(project.id, version, "proof", hash, { ok: false, json: null });
        return c.json({ version, report: null, reason: "invalid" });
      }
      if (jobOfProject.has(project.id)) return c.json({ version, report: null, reason: "busy", ...errorBody("busy", PROOF_BUSY) }, 429);
      job = startProof(project.id, version, hash, r.analysis);
    }
    const done = await Promise.race([settled(job), new Promise<undefined>((r) => setTimeout(r, proofWaitMs, undefined))]);
    if (!done) return c.json({ version, report: null, reason: "running" }, 202);
    if (done.reason === "busy") return c.json({ version, ...done, ...errorBody("busy", PROOF_BUSY) }, 429);
    return c.json({ version, ...done });
  });
}
