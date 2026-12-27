/**
 * ManagerAcceptance service — Synova 权威的 ManagerAcceptance v1（#609 负责人接受授权）。
 *
 * 三件事: (1) 认权威 UserStore 的 active 同 org 真人，且 caller 必须是该 Goal **当前**
 *         `responsibleUserId`（唯一授权依据；role/department/displayName/assignedTo 都不是 gate）;
 * (2) 校验 goalContentVersion/declaration/scope/supersedes;
 * (3) 追加不可变记录 + (org,goal,key) 幂等 + 并发只留一条 active + 既有 AuditStore 事件。
 *
 * 接受绑定的 `responsibleAssignmentVersion` 存于 accepted_by_json 内部字段（公开 acceptedBy
 * 仍只有 type/subjectId/displayName/role），负责人/负责人版本/内容版本任一不匹配 → outdated。
 *
 * 不写 Goal / GoalDecision / Goal.status / reviewAt / c5_commitment_refs。
 *
 * @input db + 权威 GOAL 读口 (queryNodesStrict) + 权威 UserStore 读口 + 注入 now
 * @output ManagerAcceptance 读模型 / 带 HTTP 映射的显式失败
 * @degraded 审计写入沿用 AuditStore 降级 (log.warn)，主记录已提交为权威;
 *           任何写事务异常回滚 → 5xx ACCEPTANCE_WRITE_FAILED，不留半条
 * @authority UserStore = 身份真源；GOAL props = 内容/负责人/版本真源；SQLite = 接受真源
 * @not-here 不验 JWT、不读 req.body 身份、不建第二审计账本、不改旧表
 * @error 失败均返回 {ok:false,httpStatus,code,error}; 不抛给路由 (写异常映射 5xx)
 */
import { randomUUID, createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createLogger } from '@synova/logger';
import { AuditStore, type AuditEntryInput } from '../../l4/audit-store';
import { AuditService } from '../audit-service';
import { systemClock } from '../clock';
import { canonicalGoalContentJson, goalContentVersionOf, isGoalContentVersion } from './goal-content-version';
import {
  M1_DECLARATION_V1,
  MANAGER_ACCEPTANCE_GRAPH,
  MANAGER_ACCEPTANCE_SOURCE,
  type ManagerAcceptance,
  type ManagerAcceptanceAcceptedBy,
  type ManagerAcceptanceActorContext,
  type ManagerAcceptanceFailure,
  type ManagerAcceptanceResult,
  type ManagerAcceptanceScope,
  type ManagerAcceptanceStatus,
} from './types';

const log = createLogger('services/manager-acceptance');

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/;
const ALLOWED_BODY_KEYS = new Set(['goalContentVersion', 'declaration', 'scope', 'supersedesAcceptanceId']);

export interface ManagerAcceptanceUserRecord {
  userId: string;
  orgId: string;
  role: string;
  status: string;
  displayName?: string;
  email?: string;
  department?: string;
}

export interface ManagerAcceptanceUserStore {
  getById(userId: string): ManagerAcceptanceUserRecord | null;
}

export interface ManagerAcceptanceGoalStore {
  queryNodesStrict(
    type: string,
    filters?: Record<string, unknown>,
    graph?: string,
  ): Array<{ id: string; type: string; props: Record<string, unknown> }>;
}

export interface ManagerAcceptanceAuditSink {
  log(entry: AuditEntryInput): void;
}

export interface ManagerAcceptanceDeps {
  db: Database.Database;
  goalStore: ManagerAcceptanceGoalStore | null;
  userStore: ManagerAcceptanceUserStore | null;
  now?: () => number;
  auditStore?: ManagerAcceptanceAuditSink | null;
}

export interface ManagerAcceptanceService {
  create(input: {
    actor: ManagerAcceptanceActorContext;
    goalId: string;
    body: unknown;
    idempotencyKey: unknown;
  }): ManagerAcceptanceResult<ManagerAcceptance>;
  list(input: {
    actor: ManagerAcceptanceActorContext;
    goalId: string;
  }): ManagerAcceptanceResult<ManagerAcceptance[]>;
  get(input: {
    actor: ManagerAcceptanceActorContext;
    acceptanceId: string;
  }): ManagerAcceptanceResult<ManagerAcceptance>;
}

interface AcceptanceRow {
  acceptance_id: string;
  org_id: string;
  goal_id: string;
  goal_content_version: string;
  accepted_by_json: string;
  accepted_at: string;
  declaration: string;
  scope_json: string;
  supersedes_acceptance_id: string | null;
  created_at: string;
  source: string;
}

interface IdempotencyRow {
  org_id: string;
  goal_id: string;
  idempotency_key: string;
  body_hash: string;
  acceptance_id: string;
  created_at: string;
}

interface AuthorizedActor {
  subjectId: string;
  orgId: string;
  record: ManagerAcceptanceUserRecord;
}

interface LoadedGoal {
  goalId: string;
  orgId: string;
  ownerDeptId: string;
  goalContentVersion: string;
  responsibleUserId: string | null;
  responsibleAssignmentVersion: number;
}

interface ValidatedCreateBody {
  goalContentVersion: string;
  declaration: string;
  scope: ManagerAcceptanceScope;
  supersedesAcceptanceId?: string;
}

/**
 * accepted_by_json 的内部存储形态：公开四字段 + 不对外暴露的负责人版本。
 * 旧（#596 时代）记录无 responsibleAssignmentVersion → 视为版本缺失，永不 active。
 */
interface StoredAcceptedBy extends ManagerAcceptanceAcceptedBy {
  responsibleAssignmentVersion?: number;
}

function failure(
  httpStatus: number,
  code: ManagerAcceptanceFailure['code'],
  error: string,
): ManagerAcceptanceFailure {
  return { ok: false, httpStatus, code, error, errors: [error] };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY_PATTERN.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** body 结构校验（未知字段 → 422；指定错误码按 order: version → declaration → scope）。 */
export function validateManagerAcceptanceBody(
  raw: unknown,
): { ok: true; body: ValidatedCreateBody } | ManagerAcceptanceFailure {
  if (!isPlainObject(raw)) {
    return failure(400, 'INVALID_BODY', 'request body must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      return failure(422, 'VALIDATION_ERROR', 'request body contains unsupported or server-managed fields');
    }
  }
  const rawVersion = raw.goalContentVersion;
  if (typeof rawVersion !== 'string' || rawVersion.trim().length === 0) {
    return failure(422, 'GOAL_VERSION_REQUIRED', 'goalContentVersion is required');
  }
  const rawDeclaration = raw.declaration;
  if (typeof rawDeclaration !== 'string' || rawDeclaration.trim().length === 0) {
    return failure(422, 'DECLARATION_REQUIRED', 'declaration is required');
  }
  if (rawDeclaration !== M1_DECLARATION_V1) {
    return failure(422, 'DECLARATION_MISMATCH', 'declaration does not match M1_DECLARATION_V1');
  }
  const rawScope = raw.scope;
  if (!isPlainObject(rawScope)) {
    return failure(422, 'SCOPE_INVALID', 'scope must be {kind:"goal_content",goalContentVersion}');
  }
  const scopeKeys = Object.keys(rawScope);
  if (scopeKeys.length !== 2
    || !Object.prototype.hasOwnProperty.call(rawScope, 'kind')
    || !Object.prototype.hasOwnProperty.call(rawScope, 'goalContentVersion')
    || rawScope.kind !== 'goal_content'
    || rawScope.goalContentVersion !== rawVersion) {
    return failure(422, 'SCOPE_INVALID', 'scope must be {kind:"goal_content",goalContentVersion}');
  }
  const body: ValidatedCreateBody = {
    goalContentVersion: rawVersion,
    declaration: rawDeclaration,
    scope: { kind: 'goal_content', goalContentVersion: rawVersion },
  };
  if (Object.prototype.hasOwnProperty.call(raw, 'supersedesAcceptanceId')
    && raw.supersedesAcceptanceId !== undefined) {
    const pointer = raw.supersedesAcceptanceId;
    if (typeof pointer !== 'string' || pointer.trim().length === 0) {
      return failure(409, 'SUPERSEDES_INVALID', 'supersedesAcceptanceId must be a non-empty string');
    }
    body.supersedesAcceptanceId = pointer;
  }
  return { ok: true, body };
}

function bodyFingerprint(body: ValidatedCreateBody): string {
  return sha256Hex(canonicalGoalContentJson({
    goalContentVersion: body.goalContentVersion,
    declaration: body.declaration,
    scope: body.scope,
    ...(body.supersedesAcceptanceId !== undefined
      ? { supersedesAcceptanceId: body.supersedesAcceptanceId }
      : {}),
  }));
}

function authorizeActor(
  deps: ManagerAcceptanceDeps,
  actor: ManagerAcceptanceActorContext,
): { ok: true; actor: AuthorizedActor } | ManagerAcceptanceFailure {
  if (!actor.authenticated || actor.subjectId.trim().length === 0 || actor.orgId.trim().length === 0) {
    return failure(401, 'UNAUTHORIZED', 'authentication is required');
  }
  if (!deps.userStore) {
    log.warn({ code: 'HUMAN_ACTOR_REQUIRED' }, 'UserStore 未装配 — fail-closed');
    return failure(403, 'HUMAN_ACTOR_REQUIRED', 'an authoritative active human user is required');
  }
  let record: ManagerAcceptanceUserRecord | null;
  try {
    record = deps.userStore.getById(actor.subjectId);
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err), subjectId: actor.subjectId }, 'UserStore 读取失败 — fail-closed');
    return failure(403, 'HUMAN_ACTOR_REQUIRED', 'an authoritative active human user is required');
  }
  if (!record || record.status !== 'active') {
    return failure(403, 'HUMAN_ACTOR_REQUIRED', 'an authoritative active human user is required');
  }
  if (record.orgId !== actor.orgId) {
    return failure(403, 'ORG_NOT_ALLOWED', 'actor organization does not match token organization');
  }
  return { ok: true, actor: { subjectId: actor.subjectId, orgId: actor.orgId, record } };
}

function goalShapeValid(props: Record<string, unknown>): boolean {
  return typeof props.goalId === 'string'
    && typeof props.orgId === 'string'
    && typeof props.title === 'string'
    && typeof props.status === 'string'
    && typeof props.priority === 'string'
    && typeof props.ownerDeptId === 'string'
    && typeof props.deadline === 'string'
    && typeof props.createdAt === 'string'
    && Array.isArray(props.metrics);
}

function loadGoal(
  deps: ManagerAcceptanceDeps,
  orgId: string,
  goalId: string,
): { ok: true; goal: LoadedGoal } | ManagerAcceptanceFailure {
  if (!deps.goalStore) {
    return failure(503, 'GRAPH_UNAVAILABLE', 'goal store is unavailable');
  }
  let nodes: Array<{ id: string; type: string; props: Record<string, unknown> }>;
  try {
    nodes = deps.goalStore.queryNodesStrict('GOAL', { goalId }, MANAGER_ACCEPTANCE_GRAPH);
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err), goalId }, 'GOAL 严格读失败');
    return failure(503, 'GRAPH_UNAVAILABLE', 'goal store is unavailable');
  }
  const node = nodes[0];
  if (!node) return failure(404, 'GOAL_NOT_FOUND', 'goal not found');
  const props = node.props;
  if (!isPlainObject(props) || !goalShapeValid(props)) {
    return failure(500, 'GOAL_SHAPE_INVALID', 'goal shape is invalid');
  }
  if (props.orgId !== orgId) return failure(404, 'GOAL_NOT_FOUND', 'goal not found');
  const goalContentVersion = goalContentVersionOf(props);
  if (!isGoalContentVersion(goalContentVersion)) {
    return failure(500, 'GOAL_SHAPE_INVALID', 'goal content version is invalid');
  }
  const rawResponsibleUserId = props.responsibleUserId;
  const responsibleUserId = typeof rawResponsibleUserId === 'string' && rawResponsibleUserId.trim().length > 0
    ? rawResponsibleUserId.trim()
    : null;
  const rawResponsibleVersion = props.responsibleAssignmentVersion;
  if (rawResponsibleVersion !== undefined
    && (typeof rawResponsibleVersion !== 'number'
      || !Number.isInteger(rawResponsibleVersion)
      || rawResponsibleVersion < 0)) {
    return failure(500, 'GOAL_SHAPE_INVALID', 'goal responsible assignment version is invalid');
  }
  const responsibleAssignmentVersion = rawResponsibleVersion === undefined ? 0 : rawResponsibleVersion;
  return {
    ok: true,
    goal: {
      goalId: String(props.goalId),
      orgId: String(props.orgId),
      ownerDeptId: String(props.ownerDeptId),
      goalContentVersion,
      responsibleUserId,
      responsibleAssignmentVersion,
    },
  };
}

function storedResponsibleVersion(stored: StoredAcceptedBy): number | null {
  const raw = stored.responsibleAssignmentVersion;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

/** 公开 acceptedBy 仅四字段（内部 responsibleAssignmentVersion 绝不出现在响应里）。 */
function publicAcceptedBy(stored: StoredAcceptedBy): ManagerAcceptanceAcceptedBy {
  return {
    type: stored.type,
    subjectId: stored.subjectId,
    displayName: stored.displayName,
    role: stored.role,
  };
}

function deriveStatus(
  row: AcceptanceRow,
  supersededIds: ReadonlySet<string>,
  goal: LoadedGoal,
  stored: StoredAcceptedBy,
): ManagerAcceptanceStatus {
  if (supersededIds.has(row.acceptance_id)) return 'superseded';
  if (row.goal_content_version !== goal.goalContentVersion) return 'outdated';
  if (goal.responsibleUserId === null || stored.subjectId !== goal.responsibleUserId) return 'outdated';
  const storedVersion = storedResponsibleVersion(stored);
  if (storedVersion === null || storedVersion !== goal.responsibleAssignmentVersion) return 'outdated';
  return 'active';
}

function toAcceptance(
  row: AcceptanceRow,
  supersededIds: ReadonlySet<string>,
  goal: LoadedGoal,
): ManagerAcceptance {
  const stored = JSON.parse(row.accepted_by_json) as StoredAcceptedBy;
  const scope = JSON.parse(row.scope_json) as ManagerAcceptanceScope;
  const acceptance: ManagerAcceptance = {
    acceptanceId: row.acceptance_id,
    orgId: row.org_id,
    goalId: row.goal_id,
    goalContentVersion: row.goal_content_version,
    acceptedBy: publicAcceptedBy(stored),
    acceptedAt: row.accepted_at,
    declaration: row.declaration,
    scope,
    status: deriveStatus(row, supersededIds, goal, stored),
    createdAt: row.created_at,
    source: MANAGER_ACCEPTANCE_SOURCE,
  };
  if (row.supersedes_acceptance_id !== null) {
    acceptance.supersedesAcceptanceId = row.supersedes_acceptance_id;
  }
  return acceptance;
}

function supersededIdSet(rows: readonly AcceptanceRow[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.supersedes_acceptance_id) ids.add(row.supersedes_acceptance_id);
  }
  return ids;
}

function listAcceptanceRows(db: Database.Database, orgId: string, goalId: string): AcceptanceRow[] {
  return db.prepare(
    'SELECT * FROM manager_acceptances WHERE org_id = ? AND goal_id = ? ORDER BY accepted_at DESC, rowid DESC',
  ).all(orgId, goalId) as AcceptanceRow[];
}

function getAcceptanceRow(
  db: Database.Database,
  orgId: string,
  acceptanceId: string,
): AcceptanceRow | undefined {
  const row = db.prepare(
    'SELECT * FROM manager_acceptances WHERE org_id = ? AND acceptance_id = ?',
  ).get(orgId, acceptanceId) as AcceptanceRow | undefined;
  return row;
}

function getIdempotencyRow(
  db: Database.Database,
  orgId: string,
  goalId: string,
  idempotencyKey: string,
): IdempotencyRow | undefined {
  const row = db.prepare(
    'SELECT * FROM manager_acceptance_idempotency WHERE org_id = ? AND goal_id = ? AND idempotency_key = ?',
  ).get(orgId, goalId, idempotencyKey) as IdempotencyRow | undefined;
  return row;
}

type CreateTxOutcome =
  | { kind: 'created'; acceptance: ManagerAcceptance }
  | { kind: 'replay'; acceptance: ManagerAcceptance }
  | { kind: 'failure'; failure: ManagerAcceptanceFailure };

export function createManagerAcceptanceService(deps: ManagerAcceptanceDeps): ManagerAcceptanceService {
  const now = deps.now ?? (() => systemClock.now());

  function auditCreated(acceptance: ManagerAcceptance, requestId: string): void {
    try {
      const auditSink: ManagerAcceptanceAuditSink =
        deps.auditStore ?? AuditService.getStore() ?? new AuditStore(deps.db);
      auditSink.log({
        orgId: acceptance.orgId,
        actorId: acceptance.acceptedBy.subjectId,
        actorRole: acceptance.acceptedBy.role,
        action: 'ManagerAcceptanceCreated',
        targetType: 'ManagerAcceptance',
        targetId: acceptance.acceptanceId,
        newValue: JSON.stringify({
          acceptanceId: acceptance.acceptanceId,
          goalId: acceptance.goalId,
          acceptedBy: acceptance.acceptedBy,
          acceptedAt: acceptance.acceptedAt,
          requestId,
        }),
      });
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err), action: 'ManagerAcceptanceCreated' },
        'ManagerAcceptanceCreated 审计写入失败 — degraded（主记录仍为权威）');
    }
  }

  function create(input: {
    actor: ManagerAcceptanceActorContext;
    goalId: string;
    body: unknown;
    idempotencyKey: unknown;
  }): ManagerAcceptanceResult<ManagerAcceptance> {
    const authorized = authorizeActor(deps, input.actor);
    if (!authorized.ok) return authorized;
    const actor = authorized.actor;

    if (!isValidIdempotencyKey(input.idempotencyKey)) {
      return failure(400, 'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header must be 16-128 chars of [A-Za-z0-9._~-]');
    }
    const idempotencyKey = input.idempotencyKey;

    const validated = validateManagerAcceptanceBody(input.body);
    if (!validated.ok) return validated;
    const body = validated.body;
    const bodyHash = bodyFingerprint(body);

    const goalLoaded = loadGoal(deps, actor.orgId, input.goalId);
    if (!goalLoaded.ok) return goalLoaded;
    const goal = goalLoaded.goal;
    // 唯一创建授权：当前 Goal.responsibleUserId === 验签 actor.subjectId（role/department 不是 gate）。
    if (goal.responsibleUserId === null || goal.responsibleUserId !== actor.subjectId) {
      return failure(403, 'ROLE_NOT_ALLOWED', 'only the current goal responsible user may perform this action');
    }

    const nowIso = new Date(now()).toISOString();
    const acceptedBy: StoredAcceptedBy = {
      type: 'human',
      subjectId: actor.subjectId,
      displayName: actor.record.displayName || actor.record.email || actor.record.userId,
      role: actor.record.role,
      responsibleAssignmentVersion: goal.responsibleAssignmentVersion,
    };

    let outcome: CreateTxOutcome;
    try {
      const tx = deps.db.transaction((): CreateTxOutcome => {
        const existingIdem = getIdempotencyRow(deps.db, actor.orgId, input.goalId, idempotencyKey);
        if (existingIdem) {
          if (existingIdem.body_hash !== bodyHash) {
            return { kind: 'failure', failure: failure(409, 'IDEMPOTENCY_CONFLICT',
              'the idempotency key was already used with a different request body') };
          }
          const replayRow = getAcceptanceRow(deps.db, actor.orgId, existingIdem.acceptance_id);
          if (!replayRow) {
            log.error({ acceptanceId: existingIdem.acceptance_id }, '幂等行指向不存在的 acceptance');
            return { kind: 'failure', failure: failure(500, 'ACCEPTANCE_WRITE_FAILED',
              'manager acceptance write failed') };
          }
          const replayStored = JSON.parse(replayRow.accepted_by_json) as StoredAcceptedBy;
          if (replayStored.subjectId !== actor.subjectId
            || storedResponsibleVersion(replayStored) !== goal.responsibleAssignmentVersion) {
            // 换负责人（或负责人版本已变）后复用旧 key 不得返回旧接受。
            return { kind: 'failure', failure: failure(409, 'IDEMPOTENCY_CONFLICT',
              'the idempotency key was already used by a different responsible assignment') };
          }
          const replayRows = listAcceptanceRows(deps.db, actor.orgId, input.goalId);
          return {
            kind: 'replay',
            acceptance: toAcceptance(replayRow, supersededIdSet(replayRows), goal),
          };
        }

        if (body.goalContentVersion !== goal.goalContentVersion) {
          return { kind: 'failure', failure: failure(409, 'VERSION_CONFLICT',
            'goalContentVersion does not match the current authoritative version') };
        }

        const rows = listAcceptanceRows(deps.db, actor.orgId, input.goalId);
        const superseded = supersededIdSet(rows);
        const views = rows.map(row => toAcceptance(row, superseded, goal));
        const active = views.filter(view => view.status === 'active');
        if (active.length > 1) {
          log.error({ count: active.length, goalId: input.goalId }, 'active ManagerAcceptance 不变量被破坏');
          return { kind: 'failure', failure: failure(500, 'ACCEPTANCE_WRITE_FAILED',
            'manager acceptance write failed') };
        }
        if (body.supersedesAcceptanceId !== undefined) {
          const target = views.find(view => view.acceptanceId === body.supersedesAcceptanceId);
          if (!target) {
            return { kind: 'failure', failure: failure(409, 'SUPERSEDES_INVALID',
              'supersedesAcceptanceId does not reference an acceptance of this goal') };
          }
          if (active.length > 0 && target.status !== 'active') {
            return { kind: 'failure', failure: failure(409, 'SUPERSEDES_INVALID',
              'supersedesAcceptanceId must reference the current active acceptance') };
          }
        } else if (active.length > 0) {
          return { kind: 'failure', failure: failure(409, 'ALREADY_ACCEPTED',
            'this goal already has an active acceptance; supply supersedesAcceptanceId') };
        }

        let acceptanceId = '';
        for (let attempt = 0; attempt < 3; attempt += 1) {
          acceptanceId = `mac_${randomUUID().replace(/-/g, '')}`;
          if (!getAcceptanceRow(deps.db, actor.orgId, acceptanceId)) break;
          acceptanceId = '';
        }
        if (acceptanceId.length === 0) {
          log.error('manager acceptance id 生成冲突（3次）');
          return { kind: 'failure', failure: failure(500, 'ACCEPTANCE_WRITE_FAILED',
            'manager acceptance write failed') };
        }

        const scope: ManagerAcceptanceScope = {
          kind: 'goal_content',
          goalContentVersion: body.goalContentVersion,
        };
        deps.db.prepare(
          `INSERT INTO manager_acceptances (
            acceptance_id, org_id, goal_id, goal_content_version, accepted_by_json,
            accepted_at, declaration, scope_json, supersedes_acceptance_id, created_at, source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          acceptanceId,
          actor.orgId,
          input.goalId,
          body.goalContentVersion,
          JSON.stringify(acceptedBy),
          nowIso,
          body.declaration,
          JSON.stringify(scope),
          body.supersedesAcceptanceId ?? null,
          nowIso,
          MANAGER_ACCEPTANCE_SOURCE,
        );
        deps.db.prepare(
          `INSERT INTO manager_acceptance_idempotency (
            org_id, goal_id, idempotency_key, body_hash, acceptance_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(actor.orgId, input.goalId, idempotencyKey, bodyHash, acceptanceId, nowIso);

        const createdRow = getAcceptanceRow(deps.db, actor.orgId, acceptanceId);
        if (!createdRow) {
          throw new Error('inserted acceptance cannot be read back');
        }
        const allRows = listAcceptanceRows(deps.db, actor.orgId, input.goalId);
        const acceptance = toAcceptance(createdRow, supersededIdSet(allRows), goal);
        return { kind: 'created', acceptance };
      });
      outcome = tx.immediate();
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err), goalId: input.goalId },
        'ManagerAcceptance 事务失败 — 回滚并 5xx');
      // 并发兜底：若同 key 同 body 已被另一连接写入，则按重放返回，否则仍是写失败。
      try {
        const concurrent = getIdempotencyRow(deps.db, actor.orgId, input.goalId, idempotencyKey);
        if (concurrent && concurrent.body_hash === bodyHash) {
          const row = getAcceptanceRow(deps.db, actor.orgId, concurrent.acceptance_id);
          if (row) {
            const concurrentStored = JSON.parse(row.accepted_by_json) as StoredAcceptedBy;
            if (concurrentStored.subjectId !== actor.subjectId
              || storedResponsibleVersion(concurrentStored) !== goal.responsibleAssignmentVersion) {
              return failure(409, 'IDEMPOTENCY_CONFLICT',
                'the idempotency key was already used by a different responsible assignment');
            }
            const rows = listAcceptanceRows(deps.db, actor.orgId, input.goalId);
            return {
              ok: true,
              replayed: true,
              data: toAcceptance(row, supersededIdSet(rows), goal),
            };
          }
        }
      } catch {
        // 兜底读本身失败 → 仍返回写失败
      }
      return failure(500, 'ACCEPTANCE_WRITE_FAILED', 'manager acceptance write failed');
    }

    if (outcome.kind === 'failure') return outcome.failure;
    if (outcome.kind === 'created') auditCreated(outcome.acceptance, idempotencyKey);
    return {
      ok: true,
      data: outcome.acceptance,
      ...(outcome.kind === 'replay' ? { replayed: true } : {}),
    };
  }

  function list(input: {
    actor: ManagerAcceptanceActorContext;
    goalId: string;
  }): ManagerAcceptanceResult<ManagerAcceptance[]> {
    const authorized = authorizeActor(deps, input.actor);
    if (!authorized.ok) return authorized;
    const actor = authorized.actor;
    const goalLoaded = loadGoal(deps, actor.orgId, input.goalId);
    if (!goalLoaded.ok) return goalLoaded;
    // 读取：同 org active 已认证真人即可（无 role/department/负责人 gate）。
    try {
      const rows = listAcceptanceRows(deps.db, actor.orgId, input.goalId);
      const superseded = supersededIdSet(rows);
      const data = rows.map(row => toAcceptance(row, superseded, goalLoaded.goal));
      return { ok: true, data };
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err), goalId: input.goalId },
        'ManagerAcceptance 列表读取失败');
      return failure(500, 'ACCEPTANCE_READ_FAILED', 'manager acceptance read failed');
    }
  }

  function get(input: {
    actor: ManagerAcceptanceActorContext;
    acceptanceId: string;
  }): ManagerAcceptanceResult<ManagerAcceptance> {
    const authorized = authorizeActor(deps, input.actor);
    if (!authorized.ok) return authorized;
    const actor = authorized.actor;
    try {
      const row = getAcceptanceRow(deps.db, actor.orgId, input.acceptanceId);
      if (!row) return failure(404, 'ACCEPTANCE_NOT_FOUND', 'acceptance not found');
      const goalLoaded = loadGoal(deps, actor.orgId, row.goal_id);
      if (!goalLoaded.ok) {
        return failure(404, 'ACCEPTANCE_NOT_FOUND', 'acceptance not found');
      }
      // 读取：同 org active 已认证真人即可（无 role/department/负责人 gate；跨 org 上面已 404）。
      const rows = listAcceptanceRows(deps.db, actor.orgId, row.goal_id);
      return {
        ok: true,
        data: toAcceptance(row, supersededIdSet(rows), goalLoaded.goal),
      };
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err), acceptanceId: input.acceptanceId },
        'ManagerAcceptance 单条读取失败');
      return failure(500, 'ACCEPTANCE_READ_FAILED', 'manager acceptance read failed');
    }
  }

  return { create, list, get };
}
