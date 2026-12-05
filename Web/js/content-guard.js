/* content-guard.js — 源阅 · 正文完整性守卫（限流壳）
 *
 * 站点对「连续抓多章」的惩罚不是 429，而是 **HTTP 200 + 结构完全正常的残缺正文**：
 * 搬山人实测（2026-12-05），正文容器只剩 10 个 <p> / 338~464 字（正常章 99~245 段 / 3.4K~7K 字），
 * 静默残缺 —— 阅读器与整本下载都看不出异常，存下去就是永久缺章。
 * 触发条件实测不稳定（同一份 4 路并发脚本两次跑：一次第 10 章起连中三章，一次 24 章零命中），
 * 说明它按 IP 的滑动窗口计数、且有冷却；冷却实测在 2~3 分钟量级恢复。
 *
 * 所以不能只靠「降并发」这种一次性配置，必须让引擎**自己认出残缺并退避重试**。本模块只提供
 * 三件纯工具，策略留在调用方（net.js 的退避循环 / download.js 的收尾补抓）：
 *   ① shellGuardOf(source) —— 把书源声明的阈值夹取成可用对象；未声明 ⇒ null（其余源零影响）；
 *   ② contentParaStats(html) —— 段落数与字数（只认净化后的 <p>，不数原始 HTML 的导航/推荐位）；
 *   ③ paceHost(host, gapMs) —— **按域名共享的请求间距闸**：所有章节请求共用一条时间轴，
 *      4 路 worker 也只会按 gapMs 的节奏落到网络上。降的是「对站点的实际请求速率」，不是本地并行度。
 *
 * ⚠️ 判据必须「段落数 ≤ maxParagraphs **且** 字数 ≤ maxChars」两个都成立：
 *    单看段数会误伤诗歌/公告/分卷说明章，单看字数会把「整页只返回一句提示」的站点误判成壳。
 * ⚠️ 只在书源显式声明 `ruleContent.shellGuard` 时启用 —— 站点行为由书源驱动，不硬编码任何站点特征。
 */
(function () {
  'use strict';

  const SHELL_DEFAULTS = { maxParagraphs: 12, maxChars: 1500, retries: 3, baseDelayMs: 3000, maxDelayMs: 30000, gapMs: 1200 };

  function shellGuardOf(source) {
    const g = source && source.ruleContent && source.ruleContent.shellGuard;
    /* 数组也算「写坏了」：typeof [] === 'object'，放过去会让整条守卫按 undefined 阈值运行。 */
    if (!g || typeof g !== 'object' || Array.isArray(g)) return null;
    const num = (v, d, lo, hi) => {
      if (v === undefined || v === null || v === '') return d;
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
    };
    return {
      maxParagraphs: Math.round(num(g.maxParagraphs, SHELL_DEFAULTS.maxParagraphs, 1, 500)),
      maxChars: Math.round(num(g.maxChars, SHELL_DEFAULTS.maxChars, 40, 50000)),
      retries: Math.round(num(g.retries, SHELL_DEFAULTS.retries, 0, 6)),
      baseDelayMs: Math.round(num(g.baseDelayMs, SHELL_DEFAULTS.baseDelayMs, 100, 120000)),
      maxDelayMs: Math.round(num(g.maxDelayMs, SHELL_DEFAULTS.maxDelayMs, 200, 300000)),
      gapMs: Math.round(num(g.gapMs, SHELL_DEFAULTS.gapMs, 0, 20000)),
    };
  }

  /* 段落统计：入参是**净化后**的正文（sanitizeContentForReader 已把每段包成 <p>）。
   * 不拿原始 HTML 数 <p> —— 站点模板里还有导航/推荐位，按原始数会把壳页数成 60 段。 */
  function contentParaStats(html) {
    const text = String(html || '');
    const paras = [];
    const re = /<p[^>]*>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = re.exec(text))) {
      const t = m[1].replace(/<br\s*\/?>/gi, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (t) paras.push(t);
    }
    return { paras: paras.length, chars: paras.join('').length };
  }

  /* 请求间距闸：单线程 JS ⇒ 「读—改—写 _paceNext」是原子的，不需要锁。 */
  const _paceNext = new Map();
  function paceHost(host, gapMs) {
    if (!host || !(gapMs > 0)) return Promise.resolve();
    const now = Date.now();
    const at = Math.max(now, _paceNext.get(host) || 0);
    _paceNext.set(host, at + gapMs);
    return at > now ? new Promise((r) => setTimeout(r, at - now)) : Promise.resolve();
  }

  /* 判定封装：命中返回统计（供报错文案用），未命中 / 未声明返回 null。
   * 段落数与字数**同时**达标才算壳 —— 理由见文件头。 */
  function contentShellHit(source, content) {
    const guard = shellGuardOf(source);
    if (!guard) return null;
    const st = contentParaStats(content);
    return (st.paras <= guard.maxParagraphs && st.chars <= guard.maxChars) ? st : null;
  }

  /* 退避曲线：baseDelayMs × 3^n，受 maxDelayMs 夹取（默认 3s / 9s / 27s）。 */
  function shellRetryDelay(guard, round) {
    return Math.min(guard.maxDelayMs, Math.round(guard.baseDelayMs * Math.pow(3, round)));
  }

  /* 退避重放：run() 抛 code==='SHELL' 时等一个退避档再重放，直到重试次数用完。
   * 冷却期正是站点滑动窗口衰减的时间（实测同一 URL 2~3 分钟恢复完整正文）。 */
  async function withShellRetry(o) {
    for (let round = 0; ; round++) {
      try { return await o.run(); }
      catch (err) {
        if (!o.guard || !err || err.code !== 'SHELL' || round >= o.guard.retries) throw err;
        if (o.signal && o.signal.aborted) throw err;
        const delay = shellRetryDelay(o.guard, round);
        console.warn('[shell-guard] 限流壳' + (err.stats ? '（' + err.stats.paras + ' 段/' + err.stats.chars + ' 字）' : '')
          + '，' + delay + 'ms 后重试 ' + (round + 1) + '/' + o.guard.retries);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  Object.defineProperty(window, 'shellGuardOf', { configurable: true, enumerable: true, get: () => shellGuardOf, set: (v) => { shellGuardOf = v; } });
  Object.defineProperty(window, 'contentParaStats', { configurable: true, enumerable: true, get: () => contentParaStats, set: (v) => { contentParaStats = v; } });
  Object.defineProperty(window, 'paceHost', { configurable: true, enumerable: true, get: () => paceHost, set: (v) => { paceHost = v; } });
  Object.defineProperty(window, 'contentShellHit', { configurable: true, enumerable: true, get: () => contentShellHit, set: (v) => { contentShellHit = v; } });
  Object.defineProperty(window, 'withShellRetry', { configurable: true, enumerable: true, get: () => withShellRetry, set: (v) => { withShellRetry = v; } });
})();
