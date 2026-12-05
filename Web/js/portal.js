/* 源阅 · 门户首页：模块入口卡片上的运行期信息 + 「继续阅读」
 *
 * 边界很窄，只做三件事：
 *   · 小说卡：书架本数 / 启用书源数（读 window.state，app.js 的 init 填好后才有值）
 *   · 音乐卡：平台是否已登录（读 YRMusic.state.providers，异步加载）
 *   · 继续阅读：最近 4 条，点了直接续读（复用 app.js 的 resumeRecent）
 *
 * ⚠️ 卡片骨架在 index.html 里是**静态 DOM**，本文件只填数字 —— 无 JS 时首页仍有三个入口。
 *    所以这里一律「读不到就退回一句中文」，不允许把卡片本身渲染成空。
 * ⚠️ 不挂到 app.js 的 renderAll()：那要改核心装配层，而门户数字不属于阅读主链。
 *    代价是「在书架删了书，门户的本数要等下次进首页才更新」—— 进首页本来就会重建一次，
 *    实测没有可感知的不一致。
 */
(function () {
'use strict';

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[x]));
}

function renderBooks() {
  const el = document.getElementById('portal-books-stat');
  if (!el) return;
  const st = window.state;
  if (!st || !Array.isArray(st.books)) { el.textContent = '书架暂不可用'; return; }
  const enabled = Array.isArray(st.sources) ? st.sources.filter(s => s && s.enabled !== false).length : 0;
  el.textContent = `书架 ${st.books.length} 本 · 启用书源 ${enabled} 个`;
}

function renderMusic(final) {
  const el = document.getElementById('portal-music-stat');
  if (!el) return;
  const M = window.YRMusic;
  const list = (M && M.state && Array.isArray(M.state.providers)) ? M.state.providers : [];
  /* final=true = 重试窗口已用尽仍拿不到平台列表。
   * 这时**不能继续显示「正在连接平台…」**：生产配了 API_TOKEN，/api/music/* 对未登录
   * 访客直接回 401 needAccount ⇒ 永远拿不到 providers，卡片就会永久停在「正在连接」，
   * 用户会以为是网慢而一直等（2026-10-19 上线当天实测到这个状态）。
   * 该说的话是「需要登录」——它是可执行的下一步，且与真实原因一致。 */
  if (!list.length) { el.textContent = final ? '需登录源阅账号' : '正在连接平台…'; return; }
  const on = list.filter(p => p.loggedIn);
  if (!on.length) { el.textContent = `${list.length} 个平台可用 · 未登录`; return; }
  el.textContent = '已登录：' + on.map(p => p.label + (p.nickname ? '（' + p.nickname + '）' : '')).join('、');
}

function renderRecent() {
  const box = document.getElementById('portal-recent');
  const list = document.getElementById('portal-recent-list');
  if (!box || !list) return;
  const st = window.state;
  const recent = (st && Array.isArray(st.recent)) ? st.recent.slice(0, 4) : [];
  if (!recent.length) { box.hidden = true; list.innerHTML = ''; return; }
  box.hidden = false;
  list.innerHTML = recent.map((r, i) => {
    const pct = r.progress && typeof r.progress.chapterIndex === 'number' ? `第 ${r.progress.chapterIndex + 1} 章` : '';
    const where = r.chapterName || r.chapter || pct;
    return `<button type="button" class="portal-recent-item" data-recent="${i}">
      <strong>${esc(r.title || '未命名')}</strong>
      <span>${esc(where || '回到上次位置')}</span>
    </button>`;
  }).join('');
}

function render() {
  renderBooks();
  renderMusic();
  renderRecent();
}

/* 音乐平台状态是异步拿的（YRMusic.boot → loadProviders），首页可能先于它渲染完。
 * 用有限次重试而不是 setInterval：拿到就不再打扰，拿不到也不会一直轮询。 */
function renderWithRetry() {
  render();
  let tries = 0;
  const t = setInterval(() => {
    tries++;
    renderMusic();
    const M = window.YRMusic;
    const ready = M && M.state && Array.isArray(M.state.providers) && M.state.providers.length > 0;
    if (ready || tries >= 6) { renderMusic(true); clearInterval(t); }
  }, 500);
}

function bind() {
  const list = document.getElementById('portal-recent-list');
  if (list) {
    list.addEventListener('click', ev => {
      const item = ev.target.closest('[data-recent]');
      if (!item) return;
      const idx = +item.dataset.recent;
      if (typeof window.resumeRecent === 'function') {
        window.resumeRecent(idx).catch(err => console.error('[门户] 续读失败:', err));
      }
    });
  }
  /* 每次回到首页都重算一遍：书架可能在小说模块里删过书、音乐平台可能刚登录。 */
  document.addEventListener('yr:module', ev => {
    if (ev.detail && ev.detail.module === 'portal') renderWithRetry();
  });
}

bind();
renderWithRetry();

Object.defineProperty(window, 'YRPortal', {
  configurable: true, enumerable: true,
  get: () => ({ render, renderWithRetry }),
});
})();
