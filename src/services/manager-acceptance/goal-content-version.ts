/**
 * Synova 权威 goalContentVersion V1.
 *
 * 输入只有 Synova 权威 GOAL 节点的 props（graph_store 的 GOAL 内容），输出
 * `gcv_<sha256>`：同一内容跨请求/重启同值，任一内容字段变化即换值。
 * 不读取调用方自报值，也不使用 COS 的 `sha256-…` 指纹。
 *
 * 纳入内容版本的字段（缺省按稳定空值处理）:
 *   title, description, priority, ownerDeptId, assignedTo, deadline,
 *   metrics, successCriteria, dependsOn, conflictsWith, plannedDurationDays
 * 明确不纳入: status, createdAt, lastModifiedAt 等非内容元数据。
 *
 * @input GOAL node props（unknown 字段容忍缺失）
 * @output `gcv_` + 64 hex（稳定 SHA-256 canonical JSON）
 * @degraded 无 I/O、无降级；纯函数
 * @authority Synova GOAL 内容（唯一来源）
 * @not-here 不读请求体、不读 COS 指纹、不写数据库
 * @error 无抛出（调用方用 isGoalContentVersion 做形状判别）
 */
import { createHash } from 'node:crypto';

export const GOAL_CONTENT_VERSION_PREFIX = 'gcv_';

const GCV_PATTERN = /^gcv_[0-9a-f]{64}$/;

/** 递归稳定序列化：对象 key 按字典序，数组保序；undefined 字段被丢弃（与 JSON 一致）。 */
function sortForCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => sortForCanonicalJson(item));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item !== undefined) sorted[key] = sortForCanonicalJson(item);
    }
    return sorted;
  }
  return value;
}

/** 规范化 JSON（stable key order）；同语义对象 → 同字符串。 */
export function canonicalGoalContentJson(value: unknown): string {
  return JSON.stringify(sortForCanonicalJson(value));
}

function textOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function arrayOrEmpty(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 从 Synova 权威 GOAL props 计算内容版本。
 * 缺省/空值做稳定归一：字符串 → ''，可空字符串 → null，数组 → []，计划天数 → null。
 */
export function goalContentVersionOf(props: Record<string, unknown>): string {
  const content = {
    title: textOrEmpty(props.title),
    description: textOrEmpty(props.description),
    priority: textOrEmpty(props.priority),
    ownerDeptId: textOrEmpty(props.ownerDeptId),
    assignedTo: nullableText(props.assignedTo),
    deadline: textOrEmpty(props.deadline),
    metrics: arrayOrEmpty(props.metrics),
    successCriteria: arrayOrEmpty(props.successCriteria),
    dependsOn: arrayOrEmpty(props.dependsOn),
    conflictsWith: arrayOrEmpty(props.conflictsWith),
    plannedDurationDays: finiteNumberOrNull(props.plannedDurationDays),
  };
  const digest = createHash('sha256').update(canonicalGoalContentJson(content)).digest('hex');
  return `${GOAL_CONTENT_VERSION_PREFIX}${digest}`;
}

/** 校验 Synova goalContentVersion 形状（`gcv_` + 64 hex）。 */
export function isGoalContentVersion(value: unknown): value is string {
  return typeof value === 'string' && GCV_PATTERN.test(value);
}
