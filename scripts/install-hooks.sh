#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# install-hooks.sh — Git Hooks 安装脚本（#1490 旧治理退役后）
#
# 用法: bash scripts/install-hooks.sh
#
# 只安装三个钩子，包装器一律 `exec` 仓内脚本（**退出码原样透传** ⇒ 判定即阻断）:
#   pre-commit -> scripts/pre-commit-check.sh
#   commit-msg -> scripts/commit-msg-check.sh   （透传 $1 = 提交信息文件）
#   pre-push   -> scripts/pre-push-check.sh     （透传 $1/$2 = remote 名/URL）
#
# 不再安装 post-commit（旁路账本/影子提交机制已随旧治理退役），
# 也不再安装 synova-commit alias（commit gatekeeper 已退役）。
# 包装器用 `git rev-parse --show-toplevel` 运行时求值 ⇒ 克隆到任何机器路径均可用。
# ═══════════════════════════════════════════════════════════════════════════════
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"

echo "=== SynovaAgent Git Hooks 安装（最小三项）==="
mkdir -p "$ROOT/scripts/hooks"

install_hook() { # <hook 名> <仓内脚本相对路径>
  local name="$1" script="$2" target
  target="$ROOT/.git/hooks/$name"
  if [ ! -f "$ROOT/$script" ]; then
    echo "  !! $name 入口缺失: $script — 跳过" >&2
    return
  fi
  printf '%s\n' \
    '#!/bin/bash' \
    "exec bash \"\$(git rev-parse --show-toplevel)/$script\" \"\$@\"" > "$target"
  chmod +x "$target"
  echo "  ✅ $name -> $script"
}

# ═══ D540: 降级记录（degraded-events.log，铁律 11 不静默）═══
_degraded_log() {
  # 契约(铁律 47): @input $1=component $2=reason; @output append degraded-events.log;
  #               @degraded 写失败静默（降级记录失败不阻断脚本，铁律 31）
  local comp="$1" reason="$2"
  local dlog="${SYNO_CT_DIR:-$ROOT/.codex/control-tower}/logs/degraded-events.log"
  mkdir -p "$(dirname "$dlog")" 2>/dev/null || true  # swallow-ok: 目录创建失败不阻断
  echo "{\"time\": \"$(date -u +%Y-%m-%dT%H:%M:%S+00:00)\", \"component\": \"$comp\", \"reason\": \"$reason\"}" >> "$dlog" 2>/dev/null || true  # swallow-ok: 降级记录失败不阻断
}

# D540: clone 环境 git 配置初始化（幂等）——仅在 local 未设时写默认
_ensure_clone_git_config() {
  # 契约(铁律 47):
  #   @input  — $ROOT（仓库根）+ env: SYNO_GIT_NAME(默认 synova-mac) / SYNO_GIT_EMAIL(默认 claworg@users.noreply.github.com)
  #             / SYNO_GIT_CREDENTIAL_HELPER(默认 osxkeychain)
  #   @output — user.name/user.email 已设（local 未设则写 local；local 已有则跳过不覆盖）;
  #             core.quotepath=false; credential.helper（若 local 未设）
  #   @degraded — 任一 git config 写入失败 → degraded 记录（铁律 11），不阻断 hooks 安装
  local name="${SYNO_GIT_NAME:-synova-mac}"
  local email="${SYNO_GIT_EMAIL:-claworg@users.noreply.github.com}"
  local degraded=0
  if ! git -C "$ROOT" config --local user.name >/dev/null 2>&1; then
    git -C "$ROOT" config --local user.name "$name" || degraded=1
  fi
  if ! git -C "$ROOT" config --local user.email >/dev/null 2>&1; then
    git -C "$ROOT" config --local user.email "$email" || degraded=1
  fi
  # core.quotepath=false —— 中文文件名不被转义（D339）
  git -C "$ROOT" config --local core.quotepath false || degraded=1
  # credential.helper —— push 凭据；local 未设才配（已有则不动，尊重 token）
  if ! git -C "$ROOT" config --local credential.helper >/dev/null 2>&1; then
    git -C "$ROOT" config --local credential.helper "${SYNO_GIT_CREDENTIAL_HELPER:-osxkeychain}" 2>/dev/null || degraded=1
  fi
  if [ "$degraded" -ne 0 ]; then
    echo "  ⚠️  部分 git 配置写入失败 — 中文文件名/push 可能降级 (degraded)" >&2
    _degraded_log "install-hooks.clone-config" "git config 写入部分失败 (degraded=$degraded)"
  fi
  echo "  ✅ clone git 配置初始化 — user=$name <$email> / quotepath=false / credential.helper"
}

install_hook "pre-commit" "scripts/pre-commit-check.sh"
install_hook "commit-msg" "scripts/commit-msg-check.sh"
install_hook "pre-push"   "scripts/pre-push-check.sh"

_ensure_clone_git_config

# CT-47 / D457 + D1145: 注册 union 合并驱动（`.claude/reference-map.md` 仍声明 merge=union）
#   幂等: 重复运行 set 覆盖，无害。
git config merge.union.driver "git merge-file --union %A %O %B" 2>/dev/null || true  # swallow-ok: git config 失败=非 git 仓库/只读, 降级不阻断
echo "  ✅ git config merge.union.driver — reference-map.md 自动合并"

# D515 项8: git 网络韧性（Codex P9）— 30s 低于 1KB/s 即断，快速失败。幂等。
git config http.lowSpeedLimit 1000 2>/dev/null || true  # swallow-ok: 非 git 仓库/只读降级不阻断
git config http.lowSpeedTime 30 2>/dev/null || true
echo "  ✅ git config http.lowSpeedLimit/Time — 慢连接 30s 快速失败"

echo ""
echo "✅ 安装完成。当前 hooks:"
ls -la "$(git rev-parse --git-path hooks)" | grep -v ".sample" || true
