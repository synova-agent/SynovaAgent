import type { ThresholdResolution } from './types';

export interface ThresholdResolveInput {
  orgId: string;
  sentinelId: string;
  period: string;
}

export type ThresholdResolveResult = {
  ok: true;
  value: ThresholdResolution;
} | {
  ok: false;
  status: number;
  code: string;
  message: string;
  value?: ThresholdResolution;
};

export interface ThresholdResolver {
  resolve(input: ThresholdResolveInput): Promise<ThresholdResolveResult>;
}

let registeredResolver: ThresholdResolver | null = null;

/**
 * @input deploy 组合根提供的阈值解析端口；null 用于明确卸载。
 * @output 无；哨兵 wrapper 通过 getThresholdResolver 消费同一实例。
 * @degraded 未注册不伪造解析器，由 wrapper 返回 PORT_UNAVAILABLE 并 fail-closed。
 * @authority 只保存③侧解析依赖，不暴露④写入或数据库句柄。
 * @not-here 不动态 import L2、不解析阈值、不处理 HTTP/RBAC。
 * @error 无；注册缺席由消费方显式标记。
 */
export function setThresholdResolver(resolver: ThresholdResolver | null): void {
  registeredResolver = resolver;
}

export function getThresholdResolver(): ThresholdResolver | null {
  return registeredResolver;
}
