/* 源阅 · 音乐模块界面：搜索 / 我的音乐 / 平台账号 三个页的渲染与事件
 *
 * 约定：
 *   · 页切换不在这里做（页签带 data-page，走 app.js 的全局委托 + shell.js 切模块）
 *   · 所有来自平台的字符串一律 escapeHtml/escapeAttr 后再拼 HTML（书名/歌名/昵称都是不可信输入）
 *   · 「能不能播」只问 YRMusicPlayer.play()，它返回 false 就不再往下走 ——
 *     UI 层不允许自己用 fee 猜，否则会出现「列表说能播、点了没反应」
 */
(function () {
'use strict';

const M = window.YRMusic;
if (!M) return;
const { state, api, fmtDuration, feeLabel, escapeHtml, escapeAttr, songRow, splitKey, mergeSongs } = M;

const $ = (id) => document.getElementById(id);
const PL = () => window.YRMusicPlayer;

/* 每个平台的二维码轮询定时器（重复点「扫码登录」不能起两个定时器，否则会互相抢着写登录态） */
const qrTimers = Object.create(null);

function labelOf(pid) {
  const pr = state.providers.find(x => x.id === pid);
  return pr ? pr.label : pid;
}

/* ── 平台状态 ─────────────────────────────────────────────────────────── */
async function loadProviders() {
  try {
    const d = await api('/providers');
    state.providers = d.providers || [];
    state.actor = d.actor || null;
    state.account = {};
    state.providers.forEach(pr => { state.account[pr.id] = pr; });
    if (!state.providers.some(x => x.id === state.provider) && state.providers[0]) {
      state.provider = state.providers[0].id;
    }
    renderProviders();
    renderAccounts();
    /* 名册到齐后才知道当前平台支不支持多档音质（QQ/酷狗只给 128k），
     * 所以这里补一次重画；否则胶囊会按「默认支持」先显示出来。 */
    if (window.YRQuality) window.YRQuality.paint();
    return true;
  } catch (e) {
    const st = $('m-search-status');
    if (st) st.textContent = '无法读取音乐平台状态：' + e.message + '（音乐功能需要先登录源阅账号）';
    return false;
  }
}

/* 这三个不是「切换应用」的按钮，只是说明「以下平台会被一起搜」。
 * 用户要的是一个搜索框搜全部，所以它们不可点、也不参与任何状态。 */
function renderProviders() {
  const box = $('m-search-providers');
  if (!box) return;
  box.innerHTML = state.providers.length
    ? state.providers.map(pr =>
      `<span class="m-plat-chip${pr.loggedIn ? ' on' : ''}" title="${escapeAttr(pr.label + (pr.loggedIn ? '（已登录）' : '（未登录，部分内容不可用）'))}">${escapeHtml(pr.label)}</span>`
    ).join('')
    : '<span class="hint">没有可用的音乐平台</span>';
}

/* ── 按平台分区的渲染骨架 ──────────────────────────────────────────────
 * 每一区 = 平台名 + 一行元信息（条数 / 未登录 / 出错原因）+ 内容。
 * 某一家失败时**只影响它自己那一区**，这是「一次搜全部」能用的前提。 */
function groupSection(g, body) {
  const meta = [];
  /* 翻页请求在飞：只报这一区的状态，别的区照常可读 —— 这是分区渲染的好处。 */
  if (g.busy) meta.push('加载中…');
  if (g.error) meta.push('出错：' + g.error);
  if (g.notice) meta.push(g.notice);
  if (g.needLogin) meta.push('未登录');
  if (!meta.length) meta.push((g.total || (g.items || []).length) + ' 项');
  return `<section class="m-group" data-mgroup="${escapeAttr(g.provider)}">
    <h3 class="m-group-head"><span>${escapeHtml(g.label || g.provider)}</span><em>${escapeHtml(meta.join(' · '))}</em></h3>
    ${body}
  </section>`;
}

function groupEmpty(g, fallback) {
  const why = g.error || g.notice || (g.needLogin ? '该平台未登录，登录后才有内容' : fallback);
  return `<div class="empty m-group-empty">${escapeHtml(why)}</div>`;
}

function songsBody(g, fallback) {
  const items = g.items || [];
  if (!items.length) return groupEmpty(g, fallback);
  /* 序号要接上前面几页（第 2 页从 11 起）。翻页后仍从 1 数会让人以为翻页没生效。 */
  const base = ((state.searchPage[g.provider] || 1) - 1) * state.searchPageSize;
  /* 用箭头函数而不是 `items.map(songRow)`：后者会把整个数组当第三个参数传进去（踩过）。 */
  return items.map((x, i) => songRow(x, base + i)).join('');
}

/* 页码窗口：首尾 + 当前±1，中间用省略号。总页数可能上千（网易云搜「的歌」能上万条），
 * 全铺出来会把分页条撑成一堵墙。 */
function pageWindow(cur, pages) {
  const want = new Set([1, pages, cur, cur - 1, cur + 1]);
  if (cur <= 3) [2, 3, 4].forEach(p => want.add(p));
  if (cur >= pages - 2) [pages - 1, pages - 2, pages - 3].forEach(p => want.add(p));
  const arr = [...want].filter(p => p >= 1 && p <= pages).sort((a, b) => a - b);
  const out = [];
  arr.forEach((p, i) => {
    if (i && p - arr[i - 1] > 1) out.push('…');
    out.push(p);
  });
  return out;
}

function pagerHtml(g) {
  const total = Number(g.total) || 0;
  const size = state.searchPageSize;
  const pages = Math.ceil(total / size);
  /* 只有 1 页就不画分页条：一条永远只有「1」的分页，比没有更让人困惑。
   * 也不用「加载更多」：三家 total 是已知的，能算页数就该给页码，用户可以直接跳末页。 */
  if (pages <= 1) return '';
  const cur = Math.min(Math.max(state.searchPage[g.provider] || 1, 1), pages);
  const from = (cur - 1) * size + 1;
  /* 上界按**实际渲染条数**算，再夹到 total：平台偶尔会在 total 声称 300 时只回 8 条，
   * 直接写 `cur*size` 会出现「第 1–10 条」而下面只有 8 行。 */
  const got = (g.items || []).length || size;
  const to = Math.min((cur - 1) * size + got, total);
  const pid = escapeAttr(g.provider);
  const btn = (p, label, extra) => `<button type="button" class="m-pager-btn${extra || ''}"
    data-mprov="${pid}" data-mpage="${p}"${g.busy ? ' disabled' : ''}>${label}</button>`;
  const nums = pageWindow(cur, pages).map(p => (p === '…'
    ? '<span class="m-pager-gap">…</span>'
    : btn(p, String(p), p === cur ? ' active' : ''))).join('');
  return `<nav class="m-pager" aria-label="${escapeAttr(g.label || g.provider)}搜索结果分页">
    <button type="button" class="m-pager-btn nav" data-mprov="${pid}" data-mpage="${cur - 1}"
      ${cur <= 1 || g.busy ? 'disabled' : ''} aria-label="上一页">‹</button>
    ${nums}
    <button type="button" class="m-pager-btn nav" data-mprov="${pid}" data-mpage="${cur + 1}"
      ${cur >= pages || g.busy ? 'disabled' : ''} aria-label="下一页">›</button>
    <span class="m-pager-info">第 ${from}–${to} 条 · 共 ${total} 条 · ${cur}/${pages} 页</span>
  </nav>`;
}

/* 只重取**一个平台**的一页。
 * 为什么不重跑 search-all：三家一起打会重置其它区的页码，而且 QQ/酷狗在限流下会连累
 * 本来正常的一区变空 —— 翻页应该是「只有这一区在动」。 */
async function gotoPage(pid, page) {
  const g = (state.searchGroups || []).find(x => x.provider === pid);
  if (!g || g.busy || !state.searchKeyword) return;
  const size = state.searchPageSize;
  const total = Number(g.total) || 0;
  const pages = Math.max(Math.ceil(total / size), 1);
  const target = Math.min(Math.max(Number(page) || 1, 1), pages);
  if (target === (state.searchPage[pid] || 1)) return;
  const prev = state.searchPage[pid] || 1;
  g.busy = true;
  renderResults();
  try {
    const d = await api('/' + pid + '/search?q=' + encodeURIComponent(state.searchKeyword) +
      '&type=' + state.searchType + '&limit=' + size + '&offset=' + ((target - 1) * size));
    g.items = d.items || [];
    if (Number(d.total)) g.total = Number(d.total);
    g.notice = d.notice || '';
    g.error = '';
    state.searchPage[pid] = target;
  } catch (e) {
    /* 失败就停在原页：页码跳到新页但内容还是旧的，是「翻页没生效」里最难查的一种假象。 */
    state.searchPage[pid] = prev;
    g.error = '翻页失败：' + e.message;
  }
  g.busy = false;
  /* 摊平表必须跟着换：详情页 findSong 从 searchItems 里找歌，
   * 不同步的话「翻到第 2 页点某首」会找不到曲目、点了没反应。 */
  state.searchItems = mergeSongs(state.searchGroups);
  if (state.searchType === 'song') state.queueSource = state.searchItems;
  renderResults();
  scrollToGroup(pid);
}

/* 翻页后把该区滚到视口顶部：不滚的话在长列表里点完「下一页」，
 * 视口还停在旧位置，看起来像「什么都没变」。 */
function scrollToGroup(pid) {
  const box = document.querySelector(`#m-search-results [data-mgroup="${pid}"]`);
  if (!box || typeof box.scrollIntoView !== 'function') return;
  const head = box.getBoundingClientRect().top;
  if (head >= 0 && head < 120) return; // 已经贴顶，不必动
  box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function playlistsBody(g, fallback) {
  const items = g.items || [];
  if (!items.length) return groupEmpty(g, fallback);
  return '<div class="m-grid">' + items.map(x =>
    card(x.cover, x.name, `${x.trackCount || 0} 首${x.creator ? ' · ' + x.creator : ''}`, `data-playlist="${escapeAttr(g.provider + '|' + x.id)}"`)
  ).join('') + '</div>';
}

/* ── 搜索 ─────────────────────────────────────────────────────────────── */
async function doSearch() {
  const input = $('m-search-input');
  const status = $('m-search-status');
  const kw = (input && input.value || '').trim();
  if (!kw) { status.textContent = '请输入关键词'; return; }
  state.searchKeyword = kw;
  /* 新搜索一律从第 1 页开始：留着上一次的页码会让「新关键词直接跳到第 4 页」，
   * 而那页可能根本不存在（total 变小 ⇒ 空白区，看起来像「搜不到」）。 */
  state.searchPage = {};
  status.textContent = '三家一起搜…';
  $('m-search-results').innerHTML = '';
  try {
    const d = await api('/search-all?q=' + encodeURIComponent(kw) + '&type=' + state.searchType +
      '&limit=' + state.searchPageSize);
    state.searchGroups = d.groups || [];
    state.searchItems = mergeSongs(state.searchGroups);
    if (state.searchType === 'song') state.queueSource = state.searchItems;
    /* 总数取各家的 total 之和，不是当页条数之和 —— 后者会写成「共 30 条」而其实有几千条。 */
    const hit = state.searchGroups.reduce((n, g) => n + (Number(g.total) || (g.items || []).length), 0);
    status.textContent = hit ? `共 ${hit} 条，按平台分区显示（每区每页 ${state.searchPageSize} 条）` : '三家都没有搜到';
    renderResults();
  } catch (e) {
    state.searchGroups = [];
    state.searchItems = [];
    status.textContent = '搜索失败：' + e.message;
    renderResults();
  }
}

/* 单曲行的渲染统一在 music-core.js 的 songRow() —— 搜索结果、歌单、专辑曲目共用一份。
 * 这里只管「点播放」（data-play）；详情页与专辑页有自己的委托（data-detail-play），互不抢。 */
function card(cover, title, sub, attrs) {
  return `<button type="button" class="m-card" ${attrs}>
    <div class="m-card-cover">${cover ? `<img src="${escapeAttr(cover)}" alt="" loading="lazy" />` : '无封面'}</div>
    <div class="m-card-body"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(sub || '')}</span></div>
  </button>`;
}

function renderResults() {
  const box = $('m-search-results');
  if (!box) return;
  const groups = state.searchGroups || [];
  if (!groups.length) {
    box.innerHTML = state.searchKeyword ? '<div class="empty">没有结果</div>' : '';
    return;
  }
  box.innerHTML = groups.map((g) => {
    let body;
    if (state.searchType === 'song') body = songsBody(g, '没有结果');
    else if (state.searchType === 'playlist') body = playlistsBody(g, '没有结果');
    else {
      const items = g.items || [];
      body = items.length
        ? '<div class="m-grid">' + items.map(x =>
          card(x.cover, x.name, `${x.albumSize || 0} 张专辑`, `data-artist="${escapeAttr(x.name)}"`)
        ).join('') + '</div>'
        : groupEmpty(g, '没有结果');
    }
    return groupSection(g, body + pagerHtml(g));
  }).join('');
}

/* ── 推荐歌单 ─────────────────────────────────────────────────────────
 * 不要求登录（匿名也有通用推荐），所以这里刻意**不弹「请先登录」**：
 * 拿不到就如实说拿不到，别把「没登录」当成「没推荐」。
 * 与「我的歌单」共用 card()/data-playlist —— 点卡片的落点完全一致，
 * 用户不需要学两套。 */
async function loadRecommend() {
  const status = $('m-explore-status');
  const box = $('m-explore-list');
  if (!box) return;
  status.textContent = '加载推荐（三家一起）…';
  try {
    const d = await api('/recommend-all?limit=12');
    state.recommendGroups = d.groups || [];
    const hit = state.recommendGroups.reduce((n, g) => n + ((g.items || []).length), 0);
    status.textContent = hit ? `${hit} 个推荐歌单，按平台分区显示` : '暂时没有推荐';
    box.innerHTML = state.recommendGroups.map(g => groupSection(g, playlistsBody(g, '暂时没有推荐'))).join('');
  } catch (e) {
    status.textContent = '加载推荐失败：' + e.message;
  }
}

/* ── 我的音乐 ─────────────────────────────────────────────────────────── */
async function loadLibrary() {
  const status = $('m-library-status');
  const box = $('m-library-list');
  if (!box) return;
  box.innerHTML = '';
  if (state.libTab === 'playlist' && state.playlistId) {
    return openPlaylist(state.playlistProvider, state.playlistId, state.playlistName);
  }
  const isLikes = state.libTab === 'likes';
  status.textContent = '加载中…';
  try {
    const d = await api('/library-all?what=' + (isLikes ? 'likes' : 'playlists'));
    state.libGroups = d.groups || [];
    state.libItems = mergeSongs(state.libGroups);
    if (isLikes) state.queueSource = state.libItems;
    const hit = state.libGroups.reduce((n, g) => n + ((g.items || []).length), 0);
    status.textContent = (isLikes ? '我喜欢的音乐' : '我的歌单') + `：${hit} 项，按平台分区显示`;
    box.innerHTML = state.libGroups.map(g => groupSection(
      g,
      isLikes ? songsBody(g, '还没有喜欢的歌曲') : playlistsBody(g, '这个账号下没有歌单')
    )).join('');
  } catch (e) {
    status.textContent = '加载失败：' + e.message;
  }
}

async function openPlaylist(pid, id, name) {
  const status = $('m-library-status');
  const box = $('m-library-list');
  status.textContent = '加载歌单…';
  try {
    const d = await api('/' + encodeURIComponent(pid) + '/playlist?id=' + encodeURIComponent(id));
    state.libTab = 'playlist';
    state.playlistId = id;
    state.playlistProvider = pid;
    state.playlistName = (d.playlist && d.playlist.name) || name || '';
    state.queueSource = d.items || [];
    status.innerHTML = `歌单：${escapeHtml(state.playlistName)} · ${escapeHtml(labelOf(pid))} · 共 ${(d.items || []).length} 首
      <button type="button" class="link-go" data-back-lib="1">返回我的歌单</button>`;
    box.innerHTML = state.queueSource.length ? state.queueSource.map(songRow).join('') : '<div class="empty">这个歌单是空的</div>';
  } catch (e) {
    status.textContent = '打开歌单失败：' + e.message;
  }
}

/* ── 平台账号 / 扫码登录 ──────────────────────────────────────────────── */
/* 手动填 Cookie 的表单。**扫码只有几十秒窗口**（`ptqrshow` 的码 29~130 秒就废，
 * 而「扫码 → 手机确认 → 拿 code → 换 qm_keyst」整串必须落在窗口内），
 * 服务端环境下几乎不可能稳定完成 ⇒ 给一条确定性路径：从浏览器复制 Cookie 粘进来。 */
function cookieForm(pid) {
  const key = pid === 'qq' ? 'qm_keyst' : 'MUSIC_U';
  const site = pid === 'qq' ? 'y.qq.com' : 'music.163.com';
  return `<div class="m-cookie" hidden>
    <textarea class="m-cookie-input" rows="3" placeholder="粘贴 ${escapeAttr(labelOf(pid))} 的 Cookie 整串"></textarea>
    <div class="m-cookie-actions">
      <button type="button" class="primary" data-cookie-save="${escapeAttr(pid)}">保存并验证</button>
      <button type="button" class="secondary" data-cookie-cancel="${escapeAttr(pid)}">取消</button>
    </div>
    <div class="m-cookie-tip">在浏览器打开 <code>${site}</code> 并登录 → F12 → Application → Cookies → 选中该站点 → 复制整串（必须含 <code>${key}</code>）。<br>
    凭据只保存在服务端并加密存储，浏览器拿不到明文。</div>
  </div>`;
}

function renderAccounts() {
  const box = $('m-account-list');
  if (!box) return;
  if (!state.providers.length) { box.innerHTML = '<div class="empty">没有可用的音乐平台</div>'; return; }
  box.innerHTML = state.providers.map(pr => {
    const on = !!pr.loggedIn;
    return `<div class="m-acct" data-acct="${escapeAttr(pr.id)}">
      <div class="m-acct-head">
        <strong>${escapeHtml(pr.label)}</strong>
        <span class="m-acct-state ${on ? 'on' : ''}">${on ? '已登录' + (pr.nickname ? '：' + escapeHtml(pr.nickname) : '') : '未登录'}</span>
      </div>
      <div class="m-acct-actions">
        ${on
          ? `<button type="button" class="secondary" data-logout="${escapeAttr(pr.id)}">退出登录</button>`
          : `<button type="button" class="primary" data-browser-login="${escapeAttr(pr.id)}">浏览器一键登录</button>
             <button type="button" class="secondary" data-login="${escapeAttr(pr.id)}">扫码登录</button>
             <button type="button" class="secondary" data-cookie-open="${escapeAttr(pr.id)}">手动填 Cookie</button>`}
      </div>
      <div class="m-acct-note" hidden></div>
      <div class="m-qr" hidden></div>
      ${on ? '' : cookieForm(pr.id)}
    </div>`;
  }).join('');
}

/* 二维码有两种来源：
 *   ① 平台给的是「要编码的内容」（网易云）→ 本地用 qrcode-generator 画 SVG，跟着主题变量走；
 *   ② 平台直接给一张图（QQ 音乐）→ 只能用 <img>，data URI 自带底色，深色主题下要加白底内衬。
 * 判据就是响应里有没有 `image`，不去按平台名分叉。 */
function qrSvg(text) {
  try {
    if (typeof qrcode !== 'function') return '<span>二维码库未加载</span>';
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  } catch (e) {
    return '<span>二维码生成失败</span>';
  }
}

function qrMarkup(q) {
  if (q && q.image) {
    return `<img class="m-qr-img" src="${escapeAttr(q.image)}" alt="登录二维码" />`;
  }
  return qrSvg(q && q.url);
}

/* 停掉某平台的二维码轮询。抽成函数是因为**起新码之前必须先停旧的**：
 * 早先是「新码请求成功后才清定时器」，于是刷新时如果新码生成失败，
 * 旧定时器会继续拿**旧 key** 轮询，把「生成失败」的提示覆盖成「已扫码，请确认…」，
 * 用户看到的是提示乱跳、扫新码毫无反应。 */
function stopQr(pid) {
  if (!qrTimers[pid]) return;
  clearInterval(qrTimers[pid]);
  delete qrTimers[pid];
}

/* 「刷新二维码」按钮。🔴 **必须放在 `.m-qr-tip` 之外**：过期/已扫码这些状态是直接写
 * `tip.textContent` 的（整段文本替换），按钮若放在 tip 里会被一起抹掉 ——
 * 而那恰恰是最需要它的时刻（二维码过期后用户唯一想做的就是换一张）。 */
function refreshBtn(pid) {
  return `<div class="m-qr-actions"><button type="button" class="secondary" data-qr-refresh="${escapeAttr(pid)}">刷新二维码</button></div>`;
}

/* 二维码过期：**先自动换一张**，连续换两次仍过期才交回用户手动点。
 *
 * 为什么必须自动：QQ 的这个码实测**只有约 106 秒**（2026-10-18 计时：0s 生成 → 106s 回 67）。
 * 等用户看清、掏手机、对准，很容易就已经过期；只给一个「请点刷新」的提示等于把失败丢回给用户。
 * 连续 2 次上限是为了防死循环 —— 平台整体异常时不该无限请求。
 */
function expireQr(pid, box, autoLeft) {
  stopQr(pid);
  const tip = box.querySelector('.m-qr-tip');
  if (autoLeft > 0) {
    if (tip) tip.textContent = '二维码已过期，正在换一张…';
    setTimeout(() => startQr(pid, box, autoLeft - 1), 600);
    return;
  }
  if (tip) tip.textContent = '二维码已过期，点「刷新二维码」换一张。';
}

/* 扫码要用**哪个 App**，按平台区分 —— 这不是文案口味问题，弄错就扫不上：
 *   · QQ 音乐：走的是 **QQ 互联** 的登录（ptqrshow appid=716027609 / pt_3rd_aid=100497308），
 *     二维码只能被**手机 QQ** 识别确认。用 QQ 音乐 App 扫只会打开一个网页，不会出现「确认登录」，
 *     于是服务端永远停在 `802 已扫码待确认`（2026-10-18 实测踩到）。
 *     QQ 音乐 App 本身并没有「扫码登录网页版」这个入口。
 *   · 网易云：自家二维码，用网易云音乐 App。
 *   · 酷狗：这版扫码未接（只有搜索/播放）。 */
function scanAppOf(pid) {
  if (pid === 'qq') return '手机 QQ';
  if (pid === 'kugou') return '酷狗音乐 App';
  return '网易云音乐';
}

async function startQr(pid, box, autoLeft) {
  const left = typeof autoLeft === 'number' ? autoLeft : 2;
  box.hidden = false;
  stopQr(pid);
  box.innerHTML = '<div class="m-qr-box">生成中…</div><div class="m-qr-side"><div class="m-qr-tip">正在向平台申请登录二维码…</div></div>';
  let q;
  try {
    q = await api('/' + encodeURIComponent(pid) + '/login/qr');
  } catch (e) {
    /* 失败也要留刷新按钮：否则网络抖一下就只剩一句红字，用户只能去点上面的「扫码登录」。 */
    box.innerHTML = '<div class="m-qr-side"><div class="m-qr-tip">生成二维码失败：' + escapeHtml(e.message) + '</div>' + refreshBtn(pid) + '</div>';
    return;
  }
  box.innerHTML = `<div class="m-qr-box">${qrMarkup(q)}</div>
    <div class="m-qr-side">
      <div class="m-qr-tip">用「${escapeHtml(scanAppOf(pid))}」扫码，并在${pid === 'qq' ? ' QQ 里' : ' App 内'}点「确认登录」。<br>
      二维码约 100 秒有效（过期会自动换一张）；登录凭据只保存在服务端并加密存储，浏览器拿不到。</div>
      ${refreshBtn(pid)}
    </div>`;

  let ticks = 0;
  /* 🔴 `scanned`：一旦平台回「已扫码待确认」，**绝不能再因为码超时而换码**。
   * 实测（2026-10-18）：扫码后状态是 802，用户正在手机上看确认框；
   * 而码本身约 106 秒失效 —— 旧逻辑此时会自动换一张，用户随后点的「确认」
   * 落在一张已经作废的码上，结果是「扫了、点了、还是登不上，还提示过期」。
   * 这条比「过期自动换码」更重要：确认窗口要留给用户，而不是替他换掉。 */
  let scanned = false;
  qrTimers[pid] = setInterval(async () => {
    ticks++;
    /* 🔴 提前换码（80 秒），**不要等平台报失效**。
     * 实测这个码在 106 秒回「已失效」；等它报错再换，用户很可能正好在 100 秒左右去扫，
     * 手机 QQ 直接显示「二维码已失效」—— 看起来像「刚打开就过期」。
     * 80 秒换一张，保证屏幕上那**至少还有 26 秒**余量。 */
    if (!scanned && ticks > 40) { expireQr(pid, box, left); return; }
    let r;
    try {
      r = await api('/' + encodeURIComponent(pid) + '/login/qr/check?key=' + encodeURIComponent(q.key));
    } catch { return; } // 单次轮询失败不中断（网络抖动很常见）
    const tip = box.querySelector('.m-qr-tip');
    if (r.code === 802) {
      scanned = true;
      /* 这里的文案是 textContent（纯文本），不能写 markdown 星号，否则页面上会原样显示 `**`。 */
      if (tip) tip.textContent = pid === 'qq'
        ? '已扫码。现在回到手机 QQ，在弹出的页面上点「确认登录」——只扫码不点确认不算登录。'
        : '已扫码，请在' + scanAppOf(pid) + '里点「确认登录」——只扫码不点确认不算登录。';
    }
    if (r.code === 800) {
      /* 已扫码但直到失效都没等到确认：这是**用户没点确认**，不是码的问题 ——
       * 文案必须说清，否则他会以为是二维码坏了，反复重扫同一件事。 */
      if (scanned) {
        stopQr(pid);
        if (tip) tip.textContent = '已扫码，但没在手机上点「确认登录」，码已失效 —— 点「刷新二维码」重来一次。';
        return;
      }
      expireQr(pid, box, left);
      return;
    }
    if (r.code === 803) {
      stopQr(pid);
      if (!r.loggedIn) {
        /* 803 但没拿到凭据（平台偶发）：二维码本身可能还有效，但继续轮询也只会得到同一个结果，
         * 停掉并提示刷新 —— 用户点一下就能拿新码，比盯着一个坏码等 5 分钟强。 */
        if (tip) tip.textContent = (r.message || '登录未完成') + '，点「刷新二维码」换一张。';
        return;
      }
      box.innerHTML = '<div class="m-qr-tip">登录成功' + (r.account && r.account.nickname ? '：' + escapeHtml(r.account.nickname) : '') + '，正在刷新…</div>';
      await loadProviders();
      state.libTab = 'playlists';
      state.playlistId = null;
      await loadLibrary();
    }
  }, 2000);
}

/* 浏览器内登录（2026-10-19 新增）：后端会在**这台电脑上**弹出一个浏览器窗口打开平台网页版，
 * 本机 QQ 已登录时网页里直接就有「一键登录」，点一下就完成（不用扫码、不用担心二维码过期）。
 * 🔴 这是一个**长请求**（后端最多等 3 分钟），所以不能用 api() —— 它带 30 秒 AbortSignal，
 *    会把正常等待中的登录判成失败（表现是"点了没反应，30 秒后报错"）。 */
async function loginViaBrowser(pid, btn) {
  const acct = btn.closest('.m-acct');
  const note = acct && acct.querySelector('.m-acct-note');
  const show = (msg, bad) => {
    if (!note) return;
    note.hidden = false;
    note.textContent = msg;
    note.classList.toggle('bad', !!bad);
  };
  show('已打开浏览器窗口：请在弹出的窗口里点「' + (pid === 'qq' ? '一键登录' : '登录') + '」，成功后窗口会自动关闭…');
  btn.disabled = true;
  try {
    /* 这个请求最长要等 3 分钟（用户在浏览器窗口里操作），所以**不能**走 core 的
     * api() —— 它的 30 秒 AbortSignal 会中途掐断，表现成"点了没反应"。 */
    let res;
    try {
      res = await fetch('/api/music/' + encodeURIComponent(pid) + '/login/browser', { method: 'POST' });
    } catch {
      /* 网络层失败＝服务没在跑（窗口关了/被关了）。说清楚，别让用户猜 "Failed to fetch"。 */
      show('连不上本机服务（localhost:4173）——「启动源阅.bat」的窗口关掉就等于停了服务，请重新双击它再试', true);
      btn.disabled = false;
      return;
    }
    let d = null;
    try { d = await res.json(); } catch { /* 非 JSON：按状态码兜底 */ }
    if (!res.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + res.status));
    show('登录成功' + (d.account && d.account.nickname ? '：' + d.account.nickname : '') + '，正在刷新…');
    await loadProviders();
  } catch (e) {
    show('失败：' + e.message, true);
    btn.disabled = false;
  }
}

/* 保存手动粘贴的 Cookie。校验在服务端做（关键键 + account() 真实身份），
 * 这里只负责把失败原因原样显示 —— 那句原因决定了用户是"复制漏了"还是"cookie 过期了"。 */
async function saveCookie(pid, btn) {
  const wrap = btn.closest('.m-cookie');
  const input = wrap && wrap.querySelector('.m-cookie-input');
  const tip = wrap && wrap.querySelector('.m-cookie-tip');
  const cookie = ((input && input.value) || '').trim();
  if (!cookie) { if (tip) tip.textContent = '请先粘贴 Cookie'; return; }
  btn.disabled = true;
  try {
    const r = await api('/' + encodeURIComponent(pid) + '/login/cookie', { method: 'POST', body: { cookie } });
    if (tip) tip.textContent = '保存成功' + (r.account && r.account.nickname ? '：' + r.account.nickname : '') + '，正在刷新…';
    await loadProviders();
  } catch (e) {
    if (tip) tip.textContent = '保存失败：' + e.message;
    btn.disabled = false;
  }
}

async function logout(pid) {
  try {
    await api('/' + encodeURIComponent(pid) + '/logout', { method: 'POST' });
  } catch (e) {
    alert('退出登录失败：' + e.message);
    return;
  }
  state.libItems = [];
  state.queueSource = [];
  await loadProviders();
  const box = $('m-library-list');
  if (box) box.innerHTML = '';
  const st = $('m-library-status');
  if (st) st.textContent = '已退出登录。';
}

/* ── 事件 ─────────────────────────────────────────────────────────────── */
function onClick(ev) {
  /* 页签点击：切页由 app.js 的全局委托负责（它在 document 上，比这里晚触发、
   * 而我们没有 stopPropagation），这里只补「进页要拉数据」这件事。
   * ⚠️ 不做这一步的后果实测过：点「我的音乐」进去是一片空白，要再点一次「刷新」才出内容
   *    —— 空白看起来像「这个账号没有歌单」，用户不会想到去点刷新。 */
  const navBtn = ev.target.closest('#mod-music .module-nav-inline [data-page]');
  if (navBtn) onNav(navBtn.dataset.page);

  const t = ev.target.closest('[data-mtype],[data-mlib],[data-play],[data-playlist],[data-artist],[data-mpage],[data-login],[data-logout],[data-back-lib],[data-qr-refresh],[data-cookie-open],[data-cookie-save],[data-cookie-cancel],[data-browser-login]');
  if (!t) return;

  /* 分页：`data-mprov` 指明是哪一区，`data-mpage` 是目标页。
   * 必须带上 provider —— 三家 total 不同，页码只在各自区内有意义。 */
  if (t.hasAttribute('data-mpage')) {
    const p = Number(t.dataset.mpage);
    if (Number.isFinite(p)) gotoPage(t.dataset.mprov, p);
    return;
  }

  if (t.hasAttribute('data-back-lib')) {
    state.libTab = 'playlists';
    state.playlistId = null;
    state.playlistProvider = null;
    loadLibrary();
    return;
  }
  if (t.dataset.mtype) {
    if (t.dataset.mtype === state.searchType) return;
    state.searchType = t.dataset.mtype;
    document.querySelectorAll('#m-search-tabs [data-mtype]').forEach(b => b.classList.toggle('active', b.dataset.mtype === state.searchType));
    if (state.searchKeyword) doSearch();
    return;
  }
  if (t.dataset.mlib) {
    if (t.dataset.mlib === state.libTab) return;
    state.libTab = t.dataset.mlib;
    state.playlistId = null;
    document.querySelectorAll('#m-library-tabs [data-mlib]').forEach(b => b.classList.toggle('active', b.dataset.mlib === state.libTab));
    loadLibrary();
    return;
  }
  if (t.dataset.play) {
    const k = splitKey(t.dataset.play);
    const q = state.queueSource || [];
    /* 必须同时比 provider 与 id：三家 id 会撞车，只比 id 会「点 A 播 B」。 */
    const song = q.find(x => String(x.id) === String(k.id) && (!k.provider || x.provider === k.provider));
    if (!song) return;
    PL().play(song, q);
    return;
  }
  if (t.dataset.playlist) {
    const k = splitKey(t.dataset.playlist);
    if (!k.provider) return;
    // 歌单 → 直接切到「我的音乐」页看（复用同一个列表容器，避免再写一套渲染）
    state.libTab = 'playlist';
    document.querySelectorAll('#m-library-tabs [data-mlib]').forEach(b => b.classList.remove('active'));
    if (typeof window.showPage === 'function') window.showPage('m-library');
    openPlaylist(k.provider, k.id, '');
    return;
  }
  if (t.dataset.artist) {
    state.searchType = 'song';
    document.querySelectorAll('#m-search-tabs [data-mtype]').forEach(b => b.classList.toggle('active', b.dataset.mtype === 'song'));
    const input = $('m-search-input');
    if (input) input.value = t.dataset.artist;
    doSearch();
    return;
  }
  /* 「扫码登录」与「刷新二维码」是同一个动作（起一张新码），只是入口不同：
   * startQr 会先停掉旧的轮询，所以重复点、或点完再点刷新，都不会出现两个定时器抢写登录态。 */
  const qrPid = t.dataset.login || t.dataset.qrRefresh;
  if (qrPid) {
    const acct = t.closest('.m-acct');
    const box = acct && acct.querySelector('.m-qr');
    if (box) startQr(qrPid, box);
    return;
  }
  if (t.dataset.browserLogin) { loginViaBrowser(t.dataset.browserLogin, t); return; }
  if (t.dataset.cookieOpen) {
    const acct = t.closest('.m-acct');
    const f = acct && acct.querySelector('.m-cookie');
    if (f) {
      f.hidden = !f.hidden;
      const ta = f.querySelector('.m-cookie-input');
      if (!f.hidden && ta) ta.focus();
    }
    return;
  }
  if (t.dataset.cookieCancel) {
    const acct = t.closest('.m-acct');
    const f = acct && acct.querySelector('.m-cookie');
    if (f) f.hidden = true;
    return;
  }
  if (t.dataset.cookieSave) { saveCookie(t.dataset.cookieSave, t); return; }

  if (t.dataset.logout) {
    logout(t.dataset.logout);
  }
}

/* 进页时按需拉数据。刻意**不缓存渲染结果**：平台侧歌单随时会变，
 * 用户点进来就该看到最新的（代价是每次进页一次请求，可接受）。 */
function onNav(page) {
  if (page === 'm-explore') {
    /* 只在「没数据」时拉：每次点页签都重拉会让人以为自己放在那儿的推荐被换了。 */
    if (!state.recommendGroups.length) loadRecommend();
  }
  if (page === 'm-library') {
    // 停在某个歌单详情里时，点页签回到「我的歌单」列表而不是加载一个空列表
    if (state.libTab === 'playlist' && state.playlistId) {
      state.libTab = 'playlists';
      state.playlistId = null;
      document.querySelectorAll('#m-library-tabs [data-mlib]').forEach(b => b.classList.toggle('active', b.dataset.mlib === 'playlists'));
    }
    loadLibrary();
  }
  if (page === 'm-account') loadProviders();
}

function boot() {
  const mod = document.getElementById('mod-music');
  if (!mod) return;
  mod.addEventListener('click', onClick);
  const btn = $('m-search-btn'); if (btn) btn.addEventListener('click', doSearch);
  const input = $('m-search-input');
  if (input) input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
  const refresh = $('m-library-refresh'); if (refresh) refresh.addEventListener('click', loadLibrary);
  /* 「换一批」：推荐按 identity 算，同样的请求会回不同的组合；重拉一次就当换一批。
   * 不做「过滤已显示的」那种「假换批」—— 那会让列表越来越少。 */
  const recRefresh = $('m-explore-refresh'); if (recRefresh) recRefresh.addEventListener('click', loadRecommend);

  if (window.YRMusicPlayer) window.YRMusicPlayer.bind();
  loadProviders();
}

boot();
})();
