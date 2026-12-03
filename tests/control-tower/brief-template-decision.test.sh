#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# brief-template-decision.test.sh — D333 决策参考框架落地测试（#1490 修剪后）
#
# 覆盖（铁律 48：正常/降级/边界）:
#   1. doc-registry.json 注册 DECISION-REFERENCE.md
#   2. inject-context.py 注入器含 DECISION-REFERENCE 引用
#   3. AGENTS.md 引用 DECISION-REFERENCE（新 session 必读）
#
# 🔴 #1490/PR #1491 修剪说明（如实留痕）:
#   旧版另有「模板含 ### c) 决策参考系 / Q0 冲突走四步 / 模板生成 brief 实测 / 四步完整性」
#   四段断言 —— 其对象 `scripts/workflow/generate-task-brief.py`（旧 brief 模板生成器）已随
#   旧治理退役删除 ⇒ 对应断言**无被测对象**，本批只移除这些死段，保留仍有效判据（注册/注入/引用）。
#
# 用法: bash tests/control-tower/brief-template-decision.test.sh
# 退出码: 0 = 全绿；1 = 有断言失败
# ═══════════════════════════════════════════════════════════════════════════════
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REGISTRY="$REPO_DIR/scripts/control-tower/doc-registry.json"
INJECTOR="$REPO_DIR/scripts/control-tower/inject-context.py"
DECISION_DOC="$REPO_DIR/docs/synova/coordination/DECISION-REFERENCE.md"

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  ❌ $1" >&2; }
assert_contains() { if printf '%s' "$1" | grep -qF "$2"; then pass "$3"; else fail "$3 — 未找到: $2"; fi; }

echo "═══════════════════════════════════════════════════════════"
echo "  D333 决策参考框架落地测试（#1490 修剪后）"
echo "═══════════════════════════════════════════════════════════"
echo ""

# ── 前置：DECISION-REFERENCE.md 必须存在（创始人定稿）──
if [ ! -f "$DECISION_DOC" ]; then
  fail "DECISION-REFERENCE.md 不存在 — 框架源头缺失"
fi

# ── 1. doc-registry 注册 ──
echo "── 1. doc-registry 注册 ──"
assert_contains "$(cat "$REGISTRY" 2>/dev/null)" "DECISION-REFERENCE" "doc-registry.json 注册 DECISION-REFERENCE" # swallow-ok: 文件缺失时测试读取（缺失=测试失败）

# ── 2. inject-context.py 引用 ──
echo "── 2. 注入器引用 ──"
assert_contains "$(cat "$INJECTOR" 2>/dev/null)" "DECISION-REFERENCE" "inject-context.py 含 DECISION-REFERENCE 引用" # swallow-ok: 文件缺失时测试读取（缺失=测试失败）

# ── 3. AGENTS.md 引用（新 session 必读；CLAUDE.md 已于 2026-10-12 退役）──
echo "── 3. AGENTS.md 引用 ──"
assert_contains "$(cat "$REPO_DIR/AGENTS.md" 2>/dev/null)" "DECISION-REFERENCE" "AGENTS.md 引用 DECISION-REFERENCE（新 session 必读）" # swallow-ok: 文件缺失时测试读取（缺失=测试失败）

echo ""
echo "═══════════════════════════════════════════════════════════"
echo "  结果: $PASS 通过, $FAIL 失败"
if [ "$FAIL" -gt 0 ]; then
  echo "  Status: ❌ brief-template-decision 测试未通过"
  echo "═══════════════════════════════════════════════════════════"
  exit 1
fi
echo "  Status: ✅ brief-template-decision 测试全部通过"
echo "═══════════════════════════════════════════════════════════"
exit 0
