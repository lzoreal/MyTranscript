#!/usr/bin/env node
// 主题 CSS 的「状态样式能不能赢」检查。
//
// 背景：97a99f67 把侧栏静置态从 `body.nav-auto-idle:not(.nav-collapsed) .sidebar`
// （4 class + 2 元素）挪到 `.sidebar.is-idle`（3 class + 1 元素），权重掉了一档，
// 整条被基础规则盖掉——样式写得好好的，渲染出来一动不动。这类回归在源码里看不出来，
// 只有把「状态规则的权重 vs 同属性基础规则的权重」算一遍才抓得到。
//
// 不做 @layer：实测（probe-layer）在 folia 里给规则套层，规则会直接失效——
// 因为 site/player.css 的 `html[data-theme="…"] .sidebar` 是未分层的，
// 未分层样式永远压过分层样式。要让 @layer 生效得把整个站点 CSS 一起分层，代价太大。
//
// 判定：对每条含状态标记（.is-* / .has-* / [data-state] 一类）的规则，
// 取它声明的每个属性，去找「主体元素相同、也没有状态标记」的基础规则里同样声明的
// 属性。若基础规则的权重更高 → 必输，报错；若权重相同但基础规则更靠后 → 也输。
// 值相同的不算（等于没打算改）。
//
// 用法：node scripts/check_theme_specificity.mjs [css 文件或目录 …]
//   默认检查 themes/ 下所有 .css。--json 输出机器可读结果。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const targets = args.filter(a => !a.startsWith('--'));

const STATE_CLASS = /^(is|has|nav-auto|on|locate)-/;
const STATE_ATTR = /^data-(state|idle|playing|active)$/;

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// 拆出「选择器 { 声明 }」。@media / @supports 递归进去，别的 at-rule 跳过。
function parseRules(css, out = []) {
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    if (head.startsWith('@')) {
      const name = head.slice(1).split(/[\s(]/)[0].toLowerCase();
      if (name === 'media' || name === 'supports' || name === 'layer') {
        // 找配对的右括号，递归解析内部
        const end = matchBrace(css, open);
        parseRules(css.slice(open + 1, end), out);
        i = end + 1;
        continue;
      }
      // @font-face / @keyframes 之类：跳过整段
      i = matchBrace(css, open) + 1;
      continue;
    }
    const end = matchBrace(css, open);
    const body = css.slice(open + 1, end);
    out.push({ selector: head, decls: parseDecls(body), index: out.length });
    i = end + 1;
  }
  return out;
}

function matchBrace(css, open) {
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

function parseDecls(body) {
  const out = [];
  for (const chunk of body.split(';')) {
    const k = chunk.indexOf(':');
    if (k < 0) continue;
    const prop = chunk.slice(0, k).trim().toLowerCase();
    const value = chunk.slice(k + 1).trim().replace(/\s+/g, ' ');
    if (prop && value) out.push({ prop, value });
  }
  return out;
}

// 按顶层逗号拆选择器列表
function splitSelectors(sel) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of sel) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// 主体复合选择器 = 最后一个组合符之后那段
function subjectOf(sel) {
  let depth = 0, cut = 0;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0 && (ch === ' ' || ch === '>' || ch === '+' || ch === '~')) cut = i + 1;
  }
  return sel.slice(cut).trim();
}

function specificity(sel) {
  let ids = 0, classes = 0, types = 0;
  let s = sel;
  // :not()/:is()/:has() 取内部最高，:where() 归零
  s = s.replace(/:(not|is|has)\(([^()]*)\)/g, (_, fn, inner) => {
    const best = splitSelectors(inner).map(specificity).sort(cmpSpec).pop() || [0, 0, 0];
    ids += best[0]; classes += best[1]; types += best[2];
    return '';
  });
  s = s.replace(/:where\([^()]*\)/g, '');
  for (const m of s.matchAll(/#[\w-]+/g)) ids++;
  for (const m of s.matchAll(/\.[\w-]+/g)) classes++;
  for (const m of s.matchAll(/\[[^\]]+\]/g)) classes++;
  for (const m of s.matchAll(/::[\w-]+/g)) types++;
  for (const m of s.matchAll(/:([\w-]+)/g)) {
    if (!/^(before|after|first-line|first-letter)$/.test(m[1])) classes++;
    else types++;
  }
  // 元素名（去掉属性/类之后剩下的 tag）
  const naked = s
    .replace(/#[\w-]+/g, ' ')
    .replace(/\.[\w-]+/g, ' ')
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/::?[\w-]+/g, ' ');
  for (const tok of naked.split(/[\s>+~]+/)) {
    if (/^[a-zA-Z][\w-]*$/.test(tok)) types++;
  }
  return [ids, classes, types];
}

function cmpSpec(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function classList(subject) {
  return [...subject.matchAll(/\.([\w-]+)/g)].map(m => m[1]);
}

function attrList(subject) {
  return [...subject.matchAll(/\[([\w-]+)/g)].map(m => m[1]);
}

// 主体「身份」：标签 + 非状态 class + 非状态属性 + 伪元素。
// 状态规则与基础规则必须落在同一个身份上，才谈得上互相覆盖。
function identityOf(subject) {
  const pseudos = [...subject.matchAll(/::?([\w-]+)/g)]
    .map(m => m[1].toLowerCase())
    .filter(p => /^(before|after|first-line|first-letter)$/.test(p))
    .sort();
  const cls = classList(subject).filter(c => !STATE_CLASS.test(c)).sort();
  const attrs = attrList(subject).filter(a => !STATE_ATTR.test(a) && a !== 'data-theme').sort();
  const tag = (subject.match(/^[a-zA-Z][\w-]*/) || [''])[0].toLowerCase();
  return [tag, cls.join('.'), attrs.join(','), pseudos.join(',')].join('|');
}

// 主体之前那段（祖先/上下文）里的限定条件：id、class、属性。
// 用来判断两条规则是不是在「同一个场景」里互相覆盖——`#page-podcast .ep-filter-row button`
// 和 `.nav button:hover` 主体都是 button，但一个只在播客库页面成立，不该拿来比较。
function contextOf(sel) {
  const subject = subjectOf(sel);
  // :not(...) 是「排除」，不是「限定到某个场景」，算进权重但不参与场景比较
  const head = sel.slice(0, sel.length - subject.length).replace(/:not\([^()]*\)/g, '');
  const tokens = new Set();
  for (const m of head.matchAll(/#([\w-]+)/g)) tokens.add('#' + m[1].toLowerCase());
  for (const m of head.matchAll(/\.([\w-]+)/g)) tokens.add('.' + m[1].toLowerCase());
  for (const m of head.matchAll(/\[([\w-]+)/g)) {
    if (m[1].toLowerCase() !== 'data-theme') tokens.add('[' + m[1].toLowerCase());
  }
  return tokens;
}

function isStateRule(subject) {
  const cls = classList(subject).some(c => STATE_CLASS.test(c));
  const attrs = attrList(subject).some(a => STATE_ATTR.test(a));
  const states = /:(hover|focus|focus-visible|active|checked|disabled|open)\b/.test(subject);
  return cls || attrs || states;
}

function checkFile(file) {
  const css = stripComments(readFileSync(file, 'utf8'));
  const rules = parseRules(css).flatMap(r =>
    splitSelectors(r.selector).map(sel => ({
      sel,
      subject: subjectOf(sel),
      context: contextOf(sel),
      spec: specificity(sel),
      decls: r.decls,
      order: r.index,
    })),
  ).filter(r => r.decls.length);

  const problems = [];
  for (const rule of rules) {
    if (!isStateRule(rule.subject)) continue;
    const id = identityOf(rule.subject);
    for (const { prop, value } of rule.decls) {
      // 状态规则自己声明 !important 的，交给浏览器
      if (/\bimportant\b/i.test(value)) continue;
      for (const base of rules) {
        if (base === rule) continue;
        if (identityOf(base.subject) !== id) continue;
        if (isStateRule(base.subject)) continue;
        // 基础规则的上下文必须是状态规则的子集，才保证两者真的会作用于同一个元素
        let compatible = true;
        for (const tok of base.context) if (!rule.context.has(tok)) { compatible = false; break; }
        if (!compatible) continue;
        const decl = base.decls.find(d => d.prop === prop);
        if (!decl || decl.value === value) continue;
        const c = cmpSpec(base.spec, rule.spec);
        const loses = c > 0 || (c === 0 && base.order > rule.order);
        if (!loses) continue;
        problems.push({
          file, prop,
          state: rule.sel, stateSpec: fmt(rule.spec),
          base: base.sel, baseSpec: fmt(base.spec),
          reason: c > 0 ? '权重不够' : '权重相同但基础规则在后面',
        });
        break;
      }
    }
  }
  return problems;
}

const fmt = s => `${s[0]},${s[1]},${s[2]}`;

function expand(paths) {
  const files = [];
  for (const p of paths) {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) {
        if (name.endsWith('.css')) files.push(join(p, name));
      }
    } else files.push(p);
  }
  return files;
}

const files = expand(targets.length ? targets : [join(ROOT, 'themes')]);
let all = [];
for (const f of files) all = all.concat(checkFile(f));

if (asJson) {
  console.log(JSON.stringify({ files: files.map(f => relative(ROOT, f)), problems: all }, null, 2));
} else if (all.length) {
  for (const p of all) {
    console.error(`[x] ${relative(ROOT, p.file)}  ${p.prop}`);
    console.error(`    状态  ${p.state}  (${p.stateSpec})`);
    console.error(`    基础  ${p.base}  (${p.baseSpec})  → ${p.reason}`);
  }
  console.error(`\n${all.length} 条状态样式赢不了基础规则。`);
  process.exitCode = 1;
} else {
  console.log(`[ok] ${files.length} 个主题 CSS，状态样式都能压过同属性基础规则`);
}
