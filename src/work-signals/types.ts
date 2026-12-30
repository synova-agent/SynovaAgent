/**
 * work-signals — 受管只读工作信号入口（来源所属层）冻结类型。
 *
 * 范围：只读 QQ/163 邮箱（IMAP TLS）与 Gitea synova-agent/COS PR 对话/review 评论。
 * 本模块不接入 Synova 主 API/业务数据/哨兵/客户版 CompanyOS，不送模型，不保存原文。
 */

export const SOURCES_SCHEMA = 'synova.work-signal-sources/1' as const;

export type SourceInstanceId = 'qq-email' | 'netease-163-email' | 'gitea-cos-pr-comments';
export type SourceType = 'email' | 'gitea_pr_comment';
export type SourceKind = 'email_qq' | 'email_163' | 'gitea_pr_comments';
export type AuthorizationState = 'unauthorized' | 'authorized' | 'revoked';

export type SourceStatus =
  | 'ready'
  | 'unauthorized'
  | 'revoked'
  | 'paused'
  | 'not_configured'
  | 'degraded'
  | 'backoff';

export type EmailProvider = 'qq' | '163';
export type DegradedCode = 'cursor_window_exceeded' | 'partial_content_unavailable';
export type SafeErrorCode =
  | 'unauthorized'
  | 'tenant_mismatch'
  | 'method_not_allowed'
  | 'invalid_query'
  | 'invalid_limit'
  | 'instance_not_found'
  | 'cursor_invalid'
  | 'source_unauthorized'
  | 'source_revoked'
  | 'source_paused'
  | 'credentials_unavailable'
  | 'source_rate_limited'
  | 'source_unavailable'
  | 'state_unavailable'
  | 'not_found'
  | 'internal_error';

export interface EmailSourceRef {
  provider: EmailProvider;
  folder: 'INBOX';
  messageRef: string;
}

export interface GiteaSourceRef {
  provider: 'gitea';
  repo: 'synova-agent/COS';
  pullNumber: number;
  commentType: 'conversation' | 'review';
  commentId: string;
}

export interface EmailContent {
  senderName?: string;
  subject?: string;
  excerpt?: string;
}

export interface GiteaContent {
  author?: string;
  excerpt?: string;
}

interface WorkSignalEventBase {
  eventId: string;
  sourceInstanceRef: SourceInstanceId;
  occurredAt: string;
  observedAt: string;
}

export interface EmailWorkSignalEvent extends WorkSignalEventBase {
  sourceType: 'email';
  kind: 'email.received';
  sourceRef: EmailSourceRef;
  content: EmailContent;
}

export interface GiteaWorkSignalEvent extends WorkSignalEventBase {
  sourceType: 'gitea_pr_comment';
  kind: 'gitea.pr.conversation_comment' | 'gitea.pr.review_comment';
  sourceRef: GiteaSourceRef;
  content: GiteaContent;
}

export type WorkSignalEvent = EmailWorkSignalEvent | GiteaWorkSignalEvent;
export type EventDraft = Omit<WorkSignalEvent, 'observedAt'>;

export interface ConnectorResult {
  events: EventDraft[];
  degraded: boolean;
  degradedCode?: DegradedCode;
}

export interface StoredSourceConfig {
  folder?: 'INBOX';
  repo?: 'synova-agent/COS';
}

export interface StoredSource {
  instanceId: SourceInstanceId;
  sourceType: SourceType;
  label: string;
  tenantId: string | null;
  enabled: boolean;
  authorization: AuthorizationState;
  config: StoredSourceConfig;
  createdAt: string;
  updatedAt: string;
}

export interface SourcesState {
  schema: typeof SOURCES_SCHEMA;
  tenantId: string | null;
  updatedAt: string;
  sources: StoredSource[];
}

export interface RuntimeSourceStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: string | null;
  consecutiveFailures: number;
}

export interface SourceView {
  instanceId: SourceInstanceId;
  sourceType: SourceType;
  label: string;
  enabled: boolean;
  authorized: boolean;
  authorization: AuthorizationState;
  status: SourceStatus;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: string | null;
  consecutiveFailures: number;
}

export interface CanonicalSourceDefinition {
  instanceId: SourceInstanceId;
  sourceType: SourceType;
  sourceKind: SourceKind;
  label: string;
  config: StoredSourceConfig;
}

export const CANONICAL_SOURCES: readonly CanonicalSourceDefinition[] = [
  {
    instanceId: 'qq-email',
    sourceType: 'email',
    sourceKind: 'email_qq',
    label: 'QQ 邮箱',
    config: { folder: 'INBOX' },
  },
  {
    instanceId: 'netease-163-email',
    sourceType: 'email',
    sourceKind: 'email_163',
    label: '163 邮箱',
    config: { folder: 'INBOX' },
  },
  {
    instanceId: 'gitea-cos-pr-comments',
    sourceType: 'gitea_pr_comment',
    sourceKind: 'gitea_pr_comments',
    label: 'Gitea COS PR 评论',
    config: { repo: 'synova-agent/COS' },
  },
] as const;

export function canonicalSource(instanceId: string): CanonicalSourceDefinition | undefined {
  return CANONICAL_SOURCES.find((s) => s.instanceId === instanceId);
}

export function isSourceInstanceId(value: string): value is SourceInstanceId {
  return canonicalSource(value) !== undefined;
}
