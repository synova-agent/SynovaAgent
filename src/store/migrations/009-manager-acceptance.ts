/**
 * 迁移 009 — ManagerAcceptance（#596 / SYNOVA-M1-MANAGER-ACCEPTANCE-1A）。
 *
 * 只新建两张表 + 索引 + 不可变 trigger；不改任何既有表/数据。
 *
 *   manager_acceptances            : 只追加的接受对象（读回 status 派生，不落库）
 *   manager_acceptance_idempotency : (org_id, goal_id, idempotency_key) 唯一的作用域幂等行
 *
 * 不可变: 两张表都对 UPDATE / DELETE 设 RAISE(ABORT) trigger。
 * 幂等: CREATE ... IF NOT EXISTS，fresh DB 与 v8 旧库均可重复执行。
 * 不提供 down migration；回滚用迁移前 .backup。
 *
 * @input v8 或更早的 SQLite 数据库（reconcileSchema 调用）
 * @output 新表/索引/trigger 就绪；schema_version 由 reconcileSchema 记 9
 * @degraded 无；DDL 失败直接上抛，由 reconcileSchema 阻断启动
 * @authority Synova 权威 ManagerAcceptance 存储
 * @not-here 不写 Goal/GoalDecision/既有表；不迁移/回填 c5_commitment_refs
 * @error 任一 DDL 失败 → 抛错（不静默）
 */
import type Database from 'better-sqlite3';
import type { Migration } from '../schema-migration';

const MANAGER_ACCEPTANCE_DDL = `
CREATE TABLE IF NOT EXISTS manager_acceptances (
  acceptance_id            TEXT PRIMARY KEY,
  org_id                   TEXT NOT NULL,
  goal_id                  TEXT NOT NULL,
  goal_content_version     TEXT NOT NULL,
  accepted_by_json         TEXT NOT NULL,
  accepted_at              TEXT NOT NULL,
  declaration              TEXT NOT NULL,
  scope_json               TEXT NOT NULL,
  supersedes_acceptance_id TEXT,
  created_at               TEXT NOT NULL,
  source                   TEXT NOT NULL CHECK (source = 'synova')
);
CREATE INDEX IF NOT EXISTS ix_manager_acceptances_org_goal
  ON manager_acceptances (org_id, goal_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS ix_manager_acceptances_org_goal_version
  ON manager_acceptances (org_id, goal_id, goal_content_version);
CREATE UNIQUE INDEX IF NOT EXISTS ux_manager_acceptances_supersedes
  ON manager_acceptances (org_id, goal_id, supersedes_acceptance_id)
  WHERE supersedes_acceptance_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS manager_acceptance_idempotency (
  org_id          TEXT NOT NULL,
  goal_id         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  body_hash       TEXT NOT NULL,
  acceptance_id   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (org_id, goal_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS ix_manager_acceptance_idempotency_acceptance
  ON manager_acceptance_idempotency (acceptance_id);

CREATE TRIGGER IF NOT EXISTS manager_acceptances_no_update
BEFORE UPDATE ON manager_acceptances
BEGIN
  SELECT RAISE(ABORT, 'manager_acceptances is append-only');
END;

CREATE TRIGGER IF NOT EXISTS manager_acceptances_no_delete
BEFORE DELETE ON manager_acceptances
BEGIN
  SELECT RAISE(ABORT, 'manager_acceptances is append-only');
END;

CREATE TRIGGER IF NOT EXISTS manager_acceptance_idempotency_no_update
BEFORE UPDATE ON manager_acceptance_idempotency
BEGIN
  SELECT RAISE(ABORT, 'manager_acceptance_idempotency is append-only');
END;

CREATE TRIGGER IF NOT EXISTS manager_acceptance_idempotency_no_delete
BEFORE DELETE ON manager_acceptance_idempotency
BEGIN
  SELECT RAISE(ABORT, 'manager_acceptance_idempotency is append-only');
END;
`;

export const managerAcceptanceMigration: Migration = {
  version: 9,
  name: 'manager-acceptance',
  up: (db: Database.Database): void => {
    db.transaction((): void => {
      db.exec(MANAGER_ACCEPTANCE_DDL);
    })();
  },
};
