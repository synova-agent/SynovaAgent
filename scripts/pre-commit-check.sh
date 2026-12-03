#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# 契约（铁律 47 · 裁 421 补齐 D 项）
#   @input  暂存区（git diff --cached）；`--full` 追加类型／架构／技能同步三项；
#           等价环境开关 SYNO_PRECOMMIT_FULL=1，`--default` 强制回默认快跑集。
#   @output 逐组 `── 组 N: <名> ──` 横幅 + 裁定行；末行 `✅ 全部 N 组通过` / `❌ N 组未通过`。
#   @exit   0 = 通过；1 = 有一组判红（拒绝本地提交）；2 = 检查自身无法执行（缺脚本/缺工具
#           ——「判不了」绝不等同「通过」，同样阻断）。
#   @degraded 缺脚本或缺工具 ⇒ stdout ⚠️ 点名 + stderr `degraded: <原因>`，并按 exit 2 阻断。
# ═══════════════════════════════════════════════════════════════════════════════
# 定位（Issue #1490 / PR #1491）：**本地软提示**，不是 CI 阻断腿、不进必需 context。
#   唯一合并权威 = Gitea `core-gates / core (pull_request_target)`。
#   默认快跑集只保留三条快速高价值检查（主树保护／冲突标记／Secrets）；
#   `--full` 才额外跑类型、架构边界、技能同步一致性。
#   旧治理（claim 认领、四态 Note、task brief、写集对账、看板、合并条件、并行声明）
#   在默认与 `--full` 两条路径上都不再出现 —— 其实现已随本批退役，不留半活性调用。
# ═══════════════════════════════════════════════════════════════════════════════
# Windows 本地门禁只支持 Git for Windows Bash；WSL 会把 worktree 的
# Windows 绝对 gitdir 当成相对路径，必须在任何 git 调用前明确判环境失败。
if [ -r /proc/version ] && grep -qi microsoft /proc/version; then
  printf '%s\n' 'SYNO-ENV-ERROR: 请使用 Git for Windows Bash，不要在 WSL bash 中运行本地门禁。' >&2
  exit 2
fi
# INTERPRETER-GUARD-END
# D313 M5 UTF-8 强制: Windows 控制台/子进程统一 UTF-8
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || { printf 'pre-commit: 无法进入仓库根\n' >&2; exit 2; }

FULL="${SYNO_PRECOMMIT_FULL:-0}"
for _arg in "$@"; do
  case "$_arg" in
    --full) FULL=1 ;;
    --default) FULL=0 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) printf 'pre-commit: 未知参数 %s（支持 --full | --default）\n' "$_arg" >&2; exit 2 ;;
  esac
done
case "$FULL" in
  1|true|TRUE|yes) FULL=1 ;;
  *) FULL=0 ;;
esac

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; RESET='\033[0m'

HARD_FAIL=0
DEGRADED=0
GROUP_DONE=0
STAGED="$(git -c core.quotepath=false diff --cached --name-only 2>/dev/null || true)"

_group() { # 组计数（组横幅为脚本内**字面量**，供 AGENTS.md 的 grep 指针计数）
  GROUP_DONE=$((GROUP_DONE + 1))
}
_ok() { echo -e "  ${GREEN}✅ $1${RESET}"; }
_fail() { echo -e "  ${RED}❌ $1${RESET}"; HARD_FAIL=$((HARD_FAIL + 1)); }
_degrade() { # <名> <原因> —— 判不了：可见 + exit 2（fail-closed）
  echo -e "  ${YELLOW}⚠️  $1: 检查自身无法执行 —— $2（判不了 ≠ 通过，按 exit 2 阻断）${RESET}"
  printf 'degraded: %s: %s\n' "$1" "$2" >&2
  DEGRADED=$((DEGRADED + 1))
}
_eval_check() { # <名> <命令...> —— 三态分类（0 绿 / 1 红 / 其它 = 判不了）
  local name="$1"; shift
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  case "$rc" in
    0) _ok "$name" ;;
    1) _fail "$name"; printf '%s\n' "$out" | sed -n '1,20p' | sed 's/^/     /' ;;
    *) _degrade "$name" "rc=${rc}"; printf '%s\n' "$out" | sed -n '1,10p' | sed 's/^/     /' ;;
  esac
}
_require_script() { # <路径> <组名> —— 缺脚本 = 判不了（绝不静默当作通过）
  [ -f "$1" ] || { _degrade "$2" "缺脚本 $1"; return 1; }
  return 0
}

if [ -z "$STAGED" ]; then
  echo "pre-commit: 无暂存文件（跳过；发 --full 亦无对象）"
  exit 0
fi

echo "═══════════════════════════════════════════════════════════"
echo -e "  pre-commit 本地检查（$([ "$FULL" = "1" ] && echo '全量快跑集 --full' || echo '默认快跑集')）"
echo "═══════════════════════════════════════════════════════════"

# 组 1: 主树提交禁止（D537 #2 / 裁三bis；本地层判据）──
echo -e "${CYAN}── 组 1: 主树提交禁止 ──${RESET}" ; _group
if _require_script "scripts/control-tower/main-tree-guard.sh" "主树提交禁止"; then
  _eval_check "主树提交禁止（D537 #2）" bash scripts/control-tower/main-tree-guard.sh
fi

# 组 2: 冲突标记（2026-11-02 实证：冲突标记曾被原样推上 main 且 CI 全绿）──
echo -e "${CYAN}── 组 2: 冲突标记 ──${RESET}" ; _group
if _require_script "scripts/control-tower/check-conflict-markers.sh" "冲突标记"; then
  _eval_check "冲突标记（暂存区）" bash scripts/control-tower/check-conflict-markers.sh --root "$ROOT" --staged
fi

# 组 3: Secrets（本地最后一道防线；泄露到远端后轮换成本极高）──
echo -e "${CYAN}── 组 3: Secrets ──${RESET}" ; _group
if _require_script "scripts/check-secrets.sh" "Secrets"; then
  _eval_check "Secrets" bash scripts/check-secrets.sh
fi

if [ "$FULL" = "1" ]; then
  # 组 4: 类型（仅暂存 .ts/.tsx 时；tsc 不可用 ⇒ exit 2）──
  echo -e "${CYAN}── 组 4: 类型 (tsc --noEmit) ──${RESET}" ; _group
  if ! printf '%s\n' "$STAGED" | grep -qE '\.tsx?$'; then
    echo "  ⏭  无 .ts/.tsx 暂存 —— 跳过（显式，非静默）"
  elif [ -f node_modules/typescript/bin/tsc ]; then
    _eval_check "类型 (tsc --noEmit)" node node_modules/typescript/bin/tsc --noEmit
  elif command -v tsc >/dev/null 2>&1; then
    _eval_check "类型 (tsc --noEmit)" tsc --noEmit
  else
    _degrade "类型 (tsc --noEmit)" "tsc 不可用（既无 node_modules/typescript 也无 PATH tsc）"
  fi

  # 组 5: 架构边界（仅 src/ 或 packages/ 暂存时）──
  echo -e "${CYAN}── 组 5: 架构边界 ──${RESET}" ; _group
  if ! printf '%s\n' "$STAGED" | grep -qE '^(src|packages)/'; then
    echo "  ⏭  无 src/ 或 packages/ 暂存 —— 跳过（显式，非静默）"
  elif _require_script "scripts/check-architecture.sh" "架构边界"; then
    _eval_check "架构边界（铁律 39）" bash scripts/check-architecture.sh
  fi

  # 组 6: 技能同步一致性（仅技能目录暂存时；双目录漂移即真事故）──
  echo -e "${CYAN}── 组 6: 技能同步一致性 ──${RESET}" ; _group
  if ! printf '%s\n' "$STAGED" | grep -qE '^\.(synova|dsh)/skills/'; then
    echo "  ⏭  无技能目录暂存 —— 跳过（显式，非静默）"
  elif _require_script "scripts/workflow/sync-dsh-skills.sh" "技能同步一致性"; then
    _eval_check "技能同步一致性" bash scripts/workflow/sync-dsh-skills.sh --check
  fi
else
  echo -e "  ${CYAN}⏭  组 4/5/6（类型／架构边界／技能同步）—— 默认快跑集不跑；需要时显式加 --full${RESET}"
fi

echo ""
echo "═══════════════════════════════════════════════════════════"
if [ "$DEGRADED" -gt 0 ]; then
  echo -e "  ${YELLOW}⚠️  ${DEGRADED} 组判不了（检查自身失败）——按 fail-closed 阻断${RESET}"
  [ "$HARD_FAIL" -gt 0 ] && echo -e "  ${RED}❌ 另有 ${HARD_FAIL} 组未通过${RESET}"
  echo "═══════════════════════════════════════════════════════════"
  exit 2
fi
if [ "$HARD_FAIL" -gt 0 ]; then
  echo -e "  ${RED}❌ ${HARD_FAIL} 组未通过 — 提交已拒绝${RESET}"
  echo "═══════════════════════════════════════════════════════════"
  exit 1
fi
echo -e "  ${GREEN}✅ 全部 ${GROUP_DONE} 组通过${RESET}"
[ "$FULL" = "1" ] || echo -e "  ${CYAN}ℹ️  默认快跑集（主树/冲突/Secrets）；全量加 --full。合并权威 = core-gates${RESET}"
echo "═══════════════════════════════════════════════════════════"
exit 0
