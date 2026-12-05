'use strict';
/* 书源「声明的域名集合」—— **单一实现**，两端消费：
 *   ① 浏览器：`parser-engine.js` 的 `SourceEngine.hostsOf()`（判「这条章节地址属不属于本源」，
 *      net.js 的 `isValidChapterHref` 依赖它）+ 书源测试工具页的域名核对区
 *   ② Node：`tests/qa-source-hosts-parity.js` 直接 require 本文件，与 `src/services/sources.js` 的
 *      `hostsOfSource` **逐条对拍**（离线，不开浏览器、不联网）
 *
 * ── 为什么要抽成单文件 ─────────────────────────────────────────────────
 * 这份判据原本在客户端与服务端各写一份。零构建前端 + Node 服务端无法共享模块，于是它们只能靠
 * 「改一处记得改另一处」维持一致 —— 一旦漂移就出两类事故，而且都很难归因：
 *   · 客户端放行的地址服务端 403（白名单没跟上）；或
 *   · 客户端把**合法**地址判非法（2026-09-20 实测：七猫 App 域线 `bookSourceUrl=www.qimao.com`
 *     而目录/正文在 `api-ks.wtzw.com`，单域比对把每条章节地址都判非法 ⇒ 点章节「没反应」）。
 * 抽成一份之后，漂移只剩「服务端那份没跟着改」一种可能，而平价套件会把它直接变成红。
 *
 * ⚠️ 口径必须与 `src/services/sources.js` 的 `hostsOfSource` 逐条一致：**字段清单**（哪些规则字段算
 *    声明）+ **取值规则**（绝对 URL 优先、裸域名补 https、相对地址按 bookSourceUrl 解析、只认
 *    http/https 的 hostname、exploreUrl 取 `分类::URL` 的 URL 段并去掉 `,{...}` 后缀）。
 *    改这里必须同步改服务端，否则 qa-source-hosts-parity.js 会红。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.defineProperty(root, 'YRSourceHosts', { configurable: true, enumerable: true, get: () => api });
}(typeof window !== 'undefined' ? window : null, function () {
  function tryUrl(candidate, baseHref) {
    try { return new URL(candidate, baseHref || undefined); } catch { return null; }
  }

  /* 裸域名补 https:// 前缀（Legado 常见写法 bookSourceUrl: "example.com"）。
   * 只在形如 a.b[.c…]（含点、无路径/空格/协议）时才补，避免把相对路径误判成域名。 */
  function bareDomainUrl(candidate) {
    if (!/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(candidate)) return null;
    try { return new URL('https://' + candidate); } catch { return null; }
  }

  /* 只认 http/https（其它协议没有「域名」可言），取 hostname（**不含端口**，与服务端一致） */
  function httpHostOf(u) {
    return u && (u.protocol === 'https:' || u.protocol === 'http:') ? u.hostname : '';
  }

  function parseHost(rawUrl, baseHref) {
    const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!candidate) return '';
    return httpHostOf(tryUrl(candidate, baseHref) || bareDomainUrl(candidate));
  }

  /* 单行 `分类名::URL` → URL 部分（去掉可能的 ,{"webView":true} 等后缀） */
  function exploreUrlOfLine(line) {
    const s = String(line == null ? '' : line);
    const sep = s.indexOf('::');
    if (sep === -1) return '';
    const urlPart = s.slice(sep + 2).trim();
    const commaBrace = urlPart.indexOf(',{');
    return commaBrace === -1 ? urlPart : urlPart.slice(0, commaBrace).trim();
  }

  function exploreUrlLines(source) {
    if (typeof source.exploreUrl !== 'string') return [];
    return source.exploreUrl.split(/\r?\n/).map(exploreUrlOfLine).filter(Boolean);
  }

  /* 「算作声明」的字段清单 —— 与服务端 `declaredUrls` 同集合、同顺序无关。
   * 只取**书源配置里显式写出的 URL**：客户端无法逐请求指定任意域名，扩面有界。 */
  function declaredUrls(source) {
    const src = source || {};
    const info = src.ruleBookInfo || {}, toc = src.ruleToc || {}, content = src.ruleContent || {};
    const list = [src.bookSourceUrl, src.searchUrl, info.tocUrl, toc.chapterUrl, toc.nextTocUrl, content.nextContentUrl];
    return list.concat(exploreUrlLines(src)).filter((x) => typeof x === 'string' && x.trim());
  }

  /* 一段规则串里的全部域名：
   *   · 串里**内嵌**的绝对 URL 优先 —— 七猫 App 域的目录/正文地址写成
   *     `$.data.book.id@js:…'https://api-ks.wtzw.com/api/v1/chapter/chapter-list'…`，整串不是合法 URL，
   *     当普通 URL 解析会相对到 bookSourceUrl 上，于是 api-ks 永远进不了集合（实测症状：目录/正文一律 403）。
   *   · 否则按「整串是 URL / 裸域名」解析。 */
  function hostsIn(rawUrl, baseHref) {
    const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!candidate) return [];
    const abs = candidate.match(/https?:\/\/([a-zA-Z0-9.-]+)/g);
    return abs ? abs.map((u) => u.replace(/^https?:\/\//, '')) : [parseHost(candidate, baseHref)].filter(Boolean);
  }

  /** 书源声明的全部域名（含内嵌在规则串里的绝对 URL 的域名）。 */
  function hostsOf(source) {
    const base = typeof (source || {}).bookSourceUrl === 'string' ? source.bookSourceUrl.trim() : '';
    let baseHref = null;
    try { baseHref = new URL(base).href; } catch { baseHref = null; }
    const hosts = new Set();
    for (const raw of declaredUrls(source)) {
      for (const h of hostsIn(raw, baseHref)) hosts.add(h);
    }
    return hosts;
  }

  return { hostsOf, declaredUrls, exploreUrlOfLine, parseHost };
}));
