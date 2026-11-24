#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# commit-msg-check.sh — 提交消息最小检查（#1490 旧治理退役后）
#
# 规则（只保留三项）:
#   1. Conventional Commits 首行；
#   2. 消息必须引用 Gitea Issue 号（#NNN）——任务唯一编号；
#   3. 非平凡变更（scripts/、src/、app/、extensions/、cycles/、expert/、AGENTS.md 等）
#      必须在消息里引用存在的四态 Note（memory/notes/…md 或 decisions/…md）。
#
# 不再检查 claim、task-brief、D#、认领归属、写集或 review JSON。
# 退出码: 0 通过 / 1 违规 / 2 输入不可读。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail

MSG_FILE="${1:-}"
if [ -z "$MSG_FILE" ] || [ ! -f "$MSG_FILE" ]; then
  echo "commit-msg: 无法读取提交消息文件: ${MSG_FILE:-<empty>}" >&2
  exit 2
fi

MSG="$(cat "$MSG_FILE")"
SUBJECT="$(printf '%s\n' "$MSG" | head -1)"

if ! printf '%s' "$SUBJECT" | grep -Eq '^(feat|fix|docs|chore|test|refactor|perf|build|ci|style|revert)(\([^)]+\))?!?: .+'; then
  echo "❌ 提交首行必须符合 Conventional Commits，例如: chore(#1490): 说明" >&2
  exit 1
fi

if ! printf '%s' "$MSG" | grep -Eq '#[0-9]+'; then
  echo "❌ 提交消息必须引用 Gitea Issue 号（如 #1490）" >&2
  exit 1
fi

STAGED="$(git diff --cached --name-only 2>/dev/null || true)"
if printf '%s\n' "$STAGED" | grep -Eq '^(scripts/|src/|app/|electron-renderer/|extensions/|cycles/|expert/|AGENTS\.md$|CLAUDE\.md$|memory/notes/README\.md$)'; then
  NOTE_PATH="$(printf '%s\n' "$MSG" | grep -oE '(memory/notes|decisions)/[A-Za-z0-9_./-]+\.md' | head -1 || true)"
  if [ -z "$NOTE_PATH" ]; then
    echo "❌ 非平凡变更必须在提交消息引用四态 Note（memory/notes/…md 或 decisions/…md）" >&2
    exit 1
  fi
  if [ ! -f "$NOTE_PATH" ]; then
    echo "❌ 提交消息引用的 Note 不存在: $NOTE_PATH" >&2
    exit 1
  fi
fi

exit 0
