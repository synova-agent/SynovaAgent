/**
 * src/security/master-secret.ts —— 主密钥解析（#838 E-2 · SF-05 #601 · fail-closed）
 *
 * 背景:
 *   - #838 E-2 把「主密钥缺失 → 空串」改成抛 typed error；但当时保留了
 *     `config.engineTokens` 回退 —— engine token 是另一类凭据，不能当数据库加密主密钥。
 *   - SF-05 (#601): 主密钥只能来自显式 `CREDENTIAL_MASTER_KEY`（非 dev）；不再回退
 *     `config.engineTokens`；显式 key 必须 ≥32 字符且不是已知占位默认值。
 *
 * 契约（铁律 47）:
 *   @input  config: { devMode?: boolean; engineTokens?: string }（bootstrap/server 的已加载配置）
 *           ＋ 环境变量 `CREDENTIAL_MASTER_KEY`（唯一主密钥来源；`engineTokens` 已不参与）
 *   @output 非空主密钥字符串
 *   @exit   不直接退出进程；**抛 typed error**（带 code/phase/retryable），
 *           由启动路径的既有 try/catch 转成"启动失败 + 可读 code"（铁律 32）
 *           - 缺失：`MasterSecretMissingError` → code=`MASTER_SECRET_MISSING`
 *           - 过短/占位/纯重复：`MasterSecretInsecureError` → code=`MASTER_SECRET_INSECURE`
 *   @degraded **无降级**：缺配置/弱配置一律拒绝启动；只有**显式** `devMode === true`
 *           且未提供 env 时才允许可预测的开发密钥（仅本地开发，不是生产）
 *   @error 错误消息绝不回显 `CREDENTIAL_MASTER_KEY` 的值（不打印 Secret）
 *
 * 已知限制: 本模块只负责"取哪个值 + 最低强度门槛"，不做 KMS/轮换（另卡）。
 */

/** 主密钥最低长度（显式 `CREDENTIAL_MASTER_KEY` 的门槛）。 */
const MIN_MASTER_SECRET_LENGTH = 32;

/** 已知占位/默认主密钥（trim + 小写归一后按包含判断；命中即拒绝）。 */
const PLACEHOLDER_MASTER_SECRETS = [
  'change-me-in-production',
  'synova-dev-token',
  'synova-dev-secret',
  'change-me',
  'changeme',
  'replace-me',
  'your-master-key',
  'your-master-secret',
] as const;

export class MasterSecretMissingError extends Error {
  readonly code = 'MASTER_SECRET_MISSING';
  readonly phase = 'startup';
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'MasterSecretMissingError';
  }
}

export class MasterSecretInsecureError extends Error {
  readonly code = 'MASTER_SECRET_INSECURE';
  readonly phase = 'startup';
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'MasterSecretInsecureError';
  }
}

export interface MasterSecretSource {
  devMode?: boolean;
  /**
   * @deprecated SF-05 (#601) 起**不再**作为主密钥来源；保留字段只为调用方类型兼容。
   * engine token 是另一类凭据，不得当数据库加密主密钥。
   */
  engineTokens?: string;
}

/** devMode 下的开发密钥（**仅**显式 devMode=true 且未设 env 时使用；与历史值逐字一致，避免 dev 数据打不开）。 */
const DEV_MASTER_SECRET = 'synova-dev-secret';

/** 显式主密钥的最低强度门槛：≥32 字符、非占位默认值、非全同一字符。不回显 key。 */
function assertStrongMasterSecret(value: string): void {
  const normalized = value.toLowerCase();
  const placeholder = PLACEHOLDER_MASTER_SECRETS.some((token) => normalized.includes(token));
  const repeated = /^([\s\S])\1*$/.test(value);
  if (value.length < MIN_MASTER_SECRET_LENGTH || placeholder || repeated) {
    throw new MasterSecretInsecureError(
      '主密钥不合规：CREDENTIAL_MASTER_KEY 至少 32 字符，且不得为已知占位默认值或全同一字符 —— '
        + '拒绝启动（fail-closed）。请显式配置随机生成的高熵主密钥。'
        + ' [code=MASTER_SECRET_INSECURE phase=startup retryable=false]',
    );
  }
}

/**
 * 解析主密钥：唯一来源是显式 `CREDENTIAL_MASTER_KEY`（trim 后 ≥32 字符、非占位）。
 * 未配置 env 时只有显式 `devMode === true` 才返回开发常量；否则抛
 * `MasterSecretMissingError`。`config.engineTokens` 完全不参与（不再回退）。
 *
 * @throws MasterSecretMissingError 未设 env 且非 devMode（fail-closed，**绝不返回空串**）
 * @throws MasterSecretInsecureError 显式 env 过短/占位/纯重复（devMode=true 也一样拒绝）
 */
export function resolveMasterSecret(config: MasterSecretSource): string {
  const fromEnv = (process.env['CREDENTIAL_MASTER_KEY'] ?? '').trim();
  if (fromEnv) {
    assertStrongMasterSecret(fromEnv);
    return fromEnv;
  }

  // SF-05 (#601): config.engineTokens 不再读、不再 return —— 故意不引用该字段。
  if (config.devMode === true) return DEV_MASTER_SECRET;

  throw new MasterSecretMissingError(
    '主密钥缺失：未设置 CREDENTIAL_MASTER_KEY，且未显式开启 devMode —— '
      + '拒绝启动（fail-closed）。生产须配置 ≥32 字符的显式 CREDENTIAL_MASTER_KEY；'
      + '仅本地开发可显式 DEV_MODE=true。'
      + ' [code=MASTER_SECRET_MISSING phase=startup retryable=false]',
  );
}
