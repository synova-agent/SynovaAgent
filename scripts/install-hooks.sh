#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# install-hooks.sh — 安装最小 git hooks（#1490 旧治理退役后）
#
# 只安装三个钩子，全部 exec 仓内脚本:
#   pre-commit  -> scripts/pre-commit-check.sh
#   pre-push    -> scripts/pre-push-check.sh
#   commit-msg  -> scripts/commit-msg-check.sh
# 不再安装 post-commit、bypass ledger、claim/task-brief/session hooks。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || { echo "install-hooks: 无法进入仓库根" >&2; exit 2; }
HOOK_DIR="$(git rev-parse --git-path hooks)"
mkdir -p "$HOOK_DIR"

install_hook() { # <name> <target-script>
  local name="$1"
  local script="$2"
  local target="$HOOK_DIR/$name"
  cat > "$target" <<EOF
#!/bin/bash
exec bash "\$(git rev-parse --show-toplevel)/$script" "\$@"
EOF
  chmod +x "$target"
  echo "  ✅ $name -> $script"
}

echo "=== SynovaAgent 最小 hooks 安装 ==="
install_hook pre-commit scripts/pre-commit-check.sh
install_hook pre-push scripts/pre-push-check.sh
install_hook commit-msg scripts/commit-msg-check.sh
echo "✅ 完成。工程质量权威 = Gitea core-gates。"
