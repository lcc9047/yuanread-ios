'use strict';
/* 「抓取出口」设置：决定 fetch() 把请求交给谁发出去。
 *
 * 书源规则（解析 / @js / 模板替换）一直在浏览器里跑，这一层不涉及服务端。
 * 但 fetch() 需要一个出口，三条可选：
 *   local  —— tools/local-relay.js（127.0.0.1:7899），出口是本机宽带 IP。**默认**。
 *   server —— /api/fetch 转发，出口是服务器 IP。源站能看到该 IP 的归属与频次，
 *             所以默认关闭，切换到它要二次确认。
 *   direct —— 裸 fetch 打源站。多数站点不回 Access-Control-Allow-Origin，读不到响应体。
 *
 * 为什么要本地中继而不是直接直连：浏览器直连在 IP / UA / TLS 指纹上都是最优的，
 * 唯一的坎是跨域 —— 请求确实发出去了，但 JS 拿不到 body，等于没法解析。
 * 中继补上 CORS 头，出口仍是本机，服务器不参与。
 *
 * 存在 localStorage：
 *   yuanread.channel  'local' | 'server' | 'direct'（缺省按 local）
 *   yuanread.relay    中继地址（缺省 http://127.0.0.1:7899）
 * index.html 的内联脚本启动时读这两个键拼出 window.READER_PROXY。
 * 改完必须刷新 —— READER_PROXY 是启动时定的常量，热改会让同一本书一半走旧通道一半走新通道。
 */
(function () {
  var CH_KEY = 'yuanread.channel';
  var URL_KEY = 'yuanread.relay';
  var DEFAULT_URL = 'http://127.0.0.1:7899';

  var input = document.getElementById('relay-url');
  if (!input) return;
  var channelSel = document.getElementById('relay-channel');
  var statusEl = document.getElementById('relay-status');
  var testBtn = document.getElementById('relay-test');
  var saveBtn = document.getElementById('relay-save');
  var resetBtn = document.getElementById('relay-reset');

  /* 默认出口的判据必须与 index.html 里 READER_PROXY 那段**逐字一致**：
   * 中继只存在于「提供服务那台机器的回环」上，手机/别的电脑用局域网 IP 或域名打开时
   * 127.0.0.1:7899 指向客户端自己 ⇒ 默认指中继等于每次抓取都失败。
   * 两处漂移的症状是「设置页显示本机中继、实际走的是服务器」——同一类静默不一致。 */
  function defaultChannel() {
    var h = location.hostname;
    var loopback = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
    return loopback ? 'local' : 'server';
  }
  function readChannel() {
    try {
      var v = localStorage.getItem(CH_KEY);
      if (v === 'server' || v === 'direct' || v === 'local') return v;
      return defaultChannel();
    } catch (e) { return defaultChannel(); }
  }
  function readUrl() {
    try {
      var v = JSON.parse(localStorage.getItem(URL_KEY) || 'null');
      return typeof v === 'string' && v ? v : DEFAULT_URL;
    } catch (e) { return DEFAULT_URL; }
  }
  function normalize(v) {
    return String(v || '').trim().replace(/\?url=$/, '').replace(/\/+$/, '');
  }
  function say(msg, bad) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.classList.toggle('relay-bad', !!bad);
  }
  function current() {
    return channelSel && channelSel.value === 'server'
      ? 'server'
      : (channelSel && channelSel.value === 'direct' ? 'direct' : 'local');
  }

  /* 状态行要能一眼看出「现在是谁在发请求」，否则用户以为在本地、其实在服务器。 */
  function refresh() {
    var ch = readChannel();
    if (channelSel) channelSel.value = ch;
    var url = readUrl();
    input.value = ch === 'local' ? url : url;
    input.disabled = ch !== 'local';
    if (testBtn) testBtn.disabled = ch !== 'local';
    if (ch === 'server') say('当前：服务器转发 —— 源站看到的是服务器 IP', true);
    else if (ch === 'direct') say('当前：浏览器直连 —— 多数站点读不到响应', true);
    else say('当前：本机中继 ' + url + '（出口 = 你的 IP，服务器不参与）');
  }

  function persist(ch, url) {
    try {
      localStorage.setItem(CH_KEY, ch);
      if (url) localStorage.setItem(URL_KEY, JSON.stringify(url));
      return true;
    } catch (e) {
      say('写入本地存储失败（可能是隐私模式）：' + ((e && e.message) || e), true);
      return false;
    }
  }

  if (channelSel) channelSel.addEventListener('change', function () {
    var ch = current();
    if (ch === 'server' && !confirm('服务器转发会让源站看到服务器 IP（归属 + 请求频次都可能被关联）。确定要切吗？')) {
      channelSel.value = readChannel();
      return;
    }
    input.disabled = ch !== 'local';
    if (testBtn) testBtn.disabled = ch !== 'local';
    if (ch === 'local') say('已选本机中继，点「保存并刷新」后生效');
    else if (ch === 'server') say('已选服务器转发，点「保存并刷新」后生效（出口 = 服务器 IP）', true);
    else say('已选浏览器直连，点「保存并刷新」后生效', true);
  });

  if (saveBtn) saveBtn.addEventListener('click', function () {
    var ch = current();
    var url = '';
    if (ch === 'local') {
      url = normalize(input.value);
      if (!url) { say('请先填地址，例如 ' + DEFAULT_URL, true); return; }
      if (!/^https?:\/\/[^\s]+$/i.test(url)) { say('地址要以 http:// 或 https:// 开头', true); return; }
    }
    if (!persist(ch, url)) return;
    say('已保存，正在刷新…');
    setTimeout(function () { location.reload(); }, 400);
  });

  if (resetBtn) resetBtn.addEventListener('click', function () {
    try {
      localStorage.removeItem(CH_KEY);
      localStorage.removeItem(URL_KEY);
    } catch (e) { /* 隐私模式删不掉就只刷新，默认值本来就是 local */ }
    say('已恢复默认（本机中继），正在刷新…');
    setTimeout(function () { location.reload(); }, 400);
  });

  if (testBtn) testBtn.addEventListener('click', async function () {
    var v = normalize(input.value);
    if (!v) { say('先填地址再测', true); return; }
    testBtn.disabled = true;
    say('测试中…');
    var started = Date.now();
    try {
      /* 用一个对 UA 敏感的站点试：它从机房 IP 出去必被 challenge，从家宽 IP 出去 200。
       * 所以这个测试同时验了两件事 —— 中继活着、且出口确实是本机。 */
      var res = await fetch(v + '/?url=' + encodeURIComponent('https://m.kudushu.org/'), { signal: AbortSignal.timeout(25000) });
      var body = await res.text();
      var ms = Date.now() - started;
      var challenge = /Just a moment|cf_chl_opt|请稍候/.test(body);
      if (res.ok && !challenge) say('通：' + res.status + '，' + body.length + ' 字节，' + ms + 'ms（出口是本机）');
      else if (challenge) say('中继在跑，但目标返回了 Cloudflare 挑战页 —— 出口 IP 可能不是家宽', true);
      else say('中继返回 ' + res.status + '（' + ms + 'ms）', true);
    } catch (err) {
      var msg = String((err && err.message) || err);
      /* `Failed to fetch` 在浏览器里是最含糊的一个错误：可能中继没跑，也可能被
       * Local Network Access 权限挡了（线上 https 页面访问 127.0.0.1 时，Chrome 要用户
       * 点一次「允许访问本地网络」，headless / 拒绝过就会静默变成 Failed to fetch）。
       * 两种原因的处理完全不同，所以这里把可能性一起说出来，别让用户去猜。 */
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        say('连不上：确认 node tools/local-relay.js 正在运行；若页面是线上域名打开，' +
          '浏览器可能会问「是否允许访问本地网络」，需点允许（或在 http://127.0.0.1:4173 下打开，不会问）', true);
      } else {
        say('连不上：' + msg, true);
      }
    } finally {
      testBtn.disabled = current() !== 'local';
    }
  });

  refresh();
})();
