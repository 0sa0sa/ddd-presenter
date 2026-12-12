import { Database } from "bun:sqlite";

export type Role = "owner" | "editor" | "viewer";
export const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export const MIGRATIONS: string[] = [
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     username TEXT NOT NULL UNIQUE,
     created_at TEXT NOT NULL
   );
   CREATE TABLE sessions (
     token TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );
   CREATE TABLE workspaces (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE TABLE memberships (
     workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
     PRIMARY KEY (workspace_id, user_id)
   );
   CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   );
   CREATE INDEX projects_by_workspace ON projects(workspace_id);
   CREATE TABLE model_versions (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     yaml TEXT NOT NULL,
     message TEXT NOT NULL DEFAULT '',
     author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (project_id, version)
   );
   -- Diagram layout is stored apart from the semantic model (positions never change meaning).
   CREATE TABLE layouts (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     json TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE audit_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     actor_id TEXT,
     action TEXT NOT NULL,
     target TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT '{}',
     at TEXT NOT NULL
   );
   CREATE INDEX audit_by_workspace ON audit_log(workspace_id, id);`,
  // Discovery board (EventStorming). Stored apart from the model; optimistic concurrency via version.
  `CREATE TABLE boards (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     json TEXT NOT NULL,
     updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
     updated_at TEXT NOT NULL
   );`,
  // AI assistance is off until a workspace owner turns it on (FR-035: tenants can disable AI entirely).
  `ALTER TABLE workspaces ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 0;`,
  // Which assistant the workspace uses (api / claude-code / codex); NULL = the first the server offers.
  `ALTER TABLE workspaces ADD COLUMN ai_provider TEXT;`,
  // Several boards per project (e.g. one per workshop or per process). The existing board becomes "main".
  `CREATE TABLE project_boards (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     board_id TEXT NOT NULL,
     name TEXT NOT NULL,
     position INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     version INTEGER NOT NULL DEFAULT 0,
     json TEXT NOT NULL,
     updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
     updated_at TEXT,
     PRIMARY KEY (project_id, board_id)
   );
   INSERT INTO project_boards (project_id, board_id, name, position, created_at, version, json, updated_by, updated_at)
     SELECT project_id, 'main', 'メイン', 0, updated_at, version, json, updated_by, updated_at FROM boards;
   DROP TABLE boards;`,
  // Real accounts: password hashes (Bun.password, argon2id). NULL = no password yet (dev login / SSO users).
  // Sessions issued by the old username-only login are dropped so everyone signs in again under the new rules.
  `ALTER TABLE users ADD COLUMN password_hash TEXT;
   DELETE FROM sessions;
   CREATE INDEX sessions_by_user ON sessions(user_id);
   CREATE INDEX sessions_by_expiry ON sessions(expires_at);`,
  // Who turned AI on: AI stays active only while that user is still allowed to enable it (DDD_AI_ADMINS).
  `ALTER TABLE workspaces ADD COLUMN ai_enabled_by TEXT REFERENCES users(id) ON DELETE SET NULL;
   UPDATE workspaces SET ai_enabled_by = (
     SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = workspaces.id AND m.role = 'owner' ORDER BY u.created_at LIMIT 1
   ) WHERE ai_enabled = 1;`,
  // Positions of the architecture diagram (アーキテクチャ tab), one row per project and level (system, containers,
  // context:<Name>), each with its own version so editors arranging different levels never conflict.
  `CREATE TABLE architecture_layouts (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     level TEXT NOT NULL,
     version INTEGER NOT NULL,
     json TEXT NOT NULL,
     updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (project_id, level)
   );`,
  // A product manager's yes/no answers to the review questions of a project's model (レビュー tab, docs/09 §27),
  // keyed by the question's stable id; the question as it read is kept with the answer.
  `CREATE TABLE review_answers (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     question_id TEXT NOT NULL,
     answer TEXT CHECK (answer IN ('yes', 'no')),
     note TEXT NOT NULL DEFAULT '',
     question_text TEXT NOT NULL DEFAULT '',
     answered_by TEXT REFERENCES users(id) ON DELETE SET NULL,
     answered_at TEXT NOT NULL,
     PRIMARY KEY (project_id, question_id)
   );`,
  // Session tokens are stored as their SHA-256 (accounts.ts sessionKey); the plaintext ones issued before are dropped.
  `DELETE FROM sessions;`,
  // Whether a version generates code: 0 = no (it has errors), 1 = yes, NULL = not known yet. The preview picks its
  // base with it instead of regenerating every earlier draft.
  `ALTER TABLE model_versions ADD COLUMN generates INTEGER;`,
  // Results derived from a stored version (artifacts.ts): whether it generates, and its proof report. Keyed by the
  // version and findable by the SHA-256 of its text; `producer` names the generator or verifier that made the row.
  // The `generates` column moves here; its values are recomputed (once per version) because they carry no producer.
  `CREATE TABLE version_artifacts (
     project_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('generates', 'proof')),
     producer TEXT NOT NULL,
     model_hash TEXT NOT NULL,
     ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
     json TEXT,
     created_at TEXT NOT NULL,
     PRIMARY KEY (project_id, version, kind),
     FOREIGN KEY (project_id, version) REFERENCES model_versions(project_id, version) ON DELETE CASCADE
   );
   CREATE INDEX version_artifacts_by_hash ON version_artifacts(kind, model_hash, producer);
   ALTER TABLE model_versions DROP COLUMN generates;`,
  // The domain diagram is the "domain" level of the architecture diagram (one layout store): its saved positions move
  // there as the level's first version.
  `INSERT INTO architecture_layouts (project_id, level, version, json, updated_by, updated_at)
     SELECT project_id, 'domain', 1, json, NULL, updated_at FROM layouts WHERE json <> '{}';
   DROP TABLE layouts;`,
];

export function openDatabase(path = ":memory:"): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA foreign_keys = ON;");
  // `bun run admin` next to a running server: a writer waits for the other's transaction instead of failing.
  db.exec("PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
  const done = new Set((db.query("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version));
  MIGRATIONS.forEach((sql, i) => {
    if (done.has(i + 1)) return;
    db.transaction(() => {
      db.exec(sql);
      db.query("INSERT INTO schema_migrations (version) VALUES (?)").run(i + 1);
    })();
  });
  return db;
}

export const now = () => new Date().toISOString();
export const newId = () => crypto.randomUUID();
