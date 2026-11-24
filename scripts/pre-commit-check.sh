#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# pre-commit-check.sh — 本地高价值检查（#1490 旧治理退役后）
#
# 只保留:
#   1. Secrets；
#   2. 冲突标记；
#   3. 类型（有 .ts 暂存时 tsc --noEmit）；
#   4. 架构边界（有 src/** 暂存时）；
# 其余旧治理组（claim、task-brief、task-state、review、acceptance、并行写集、
# 门禁自检、FACE-TOTAL、QUARANTINE、quality-delta、tool-args）全部退出。
#
# 退出码: 0 通过 / 1 真红 / 2 检查自身无法执行。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || { echo "pre-commit: 无法进入仓库根" >&2; exit 2; }

STAGED="$(git diff --cached --name-only 2>/dev/null || true)"
[ -z "$STAGED" ] && { echo "pre-commit: 无暂存文件"; exit 0; }

FAIL=0
run_check() { # <label> <command...>
  local label="$1"; shift
  echo "── $label ──"
  if "$@"; then echo "  ✅ $label"; else echo "  ❌ $label"; FAIL=1; fi
}

if [ -f scripts/check-secrets.sh ]; then
  run_check "Secrets" bash scripts/check-secrets.sh
fi

if [ -f scripts/control-tower/check-conflict-markers.sh ]; then
  run_check "冲突标记" bash scripts/control-tower/check-conflict-markers.sh --root "$ROOT"
fi

if printf '%s\n' "$STAGED" | grep -qE '\.ts$'; then
  if [ -f node_modules/typescript/bin/tsc ]; then
    run_check "类型 (tsc --noEmit)" node node_modules/typescript/bin/tsc --noEmit
  elif command -v tsc >/dev/null 2>&1; then
    run_check "类型 (tsc --noEmit)" tsc --noEmit
  else
    echo "pre-commit: degraded: tsc 不可用（判不了 ≠ 通过）" >&2
    exit 2
  fi
fi

if printf '%s\n' "$STAGED" | grep -qE '^src/' && [ -f scripts/check-architecture.sh ]; then
  run_check "架构边界" bash scripts/check-architecture.sh
fi

exit "$FAIL"
