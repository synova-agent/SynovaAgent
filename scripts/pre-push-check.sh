#!/bin/bash
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# pre-push-check.sh — 推送前最小检查（#1490 旧治理退役后）
#
# 契约（铁律 47）:
#   @input  无（由 pre-push hook 调用，其余参数一律忽略）
#   @output Secrets 扫描 + 全仓冲突标记扫描的原始输出与裁定行
#   @exit   0 = 通过；1 = 有阻断项；2 = 检查自身无法执行（缺脚本，判不了 ≠ 通过）
#   @degraded 缺脚本 ⇒ stderr `degraded: <原因>` 并按 exit 2 阻断
#
# 本地只做 Secrets 与冲突标记；工程质量权威 = Gitea core-gates。
# 不再检查 claim、task-brief、D#、并行写集、local-gates、GATE-INVENTORY、
# 封签测试、门禁完整性或历史红绿（旧实现已随本批退役）。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || { echo "pre-push: 无法进入仓库根" >&2; exit 2; }

FAIL=0
DEGRADED=0

if [ ! -f scripts/check-secrets.sh ]; then
  echo "degraded: 缺 scripts/check-secrets.sh" >&2
  DEGRADED=1
else
  echo "── Secrets ──"
  bash scripts/check-secrets.sh || FAIL=1
fi

if [ ! -f scripts/control-tower/check-conflict-markers.sh ]; then
  echo "degraded: 缺 scripts/control-tower/check-conflict-markers.sh" >&2
  DEGRADED=1
else
  echo "── 冲突标记（全仓）──"
  bash scripts/control-tower/check-conflict-markers.sh --root "$ROOT" --all || FAIL=1
fi

if [ "$DEGRADED" -ne 0 ]; then
  echo "pre-push: 检查自身无法执行 —— 判不了 ≠ 通过（exit 2）" >&2
  exit 2
fi
if [ "$FAIL" -ne 0 ]; then
  echo "pre-push: 存在阻断项（修复后重新推送）" >&2
  exit 1
fi
echo "pre-push: 本地最小检查通过；工程质量由 core-gates 判定"
exit 0
