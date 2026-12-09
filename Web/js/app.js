/* 源阅 · 装配层：启动 / 事件绑定 / 页面导航 / 更新检查 / 后台桥
 *
 * 唯一知道「谁跟谁在哪一步接起来」的地方。业务实现全在同目录其它模块里。
脚本顺序：本文件必须最后加载 —— 末尾会同步调用 init()。
 *
 * 在 index.html 中的加载次序：10 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

/* ⚠️ 导航委托必须**先**注册：init() 要等 IDB、`/api/sources` 与 saveSources()，慢网络下这个窗口能到秒级；
 * 窗口内点「浏览 / 搜索 / 书源」会因监听器还没挂上而**完全无反应**（点了没反应、且控制台零报错，最难查）。
 * bind() 只做监听注册与 .onclick 赋值，各处理器都在事件发生时才读 state，因此提前调用是安全的。 */
async function init(){try{bind();await withTimeout(idb.open());await withTimeout(migrateFromLocalStorage());state.books=(await db.get('books')||[]).map(b=>b&&b.id?{...b,addedAt:b.addedAt||Date.now()}:{...b,id:b.id||crypto.randomUUID(),addedAt:Date.now()});state.sources=await restoreSources();state.preferences={...state.preferences,...await db.get('preferences')};state.recent=await withTimeout(db.getRecent(),5000,[])||[];
/* 书源**只存本地**（2026-10-26 用户定调：不放入服务器）。
 * 真源 = 浏览器 IDB / localStorage；这里不再 GET /api/sources 做磁盘合并。
 * 服务端 data/sources.json 仍然保留，但只服务两件事：按 hostname 取请求头（Cookie/UA）、
 * 以及公网收紧态下的 /api/fetch 域名白名单 —— 都不再往客户端下发书源。 */
if(state.sources.length>1){state.sources=state.sources.filter(s=>s.bookSourceUrl!=='https://example.com');}// 已有真实书源时自动移除默认模板（防永久删除后复活）
await withTimeout(saveSources()); /* T24：后台控制台放到磁盘书源合并之后启动——辅助功能不得串行阻塞阅读器启动主链（boot 会读 IDB/配置，放在前面会把启动期的书源回写推迟，实测改变了首屏时序）。仍保持在 renderAll 之前，避免已保存的偏好/字号出现闪烁。*/ try{await bootAdminConsole();}catch(err){console.error('[后台] 启动失败:',err);} /* 账号与同步（sync.js）：同样放在启动主链之后。它是辅助功能，且**未登录过的浏览器一个账号请求都不发**（只读一次 localStorage 记账），因此不会给首屏时序与「零网络请求」类基准引入额外请求。 */ try{if(window.YRSync)window.YRSync.boot();}catch(err){console.error('[同步] 启动失败:',err);} state.booksReady=true;renderAll();checkAllBookUpdates().catch(()=>{});}catch(err){console.error('[init] 初始化失败:',err);const grid=$('#book-grid');if(grid)grid.innerHTML=`<div class="load-error"><p>应用初始化失败，书架暂时无法使用。</p><p>请按 F12 打开控制台，把红色错误信息截图发给开发者。</p><p style="font-size:12px;opacity:.7">${htmlEscape(String(err?.message||err).slice(0,200))}</p></div>`;}}// 打开网页时自动检查书架更新（后台执行，不阻塞渲染）
/* 统一轻提示 toast（2026-10-22）。
 *
 * 背景：全站原有 **17 处 `alert()`**（app 4 / download 4 / shelf 5 / sources-panel 4）。
 * 原生 alert 在移动端样式割裂、**同步阻塞主线程**（必须点确定才继续），而需要用户做决定的地方
 * 早就有自绘的 `modal()` / `askConfirm()` —— 说明能力有，只是没接到这些"看一眼就够"的反馈上。
 *
 * 分工：**不需要用户决策**的结果反馈用 toast；需要确认/输入才用 askConfirm / modal。
 * 实现要点：
 *   · 单容器 + 只保留最新一条，避免多层弹窗叠在屏幕上；
 *   · `role=status` + `aria-live=polite`：读屏能播报且不打断当前朗读；
 *   · 先 append 再加 `is-in` 类，让 CSS transition 有起点（否则直接出现，没有过渡）；
 *   · 消失走 transition + 移除节点，不硬 `display:none`（动画不会卡在中间）；
 *   · 尊重 `prefers-reduced-motion`（样式里关掉 transition）。 */
let _toastTimer = 0;
function toast(msg, opts) {
  const text = String(msg == null ? '' : msg).trim();
  if (!text) return;
  const o = opts || {};
  let host = $('#toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  // 只保留最新一条：连续操作（批量删除等）不该堆出十几层提示
  host.innerHTML = '';
  const el = document.createElement('div');
  el.className = 'toast' + (o.kind === 'error' ? ' toast--error' : o.kind === 'success' ? ' toast--success' : '');
  el.textContent = text;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add('is-in'));
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => {
    el.classList.remove('is-in');
    setTimeout(() => el.remove(), 220);
  }, Number(o.ms) || 3000);
}

/* 骨架屏片段（2026-10-22）。
 * 原来首屏与搜索等待期都是**空容器**（只有一行文字），视觉上像"没反应"。
 * 骨架给的是形状：用户一眼能看出"内容马上就来"，而且布局不跳动。
 * 尺寸与真实卡片一致（封面比例 0.72 + 两行文字），所以替换时不会跳版。 */
function skeletonCards(n, extra) {
  const count = Math.max(1, Math.min(12, Number(n) || 4));
  let out = '';
  for (let i = 0; i < count; i++) {
    out += '<div class="skel-card' + (extra ? ' ' + extra : '') + '" aria-hidden="true">' +
      '<div class="skel skel-cover"></div>' +
      '<div class="skel skel-line"></div>' +
      '<div class="skel skel-line skel-line--short"></div>' +
      '</div>';
  }
  return '<div class="skel-grid">' + out + '</div>';
}

/* 键盘可达性（2026-10-22）。
 * 现状：书卡是 <article>，`tabindex` 全站 **0 处** —— Tab 键永远聚焦不到，
 * 屏幕阅读器虽有 57 个 aria-* 却进不去这些卡片。目录项是 <button> 本来就可达，这里跳过。
 * 这里统一处理：书卡（[data-book] / [data-detail]）按 Enter / Space 等同点击；
 * Esc 关闭目录抽屉。焦点环由 styles.css 的 :focus-visible 负责。 */
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    const findBar = $('#find-bar');
    if (findBar && !findBar.hidden) { findClose(); e.preventDefault(); return; }
    const panel = $('#toc-panel');
    if (panel && !panel.hidden) { closeToc(); e.preventDefault(); }
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const hit = e.target.closest ? e.target.closest('[data-book],[data-detail]') : null;
  if (!hit) return;
  if (hit.tagName === 'BUTTON' || hit.tagName === 'A') return; // 原生可聚焦元素自己会 click
  e.preventDefault();
  hit.click();
});

/* 相对时间（2026-10-22）。原来书架和最近阅读只显示"上次读到第 N 章"，没有时间维度，
 * 用户看不出"这本书多久没碰了"。口径：刚刚 / N 分钟前 / N 小时前 / N 天前 / M月D日。
 * 放在 app.js 并导出，是因为书架、最近阅读、门户三处都要用同一套说法（口径不同更糟）。 */
function relTimeText(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + ' 小时前';
  const day = Math.floor(hr / 24);
  if (day < 7) return day + ' 天前';
  const d = new Date(t);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

function bind(){document.addEventListener('click',e=>{const navHit=e.target.closest('nav [data-page], .brand[data-page]');const page=navHit?.dataset.page;if(page==='reader')goReader();else if(page)showPage(page);if(e.target.closest('#next-content'))flowGoNext();if(e.target.closest('#prev-content'))flowGoPrev();const fRetry=e.target.closest('[data-flow-retry]');if(fRetry)flowRetryByKey(fRetry.dataset.flowRetry);});$('#add-source').onclick=()=>sourceModal();$('#import-source').onclick=()=>$('#source-file').click();$('#export-source').onclick=exportSources;$('#source-file').onchange=importSourceFile;$('#check-sources').onclick=checkAllSources;/* 书源排序（2026-10-13）：点列头切换排序列与升降序；拖动卡片由 sources-panel 的 enableDragSort 负责 */const srcSortBar=$('#source-sort-bar');if(srcSortBar)srcSortBar.addEventListener('click',e=>{const b=e.target.closest('[data-sort-col]');if(b)setSourceSortCol(b.dataset.sortCol);});const catSortEl=$('#category-sort');if(catSortEl)catSortEl.onchange=e=>setCategorySortMode(e.target.value);$('#load-categories').onclick=loadCategories;$('#search-btn').onclick=doSearch;$('#check-updates').onclick=()=>checkAllBookUpdates(true);$('#search-input').onkeydown=e=>{if(e.key==='Enter')doSearch()};$('#detail-back').onclick=()=>showPage(state.detailFrom==='search'?'search':'browse');$('#detail-read').onclick=e=>{const i=+e.currentTarget.dataset.idx;if(Number.isFinite(i))jumpToc(i);};$('#add-book').onclick=()=>bookModal();$('#add-to-shelf').onclick=()=>{Promise.resolve(addCurrentBookToShelf()).then(res=>{if(res&&!res.ok&&res.msg)toast(res.msg);}).catch(err=>toast('加入书架失败：'+((err&&err.message)||err)));};$('#download-book').onclick=()=>{onDownloadClick().catch(err=>{console.error('[下载] 失败:',err);toast('下载出错：'+((err&&err.message)||err));});};$('#recent-clear').onclick=async()=>{if(!state.recent.length){toast('还没有阅读记录。');return;}if(await askConfirm('清空最近阅读？',`将移除全部 ${state.recent.length} 条阅读记录。书架里的书不受影响。`,{okText:'清空记录',danger:true}))recentClear().catch(err=>console.error('[最近阅读] 清空失败:',err));};$('#shelf-manage').onclick=()=>setShelfManage(!state.shelfManage);
/* 换源（2026-10-22）：只在批量管理里选中恰好 1 本时可用，具体校验在 openSourceSwitch 内 */
const swSrc=$('#shelf-switch-source');if(swSrc)swSrc.onclick=()=>openSourceSwitch();
/* 章节内查找（2026-10-22）：不改正文 DOM，只用 Highlight API 上色。
   输入 200ms 防抖（长章单字搜索会造上千个 Range）；Esc 关闭由上面的 keydown 统一处理。 */
const rfBtn=$('#reader-find');if(rfBtn)rfBtn.onclick=()=>findOpen();
const fInput=$('#find-input');
if(fInput)fInput.oninput=()=>{clearTimeout(bind._ft);bind._ft=setTimeout(()=>findRun(fInput.value),200);};
const fPrev=$('#find-prev');if(fPrev)fPrev.onclick=()=>findJump(-1);
const fNext=$('#find-next');if(fNext)fNext.onclick=()=>findJump(1);
const fClose=$('#find-close');if(fClose)fClose.onclick=()=>findClose();
/* 书架搜索/排序（2026-10-22）：输入 160ms 防抖，与目录搜索同一个节奏值。
   两者都只改 state.shelfQuery/shelfSort 再重画 —— 绝不重排 state.books（见 shelfRows 注释）。 */
const sqEl=$('#shelf-query');if(sqEl)sqEl.oninput=()=>{clearTimeout(bind._sqt);bind._sqt=setTimeout(()=>{state.shelfQuery=sqEl.value;renderBooks();},160);};
const ssEl=$('#shelf-sort');if(ssEl)ssEl.onchange=()=>{state.shelfSort=ssEl.value;renderBooks();};
/* 书架备份（2026-10-22）：导出直接生成文件下载；导入走隐藏 file input，
   选完立刻清空 value，否则同一个文件第二次选不会触发 change。 */
const exLib=$('#export-library');if(exLib)exLib.onclick=()=>exportLibrary();
const imLib=$('#import-library'),imFile=$('#import-library-file');
if(imLib&&imFile){imLib.onclick=()=>imFile.click();imFile.onchange=e=>{const f=e.target.files&&e.target.files[0];if(f)importLibrary(f);e.target.value='';};}$('#shelf-exit').onclick=()=>setShelfManage(false);$('#shelf-select-all').onclick=()=>shelfSelectAll();$('#shelf-delete-selected').onclick=()=>{if(!state.shelfSelect.size){toast('请先选择要删除的书籍。');return;}deleteBooks([...state.shelfSelect]).catch(err=>console.error('[书架] 删除失败:',err));};$('#back-shelf').onclick=()=>{openReaderSettings(false);if(state.readerBack==='detail'){closeToc();showPage('book-detail');return;}closeToc();const back=state.readerBack==='recent'?'recent':'shelf';showPage(back);if(back==='shelf')renderBooks();};$('#prev-chapter').onclick=()=>changeChapter(-1);$('#next-chapter').onclick=()=>changeChapter(1);$('#open-source-page').onclick=openSourcePage;$('#open-toc').onclick=()=>{$('#toc-panel').hidden?openToc():closeToc()};$('#close-toc').onclick=closeToc;const tocOrderBtn=$('#toc-order');if(tocOrderBtn)tocOrderBtn.onclick=toggleTocOrder;
// T08：大列表事件委托（书架 / 书源 / 详情章节目录 / 阅读器目录 / 搜索结果），避免上千按钮逐个绑定；目录搜索输入 160ms 防抖
$('#book-grid').addEventListener('click',e=>{const gs=e.target.closest('[data-action="goto-search"]');if(gs){showPage('search');const si=$('#search-input');if(si)setTimeout(()=>si.focus(),60);return;}const del=e.target.closest('[data-action="del-book"]');if(del){deleteBooks([del.dataset.bookId]).catch(err=>console.error('[书架] 删除失败:',err));return;}const b=e.target.closest('[data-book]');if(!b)return;if(state.shelfManage){shelfToggleSelect(b.dataset.bookId);return;}// 管理模式点卡片 = 勾选，不进入阅读
openBook(+b.dataset.book).catch(err=>console.error('[书架] 打开失败:',err));});
// 最近阅读：点卡片续读，「✕」从记录里移除（卡片与删除按钮同在一个 #recent-list 容器内，统一委托）
$('#recent-list').addEventListener('click',e=>{const del=e.target.closest('[data-action="del-recent"]');if(del){recentRemove(del.dataset.recentId).catch(err=>console.error('[最近阅读] 移除失败:',err));return;}const card=e.target.closest('[data-recent]');if(!card)return;resumeRecent(+card.dataset.recent).catch(err=>console.error('[最近阅读] 续读失败:',err));});
$('#source-list').addEventListener('click',e=>{const pc=e.target.closest('[data-proxy-cycle]');if(pc){cycleProxy(+pc.dataset.proxyCycle);return;}const check=e.target.closest('[data-check-source]');if(check){runCardCheck(+check.dataset.checkSource);return;}const edit=e.target.closest('[data-edit-source]');if(edit){sourceModal(+edit.dataset.editSource);return;}const del=e.target.closest('[data-del-source]');if(del){const at=+del.dataset.delSource,gone=state.sources[at];state.sources.splice(at,1);logAct('source','source.delete',gone?.bookSourceName||('-'+at),'ok','从书源列表移除');saveSources().then(renderSources);return;}const en=e.target.closest('[data-enable-source]');if(en){const at=+en.dataset.enableSource;if(state.sources[at]){state.sources[at].enabled=true;logAct('source','source.enable',state.sources[at].bookSourceName||(''+at),'ok','重新启用该书源');saveSources().then(renderSources);}}});
$('#category-list').addEventListener('click',e=>{/* 上移/下移（仅手动排序模式下渲染出来）。必须先判掉：这些按钮与分类按钮同级，
 * 若落到下面 `closest('[data-category]')` 的分支会变成「点了排序却加载了分类」。 */
const mv=e.target.closest('[data-move-category]');if(mv){moveCategoryByOffset(+mv.dataset.moveCategory,+mv.dataset.moveDir);return;}const b=e.target.closest('[data-category]');if(!b)return;const entries=state._currentCategories,source=state._currentCategorySource;if(!entries||!source)return;loadCategory(source,entries[+b.dataset.category]);});
// T34 拆页：搜索页与浏览页各自挂委托（原来两件事混装在一页、挂在一个委托上）。分页与卡片进详情都按页归属，
// 详情页再由 state.detailFrom 决定「← 返回搜索 / 返回浏览」回到哪一页 —— 两个入口都能原样回到自己那页。
$('#search').addEventListener('click',e=>{const go=e.target.closest('[data-action="goto-browse"]');if(go){showPage('browse');return;}/* 无结果时的「用更短关键词重搜」：直接改输入框再搜，省掉用户手动删字 */const sh=e.target.closest('[data-action="search-short"]');if(sh){const inp=$('#search-input');if(inp)inp.value=sh.dataset.kw||'';doSearch();return;}const pg=e.target.closest('[data-action="search-pg"]');if(pg){const si=+pg.dataset.sourceIdx,pgIdx=+pg.dataset.pg;if(Number.isFinite(si)&&Number.isFinite(pgIdx)){/* 只就地重画 #search-results：不动 #search-status（它描述的是整轮搜索，与翻页无关），也不依赖 searchMemo.results —— 旧实现用它重渲染，而「逐源结算的 partial 阶段」它还是 null，点页码会把已出的结果整片清空 */state.searchPage[si]=Math.max(0,pgIdx);renderSearchGridInto(_searchRendered);return;}}const card=e.target.closest('[data-detail]');if(!card)return;const si=card.dataset.source==null?-1:+card.dataset.source;const s=si>=0?state.sources[si]:null;if(s){state.detailFrom='search';loadBookDetail(s,card.dataset.detail);}});
$('#browse').addEventListener('click',e=>{const vb=e.target.closest('#explore-view [data-view]');if(vb){switchExploreView(vb.dataset.view);return;}const epg=e.target.closest('[data-action="explore-pg"]');if(epg){setExplorePage(epg.dataset.pg);return;}const card=e.target.closest('[data-detail]');if(!card)return;const s=state._currentCategorySource;if(s){state.detailFrom='browse';loadBookDetail(s,card.dataset.detail);}});
$('#toc-search').oninput=e=>{clearTimeout(bind._td);bind._td=setTimeout(()=>renderToc(e.target.value),160)};
$('#chapter-list').addEventListener('click',e=>{const b=e.target.closest('[data-chapter]');if(!b)return;state.readerBack='detail';const s=state.remoteInfo?.source||state.sources[0];loadRemoteChapter(s,b.dataset.chapter,b.textContent);});
// T30 章节分页条：委托挂在分页条本身（容器在 index.html 里静态存在；万一旧 HTML 里没有该节点，静默跳过而不是让整个脚本启动即崩）
const chapterPagerEl=$('#chapter-pager');if(chapterPagerEl)chapterPagerEl.addEventListener('click',e=>{const b=e.target.closest('[data-action="chapter-pg"]');if(b&&!b.disabled)setChapterPage(b.dataset.pg);});
$('#toc-list').addEventListener('click',e=>{const all=e.target.closest('[data-toc-all]');if(all){state.tocAll=true;renderToc($('#toc-search')?$('#toc-search').value:'',{scrollToCurrent:true});return;}const b=e.target.closest('[data-toc]');if(b)jumpToc(+b.dataset.toc);});$('#font-size').oninput=e=>updatePrefs({fontSize:+e.target.value});/* 正文字体（需求1）：设置页与阅读面板两处下拉共用同一个偏好键 fontFamily，任一处改动后 applyPrefs 会把两处一起回填 */const rfSetting=$('#reader-font');if(rfSetting)rfSetting.onchange=e=>updatePrefs({fontFamily:e.target.value});const rfPanel=$('#rs-font-family');if(rfPanel)rfPanel.onchange=e=>updatePrefs({fontFamily:e.target.value});$('#line-height').oninput=e=>updatePrefs({lineHeight:+e.target.value/10});$('#theme').onchange=e=>updatePrefs({theme:e.target.value});$('#paragraph-spacing').oninput=e=>updatePrefs({paragraphSpacing:+e.target.value});$('#t2s').onchange=async e=>{await updatePrefs({t2sEnabled:e.target.checked});rerenderCurrentContent()};/* 详情页目录搜索：输入 160ms 防抖（与阅读页目录抽屉同一个值）。
 * ⚠️ 判据只在 setChapterQuery 里（标题 contains、忽略大小写），这里不做任何过滤逻辑 ——
 *    事件层一旦自己也开始筛选，两处口径就会漂移。 */
$('#chapter-search').oninput=e=>{clearTimeout(bind._cs);bind._cs=setTimeout(()=>setChapterQuery(e.target.value),160);};$('#chapter-search-clear').onclick=()=>clearChapterQuery();/* 阅读设置面板（顶栏「Aa 设置」）：面板只改 / 只显示 preferences，不持有自己的数字。 */$('#open-reader-settings').onclick=()=>openReaderSettings();$('#close-reader-settings').onclick=()=>openReaderSettings(false);$('#reader-settings').addEventListener('click',e=>{const chip=e.target.closest('[data-rs-theme]');if(chip){updatePrefs({theme:chip.dataset.rsTheme});return;}const st=e.target.closest('[data-rs]');if(!st)return;const a=st.dataset.rs;if(a==='font-inc')rsBump('font',1);else if(a==='font-dec')rsBump('font',-1);else if(a==='line-inc')rsBump('line',1);else if(a==='line-dec')rsBump('line',-1);else if(a==='para-inc')rsBump('para',1);else if(a==='para-dec')rsBump('para',-1);});// T21：净化词管理（总开关 / 添加 / 内联编辑 / 启停 / 删除 / 预设导入 / 清空 / 试一下）
$('#purify-enabled').onchange=e=>savePurify({enabled:e.target.checked}).catch(err=>console.error('[净化] 保存失败:',err));
$('#purify-add-form').onsubmit=e=>{e.preventDefault();addPurifyRule().catch(err=>console.error('[净化] 添加失败:',err));};
$('#purify-list').addEventListener('change',e=>{onPurifyListChange(e).catch(err=>console.error('[净化] 更新失败:',err));});
$('#purify-list').addEventListener('click',e=>{onPurifyListClick(e).catch(err=>console.error('[净化] 删除失败:',err));});
$('#purify-preset').onclick=()=>importPurifyPreset().catch(err=>console.error('[净化] 导入失败:',err));
$('#purify-clear').onclick=()=>clearPurifyRules().catch(err=>console.error('[净化] 清空失败:',err));
$('#purify-test-run').onclick=()=>runPurifyTest();$('#seamless').onchange=e=>onSeamlessToggle(e.target.checked);
$('#purify-sample').oninput=()=>{clearTimeout(bind._pt);bind._pt=setTimeout(runPurifyTest,300);};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('#toc-panel').hidden)closeToc()});trackScroll();}
/* 真实用户手势只认**输入事件**（滚轮 / 触摸 / 方向键），绝不能拿「scrollY 变了」当判据：
 * 布局抖动同样会改变 scrollY 并派发 scroll（最典型的就是浏览器滚动锚定把视口往下拖，见 styles.css），
 * 那 1px 的夹紧回读也照样是一次 scroll。把抖动当成新手势，程序就会自己把上一章的手势越记越多，
 * 补判定于是每隔一个冷却期（350ms）就吞一章：实测用户在文档底部**手都没动**，
 * 程序自己从第 4 章一路吞到第 11 章，页面上一直显示「正在预加载下一章」
 * —— 正是用户报的「跳到下一章最末尾 + 一直在预加载下一章」。 */
function trackScroll(){
  let ticking=false;
  const onScroll=()=>{
    if(!readerPageActive())return;
    const cur=state.current;
    if(cur&&cur.book>=0){clearTimeout(cur._st);cur._st=setTimeout(()=>{if(flowCanMeasure())cur.scrollTop=flowScrollInSeg()},300);}
    else if(flowOn())recentTouch();
    if(ticking)return;ticking=true;
    requestAnimationFrame(()=>{ticking=false;if(!flowOn())return;flowSync();if(Date.now()<flowQuietUntil)return;flowMaybeExtend();});
  };
  const markGesture=()=>{
    const f=state.flow;
    if(f)f._gestureAt=Date.now();
    if(!flowOn())return;
    flowScheduleSettle();
    /* 视口已经在文档最底部时，继续滚轮 / 按方向键**不会派发 scroll 事件**（位置没变），
     * 只靠 onScroll 驱动的续接会永久停摆：实测底部连续 17 次滚轮一次都没续接上，
     * 用户看到的是「读到章末就滚不动了」。此前这个死区被「视口被拖到新底部」的缺陷顺手填上了
     * （拖拽本身会派发 scroll），把拖拽修掉之后它才暴露出来。
     * 这里是**输入事件**驱动的，天然不可能自激；频率由 flowMaybeExtend 内部的冷却期（350ms）兜住。 */
    flowMaybeExtend();
  };
  window.addEventListener('scroll',onScroll,{passive:true});
  window.addEventListener('wheel',()=>{if(readerPageActive())markGesture();},{passive:true});
  window.addEventListener('touchstart',()=>{if(readerPageActive())markGesture();},{passive:true});
  let touchY=0;
  window.addEventListener('touchmove',e=>{if(!readerPageActive())return;const t=e.touches&&e.touches[0];if(!t)return;if(touchY)markGesture();touchY=t.clientY;},{passive:true});
  window.addEventListener('touchend',()=>{touchY=0;},{passive:true});
  window.addEventListener('keydown',e=>{if(readerPageActive()&&/^(PageDown|PageUp|ArrowDown|ArrowUp|Home|End| )$/.test(e.key))markGesture();});
  window.addEventListener('resize',()=>{if(flowOn()&&readerPageActive())flowSync(true);},{passive:true});
}
function readerPageActive(){const el=document.getElementById('reader');return !!el&&el.classList.contains('active');}
/* 模块外壳接入点（2026-10-17）：目标页属于**另一个**模块时，先把模块容器切过去。
 * 判据来自 YRShell 对 DOM 的推导（`.module[data-module]` 下的 `section.page`），
 * 这里不写死任何页名 —— 新增模块只要照抄 index.html 的结构，本函数一个字都不用改。
 * ⚠️ 只在跨模块时才调 setModule（keepPage）：「页怎么切」仍由下面两行统一负责，
 *    不在 setModule 里再切一次，否则两处各切一通，后写的赢，NavReader 之类会闪。
 * ⚠️ 页签高亮收紧成 `[data-page]`：音乐/听书的页签同样带 data-page，共用这条规则；
 *    原写法 `nav button` 会把不带 data-page 的按钮一起 toggle 成 false（无害，但会误清状态）。 */
function showPage(id){const from=document.querySelector('.page.active')?.id||'';if(from==='reader'&&id!=='reader'){saveReaderSpot();saveProgress();recentSaveNow().catch(()=>{});}const _mod=(window.YRShell&&window.YRShell.moduleOfPage(id))||null;if(_mod&&window.YRShell.currentModule()!==_mod)window.YRShell.setModule(_mod,true);document.querySelectorAll('.page').forEach(x=>x.classList.toggle('active',x.id===id));document.querySelectorAll('nav button[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===id));if(id==='reader'){if(state.contentDirty){state.contentDirty=false;rerenderCurrentContent();}restoreReaderSpot();}if(id==='recent')renderRecent();updateNavReader();if(id==='book-detail')updateDetailBack();if(id==='admin'&&typeof AdminConsole!=='undefined'&&AdminConsole.onPageShow)AdminConsole.onPageShow().catch(err=>console.error('[后台] 渲染失败:',err));}
// 导航「阅读」入口：本次会话读过 或 有可续读的历史会话时出现（阅读是一个可随时切回的窗口）
function updateNavReader(){const b=$('#nav-reader');if(!b)return;b.hidden=!(state.flow?.segs?.length||state.preferences.readerSession);}
function renderAll(){renderBooks();renderRecent();renderSources();renderBrowseSources();applyPrefs();renderPurify();updateNavReader();if(typeof renderReadingStats==='function')renderReadingStats();}
// T34 详情页返回入口：两个来源页共用同一个按钮，文案与目标都随来源变（静态 HTML 里的默认文案是「返回浏览」）
function updateDetailBack(){const b=$('#detail-back');if(!b)return;const to=state.detailFrom==='search'?'search':'browse';b.textContent=to==='search'?'← 返回搜索':'← 返回浏览';}
// 导航「阅读」入口：本次会话读过就直接切回（位置由 restoreReaderSpot 还原）；
// 刷新/重开后没有内存态，则按 readerSession 指针从最近阅读里恢复。
async function goReader(){
  if(state.flow?.segs?.length){showPage('reader');return;}
  const s=state.preferences.readerSession;
  if(s?.id){const i=state.recent.findIndex(x=>x.id===s.id);if(i>=0&&await resumeRecent(i))return;}
  showPage('reader');
}
/* ===== 增量功能：T01 存储迁移 ===== */
async function migrateFromLocalStorage(){
  /* 可重入的「IDB 空 → 用 localStorage 快照补」。
   *
   * 原实现有一次性的 `yuanread.migrated==='1'` 早退（2026-12-09 修）：IDB 被浏览器清掉
   * （iOS Safari 的 7 天 ITP、用户清站点数据、换浏览器 profile）之后，标记还在、快照也在，
   * 但因为「已经迁移过」直接 return —— 书源/书架明明有备份却不恢复，随后 init 里的
   * saveSources() 把空集合写回 IDB，**备份也被覆盖成空**，等于把可恢复的状态永久删掉。
   * 现在不靠标记做恢复判断：每个集合各自「IDB 为空且快照非空 → 补」，天然幂等。
   * 快照里是空数组（用户真的删光了）时不补，语义与「从没存过」一致。 */
  const database=await idb.open();if(!database)return;// IDB 不可用：静默降级 localStorage
  try{
    const books=readLS('books')||readLS('books-backup'),sources=readLS('sources')||readLS('sources-backup'),prefs=readLS('preferences');
    if(Array.isArray(books)&&books.length){const existing=await idb.getAll('books');if(!existing||!existing.length)await idb.putAll('books',books.map((b,i)=>({...b,id:b.id||crypto.randomUUID(),addedAt:b.addedAt||(Date.now()-(books.length-i))})));}
    if(Array.isArray(sources)&&sources.length){const existing=await idb.getAll('sources');if(!existing||!existing.length)await idb.putAll('sources',sources.map(normalizeSource));}
    if(prefs&&typeof prefs==='object'){const existing=await idb.get('preferences','main');if(!existing)await idb.put('preferences',{key:'main',value:prefs});}
    localStorage.setItem('yuanread.migrated','1');
  }catch{/* 迁移失败不阻断：后续读取仍可降级 localStorage */}
}

/* 书源的读取顺序（2026-12-09）：IDB → localStorage 快照 → 示例源。
 *
 * 为什么不能只读 IDB：`db.get('sources')` 在 IDB 被清空后返回 `[]`（不是 null），
 * 而 `[] || [sampleSource]` 会**留下空数组**（空数组是真值），接着 init 无条件调用
 * saveSources() 把它写回 IDB 与 localStorage —— 用户的全部书源就这样变成 0 条，
 * 且没有任何报错（界面看起来只是「书源没了」，像自己删的）。
 * 所以这里显式按优先级回落，并且**只要拿到的不是空集合就立刻回写一份**，
 * 让 IDB 与 localStorage 重新一致；两者都空才落到示例源。 */
async function restoreSources(){
  const fromIdb=await db.get('sources');
  const fromLs=readLS('sources');
  const pick=Array.isArray(fromIdb)&&fromIdb.length?fromIdb
    :Array.isArray(fromLs)&&fromLs.length?fromLs
    :[sampleSource];
  const rows=pick.map(normalizeSource);
  if(Array.isArray(fromIdb)&&!fromIdb.length&&Array.isArray(fromLs)&&fromLs.length){
    console.warn('[书源] IDB 为空，已从本地快照恢复 '+fromLs.length+' 条（上次可能是浏览器清理了存储）');
  }
  return rows;
}
const UPDATE_CHECK_INTERVAL=10*60*1000;
// 单本更新检查：重拉目录，按 href 增量对比；目录头部插入新章节时重新定位当前阅读位置，防止进度错位。
async function checkBookUpdate(book){
  if(!book?.remote||!book.sourceUrl||!book.source)return{ok:false,error:'非远程书籍，跳过'};
  const fresh=await fetchBookToc(book.source,book.sourceUrl);
  if(!fresh.length)throw new Error('页面未匹配到目录');
  const oldHrefs=new Set(book.chapters.map(c=>c.href));
  const added=fresh.filter(c=>!oldHrefs.has(c.href)).length;
  book.lastCheckAt=Date.now();
  if(added>0){
    const oldIndex=book.progress?.chapterIndex||0;
    const currentHref=book.chapters[oldIndex]?.href;
    book.chapters=fresh;
    book.newChaptersCount=(book.newChaptersCount||0)+added;
    if(currentHref){
      const newIndex=fresh.findIndex(c=>c.href===currentHref);
      if(newIndex>=0&&book.progress){
        const delta=newIndex-oldIndex;
        book.progress.chapterIndex=newIndex;
        if(Array.isArray(book.progress.readChapters)){
          book.progress.readChapters=book.progress.readChapters.map(idx=>idx+delta).filter(idx=>idx>=0&&idx<fresh.length);
        }
      }
    }
    await saveBooksQueue();
  }
  return{ok:true,added};
}
/* 检查更新的调度（2026-12-05 重写）：从「串行 + 每本固定等 1.5s」改成「小并发 + 只按站点限速」。
 *
 * 原来的 1.5s 是「对站点友好」的粗粒度手段：不管 20 本书来自 20 个不同站点、还是同一个站，
 * 一律先等 1.5s —— 而书架上绝大多数是前者，等于白等 28 秒。现在只有**同一个站点**连续请求
 * 才插入间隔，不同站点互不等待；全局并发 4（手机上一次检查的观感从「一分钟」降到「十几秒」）。
 * 单本失败不阻断整轮、进度条持续更新，这两点与原实现一致。 */
const UPDATE_CONCURRENCY = 4;
const UPDATE_HOST_GAP_MS = 600;

function hostOfUrl(url) {
  try { return new URL(url, location.href).host; } catch { return ''; }
}

/* 同一 host 的请求串成一条链，链上前一个结束后再等 gapMs 才轮到下一个。
 * 不同 host 各有一条链，互不阻塞 —— 这就是「按站点友好」而不是「全局限速」。 */
function makeHostPacer(gapMs) {
  const tail = new Map();
  return function pace(host) {
    if (!host) return Promise.resolve();
    const prev = tail.get(host) || Promise.resolve();
    tail.set(host, prev.then(() => new Promise((r) => setTimeout(r, gapMs))));
    return prev;
  };
}

/* 固定并发的工作池：不引第三方库，语义也足够 —— 每个 runner 自己从游标取下一个任务。 */
async function runPool(items, limit, worker) {
  let next = 0;
  const runners = [];
  const count = Math.max(1, Math.min(limit, items.length));
  for (let k = 0; k < count; k++) {
    runners.push((async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        await worker(items[i], i);
      }
    })());
  }
  await Promise.all(runners);
}

async function checkAllBookUpdates(manual = false) {
  const books = state.books.filter((b) => b.remote && b.sourceUrl && b.source);
  if (!books.length) { if (manual) updateStatusLine('书架上没有远程书籍，无需检查更新。', true); return; }
  const now = Date.now();
  /* 非手动触发时先按周期过滤，避免「每隔十分钟全量扫一遍」的常态开销；
   * 手动点「检查更新」则无视周期，用户点它就是要现在查。 */
  const todo = manual ? books : books.filter((b) => !(b.lastCheckAt && now - b.lastCheckAt < UPDATE_CHECK_INTERVAL));
  if (!todo.length) { updateStatusLine('刚检查过，稍后再试。', true); return; }

  const pace = makeHostPacer(UPDATE_HOST_GAP_MS);
  let updated = 0, failed = 0, changed = false, done = 0;
  const total = todo.length;

  await runPool(todo, UPDATE_CONCURRENCY, async (b) => {
    await pace(hostOfUrl(b.sourceUrl));
    try {
      const r = await checkBookUpdate(b);
      if (r.ok && r.added > 0) { updated++; changed = true; }
    } catch { failed++; }
    done++;
    /* 每两本刷一次状态行：并发下逐本刷只会让文字闪成马赛克，且 DOM 写入本身有成本。 */
    if (done % 2 === 0 || done === total) updateStatusLine(`正在检查更新（${done}/${total}）…`);
  });

  if (changed) renderBooks();
  updateStatusLine(failed ? `检查完成：${updated} 本书有新章节，${failed} 本检查失败。` : updated ? `检查完成：${updated} 本书有新章节。` : '检查完成：所有书籍均为最新。', true);
  if (manual) logAct('book', 'book.update', `${books.length} 本远程书`, 'ok', `${updated} 本有新章节，${failed} 本失败`);
}
/* T24 后台启动的可达性守卫（2026-09-14 修）
 * admin-ui.js 在 index.html 里排在 app.js 之后（末尾才挂 window.AdminConsole），
 * 而 init() 是 app.js 末尾同步调用的。init() 的 await 链（IDB 打开、书源 GET+PUT）走宏任务，
 * 多数情况下 admin-ui.js 已经在它之前执行完；但偶尔 init() 先跑到调用点，window.AdminConsole
 * 仍是 undefined，直接 .boot() 就抛 TypeError: Cannot read properties of undefined (reading 'boot')。
 * 2026-09-14 全量回归里 qa-shelf-delete 偶发命中，表现为控制台一条「[后台] 启动失败」，
 * 且后台 A.booted 长期为 false —— 要等用户首次点进「后台」页才被 onPageShow 懒加载。
 * 用 DOMContentLoaded 当闸门：它保证所有 parser-blocking script 都已执行完，AdminConsole 必然已挂上。
 * 守卫只在 AdminConsole 缺失时才 await，脚本正常时这条分支不进，对启动时序零影响。 */
async function bootAdminConsole(){
  if(!window.AdminConsole&&document.readyState==='loading'){
    await new Promise(r=>document.addEventListener('DOMContentLoaded',r,{once:true}));
  }
  if(!window.AdminConsole)throw new Error('admin-ui.js 未加载（window.AdminConsole 缺失）');
  await window.AdminConsole.boot();
}
init();

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'init',{configurable:true,enumerable:true,get:()=>init,set:v=>{init=v;}});
Object.defineProperty(window,'bind',{configurable:true,enumerable:true,get:()=>bind,set:v=>{bind=v;}});
Object.defineProperty(window,'trackScroll',{configurable:true,enumerable:true,get:()=>trackScroll,set:v=>{trackScroll=v;}});
Object.defineProperty(window,'readerPageActive',{configurable:true,enumerable:true,get:()=>readerPageActive,set:v=>{readerPageActive=v;}});
Object.defineProperty(window,'showPage',{configurable:true,enumerable:true,get:()=>showPage,set:v=>{showPage=v;}});
Object.defineProperty(window,'updateNavReader',{configurable:true,enumerable:true,get:()=>updateNavReader,set:v=>{updateNavReader=v;}});
Object.defineProperty(window,'renderAll',{configurable:true,enumerable:true,get:()=>renderAll,set:v=>{renderAll=v;}});
Object.defineProperty(window,'bootAdminConsole',{configurable:true,enumerable:true,get:()=>bootAdminConsole,set:v=>{bootAdminConsole=v;}});
/* toast 必须导出：download/shelf/sources-panel 三个文件都改成了裸名调用 toast()。
 * 漏了这行不会报语法错，而是那些文件第一次弹提示时抛 ReferenceError（同 reader.js 的坑）。 */
Object.defineProperty(window,'toast',{configurable:true,enumerable:true,get:()=>toast,set:v=>{toast=v;}});
/* skeletonCards 同样要导出：shelf.js / search.js 都要用它拼骨架。
 * （这已经是同一个坑第三次：IIFE 内定义的跨文件函数，漏导出就是运行时 ReferenceError。） */
Object.defineProperty(window,'relTimeText',{configurable:true,enumerable:true,get:()=>relTimeText,set:v=>{relTimeText=v;}});
Object.defineProperty(window,'skeletonCards',{configurable:true,enumerable:true,get:()=>skeletonCards,set:v=>{skeletonCards=v;}});

/* 网络状态条（2026-10-22）。
 * 原来全站**没有任何 `navigator.onLine` 监听**：断网时用户只会撞到各种通用错误文案，
 * 分不清是「网断了」还是「产品坏了」，也不知道该等一等还是该去查 WiFi。
 * 行为：离线时顶部常驻一条；恢复后先把文案改成「网络已恢复」，1.8s 再收起 ——
 * 直接消失会让人不确定到底是恢复了还是提示被吞了。 */
function initNetBar(){
  const bar=$('#net-bar');
  if(!bar)return;
  const sync=()=>{
    if(!navigator.onLine){bar.textContent='网络已断开，部分内容可能加载失败';bar.hidden=false;return;}
    if(!bar.hidden){bar.textContent='网络已恢复';setTimeout(()=>{bar.hidden=true;},1800);}
    else bar.hidden=true;
  };
  window.addEventListener('online',sync);
  window.addEventListener('offline',sync);
  sync();
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initNetBar);else initNetBar();
})();
