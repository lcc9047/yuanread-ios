/* 源阅 · 歌词面板：全屏抽屉 + 逐行同步高亮 + 点行跳转
 *
 * 交互取舍：
 *   · 歌词是「当前播放的附属信息」，不做成独立页签（那样用户要在两个页面间来回跳）。
 *     点播放条的「词」按钮铺满整屏，播放条本身提到最上层保留在底部 —— 听歌时随时能暂停，
 *     不必先关歌词。
 *   · 面板只在音乐模块内可见（DOM 在 #mod-music 里），不会遮挡小说阅读页。
 *   · **无歌词分三种说法**：纯音乐 / 平台未收录 / 没有歌词内容。统一说「暂无歌词」会让人
 *     以为是加载失败而反复点（这三种里两种是永远不会有的）。
 *
 * ⚠️ 逐行高亮的时间轴完全来自 lyric-parser.js（双端共享、有离线套件钉死），这里只做渲染与滚动。
 * ⚠️ 同一首歌不重复请求：cache 按 songId 存，换歌回来直接命中。
 * ⚠️ 加载有竞态：请求发出后用户可能换了歌，回来时必须比对 track.id 再落地
 *    （不做这一步的经典症状是「播 A 显示 B 的歌词」，而且只在快速切歌时出现）。
 */
(function () {
'use strict';

const M = window.YRMusic;
const P = window.YRLyricParser;
if (!M || !P) return;

const REASON_TEXT = {
  'pure-music': '这是一首纯音乐，没有歌词',
  'uncollected': '平台还没有收录这首歌的歌词',
  'no-lyric': '这首歌没有歌词',
  'empty': '没有拿到歌词内容',
};

/* 播放/暂停用 SVG path 切换而不是换整段 innerHTML：
 * 换 innerHTML 会让按钮里那个 <path> 变成新节点，绑定在上面的 id 查询随之失效
 * （下一次切换就找不到它了）。只改 d 属性最稳。 */
const ICON_PLAY = 'M8 5l12 7-12 7z';
const ICON_PAUSE = 'M7 4.5h3.4v15H7zM13.6 4.5H17v15h-3.4z';

const cache = new Map(); // songId → { lines, hasTimeline, reason }
const els = {};
let track = null;
let lines = [];
let lineEls = [];
let activeIdx = -1;

const $ = (id) => document.getElementById(id);
const esc = (v) => M.escapeHtml(v);

function cacheEls() {
  els.box = $('m-lyric');
  els.body = $('m-lyric-body');
  els.title = $('m-lyric-title');
  els.close = $('m-lyric-close');
  els.toggle = $('m-pb-lyric');
  els.audio = $('m-audio');
  // 播放器页（Now Playing）的那一套
  els.bg = $('m-np-bg');
  els.stage = $('m-np-stage');
  els.cover = $('m-np-cover-img');
  els.name = $('m-np-name');
  els.sub = $('m-np-sub');
  els.sw = $('m-lyric-switch');
  els.prev = $('m-np-prev');
  els.next = $('m-np-next');
  els.play = $('m-np-toggle');
  els.playIcon = $('m-np-play-icon');
  els.seek = $('m-np-seek');
  els.cur = $('m-np-cur');
  els.dur = $('m-np-dur');
  return !!(els.box && els.body);
}

/* ── 播放器页（Now Playing）的头部与进度 ─────────────────────────────── */

/* 封面 / 歌名 / 歌手：数据全部来自 state.current.song，**不从播放条读**。
 * 播放条的字是它自己 paint 的，两边各读一处状态才能保证「换歌时同时更新」，
 * 而不是一个先一个后（那种半秒的不一致看起来就像卡了一下）。 */
function paintNowPlaying(song) {
  const s = song || (M.state.current && M.state.current.song) || null;
  if (els.name) els.name.textContent = (s && s.name) || '—';
  if (els.sub) els.sub.textContent = s ? [s.artists, s.album].filter(Boolean).join(' · ') : '';
  const src = s ? M.bigCover(s.cover, 500) : '';
  if (els.cover) {
    if (src) els.cover.src = src;
    else els.cover.removeAttribute('src');
  }
  /* 背景层用同一张图（放大 + CSS 模糊）。用 JSON.stringify 拼 url() 是为了转义引号/反斜杠 ——
   * 封面地址来自平台，属于不可信输入，直接字符串拼进 style 是注入面。 */
  if (els.bg) els.bg.style.backgroundImage = src ? 'url(' + JSON.stringify(src) + ')' : '';
  /* 顶栏那行固定是「正在播放」。歌名已经写在唱片下面，顶栏再写一遍是同一句话说两次；
     这里刻意**不**跟随歌曲变化 —— 它标识的是「你现在在哪一屏」，不是「在听什么」。 */
}

function paintProgress() {
  if (!els.audio) return;
  const dur = isFinite(els.audio.duration) && els.audio.duration > 0 ? els.audio.duration : 0;
  const cur = els.audio.currentTime || 0;
  if (els.cur) els.cur.textContent = M.fmtDuration(cur * 1000);
  if (els.dur) els.dur.textContent = dur ? M.fmtDuration(dur * 1000) : '0:00';
  if (els.seek && dur && document.activeElement !== els.seek) {
    els.seek.value = String(Math.round((cur / dur) * 1000));
  }
  /* 已播比例交给 CSS 画两段色（轨道背景里 accent 与中灰的分界点）。
     range 控件本身没有「已播」这个概念，纯 CSS 只能给一条同色轨道。
     时长未知（dur=0）时回落到 0%，不要让 NaN 写进去 —— NaN% 会让整条 background 失效。 */
  if (els.seek && !dur) els.seek.style.setProperty('--seek-pct', '0%');
  else if (els.seek) els.seek.style.setProperty('--seek-pct', Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2) + '%');
  const paused = els.audio.paused;
  /* 图标而非文字：文案「播放/暂停」在圆按钮里会把按钮撑成胶囊，和 App 的纯图标手感不一致。
   * 无障碍交给 aria-label（屏幕阅读器读的那一份在这里）。 */
  if (els.playIcon) els.playIcon.setAttribute('d', paused ? ICON_PLAY : ICON_PAUSE);
  if (els.play) els.play.setAttribute('aria-label', paused ? '播放' : '暂停');
  if (els.play) els.play.setAttribute('title', paused ? '播放' : '暂停');
  /* 动画开关只由一个 class 控制（唱片旋转 + 声波扩散都挂在 .playing 上）：
   * 分散在多个事件里各改一次，早晚会出现「暂停了但还在转」这种不同步。 */
  if (els.box) els.box.classList.toggle('playing', !paused);
}

/* 「只看封面」↔「只看歌词」：App 里最常用的手感是点一下封面翻面看词，再点回来。
 * 用 class 而不是 display 直接改，方便 CSS 里做过渡。
 *
 * 按钮文案是「**将要切到**的那一侧」，不是「当前是什么」：
 * 默认视图（封面+歌词）下按钮写「歌词」，点了才变「封面」 —— 写成当前态的话，
 * 用户会以为按钮是在标记「现在显示的是封面」而不是一个动作。 */
function toggleView() {
  if (!els.box) return;
  const on = els.box.classList.toggle('lyric-only');
  if (els.sw) {
    els.sw.setAttribute('aria-pressed', on ? 'true' : 'false');
    els.sw.textContent = on ? '封面' : '歌词';
  }
  /* 切换后布局变了（封面整块收起），当前行的 offsetTop 也跟着变 ——
   * 下一帧重新居中一次，否则「只看歌词」时高亮行可能落在视口外。 */
  if (on && activeIdx >= 0 && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => scrollToLine(activeIdx));
  }
}

/* ── 歌词装载 ───────────────────────────────────────────────────────── */

/* 🔴 歌词必须按**这首歌自己的平台**取，不能用「当前选中平台」（M.p() 拼的是 state.provider）。
 * 跨平台自动切歌之后（网易云试听 → QQ 完整版），用 QQ 的 mid 去问网易云只会拿到
 * 「没有歌词」或别的歌的歌词 —— 界面上看起来像「切了平台之后歌词坏了」。
 * cache 的 key 也要带平台：三家的 id 空间互不相干，同样的数字/字符串可能撞车。 */
async function fetchLyric(song) {
  const pid = (song && song.provider) || M.state.provider;
  const key = pid + '|' + (song && song.id);
  if (cache.has(key)) return cache.get(key);
  const d = await M.api('/' + encodeURIComponent(pid) + '/lyric?id=' + encodeURIComponent(song && song.id));
  let data;
  if (d.pureMusic || d.noLyric || d.uncollected) {
    /* 平台的标记优先于文本内容：纯音乐有时也会返回一两行「纯音乐，请欣赏」，
     * 拿它当歌词渲染出来是错的（用户会以为歌词丢了）。 */
    data = {
      lines: [], hasTimeline: false,
      reason: d.pureMusic ? 'pure-music' : (d.noLyric ? 'no-lyric' : 'uncollected'),
    };
  } else {
    const built = P.build({ lyric: d.lyric, translation: d.translation });
    data = { lines: built.lines, hasTimeline: built.hasTimeline, reason: built.reason };
  }
  cache.set(key, data);
  return data;
}

function render(data) {
  if (!els.body) return;
  activeIdx = -1;
  lineEls = [];

  if (!data || !data.lines.length) {
    const txt = REASON_TEXT[(data && data.reason) || ''] || '没有歌词';
    els.body.innerHTML = '<div class="m-lyric-empty">' + esc(txt) + '</div>';
    return;
  }

  /* 无时间轴（纯文本歌词）：整段平铺，不高亮也不滚动 ——
   * 硬按时间高亮会让它永远停在第一行，看起来像卡住了。 */
  if (!data.hasTimeline) {
    els.body.innerHTML = data.lines.map(l =>
      '<div class="m-lyric-line plain">' + esc(l.text) +
      (l.translation ? '<span class="m-lyric-tr">' + esc(l.translation) + '</span>' : '') +
      '</div>'
    ).join('');
    return;
  }

  els.body.innerHTML = data.lines.map((l, i) => {
    const body = l.text ? esc(l.text) : '♪';
    const tr = l.translation ? '<span class="m-lyric-tr">' + esc(l.translation) + '</span>' : '';
    return '<div class="m-lyric-line" data-lyric-idx="' + i + '" data-lyric-time="' + l.time + '">' + body + tr + '</div>';
  }).join('');
  lineEls = Array.from(els.body.querySelectorAll('.m-lyric-line'));
}

function scrollToLine(idx) {
  const body = els.body;
  const el = lineEls[idx];
  if (!body || !el) return;
  const top = Math.max(0, el.offsetTop - body.clientHeight / 2 + el.offsetHeight / 2);
  if (typeof body.scrollTo === 'function') body.scrollTo({ top, behavior: 'smooth' });
  else body.scrollTop = top;
}

function sync(tSec) {
  if (!lineEls.length) return;
  const idx = P.activeIndex(lines, Math.max(0, tSec || 0) * 1000);
  if (idx === activeIdx) return;
  if (lineEls[activeIdx]) lineEls[activeIdx].classList.remove('active');
  activeIdx = idx;
  if (idx >= 0 && lineEls[idx]) {
    lineEls[idx].classList.add('active');
    scrollToLine(idx);
  }
}

/* 播放器在每次真正开始播时调进来。同一首不做任何事 —— 面板开关不该触发重新请求。 */
async function onTrack(song) {
  if (!cacheEls()) return;
  if (!song || !song.id) return;
  /* 头部每次都刷：同一首歌也会走到这里（比如从播放条点开播放器页），
   * 早退的话封面/歌名可能还是上一首的（切歌只改了音频源、没触发重渲染就属于这种）。 */
  paintNowPlaying(song);
  /* 同曲判定带平台：跨平台自动切歌时（网易云 → QQ）两家的 id 可能毫无关系，
   * 但「数字/字符串刚好相同」在别处是有的；只比 id 会把新平台那首误判成上一首。 */
  if (track && M.songKey(track) === M.songKey(song) && lines.length) {
    paintProgress();
    return;
  }

  track = song;
  lines = [];
  lineEls = [];
  if (els.body) els.body.innerHTML = '<div class="m-lyric-empty">正在加载歌词…</div>';

  let data;
  try {
    data = await fetchLyric(song);
  } catch (e) {
    if (els.body) els.body.innerHTML = '<div class="m-lyric-empty">歌词加载失败：' + esc(e.message) + '</div>';
    return;
  }
  if (!track || M.songKey(track) !== M.songKey(song)) return; // 期间换了歌，丢弃这次结果
  lines = data.lines;
  render(data);
  /* 等一帧再定位：刚渲染完时容器高度还没稳定（图片/字体还在算），
   * 立刻 scrollToLine 会算出一个偏小的 offsetTop，当前行就停在了偏上的位置。 */
  if (els.audio) requestAnimationFrame(() => sync(els.audio.currentTime || 0));
}

function open() {
  if (!cacheEls()) return;
  els.box.hidden = false;
  /* body 上的标记：打开播放器页时**把底部播放条整条藏起来**。
   * 播放器页自带完整的播放控制（上一首/暂停/进度/下一首），两条控制同时出现
   * 会让人不知道该按哪个；而且底部那条会盖住播放器页自己的进度条。 */
  document.body.classList.add('lyric-open');
  if (els.toggle) els.toggle.setAttribute('aria-pressed', 'true');
  const cur = M.state.current;
  if (cur && cur.song) {
    onTrack(cur.song).then(() => {
      paintProgress();
      if (els.audio) sync(els.audio.currentTime || 0);
    });
  } else {
    paintNowPlaying(null);
    paintProgress();
    if (els.body) els.body.innerHTML = '<div class="m-lyric-empty">还没有在播的歌曲</div>';
  }
}

function close() {
  if (!els.box) return;
  els.box.hidden = true;
  // 三个视图/动画状态一起重置：下次打开回到「封面 + 歌词」且动画跟随真实播放状态
  els.box.classList.remove('lyric-only', 'playing');
  document.body.classList.remove('lyric-open');
  if (els.toggle) els.toggle.setAttribute('aria-pressed', 'false');
  if (els.sw) { els.sw.setAttribute('aria-pressed', 'false'); els.sw.textContent = '歌词'; }
}

function isOpen() {
  return !!els.box && !els.box.hidden;
}

function toggle() {
  if (isOpen()) close();
  else open();
}

function bind() {
  if (!cacheEls()) return;
  if (els.toggle) els.toggle.addEventListener('click', toggle);
  if (els.close) els.close.addEventListener('click', close);

  /* 封面区与右上角「封面/歌词」按钮做同一件事：切换视图。
   * 播放控制直接复用 YRMusicPlayer 的 toggle/step —— 队列与三态判断都在那里，
   * 这里再写一套「下一首」会变成两处各自维护队列指针（切歌会跳过一首，很难查）。 */
  if (els.stage) els.stage.addEventListener('click', toggleView);
  if (els.sw) els.sw.addEventListener('click', toggleView);
  const PL = () => window.YRMusicPlayer;
  if (els.prev) els.prev.addEventListener('click', () => { const p = PL(); if (p) p.step(-1); });
  if (els.next) els.next.addEventListener('click', () => { const p = PL(); if (p) p.step(1); });
  if (els.play) els.play.addEventListener('click', () => { const p = PL(); if (p) p.toggle(); });

  if (els.seek) {
    els.seek.addEventListener('change', () => {
      if (!els.audio) return;
      const dur = isFinite(els.audio.duration) && els.audio.duration > 0 ? els.audio.duration : 0;
      if (!dur) return; // 桩/未加载时拖动不该把 currentTime 设成 0 或 NaN
      els.audio.currentTime = (Number(els.seek.value) / 1000) * dur;
      paintProgress();
    });
  }

  /* 点某一行 → 跳到那一刻。这是歌词面板最实用的一点（用户常在「刚才那句」上反复拖），
   * 暂停状态下点也要能播起来，否则点完屏幕一切正常但没声音。 */
  els.body.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-lyric-time]');
    if (!el || !els.audio) return;
    const t = Number(el.dataset.lyricTime) / 1000;
    if (!isFinite(t)) return;
    els.audio.currentTime = t;
    if (els.audio.paused) els.audio.play().catch(() => {});
    sync(t);
  });

  if (els.audio) {
    els.audio.addEventListener('timeupdate', () => {
      sync(els.audio.currentTime || 0);
      paintProgress();
    });
    els.audio.addEventListener('seeked', () => sync(els.audio.currentTime || 0));
    els.audio.addEventListener('loadedmetadata', paintProgress);
    els.audio.addEventListener('durationchange', paintProgress);
    els.audio.addEventListener('play', paintProgress);
    els.audio.addEventListener('pause', paintProgress);
  }

  // 关掉播放条时歌词/播放器页也该一起收，否则会留一个空面板挡着
  document.addEventListener('click', (ev) => {
    if (ev.target.closest('#m-pb-close') && isOpen()) close();
  });

  // Esc 收起（与其他面板的既有手感一致）
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && isOpen()) close();
  });
}

bind();

Object.defineProperty(window, 'YRLyric', {
  configurable: true, enumerable: true,
  get: () => ({ onTrack, open, close, toggle, isOpen, toggleView, paintNowPlaying, paintProgress }),
});
})();
