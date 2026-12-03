/* 独立主题桥：mini.html / overlay.html 不加载 player.js，也就没有 13-theme。
   这两个窗口只做一件事——把当前主题的颜色令牌搬过来：
   读 localStorage 里的当前主题卡（或内置主题在 player.css 里那一段），抽出 --bg/--ink 等，
   写成 :root 变量，再挂 data-theme / data-scheme。
   版式不归这里管：迷你窗是播放条，字幕条是浮层，结构各自独立。 */
(function () {
  var CUSTOM_KEY = 'myt-theme-custom';
  var NAMES = ['bg', 'panel', 'ink', 'muted', 'dim', 'line', 'accent', 'accent2', 'accentText'];
  // 内置主题没读到 CSS 之前先顶住，别让窗口闪成透明。
  var FALLBACK = {
    bg: '#16181d', panel: '#1d2026', ink: '#e7e9ee',
    muted: '#8f959f', line: '#2a2e36', accent: '#8ab4ff',
  };

  // 只认变量声明，值截到 ; 或 }；后出现的覆盖先出现的（CSS 的层叠顺序）。
  function tokensFromCss(css) {
    var out = {};
    String(css || '').replace(/(--[A-Za-z0-9_-]+)\s*:\s*([^;{}]+)/g, function (_, name, value) {
      var key = name.slice(2);
      if (NAMES.indexOf(key) >= 0) out[key] = value.trim();
      return '';
    });
    return out;
  }

  function readCfg() {
    try { return JSON.parse(localStorage.getItem(CUSTOM_KEY) || 'null') || {}; } catch (e) { return {}; }
  }
  function activeId() {
    try { return String(localStorage.getItem('myt-theme') || ''); } catch (e) { return ''; }
  }
  function cardFor(cfg, id) {
    var list = Array.isArray(cfg.presets) ? cfg.presets : [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].id) === id) return list[i];
    }
    return null;
  }

  // player.css 里内置主题写成 `[data-theme="news"]{…}` / `html[data-theme="news"]{…}`；
  // 只取选择器以 `]` 结尾的那一段（带后代选择器的规则只改局部，不是令牌）。
  function themeBlock(css, id) {
    var text = String(css || '');
    var out = {};
    var safe = String(id || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re = new RegExp('([^{}]*\\[data-theme="' + safe + '"\\][^{}]*)\\{([^{}]*)\\}', 'g');
    var m;
    while ((m = re.exec(text))) {
      var selector = m[1].trim();
      if (!/\]$/.test(selector)) continue;
      var body = m[2];
      Object.assign(out, tokensFromCss(body));
      if (/color-scheme\s*:\s*light/i.test(body)) out.__light = '1';
      if (/color-scheme\s*:\s*dark/i.test(body)) out.__light = '';
    }
    return out;
  }

  function rootTokens(css) {
    var text = String(css || '');
    var out = {};
    var re = /(?:^|\})\s*:root\s*\{([^{}]*)\}/g;
    var m;
    while ((m = re.exec(text))) Object.assign(out, tokensFromCss(m[1]));
    return out;
  }

  function luminance(color) {
    var hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || '').trim());
    if (!hex) return -1;
    var h = hex[1];
    if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  function apply(tokens, id) {
    var root = document.documentElement;
    var style = root.style;
    var merged = Object.assign({}, FALLBACK, tokens || {});
    style.setProperty('--bg', merged.bg || FALLBACK.bg);
    style.setProperty('--panel', merged.panel || FALLBACK.panel);
    style.setProperty('--pane', merged.panel || FALLBACK.panel);
    style.setProperty('--ink', merged.ink || FALLBACK.ink);
    style.setProperty('--fg', merged.ink || FALLBACK.ink);
    style.setProperty('--muted', merged.muted || FALLBACK.muted);
    style.setProperty('--dim', merged.dim || merged.muted || FALLBACK.muted);
    style.setProperty('--line', merged.line || FALLBACK.line);
    style.setProperty('--accent', merged.accent || FALLBACK.accent);
    style.setProperty('--accent2', merged.accent2 || merged.accent || FALLBACK.accent);
    style.setProperty('--accent-ink', merged.accentText || merged.accent || FALLBACK.accent);
    if (id) root.dataset.theme = id;
    var light = merged.__light === '1';
    if (!merged.__light) {
      var lum = luminance(merged.bg);
      light = lum >= 0 && lum > 0.72;
    }
    root.dataset.scheme = light ? 'light' : 'dark';
    // 迷你窗等无边框窗口拿不到 CSS 之前，靠窗口底色垫着；把当前 --bg 广播出去。
    try {
      root.dispatchEvent(new CustomEvent('myt:theme-applied', { detail: { bg: merged.bg || FALLBACK.bg }, bubbles: true }));
    } catch (e) {}
  }

  var playerCss = null;
  var playerCssLoading = false;

  function refresh() {
    var id = activeId();
    var cfg = readCfg();
    var card = id ? cardFor(cfg, id) : null;
    if (card) {
      // 卡上的 CSS 是作者写的整包样式，变量可能分几处声明，按出现顺序合并。
      apply(tokensFromCss(card.css), id);
      return;
    }
    if (playerCss === null && !playerCssLoading) {
      playerCssLoading = true;
      try {
        fetch('player.css').then(function (r) { return r.text(); }).then(function (text) {
          playerCss = text;
          playerCssLoading = false;
          refresh();
        }).catch(function () { playerCssLoading = false; });
      } catch (e) { playerCssLoading = false; }
    }
    if (playerCss === null) { apply({}, id); return; }
    var tokens = Object.assign({}, rootTokens(playerCss), themeBlock(playerCss, id || 'spotify'));
    apply(tokens, id);
  }

  try { window.MYT_THEME_BRIDGE = { refresh: refresh, tokensFromCss: tokensFromCss, themeBlock: themeBlock }; } catch (e) {}
  refresh();
  // 主窗换主题会写 localStorage，同源窗口能收到 storage 事件；自定义卡内容也走这里。
  window.addEventListener('storage', function (e) {
    if (!e || e.key === CUSTOM_KEY || e.key === 'myt-theme' || e.key === null) refresh();
  });
  // 主题卡在同一个窗口里被改动时（设置面板不在这些窗口），留一个手动刷新入口。
  document.addEventListener('myt:theme-refresh', refresh);
})();
