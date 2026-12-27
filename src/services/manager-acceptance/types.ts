/**
 * ManagerAcceptance — Synova 权威的「负责人接受」正式对象（历史对象名 ManagerAcceptance 保留）。
 *
 * #609：创建授权只认当前 Goal.responsibleUserId；负责人 / 负责人版本 / 内容版本不匹配 → outdated。
 * 独立于 GoalDecision / Goal.status / reviewAt / c5_commitment_refs；
 * 不是第 5 个 GoalDecisionKind。见 docs/responsible-acceptance-implementation-1a.md。
 */

/** 已签 #590 S3 / #596：固定声明逐字值（不得 trim 或改写）。 */
export const M1_DECLARATION_V1 = '本人已阅读并接受此经营目标及其当前内容版本与范围。';

/** 服务端写死的 authority/source 字面量。 */
export const MANAGER_ACCEPTANCE_SOURCE = 'synova' as const;

export const MANAGER_ACCEPTANCE_GRAPH = 'growth';

export const MANAGER_ACCEPTANCE_STATUSES = ['active', 'superseded', 'outdated'] as const;
export type ManagerAcceptanceStatus = (typeof MANAGER_ACCEPTANCE_STATUSES)[number];

/**
 * 公开 acceptedBy 形状（响应里仅这四字段）。`role` 只做审计展示，不是授权门；
 * 内部 accepted_by_json 另存 responsibleAssignmentVersion，绝不外露。
 */
export interface ManagerAcceptanceAcceptedBy {
  type: 'human';
  subjectId: string;
  displayName: string;
  role: string;
}

export interface ManagerAcceptanceScope {
  kind: 'goal_content';
  goalContentVersion: string;
}

/** 读回对象（响应 data）。无 token / idempotencyKey / DB 字段。 */
export interface ManagerAcceptance {
  acceptanceId: string;
  orgId: string;
  goalId: string;
  goalContentVersion: string;
  acceptedBy: ManagerAcceptanceAcceptedBy;
  acceptedAt: string;
  declaration: string;
  scope: ManagerAcceptanceScope;
  status: ManagerAcceptanceStatus;
  createdAt: string;
  source: typeof MANAGER_ACCEPTANCE_SOURCE;
  supersedesAcceptanceId?: string;
}

/** 路由从验签身份构造的 actor 上下文（不是 body 自报）。 */
export interface ManagerAcceptanceActorContext {
  authenticated: boolean;
  subjectId: string;
  orgId: string;
}

/** POST body 仅允许的四个字段（校验后形态）。 */
export interface ManagerAcceptanceCreateBody {
  goalContentVersion: string;
  declaration: string;
  scope: ManagerAcceptanceScope;
  supersedesAcceptanceId?: string;
}

export type ManagerAcceptanceErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_BODY'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'UNAUTHORIZED'
  | 'ORG_NOT_ALLOWED'
  | 'ROLE_NOT_ALLOWED'
  | 'HUMAN_ACTOR_REQUIRED'
  | 'GOAL_NOT_FOUND'
  | 'ACCEPTANCE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'ALREADY_ACCEPTED'
  | 'SUPERSEDES_INVALID'
  | 'VALIDATION_ERROR'
  | 'GOAL_VERSION_REQUIRED'
  | 'DECLARATION_REQUIRED'
  | 'DECLARATION_MISMATCH'
  | 'SCOPE_INVALID'
  | 'RATE_LIMITED'
  | 'ACCEPTANCE_WRITE_FAILED'
  | 'GOAL_SHAPE_INVALID'
  | 'GRAPH_UNAVAILABLE'
  | 'ACCEPTANCE_READ_FAILED';

/** 错误 envelope `{ok:false, code, error, errors?}`；error 恒为 string。 */
export interface ManagerAcceptanceFailure {
  ok: false;
  httpStatus: number;
  code: ManagerAcceptanceErrorCode;
  error: string;
  errors?: string[];
}

export type ManagerAcceptanceResult<T> =
  | { ok: true; data: T; replayed?: boolean }
  | ManagerAcceptanceFailure;
