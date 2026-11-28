import type Database from 'better-sqlite3';
import type { Migration } from '../schema-migration';

const THRESHOLD_VALUES_DDL = `CREATE TABLE IF NOT EXISTS threshold_values (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id          TEXT    NOT NULL,
  sentinel_id     TEXT    NOT NULL,
  metric_key      TEXT    NOT NULL,
  period          TEXT    NOT NULL CHECK (length(period) > 0),   -- YYYY-MM
  warning         REAL    NOT NULL,
  critical        REAL    NOT NULL,
  enhance         REAL,
  unit            TEXT,
  source_type     TEXT    NOT NULL
                   CHECK (source_type IN ('customer_target','customer_measured','calibrated','manual_approved')),
  source_id       TEXT    NOT NULL CHECK (length(source_id) > 0),
  def_version     TEXT    NOT NULL CHECK (length(def_version) > 0),
  record_kind     TEXT    NOT NULL CHECK (record_kind IN ('proposal','effective','revoked')),
  proposal_id     INTEGER,
  supersedes_id   INTEGER,
  idempotency_key TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  reason          TEXT,
  actor_id        TEXT    NOT NULL,
  created_at      TEXT    NOT NULL,
  CHECK (record_kind <> 'effective' OR proposal_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_threshold_values_idem
  ON threshold_values (org_id, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_threshold_effective_proposal
  ON threshold_values (proposal_id) WHERE record_kind = 'effective';
CREATE INDEX IF NOT EXISTS ix_threshold_values_lookup
  ON threshold_values (org_id, sentinel_id, metric_key, period);
CREATE INDEX IF NOT EXISTS ix_threshold_values_kind
  ON threshold_values (record_kind, org_id);
`;

/**
 * @input v7 或全新 SQLite 数据库。
 * @output threshold_values 表及 §5.1 四个索引；重复执行无副作用。
 * @degraded 无；DDL 失败直接上抛。
 * @authority ④ 只追加载体，不包含写入 API。
 * @not-here 不回填、不改旧表、不提供 down migration。
 * @error 任一 DDL 失败由 reconcileSchema 阻断启动；回滚使用迁移前 .backup。
 */
export const thresholdValuesMigration: Migration = {
  version: 8,
  name: 'threshold-values',
  up: (db: Database.Database): void => {
    db.transaction((): void => {
      db.exec(THRESHOLD_VALUES_DDL);
    })();
  },
};
