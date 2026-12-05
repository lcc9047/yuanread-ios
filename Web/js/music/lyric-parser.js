/* 源阅 · LRC 歌词解析（双端共享：浏览器挂 window.YRLyricParser，Node 走 module.exports）
 *
 * 为什么单独成文件并且双端共享：解析是最容易出错、又最不需要联网的一层。
 * 把它做成共用模块后，tests/qa-music-lyric.js 可以离线用固定样本把它钉死，
 * 而浏览器侧直接用同一份实现 —— 不存在「测试测的是另一套代码」。
 * （同样的做法见 public/js/source-hosts.js，那边是与服务端对拍的域名判据。）
 *
 * 覆盖的真实形态（都来自平台实际返回）：
 *   [00:12.34] / [00:12.340] / [00:12:340]  三种毫秒写法混用
 *   [01:02.00][02:03.00]同一段副歌一行两个时间标签
 *   [ti:][ar:][al:][by:][offset:±毫秒]      元信息
 *   [00:00.000]                             空文本行（间奏占位）
 *   完全没时间轴的纯文本歌词                  → hasTimeline=false
 *   翻译歌词（tlyric）与原词分开返回           → 按时间就近合并
 *
 * ⚠️ offset 的语义容易搞反：LRC 里 [offset:+500] 表示「歌词整体**提前** 500ms 出现」，
 *    所以显示时间 = 原始时间 − offset。搞反了整首歌的歌词会错位半秒，
 *    而这种错位在小屏上很难肉眼判断（用户只会觉得「歌词不准」）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.YRLyricParser = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const META_TAG = /^\[(ti|ar|al|by|offset|re|ve|length|kana):([^\]]*)\]$/i;

  /* 毫秒部分补齐到 3 位：[00:12.3] = 300ms，[00:12.34] = 340ms，[00:12.340] = 340ms。
   * 直接 parseInt 会得到 3 / 34 / 340 —— 差一个数量级，歌词会跑到几秒之外。 */
  function toMs(min, sec, frac) {
    const m = parseInt(min, 10) || 0;
    const s = parseInt(sec, 10) || 0;
    let ms = 0;
    if (frac != null && frac !== '') {
      const f = String(frac);
      ms = f.length === 1 ? parseInt(f, 10) * 100
        : f.length === 2 ? parseInt(f, 10) * 10
          : parseInt(f.slice(0, 3), 10);
    }
    return m * 60000 + s * 1000 + ms;
  }

  function parseTagged(text, offsetMs) {
    /* ⚠️ offset 必须显式归零：签名是 (text, offsetMs)，直接 parseTagged('...') 时它是 undefined，
     * 而 `t - undefined` 得 NaN —— 时间变 NaN 后排序静默失效、activeIndex 二分恒返回 -1、
     * 翻译永远配不上，全都**不报错**。这个 bug 是被 tests/qa-music-lyric.js 抓出来的。 */
    const off = Number(offsetMs) || 0;
    const meta = {};
    const rows = [];
    const plain = [];
    const src = String(text == null ? '' : text);

    for (const rawLine of src.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const metaHit = line.match(META_TAG);
      if (metaHit) {
        meta[metaHit[1].toLowerCase()] = metaHit[2].trim();
        continue;
      }

      const stamps = [];
      TIME_TAG.lastIndex = 0;
      let hit;
      while ((hit = TIME_TAG.exec(line)) !== null) {
        stamps.push(toMs(hit[1], hit[2], hit[3]));
      }
      const body = line.replace(TIME_TAG, '').trim();

      if (!stamps.length) {
        if (body) plain.push(body);
        continue;
      }
      for (const t of stamps) {
        rows.push({ time: Math.max(0, t - off), text: body, translation: '' });
      }
    }

    /* 整首歌一个时间标签都没有 ⇒ 纯文本歌词。此时把每行时间都置 0，
     * 由 UI 决定「整段平铺」而不是「按时间高亮」（后者会一直停在第一行）。 */
    if (!rows.length && plain.length) {
      return { meta, lines: plain.map(t => ({ time: 0, text: t, translation: '' })), hasTimeline: false };
    }

    rows.sort((a, b) => a.time - b.time); // 平台偶尔乱序；乱序会让 activeIndex 的二分失效
    return { meta, lines: rows, hasTimeline: rows.length > 0 };
  }

  /* 翻译行通常与原词行时间一致，但实测存在 1~300ms 的偏移（甚至个别行缺失）。
   * 所以先按时间就近匹配（±500ms），并且**已用过的翻译行不再复用** ——
   * 否则一段重复的副歌会把同一句翻译贴到好几行上。 */
  function mergeTranslation(lines, trLines) {
    if (!trLines || !trLines.length) return lines;
    const used = new Set();
    for (const line of lines) {
      let best = -1;
      let bestDiff = Infinity;
      for (let i = 0; i < trLines.length; i++) {
        if (used.has(i)) continue;
        const d = Math.abs(trLines[i].time - line.time);
        if (d < bestDiff) { bestDiff = d; best = i; }
      }
      if (best >= 0 && bestDiff <= 500 && trLines[best].text) {
        line.translation = trLines[best].text;
        used.add(best);
      }
    }
    return lines;
  }

  /* 主入口：原词 + 翻译 + 平台的无歌词标记。
   * noLyric（纯音乐）/ uncollected（未收录）都算「没有歌词」，
   * 但两者在界面上要分开说 —— 前者是这首歌本来就没有词，后者是平台还没收录。 */
  function build(raw) {
    const r = raw || {};
    const offset = parseInt((String(r.lyric || '').match(/\[offset:\s*([+-]?\d+)\s*\]/i) || [])[1], 10) || 0;
    const main = parseTagged(r.lyric, offset);
    if (r.translation) {
      const tr = parseTagged(r.translation, offset);
      mergeTranslation(main.lines, tr.lines);
    }
    const empty = main.lines.every(l => !l.text);
    return {
      lines: empty ? [] : main.lines,
      hasTimeline: main.hasTimeline && !empty,
      meta: main.meta,
      reason: empty ? (r.noLyric ? 'pure-music' : r.uncollected ? 'uncollected' : 'empty') : '',
    };
  }

  /* 当前该高亮哪一行：最后一个 time <= t 的行。二分而不是线性 ——
   * timeupdate 每秒触发 4 次，长歌词（几百行）线性扫会明显拖慢滚动。 */
  function activeIndex(lines, tMs) {
    if (!lines || !lines.length) return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= tMs) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  return { build, parseTagged, mergeTranslation, activeIndex, toMs };
});
