"""骨架归主题：构建产物、必需锚点、开屏解析链路、编辑器字段。

三件事必须同时成立才算「主题能自带结构」：
1. build_skeletons.py 把区域覆盖表和必需锚点一起打包（meta）；
2. site/player.html 的引导脚本按当前卡拼骨架、自检锚点、缺了就回落 base；
3. 13-theme 发现结构变了就重载，编辑器能写 structure 字段。
任何一环断了，用户改结构就是白屏。
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import build_skeletons as bs  # noqa: E402

BASE = ROOT / "src" / "skeletons" / "base.html"
BUNDLE = ROOT / "site" / "skeletons-defaults.js"
PAGE = ROOT / "site" / "player.html"
THEME = ROOT / "src" / "player-js" / "13-theme.js"


def load_bundle() -> dict:
    text = BUNDLE.read_text(encoding="utf-8")
    return json.loads(text[text.index("{"): text.rindex("}") + 1])


class SkeletonBundleTests(unittest.TestCase):
    def test_bundle_is_reproducible(self):
        """产物必须能从 src/skeletons 原样重建，否则 --check 就是摆设。"""
        self.assertEqual(bs.render(bs.build()), BUNDLE.read_text(encoding="utf-8"))

    def test_meta_carries_regions_and_marked_base(self):
        bundle = load_bundle()
        meta = bundle["meta"]
        self.assertEqual(meta["regions"], ["shell", "topbar", "home", "reader-top", "dock"])
        self.assertIn("<!--@region:shell-->", meta["baseMarked"], "meta 必须留带标记的 base")
        self.assertNotIn("<!--@region:", bundle["base"], "整份 base 里不该残留区域标记")
        for name in ("a", "b", "c"):
            self.assertIn(name, meta["regionsOf"], "变体 " + name + " 缺区域覆盖表")

    def test_runtime_merge_matches_prebuilt_variant(self):
        """运行时用「标记 base + 覆盖表」拼出来的，必须和构建期的整份变体一模一样。"""
        bundle = load_bundle()
        marked = bundle["meta"]["baseMarked"]
        for name, overrides in bundle["meta"]["regionsOf"].items():
            merged = bs.strip_markers(bs.apply_overrides(marked, overrides)).strip()
            self.assertEqual(merged, bundle[name].strip(), "变体 " + name + " 的拼装结果不一致")

    def test_required_anchors_land_in_base(self):
        """必需锚点必须是真的写进 base 的，不然开屏自检等于没检。"""
        bodies = bs.region_bodies(BASE.read_text(encoding="utf-8"))
        for region, pairs in bs.REQUIRED_ANCHORS.items():
            for anchor, selector in pairs:
                body = bodies[region]
                self.assertTrue(
                    f'data-anchor="{anchor}"' in body or (bs.selector_hint(selector) or "") in body,
                    f"区域 {region} 缺必需锚点 {anchor}（{selector}）",
                )

    def test_unknown_region_is_rejected(self):
        base = BASE.read_text(encoding="utf-8")
        with self.assertRaises(SystemExit):
            bs.apply_overrides(base, {"hero": "<div></div>"})


class SkeletonBootTests(unittest.TestCase):
    def test_boot_resolves_theme_card_skeleton(self):
        page = PAGE.read_text(encoding="utf-8")
        block = page[page.index("骨架引导"):page.index("<script src=\"themes-defaults.js\">")]
        self.assertIn("META.baseMarked", block, "引导脚本没有用带标记的 base")
        self.assertIn("localStorage.getItem('myt-theme-custom')", block, "没有从主题卡取配置")
        self.assertIn("card.skeleton", block, "没有读卡上的 skeleton 字段")
        self.assertIn("anchorsOk", block, "没有锚点自检")
        self.assertIn("SK.base", block, "缺锚点时没有回落 base")
        self.assertIn("skeletonFallback", block, "回落时没留可排查的标记")
        self.assertNotIn("want && typeof SK[want] === 'string' && (preview = want, skelId = want)", block)

    def test_preview_is_the_only_thin_case(self):
        """?skeleton= 只是开发预览：它才关自定义主题、才挂 variants CSS。"""
        page = PAGE.read_text(encoding="utf-8")
        block = page[page.index("骨架引导"):page.index("<script src=\"themes-defaults.js\">")]
        self.assertIn("window.__MYT_SKIP_CUSTOM_THEME = !!preview", block,
                      "主题自带的骨架不该被当成变体预览、把主题样式关掉")
        self.assertIn("'variants/' + preview + '.css'", block, "变体样式没跟着预览走")

    def test_boot_sanitizes_region_html(self):
        page = PAGE.read_text(encoding="utf-8")
        block = page[page.index("骨架引导"):page.index("<script src=\"themes-defaults.js\">")]
        self.assertIn("script,iframe,object,embed,link,meta,base,form", block,
                      "区域覆盖也得走同一套 sanitize，不能只洗首页 HTML")
        self.assertIn("javascript:", block, "内联 javascript: 链接也要剥")

    def test_region_regex_spans_multiline(self):
        """区域体都是多行 markup；少了 s 标志就一块都换不掉，整个覆盖静默失效。"""
        page = PAGE.read_text(encoding="utf-8")
        block = page[page.index("骨架引导"):page.index("<script src=\"themes-defaults.js\">")]
        fn = next(line for line in block.splitlines() if "function regionRe()" in line)
        self.assertIn("/gs;", fn, "regionRe 必须带 s 标志，否则多行区域匹配不到")
        sample = "<a>t</a>\n<!--@region:home-->\n<section id=\"page-home\">\n  <p>hi</p>\n</section>\n<!--@end:home-->\n<b>z</b>"
        script = (
            "const tpl = " + json.dumps(sample) + ";\n"
            + fn.replace("function regionRe()", "function regionRe()") + "\n"
            "const re = regionRe();\n"
            "const hits = [...tpl.matchAll(re)].map(m => m[1]);\n"
            "const stripped = tpl.replace(re, (_, n, body) => body);\n"
            "console.log(JSON.stringify({ hits, stripped }));\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write(script)
            path = fh.name
        out = subprocess.run(["node", path], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(out.returncode, 0, out.stderr)
        data = json.loads(out.stdout)
        self.assertEqual(data["hits"], ["home"], "多行区域没匹配到")
        self.assertNotIn("<!--@region:", data["stripped"], "剥标记失败")
        self.assertIn("<section id=\"page-home\">", data["stripped"], "区域体丢了")


class SkeletonEditorTests(unittest.TestCase):
    def test_editor_has_structure_fields(self):
        base = BASE.read_text(encoding="utf-8")
        self.assertIn('id="ctSkel"', base, "编辑器缺少骨架选择")
        self.assertIn('id="ctRegions"', base, "编辑器缺少区域覆盖输入")
        css = (ROOT / "site" / "player.css").read_text(encoding="utf-8")
        for rule in (".ct-code.skel{", ".ct-skelrow{", ".ct-skel{"):
            self.assertIn(rule, css, "缺少样式 " + rule)
        mobile = (ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8")
        self.assertNotIn(".ct-skel{", mobile, "手机版式没这一格，别加无用样式")

    def test_theme_module_reads_and_writes_skeleton(self):
        source = THEME.read_text(encoding="utf-8")
        for fn in ("normalizePresetSkeleton", "presetSkeletonSignature", "currentSkeletonSignature",
                   "readSkeletonFields", "writeSkeletonFields"):
            self.assertIn("function " + fn, source, "缺少 " + fn)
        self.assertIn("skeleton: normalizePresetSkeleton(item.skeleton),", source, "卡数据没有保留 skeleton")
        self.assertIn("skeletonSpec: normalizePresetSkeleton(pack.skeleton),", source, "themeStyle 没把结构给出去")
        self.assertIn("skeleton = normalizePresetSkeleton(data.skeleton)", source, "导入主题没接结构")

    def test_structure_change_reloads(self):
        source = THEME.read_text(encoding="utf-8")
        block = source[source.index("function setTheme"):source.index("function renderCustomThemeGrid")]
        self.assertIn("presetSkeletonSignature(pack && pack.skeleton) !== currentSkeletonSignature()", block,
                      "换到不同骨架时应判断要不要重载")
        self.assertIn("location.reload()", block, "结构变了却没重载：骨架晚于 module 落地，热切必崩")

    def test_region_list_matches_builder(self):
        source = THEME.read_text(encoding="utf-8")
        m = source[: source.index("function themeStyle")].rindex("const SKELETON_REGIONS = ")
        line = source[m: source.index("\n", m)]
        names = [x.strip().strip("'") for x in line.split("[", 1)[1].rsplit("]", 1)[0].split(",")]
        self.assertEqual(names, load_bundle()["meta"]["regions"], "编辑器认的区域和构建产物不一致")


class SkeletonPureFunctionTests(unittest.TestCase):
    CASES = r"""
function assert(c, m) { if (!c) { console.error('FAIL: ' + m); process.exit(1); } }

// 1. 结构字段归一：字符串当变体 id，对象带区域覆盖，base 且无覆盖视为「不改」
assert(normalizePresetSkeleton(null) === null, '空值应归一成 null');
assert(normalizePresetSkeleton('base') === null, 'base 且无覆盖等于不改结构');
assert(normalizePresetSkeleton('a').id === 'a', '字符串骨架当变体 id');
const spec = normalizePresetSkeleton({ id: 'base', regions: { home: '<section></section>', nope: 'x' } });
assert(spec && spec.id === 'base', '带覆盖时 base 也是有效结构');
assert(Object.keys(spec.regions).length === 1, '未知区域必须被丢掉，实际：' + Object.keys(spec.regions).join(','));
assert(spec.regions.home === '<section></section>', '已知区域要原样保留');

// 2. 签名：重载判定只看 id + 改了哪几块，不看内容
assert(presetSkeletonSignature(null) === 'base', '无结构签名是 base');
assert(presetSkeletonSignature('a') === 'a', '变体签名就是 id');
assert(presetSkeletonSignature({ id: 'base', regions: { home: 'x', dock: 'y' } }) === 'base+dock,home',
  '多区域按字母序，实际：' + presetSkeletonSignature({ id: 'base', regions: { home: 'x', dock: 'y' } }));

// 3. 超长覆盖要截断，避免一张卡把 localStorage 撑爆
const huge = normalizePresetSkeleton({ regions: { home: 'x'.repeat(50000) } });
assert(huge.regions.home.length === 40000, '区域 HTML 应截到 40000，实际：' + huge.regions.home.length);

// 4. 时间戳 / 内置标记不该被结构字段影响
const cfg = normalizeCustomTheme({ presets: [{ id: 'ct-z', css: 'A', skeleton: { regions: { dock: '<footer></footer>' } } }] });
assert(themeStyle(cfg, 'ct-z').skeletonSpec.regions.dock === '<footer></footer>', '卡上的结构要能取出来');
assert(themeStyle(cfg, 'ct-z').skeleton === 'rail', '老的 scope→分类字段要保持兼容');

console.log('skeleton helpers OK');
"""

    def test_normalize_and_signature(self):
        source = THEME.read_text(encoding="utf-8")
        head = source[source.index("const SKELETON_REGIONS"):source.index("function themeStyle")]
        body = source[source.index("function normalizeCustomTheme"):source.index("function activePackForTheme")]
        style = source[source.index("function themeStyle"):source.index("function builtinCssMobile")]
        scope = source[source.index("const SKELETON_OF"):source.index("// 主题可以整块换骨架")]
        pack = source[source.index("function activePackForTheme"):source.index("const SKELETON_OF")]
        mob = source[source.index("function builtinCssMobile"):source.index("function readCustomTheme")]
        script = "function assert(c,m){ if(!c){console.error('FAIL: '+m);process.exit(1);} }\n" \
            + scope + "\n" + head + "\n" + body + "\n" + pack + "\n" + mob + "\n" + style + "\n" + self.CASES
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write(script)
            path = fh.name
        proc = subprocess.run(["node", path], capture_output=True, text=True)
        Path(path).unlink(missing_ok=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("skeleton helpers OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
