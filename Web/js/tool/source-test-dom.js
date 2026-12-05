/* 书源测试工具的 DOM 与主机名小工具（从 source-test.js 抽出来）
 *
 * 为什么单独一个文件：主文件（source-test.js）一度到 502 行，顶着 `code.large-file` 阈值
 * （>500 行，`tests/qa-smell-budget.js` 的存量预算**只许降不许升**）。这里装的都是纯函数，
 * 不依赖页面状态，搬出来最干净。
 * 宿主侧工具，不产生页面全局（挂在 window.YRToolDom 上由主文件取用）。
 */
(function (root) {
  'use strict';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function kv(list) {
    const dl = el('dl', 'kv');
    for (const [k, v] of list) {
      if (v == null || v === '') continue;
      dl.append(el('dt', null, k), el('dd', null, v));
    }
    return dl;
  }

  function bytes(n) {
    return n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
  }

  /* 点击一条结果后把对应的卡片滚进视野 —— 否则正文卡片在页面下方，
   * 用户会以为「点了没反应」（这是最初报的「点击章节没有反应」的直接成因之一）。 */
  function scrollToCard(n) {
    const c = document.querySelector('#steps .card:nth-of-type(' + n + ')');
    if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ── 域名 / 白名单 ───────────────────────────────────────────────────────
   * 口径**不再在这里复刻**：判据已收口到 `public/js/source-hosts.js`（与服务端
   * `src/services/sources.js:hostsOfSource` 同口径，并由 `tests/qa-source-hosts-parity.js`
   * 逐条对拍）。工具页的价值是「把服务端的判据展示给人看」，一旦它自己另写一份，展示的就不是
   * 服务端真实口径了 —— 这个坑本文件原先就有（`new URL(raw,'https://x.invalid')` 兜底、
   * exploreUrl 不剥 `,{…}` 后缀，都与服务端不同）。
   * 这里只做「集合 → 排序数组」的展示适配。 */
  function hostsOfSource(src) {
    const sh = root.YRSourceHosts;
    return sh ? [...sh.hostsOf(src)].sort() : [];
  }

  Object.defineProperty(root, 'YRToolDom', {
    configurable: true,
    enumerable: true,
    value: { el, kv, bytes, scrollToCard, hostsOfSource },
  });
})(typeof window !== 'undefined' ? window : globalThis);
