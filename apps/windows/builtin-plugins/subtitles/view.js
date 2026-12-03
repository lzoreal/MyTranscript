

const SUBTITLE_WINDOW_SIZE = 240;
// 长按查词前系统已经选中了那个词，蓝底和手柄会浮在词义卡上。
// 注意 Chromium 的长按识别在 ~500ms 才落地，这里触发后要再补清一次，否则手柄是后画上去的
function subtitleOpenWord(host, word) {
  const clearSel = () => {
    const sel = typeof getSelection === 'function' ? getSelection() : null;
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
  };
  clearSel();
  setTimeout(clearSel, 90);
  host.lookupWord(word);
}
function subtitleAlignZhLines(host) {
  const items = [];
  for (const el of host.box.querySelectorAll('.cue')) {
    const z = el.querySelector('.zh');
    if (!z) continue;
    const wrap = z.previousElementSibling;
    if (!wrap) continue;
    const pad = parseFloat(getComputedStyle(el).paddingLeft) || 0;
    items.push([z, Math.max(0, wrap.offsetLeft - pad)]);
  }
  for (const [z, d] of items) z.style.marginLeft = d ? d + 'px' : '';
}
function subtitleCueNode(host, cue, ci) {
  const { state, reader } = host;
  const el = document.createElement('div');
  el.className = 'cue'; el.dataset.ci = ci;
  const stamp = document.createElement('span'); stamp.className = 'stamp'; stamp.textContent = host.fmt(cue.start + state.offset);
  el.append(stamp);
  
  if (state.current && host.localAsrAvailable()) {
    const clip = document.createElement('button');
    clip.type = 'button'; clip.className = 'cue-clip-btn'; clip.textContent = '精听';
    
    
    clip.tabIndex = -1;
    clip.title = '用当前模型单独重转这句；在线单集首次会先缓存音频';
    clip.addEventListener('click', e => {
      e.stopPropagation();
      host.clipListen(cue, ci, el, clip);
    });
    el.append(clip);
  }
  if (cue.speaker) { const sp = document.createElement('span'); sp.className = 'spk'; sp.textContent = cue.speaker; el.append(sp); }
  const wrap = document.createElement('span');
  wrap.lang = 'en';
  let wordEls = [];
  if (state.mode === 'word' && cue.hasWords) {
    const { label, words, mismatch } = host.splitLabel(cue.text, cue.words);
    if (!mismatch) {
      if (label) { const lb = document.createElement('span'); lb.className = 'label'; lb.textContent = label + ' '; wrap.append(lb); }
      words.forEach((w, wi) => {
        const sp = document.createElement('span');
        sp.className = 'word pending'; sp.textContent = w.t; sp.dataset.wi = wi;
        sp.addEventListener('click', e => {
          e.stopPropagation();
          const sel = getSelection();
          if (sel && !sel.isCollapsed) return;
          if (sp.dataset.looked) { delete sp.dataset.looked; return; }
          if (e.altKey) { subtitleOpenWord(host, w.t); return; }
          if (state.alignMode) { host.alignToCue(cue); return; }
          host.seekTo(w.s + state.offset);
        });
        // 触屏没有 alt/右键，长按才等于桌面端的「查这个词」；短按仍然是跳时间。
        // 阈值要压过 Chromium 自己的长按识别（约 500ms），否则手柄会在我们清完选区之后再画上去。
        // 安卓 WebView 长按识别时会发 pointercancel，所以 touch 序列不跟着取消定时器；
        // 手指抖动会带出大量 touchmove，位移超过 10px 才认为是在滚动。
        let px = 0, py = 0;
        const press = e => {
          const t = (e.touches && e.touches[0]) || null;
          px = t ? t.clientX : 0; py = t ? t.clientY : 0;
          clearTimeout(sp._press);
          sp._press = setTimeout(() => {
            sp._press = 0; sp.dataset.looked = '1';
            subtitleOpenWord(host, w.t);
          }, 560);
        };
        const release = () => { if (sp._press) { clearTimeout(sp._press); sp._press = 0; } };
        const drift = e => {
          const t = (e.touches && e.touches[0]) || null;
          if (!t || !sp._press) return;
          if (Math.abs(t.clientX - px) > 10 || Math.abs(t.clientY - py) > 10) release();
        };
        sp.addEventListener('touchstart', press, { passive: true });
        sp.addEventListener('touchend', release);
        sp.addEventListener('touchmove', drift, { passive: true });
        sp.addEventListener('pointerdown', e => { if (e.pointerType !== 'touch') press(e); });
        sp.addEventListener('pointerup', e => { if (e.pointerType !== 'touch') release(); });
        sp.addEventListener('contextmenu', e => {
          e.preventDefault(); e.stopPropagation();
          subtitleOpenWord(host, w.t);
        });
        wrap.append(sp); wrap.append(document.createTextNode(' ')); wordEls.push(sp);
      });
    } else { wrap.textContent = cue.text; wordEls = []; }
  } else {
    wrap.textContent = cue.text;
    if (state.mode === 'word' && !host.isBracket(cue.text) && !cue.quiet) {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = cue.fromJson ? '句级' : '官网';
      wrap.append(b);
    }
  }
  el.append(wrap);
  if (reader.lang === 'both' && cue.zh) {
    const z = document.createElement('span'); z.className = 'zh'; z.lang = 'zh-CN'; z.textContent = cue.zh;
    el.append(z);
  }
  el.addEventListener('click', () => {
    const sel = getSelection();
    if (sel && !sel.isCollapsed) return;
    if (state.alignMode) { host.alignToCue(cue); return; }
    host.seekTo(cue.start + state.offset);
  });
  return { el, wrap, words: wordEls, lastIdx: -1 };
}
function subtitleRenderWindow(host, center, force) {
  const { state } = host;
  const total = state.cues.length;
  if (!total) return;
  let start = Math.max(0, Math.min(center - 60, total - SUBTITLE_WINDOW_SIZE));
  start = Math.max(0, start);
  const end = Math.min(total, start + SUBTITLE_WINDOW_SIZE);
  if (!force && state.windowStart >= 0 && start === state.windowStart && end === state.windowEnd && state.nodes[center]) return;
  state.windowStart = start; state.windowEnd = end;
  host.box.innerHTML = '';
  state.nodes = [];
  for (let ci = start; ci < end; ci++) {
    const node = subtitleCueNode(host, state.cues[ci], ci);
    state.nodes[ci] = node;
    host.box.append(node.el);
  }
  state.activeCue = -1; state.wordIdx = -1; state.pendingFollow = true;
  subtitleAlignZhLines(host);
  host.whenIdle(() => host.studyApplyWordMarks(), 900);
}
function subtitleResumeCenter(state) {
  const t = Number(state.resumeAt);
  if (!(t > 1) || !state.cues.length || state.resumeEp !== (state.current && state.current.id)) return 0;
  let lo = 0, hi = state.cues.length - 1, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((Number(state.cues[mid].start) || 0) <= t) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}
function subtitleRenderCues(host) {
  const { state } = host;
  if (!host.pluginOn()) { host.box.innerHTML = ''; host.syncMiniCaption(); return; }
  if (host.liveOn()) return;   
  host.box.innerHTML = ''; state.nodes = []; state.activeCue = -1; state.wordIdx = -1;
  state.windowStart = -1; state.windowEnd = 0;
  host.resetFind();
  if (!state.cues.length) { host.box.innerHTML = '<div class="empty">没有可显示的逐字稿。</div>'; host.syncJumpPill(); return; }
  subtitleRenderWindow(host, subtitleResumeCenter(state), true);
  let wordCount = 0, fallback = 0;
  state.cues.forEach(cue => {
    if (state.mode === 'word' && cue.hasWords) wordCount += (cue.words || []).length;
    else if (state.mode === 'word' && !host.isBracket(cue.text) && !cue.quiet) fallback++;
  });
  host.el('statCues').textContent = state.cues.length.toLocaleString();
  host.el('statWords').textContent = wordCount.toLocaleString();
  host.el('statFallback').textContent = fallback.toLocaleString();
  const axis = wordCount ? (fallback ? '混合' : '词级') : '句级';
  host.el('statAxis').textContent = axis; host.el('axisChip').textContent = axis;
  host.el('legend').textContent = state.mode === 'word'
    ? '逐词模式：当前词加粗、已读正常、未读弱化；无词时间戳的句子显示“句级”并回退 VTT 时间。键盘：[ / ] 切换句子。'
    : '逐句模式：按句子的起止时间高亮；点击任意句跳转。键盘：[ / ] 切换句子。';
  host.paint(false);
  host.syncMiniCaption();
}
window.MytSubtitleView = {
  renderCues: subtitleRenderCues,
  renderWindow: subtitleRenderWindow,
  alignZhLines: subtitleAlignZhLines,
  cueNode: subtitleCueNode,
};
