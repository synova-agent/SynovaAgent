import { getApiBase } from './api';
import { authHeader, expireSession } from './auth-session';

export type GoalDecisionKind = 'adjust_action' | 'adjust_target' | 'stop' | 'observe';
export type GoalComparator = 'gte' | 'lte' | 'eq';
export type GoalVerdict = 'hit' | 'deviation' | 'reverse' | 'unknown';

export interface GoalSummary {
  goalId: string;
  title: string;
}

export interface GoalListData {
  goals: GoalSummary[];
  count: number;
}

export interface GoalMetric {
  metricId: string | null;
  metricName: string;
  unit: string;
  targetValue: number;
  computeContractId: string | null;
}

export interface ExperienceGoal {
  goalId: string;
  orgId: string;
  title: string;
  status: string;
  priority: string;
  ownerDeptId: string;
  assignedTo: string | null;
  deadline: string;
  createdAt: string;
  metrics: GoalMetric[];
}

export interface GoalReading {
  readingId: number;
  metricId: string;
  period: string;
  value: number | null;
  valueState: 'observed' | 'missing';
  unit: string | null;
  sourceType: string;
  observedAt: string;
  evidenceRef: string | null;
  degraded: boolean;
}

export interface GoalBasis {
  metricId: string;
  period: string;
  value: number | null;
}

export interface GoalExpectation {
  metricId: string;
  period: string;
  comparator: GoalComparator;
  target: number;
  tolerance: number;
}

export interface GoalAction {
  text: string;
  owner: string;
  dueAt?: string | null;
}

export interface GoalDecision {
  rowId: string;
  edgeId: string;
  decidedAt: string;
  decidedBy: string;
  decisionKind: GoalDecisionKind;
  actions: GoalAction[];
  expected: GoalExpectation;
  basis?: GoalBasis;
  reviewAt: string;
  status: 'pending_review' | 'verified' | 'overdue';
  gaps: string[];
  latestVerification?: { verificationId: string; verdict: GoalVerdict };
}

export interface GoalVerification {
  verificationId: string;
  decisionRowId: string;
  orgId: string;
  verdict: GoalVerdict;
  metricId: string;
  period: string;
  expected: GoalExpectation;
  basis: GoalBasis | null;
  observed: {
    value: number | null;
    readingId: number | null;
    observedAt: string | null;
    evidenceRef: string | null;
  };
  comparison: { delta: number | null; deltaPct: number | null };
  gaps: string[];
  alternativeExplanations: string[];
  verifiedBy: string;
  verifiedAt: string;
  attribution: 'not_established';
  computeVersion: 'outcome-verdict/v1';
}

export interface GoalRecallEntry {
  decisionRowId: string;
  verificationId: string;
  summary: string;
}

export interface GoalExperience {
  goal: ExperienceGoal;
  evidence: {
    asOf: string;
    readings: GoalReading[];
    latestByMetric: Record<string, { period: string; value: number | null }>;
  };
  decisions: GoalDecision[];
  verifications: GoalVerification[];
  recall: {
    positive: GoalRecallEntry[];
    negative: GoalRecallEntry[];
    counterExamples: GoalRecallEntry[];
  };
  missingLinks: string[];
  notes: string[];
}

export interface GoalDecisionInput {
  decisionKind: GoalDecisionKind;
  actions: GoalAction[];
  expected: GoalExpectation;
  basis?: GoalBasis;
  reviewAt: string;
  reason: string;
}

export interface GoalReadingInput {
  metricId: string;
  period: string;
  value: number | null;
  unit?: string;
  observedAt: string;
  evidenceRef: string;
}

export interface GoalVerificationInput {
  alternativeExplanations: string[];
}

export interface GoalDecisionRecord {
  rowId: string;
  edgeId: string;
  decision: GoalDecision;
}

export interface GoalReadingRecord {
  written: boolean;
  duplicate: boolean;
  reading: GoalReading;
}

export interface GoalApiError {
  ok: false;
  code: string;
  message: string;
  httpStatus: number;
  errors?: string[];
}

export type GoalApiResult<T> = {
  ok: true;
  data: T;
  degraded: boolean;
  errors: string[];
} | GoalApiError;

export interface GoalResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GoalFetch = (url: string, init: RequestInit) => Promise<GoalResponse>;

export interface GoalLoaderOptions {
  baseUrl?: string;
  fetchImpl?: GoalFetch;
}

class GoalResponseShapeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new GoalResponseShapeError(`${where} 应为对象`);
  return value;
}

function stringValue(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new GoalResponseShapeError(`${where} 应为 string`);
  return value;
}

function nullableString(value: unknown, where: string): string | null {
  if (value === null) return null;
  return stringValue(value, where);
}

function numberValue(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GoalResponseShapeError(`${where} 应为有限 number`);
  }
  return value;
}

function nullableNumber(value: unknown, where: string): number | null {
  if (value === null) return null;
  return numberValue(value, where);
}

function booleanValue(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new GoalResponseShapeError(`${where} 应为 boolean`);
  return value;
}

function arrayValue(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new GoalResponseShapeError(`${where} 应为数组`);
  return value;
}

function stringArray(value: unknown, where: string): string[] {
  return arrayValue(value, where).map((item, index) => stringValue(item, `${where}[${index}]`));
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw new GoalResponseShapeError(`${where} 枚举值非法`);
  return match;
}

function optionalNullableString(value: unknown, where: string): string | null | undefined {
  if (value === undefined) return undefined;
  return nullableString(value, where);
}

function parseGoalSummary(value: unknown, index: number): GoalSummary {
  const item = record(value, `data[${index}]`);
  return {
    goalId: stringValue(item.goalId, `data[${index}].goalId`),
    title: stringValue(item.title, `data[${index}].title`),
  };
}

function parseGoalList(value: unknown): GoalListData {
  const body = record(value, 'response');
  return {
    goals: arrayValue(body.data, 'data').map(parseGoalSummary),
    count: numberValue(body.count, 'count'),
  };
}

function parseMetric(value: unknown, where: string): GoalMetric {
  const item = record(value, where);
  return {
    metricId: nullableString(item.metricId, `${where}.metricId`),
    metricName: stringValue(item.metricName, `${where}.metricName`),
    unit: stringValue(item.unit, `${where}.unit`),
    targetValue: numberValue(item.targetValue, `${where}.targetValue`),
    computeContractId: nullableString(item.computeContractId, `${where}.computeContractId`),
  };
}

function parseGoal(value: unknown): ExperienceGoal {
  const item = record(value, 'goal');
  return {
    goalId: stringValue(item.goalId, 'goal.goalId'),
    orgId: stringValue(item.orgId, 'goal.orgId'),
    title: stringValue(item.title, 'goal.title'),
    status: stringValue(item.status, 'goal.status'),
    priority: stringValue(item.priority, 'goal.priority'),
    ownerDeptId: stringValue(item.ownerDeptId, 'goal.ownerDeptId'),
    assignedTo: nullableString(item.assignedTo, 'goal.assignedTo'),
    deadline: stringValue(item.deadline, 'goal.deadline'),
    createdAt: stringValue(item.createdAt, 'goal.createdAt'),
    metrics: arrayValue(item.metrics, 'goal.metrics').map((metric, index) => parseMetric(metric, `goal.metrics[${index}]`)),
  };
}

function parseReading(value: unknown, where: string): GoalReading {
  const item = record(value, where);
  return {
    readingId: numberValue(item.readingId, `${where}.readingId`),
    metricId: stringValue(item.metricId, `${where}.metricId`),
    period: stringValue(item.period, `${where}.period`),
    value: nullableNumber(item.value, `${where}.value`),
    valueState: enumValue(item.valueState, ['observed', 'missing'] as const, `${where}.valueState`),
    unit: nullableString(item.unit, `${where}.unit`),
    sourceType: stringValue(item.sourceType, `${where}.sourceType`),
    observedAt: stringValue(item.observedAt, `${where}.observedAt`),
    evidenceRef: nullableString(item.evidenceRef, `${where}.evidenceRef`),
    degraded: booleanValue(item.degraded, `${where}.degraded`),
  };
}

function parseBasis(value: unknown, where: string): GoalBasis {
  const item = record(value, where);
  return {
    metricId: stringValue(item.metricId, `${where}.metricId`),
    period: stringValue(item.period, `${where}.period`),
    value: nullableNumber(item.value, `${where}.value`),
  };
}

function parseExpectation(value: unknown, where: string): GoalExpectation {
  const item = record(value, where);
  return {
    metricId: stringValue(item.metricId, `${where}.metricId`),
    period: stringValue(item.period, `${where}.period`),
    comparator: enumValue(item.comparator, ['gte', 'lte', 'eq'] as const, `${where}.comparator`),
    target: numberValue(item.target, `${where}.target`),
    tolerance: numberValue(item.tolerance, `${where}.tolerance`),
  };
}

function parseAction(value: unknown, where: string): GoalAction {
  const item = record(value, where);
  return {
    text: stringValue(item.text, `${where}.text`),
    owner: stringValue(item.owner, `${where}.owner`),
    dueAt: optionalNullableString(item.dueAt, `${where}.dueAt`),
  };
}

function parseDecision(value: unknown, where: string): GoalDecision {
  const item = record(value, where);
  const latest = item.latestVerification === undefined
    ? undefined
    : record(item.latestVerification, `${where}.latestVerification`);
  return {
    rowId: stringValue(item.rowId, `${where}.rowId`),
    edgeId: stringValue(item.edgeId, `${where}.edgeId`),
    decidedAt: stringValue(item.decidedAt, `${where}.decidedAt`),
    decidedBy: stringValue(item.decidedBy, `${where}.decidedBy`),
    decisionKind: enumValue(item.decisionKind, ['adjust_action', 'adjust_target', 'stop', 'observe'] as const, `${where}.decisionKind`),
    actions: arrayValue(item.actions, `${where}.actions`).map((action, index) => parseAction(action, `${where}.actions[${index}]`)),
    expected: parseExpectation(item.expected, `${where}.expected`),
    basis: item.basis === undefined ? undefined : parseBasis(item.basis, `${where}.basis`),
    reviewAt: stringValue(item.reviewAt, `${where}.reviewAt`),
    status: enumValue(item.status, ['pending_review', 'verified', 'overdue'] as const, `${where}.status`),
    gaps: stringArray(item.gaps, `${where}.gaps`),
    latestVerification: latest === undefined ? undefined : {
      verificationId: stringValue(latest.verificationId, `${where}.latestVerification.verificationId`),
      verdict: enumValue(latest.verdict, ['hit', 'deviation', 'reverse', 'unknown'] as const, `${where}.latestVerification.verdict`),
    },
  };
}

function parseVerification(value: unknown, where: string): GoalVerification {
  const item = record(value, where);
  const observed = record(item.observed, `${where}.observed`);
  const comparison = record(item.comparison, `${where}.comparison`);
  return {
    verificationId: stringValue(item.verificationId, `${where}.verificationId`),
    decisionRowId: stringValue(item.decisionRowId, `${where}.decisionRowId`),
    orgId: stringValue(item.orgId, `${where}.orgId`),
    verdict: enumValue(item.verdict, ['hit', 'deviation', 'reverse', 'unknown'] as const, `${where}.verdict`),
    metricId: stringValue(item.metricId, `${where}.metricId`),
    period: stringValue(item.period, `${where}.period`),
    expected: parseExpectation(item.expected, `${where}.expected`),
    basis: item.basis === null ? null : parseBasis(item.basis, `${where}.basis`),
    observed: {
      value: nullableNumber(observed.value, `${where}.observed.value`),
      readingId: nullableNumber(observed.readingId, `${where}.observed.readingId`),
      observedAt: nullableString(observed.observedAt, `${where}.observed.observedAt`),
      evidenceRef: nullableString(observed.evidenceRef, `${where}.observed.evidenceRef`),
    },
    comparison: {
      delta: nullableNumber(comparison.delta, `${where}.comparison.delta`),
      deltaPct: nullableNumber(comparison.deltaPct, `${where}.comparison.deltaPct`),
    },
    gaps: stringArray(item.gaps, `${where}.gaps`),
    alternativeExplanations: stringArray(item.alternativeExplanations, `${where}.alternativeExplanations`),
    verifiedBy: stringValue(item.verifiedBy, `${where}.verifiedBy`),
    verifiedAt: stringValue(item.verifiedAt, `${where}.verifiedAt`),
    attribution: enumValue(item.attribution, ['not_established'] as const, `${where}.attribution`),
    computeVersion: enumValue(item.computeVersion, ['outcome-verdict/v1'] as const, `${where}.computeVersion`),
  };
}

function parseRecallEntry(value: unknown, where: string): GoalRecallEntry {
  const item = record(value, where);
  return {
    decisionRowId: stringValue(item.decisionRowId, `${where}.decisionRowId`),
    verificationId: stringValue(item.verificationId, `${where}.verificationId`),
    summary: stringValue(item.summary, `${where}.summary`),
  };
}

function parseRecallGroup(value: unknown, where: string): GoalRecallEntry[] {
  return arrayValue(value, where).map((item, index) => parseRecallEntry(item, `${where}[${index}]`));
}

function parseExperience(value: unknown): GoalExperience {
  const envelope = record(value, 'response');
  const body = record(envelope.data, 'data');
  const evidence = record(body.evidence, 'evidence');
  const latest = record(evidence.latestByMetric, 'evidence.latestByMetric');
  const recall = record(body.recall, 'recall');
  const latestByMetric: GoalExperience['evidence']['latestByMetric'] = {};
  for (const [metricId, raw] of Object.entries(latest)) {
    const item = record(raw, `evidence.latestByMetric.${metricId}`);
    latestByMetric[metricId] = {
      period: stringValue(item.period, `evidence.latestByMetric.${metricId}.period`),
      value: nullableNumber(item.value, `evidence.latestByMetric.${metricId}.value`),
    };
  }
  return {
    goal: parseGoal(body.goal),
    evidence: {
      asOf: stringValue(evidence.asOf, 'evidence.asOf'),
      readings: arrayValue(evidence.readings, 'evidence.readings').map((item, index) => parseReading(item, `evidence.readings[${index}]`)),
      latestByMetric,
    },
    decisions: arrayValue(body.decisions, 'decisions').map((item, index) => parseDecision(item, `decisions[${index}]`)),
    verifications: arrayValue(body.verifications, 'verifications').map((item, index) => parseVerification(item, `verifications[${index}]`)),
    recall: {
      positive: parseRecallGroup(recall.positive, 'recall.positive'),
      negative: parseRecallGroup(recall.negative, 'recall.negative'),
      counterExamples: parseRecallGroup(recall.counterExamples, 'recall.counterExamples'),
    },
    missingLinks: stringArray(body.missingLinks, 'missingLinks'),
    notes: stringArray(body.notes, 'notes'),
  };
}

function parseDecisionRecord(value: unknown): GoalDecisionRecord {
  const envelope = record(value, 'response');
  const body = record(envelope.data, 'data');
  return {
    rowId: stringValue(body.rowId, 'data.rowId'),
    edgeId: stringValue(body.edgeId, 'data.edgeId'),
    decision: parseDecision(body.decision, 'data.decision'),
  };
}

function parseReadingRecord(value: unknown): GoalReadingRecord {
  const envelope = record(value, 'response');
  const body = record(envelope.data, 'data');
  return {
    written: booleanValue(body.written, 'data.written'),
    duplicate: booleanValue(body.duplicate, 'data.duplicate'),
    reading: parseReading(body.reading, 'data.reading'),
  };
}

function parseVerificationRecord(value: unknown): GoalVerification {
  const envelope = record(value, 'response');
  const body = record(envelope.data, 'data');
  return parseVerification(body.verification, 'data.verification');
}

function resolveBase(baseUrl: string | undefined): string {
  const raw = baseUrl === undefined ? getApiBase() : baseUrl;
  return raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(code: string, message: string, httpStatus: number): GoalApiError {
  console.warn(`[goal-experience] ${code}: ${message}`);
  return { ok: false, code, message, httpStatus };
}

async function request<T>(
  path: string,
  init: RequestInit,
  options: GoalLoaderOptions,
  parser: (payload: unknown) => T,
): Promise<GoalApiResult<T>> {
  const fetchImpl = options.fetchImpl ?? ((url: string, requestInit: RequestInit) => fetch(url, requestInit));
  let response: GoalResponse;
  try {
    response = await fetchImpl(`${resolveBase(options.baseUrl)}${path}`, {
      ...init,
      headers: { ...authHeader(), ...init.headers },
    });
  } catch (error) {
    return failure('NETWORK_ERROR', `服务不可用：${messageOf(error)}`, 0);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    return failure('INVALID_JSON', `响应不是合法 JSON：${messageOf(error)}`, response.status);
  }
  if (!response.ok) {
    const body = isRecord(payload) ? payload : {};
    const code = typeof body.code === 'string' ? body.code : `HTTP_${response.status}`;
    const rawMessage = typeof body.message === 'string'
      ? body.message
      : typeof body.error === 'string' ? body.error : '请求失败';
    if (response.status === 401) expireSession();
    return failure(code, rawMessage, response.status);
  }
  try {
    const body = record(payload, 'response');
    if (body.ok !== true) throw new GoalResponseShapeError('成功响应缺少 ok=true');
    const data = parser(body);
    const degraded = body.degraded === undefined ? false : booleanValue(body.degraded, 'degraded');
    const errors = body.errors === undefined ? [] : stringArray(body.errors, 'errors');
    if (degraded) console.warn(`[goal-experience] 服务端降级：${errors.join(' | ') || '未提供 errors'}`);
    return { ok: true, data, degraded, errors };
  } catch (error) {
    return failure('INVALID_RESPONSE', messageOf(error), response.status);
  }
}

/**
 * @input deptId 来自当前客户或用户输入；options 可注入 baseUrl/fetchImpl。
 * @output 目标列表与后端 count；只使用 data[].goalId/title。
 * @degraded 服务端 degraded 原样返回并保留 errors；网络/形状失败返回结构化错误。
 * @error 永不抛出；失败为 {ok:false,code,message,httpStatus}，401 同步失效登录态。
 */
export async function fetchGoals(deptId: string, options: GoalLoaderOptions = {}): Promise<GoalApiResult<GoalListData>> {
  return request(`/api/workspace/${encodeURIComponent(deptId)}/goals`, { method: 'GET' }, options, parseGoalList);
}

/**
 * @input goalId 必须来自 fetchGoals；options 可注入 baseUrl/fetchImpl。
 * @output GoalExperience 全套只读模型，包括 degraded 与 errors。
 * @degraded 服务端 degraded=true 时仍返回 data，不补读数、不隐藏 errors。
 * @error 永不抛出；网络、非 2xx、非 JSON、形状非法均返回结构化错误。
 */
export async function fetchExperience(goalId: string, options: GoalLoaderOptions = {}): Promise<GoalApiResult<GoalExperience>> {
  return request(`/api/workspace/goals/${encodeURIComponent(goalId)}/experience`, { method: 'GET' }, options, parseExperience);
}

/**
 * @input goalId 与 GoalDecisionInput；actions/expected/reviewAt 由表单必填校验。
 * @output 新决定 rowId/edgeId/decision，不修改旧决定。
 * @degraded 非 2xx 不伪装成功；服务端错误码与消息原样保留。
 * @error 永不抛出；失败为结构化 GoalApiError。
 */
export async function postDecision(
  goalId: string,
  input: GoalDecisionInput,
  options: GoalLoaderOptions = {},
): Promise<GoalApiResult<GoalDecisionRecord>> {
  return request(`/api/workspace/goals/${encodeURIComponent(goalId)}/decisions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, options, parseDecisionRecord);
}

/**
 * @input goalId 与 GoalReadingInput；value=null 表示显式缺失，绝不补 0。
 * @output written/duplicate/reading；duplicate=true 原样交给界面提示。
 * @degraded 写失败或服务不可用均返回错误，不返回假写入记录。
 * @error 永不抛出；网络、非 2xx、非 JSON、形状非法均返回结构化错误。
 */
export async function postReading(
  goalId: string,
  input: GoalReadingInput,
  options: GoalLoaderOptions = {},
): Promise<GoalApiResult<GoalReadingRecord>> {
  return request(`/api/workspace/goals/${encodeURIComponent(goalId)}/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, options, parseReadingRecord);
}

/**
 * @input goalId、决定 rowId 与至少一条替代解释。
 * @output 新追加的 GoalVerification，含 verdict/comparison/gaps/attribution。
 * @degraded 未到窗口及写失败保留后端错误码，不生成前端回验结果。
 * @error 永不抛出；失败为结构化 GoalApiError。
 */
export async function postVerification(
  goalId: string,
  rowId: string,
  input: GoalVerificationInput,
  options: GoalLoaderOptions = {},
): Promise<GoalApiResult<GoalVerification>> {
  return request(`/api/workspace/goals/${encodeURIComponent(goalId)}/decisions/${encodeURIComponent(rowId)}/verification`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, options, parseVerificationRecord);
}
