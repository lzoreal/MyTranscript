"""架构门禁：平台能力只认 18-platform，直接 localStorage 只减不增。

三道规则：
1. `kind === 'tauri'` 这类平台嗅探只能出现在 `18-platform.js`；
2. `localStorage` 直连只允许 `15-store.js`，其他文件的用量按 `scripts/arch_baseline.json`
   只减不增（新增键要先走存储层，不能就地再加一处）；
3. Rust `CAP_KEYS` 与前端 `BOOL_KEYS` 必须完全一致，`platform_caps` 也必须在命令表里注册。

用法：
  python scripts/check_arch.py            # 校验
  python scripts/check_arch.py --update-baseline   # 接受当前用量（只在确实减少时用）
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src" / "player-js"
BASELINE = ROOT / "scripts" / "arch_baseline.json"
PLATFORM_JS = SRC / "18-platform.js"
STORE_JS = SRC / "15-store.js"
PLATFORM_RS = ROOT / "apps" / "windows" / "src-tauri" / "src" / "platform.rs"
LIB_RS = ROOT / "apps" / "windows" / "src-tauri" / "src" / "lib.rs"

SNIFF = re.compile(r"""kind\s*===?\s*['"]tauri['"]""")
LS_CALL = re.compile(r"\blocalStorage\b")
RUST_KEYS = re.compile(r"pub const CAP_KEYS:\s*\[&str;\s*\d+\]\s*=\s*\[(.*?)\];", re.S)
JS_KEYS = re.compile(r"const BOOL_KEYS\s*=\s*\[(.*?)\];", re.S)
QUOTED = re.compile(r"['\"]([A-Za-z0-9_]+)['\"]")


def js_files() -> list[Path]:
    return sorted(SRC.rglob("*.js"))


def local_storage_counts() -> dict[str, int]:
    counts = {}
    for path in js_files():
        if path.name == STORE_JS.name:
            continue
        n = len(LS_CALL.findall(path.read_text(encoding="utf-8")))
        if n:
            counts[path.name] = n
    return counts


def load_baseline() -> dict:
    if not BASELINE.is_file():
        return {}
    return json.loads(BASELINE.read_text(encoding="utf-8"))


def write_baseline(counts: dict[str, int]) -> None:
    BASELINE.write_text(
        json.dumps(
            {
                "version": 1,
                "note": "localStorage 直连用量基线：只减不增；新增读写请走 15-store.js",
                "localStorage": dict(sorted(counts.items())),
            },
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )


def check_platform_sniff(problems: list[str]) -> None:
    for path in js_files():
        if path == PLATFORM_JS:
            continue
        for m in SNIFF.finditer(path.read_text(encoding="utf-8")):
            line = path.read_text(encoding="utf-8")[: m.start()].count("\n") + 1
            problems.append(f"平台嗅探：{path.name}:{line} 写了 kind === 'tauri'，请改用 cap(...)")


def check_local_storage(problems: list[str], baseline: dict) -> dict[str, int]:
    counts = local_storage_counts()
    base = baseline.get("localStorage") or {}
    for name, n in counts.items():
        allowed = int(base.get(name, 0))
        if n > allowed:
            problems.append(
                f"localStorage 用量上涨：{name} {allowed} → {n}；新增读写请走 15-store.js，"
                f"确需就地改再跑 --update-baseline"
            )
    for name, allowed in base.items():
        if name not in counts and allowed:
            print(f"[提示] {name} 已不再直接使用 localStorage，可跑 --update-baseline 收紧基线")
    return counts


def check_capability_contract(problems: list[str]) -> None:
    if not PLATFORM_JS.is_file():
        problems.append("缺少 src/player-js/18-platform.js（平台能力表）")
        return
    js_text = PLATFORM_JS.read_text(encoding="utf-8")
    m = JS_KEYS.search(js_text)
    if not m:
        problems.append("18-platform.js 里找不到 BOOL_KEYS")
        return
    js_keys = set(QUOTED.findall(m.group(1)))

    if not PLATFORM_RS.is_file():
        problems.append("缺少 apps/windows/src-tauri/src/platform.rs（平台能力命令）")
        return
    rs_text = PLATFORM_RS.read_text(encoding="utf-8")
    m = RUST_KEYS.search(rs_text)
    if not m:
        problems.append("platform.rs 里找不到 CAP_KEYS")
        return
    rs_keys = set(QUOTED.findall(m.group(1)))

    if js_keys != rs_keys:
        only_js = sorted(js_keys - rs_keys)
        only_rs = sorted(rs_keys - js_keys)
        problems.append(
            "能力键不一致：仅前端 " + (", ".join(only_js) or "无") +
            "；仅 Rust " + (", ".join(only_rs) or "无")
        )
    if "platform_caps" not in js_text:
        problems.append("18-platform.js 没有调用 platform_caps")
    if PLATFORM_RS.is_file() and LIB_RS.is_file() and "platform::platform_caps" not in LIB_RS.read_text(encoding="utf-8"):
        problems.append("lib.rs 的 invoke_handler 没有注册 platform::platform_caps")


def main() -> int:
    if "--update-baseline" in sys.argv:
        counts = local_storage_counts()
        write_baseline(counts)
        print("已写入 scripts/arch_baseline.json：" + "、".join(f"{k}={v}" for k, v in sorted(counts.items())))
        return 0

    problems: list[str] = []
    baseline = load_baseline()
    check_platform_sniff(problems)
    counts = check_local_storage(problems, baseline)
    check_capability_contract(problems)

    if problems:
        print("\n".join(problems))
        print(f"\n{len(problems)} 项违反")
        return 1
    total = sum(counts.values())
    keys = len(QUOTED.findall(JS_KEYS.search(PLATFORM_JS.read_text(encoding="utf-8")).group(1)))
    print(
        f"架构 OK：平台嗅探 0 处，能力键 {keys} 项两端一致，"
        f"localStorage 直连 {total} 处（基线 {sum(int(v) for v in (baseline.get('localStorage') or {}).values())}）"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
