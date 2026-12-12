/**
 * Results that are a pure function of a stored version's text, kept in `version_artifacts` so no version is
 * generated or proved twice, across requests and restarts. A row counts only when the code that made it (`producer`)
 * is the running one; a newer generator or verifier recomputes it.
 */
import { GENERATOR_VERSION } from "@ddd/generator";
import verifyPackage from "@ddd/verify/package.json";
import type { Database } from "bun:sqlite";
import { now } from "./db.ts";

/** `generates`: whether the version generates code. `proof`: its Z3 report (`ok` = 0 when the model is invalid). */
export type ArtifactKind = "generates" | "proof";

export const PRODUCERS: Record<ArtifactKind, string> = {
  generates: `@ddd/generator ${GENERATOR_VERSION}`,
  proof: `@ddd/verify ${verifyPackage.version}`,
};

export interface Artifact {
  ok: boolean;
  json: string | null;
}

export const modelHash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export type Artifacts = ReturnType<typeof versionArtifacts>;

export function versionArtifacts(db: Database) {
  type Row = { ok: number; json: string | null };
  const artifact = (r: Row | null): Artifact | undefined => (r ? { ok: r.ok === 1, json: r.json } : undefined);
  return {
    get: (projectId: string, version: number, kind: ArtifactKind) =>
      artifact(db.query("SELECT ok, json FROM version_artifacts WHERE project_id = ? AND version = ? AND kind = ? AND producer = ?").get(projectId, version, kind, PRODUCERS[kind]) as Row | null),
    /** The result of the same text in any version of any project (the text is all it depends on). */
    byHash: (kind: ArtifactKind, hash: string) =>
      artifact(db.query("SELECT ok, json FROM version_artifacts WHERE kind = ? AND model_hash = ? AND producer = ? LIMIT 1").get(kind, hash, PRODUCERS[kind]) as Row | null),
    put(projectId: string, version: number, kind: ArtifactKind, hash: string, a: Artifact) {
      db.query(
        `INSERT INTO version_artifacts (project_id, version, kind, producer, model_hash, ok, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, version, kind) DO UPDATE SET producer = excluded.producer, model_hash = excluded.model_hash, ok = excluded.ok, json = excluded.json, created_at = excluded.created_at`,
      ).run(projectId, version, kind, PRODUCERS[kind], hash, a.ok ? 1 : 0, a.json, now());
    },
  };
}
