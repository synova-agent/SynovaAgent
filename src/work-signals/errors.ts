/**
 * 安全错误类型：只携带固定机器码，不携带上游响应/地址/凭据/原文/栈信息。
 * message 固定为 code，确保即使被意外打印也不会泄漏敏感值。
 */

export class WorkSignalError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'WorkSignalError';
    this.code = code;
  }
}

export class EnvFileError extends WorkSignalError {
  constructor(code: string) {
    super(code);
    this.name = 'EnvFileError';
  }
}

export class StateError extends WorkSignalError {
  constructor(code: string) {
    super(code);
    this.name = 'StateError';
  }
}

export class UpstreamError extends WorkSignalError {
  constructor(code: 'source_unavailable' | 'source_rate_limited') {
    super(code);
    this.name = 'UpstreamError';
  }
}

export class CredentialsError extends WorkSignalError {
  constructor() {
    super('credentials_unavailable');
    this.name = 'CredentialsError';
  }
}

/** 只把已知安全码映射为对外文案；未知错误一律固定为 fallback。 */
export function safeCode(error: unknown, fallback = 'internal_error'): string {
  if (error instanceof WorkSignalError) return error.code;
  return fallback;
}
