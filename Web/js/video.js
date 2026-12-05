/* 源阅 · 视频舞台（2026-10-10 新增；配套书源「🎬 奇优影院」rv6）
 *
 * 背景：影视站的「正文」其实是一个**第三方播放器 iframe 地址**（站点把播放器嵌在自己的播放页里），
 * 书源 ruleContent.content 取到的就是那个地址。此前该源正文规则末段带 `@js:`（想调 java.startBrowser
 * 把链接推给外部浏览器），而引擎在「沙箱不可用（生产域名/安卓）」或「脚本抛错」时会把整条取值**清空**
 * ⇒ 两端恒为空。去掉脚本段后能取到地址了，但阅读页会把它当正文渲染成**一串 URL** —— 本模块把这一步收回应用内。
 *
 * 判据（不新增任何书源字段，双重）：
 *   ① 主：书源 `ruleContent.content` 声明里含 `iframe` —— 存量 12 条源实测**只有影视源命中**，零误报；
 *   ② 兜底：正文纯文本是一个 https URL，且形态像播放器地址（content.php / player / vid= / .m3u8 …）。
 *   ⇒ 两个都不满足就交回文本流，纯文本源零影响（速读谷等已做过回归）。
 *
 * ⚠️ 能力边界（必须如实告知用户）：iframe 是**跨域**的（`contentDocument === null`），外层脚本
 * **无法**控制内层播放。「播放 / 暂停 / 进度 / 倍速 / 全屏」全部由**内层播放器自带** —— 已实测可用
 * （点暂停 `paused false→true`、seek `5.8s → 1631.9s`、`readyState=4`、`duration=2722s`）。
 * 本模块只负责：容器与尺寸、与文本流互斥、切集（复用 `changeChapter`）、以及「在源站点打开」的降级出口。
 * 站点日后若加上 `X-Frame-Options` / `frame-ancestors`，嵌入会失败 —— 那时走降级出口，
 * 并且**别把「站点拒绝嵌入」说成「视频坏了」**（两者对用户的含义完全不同）。
 */
(function () {
  'use strict';

  // 播放器地址的形态特征（兜底判据用；主判据是书源声明里的 `iframe`）
  var HINT_RE = /content\.php|player|\/play\/|vid=|\?url=|\.m3u8|\.mp4/i;

  function esc(v) {
    if (typeof htmlEscape === 'function') return htmlEscape(String(v == null ? '' : v));
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function textOf(html) {
    return String(html == null ? '' : html)
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stageEl() { return document.getElementById('video-stage'); }

  /* 判据：这一章是不是「视频章节」？是则返回播放器地址，否则返回空串。
   * ⚠️ 只做**形态**判定，不做任何网络请求 —— 它跑在 loadRemoteChapter 的热路径上。 */
  function urlOf(source, html) {
    var txt = textOf(html);
    if (!txt || txt.length > 600 || !/^https?:\/\/\S+$/i.test(txt)) return '';
    var rule = String((source && source.ruleContent && source.ruleContent.content) || '');
    if (/iframe/i.test(rule) || HINT_RE.test(txt)) return txt;
    return '';
  }

  function active() {
    var el = stageEl();
    return !!(el && !el.hidden && el.querySelector('iframe'));
  }

  function clear() {
    var el = stageEl();
    if (el) { el.hidden = true; el.innerHTML = ''; }
    var rc = document.getElementById('reading-content');
    if (rc) rc.hidden = false;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  /* 渲染舞台。meta = { title, index, total }（index 为 0 基）
   *
   * ⚠️ 刻意**不建 flow**（不调 flowSeedRemote / flowRender）—— 三个理由：
   *   ① 拼接式阅读对视频没有意义；
   *   ② 关键：`flowOn()` 为 false 时 `changeChapter()` 走的是**非流**分支
   *      （`state.remoteInfo.toc[at+n]` → `loadRemoteChapter`），于是「下一集」天然是**替换**而不是**追加**
   *      —— 若走了流路径，播完一集会在页面里堆出**第二个播放器**；
   *   ③ flow.js 的进度/预取 UI 都已内建「空流降级」（`updateChapterProgressLabel` 清空文案、
   *      `chapterPercent` 返 null、`updatePrefetchState` 隐藏），不会显示假数。
   */
  function show(url, meta) {
    var el = stageEl();
    if (!el) return false;
    var m = meta || {};
    var host = '';
    try { host = new URL(url).hostname; } catch (e) { host = ''; }
    var idx = (Number.isFinite(m.index) && m.index >= 0) ? m.index + 1 : 0;
    var total = Number(m.total) || 0;
    var counter = (idx && total) ? (pad2(idx) + ' / ' + total) : '';
    el.innerHTML =
      '<div class="vs-frame"><iframe src="' + esc(url) + '" allowfullscreen ' +
      'allow="autoplay; fullscreen; encrypted-media; picture-in-picture" ' +
      'referrerpolicy="no-referrer"></iframe></div>' +
      '<div class="vs-meta">' +
      '<span class="vs-title">' + esc(m.title || '') + '</span>' +
      (counter ? '<span class="vs-count">' + esc(counter) + '</span>' : '') +
      (host ? '<span class="vs-host">播放来源 ' + esc(host) + '</span>' : '') +
      '<button class="vs-open" type="button">在源站点打开</button>' +
      '</div>';
    el.hidden = false;
    // 与文本流互斥：隐藏并清空正文容器（否则切回文本源时残留旧的段 DOM）
    var rc = document.getElementById('reading-content');
    if (rc) { rc.hidden = true; rc.innerHTML = ''; }
    var open = el.querySelector('.vs-open');
    if (open) open.addEventListener('click', function () { window.open(url, '_blank', 'noopener'); });
    // 页脚进度：流版文案会因空流被清空，这里补视频版
    var pl = document.getElementById('chapter-progress');
    if (pl) pl.textContent = idx ? ('第' + pad2(idx) + ' 集' + (total ? ' · ' + idx + '/' + total : '')) : String(m.title || '');
    return true;
  }

  Object.defineProperty(window, 'yrVideo', {
    configurable: true, enumerable: true,
    get: function () { return { urlOf: urlOf, show: show, clear: clear, active: active }; },
  });
})();
