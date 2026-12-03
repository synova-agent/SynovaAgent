#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# notes-four-state.test.sh — D395-a Agent Notes 四态结构测试（#1490 修剪后）
#
# 覆盖矩阵（铁律 48: 正常 + 边界，非空壳）:
#   组 1 结构: 四态目录存在 / memory/ 零 .md 残留 / archived 归档 ≥20 文件（棘轮）
#   组 2 契约: README 四字段头（状态/日期/决策/理由）+ git mv 迁移规则
#   组 3 回归: #1436 首行格式降噪 —— 非法 Conventional Commits 只提示不阻断
#
# 🔴 #1490/PR #1491 修剪说明（如实留痕）:
#   ① 旧「组 3 Note 引用门禁」五条断言**删除** —— 该门禁已随之退役（四态 Note 不再是
#      普通提交的强制项，#1551 + #1490），断言无被测对象。
#   ② 旧「组 4 generate-task-brief.py 含 ### d) 相关 Note 引用」**删除** ——
#      该脚本整体已随旧治理退役删除。
#   ③ 组 1 归档数由「恰 20」改「≥20」：归档目录只增不减，写死相等会在每次正常归档后假红
#      （改前实测 21 个 ⇒ 断言恒红）；棘轮口径仍能发现"归档被删"。
#
# 用法: bash tests/control-tower/notes-four-state.test.sh
# 退出码: 0 = 全部通过, 1 = 有失败
# ═══════════════════════════════════════════════════════════════════════════════
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMMIT_MSG_CHECK="$REPO_DIR/scripts/commit-msg-check.sh"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  ❌ $1" >&2; }

echo "═══════════════════════════════════════════════════════════"
echo "  D395-a: Agent Notes 四态结构测试（#1490 修剪后）"
echo "═══════════════════════════════════════════════════════════"
echo ""

# ═══ 组 1: 四态目录 + 旧文件归档 ═══
echo "── 组 1: 四态目录 + 旧文件归档 ──"
for d in proposed implemented archived rejected; do
  if [ -d "$REPO_DIR/memory/notes/$d" ]; then
    pass "目录存在 memory/notes/$d"
  else
    fail "目录缺失 memory/notes/$d"
  fi
done
LEFTOVER=$(find "$REPO_DIR/memory" -maxdepth 1 -name '*.md' | wc -l | tr -d ' ')
if [ "$LEFTOVER" = "0" ]; then
  pass "memory/ 下零 .md 残留（全部 git mv 归档）"
else
  fail "memory/ 下仍有 $LEFTOVER 个 .md 残留（应全归档）"
fi
ARCH_COUNT=$(find "$REPO_DIR/memory/notes/archived" -maxdepth 1 -name '*.md' | wc -l | tr -d ' ')
if [ "${ARCH_COUNT:-0}" -ge 20 ]; then
  pass "archived/ 归档 ${ARCH_COUNT} 个旧文件（棘轮 ≥20）"
else
  fail "archived/ 计数=${ARCH_COUNT}（期望 ≥20，归档只增不减）"
fi
echo ""

# ═══ 组 2: README 四字段头契约 + git mv 迁移规则 ═══
echo "── 组 2: README 四字段头契约 + git mv 迁移规则 ──"
README="$REPO_DIR/memory/notes/README.md"
if [ ! -f "$README" ]; then
  fail "README.md 缺失"
else
  for f in 状态 日期 决策 理由; do
    if grep -q "$f" "$README"; then
      pass "README 含四字段头「${f}」"
    else
      fail "README 缺四字段头「${f}」"
    fi
  done
  if grep -q "git mv" "$README"; then
    pass "README 含 git mv 状态迁移规则"
  else
    fail "README 缺 git mv 状态迁移规则"
  fi
fi
echo ""

# ═══ 组 3: #1436 降噪 — 首行格式仅提示不阻断 ═══
echo "── 组 3: #1436 降噪 — 非法 Conventional Commits 首行仅提示不阻断 ──"
TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT
printf 'not-a-valid-commit-message\n' > "$TMP/msg_bad.txt"
OUT_BAD="$(SYNO_STAGED_FILES="src/l3/foo.ts" bash "$COMMIT_MSG_CHECK" "$TMP/msg_bad.txt" 2>&1)"; RC_BAD=$?
if [ "$RC_BAD" -eq 0 ] && printf '%s' "$OUT_BAD" | grep -q '仅提示，不阻断'; then
  pass "降噪: 非法 Conventional Commits 首行 → 仅提示不阻断 exit 0（#1436）"
else
  fail "降噪: 非法首行应 exit 0 且有提示（实际 rc=$RC_BAD）"
fi
echo ""

# ═══ 汇总 ═══
echo "═══════════════════════════════════════════════════════════"
echo "  结果: $PASS 通过, $FAIL 失败"
if [ "$FAIL" -gt 0 ]; then
  echo "  Status: ❌ 有失败用例"
  echo "═══════════════════════════════════════════════════════════"
  exit 1
fi
echo "  Status: ✅ 全部通过"
echo "═══════════════════════════════════════════════════════════"
exit 0
