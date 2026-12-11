import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, openDatabase } from "../src/db.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A database file as a server before `version_artifacts` (migration 12) left it. */
function databaseBeforeArtifacts(): string {
  const dir = mkdtempSync(join(tmpdir(), "ddd-db-"));
  dirs.push(dir);
  const path = join(dir, "ddd.sqlite");
  const db = new Database(path, { create: true, strict: true });
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY)");
  MIGRATIONS.slice(0, 11).forEach((sql, i) => {
    db.exec(sql);
    db.query("INSERT INTO schema_migrations (version) VALUES (?)").run(i + 1);
  });
  const at = "2026-01-01T00:00:00.000Z";
  db.exec(`INSERT INTO workspaces (id, name, created_at) VALUES ('w', 'w', '${at}')`);
  for (const p of ["arranged", "untouched"]) {
    db.exec(`INSERT INTO projects (id, workspace_id, name, created_at) VALUES ('${p}', 'w', '${p}', '${at}')`);
    db.exec(`INSERT INTO model_versions (project_id, version, yaml, created_at, generates) VALUES ('${p}', 1, 'x', '${at}', 0)`);
  }
  db.exec(`INSERT INTO layouts (project_id, json, updated_at) VALUES ('arranged', '{"Ordering/Order":{"x":10,"y":20}}', '${at}')`);
  db.exec(`INSERT INTO layouts (project_id, json, updated_at) VALUES ('untouched', '{}', '${at}')`);
  db.exec(`INSERT INTO architecture_layouts (project_id, level, version, json, updated_at) VALUES ('arranged', 'system', 3, '{"ctx:Ordering":{"x":1,"y":2}}', '${at}')`);
  db.close();
  return path;
}

test("saved positions of the domain diagram move to the architecture layout's domain level", () => {
  const db = openDatabase(databaseBeforeArtifacts());
  expect(db.query("SELECT project_id, level, version, json FROM architecture_layouts ORDER BY project_id, level").all()).toEqual([
    { project_id: "arranged", level: "domain", version: 1, json: '{"Ordering/Order":{"x":10,"y":20}}' },
    { project_id: "arranged", level: "system", version: 3, json: '{"ctx:Ordering":{"x":1,"y":2}}' },
  ]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'layouts'").all()).toEqual([]);
});

test("the generates column gives way to version_artifacts, and artifacts go with their project", () => {
  const db = openDatabase(databaseBeforeArtifacts());
  expect((db.query("SELECT * FROM model_versions WHERE project_id = 'arranged'").get() as object)).not.toHaveProperty("generates");
  db.exec(`INSERT INTO version_artifacts (project_id, version, kind, producer, model_hash, ok, json, created_at) VALUES ('arranged', 1, 'proof', 'p', 'h', 1, '{}', 'now')`);
  db.exec("DELETE FROM projects WHERE id = 'arranged'");
  expect(db.query("SELECT COUNT(*) AS n FROM version_artifacts").get()).toEqual({ n: 0 });
});
