/* 源阅 · 专辑页 + 歌曲详情（社区评论）
 *
 * 两个页面都**不在顶栏页签里**：它们是「某一首歌/某张专辑的详情」，脱离来源就没有内容可看
 * （点一个空页签只会看到空白）。所以入口是列表里的「点整行」，出口是页内的「← 返回」。
 *
 * ⚠️ 子页不在页签里 ⇒ showPage() 会把三个页签的高亮**全部清掉**（它按 data-page 匹配，
 *    没有哪个按钮的 data-page 等于 'm-album'）。所以每次进子页都要 highlightTab(来源页)
 *    把来源页签重新点亮 —— 否则顶栏看起来「什么都没选中」，用户会以为界面坏了。
 *
 * ⚠️ 播放按钮用 data-detail-play 而不是复用 data-play：music-ui 的委托也在 #mod-music 上，
 *    它处理 data-play 时依赖 state.queueSource，而详情页的队列来源不同（专辑曲目）。
 *    同属性名会让两个处理器抢同一件事，表现为「点播放但播的是另一首」。
 *
 * 评论只做**读取**：发表/点赞是写操作，带账号风控，需要独立的确认与失败处理，不在本轮。
 */
(function () {
'use strict';

const M = window.YRMusic;
if (!M) return;
const { state, api, escapeHtml, escapeAttr, songRow, fmtWhen, splitKey } = M;

const $ = (id) => document.getElementById(id);

const st = {
  /* 子页返回栈：详情 → 专辑 → …… 可能有好几层，单变量记「来源」会被后一次覆盖
   * （实测：search → song → album，album 返回回到 song，song 返回却回到 song 自己）。
   * 用一个栈，返回就是弹一层。 */
  stack: [],
  song: null,
  album: null,
  albumItems: [],
  csort: 'hot',
  coffset: 0,
  cmore: false,
  ctotal: 0,
  cloading: false,
};

function pushFrom(from) {
  const p = from || currentPage();
  st.stack.push(p);
  if (st.stack.length > 8) st.stack.shift(); // 防御：来回点不该无限增长
}

/* 「当前在哪一页」与「当前高亮哪个页签」是两件事，不能混用：
 *   子页（m-album / m-song）没有页签，页签仍高亮着来源页。
 *   若用 currentTab() 记录「来源页」，从「详情 → 专辑」再返回就会跳回列表页而不是详情页。 */
function currentPage() {
  const el = document.querySelector('#mod-music section.page.active');
  return (el && el.id) || 'm-search';
}

const TABS = ['m-search', 'm-library', 'm-account'];

function highlightTab(page) {
  /* 只认三个一级页。子页之间跳转（详情 → 专辑）时保持现有高亮 ——
   * 把 'm-song' 传进来会让三个页签全灭，顶栏看起来像坏了。 */
  if (!TABS.includes(page)) return;
  document.querySelectorAll('#mod-music .module-nav-inline [data-page]').forEach(b => {
    b.classList.toggle('active', b.dataset.page === page);
  });
}

/* 在几个「当前列表」里找这首歌：专辑曲目优先，其次播放队列、搜索结果、我的音乐。
 * 找不到就什么都不做 —— 宁可没反应也不要拿一个半成品对象去播（那会显示错误的歌名）。 */
/* data-* 里存的是 `provider|id`（三家 id 会撞车）。这里统一拆开再比。 */
function findSong(key) {
  const k = splitKey(key);
  const pools = [st.albumItems, state.queueSource, state.searchItems, state.libItems];
  for (const pool of pools) {
    const hit = (pool || []).find(x => String(x.id) === String(k.id) && (!k.provider || x.provider === k.provider));
    if (hit) return hit;
  }
  return null;
}

function queueFor(key) {
  const k = splitKey(key);
  const pools = [st.albumItems, state.queueSource];
  for (const pool of pools) {
    if ((pool || []).some(x => String(x.id) === String(k.id) && (!k.provider || x.provider === k.provider))) return pool;
  }
  return null;
}

function back() {
  const to = st.stack.pop() || 'm-search';
  if (typeof window.showPage === 'function') window.showPage(to);
  highlightTab(to);
}

/* ── 歌曲详情 + 评论 ─────────────────────────────────────────────────── */
function renderSongHead(song) {
  const box = $('m-song-head');
  if (!box) return;
  let alb = '';
  if (song.album) {
    alb = song.albumId
      ? ` · <button type="button" class="link-go" data-album-open="${escapeAttr(song.albumId)}">${escapeHtml(song.album)}</button>`
      : ' · ' + escapeHtml(song.album);
  }
  box.innerHTML = `<div class="m-detail-cover">${song.cover ? `<img src="${escapeAttr(song.cover)}" alt="" />` : '封面'}</div>
    <div class="m-detail-meta">
      <h2>${escapeHtml(song.name || '')}</h2>
      <p>${escapeHtml(song.artists || '未知歌手')}${alb}</p>
      <div class="m-detail-actions">
        <button type="button" class="primary" data-detail-play="${escapeAttr(song.id)}">播放</button>
      </div>
    </div>`;
}

function commentCard(c) {
  const u = c.user || {};
  const av = u.avatar
    ? `<img class="m-comment-avatar" src="${escapeAttr(u.avatar)}" alt="" loading="lazy" />`
    : '<span class="m-comment-avatar"></span>';
  const reply = c.reply
    ? `<div class="m-comment-reply"><strong>@${escapeHtml(c.reply.nickname)}</strong>：${escapeHtml(c.reply.content)}</div>`
    : '';
  const ip = c.ipLocation ? `<span class="m-comment-ip">${escapeHtml(c.ipLocation)}</span>` : '';
  return `<div class="m-comment">
    ${av}
    <div class="m-comment-main">
      <div class="m-comment-head"><strong>${escapeHtml(u.nickname || '匿名用户')}</strong><span class="m-comment-when">${escapeHtml(fmtWhen(c.time))}</span></div>
      <p class="m-comment-text">${escapeHtml(c.content)}</p>
      ${reply}
      <div class="m-comment-foot">${ip}<span class="m-comment-like">赞 ${c.liked}</span></div>
    </div>
  </div>`;
}

function updateCommentTabs() {
  document.querySelectorAll('#m-comment-tabs [data-csort]').forEach(b => {
    b.classList.toggle('active', b.dataset.csort === st.csort);
  });
}

async function loadComments(reset) {
  if (st.cloading || !st.song) return;
  st.cloading = true;
  const status = $('m-comment-status');
  const list = $('m-comment-list');
  const more = $('m-comment-more');
  if (reset) {
    st.coffset = 0;
    st.cmore = false;
    if (list) list.innerHTML = '';
    if (more) more.hidden = true;
    if (status) status.textContent = '加载评论…';
  }
  try {
    const d = await api('/' + encodeURIComponent(st.song.provider || 'netease') + '/comments?id=' + encodeURIComponent(st.song.id) +
      '&sort=' + st.csort + '&limit=20&offset=' + st.coffset);
    st.ctotal = d.total || 0;
    st.cmore = d.more === true;
    const items = d.items || [];
    if (list) list.insertAdjacentHTML('beforeend', items.map(commentCard).join(''));
    st.coffset += items.length;
    if (!st.coffset && status) status.textContent = '还没有评论';
    /* 热门接口的 total 是**热门条数**而不是全部评论数（实测：同一首歌热门 518 / 全部 24068），
     * 直接显示会差两个数量级。所以热门只写「热门评论」，不报数字。 */
    else if (status) status.textContent = st.csort === 'hot' ? '热门评论' : `共 ${st.ctotal} 条评论`;
    if (more) more.hidden = !st.cmore;
  } catch (e) {
    if (status) status.textContent = '评论加载失败：' + e.message;
  } finally {
    st.cloading = false;
  }
}

function openSong(song, from) {
  if (!song) return;
  const origin = from || currentPage();
  pushFrom(origin);
  st.song = song;
  renderSongHead(song);
  st.csort = 'hot';
  updateCommentTabs();
  if (typeof window.showPage === 'function') window.showPage('m-song');
  highlightTab(origin);
  loadComments(true);
}

/* ── 专辑页 ─────────────────────────────────────────────────────────── */
function renderAlbumHead(al, count) {
  const box = $('m-album-head');
  if (!box) return;
  const meta = [al.artists, al.company, al.publishTime ? new Date(al.publishTime).getFullYear() + ' 年' : '', count ? count + ' 首' : '']
    .filter(Boolean).map(escapeHtml).join(' · ');
  const desc = (al.description || '').trim();
  box.innerHTML = `<div class="m-detail-cover">${al.cover ? `<img src="${escapeAttr(al.cover)}" alt="" />` : '封面'}</div>
    <div class="m-detail-meta">
      <h2>${escapeHtml(al.name || '')}</h2>
      <p>${meta}</p>
      ${desc ? `<details class="m-detail-desc"><summary>专辑简介</summary><p>${escapeHtml(desc)}</p></details>` : ''}
    </div>`;
}

async function openAlbum(id, from, pid) {
  if (!id) return;
  /* albumId 只在自己平台内唯一，所以平台必须跟着走；没给就退回当前歌曲/默认平台。 */
  const provider = pid || (st.song && st.song.provider) || 'netease';
  const origin = from || currentPage();
  pushFrom(origin);
  st.album = null;
  st.albumItems = [];
  const head = $('m-album-head');
  const status = $('m-album-status');
  const list = $('m-album-songs');
  if (head) head.innerHTML = '';
  if (list) list.innerHTML = '';
  if (status) status.textContent = '加载专辑…';
  if (typeof window.showPage === 'function') window.showPage('m-album');
  highlightTab(origin);

  try {
    const d = await api('/' + encodeURIComponent(provider) + '/album?id=' + encodeURIComponent(id));
    st.album = d.album || null;
    st.albumItems = d.items || [];
    if (!st.album) { if (status) status.textContent = '没有拿到专辑信息'; return; }
    renderAlbumHead(st.album, st.albumItems.length);
    if (status) status.textContent = `共 ${st.albumItems.length} 首`;
    if (list) {
      list.innerHTML = st.albumItems.length
        ? st.albumItems.map((s, i) => songRow(s, i, 'data-detail-play')).join('')
        : '<div class="empty">这张专辑没有曲目</div>';
    }
  } catch (e) {
    if (status) status.textContent = '专辑加载失败：' + e.message;
  }
}

/* ── 事件 ───────────────────────────────────────────────────────────── */
function onClick(ev) {
  /* 点一级页签 = 彻底离开子页，返回栈清空。
   * 不清的话「详情 → 点「搜索」页签 → 再点返回」会莫名其妙回到详情页。 */
  if (ev.target.closest('#mod-music .module-nav-inline [data-page]')) {
    st.stack.length = 0;
    return;
  }
  const t = ev.target.closest('[data-song-open],[data-album-open],[data-csort],[data-detail-play]');
  if (!t) return;

  if (t.hasAttribute('data-detail-play')) {
    // 阻止冒泡：本按钮的父级 .m-song 也带 data-song-open，放过去会「播完立刻跳详情页」
    ev.stopPropagation();
    const song = findSong(t.dataset.detailPlay);
    if (song) window.YRMusicPlayer.play(song, queueFor(song.id));
    return;
  }
  if (t.hasAttribute('data-album-open')) {
    const aid = t.dataset.albumOpen;
    if (aid && aid !== '0') openAlbum(aid, currentPage(), (st.song && st.song.provider) || '');
    return;
  }
  if (t.hasAttribute('data-csort')) {
    const s = t.dataset.csort;
    if (s === st.csort) return;
    st.csort = s;
    updateCommentTabs();
    loadComments(true);
    return;
  }
  if (t.hasAttribute('data-song-open')) {
    /* 点在「播放」按钮上时不跳详情：那个按钮由 music-ui 的委托处理播放，
     * 这里放行会变成「点了播放，页面却翻到详情」。*/
    if (ev.target.closest('[data-play]')) return;
    const song = findSong(t.dataset.songOpen);
    if (song) openSong(song, currentPage());
  }
}

function bind() {
  const mod = document.getElementById('mod-music');
  if (!mod) return;
  mod.addEventListener('click', onClick);
  const more = $('m-comment-more');
  if (more) more.addEventListener('click', () => loadComments(false));
  const ab = $('m-album-back');
  if (ab) ab.addEventListener('click', back);
  const sb = $('m-song-back');
  if (sb) sb.addEventListener('click', back);
}

bind();

Object.defineProperty(window, 'YRMusicDetail', {
  configurable: true, enumerable: true,
  get: () => ({ openSong, openAlbum, back, state: st }),
});
})();
