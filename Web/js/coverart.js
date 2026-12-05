/* 生成式封面：没有真实封面图时，用「书名 → 稳定底色 + 书名短名」拼出一张可看的占位封面。
 *
 * 为什么要有这个模块而不是各端各写一套：
 *   「同一本书在手机和浏览器上是同一个颜色」是一条**可被用户察觉**的一致性
 *   （用户确实两边都看）。哈希函数与调色板一旦各写一份，迟早分叉成
 *   「看起来像 bug 但不是 bug」的差异，而这类差异事后没人能解释。
 *   所以真值放在这里，Kotlin 侧逐条对拍（android-app/tools/gen-coverart-parity.js
 *   → app/src/test/resources/coverart-parity.json → CoverArtParityTest）。
 *
 * ⚠️ 两处实现细节是**跨语言对齐的硬约束**，改任何一处都要重跑生成脚本：
 *   ① 哈希按 **UTF-16 code unit** 逐位异或（JS `charCodeAt` ↔ Kotlin `s[i].code`）。
 *      按「字符/码点」遍历会在 emoji、异体字上分叉（书源列表里「🍊 半夏小说」真实存在）。
 *   ② FNV-1a 的 32 位乘法在 JS 里写作移位相加、在 Kotlin 里用 Int 自然溢出：
 *      两边都等价于「mod 2³²」，中间值又都落在 double 的精确整数范围内，因此逐位一致。
 */
(function () {
  'use strict';

  /* 调色板：与阅读主题同源的暖木色系，深浅交替，白字/深字都能压得住。
   * 明度刻意压在中间偏深 —— 白字小标题放上去要有对比度。 */
  var TINTS = [
    { bg: '#8c5a4a', fg: '#fdf6ee' }, // 赭
    { bg: '#4f6b7a', fg: '#f2f7f9' }, // 黛青
    { bg: '#5d7350', fg: '#f4f8f0' }, // 松绿
    { bg: '#8a6a3f', fg: '#fdf7ec' }, // 赭石
    { bg: '#6b5570', fg: '#f8f3fa' }, // 藕荷
    { bg: '#3f6b63', fg: '#f0f8f6' }, // 苔青
    { bg: '#7d4f5e', fg: '#fdf3f6' }, // 豆沙
    { bg: '#54607a', fg: '#f3f5fa' }  // 靛蓝
  ];

  /** FNV-1a 32 位。返回值是**无符号**的 32 位整数（0 … 4294967295）。 */
  function hash(s) {
    var h = 0x811c9dc5;
    var str = String(s == null ? '' : s);
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      // 等价于 h = (h * 16777619) mod 2^32：
      // 每个移位项都被 ToInt32 截断成 32 位，六项之和 |Σ| < 2^34，double 精确表示
      h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
    }
    return h >>> 0;
  }

  /** 书名 → 调色板下标（同一本书恒定）。 */
  function tintIndex(title) {
    return hash(title) % TINTS.length;
  }

  function tint(title) {
    return TINTS[tintIndex(title)];
  }

  /* 书名短名：去掉书名号与各种标点后取前两个字符。
   * 保留数字与英文（「斗破苍穹 2」→「斗破」而不是「斗破」；「Warhammer」→「Wa」）。
   * 全部是标点时回落「书」——返回空串会让封面变成一块纯色。 */
  var STRIP = /[\s《》〈〉「」『』【】〔〕()（）\[\]{}：:·、，,。.！!？?“”"'\u2018\u2019\u201C\u201D\-—_/\\|~～*#]/g;

  function monogram(title) {
    var s = String(title == null ? '' : title).replace(STRIP, '');
    return s ? s.slice(0, 2) : '书';
  }

  /* ── 封面块的 HTML ──
   *
   * 版式与 Kotlin 侧 [BookCover.GeneratedFace] 同一套（左侧书脊 / 居中短名 / 底部书名 + 作者），
   * 字号比例也是同一组数（0.20 / 0.105 / 0.082 × 宽度）—— 用 CSS 容器查询单位 `cqw` 表达，
   * `1cqw = 容器宽度的 1%`，所以同一份样式在三列网格的小卡片和详情页大封面上都成立。
   * 写死 px 会让小卡片上的字溢出去。
   *
   * ⚠️ 真图是**叠在**生成式封面之上的一层，而不是「有图就不画封面」：
   *   · 图在下载中/403/超时时，用户看到的是这本书该有的颜色与书名，而不是灰框或裂图；
   *   · `onerror` 里只做 `this.remove()`，于是失败态就是「底下那张生成式封面」——
   *     不需要任何 JS 状态，也不需要记住哪些 URL 已经失败过。
   *
   * ⚠️ 这一层必须依赖 core.js 的 `htmlEscape` / `attr`（书名与 URL 都来自站点，是不可信输入），
   *   因此 index.html 里 coverart.js 必须排在 core.js **之后**。 */
  function faceHtml(title, author) {
    var mono = monogram(title);
    var a = String(author == null ? '' : author);
    return '<span class="cover-mono" aria-hidden="true">' + htmlEscape(mono) + '</span>'
      + '<span class="cover-title">' + htmlEscape(title) + '</span>'
      + (a ? '<span class="cover-author">' + htmlEscape(a) + '</span>' : '');
  }

  /**
   * 一本书的封面块（含外框 div）。
   *
   * @param {string} title 书名（决定底色与短名，也是可访问性上的图片说明）
   * @param {string} author 作者，可为空
   * @param {string} url 真实封面地址，可为空 —— 空就不叠图，直接用生成式封面
   * @param {string} extra 追加的类名。网格卡片用默认的 `cover--poster`（竖版 0.72）；
   *   列表行传 `cover--thumb`（42px 小方块，只显示短名）——
   *   宽度只有 42px 时书名按比例只有 4px，等于一团墨点，不如只留短名。
   */
  function blockHtml(title, author, url, extra) {
    var t = tint(title);
    var src = String(url == null ? '' : url);
    var cls = 'cover cover--poster' + (extra ? ' ' + extra : '');
    var img = src
      ? '<img class="cover-img" src="' + attr(src) + '" alt="" loading="lazy" decoding="async"'
        + ' referrerpolicy="no-referrer" onerror="this.remove()">'
      : '';
    // 图片放在最后：它与生成式封面重叠，DOM 顺序 + z-index 一起保证它压在上一层
    return '<div class="' + cls + '" style="background:' + t.bg + ';color:' + t.fg + '">'
      + faceHtml(title, author) + img + '</div>';
  }

  window.CoverArt = {
    TINTS: TINTS,
    hash: hash,
    tintIndex: tintIndex,
    tint: tint,
    monogram: monogram,
    faceHtml: faceHtml,
    blockHtml: blockHtml
  };
})();
