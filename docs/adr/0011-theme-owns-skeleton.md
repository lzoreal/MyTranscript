# 主题自带骨架：区域覆盖 + 锚点契约

状态：已接受（2026-12-03）
关联：ADR-0006（骨架归主题所有，只铺了注入管道）、ADR-0002（插件契约）

## 背景

ADR-0006 把页面结构抽成 `MYT_SKELETONS`，开屏前注入 `#shellMount`，但只留了一个
`?skeleton=a|b|c` 的查询参数入口。桌面壳里这个 query 活不到引导脚本（实测导航后
`location.search` 为空、`data-skeleton` 恒为 `base`），而主题卡里也没有任何结构字段：
`scope` 只是 `rail/strip/print/grid` 四个分类词，全仓库 CSS 里没有 `[data-skel]` 选择器，
它只作为 `themeSkeleton()` 暴露给插件读。也就是说「骨架归主题」一直停在纸面。

## 决定

1. **结构是主题卡的一等字段。** 卡上的 `skeleton` 接受两种写法：`"a"`（直接用预置变体）
   或 `{ "id": "base", "regions": { "home": "<section …>", "dock": "…" } }`。区域白名单固定为
   `shell / topbar / home / reader-top / dock`，来自 `src/skeletons/base.html` 的 `@region` 标记，
   覆盖不存在的区域在构建期就报错（`build_skeletons.py` 的 `SystemExit`）。
2. **构建产物带原始材料。** `skeletons-defaults.js` 除四份整骨架外多一个 `meta`：
   `baseMarked`（保留 `<!--@region:-->` 的 base）、`regionsOf`（每个变体的覆盖表）、
   `requiredAnchors`（每区域必须保留的锚点 + 规范选择器兜底）。运行时的合并规则与
   Python 侧同源，`tests/test_skeletons.py` 会验证「运行时拼装结果 == 构建期整份变体」。
3. **解析顺序写在开屏脚本里，早于任何模块。** `?skeleton=`（开发预览）→ `localStorage['myt-theme']`
   命中的卡 → 卡上的 `skeleton` → base。区域覆盖先 sanitize（与 `sanitizeCustomHtml` 同规则），
   再按标记替换，最后剥标记。
4. **锚点是硬契约，缺了就回落。** 每个区域声明必需锚点（`data-anchor` 优先，老变体用规范选择器
   兜底）。注入完成后自检，缺任何一个就整份换回 `SK.base`，并在 `<html>` 上留
   `data-skeleton-fallback` 供排查。宁可「不像」，也不白屏。
5. **换结构必须重载。** `setTheme` 用 `id + 改了哪几块` 组成签名，与开屏脚本写下的
   `data-skeleton` / `data-skeleton-regions` 比对，不同就落盘后 `location.reload()`。
   `?skeleton=` 预览仍然关掉自定义主题、挂 `variants/<id>.css`；主题自带骨架不关——
   它和主题同一个作者。

## 后果

- 加一套新结构 = 在 `src/skeletons/<id>/` 放区域文件，或在编辑器里填 `regions` JSON，
  不需要改代码，也不需要新骨架进 `SKELETON_OF`。
- 新骨架必须保留必需锚点，否则自动回落；`SKELETON_OF` 那四档继续作为插件兼容契约存在。
- 结构之外的页内 DOM（播放页、库页的内部布局）仍归代码，主题只能靠 CSS 重排；
  自定义 JS 依旧不开放，要交互走插件 API。
- `mini.html` / `overlay.html` 两个独立窗口不在本 ADR 范围内（它们还没加载主题系统）。
