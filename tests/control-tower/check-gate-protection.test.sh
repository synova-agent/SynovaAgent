#!/bin/bash
# D313 M5 / D732 UTF-8 强制: Windows 控制台/子进程统一 UTF-8（跨平台硬要求，禁删）
export PYTHONIOENCODING=utf-8
export LC_ALL=C.UTF-8 2>/dev/null || true
# ═══════════════════════════════════════════════════════════════════════════════
# check-gate-protection.test.sh — CT-40 配对测试（清单自检 ＋ diff 豁免核验）
#
# 配对对象: scripts/control-tower/check-gate-protection.sh（CT-40：scripts/control-tower/<name>.sh
#           ↔ tests/control-tower/<name>.test.sh）
#
# 覆盖矩阵（三路径 ＋ 反例 ＋ 陈旧 base/DS-6 ＋ 契约；#623 裁 217 同步）:
#   正常 — 真清单默认模式（条数以清单实测为准，#1551 起不再写死）⇒ exit 0 ｜ 沙箱合规豁免 ⇒ exit 0（DS-3/DS-4）
#   降级 — 清单缺失 ⇒ exit 2 ｜ PATTERNS 段空 ⇒ exit 2 ｜ 坏 base ⇒ exit 2（DS-5）
#   真红 — pin 漂移 ⇒ exit 1 ｜ 受保护变更无豁免 ⇒ exit 1 且点名（DS-2）｜
#          清单自改（加 PATTERNS 行＋重算 pin）无豁免 ⇒ exit 1 且点名清单（DS-2b）｜
#          豁免缺理由／理由 9 字／坏裁定号 abc ⇒ exit 1（DS-3b）｜
#          不合规行 ＋ 另一合规覆盖行 ⇒ 仍 exit 1（不合规行本身计 failure）｜
#          k12@local 作者 ＋ 齐全豁免 ⇒ exit 0（作者校验已删，DS-4b）
#   边界 — 陈旧 base（无清单）⇒ exit 2 ＋ E_BAD_BASE（禁 BOOTSTRAP；#610 已退役 bootstrap）｜
#          T10b 同族反例：工作树有未跟踪清单仍 ⇒ exit 2 ｜ DS-6 反证：base 有清单
#          且改保护路径无豁免 ⇒ exit 1（同一仓内对照，证明 base 有清单才判 diff）｜
#          改豁免目录内文件（README）⇒ 自身也是受保护变更（DS-2c 自覆盖）
#   契约 — `--json` 输出合法 JSON（不含作者字段）｜ 零平台 API 调用（DS-8）
#   复核件（#1100 W3 收窄版）— 新增豁免件缺 `# review:` 首行 ⇒ exit 1 并点名（M-1′）｜
#          补首行 ⇒ exit 0（M-1′b）｜ 存量 legacy（base 已存在、本 diff 内被改）⇒ 免复核件 exit 0（M-2′）｜
#          `--require-review=0` 回滚 ⇒ 新增件免复核件 exit 0（M-3′）｜
#          非法开关值 abc ⇒ exit 2 ＋ E_USAGE（M-4′）｜
#          既有用例的新造豁免件首行统一带 `# review: #1100`（新判据下的合规形态，断言零改）
#   接线 — 检查器存在且可执行 ＋ 默认（无参）可跑（WIRE CHECK，铁律 0-2）
#   注入缝 — SYNO_GATE_PROTECTED_LIST 真实生效（不碰真实仓库清单）
#
# 沙箱: mktemp -d ＋ git init ＋ `--root`/`--list`/`SYNO_GATE_PROTECTED_LIST` 注入；
#       🔴 零仓库内容写（不 git add/commit/stash，不改 .gitea/protected-files.txt）；
#       降级日志全部导到 TMPD（export SYNO_GATE_DEGRADED_LOG="$TMPD/degraded-events.log"）；
#       trap 清理；每项打印实测数字（exit / 条数 / 缓存命中数）。
# 判别力自检（D4）: 全部反例「改坏确实红」，且断言**红的原因原文**（不只断言 exit）。
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GATE="$REPO/scripts/control-tower/check-gate-protection.sh"
MANIFEST="$REPO/.gitea/protected-files.txt"
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT
# 降级日志导出（覆盖后续**所有**检查器调用）：全部落 TMPD，不污染仓内 .codex/ 日志
export SYNO_GATE_DEGRADED_LOG="$TMPD/degraded-events.log"
PASS=0; FAIL=0
ok() { echo "  ✅ $1"; PASS=$((PASS+1)); }
no() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

# 平台 API 路径按**拼接**构造（避免本文件自身命中 DS-8 的零命中判据）
API_PAT='/branch_'"protections"

# 沙箱仓：git init ＋ 固定身份（禁受宿主全局 config / hooks 影响）
mk_repo() { # $1=目录
  mkdir -p "$1/.gitea"
  (
    cd "$1" || exit 1
    git init -q
    git config user.email k12@local
    git config user.name k12-batch5
    git config commit.gpgsign false
    git config core.hooksPath /nonexistent-hooks-dir   # 沙箱不跑任何钩子（非 --no-verify）
    mkdir -p gate-exemptions scripts
  ) || return 1
  return 0
}

run_gate() { # $1=root [extra args…] ⇒ 全局 OUT / ERR / RC
  OUT="$(bash "$GATE" --root "$1" "${@:2}" 2>"$TMPD/stderr.txt")"
  RC=$?
  ERR="$(cat "$TMPD/stderr.txt" 2>/dev/null || true)"
}

recompute_pin() { # $1=沙箱仓库根 ⇒ 重算沙箱清单 pin（隔离 pin 漂移干扰；不碰真实仓库）
  "${PYTHON_BIN:-python3}" - "$1/.gitea/protected-files.txt" <<'PY'
import hashlib
import sys

path = sys.argv[1]
lines = open(path, encoding="utf-8").read().splitlines()
begin = lines.index("# PATTERNS-BEGIN")
end = lines.index("# PATTERNS-END")
patterns = [line.strip() for line in lines[begin + 1:end]
            if line.strip() and not line.strip().startswith("#")]
pin = hashlib.sha256("".join(p + "\n" for p in patterns).encode("utf-8")).hexdigest()
out = ["# PROTECTED-PATTERNS-SHA256=" + pin if line.startswith("# PROTECTED-PATTERNS-SHA256=")
       else line for line in lines]
open(path, "w", encoding="utf-8").write("\n".join(out) + "\n")
print("patterns=%d pin=%s" % (len(patterns), pin[:12]))
PY
}

echo "=== CT-40 check-gate-protection 配对测试 ==="

# ── T0 接线 ＋ DS-8 零平台 API ──────────────────────────────────────────────
if [ -f "$GATE" ] && [ -x "$GATE" ]; then
  ok "接线: 检查器存在且可执行（$(wc -c <"$GATE" | tr -d ' ') bytes）"
else
  no "接线: $GATE 缺失或不可执行"
fi
API_HITS=$(grep -c "$API_PAT" "$GATE" 2>/dev/null | tr -d '\n\r' || true)
API_HITS=${API_HITS:-0}
[ "$API_HITS" = "0" ] && ok "DS-8: 零平台 API 调用（命中 ${API_HITS}）" \
  || no "DS-8: 不应调用平台 API，命中 ${API_HITS}"
PAIR_HITS=$(grep -c "check-gate-protection" "$GATE" 2>/dev/null | tr -d '\n\r' || true)
[ "${PAIR_HITS:-0}" -ge 1 ] && ok "接线: 自述名命中（${PAIR_HITS}）" || no "接线: 自述名未命中"

# ── T1 正常: 真清单默认模式 ⇒ exit 0 ───────────────────────────────────────
# 🔴 已知限制（#1551 如实登记）：T1 的期望条数自清单行数派生 ⇒ 它证明「检查器解析出的条数
#    与清单行数一致」，**不**证明「清单内容未被改」。清单内容变更的授权仍由 pin 一致性
#    （T4 反例）与 diff 豁免核验（T6/T7/T16）兜住；此处不再写死条数是为了消除
#    「每次合法增删保护路径都必须改测试常量」的漂移。
bash "$GATE" >"$TMPD/t1.out" 2>"$TMPD/t1.err"
T1RC=$?
T1CNT=$(grep -o 'PATTERNS [0-9][0-9]* 条' "$TMPD/t1.out" | grep -o '[0-9][0-9]*' | head -1)
T1PIN=$(grep -o 'pin 一致（声明 [0-9a-f]*' "$TMPD/t1.out" | awk '{print $NF}' | head -1)
T1EXP=$(grep -cE '^[^[:space:]#]' "$MANIFEST" | tr -d '\n\r')
if [ "$T1RC" -eq 0 ] && [ "${T1CNT:-0}" -eq "${T1EXP:-0}" ]; then
  ok "正常: 真清单默认模式 → exit ${T1RC}（条数=${T1CNT}＝清单实测 ${T1EXP}, pin=${T1PIN}）"
else
  no "正常: 真清单默认模式应 exit 0 且条数=${T1EXP:-?}（清单实测），实际 exit ${T1RC}, 条数=${T1CNT:-?}"
fi

# ── T2 降级: 清单缺失 ⇒ exit 2 ＋ degraded 行（DS-5）────────────────────────
SYNO_GATE_PROTECTED_LIST=/nope/never-exists.txt bash "$GATE" >"$TMPD/t2.out" 2>"$TMPD/t2.err"
T2RC=$?
T2DEG=$(grep -c '^degraded: ' "$TMPD/t2.err" 2>/dev/null | tr -d '\n\r' || true)
T2CODE=$(grep -o 'E_LIST_MISSING' "$TMPD/t2.err" "$TMPD/t2.out" 2>/dev/null | wc -l | tr -d ' ')  # swallow-ok: 读临时文件失败⇒计数 0，后续断言判红，不静默放行
if [ "$T2RC" -eq 2 ] && [ "${T2DEG:-0}" -ge 1 ] && [ "${T2CODE:-0}" -ge 1 ]; then
  ok "DS-5: 清单缺失 → exit ${T2RC}（degraded 行=${T2DEG}, code 命中=${T2CODE}）"
else
  no "DS-5: 清单缺失应 exit 2＋degraded＋E_LIST_MISSING，实际 exit ${T2RC}, degraded=${T2DEG:-0}, code=${T2CODE:-0}"
fi

# ── 沙箱 S1: base 有清单（真清单副本），用于 T3/T4/T5/T6/T7/T8/T9/T11 ──────
S1="$TMPD/s1"
mk_repo "$S1" || no "沙箱 S1 初始化失败"
(
  cd "$S1" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho base\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "base: 清单 ＋ 受保护脚本"
) || no "沙箱 S1 base 提交失败"
S1_BASE="$(cd "$S1" && git rev-parse HEAD)"

# ── T3 降级: PATTERNS 段空（信号量 0）⇒ exit 2 ──────────────────────────────
EMPTY="$TMPD/empty-list.txt"
printf '# 只有注释，PATTERNS 段 0 条\n# PATTERNS-BEGIN\n# PATTERNS-END\n' > "$EMPTY"
SYNO_GATE_PROTECTED_LIST="$EMPTY" bash "$GATE" >"$TMPD/t3.out" 2>"$TMPD/t3.err"
T3RC=$?
T3PAT=$(cat "$TMPD/t3.out" "$TMPD/t3.err" 2>/dev/null | grep -c 'E_LIST_EMPTY' | tr -d '\n\r' || true)
if [ "$T3RC" -eq 2 ] && [ "${T3PAT:-0}" -ge 1 ]; then
  ok "降级: PATTERNS 段 0 条 → exit ${T3RC}（E_LIST_EMPTY 命中=${T3PAT}）"
else
  no "降级: PATTERNS 段空应 exit 2＋E_LIST_EMPTY，实际 exit ${T3RC}, 命中=${T3PAT:-0}"
fi

# ── T4 真红: pin 漂移（改一条 pattern 不改 pin）⇒ exit 1 ────────────────────
DRIFT="$TMPD/drift-list.txt"
awk '{print} /^scripts\/check-\*\.sh$/{print "scripts/evil-new-gate.sh"}' "$MANIFEST" > "$DRIFT"
DRIFT_ADDED=$(grep -c '^scripts/evil-new-gate.sh$' "$DRIFT" | tr -d '\n\r' || true)
SYNO_GATE_PROTECTED_LIST="$DRIFT" bash "$GATE" >"$TMPD/t4.out" 2>"$TMPD/t4.err"
T4RC=$?
T4MSG=$(grep -c 'pin 漂移' "$TMPD/t4.out" 2>/dev/null | tr -d '\n\r' || true)
if [ "$T4RC" -eq 1 ] && [ "${T4MSG:-0}" -ge 1 ] && [ "${DRIFT_ADDED:-0}" -eq 1 ]; then
  ok "反例 R1: pin 漂移 → exit ${T4RC}（新增 pattern=${DRIFT_ADDED}, 'pin 漂移' 命中=${T4MSG}）"
else
  no "反例 R1: pin 漂移应 exit 1，实际 exit ${T4RC}, 新增=${DRIFT_ADDED:-0}, 提示=${T4MSG:-0}"
fi

# ── T5 注入缝: SYNO_GATE_PROTECTED_LIST 生效（默认模式 exit 0）─────────────
SYNO_GATE_PROTECTED_LIST="$S1/.gitea/protected-files.txt" bash "$GATE" --root "$S1" >"$TMPD/t5.out" 2>"$TMPD/t5.err"
T5RC=$?
if [ "$T5RC" -eq 0 ]; then
  T5EXP=$(grep -cE '^[^[:space:]#]' "$MANIFEST" | tr -d '\n\r')
  ok "注入缝: SYNO_GATE_PROTECTED_LIST → exit ${T5RC}（清单=$(grep -c "PATTERNS ${T5EXP} 条" "$TMPD/t5.out" | tr -d '\n\r') 匹配，期望 ${T5EXP} 条＝清单实测）"
else
  no "注入缝: SYNO_GATE_PROTECTED_LIST 应生效 exit 0，实际 exit ${T5RC}"
fi

# ── T6 反例 R2/DS-2: 受保护变更无豁免 ⇒ exit 1 且点名 ──────────────────────
(
  cd "$S1" || exit 1
  printf '#!/bin/bash\necho changed-without-exempt\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "改门禁脚本：无豁免"
) || no "沙箱 S1 无豁免提交失败"
run_gate "$S1" --changed-base "$S1_BASE"
T6NAME=$(printf '%s' "$OUT" | grep -c 'scripts/pre-commit-check.sh' | tr -d '\n\r' || true)
if [ "$RC" -eq 1 ] && [ "${T6NAME:-0}" -ge 1 ]; then
  ok "DS-2/R2: 受保护变更无豁免 → exit ${RC}（点名路径命中=${T6NAME}, 受保护变更=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)）"
else
  no "DS-2/R2: 应为 exit 1 且点名 scripts/pre-commit-check.sh，实际 exit ${RC}"
fi

# ── T7 DS-3: 合规豁免（含豁免文件自覆盖；作者为创始人身份）⇒ exit 0 ────────
(
  cd "$S1" || exit 1
  printf '#!/bin/bash\necho changed-with-exempt\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 豁免登记\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — 裁 217\n- gate-exemptions/e-compliant.md — 本豁免文件自身在 diff 内的自覆盖行 — 裁 217\n' \
    > gate-exemptions/e-compliant.md
  git add -A
  git -c user.email=huangxuesongvip@163.com -c user.name=synova commit -qm "改门禁脚本＋合规豁免（创始人身份提交）"
) || no "沙箱 S1 合规豁免提交失败"
run_gate "$S1" --changed-base "$S1_BASE"
T7COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免' | tr -d '\n\r' || true)
T7AUTH=$(cd "$S1" && git log -1 --format=%ae -- gate-exemptions/e-compliant.md)
if [ "$RC" -eq 0 ] && [ "${T7COVER:-0}" -ge 2 ]; then
  ok "DS-3: 合规豁免 → exit ${RC}（覆盖命中=${T7COVER}, 提交作者=${T7AUTH}）"
else
  no "DS-3: 合规豁免应 exit 0（需覆盖脚本＋豁免文件自身），实际 exit ${RC}（覆盖命中=${T7COVER:-0}）"
fi

# ── T8 反例 DS-3b: 豁免缺理由 ⇒ exit 1 ──────────────────────────────────────
(
  cd "$S1" || exit 1
  printf '#!/bin/bash\necho changed-reasonless\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 豁免登记\n\n- scripts/pre-commit-check.sh —  — 裁 217\n' \
    > gate-exemptions/e-compliant.md
  git add -A
  git -c user.email=huangxuesongvip@163.com -c user.name=synova commit -qm "豁免无理由"
) || no "沙箱 S1 无理由豁免提交失败"
run_gate "$S1" --changed-base "$S1_BASE"
T8MSG=$(printf '%s' "$OUT" | grep -c '缺理由' | tr -d '\n\r' || true)
if [ "$RC" -eq 1 ] && [ "${T8MSG:-0}" -ge 1 ]; then
  ok "DS-3b: 豁免无理由 → exit ${RC}（'缺理由' 命中=${T8MSG}）"
else
  no "DS-3b: 豁免无理由应 exit 1 且提示缺理由，实际 exit ${RC}, 命中=${T8MSG:-0}"
fi

# ── T9 DS-4b: k12@local 作者 ＋ 齐全豁免 ⇒ exit 0（作者校验已删）─────────────
(
  cd "$S1" || exit 1
  printf '#!/bin/bash\necho changed-k12-author\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 豁免登记\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — 裁 217\n- gate-exemptions/e-compliant.md — 本豁免文件自身在 diff 内的自覆盖行 — 裁 217\n' \
    > gate-exemptions/e-compliant.md
  git add -A
  git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "豁免由 k12 身份提交（作者校验已删）"
) || no "沙箱 S1 k12 作者豁免提交失败"
run_gate "$S1" --changed-base "$S1_BASE"
T9COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免' | tr -d '\n\r' || true)
T9AUTH=$(cd "$S1" && git log -1 --format=%ae -- gate-exemptions/e-compliant.md)
if [ "$RC" -eq 0 ] && [ "${T9COVER:-0}" -ge 2 ]; then
  ok "DS-4b: k12 作者（${T9AUTH}）＋齐全豁免 → exit ${RC}（覆盖命中=${T9COVER}）"
else
  no "DS-4b: k12 作者齐全豁免应 exit 0，实际 exit ${RC}（覆盖命中=${T9COVER:-0}）"
fi

# ── T10/T12 陈旧 base（无清单）⇒ 2 ⇄ DS-6（同一仓内对照，证明 base 有清单才判 diff）────
S6="$TMPD/s6"
mk_repo "$S6" || no "沙箱 S6 初始化失败"
(
  cd "$S6" || exit 1
  printf '#!/bin/bash\necho v1\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "c1: 无清单（陈旧 base）"
) || no "沙箱 S6 c1 提交失败"
S6_C1="$(cd "$S6" && git rev-parse HEAD)"
(
  cd "$S6" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho v2\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "c2: 清单落盘 ＋ 改脚本"
) || no "沙箱 S6 c2 提交失败"
S6_C2="$(cd "$S6" && git rev-parse HEAD)"
run_gate "$S6" --changed-base "$S6_C1"
T10CODE=$(printf '%s\n%s' "$OUT" "$ERR" | grep -c 'E_BAD_BASE' | tr -d '\n\r' || true)
T10BOOT=$(printf '%s' "$OUT" | grep -c '^BOOTSTRAP: ' | tr -d '\n\r' || true)
if [ "$RC" -eq 2 ] && [ "${T10CODE:-0}" -ge 1 ] && [ "${T10BOOT:-0}" -eq 0 ]; then
  ok "边界: 陈旧 base（无清单）→ exit ${RC}（E_BAD_BASE 命中=${T10CODE}, BOOTSTRAP 行=${T10BOOT}, base=${S6_C1:0:8}）"
else
  no "边界: 陈旧 base（无清单）应 exit 2 ＋ E_BAD_BASE 且禁 BOOTSTRAP，实际 exit ${RC}, E_BAD_BASE=${T10CODE:-0}, BOOTSTRAP=${T10BOOT:-0}"
fi

# ── T10b 同族反例: base 无清单 ＋ 工作树有未跟踪清单 ⇒ 2（不因 diff 未命中放行）──
S8="$TMPD/s8"
mk_repo "$S8" || no "沙箱 S8 初始化失败"
(
  cd "$S8" || exit 1
  printf '#!/bin/bash\necho v1\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "c1: 无清单（base）"
) || no "沙箱 S8 c1 提交失败"
S8_C1="$(cd "$S8" && git rev-parse HEAD)"
(
  cd "$S8" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt          # 未跟踪清单（不 git add、不 commit）
  printf '#!/bin/bash\necho v2-uncommitted\n' > scripts/pre-commit-check.sh  # 工作树改动，不进 diff
) || no "沙箱 S8 工作树写入失败"
run_gate "$S8" --changed-base "$S8_C1"
T10BCODE=$(printf '%s\n%s' "$OUT" "$ERR" | grep -c 'E_BAD_BASE' | tr -d '\n\r' || true)
T10BBOOT=$(printf '%s' "$OUT" | grep -c '^BOOTSTRAP: ' | tr -d '\n\r' || true)
if [ "$RC" -eq 2 ] && [ "${T10BCODE:-0}" -ge 1 ] && [ "${T10BBOOT:-0}" -eq 0 ]; then
  ok "边界: 未跟踪清单（base 无清单）→ exit ${RC}（E_BAD_BASE 命中=${T10BCODE}, BOOTSTRAP 行=${T10BBOOT}, base=${S8_C1:0:8}）"
else
  no "边界: 未跟踪清单应 exit 2（不因 diff 未命中放行），实际 exit ${RC}, E_BAD_BASE=${T10BCODE:-0}, BOOTSTRAP=${T10BBOOT:-0}"
fi

# ── T11 反例: 坏 base ⇒ exit 2 ──────────────────────────────────────────────
run_gate "$S1" --changed-base "no-such-ref-deadbeef"
T11CODE=$(printf '%s\n%s' "$OUT" "$ERR" | grep -c 'E_BAD_BASE' | tr -d '\n\r' || true)
if [ "$RC" -eq 2 ] && [ "${T11CODE:-0}" -ge 1 ]; then
  ok "降级: 坏 base → exit ${RC}（E_BAD_BASE 命中=${T11CODE}）"
else
  no "降级: 坏 base 应 exit 2＋E_BAD_BASE，实际 exit ${RC}, 命中=${T11CODE:-0}"
fi

# ── T12 DS-6: base 有清单 ＋ 改保护路径无豁免 ⇒ exit 1 ─────────────────────
(
  cd "$S6" || exit 1
  printf '#!/bin/bash\necho v3\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "c3: 改保护路径，无豁免"
) || no "沙箱 S6 c3 提交失败"
run_gate "$S6" --changed-base "$S6_C2"
T12BOOT=$(printf '%s' "$OUT" | grep -c '^BOOTSTRAP: ' | tr -d '\n\r' || true)
if [ "$RC" -eq 1 ] && [ "${T12BOOT:-0}" -eq 0 ]; then
  ok "DS-6: base 有清单 ＋ 无豁免 → exit ${RC}（BOOTSTRAP 行=${T12BOOT} ⇒ base 有清单才判 diff）"
else
  no "DS-6: base 有清单时应 exit 1 且不得 BOOTSTRAP，实际 exit ${RC}, BOOTSTRAP=${T12BOOT:-0}"
fi

# ── T13 契约: --json 输出合法 JSON ─────────────────────────────────────────
JSON_OUT=$(bash "$GATE" --root "$S1" --changed-base "$S1_BASE" --json 2>"$TMPD/t13.err")
T13RC=$?
JSON_OK=$("${PYTHON_BIN:-python3}" - "$JSON_OUT" <<'PY' 2>/dev/null  # swallow-ok: 解析自身失败⇒JSON_OK 空，契约断言判红
import json, sys
try:
    obj = json.loads(sys.argv[1])
except Exception:
    print("INVALID"); raise SystemExit(0)
need = ["component", "ok", "exit", "patterns", "pin_computed", "checks", "failures"]
missing = [k for k in need if k not in obj]
flag = "OK" if obj.get("exit") in (0, 1, 2) else "BADEXIT"
print("%s:%s:%s" % (flag, obj.get("exit"), ",".join(missing) or "-"))
PY
)
case "$JSON_OK" in
  OK:*) ok "契约: --json 合法 JSON（JSON.exit=${JSON_OK#OK:}，stdout 行数=$(printf '%s\n' "$JSON_OUT" | wc -l | tr -d ' ')，与进程 exit=${T13RC} 独立）" ;;
  *) no "契约: --json 输出非法 JSON 或缺字段（${JSON_OK:-解析器不可用}）" ;;
esac

# ── T14 glob 语义（禁 fnmatch：`*` 不跨 `/`、`**` 跨目录、`?` 单字符、大小写不敏感）──
# 判别力: 若实现退回 `fnmatch` 整串 translate（`*` 会跨 `/`），(a) 会变红 ⇒ 本项能抓住它。
G="$TMPD/g"
mk_repo "$G" || no "沙箱 G 初始化失败"
GLIST="$TMPD/glob-list.txt"
"${PYTHON_BIN:-python3}" - "$GLIST" <<'PY' || no "glob 清单生成失败"
import hashlib, sys
patterns = ["files/*.sh", "deep/**", "q/check-?.sh"]
pin = hashlib.sha256("".join(p + "\n" for p in patterns).encode("utf-8")).hexdigest()
body = ["# glob 语义测试清单（pin 由测试独立复算）",
        "# PROTECTED-PATTERNS-SHA256=%s" % pin,
        "# PATTERNS-BEGIN"] + patterns + ["# PATTERNS-END", ""]
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(body))
PY
(
  cd "$G" || exit 1
  cp "$GLIST" .gitea/protected-files.txt
  mkdir -p files deep/x q
  printf 'v1\n' > files/a.sh
  printf 'v1\n' > deep/x/y.sh
  printf 'v1\n' > q/check-a.sh
  printf 'v1\n' > q/check-ab.sh
  git add -A && git commit -qm "g1: 清单＋样本"
) || no "沙箱 G base 提交失败"
G_PREV="$(cd "$G" && git rev-parse HEAD)"
GLOB_OK=0; GLOB_TOTAL=4; GLOB_DETAIL=""

g_step() { # $1=提交说明 ⇒ echo 新 HEAD；无实际变更 ⇒ 返回 1（禁空提交静默过关）
  local _before _after
  _before="$(cd "$G" && git rev-parse HEAD)" || return 1
  ( cd "$G" || exit 1; git add -A && git commit -qm "$1" ) || return 1
  _after="$(cd "$G" && git rev-parse HEAD)" || return 1
  [ "$_before" != "$_after" ] || return 1
  printf '%s\n' "$_after"
}
g_case() { # $1=标签 $2=期望 rc $3=实际 rc $4=受保护变更数
  if [ "$3" -eq "$2" ]; then
    GLOB_OK=$((GLOB_OK + 1))
  else
    GLOB_DETAIL="${GLOB_DETAIL}${1}:期望${2}/实际${3};"
  fi
}
# (a) `*` 不跨 `/`：files/sub/new.sh 不命中 files/*.sh ⇒ 0
( cd "$G" || exit 1; mkdir -p files/sub; printf 'v1\n' > files/sub/new.sh ) || no "G (a) 写文件失败"
G_CUR="$(g_step 'g2: files/sub/new.sh')" || no "G (a) 提交失败"
run_gate "$G" --changed-base "$G_PREV"
GA_RC=$RC; GA_PROT=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)
g_case "*不跨/" 0 "$GA_RC" "${GA_PROT:-?}"; G_PREV="$G_CUR"
# (b) `**` 跨目录：deep/x/y.sh 命中 deep/** ⇒ 1
( cd "$G" || exit 1; printf 'v2\n' > deep/x/y.sh ) || no "G (b) 写文件失败"
G_CUR="$(g_step 'g3: deep/x/y.sh')" || no "G (b) 提交失败"
run_gate "$G" --changed-base "$G_PREV"
GB_RC=$RC; GB_PROT=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)
g_case "**跨目录" 1 "$GB_RC" "${GB_PROT:-?}"; G_PREV="$G_CUR"
# (c) 大小写不敏感：Q/CHECK-C.SH 命中 q/check-?.sh ⇒ 1
#     🔴 文件名必须避开"已有同名小写文件"——macOS APFS 默认大小写不敏感，否则写不出新路径。
( cd "$G" || exit 1; mkdir -p Q; printf 'v1\n' > Q/CHECK-C.SH ) || no "G (c) 写文件失败"
G_CUR="$(g_step 'g4: Q/CHECK-C.SH')" || no "G (c) 提交失败"
run_gate "$G" --changed-base "$G_PREV"
GC_RC=$RC; GC_PROT=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)
g_case "大小写不敏感" 1 "$GC_RC" "${GC_PROT:-?}"; G_PREV="$G_CUR"
# (d) `?` 单字符：q/check-ab.sh（两字符）不命中 q/check-?.sh ⇒ 0
( cd "$G" || exit 1; printf 'v2\n' > q/check-ab.sh ) || no "G (d) 写文件失败"
G_CUR="$(g_step 'g5: q/check-ab.sh')" || no "G (d) 提交失败"
run_gate "$G" --changed-base "$G_PREV"
GD_RC=$RC; GD_PROT=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)
g_case "?单字符" 0 "$GD_RC" "${GD_PROT:-?}"; G_PREV="$G_CUR"
if [ "$GLOB_OK" -eq "$GLOB_TOTAL" ]; then
  ok "glob 语义: ${GLOB_OK}/${GLOB_TOTAL}（*不跨/${GA_PROT:-?} ｜ **跨目录/${GB_PROT:-?} ｜ 大小写/${GC_PROT:-?} ｜ ?单字符/${GD_PROT:-?} 受保护变更数）"
else
  no "glob 语义: ${GLOB_OK}/${GLOB_TOTAL} 子断言通过（明细: ${GLOB_DETAIL:-无}）"
fi

# ── T15 豁免解析显式排除 README.md ─────────────────────────────────────────
S7="$TMPD/s7"
mk_repo "$S7" || no "沙箱 S7 初始化失败"
(
  cd "$S7" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho base\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "s7-base"
) || no "沙箱 S7 base 提交失败"
S7_BASE="$(cd "$S7" && git rev-parse HEAD)"
(
  cd "$S7" || exit 1
  printf '#!/bin/bash\necho readme-only\n' > scripts/pre-commit-check.sh
  printf '# 只写在 README 里（不应生效）\n\n- scripts/pre-commit-check.sh — README 内示例行不应生效（理由已足够长） — #610\n' \
    > gate-exemptions/README.md
  git add -A
  git -c user.email=huangxuesongvip@163.com -c user.name=synova commit -qm "豁免只写在 README（作者身份不影响判定）"
) || no "沙箱 S7 README 提交失败"
run_gate "$S7" --changed-base "$S7_BASE"
T15COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免' | tr -d '\n\r' || true)
T15READMESKIP=$(printf '%s' "$OUT" | grep -c '无合规豁免' | tr -d '\n\r' || true)
if [ "$RC" -eq 1 ] && [ "${T15COVER:-0}" -eq 0 ] && [ "${T15READMESKIP:-0}" -ge 1 ]; then
  ok "边界: 仅 README.md 声明豁免 → exit ${RC}（README 被排除：合规命中=${T15COVER}, 无豁免命中=${T15READMESKIP}）"
else
  no "边界: README.md 不应充当豁免，实际 exit ${RC}, 合规命中=${T15COVER:-0}, 无豁免命中=${T15READMESKIP:-0}"
fi

# ── T16 DS-2b: 清单自改（加 PATTERNS 行＋重算 pin，无豁免）⇒ 1 且点名清单 ─────
S9="$TMPD/s9"
mk_repo "$S9" || no "沙箱 S9 初始化失败"
(
  cd "$S9" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho base\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "s9-base: 当前清单＋受保护脚本"
) || no "沙箱 S9 base 提交失败"
S9_BASE="$(cd "$S9" && git rev-parse HEAD)"
(
  cd "$S9" || exit 1
  awk '{if ($0 ~ /^# PATTERNS-END$/) print "scripts/extra-new.sh"; print}' \
    .gitea/protected-files.txt > .gitea/pf.tmp && mv .gitea/pf.tmp .gitea/protected-files.txt
) || no "沙箱 S9 清单加行失败"
S9_PIN="$(recompute_pin "$S9")"
(
  cd "$S9" || exit 1
  git add -A && git commit -qm "s9-c2: 清单自改＋重算 pin（无豁免）"
) || no "沙箱 S9 清单自改提交失败"
run_gate "$S9" --changed-base "$S9_BASE"
T16NAME=$(printf '%s' "$OUT" | grep -c '无合规豁免: .gitea/protected-files.txt' | tr -d '\n\r' || true)
T16PROT=$(printf '%s' "$OUT" | grep -o '受保护路径变更 [0-9]* 条' | grep -o '[0-9]*' | head -1)
if [ "$RC" -eq 1 ] && [ "${T16NAME:-0}" -ge 1 ]; then
  ok "DS-2b: 清单自改无豁免 → exit ${RC}（${S9_PIN}, 受保护变更=${T16PROT:-?}, 点名清单命中=${T16NAME}）"
else
  no "DS-2b: 清单自改应 exit 1 且点名 .gitea/protected-files.txt，实际 exit ${RC}（受保护=${T16PROT:-?}, 点名=${T16NAME:-0}）"
fi

# ── T17 DS-4: 清单自改＋合规豁免覆盖清单（含自覆盖行）⇒ 0 ───────────────────
(
  cd "$S9" || exit 1
  awk '{if ($0 ~ /^# PATTERNS-END$/) print "scripts/extra-new2.sh"; print}' \
    .gitea/protected-files.txt > .gitea/pf.tmp && mv .gitea/pf.tmp .gitea/protected-files.txt
) || no "沙箱 S9 清单二次加行失败"
S9_PIN2="$(recompute_pin "$S9")"
(
  cd "$S9" || exit 1
  printf '# review: #1100\n# 豁免登记\n\n- .gitea/protected-files.txt — 批次内调整保护路径清单并重算 pin — 裁 217\n- gate-exemptions/e-self.md — 本豁免文件自身在 diff 内的自覆盖行 — 裁 217\n' \
    > gate-exemptions/e-self.md
  git add -A && git commit -qm "s9-c3: 清单自改＋合规豁免（含自覆盖）"
) || no "沙箱 S9 合规豁免提交失败"
run_gate "$S9" --changed-base "$S9_BASE"
T17COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免' | tr -d '\n\r' || true)
if [ "$RC" -eq 0 ] && [ "${T17COVER:-0}" -ge 2 ]; then
  ok "DS-4: 清单自改＋合规豁免（含自覆盖）→ exit ${RC}（${S9_PIN2}, 覆盖命中=${T17COVER}）"
else
  no "DS-4: 清单自改＋合规豁免应 exit 0（需覆盖清单＋豁免文件自身），实际 exit ${RC}（覆盖命中=${T17COVER:-0}）"
fi

# ── T18/T19/T20 DS-3b: 豁免三段加严（缺理由／9 字／坏裁定号）⇒ 1 ────────────
S10="$TMPD/s10"
mk_repo "$S10" || no "沙箱 S10 初始化失败"
(
  cd "$S10" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho base\n' > scripts/pre-commit-check.sh
  git add -A && git commit -qm "s10-base: 当前清单＋受保护脚本"
) || no "沙箱 S10 base 提交失败"
S10_BASE="$(cd "$S10" && git rev-parse HEAD)"

s10_case() { # $1=标签 $2=期望提示关键字 $3=豁免文件正文
  (
    cd "$S10" || exit 1
    printf '#!/bin/bash\necho "%s"\n' "$1" > scripts/pre-commit-check.sh
    printf '%s' "$3" > gate-exemptions/e-bad.md
    git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s10: ${1}"
  ) || { no "沙箱 S10 ${1} 提交失败"; return; }
  run_gate "$S10" --changed-base "$S10_BASE"
  local _hit
  _hit=$(printf '%s' "$OUT" | grep -c "$2" | tr -d '\n\r' || true)
  if [ "$RC" -eq 1 ] && [ "${_hit:-0}" -ge 1 ]; then
    ok "DS-3b: ${1} → exit ${RC}（'${2}' 命中=${_hit}）"
  else
    no "DS-3b: ${1} 应 exit 1 且提示 ${2}，实际 exit ${RC}（命中=${_hit:-0}）"
  fi
}

s10_case "豁免缺理由" "缺理由" '# review: #1100
# 豁免登记

- scripts/pre-commit-check.sh —  — 裁 217
'
s10_case "理由 9 字" "理由不足 10 字" '# review: #1100
# 豁免登记

- scripts/pre-commit-check.sh — 一二三四五六七八九 — 裁 217
'
s10_case "坏裁定号 abc" "裁定号不合规" '# review: #1100
# 豁免登记

- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — abc
'

# ── T21 DS-3b: 合规覆盖行 ＋ 不合规行 ⇒ 仍 1（不合规行本身计 failure）─────────
(
  cd "$S10" || exit 1
  printf '#!/bin/bash\necho bad-line-with-cover\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 豁免登记\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — 裁 217\n- gate-exemptions/e-bad.md — 本豁免文件自身在 diff 内的自覆盖行 — 裁 217\n- scripts/legacy-gate.sh — 坏行：裁定号只有前缀没有数字 — 裁\n' \
    > gate-exemptions/e-bad.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s10: 合规覆盖＋坏行"
) || no "沙箱 S10 坏行提交失败"
run_gate "$S10" --changed-base "$S10_BASE"
T21COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免: scripts/pre-commit-check.sh' | tr -d '\n\r' || true)
T21INV=$(printf '%s' "$OUT" | grep -c '豁免行不合规' | tr -d '\n\r' || true)
if [ "$RC" -eq 1 ] && [ "${T21COVER:-0}" -ge 1 ] && [ "${T21INV:-0}" -ge 1 ]; then
  ok "DS-3b: 合规覆盖＋坏行 → exit ${RC}（合规命中=${T21COVER}, 坏行 failure=${T21INV}；已覆盖也不放行）"
else
  no "DS-3b: 合规覆盖＋坏行应仍 exit 1，实际 exit ${RC}（合规=${T21COVER:-0}, 坏行=${T21INV:-0}）"
fi

# ── T22 DS-4: 齐全合规豁免（k12 作者）⇒ 0 ────────────────────────────────────
(
  cd "$S10" || exit 1
  printf '#!/bin/bash\necho all-good\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 豁免登记\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — 裁 217\n- gate-exemptions/e-bad.md — 本豁免文件自身在 diff 内的自覆盖行 — 裁 217\n' \
    > gate-exemptions/e-bad.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s10: 齐全合规"
) || no "沙箱 S10 齐全豁免提交失败"
run_gate "$S10" --changed-base "$S10_BASE"
T22COVER=$(printf '%s' "$OUT" | grep -c '受保护路径有合规豁免' | tr -d '\n\r' || true)
if [ "$RC" -eq 0 ] && [ "${T22COVER:-0}" -ge 2 ]; then
  ok "DS-4: 齐全合规豁免（k12 作者）→ exit ${RC}（覆盖命中=${T22COVER}）"
else
  no "DS-4: 齐全合规豁免应 exit 0，实际 exit ${RC}（覆盖命中=${T22COVER:-0}）"
fi

# ── M-1′/M-2′/M-3′/M-4′ #1100 W3：新增豁免件须带复核件（收窄版；legacy 冻结）──────
# 判据（本器）：仅**新增**豁免文件（`git cat-file -e <base>:<path>` 不存在）要求**首行**
#   `# review: <PR#>` 或 `# review: docs/synova/reviews/<文件名>.json`；存量 legacy 免检。
# 判别力：M-1′ 缺首行 ⇒ 1（点名文件）｜M-1′b 补首行 ⇒ 0｜M-2′ legacy 改文件 ⇒ 0（不误伤存量）｜
#        M-3′ `--require-review=0` ⇒ 0（回滚点）｜M-4′ 非法值 ⇒ 2 ＋ E_USAGE（判不了 ≠ 通过）。
S11="$TMPD/s11"
mk_repo "$S11" || no "沙箱 S11 初始化失败"
(
  cd "$S11" || exit 1
  cp "$MANIFEST" .gitea/protected-files.txt
  printf '#!/bin/bash\necho base\n' > scripts/pre-commit-check.sh
  # base 已存在的存量豁免件（首行**不是**复核件）：本批按 legacy 冻结，不迁移、不加 expiry
  printf '# 存量豁免件（legacy 基线；首行非复核件，存量冻结）\n\n- scripts/pre-commit-check.sh — base 已存在的存量豁免件按 legacy 冻结 — #1100\n- gate-exemptions/2026-01-01-legacy.md — 本件自身受保护按 #623 同 diff 自覆盖 — #1100\n' \
    > gate-exemptions/2026-01-01-legacy.md
  git add -A && git commit -qm "s11-base: 清单＋受保护脚本＋存量豁免件"
) || no "沙箱 S11 base 提交失败"
S11_BASE="$(cd "$S11" && git rev-parse HEAD)"

# M-1′ 新增豁免件缺复核件首行 ⇒ 1 且点名（覆盖仍完整：只多一条复核件 failure）
(
  cd "$S11" || exit 1
  printf '#!/bin/bash\necho c2\n' > scripts/pre-commit-check.sh
  printf '# 新增豁免登记（缺复核件首行）\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — #1100\n- gate-exemptions/e-new-no-review.md — 本豁免文件自身在 diff 内的自覆盖行 — #1100\n' \
    > gate-exemptions/e-new-no-review.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s11-c2: 新增豁免件缺复核件"
) || no "沙箱 S11 c2 提交失败"
run_gate "$S11" --changed-base "$S11_BASE"
M1RC=$RC
M1NAME=$(printf '%s' "$OUT" | grep -c '缺复核件首行: gate-exemptions/e-new-no-review.md' | tr -d '\n\r' || true)
if [ "$M1RC" -eq 1 ] && [ "${M1NAME:-0}" -ge 1 ]; then
  ok "M-1′ 新增豁免件缺复核件 → exit ${M1RC}（点名新件命中=${M1NAME}；判据=base 不存在，非日期/内容）"
else
  no "M-1′ 新增豁免件缺复核件应 exit 1 且点名 e-new-no-review.md，实际 exit ${M1RC}（点名=${M1NAME:-0}）"
fi

# M-1′b 同件补首行 `# review:` ⇒ 0（正反例同沙箱，证明判据读的是首行而非文件名/时间）
(
  cd "$S11" || exit 1
  printf '#!/bin/bash\necho c3\n' > scripts/pre-commit-check.sh
  printf '# review: #1100\n# 新增豁免登记（补复核件首行）\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — #1100\n- gate-exemptions/e-new-no-review.md — 本豁免文件自身在 diff 内的自覆盖行 — #1100\n' \
    > gate-exemptions/e-new-no-review.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s11-c3: 新增豁免件补复核件首行"
) || no "沙箱 S11 c3 提交失败"
run_gate "$S11" --changed-base "$S11_BASE"
M1BRC=$RC
M1BREV=$(printf '%s' "$OUT" | grep -c '新增豁免文件带复核件: gate-exemptions/e-new-no-review.md' | tr -d '\n\r' || true)
if [ "$M1BRC" -eq 0 ] && [ "${M1BREV:-0}" -ge 1 ]; then
  ok "M-1′b 补复核件首行 → exit ${M1BRC}（带复核件命中=${M1BREV}）"
else
  no "M-1′b 补首行后应 exit 0，实际 exit ${M1BRC}（带复核件命中=${M1BREV:-0}）"
fi

# M-2′ 存量 legacy 件在本 diff 内被改（首行仍非复核件）⇒ 0（86 份存量不迁移、不误伤）
(
  cd "$S11" || exit 1
  printf '#!/bin/bash\necho c4\n' > scripts/pre-commit-check.sh
  printf '# 存量豁免件（legacy 基线；首行非复核件，存量冻结）\n\n- scripts/pre-commit-check.sh — base 已存在的存量豁免件按 legacy 冻结（本行随改同步） — #1100\n- gate-exemptions/2026-01-01-legacy.md — 本件自身受保护按 #623 同 diff 自覆盖 — #1100\n' \
    > gate-exemptions/2026-01-01-legacy.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s11-c4: 改存量豁免件（不要求复核件）"
) || no "沙箱 S11 c4 提交失败"
run_gate "$S11" --changed-base "$S11_BASE"
M2RC=$RC
M2LEG=$(printf '%s' "$OUT" | grep -c '豁免件 legacy（base 已存在，免复核件）: gate-exemptions/2026-01-01-legacy.md' | tr -d '\n\r' || true)
if [ "$M2RC" -eq 0 ] && [ "${M2LEG:-0}" -ge 1 ]; then
  ok "M-2′ 改存量 legacy 豁免件 → exit ${M2RC}（legacy 标注命中=${M2LEG}；不要求复核件）"
else
  no "M-2′ 改存量 legacy 件应 exit 0 且标注 legacy，实际 exit ${M2RC}（标注=${M2LEG:-0}）"
fi

# M-3′ 回滚点：新增件缺复核件 ＋ `--require-review=0` ⇒ 0，且逐件打印「未核复核件」
(
  cd "$S11" || exit 1
  printf '#!/bin/bash\necho c5\n' > scripts/pre-commit-check.sh
  printf '# 新增豁免登记（缺复核件；回滚态用例）\n\n- scripts/pre-commit-check.sh — 批次内同步改门禁脚本与豁免校验 — #1100\n- gate-exemptions/e-new-no-review.md — 本豁免文件自身在 diff 内的自覆盖行 — #1100\n' \
    > gate-exemptions/e-new-no-review.md
  git add -A && git -c user.email=k12@local -c user.name=k12-batch5 commit -qm "s11-c5: 新增件缺复核件（回滚态）"
) || no "沙箱 S11 c5 提交失败"
run_gate "$S11" --changed-base "$S11_BASE" --require-review=0
M3RC=$RC
M3SKIP=$(printf '%s' "$OUT" | grep -c '未核复核件（--require-review=0' | tr -d '\n\r' || true)
if [ "$M3RC" -eq 0 ] && [ "${M3SKIP:-0}" -ge 1 ]; then
  ok "M-3′ --require-review=0 回滚 → exit ${M3RC}（未核复核件标注=${M3SKIP}，禁读成已通过）"
else
  no "M-3′ --require-review=0 应 exit 0 且标注未核复核件，实际 exit ${M3RC}（标注=${M3SKIP:-0}）"
fi

# M-4′ 非法开关值 ⇒ 2 ＋ E_USAGE（判不了不得当通过，也不得静默回落默认）
run_gate "$S11" --changed-base "$S11_BASE" --require-review=abc
M4RC=$RC
M4CODE=$(printf '%s\n%s' "$OUT" "$ERR" | grep -c 'E_USAGE' | tr -d '\n\r' || true)
if [ "$M4RC" -eq 2 ] && [ "${M4CODE:-0}" -ge 1 ]; then
  ok "M-4′ --require-review=abc → exit ${M4RC}（E_USAGE 命中=${M4CODE}；非法值不静默当默认）"
else
  no "M-4′ 非法开关值应 exit 2＋E_USAGE，实际 exit ${M4RC}（命中=${M4CODE:-0}）"
fi

echo ""
# 裁 422-R1：路径 → git object spec 归一化自检缝（GP_SELFTEST_REL；SYNO_DOWN_SELFTEST 同型）
#   Windows 反斜杠 ⇒ 正斜杠；改坏（去掉 replace）⇒ win_rel 含反斜杠 ⇒ 本例红
#   平台差异（#1100 本批修）：POSIX 上 `C:\repo\…` 是**字面相对名**，relpath 原样返回 ⇒
#     期望 `C:/repo/.gitea/protected-files.txt`；Windows ntpath 上它被解析为盘符绝对路径
#     ⇒ relpath 得相对路径 `.gitea/protected-files.txt`。两形态都**不含反斜杠**，
#     判别力不降：去 replace ⇒ 任一平台都含 `\` ⇒ 红（变异体证据见 PR 正文）。
GP_SELFTEST_REL=1 GP_ROOT=/tmp GP_LIST=/tmp/x bash "$GATE" > "$TMPD/rel.txt" 2>"$TMPD/rel.err"
rel_rc=$?
win_rel="$(grep -m1 $'GP-REL\tC:' "$TMPD/rel.txt" | cut -f3)"
posix_rel="$(grep -m1 $'GP-REL\t/tmp' "$TMPD/rel.txt" | cut -f3)"
if [ "$rel_rc" -eq 0 ] && [ "$posix_rel" = ".gitea/protected-files.txt" ] \
   && case "$win_rel" in
        *'\\'*) false ;;
        C:/repo/.gitea/protected-files.txt|.gitea/protected-files.txt) true ;;
        *) false ;;
      esac; then
  ok "422-R1 归一化自检缝：posix=[${posix_rel}] win=[${win_rel}]（反斜杠已归一；两平台形态）"
else
  no "422-R1 归一化自检缝 — rc=${rel_rc} posix=[${posix_rel}] win=[${win_rel}]（期望无反斜杠且为 C:/repo/.gitea/... 或 .gitea/...）"
fi

echo "结果: $PASS 通过, $FAIL 失败"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
