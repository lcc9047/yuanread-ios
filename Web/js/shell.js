/* 源阅 · 模块外壳：把「一维页列表」升级成「模块 → 页」两级导航
 *
 * 为什么要有这一层：改造前 9 个页面平铺在同一个 <main> 里，`showPage(id)` 靠
 * `.page.active` 全局切显隐、顶栏一排 7 个页签。加音乐/听书之后页签会挤到 12 个以上，
 * 且两个域的页彼此无关（点「音乐」不该看见「书源」）。
 *
 * 刻意只做三件事：① 扫描 DOM 得到「页属于哪个模块」；② 切模块容器与顶栏高亮；
 * ③ 记住每个模块最后停在哪个页。**切页、以及切页带来的业务副作用一律不在这里做**
 * ——那属于 app.js 的 showPage()（它里面有「离开 reader 要 saveReaderSpot + saveProgress」
 * 这条副作用，外壳绕过去就会丢阅读位置；这类缺陷只在「读到一半点音乐」时触发，极难复现）。
 *
 * 页 → 模块的归属**从 DOM 推导，不写死名单**：每个 .module[data-module] 下的
 * section.page 就属于它。加模块只需照抄 DOM 结构，本文件一个字都不用改。
 * 写死名单的代价是「加了页但忘了登记」——表现为点了没反应，且控制台零报错。
 *
 * 在 index.html 中的加载次序：排在 core.js 之后、app.js 之前（app.js 末尾会同步 init()，
 * 而 init() 里的 bind() 会经全局委托调到 showPage → 需要 YRShell 已经就位）。
 */

(function () {
'use strict';

/* portal 是**落地页**（首页），不是内容模块：它排在第一位，其余三个是它的入口。
 * 顶栏不再放模块按钮 —— 切模块统一走门户卡片，这样窄屏也不会挤掉小说的 7 个页签
 * （实测：3 个模块按钮会把页签条压到 67px、只剩 1 个完整页签）。 */
const MODULES = {
  portal: { label: '首页', fallback: 'home' },
  books: { label: '小说', fallback: 'shelf' },
  music: { label: '音乐', fallback: 'm-search' },
  audio: { label: '听书', fallback: 'a-home' },
};

const pageModule = new Map();   // 页 id → 模块名
const lastPage = Object.create(null); // 模块名 → 该模块最后停留的页 id
let current = 'books';

function scan() {
  pageModule.clear();
  document.querySelectorAll('.module[data-module]').forEach(box => {
    const mod = box.dataset.module;
    box.querySelectorAll('section.page').forEach(sec => {
      if (sec.id) pageModule.set(sec.id, mod);
    });
    const act = box.querySelector('.page.active');
    if (act && act.id) lastPage[mod] = act.id;
    if (box.classList.contains('active')) current = mod;
  });
}

function moduleOfPage(id) { return pageModule.get(id) || null; }
function currentModule() { return current; }
function lastPageOf(mod) {
  return lastPage[mod] || (MODULES[mod] && MODULES[mod].fallback) || null;
}

/* 只切「容器显隐 + 顶栏按钮 + 模块内 nav」。切走**之前**先把当前模块停在哪一页记下来，
 * 否则从「搜索」切去音乐再切回来会掉回书架（页的 active 会被下一次 showPage 清掉）。 */
function setModule(name, silent) {
  if (!MODULES[name]) return false;
  const prevBox = document.querySelector('.module[data-module].active');
  if (prevBox) {
    const act = prevBox.querySelector('section.page.active');
    if (act && act.id) lastPage[prevBox.dataset.module] = act.id;
  }
  document.querySelectorAll('.module[data-module]').forEach(box => {
    box.classList.toggle('active', box.dataset.module === name);
  });
  /* 顶栏页签按模块显隐：门户页上小说那 7 个页签必须消失，否则「首页」看起来像书架的附属页。 */
  document.querySelectorAll('.module-nav[data-module]').forEach(nav => {
    nav.hidden = nav.dataset.module !== name;
  });
  current = name;
  if (!silent) document.dispatchEvent(new CustomEvent('yr:module', { detail: { module: name } }));
  return true;
}

/* 顶栏模块按钮的唯一入口：刻意绕道 showPage() 去切页，让 app.js 的
 * 「离开 reader → saveReaderSpot + saveProgress + recentSaveNow」照常执行。 */
function switchTo(name) {
  if (!MODULES[name] || name === current) return false;
  const target = lastPageOf(name);
  if (target && typeof window.showPage === 'function') {
    window.showPage(target);
    return true;
  }
  return setModule(name, false);
}

/* 两个入口，都走文档级委托（门户卡片是静态 DOM，模块可能后续从别处也进来）：
 *   ① 门户卡片 [data-module-go] → 进模块
 *   ② 顶栏品牌名 #brand-home → 回门户
 *
 * ⚠️ 卡片用 data-module-go 而不是 data-module：后者是「模块容器」的标记，
 *    混用会让 closest('[data-module]') 在卡片上读到容器的语义（值为 undefined），
 *    这类命名混用排查起来极慢 —— 事件命中了，但读出来是空。
 * ⚠️ 品牌名刻意**不带 data-page**：app.js 的全局委托是
 *    `closest('nav [data-page], .brand[data-page]')`，带上了就会「回首页 + 跳书架」同时发生。 */
function bind() {
  document.addEventListener('click', ev => {
    const go = ev.target.closest('[data-module-go]');
    if (go) {
      switchTo(go.dataset.moduleGo);
      return;
    }
    if (ev.target.closest('#brand-home')) switchTo('portal');
  });
}

scan();
/* 首屏就把「模块 → 页签显隐」跑一遍：scan() 只推导归属、不动 DOM，
 * 不补这一步的话，落地在门户时顶栏那 7 个小说页签仍然亮着（看起来像首页是书架的附属页）。 */
setModule(current, true);
bind();

Object.defineProperty(window, 'YRShell', {
  configurable: true, enumerable: true,
  get: () => ({ moduleOfPage, currentModule, lastPageOf, setModule, switchTo, rescan: scan, modules: Object.keys(MODULES) }),
});
})();
