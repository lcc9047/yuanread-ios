/* 阅读页「沉浸式全屏」+ 右下角悬浮操作仓（2026-11-02）
 *
 * 用户口径：「阅读的时候滚动应该是全屏，设置改成图标，放到最下角」，参考主流阅读软件。
 *
 * 三条交互（与主流阅读器一致）：
 *   ① 向下滚 → 收起顶部两条栏（.topbar 与 .reader-tools 改为浮层后本来就不占位，
 *      这里额外收掉 .reader-footer），正文铺满整屏；
 *   ② 向上滚（累计 ≥80px）或**点正文中间** → 呼出；
 *   ③ 右下角常驻三个悬浮图标：Aa（阅读设置）/ ☰（目录）/ ⋯（其余操作）。
 *
 * 🔴 为什么单独一个文件而不是塞进 reader.js：reader.js 已 814 行，
 *    `qa-app-modules` 的「单文件 ≤600 行」早就在红；再往里堆只会让那个数更难收敛。
 *    本文件**不新增任何页面全局**（整段匿名 IIFE），`eslint.globals` 计数不变。
 *
 * 🔴 为什么按钮是「转发 .click()」而不是重写逻辑：
 *    那些按钮（#open-reader-settings / #open-toc / #prev-chapter / #next-chapter …）
 *    在 app.js 里都是 `el.onclick=...` 直接绑定，元素搬进弹出层后仍然有效 ——
 *    用程序化 click 转发，等于零改动复用，不会出现「两份逻辑各改一半」的漂移。
 */
(function () {
  'use strict';

  var body = document.body;
  var dock = document.getElementById('rd-dock');
  var menu = document.getElementById('rd-menu');
  if (!dock || !menu) return;                 /* 老页面（没有这套结构）直接不启用 */

  /* ---------- 当前书源字段（2026-12-02） ---------- */
  /* 阅读页工具条标题下面那行小字：正在读的是哪个书源。
   * 为什么加这个字段：多书源同名书 + 换源之后，「这本眼下到底从哪个站抓的」界面上无处可查，
   * 只能点「原网页 ↗」跳出去才知道。常显一行名字比点两次更直接。
   *
   * 🔴 取值必须按顺序试三级，少一级就有书显示空白：
   *   ① `state.remoteInfo.source` —— 远程阅读时由 catalog.js / shelf.js 写入，含 bookSourceName；
   *   ② `state.books[cur].source` —— 远程书入架时存的就是**书源对象**（shelf.js:589 `source: r.source`）；
   *   ③ `state.books[cur].sourceName` —— **整本下载**的书只有这个**字符串**字段，压根没有 `source`
   *      （download.js 构造的 book：`{sourceUrl, sourceName, localContent…}`）。
   *      漏掉它正好在「下载到本地」这类书上空白 —— 而那是最需要标注来源的场景（离线看的是谁家的书）。
   *   另外 `source` 与 `sourceName` 类型不同（对象 / 字符串），取值要分别处理，
   *   不能一句 `s.bookSourceName` 糊过去：字符串上取 `.bookSourceName` 恒为 undefined。
   * 三级都取不到就整行隐藏，不留空壳占位 —— 否则工具条会凭空多出一条空白把标题顶偏。 */
  var srcEl = document.getElementById('reader-source');
  var srcTitleEl = document.getElementById('reader-title');

  /* 书源对象或纯字符串 → 显示名。两种形态都在生产数据里真实存在（见上面 ①③）。 */
  function nameOf(v) {
    if (!v) return '';
    if (typeof v === 'string') return v;
    return v.bookSourceName || v.name || '';
  }

  function sourceNameOf() {
    var st = window.state;
    if (!st) return '';
    var s = st.remoteInfo && st.remoteInfo.source;
    var b = null;
    if (!s && st.current && typeof st.current.book === 'number') {
      b = st.books && st.books[st.current.book];
      s = b && b.source;
    }
    var n = nameOf(s) || (b && b.sourceName) || '';
    return n ? String(n) : '';
  }

  function syncSource() {
    if (!srcEl) return;
    var n = sourceNameOf();
    if (srcEl.textContent !== n) srcEl.textContent = n;
    srcEl.hidden = !n;
    /* 隐藏时把 title 一并清掉：hidden 不显示 tooltip，留着不影响观感，但会留下「这一行
     * 明明没显示、却挂着上一本书源名」的不一致状态 —— 将来判据从 hidden 换成 display 就会露出来。 */
    if (n) srcEl.title = '当前书源：' + n; else srcEl.removeAttribute('title');
  }

  /* 🔴 为什么不在这 5 个加载路径里各插一行：`#reader-title` 每换一章都会被重写
   * （catalog.js 两处、flow.js 一处），而 remoteInfo 在这些写入**之前**就已经更新好了。
   * 于是「标题变 ⇒ 顺手取一次书源」是唯一不用散点改动、也不会漏掉新增加载路径的时机。 */
  if (srcTitleEl && window.MutationObserver) {
    new MutationObserver(syncSource)
      .observe(srcTitleEl, { childList: true, characterData: true, subtree: true });
  }
  syncSource();

  /* 自动收放的方向锁：每次切换后 600ms 内不再响应，
   * 否则「收起栏 → 文档变矮 → scrollY 被浏览器夹取 → 产生反向 delta → 又呼出」会抖。 */
  /* 🔴 沉浸式**只在手机宽度启用**（≤560px，与 styles.css 的移动端断点同一口径）。
   * 原因：宽屏下顶部栏占地可忽略，而自动收栏会打掉「滚着滚着要去点顶栏页签」的常规路径
   * （实测：qa-seamless 在阅读页滚动后点 nav[data-page=settings]，顶栏已被收起 ⇒ 点不到、
   *  后续断言全挂）。手机上有「点正文/向上滚」两条呼出路径，才适合自动收。 */
  var mqNarrow = window.matchMedia ? window.matchMedia('(max-width: 560px)') : null;
  function narrow() { return !mqNarrow || mqNarrow.matches; }

  var LOCK_MS = 600;
  var lockUntil = 0;
  function locked() { return Date.now() < lockUntil; }
  function lock() { lockUntil = Date.now() + LOCK_MS; }

  /* 滚动方向的基准量与累计量。必须声明在 setFull 之前 —— setFull 的位移补偿要就地同步它们。
   * （var 提升本来也能取到，但「声明在调用点之后」属于靠提升兜的逻辑债，改一次就顺手摆正。） */
  var lastY = window.scrollY || 0;
  var acc = 0;                                  /* 同方向的累计位移，反向即清零 */

  function isReader() {
    var el = document.getElementById('reader');
    return !!(el && el.classList.contains('active'));
  }
  function isFull() { return body.classList.contains('rd-fullscreen'); }

  /* ⚠️ 到文档最末尾时**不许**自动收放：隐藏/显示 footer 会改文档总高，
   * 在底部反复触发就是「一直闪」。这里直接跳过底部 120px。 */
  function nearBottom() {
    var docH = document.documentElement.scrollHeight;
    return window.scrollY + window.innerHeight >= docH - 120;
  }

  function closeMenu() {
    body.classList.remove('rd-menu-open');
    var b = document.getElementById('rd-dock-more');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function openMenu() {
    body.classList.add('rd-menu-open');
    var b = document.getElementById('rd-dock-more');
    if (b) b.setAttribute('aria-expanded', 'true');
  }

  /* 🔴 收/放顶栏**一律不许移动读者视口**（2026-11-25 修「手机滑动异常跳动」）。
   * 切换会改文档高度，两处叠加：
   *   ① `.topbar` 是文档流里的 `height:56px` + `position:sticky` 条，沉浸态 `display:none` ⇒ 文档矮 56px；
   *   ② 沉浸态给 `#reader` 加 `padding-top:env(safe-area-inset-top)` ⇒ iPhone 上再高约 47px。
   * 而阅读页里**所有**节点都是 `overflow-anchor:none`（styles.css 第 292 行：位置完全由 JS 负责），
   * 浏览器不会做滚动锚定补偿 ⇒ 每次收/放，正文整体上下瞬移 56~103px；滚动手势又正好是触发器，
   * 于是「一边滑一边跳」，来回滑就来回跳。实测口径：视口顶端那一段的 `getBoundingClientRect().top`
   * 在切换前后差多少，屏幕上的正文就瞬移多少。
   * 修法与 flow.js 的 `flowMutateDom` 同一套不变量：改之前记参照物在视口里的位置，改完按差值把 scrollY 拉回去。
   * 用**参照物实测**而不是写死 56px：将来哪条 CSS 再改高度会被自动吸收，不必两处同步维护。 */
  function setFull(on) {
    if (!isReader()) on = false;
    on = !!on;
    if (on === isFull()) return;                /* 幂等：同状态重复调用不该产生任何滚动 */
    var ref = document.querySelector('#reading-content .chap-seg') || document.getElementById('reading-content');
    var before = ref ? ref.getBoundingClientRect().top : null;
    body.classList.toggle('rd-fullscreen', on);
    if (on) closeMenu();
    if (before !== null && ref) {
      var d = ref.getBoundingClientRect().top - before;
      if (d) {
        window.scrollTo({ top: Math.max(0, (window.scrollY || 0) + d) });
        lastY = window.scrollY || 0;            /* 补偿本身会派发 scroll，先把基准同步掉 */
      }
    }
    acc = 0;
  }
  /* ⚠️ 点击**不受**方向锁约束：锁是为了防「收起→文档变矮→scrollY 被夹取→反向 delta」
   * 的滚动抖动，而一次点击是明确意图。反过来，点击之后要**上锁**，免得紧随的 scroll
   * 事件立刻又把它切回去。（实测：把锁也套在点击上，会出现「刚收起就点不开」的假死。） */
  function toggleFull() {
    setFull(!isFull());
    lock();
  }

  /* ---------- 右下角悬浮仓 ---------- */
  dock.addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    /* Aa / ☰ 两个按钮就是原位搬过来的 #open-reader-settings / #open-toc，
     * 各自 handler 仍在（app.js 直绑），这里**不做转发**，只处理 ⋯。 */
    if (btn.id === 'rd-dock-more') {
      e.stopPropagation();
      if (body.classList.contains('rd-menu-open')) closeMenu();
      else { setFull(false); openMenu(); }      /* 开菜单时先退出全屏，否则栏看不见 */
    }
  });

  /* ⋯ 菜单里的两个换章按钮：转发到页脚那两个（真源仍是 app.js 的 changeChapter） */
  menu.addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'rd-menu-prev' || btn.id === 'rd-menu-next') {
      var real = document.getElementById(btn.id === 'rd-menu-prev' ? 'prev-chapter' : 'next-chapter');
      closeMenu();
      if (real) real.click();
      return;
    }
    /* 点了菜单里的其它按钮（加入书架/下载/返回/查找…）：收起菜单，动作已由各自 handler 执行 */
    if (btn.closest('#rd-menu')) closeMenu();
  });

  /* 点菜单外面关掉它（捕获阶段，先于业务 handler 判断，避免误触） */
  document.addEventListener('click', function (e) {
    if (!body.classList.contains('rd-menu-open')) return;
    if (e.target.closest('#rd-menu') || e.target.closest('#rd-dock')) return;
    closeMenu();
  }, true);

  /* ---------- 点正文中间 → 呼出/收起 ---------- */
  var content = document.getElementById('reading-content');
  if (content) {
    content.addEventListener('click', function (e) {
      if (!isReader() || !narrow()) return;
      /* 正在选字（想复制）时不切；宁可少切一次也不要打断复制 */
      var sel = window.getSelection && String(window.getSelection());
      if (sel && sel.length) return;
      if (e.target.closest('a,button,input,select,textarea,label')) return;
      toggleFull();
    });
  }

  /* ---------- 滚动方向自动收放 ---------- */
  window.addEventListener('scroll', function () {
    if (!isReader() || !narrow()) return;
    var y = window.scrollY || 0;
    var dy = y - lastY;
    lastY = y;
    if (body.classList.contains('rd-menu-open')) { acc = 0; return; }
    /* 程序性定位（flow.js 的 flowScrollTo：拼接补偿 / 回收补偿 / 换章对齐）同样改 scrollY 并派发 scroll，
     * 那不代表「用户想收栏」。判据只认「最近一次程序定位的时间戳」—— 与 flow.js 的硬规则
     * 「绝不拿 scrollY 变化当手势」同源（docs/seamless-read.md §2 ③）。
     * 窗口取 300ms ≥ flow.js 的 FLOW_QUIET_MS(220)：静默期过后才算读者自己的滚动。 */
    if (Date.now() - Number(body.dataset.yrProg || 0) < 300) { acc = 0; return; }
    if (locked() || nearBottom()) { acc = 0; return; }
    if ((dy > 0 && acc < 0) || (dy < 0 && acc > 0)) acc = 0;
    acc += dy;
    if (!isFull()) {
      /* 下滚 120px 且已经离开顶部（y>240）才收 —— 刚进页面轻微下滚不该让栏消失 */
      if (acc > 120 && y > 240) { lock(); setFull(true); acc = 0; }
    } else if (acc < -80) {
      lock(); setFull(false); acc = 0;
    }
  }, { passive: true });

  /* 视口变宽（横屏 → 桌面）时立刻退出沉浸态，避免留一个没顶栏的宽屏页面 */
  if (mqNarrow && mqNarrow.addEventListener) {
    mqNarrow.addEventListener('change', function (ev) { if (!ev.matches) setFull(false); });
  }

  /* Esc 也能呼出（键盘/桌面上总得有条退路） */
  document.addEventListener('keydown', function (e) {
    if (!isFull()) return;
    if (e.key === 'Escape') setFull(false);
  });

  /* ---------- 离开阅读页必须复位 ---------- */
  /* 包一层 window.showPage：body 上的 rd-fullscreen 是全局类，
   * 不复位会让书架/搜索页也少掉顶栏（且不报错，很难发现）。
   * ⚠️ music-ui.js 也包了 showPage，两者互不冲突（各自 apply 前后串联）。 */
  if (typeof window.showPage === 'function' && !window.showPage.__rdChromeWrapped) {
    var orig = window.showPage;
    var wrapped = function (id) {
      var r = orig.apply(this, arguments);
      if (id !== 'reader') { body.classList.remove('rd-fullscreen'); closeMenu(); }
      else syncSource();   /* 进阅读页立刻对齐一次：标题可能没变（同一本书的相邻章节同名） */
      return r;
    };
    wrapped.__rdChromeWrapped = true;
    try { window.showPage = wrapped; } catch (err) { /* 只读导出就放弃，下面还有兜底 */ }
  }
  /* 兜底：点任何一个导航页签都复位（就算上面那层包不上也有效） */
  document.addEventListener('click', function (e) {
    if (e.target.closest('nav button[data-page]')) {
      body.classList.remove('rd-fullscreen');
      closeMenu();
    }
  }, true);
})();
