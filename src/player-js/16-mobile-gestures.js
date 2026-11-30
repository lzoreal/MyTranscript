// 16-mobile-gestures.js —— 手机手势层（上滑开播放器 / 播放器页下滑关闭）。
// 只在触屏手势触发时判形态，绑定一次、不按视口早退（桌面窗口先加载、视口后模拟时监听器会绑不上）。
export function initMobileGestures() {
  const isMobileUI = () => document.documentElement.dataset.ui === 'mobile';
  const onPlayerPage = () => String(location.hash || '').indexOf('#/player') === 0;
  let start = null;

  const record = event => {
    if (event.pointerType !== 'touch' || event.isPrimary === false) { start = null; return; }
    start = { x: event.clientX, y: event.clientY, t: Date.now() };
  };

  const release = event => {
    const from = start;
    start = null;
    if (!from || !isMobileUI()) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    const dt = Date.now() - from.t;
    if (dt > 700 || Math.abs(dy) < 90 || Math.abs(dx) > Math.abs(dy) * 0.6) return;

    if (!onPlayerPage() && dy < 0) {
      const dock = document.querySelector('.dock #miniOpen') || document.querySelector('.dock');
      if (dock && from.y > window.innerHeight - 140) dock.click();
      return;
    }
    if (onPlayerPage() && dy > 0 && from.y <= 170) {
      const back = document.querySelector('#readerBack');
      if (back) back.click();
    }
  };

  window.addEventListener('pointerdown', record, { capture: true, passive: true });
  window.addEventListener('pointerup', release, { capture: true, passive: true });
  window.addEventListener('pointercancel', () => { start = null; }, { capture: true, passive: true });

  /* 手机上点「播放」必须进播放页：桌面靠面板/侧栏承接，手机没有那层，
     点了只出声或者干脆没反应，用户会以为按钮坏了。 */
  document.addEventListener('click', event => {
    if (!isMobileUI() || onPlayerPage()) return;
    const el = event.target.closest && event.target.closest('[data-play-episode]');
    if (!el || !el.dataset.key || !el.dataset.ep) return;
    const key = el.dataset.key;
    const ep = el.dataset.ep;
    setTimeout(() => {
      if (onPlayerPage()) return;
      location.hash = '#/player/' + encodeURIComponent(key) + '/' + encodeURIComponent(ep);
    }, 600);
  }, { capture: true });

  /* 换页必须回到顶部：手机上从首页某张卡片点进详情，外壳滚动位置会被带过去，
     落点直接在节目列表中间。桌面有 jumpTop 兜底，手机这层再压一次更稳。 */
  const resetScroll = () => {
    if (!isMobileUI()) return;
    if (String(location.hash || '').indexOf('#/home') === 0) return;
    const shell = document.getElementById('shellMain');
    if (!shell) return;
    const zero = () => { shell.scrollTop = 0; };
    zero();
    requestAnimationFrame(zero);
    setTimeout(zero, 260);
  };
  window.addEventListener('hashchange', resetScroll);
}
