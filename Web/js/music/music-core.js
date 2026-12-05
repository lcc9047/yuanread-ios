/* 源阅 · 音乐模块核心：状态 + API 封装 + 统一形状的展示工具
 *
 * 分层（三个文件，职责不重叠）：
 *   music-core.js   本文件：state、/api/music/* 调用、格式化
 *   music-player.js 播放条与三态（完整 / 仅试听 / 不可播）
 *   music-ui.js     三个页面的渲染与事件
 *
 * ⚠️ 前端**只认服务端给的统一形状**，不出现任何平台字段名（ar/al/dt 之类）。
 *    换平台、加平台都不该改这个文件 —— 平台差异在 src/services/music/*.js 里就被吸收掉了。
 *
 * ⚠️ 音乐模块的页切换**不自己实现**：页签按钮带 data-page，由 app.js 那条
 *    `document.addEventListener('click', … closest('nav [data-page]'))` 全局委托处理，
 *    连带「模块自动切换」也一并走 shell.js。这里只管内容渲染。
 */
(function () {
'use strict';

const API = '/api/music';

/* 音质档位。id 必须与服务端 src/services/music/netease.js 的 LEVELS 一致
 * （服务端会再归一化一次，不认识的取值按 exhigh 处理 —— 这里的入参来自 UI，也可能被改写）。
 * hint 只是给人看的**近似**码率；真实码率以 songUrl 返回的 br 为准，
 * 非会员请求高音质时平台会静默压回 standard，那时 hint 与实际就对不上了。 */
const QUALITIES = [
  { id: 'standard', label: '标准', hint: '128k' },
  { id: 'higher', label: '较高', hint: '192k' },
  { id: 'exhigh', label: '极高', hint: '320k' },
  { id: 'lossless', label: '无损', hint: 'FLAC' },
];
const QUALITY_KEY = 'yuanread.musicQuality';
const DEFAULT_QUALITY = 'exhigh';

function normQuality(v) {
  return QUALITIES.some(x => x.id === v) ? v : DEFAULT_QUALITY;
}

/* localStorage 在隐私模式 / 被禁用时会**抛异常**（不是返回 null），
 * 所以读写都要 try —— 音质偏好存不下来是可以接受的，崩掉不行。 */
function readQuality() {
  try { return normQuality(localStorage.getItem(QUALITY_KEY)); } catch { return DEFAULT_QUALITY; }
}

function saveQuality(id) {
  const v = normQuality(id);
  state.quality = v;
  try { localStorage.setItem(QUALITY_KEY, v); } catch { /* 只在本会话生效 */ }
  return v;
}

function qualityOf(id) {
  return QUALITIES.find(x => x.id === normQuality(id)) || QUALITIES[2];
}

const state = {
  providers: [],       // [{id,label,loggedIn,nickname,avatar}]
  provider: 'netease',
  quality: readQuality(), // standard | higher | exhigh | lossless
  actor: null,
  searchType: 'song',  // song | playlist | artist
  searchGroups: [],    // [{provider,label,total,items,notice,error}] 一次搜三家，按平台分组
  searchItems: [],     // 摊平后的单曲（详情页 findSong 仍按它找）
  searchKeyword: '',
  /* 分页是**逐平台独立**的：三家的 total 与 offset 各算各的。
   * 共用一个页码会在「网易云第 3 页 / QQ 只有 1 页」时直接越界。 */
  searchPage: {},      // provider → 当前页码（1 起）；新搜索、换类型时清空
  searchPageSize: 10,  // 每区每页条数（三家相同，页码才好对读）
  /* 逐曲的「源站上限」：`provider|id` → 平台实际给到的最高档位。
   * 实测（会员态，2026-10-17）同一关键词下有的曲目四档齐全、有的曲目三档全被压回 standard
   * —— 这是**逐曲**的版权方限制，不是账号问题、也不是我们的参数没送到。
   * 记下来才能在菜单里提前标出「源站最高」，而不是让用户一次次点了才知道白点。 */
  ceilings: {},
  libTab: 'playlists', // playlists | likes
  libGroups: [],       // 我的歌单/我喜欢，同样按平台分组
  libItems: [],
  playlistProvider: null, // 正在看的歌单属于哪家（id 只在平台内唯一）
  recommendGroups: [], // 推荐歌单，按平台分组
  recommendItems: [],
  account: {},         // provider → {loggedIn,...}
  current: null,       // 正在播的歌
  scopes: {},          // 'playlists' | 'likes' | 'playlist:<id>' → items（供播放队列用）
};

async function api(path, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', signal: AbortSignal.timeout(30000) };
  if (o.body) {
    init.method = o.method || 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(o.body);
  }
  /* fetch 只在**网络层**失败时抛（服务没起、连接被拒、服务刚被关掉）。
   * 原生文案是 "Failed to fetch"，用户完全看不出该做什么 —— 本页所有请求都打同源
   * 回环（localhost:4173），所以"连不上"几乎只有一种原因，直接说出来。
   * ⚠️ 别把它和 4xx/5xx 混在一起：那种情况下面会抛带 status 的错误，文案来自服务端。 */
  let res;
  try {
    res = await fetch(API + path, init);
  } catch (e) {
    const err = new Error((e && e.name === 'TimeoutError')
      ? '本机服务 30 秒无响应（可能卡住或正在重启），稍后再试'
      : '连不上本机服务（localhost:4173）。「启动源阅.bat」那个窗口关掉就等于停了服务，请重新双击它');
    err.network = true;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON：下面按状态码兜底 */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data || {};
}

/* 统一取「当前平台」的路径前缀。所有调用都经这里，避免某处漏掉 provider 段。 */
function p(path) {
  return '/' + state.provider + path;
}

function fmtDuration(ms) {
  const s = Math.round((ms || 0) / 1000);
  if (!s) return '';
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + ':' + String(r).padStart(2, '0');
}

/* 歌曲名/封面/歌单名全部来自第三方平台，属于**不可信输入**，一律转义后再拼 HTML。
 * 不直接用 core.js 的 attr/escape 是因为音乐模块要能脱离小说模块独立存在（也便于单测）。 */
function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>]/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[x]));
}
function escapeAttr(v) {
  return escapeHtml(v).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* 每首歌能不能播，取决于**服务端返回的 song/url**，而不是 fee 字段。
 * fee 只用来做「预告」（列表里先标个「VIP」），真播之前一律以 songUrl 为准 ——
 * 实测存在 fee=1 但能播、以及 fee=0 却下架的情况，靠 fee 猜必然错。
 */
function feeLabel(song) {
  if (song.fee === 1) return { cls: 'trial', text: 'VIP' };
  if (song.fee === 4) return { cls: 'off', text: '付费' };
  return null;
}

/* 单曲行 —— **三个页面共用一份**（搜索结果 / 歌单详情 / 专辑曲目）。
 * 各自复制一份的代价是「改了一处忘了另两处」，而这三处的差异只有「播放按钮的属性名」
 * （播放队列的来源不同），所以用 playAttr 参数化而不是复制。
 * 整行可点（data-song-open → 歌曲详情），右侧「播放」按钮单独播（它的 click 由委托先拦）。 */
/* 三家一起搜之后，**歌曲 id 会撞车**（网易云/QQ/酷狗各自编号）。
 * 所有 data-* 一律编码成 `provider|id`，点击时再拆开；拆错的症状是「点 A 播了 B」。 */
function songKey(s) {
  return (s && s.provider ? s.provider + '|' : '') + ((s && s.id != null) ? s.id : '');
}

function splitKey(v) {
  const str = String(v == null ? '' : v);
  const i = str.indexOf('|');
  if (i < 0) return { provider: '', id: str };
  return { provider: str.slice(0, i), id: str.slice(i + 1) };
}

/* 把「按平台分组的搜索结果」摊平成一个播放队列（下一页/上一首要能跨平台走）。 */
function mergeSongs(groups) {
  const out = [];
  (groups || []).forEach(g => { (g.items || []).forEach(x => out.push(x)); });
  return out;
}

function songRow(s, i, playAttr) {
  const f = feeLabel(s);
  /* ⚠️ 必须判类型，不能只判真假：这个函数最常被 `arr.map(songRow)` 调用，
   * 而 Array.prototype.map 会把**第三个参数（整个数组）**传进来 —— 数组是 truthy，
   * 于是属性名变成 "a,b,c"，渲染出 `a,b,c="1001"` 这种垃圾属性，播放按钮**没有 data-play**，
   * 表现为「点了没反应」。实测踩到过（qa-music-ui 的点击直接等 30s 超时）。 */
  const pa = typeof playAttr === 'string' && playAttr ? playAttr : 'data-play';
  return `<div class="m-song" data-song-open="${escapeAttr(songKey(s))}">
    <span class="m-song-idx">${i + 1}</span>
    <div class="m-song-main">
      <strong>${escapeHtml(s.name)}</strong>
      <span>${escapeHtml(s.artists || '未知歌手')}${s.album ? ' · ' + escapeHtml(s.album) : ''}</span>
    </div>
    ${f ? `<span class="m-song-tag ${f.cls}">${f.text}</span>` : ''}
    <span class="m-song-idx">${fmtDuration(s.duration)}</span>
    <button type="button" class="m-song-play" ${pa}="${escapeAttr(songKey(s))}">播放</button>
  </div>`;
}

/* 评论时间：只到「天」就够 —— 精确到秒对看评论没有意义，反而更吵。 */
function fmtWhen(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
  if (diff < 30 * 86400e3) return Math.floor(diff / 86400e3) + ' 天前';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* 列表里拿到的封面是 120×120 的小图（搜索/歌单接口就这么给的），
 * 播放器页要铺一张大封面，直接放大就是一团糊。
 * 网易云图床支持 `?param=WxH` 现裁现给，所以按用途要不同尺寸 —— 加参数而不是换 URL。 */
function bigCover(url, size) {
  if (!url) return '';
  const s = size || 500;
  if (/music\.126\.net/.test(url) && !/[?&]param=/.test(url)) return url + '?param=' + s + 'y' + s;
  return url;
}

window.YRMusic = {
  state, api, p, fmtDuration, feeLabel, escapeHtml, escapeAttr, songRow, fmtWhen, bigCover,
  QUALITIES, DEFAULT_QUALITY, normQuality, readQuality, saveQuality, qualityOf,
  songKey, splitKey, mergeSongs,
};
})();
