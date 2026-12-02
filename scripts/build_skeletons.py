"""把 src/skeletons 拼装成 site/skeletons-defaults.js（window.MYT_SKELETONS）。

base.html 里用 <!--@region:name--> / <!--@end:name--> 标出可被变体整块替换的区域；
src/skeletons/<id>/<region>.html 覆盖同名区域，其余原样保留。区域是整块换，不是拼字符串，
所以变体的骨架可以真的换结构，而不是在原骨架里塞几行。

除整份骨架外还产出一份 `meta`：区域清单、带标记的 base、每个变体的区域覆盖表、以及
每个区域必须保留的锚点（data-anchor + 规范选择器兜底）。运行时的引导脚本（site/player.html）
拿它按主题卡上的覆盖表在开屏前拼骨架，并自检这些锚点；缺一个就整份回落到 base。
设计见 docs/adr/0006-skeleton-belongs-to-theme.md 与 docs/adr/0011-theme-owns-skeleton.md。

用法：
  python scripts/build_skeletons.py          写出 site/skeletons-defaults.js
  python scripts/build_skeletons.py --check  只比对，不写（测试用）
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).parents[1]
SRC = ROOT / "src" / "skeletons"
OUT = ROOT / "site" / "skeletons-defaults.js"

REGION_RE = re.compile(r"<!--@region:(?P<name>[a-z0-9-]+)-->(?P<body>.*?)<!--@end:(?P=name)-->", re.S)

# 主题可以整块换掉这五段，但每段里 JS 一定要抓到的东西不能跟着换没。
# 值 = [锚点名, 规范选择器兜底]。新骨架请写 data-anchor；老骨架（a/b/c 变体）靠选择器
# 兜底也能过——和模块里 `[data-anchor=x] || '.legacy'` 的写法是同一套口径。
REQUIRED_ANCHORS = {
    "shell": [["sidebar", "aside.sidebar"], ["side-nav", "#sideNav"]],
    "topbar": [["topbar", "header.topbar"], ["drag-top", ".crumb"], ["global-search", "#globalSearch"],
               ["rail-toggle", "#sidebarToggle"], ["theme-btn", "#themeTopBtn"], ["settings-btn", "#settingsTopBtn"]],
    "home": [["page-home", "#page-home"], ["hero-search", "#heroSearch"], ["home-recommended", "#homeRecommended"]],
    "reader-top": [["reader-controls", ".reader-top-right"]],
    "dock": [["dock", "footer.dock"], ["seek", "#seek"], ["play-btn", "#play"]],
}


def region_names(text: str) -> list[str]:
    return [m.group("name") for m in REGION_RE.finditer(text)]


def region_bodies(text: str) -> dict[str, str]:
    return {m.group("name"): m.group("body") for m in REGION_RE.finditer(text)}


def apply_overrides(base: str, overrides: dict[str, str]) -> str:
    def repl(match: re.Match[str]) -> str:
        name = match.group("name")
        if name not in overrides:
            return match.group(0)
        return f"<!--@region:{name}-->{overrides[name].strip()}<!--@end:{name}-->"

    text = REGION_RE.sub(repl, base)
    unknown = set(overrides) - set(region_names(base))
    if unknown:
        raise SystemExit(f"变体覆盖了不存在的区域：{sorted(unknown)}")
    return text


def strip_markers(text: str) -> str:
    return REGION_RE.sub(lambda m: m.group("body"), text)


def selector_hint(selector: str) -> str | None:
    """把规范选择器折成一个在 HTML 里能直接搜的片段（够用就行，不做选择器求值）。"""
    m = re.search(r"#([A-Za-z][\w-]*)", selector)
    if m:
        return f'id="{m.group(1)}"'
    m = re.search(r'\.([A-Za-z][\w-]*)', selector)
    if m:
        return f"{m.group(1)}"
    return None


def check_anchors(bodies: dict[str, str]) -> None:
    """必需锚点得真在 base 里落地（锚点或兜底选择器二者其一），否则自检是空承诺。"""
    missing = []
    for region, pairs in REQUIRED_ANCHORS.items():
        body = bodies.get(region) or ""
        for anchor, selector in pairs:
            if f'data-anchor="{anchor}"' in body:
                continue
            hint = selector_hint(selector)
            if hint and hint in body:
                continue
            missing.append(f"{region}:{anchor}({selector})")
    if missing:
        raise SystemExit("base.html 里缺必需锚点：" + "、".join(missing))


def build() -> dict[str, object]:
    base_path = SRC / "base.html"
    if not base_path.is_file():
        raise SystemExit("缺 src/skeletons/base.html")
    base = base_path.read_text(encoding="utf-8")
    if region_names(base) != ["shell", "topbar", "home", "reader-top", "dock"]:
        raise SystemExit(f"base.html 的区域顺序变了：{region_names(base)}")

    bodies = region_bodies(base)
    check_anchors(bodies)

    out: dict[str, object] = {"base": strip_markers(base).strip()}
    regions_of: dict[str, dict[str, str]] = {}
    for folder in sorted(p for p in SRC.iterdir() if p.is_dir()):
        overrides = {f.stem: f.read_text(encoding="utf-8") for f in sorted(folder.glob("*.html"))}
        out[folder.name] = strip_markers(apply_overrides(base, overrides)).strip()
        unknown = set(overrides) - set(bodies)
        if unknown:
            raise SystemExit(f"变体 {folder.name} 覆盖了不存在的区域：{sorted(unknown)}")
        regions_of[folder.name] = {name: html.strip() for name, html in overrides.items()}

    # meta 是给引导脚本的原始材料：baseMarked 留着 <!--@region:--> 标记，运行时按卡的
    # 覆盖表替换后再剥标记，与这边的 Python 规则同源。
    out["meta"] = {
        "regions": list(bodies.keys()),
        "baseMarked": base.strip(),
        "regionsOf": regions_of,
        "requiredAnchors": {region: [[a, s] for a, s in pairs] for region, pairs in REQUIRED_ANCHORS.items()},
    }
    return out


def render(packs: dict[str, object]) -> str:
    payload = json.dumps(packs, ensure_ascii=False, indent=0, separators=(",", ":"))
    return (
        "/* 由 scripts/build_skeletons.py 生成，别手改。改骨架去 src/skeletons/。 */\n"
        f"window.MYT_SKELETONS = {payload};\n"
    )


def main() -> None:
    packs = build()
    output = render(packs)
    sizes = "、".join(
        f"{k}({len(v)}B)" if isinstance(v, str) else f"{k}({len(json.dumps(v, ensure_ascii=False))}B)"
        for k, v in packs.items()
    )
    if "--check" in sys.argv:
        current = OUT.read_text(encoding="utf-8") if OUT.is_file() else ""
        if current != output:
            raise SystemExit("site/skeletons-defaults.js 与 src/skeletons/ 不一致，先跑 build_skeletons.py")
        print("skeletons 产物与源一致：" + sizes)
        return
    OUT.write_text(output, encoding="utf-8")
    print("写出 site/skeletons-defaults.js：" + sizes)


if __name__ == "__main__":
    main()
