import { CredentialsError, UpstreamError, WorkSignalError } from './errors';
import { GITEA_ALLOWED_REPO, normalizeLoopbackBaseUrl } from './env';
import { deriveEventId } from './event-id';
import { sanitizeText } from './sanitize';
import type { ConnectorResult, EventDraft, GiteaContent, GiteaSourceRef, SourceInstanceId } from './types';

/**
 * Gitea synova-agent/COS PR 评论只读连接器。
 *
 * 只读语义：
 * - base URL 仅 loopback（默认 http://127.0.0.1:3000），repo 仅 synova-agent/COS
 * - 只发 GET；不评论/不审批/不合并不改标签
 * - 有界窗口：最近 ≤20 个 PR（硬上限 50）；每 PR 每类前 50 条评论；总评论 ≤200
 * - 仅读取 /api/v1/repos/synova-agent/COS 下的 pulls 与 issues/{n}/comments、
 *   pulls/{n}/comments；不访问 Issues/其他 repo/仓库历史
 * - 原始响应/错误/URL/token 不进入事件、错误文案或日志
 *
 * @input  凭据 token + 已校验 loopback baseUrl + repo（冻结 synova-agent/COS）
 * @output 规范化最小事件 drafts + degraded 标志
 * @degraded 单个 PR/评论请求失败或评论字段缺失 → degraded=true,
 *           degradedCode=partial_content_unavailable（保留已取得的安全事件）
 * @error   CredentialsError(credentials_unavailable) / UpstreamError(source_rate_limited|source_unavailable)
 * @authority 来源所属层只读入口；不是经营事实，不写回来源
 * @not-here 不写回/不评论/不审批/不合并不改标签/不送模型/不持久化原文
 */

export const GITEA_BOUNDS = {
  maxPrs: 20,
  hardMaxPrs: 50,
  maxCommentsPerTypePerPr: 50,
  maxTotalComments: 200,
} as const;

const DEFAULT_TIMEOUT_MS = 10_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface GiteaConnectorOptions {
  timeoutMs?: number;
  maxPrs?: number;
  maxTotalComments?: number;
}

export interface GiteaConnection {
  baseUrl: string;
  repo: typeof GITEA_ALLOWED_REPO;
  token: string;
  instanceId: SourceInstanceId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDateToIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new UpstreamError('source_unavailable');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UpstreamError('source_unavailable');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已释放/取消
    }
  }
  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return merged.toString('utf8');
}

async function getJsonArray(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  timeoutMs: number,
): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UpstreamError('source_unavailable');
  }
  if (response.status === 429) {
    try {
      await response.body?.cancel();
    } catch {
      // 忽略取消错误
    }
    throw new UpstreamError('source_rate_limited');
  }
  if (response.status !== 200) {
    try {
      await response.body?.cancel();
    } catch {
      // 忽略取消错误
    }
    throw new UpstreamError('source_unavailable');
  }
  let text: string;
  try {
    text = await readBoundedText(response, RESPONSE_MAX_BYTES);
  } catch (error) {
    if (error instanceof WorkSignalError) throw error;
    throw new UpstreamError('source_unavailable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpstreamError('source_unavailable');
  }
  if (!Array.isArray(parsed)) throw new UpstreamError('source_unavailable');
  return parsed;
}

function buildCommentEvent(
  instanceId: SourceInstanceId,
  commentType: 'conversation' | 'review',
  raw: unknown,
  pullNumber: number,
): { draft: EventDraft; degraded: boolean } | null {
  if (!isRecord(raw)) return null;
  const idValue = raw.id;
  if (typeof idValue !== 'string' && typeof idValue !== 'number') return null;
  const commentId = String(idValue);
  if (!SAFE_ID_RE.test(commentId)) return null;

  if (commentType === 'review') {
    const pullNumberField = raw.pull_number;
    if (pullNumberField !== undefined && pullNumberField !== null) {
      if (typeof pullNumberField !== 'number' || pullNumberField !== pullNumber) return null;
    }
  }

  let degraded = false;
  const occurredAt = parseDateToIso(raw.created_at) ?? parseDateToIso(raw.updated_at);
  if (occurredAt === undefined) degraded = true;
  const safeOccurredAt = occurredAt ?? '1970-01-01T00:00:00.000Z';

  const content: GiteaContent = {};
  const user = raw.user;
  if (isRecord(user) && typeof user.login === 'string') {
    const author = sanitizeText(user.login, 64);
    if (author !== undefined) content.author = author;
  }
  if (content.author === undefined) degraded = true;

  const body = raw.body;
  if (typeof body === 'string') {
    const excerpt = sanitizeText(body, 200);
    if (excerpt !== undefined) content.excerpt = excerpt;
  } else if (body === null || body === undefined) {
    degraded = true;
  } else {
    degraded = true;
  }

  const sourceRef: GiteaSourceRef = {
    provider: 'gitea',
    repo: GITEA_ALLOWED_REPO,
    pullNumber,
    commentType,
    commentId,
  };
  const eventId = deriveEventId([
    'gitea_pr_comment',
    instanceId,
    GITEA_ALLOWED_REPO,
    String(pullNumber),
    commentType,
    commentId,
    safeOccurredAt,
  ]);
  const draft: EventDraft = {
    eventId,
    sourceType: 'gitea_pr_comment',
    sourceInstanceRef: instanceId,
    kind: commentType === 'conversation' ? 'gitea.pr.conversation_comment' : 'gitea.pr.review_comment',
    occurredAt: safeOccurredAt,
    sourceRef,
    content,
  };
  return { draft, degraded };
}

/**
 * 读取有界 PR 对话评论与 review 评论并规范化。
 */
export async function fetchGiteaPrComments(
  connection: GiteaConnection,
  options: GiteaConnectorOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ConnectorResult> {
  if (
    typeof connection.token !== 'string' ||
    connection.token.length === 0 ||
    connection.token.length > 1024 ||
    !/^[\x21-\x7E]+$/.test(connection.token) ||
    connection.repo !== GITEA_ALLOWED_REPO ||
    connection.instanceId !== 'gitea-cos-pr-comments'
  ) {
    throw new CredentialsError();
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeLoopbackBaseUrl(connection.baseUrl);
  } catch {
    throw new UpstreamError('source_unavailable');
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxPrs = Math.min(Math.max(options.maxPrs ?? GITEA_BOUNDS.maxPrs, 1), GITEA_BOUNDS.hardMaxPrs);
  const maxTotalComments = Math.min(
    Math.max(options.maxTotalComments ?? GITEA_BOUNDS.maxTotalComments, 1),
    GITEA_BOUNDS.maxTotalComments,
  );
  const repoPath = `${baseUrl}/api/v1/repos/${GITEA_ALLOWED_REPO}`;

  const events: EventDraft[] = [];
  let degraded = false;
  let partialFailure = false;

  const pullsUrl = `${repoPath}/pulls?state=all&sort=updated&limit=${maxPrs}&page=1`;
  const pulls = await getJsonArray(fetchImpl, pullsUrl, connection.token, timeoutMs);

  const prNumbers: number[] = [];
  const seenPrNumbers = new Set<number>();
  for (const rawPr of pulls.slice(0, maxPrs)) {
    if (!isRecord(rawPr)) {
      degraded = true;
      continue;
    }
    const number = rawPr.number;
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
      degraded = true;
      continue;
    }
    if (seenPrNumbers.has(number)) continue;
    // 仅 synova-agent/COS：响应若声明了仓库身份，必须匹配；不匹配则跳过并显式降级
    const base = rawPr.base;
    if (isRecord(base)) {
      const repo = base.repo;
      if (isRecord(repo) && typeof repo.full_name === 'string' && repo.full_name !== GITEA_ALLOWED_REPO) {
        degraded = true;
        continue;
      }
    }
    seenPrNumbers.add(number);
    prNumbers.push(number);
  }

  let consideredComments = 0;
  let successfulCommentRequests = 0;

  outer: for (const prNumber of prNumbers) {
    const commentTypes: Array<{ type: 'conversation' | 'review'; url: string }> = [
      {
        type: 'conversation',
        url: `${repoPath}/issues/${prNumber}/comments?limit=${GITEA_BOUNDS.maxCommentsPerTypePerPr}&page=1`,
      },
      {
        type: 'review',
        url: `${repoPath}/pulls/${prNumber}/comments?limit=${GITEA_BOUNDS.maxCommentsPerTypePerPr}&page=1`,
      },
    ];
    for (const { type, url } of commentTypes) {
      if (consideredComments >= maxTotalComments) break outer;
      let comments: unknown[];
      try {
        comments = await getJsonArray(fetchImpl, url, connection.token, timeoutMs);
        successfulCommentRequests += 1;
      } catch (error) {
        if (error instanceof UpstreamError && error.code === 'source_rate_limited') throw error;
        if (error instanceof WorkSignalError) {
          partialFailure = true;
          continue;
        }
        partialFailure = true;
        continue;
      }
      for (const rawComment of comments) {
        if (consideredComments >= maxTotalComments) break outer;
        consideredComments += 1;
        const built = buildCommentEvent(connection.instanceId, type, rawComment, prNumber);
        if (built === null) {
          degraded = true;
          continue;
        }
        if (built.degraded) degraded = true;
        events.push(built.draft);
      }
    }
  }

  if (partialFailure && successfulCommentRequests === 0 && prNumbers.length > 0) {
    throw new UpstreamError('source_unavailable');
  }
  if (partialFailure) degraded = true;

  return {
    events,
    degraded,
    ...(degraded ? { degradedCode: 'partial_content_unavailable' as const } : {}),
  };
}
