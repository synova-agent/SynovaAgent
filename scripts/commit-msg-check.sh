#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# commit-msg-check.sh — 提交消息最小检查（#1490 旧治理退役后）
#
# 契约（铁律 47）:
#   @input  <msg-file>（git commit-msg hook 传入；MERGE_HEAD 存在 ⇒ 直接放行）
#   @output Conventional Commits 首行提示 + Issue 号提示（两者均**只提示、不阻断**）
#   @exit   0 = 通过（含提示路径）；1 = 保留（当前无阻断判据）；2 = 消息文件不可读
#   @degraded 无
#
# 为什么只提示不阻断（#1436 + #1551）：首行格式与 Issue 引用属**形态问题**，
#   不承载语义判定；本地软提示的权威门是 Gitea core-gates。
#   **不再**检查 claim 认领、task-brief、D#、认领归属、写集、四态 Note 或 review JSON
#   —— 这些判据已随旧治理退役，不在默认路径复活。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail

MSG_FILE="${1:-}"
if [ -z "$MSG_FILE" ] || [ ! -f "$MSG_FILE" ]; then
  echo "commit-msg: 无法读取提交消息文件: ${MSG_FILE:-<empty>}" >&2
  exit 2
fi

# D513/①：merge 提交豁免 —— 构成提交各自已过本地检查，merge commit 无新声明语义
if [ -f "$(git rev-parse --git-dir 2>/dev/null)/MERGE_HEAD" ]; then  # swallow-ok: rev-parse 失败=非 git 环境=条件自然 false
  echo "  ℹ MERGE_HEAD 存在 — merge 提交，跳过消息检查"
  exit 0
fi

COMMIT_MSG="$(cat "$MSG_FILE" 2>/dev/null || echo "")"
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'

if printf '%s\n' "$COMMIT_MSG" | grep -qE '^(Merge |Revert )'; then exit 0; fi

# scope 字符集加 `#` 与数字（`feat(#1234): …`）。连字符必须置于字符类末位：
#   `\-` 在 BSD grep 的 ERE 字符类里非法（实测 `grep: invalid character range`）。
PATTERN='^(feat|fix|chore|docs|test|refactor|perf|style|ci|build)(\([a-zA-Z0-9_.+#-]+\))?: .{1,140}$'
FIRST_LINE="$(printf '%s\n' "$COMMIT_MSG" | head -1)"
FORMAT_OK=0
if printf '%s\n' "$FIRST_LINE" | LC_ALL=C grep -qE "$PATTERN"; then
  FORMAT_OK=1
fi

if [ "$FORMAT_OK" = "1" ]; then
  echo -e "${GREEN}✅ Commit 首行符合 Conventional Commits${RESET}"
else
  echo -e "${YELLOW}⚠ Commit 首行不符合 Conventional Commits（仅提示，不阻断）${RESET}"
  echo "  当前首行: ${FIRST_LINE}"
  echo "  建议格式: type(scope): subject（示例: feat(#1551): 原型期轻流程接线）"
fi

if printf '%s\n' "$COMMIT_MSG" | grep -qE '#[0-9]+'; then
  echo -e "${GREEN}✅ 提交消息含 Issue 引用${RESET}"
else
  echo -e "${YELLOW}  ⚠ 建议在提交消息中引用 Issue 号（如 #1551）——仅提示，不阻断${RESET}"
fi

exit 0
