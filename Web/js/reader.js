/* 源阅 · 阅读层：正文渲染 / 净化 / 目录面板 / 阅读偏好
 *
 * 阅读页的一切表现层代码。净化规则编译带正则缓存，正文净化是逐段 element-wise 的。
 *
 * 在 index.html 中的加载次序：9 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

// 换章：无缝续读开启时走章节流（下/上一章优先「滚到已拼接的相邻章」，没有才加载），关闭时是原有的单章切换
function changeChapter(n){
  if(flowOn()&&readerPageActive())return n>0?flowGoNext():flowGoPrev();
  const cur=state.current;
  if(cur&&cur.book>=0){const b=state.books[cur.book];const next=cur.chapter+n;if(!b?.chapters||next<0||next>=b.chapters.length)return;saveProgress();cur.chapter=next;cur.scrollTop=0;cur.startAt=Date.now();renderChapter();return;}
  const r=state.remoteInfo;if(!r)return;const at=findTocIndex(r,r.lastHref,r.lastTitle),target=r.toc[at+n];if(!target)return;loadRemoteChapter(r.source,target.href,target.title);
}
function renderChapter(){const cur=state.current;if(!cur||cur.book<0||!state.books[cur.book])return;openLocalChapter(cur.chapter);}
function markChapterRead(){const cur=state.current;if(!cur||cur.book<0)return;const b=state.books[cur.book],p=b.progress=b.progress||{chapterIndex:0,scrollTop:0,totalSeconds:0,readChapters:[],updatedAt:0,status:'reading'};if(!p.readChapters.includes(cur.chapter))p.readChapters.push(cur.chapter);}
function saveProgress(){const cur=state.current;if(!cur||cur.book<0)return;const b=state.books[cur.book];if(!b?.chapters)return;const now=Date.now(),p=b.progress=b.progress||{chapterIndex:0,scrollTop:0,totalSeconds:0,readChapters:[],updatedAt:0,status:'reading'};p.chapterIndex=cur.chapter;p.scrollTop=Math.max(cur.scrollTop||0,flowScrollInSeg());p.totalSeconds+=(cur.startAt?Math.round((now-cur.startAt)/1000):0);p.updatedAt=now;flowSeenMerge(p);if(!p.readChapters.includes(cur.chapter))p.readChapters.push(cur.chapter);p.status=p.readChapters.length>=b.chapters.length?'read':'reading';cur.startAt=now;saveBooksQueue();}
function isCurrentEntry(e){const cur=state.current;if(cur&&cur.book>=0&&state.books[cur.book])return e.index===cur.chapter;const r=state.remoteInfo;return !!r&&findTocIndex(r,r.lastHref,r.lastTitle)===e.index;}
/* ── 章节内查找（2026-10-22） ──
 * 🔴 用 CSS Custom Highlight API，**完全不改正文 DOM**。
 *    `flow.js:3` 写明「拼接绝不允许移动读者视口：正文 DOM 只经 flowMutateDom 一个入口」——
 *    往 `#reading-content` 里插 `<mark>` 就是绕过它，会破坏滚动锚定与分章拼接。
 *    这里只做「遍历文本节点 → 造 Range → 交给浏览器上色」，零 DOM 变更，因此不需要
 *    flowMutateDom，也不需要事后还原。
 * 不支持的浏览器（Firefox）不装样子：直接提示用浏览器自带查找。
 * 上限 FIND_MAX=500：长章 + 单字关键词的组合能造出几千个 Range，上色会明显卡顿。 */
const FIND_HL='yr-find',FIND_HL_ACTIVE='yr-find-active',FIND_MAX=500;
let _findRanges=[],_findIdx=0,_findWord='';

function findSupported(){return !!(window.CSS&&CSS.highlights&&typeof window.Highlight==='function');}

function findCollect(q){
  const wrap=$('#reading-content');
  if(!wrap||!q)return [];
  const out=[],low=q.toLowerCase();
  const w=document.createTreeWalker(wrap,NodeFilter.SHOW_TEXT,null);
  let node;
  while((node=w.nextNode())){
    const text=node.nodeValue||'';
    if(!text)continue;
    const lowText=text.toLowerCase();
    let from=0,at;
    while((at=lowText.indexOf(low,from))>=0){
      const r=document.createRange();
      try{r.setStart(node,at);r.setEnd(node,at+q.length);}catch{break;}
      out.push(r);
      if(out.length>=FIND_MAX)return out;
      from=at+Math.max(1,q.length);
    }
  }
  return out;
}

function findPaint(){
  if(!findSupported())return;
  if(!_findRanges.length){CSS.highlights.delete(FIND_HL);CSS.highlights.delete(FIND_HL_ACTIVE);return;}
  CSS.highlights.set(FIND_HL,new window.Highlight(..._findRanges));
  const cur=_findRanges[_findIdx];
  if(cur)CSS.highlights.set(FIND_HL_ACTIVE,new window.Highlight(cur));
}

function findClear(){
  _findRanges=[];_findIdx=0;_findWord='';
  if(findSupported()){CSS.highlights.delete(FIND_HL);CSS.highlights.delete(FIND_HL_ACTIVE);}
  const cnt=$('#find-count');if(cnt)cnt.textContent='';
}

function findRun(q){
  if(!findSupported()){if(typeof toast==='function')toast('当前浏览器不支持章节内查找，可用浏览器自带的页面查找（Ctrl+F）',{kind:'error',ms:5000});return;}
  _findWord=String(q||'');
  _findRanges=_findWord?findCollect(_findWord):[];
  _findIdx=0;
  findPaint();
  const cnt=$('#find-count');
  if(cnt)cnt.textContent=!_findWord?'':(_findRanges.length?`1/${_findRanges.length}`:'无匹配');
  if(_findRanges.length)findJump(0,true);
}

/* step 相对移动；atStart=true 表示"重新搜索后的第一次定位"，此时不移动下标，只滚过去 */
function findJump(step,atStart){
  if(!_findRanges.length)return;
  const n=_findRanges.length;
  if(!atStart)_findIdx=((_findIdx+step)%n+n)%n;
  findPaint();
  const cnt=$('#find-count');
  if(cnt)cnt.textContent=`${_findIdx+1}/${n}`;
  const r=_findRanges[_findIdx];
  try{
    const rect=r.getBoundingClientRect();
    const vh=window.innerHeight;
    // 只在目标跑出可视区时才滚，避免每按一次都把视口硬拉回中间
    if(rect.top<90||rect.bottom>vh-90)window.scrollBy({top:rect.top-vh/2,behavior:'smooth'});
  }catch{findClear();}
}

function findOpen(){
  const bar=$('#find-bar');
  if(!bar)return;
  bar.hidden=false;
  const inp=$('#find-input');
  findClear();
  if(inp){inp.value='';inp.focus();}
}

function findClose(){
  findClear();
  const bar=$('#find-bar');if(bar)bar.hidden=true;
}

function jumpToc(index){closeToc();const cur=state.current;if(cur&&cur.book>=0&&state.books[cur.book]){logAct('reader','reader.chapter',state.books[cur.book].chapters[index]?.title||('#'+index),'ok','本地书 · 目录跳转');saveProgress();openLocalChapter(index);return;}const r=state.remoteInfo,t=r?.toc?.[index];if(t?.href)loadRemoteChapter(r.source,t.href,t.title);}
// 卷/部/集标题判定：标题以「第X卷/部/集/篇」开头 **且不含章标记** 时才视为卷分组标题。
// 补「不含第X章/节/回」这个条件的原因：biquga（笔趣阁模板）的章节名形如「第五集 第六章 修行瓶颈」，
// 以集号开头但本质是章；旧判定把它们全渲染成不可点的「卷标题」（实测 771 章里 744 章点不动）。
function isVolumeTitle(t=''){const s=String(t).trim();return /^第[0-9一二三四五六七八九十百千]+[卷部集篇]/.test(s)&&!/第[0-9一二三四五六七八九十百千]+[章节回]/.test(s);}
/* 章节倒序（2026-10-21）—— **卷感知**反转。
 *
 * 为什么不能直接 entries.reverse()：卷标题（「第X卷」）是**该卷第一行的分隔符**，
 * 整体反转会把它甩到自己那卷章节的后面，渲染出来就是「章节… 第3卷 章节…」。
 * 正确做法：按卷切组 → 组顺序反转 + 组内章节反转 → 展平，卷标题始终留在自己组开头。
 *
 * 状态放 `state.tocDesc`（**会话级，不持久化**）：目录顺序是「临时想看看最新几章」的动作，
 * 存进 preferences 反而会让人下次打开以为目录缺章。要持久化得动 core.js 的
 * preferences 默认值（核心模块，另议）。
 * ⚠️ 只改渲染顺序，不改 `e.index` —— data-toc 仍指向真实章节下标，跳转不受影响。 */
function reverseByVolume(entries) {
  const groups = [];
  let cur = { vol: null, items: [] };
  for (const e of entries) {
    if (isVolumeTitle(e.title)) {
      if (cur.vol || cur.items.length) groups.push(cur);
      cur = { vol: e, items: [] };
    } else {
      cur.items.push(e);
    }
  }
  if (cur.vol || cur.items.length) groups.push(cur);
  const out = [];
  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const g = groups[gi];
    if (g.vol) out.push(g.vol);
    for (let i = g.items.length - 1; i >= 0; i--) out.push(g.items[i]);
  }
  return out;
}

/* 目录倒序偏好（2026-10-22）：上一轮刻意只放会话级（`state.tocDesc`），理由是"不想动 core.js"。
 * 但习惯用倒序的人每次都要点一下。用**独立 localStorage 键**持久化，绕开 preferences 那套
 * （它由 core.js 持有访问器，改它属于动核心模块）。key 坏了/被禁 ⇒ 静默回正序。 */
const TOC_DESC_KEY='yuanread.tocDesc';
function tocDescPref(){try{return localStorage.getItem(TOC_DESC_KEY)==='1';}catch{return false;}}
function saveTocDescPref(v){try{localStorage.setItem(TOC_DESC_KEY,v?'1':'0');}catch{/* 隐私模式写不进去就算了 */}}

function toggleTocOrder() {
  state.tocDesc = !state.tocDesc;
  saveTocDescPref(state.tocDesc);
  renderToc($('#toc-search') ? $('#toc-search').value : '');
}

/* 目录窗口化（2026-10-22）。起因：`renderToc` 原来把**全部**章节一次性塞进
 * `innerHTML`，且打开时不做任何滚动定位。实测七猫《斗罗大陆》**712 章**：
 *   · 读到第 500 章打开目录 → 列表停在**第 1 章**，要往上滑几百次；
 *   · 712 个 <button> 一次性渲染，手机上有可见掉帧。
 * 现在的策略：章节数超过阈值时，只渲染「当前章前后各一段」的窗口，上下各放一条
 * 「显示全部」；点它才全量渲染（用户明确要看全本目录时）。搜索过滤时不窗口化
 * （过滤后条数本来就少，且用户是在找特定章）。
 * ⚠️ `state.tocAll` 在每次 openToc 时重置，避免上次点过"显示全部"导致下次又慢。
 * ⚠️ 滚动定位只在 `opts.scrollToCurrent` 时才做：flow.js 在滚动过程中会调
 *    renderToc 同步高亮，若那里也跳转会跟用户抢滚动条。 */
const TOC_WIN_BEFORE=100,TOC_WIN_AFTER=300,TOC_WIN_MIN=400;

function renderToc(filter='',opts={}){
  const list=$('#toc-list'),q=filter.trim().toLowerCase();
  // 首次渲染时从 localStorage 恢复上次的排序选择（state 未定义才读，避免每次渲染都碰 storage）
  if(state.tocDesc===undefined)state.tocDesc=tocDescPref();
  const btn=$('#toc-order');
  if(btn){
    btn.textContent=state.tocDesc?'倒序':'正序';
    btn.title=state.tocDesc?'当前：倒序（点一下改回正序）':'当前：正序（点一下改成倒序）';
  }
  let entries=tocEntries();
  if(state.tocDesc)entries=reverseByVolume(entries);
  if(q)entries=entries.filter(e=>e.title.toLowerCase().includes(q));

  // 当前章在（过滤+排序后的）列表里的位置；找不到就当作从第 1 条开始
  let curPos=-1;
  for(let i=0;i<entries.length;i++){
    if(isVolumeTitle(entries[i].title))continue;
    if(isCurrentEntry(entries[i])){curPos=i;break;}
  }

  let from=0,to=entries.length;
  if(!q&&entries.length>TOC_WIN_MIN&&!state.tocAll){
    const center=curPos>=0?curPos:0;
    from=Math.max(0,center-TOC_WIN_BEFORE);
    to=Math.min(entries.length,center+TOC_WIN_AFTER);
  }
  const hiddenTop=from,hiddenBottom=entries.length-to;
  const renderRow=e=>{
    if(isVolumeTitle(e.title))return `<div class="toc-vol">${htmlEscape(e.title)}</div>`;
    return `<button data-toc="${e.index}" class="${isCurrentEntry(e)?'active':''}">${htmlEscape(e.title)}</button>`;
  };
  const parts=[];
  if(hiddenTop>0)parts.push(`<button class="toc-more" type="button" data-toc-all="1">↑ 上方还有 ${hiddenTop} 章 · 显示全部（共 ${entries.length} 章）</button>`);
  parts.push(entries.slice(from,to).map(renderRow).join(''));
  if(hiddenBottom>0)parts.push(`<button class="toc-more" type="button" data-toc-all="1">↓ 下方还有 ${hiddenBottom} 章 · 显示全部（共 ${entries.length} 章）</button>`);
  list.innerHTML=parts.join('')||'<div class="toc-empty">未找到匹配章节</div>';

  if(opts.scrollToCurrent){
    // 必须等面板显示、布局完成后再滚，否则 scrollIntoView 拿到的位置是 0
    requestAnimationFrame(()=>{
      const el=list.querySelector('button.active');
      if(el&&el.scrollIntoView)el.scrollIntoView({block:'center'});
      else list.scrollTop=0;
    });
  }
}
// 每次打开目录都回到「窗口模式」：上次点过"显示全部"不该让这次又慢一遍。
// 顺序要紧：先 hidden=false 让面板参与布局，再由 renderToc 的 rAF 去滚动定位。
function openToc(){state.tocAll=false;$('#toc-panel').hidden=false;renderToc($('#toc-search').value,{scrollToCurrent:true});$('#toc-search').focus();}
function closeToc(){$('#toc-panel').hidden=true;}

/* ── 阅读设置面板（顶栏「Aa 设置」）──
 *
 * ## 为什么面板与设置页共用 state.preferences，而不是自己存一份
 * 同一件事有两个入口时，两份状态迟早分叉：用户在阅读页把字号调到 24，回设置页看到 19，
 * 于是不敢确定哪个是真的。所以面板**只改** preferences（一律走 updatePrefs），
 * **只显示** preferences（一律由 applyPrefs 末尾调 syncReaderSettings 刷新）——
 * 面板自己不持有任何数字。
 *
 * ## 数值区间与主题清单从哪来
 * 都不在这里另写一份：区间直接从设置页那三个 `<input type=range>` 的 min/max 读，
 * 主题清单直接从 `<select id="theme">` 的 `<option>` 读。
 * 于是「面板里的加号按到顶」与「设置页滑杆拖到顶」必然是同一个数，不会各退各的界。
 * （行距那份滑杆存的是 ×10 的整数，要 ÷10 还原 —— 见 core.js 的 preferences 与
 *  android-app/tools/gen-readerprefs-parity.js 里显式记下的 rawDivisor。）
 */
function themeOptions(){const sel=$('#theme');if(!sel)return[];return[...sel.options].map(o=>({key:o.value,label:(o.textContent||'').trim()}));}
/* 正文字体族清单（需求1）：**唯一数据源是 index.html 里 `<select id="reader-font">` 的 option** ——
 * value 是偏好键（存进 preferences.fontFamily），option 的 data-stack 才是真正生效的字体栈。
 * 与 themeOptions() 同款做法：不在 JS 里另写一份清单，避免两处漂移。
 * ⚠️ 刻意存**字体栈**而非单一字体名：同一份代码要跑在桌面浏览器 / iOS / Android WebView 上，
 *    写死一个名字（如 "SimSun"）在别的平台会静默掉回浏览器默认字形。 */
function fontStacks(){const sel=$('#reader-font');if(!sel)return{};const out={};for(const o of sel.options)out[o.value]=o.dataset.stack||'';return out;}
// 键为空（= 面板里的「默认」）时返回空串 ⇒ applyPrefs 移除变量 ⇒ 落回 styles.css 的原字体栈
function fontStackOf(key){if(!key)return'';return fontStacks()[key]||'';}
/** 某个滑杆的值域，换算成 preferences 里的单位；节点缺失时返回 null（不猜，静默不动作）。 */
function rsBounds(rangeId){const el=$('#'+rangeId);if(!el)return null;const d=rangeId==='line-height'?10:1;const step=(+el.step||1)/d;return{min:(+el.min)/d,max:(+el.max)/d,step:step};}
function snap1(v){return Math.round(v*10)/10;}
function rsBump(which,dir){
  const p=state.preferences;
  if(which==='font'){const b=rsBounds('font-size');if(!b)return;updatePrefs({fontSize:Math.min(b.max,Math.max(b.min,(+p.fontSize||19)+dir*b.step))});return;}
  if(which==='line'){const b=rsBounds('line-height');if(!b)return;updatePrefs({lineHeight:snap1(Math.min(b.max,Math.max(b.min,(+p.lineHeight||1.9)+dir*b.step)))});return;}
  const b=rsBounds('paragraph-spacing');if(!b)return;
  updatePrefs({paragraphSpacing:snap1(Math.min(b.max,Math.max(b.min,(p.paragraphSpacing??1.35)+dir*b.step)))});
}
function syncReaderSettings(){
  const p=state.preferences,box=$('#rs-themes');
  if(box){/* 每次都重建：只有三个按钮，比「建一次 + 之后维护它别过期」便宜且不会过期 */
    box.innerHTML=themeOptions().map(t=>`<button type="button" class="rs-theme" data-rs-theme="${attr(t.key)}" aria-pressed="${t.key===p.theme?'true':'false'}"><span class="rs-theme-aa" aria-hidden="true">Aa</span><span class="rs-theme-name">${htmlEscape(t.label)}</span></button>`).join('');}
  /* 正文字体下拉（需求1）：选项从设置页的 #reader-font **复制**（那里才是唯一数据源），每次开面板重建。
   * 只复制 value 与显示文本，data-stack 仍留在设置页那份里 —— 生效时由 fontStackOf() 从那里取。 */
  const fsSel=$('#rs-font-family');
  if(fsSel){const src=$('#reader-font');fsSel.innerHTML=src?[...src.options].map(o=>`<option value="${attr(o.value)}">${htmlEscape((o.textContent||'').trim())}</option>`).join(''):'';/* 回填必须放在重建 option **之后**：给 <select> 赋 innerHTML 会把 value 重置回第一项，先填值再重建等于白填 */fsSel.value=p.fontFamily||'';}
  const fo=$('#rs-font-out');if(fo)fo.textContent=String(p.fontSize);
  const lo=$('#rs-line-out');if(lo)lo.textContent=String(p.lineHeight);
  const po=$('#rs-para-out');if(po)po.textContent=String(p.paragraphSpacing??1.35);
}
/** `on` 省略时按当前状态取反（「Aa 设置」按钮就是切换）。 */
function openReaderSettings(on){const el=$('#reader-settings');if(!el)return;const next=(on===undefined)?el.hidden:!!on;el.hidden=!next;if(next)syncReaderSettings();}
async function updatePrefs(v){state.preferences={...state.preferences,...v};await db.put('preferences',state.preferences);applyPrefs();// T24：设置页改动同步回后台参数（否则下次启动会被后台旧值覆盖）；内部 900ms 防抖 + 同值去重，拖滑块不会刷记录
if(typeof AdminConsole!=='undefined'&&AdminConsole.syncFromPrefs)AdminConsole.syncFromPrefs(state.preferences);}
function applyPrefs(){const p=state.preferences;/* 主题皮肤（2026-10-13）：只设 body[data-theme]，整套颜色变量由 styles.css 的变量组提供。
 * 原来这里写死一个三元背景色、再内联写到 body.style.background 与 html 级 --reader-bg —— 内联样式
 * 优先级高于 CSS 规则，会把变量组整个盖住（表现：换了主题只有正文区变、书架/搜索页纹丝不动），
 * 所以这两处内联写入必须一起去掉，只留一处就会留一半问题。 */
/* 正文字体（需求1）：选中「默认」时移除变量，落回 styles.css 里 #reading-content 的原字体栈 */const fam=fontStackOf(p.fontFamily);if(fam)document.documentElement.style.setProperty('--reader-family',fam);else document.documentElement.style.removeProperty('--reader-family');document.documentElement.style.setProperty('--reader-font',p.fontSize+'px');document.documentElement.style.setProperty('--reader-line',p.lineHeight);document.documentElement.style.setProperty('--reader-para-margin',(p.paragraphSpacing??1.35)+'em');document.documentElement.style.removeProperty('--reader-bg');// 清掉旧版本写在 html 上的内联值：现在由 body[data-theme] 变量组提供，留着旧值会盖住新皮肤
document.body.dataset.theme=p.theme;document.body.style.removeProperty('background');/* 同上：清掉旧版本写死的内联背景色（否则它会一直盖住变量组）。⚠️ 这里必须用块注释：本文件是单行多语句风格，行内用 // 会把该行后面的代码一起吃掉 */$('#font-size').value=p.fontSize;$('#font-size-out').textContent=p.fontSize+'px';$('#line-height').value=Math.round(p.lineHeight*10);$('#line-height-out').textContent=p.lineHeight;$('#theme').value=p.theme;const rfSel=$('#reader-font');if(rfSel)rfSel.value=p.fontFamily||'';const csoEl=$('#category-sort');if(csoEl)csoEl.value=(p.categoryOrder&&p.categoryOrder.mode)||'default';const ps=$('#paragraph-spacing');if(ps)ps.value=p.paragraphSpacing??1.35;const pso=$('#paragraph-spacing-out');if(pso)pso.textContent=p.paragraphSpacing??1.35;const t2sEl=$('#t2s');if(t2sEl)t2sEl.checked=!!p.t2sEnabled;const smEl=$('#seamless');if(smEl)smEl.checked=flowEnabled();const pfyEl=$('#purify-enabled');if(pfyEl)pfyEl.checked=!(p&&p.purify&&p.purify.enabled===false);/* 只同步总开关：净化词列表由 renderPurify 渲染，避免字号滑块拖动时反复重建列表 */const ev=exploreView();document.querySelectorAll('#explore-view [data-view]').forEach(b=>{const on=b.dataset.view===ev;b.classList.toggle('active',on);b.setAttribute('aria-pressed',on?'true':'false');});/* 刷新后尚未加载分类时，容器类名也要跟偏好一致，别让用户切到列表再刷新又变回网格 */const ebg=$('#browse-books');if(ebg&&!((state.explore?.books||[]).length))ebg.className=ev==='list'?'book-list':'book-grid explore-grid';syncReaderSettings();}
// 把传入的正文 HTML（要么是 pickChapterContainer 的 container.innerHTML，要么是源规则抽取的片段）清洗为段落级 <p>。
// 注意：不要再二次 querySelector('#content')——上层已经定位到正文片段，再去找 #content 会把 nav/footer 卷进来（之前「多了一个」就是这条路径）。
// 入参若已是 #content 这种容器，会被这层 sanitize 处理掉外层 <div> 标签，输出仍是纯段。
function sanitizeContentForReader(rawHtml=''){
  if(!rawHtml)return '';
  // 片段级 HTML（源规则抽出 / 通用白名单匹配）：重新包一层后整体作为 doc.body 处理。
  // 若 rawHtml 含完整 <html><body>，DOMParser 会包同名 body；统一以 body 为根，不强制找 #content。
  const doc=new DOMParser().parseFromString(`<div id="__rc__">${String(rawHtml)}</div>`,'text/html');
  const root=doc.querySelector('#__rc__')||doc.body;
  root.querySelectorAll('script,style,iframe,form,input,textarea,select,button,object,embed,noscript').forEach(node=>node.remove());
  // 站点正文尾部常混入「目录 / 存书签」等导航短列表（li 空项 + 短链接）：小说正文不使用短列表，按总文本长度阈值清除
  root.querySelectorAll('ul,ol').forEach(node=>{if((node.textContent||'').replace(/\s/g,'').length<60)node.remove();});
  root.querySelectorAll('a').forEach(node=>{node.setAttribute('target','_blank');node.setAttribute('rel','noopener noreferrer');});
  // 把 14 次独立 replace 合并为 8 次：先移除带内容的 script/style，再统一转换常见块级/行内标签为换行或空。
  // 注意：这里只处理对正文排版有影响的标签，img/audio/video 等已在上面移除或不会出现在正文容器中。
  let html=root.innerHTML
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi,'')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi,'')
    .replace(/<br\s*\/?>/gi,'\n')
    .replace(/<\/p>/gi,'\n\n')
    .replace(/<p[^>]*>/gi,'')
    .replace(/<\/?(div|section|article)[^>]*>/gi,'\n')
    .replace(/<\/?span[^>]*>/gi,'')
    .replace(/\n{3,}/g,'\n\n')
    .trim();
  // 按空行重组为语义化段落：段内换行保留为 <br>，缩进与段间距交给 CSS 统一控制；
  // 站点推广/操作提示行（一秒记住域名、勿开浏览器阅读模式等）不属于正文，逐段剔除
  html=html.split(/\n{2,}/).map(seg=>seg.replace(/\n/g,'<br>').trim()).filter(Boolean).filter(seg=>!AD_LINE_RE.test(seg)).map(seg=>{
    // 分页合并标记（形如「（第 2 页）」的独立文本段）重建为带 .page-break-sep 的居中虚线分隔行。
    // 注意：上方 replace(/<p[^>]*>/gi,'') 会把插入的 <p class="page-break-sep"> 的 class 剥掉，
    // 若不在重组阶段恢复，页标样式会静默失效、退化成普通正文段落。
    const pg=seg.match(/^（第\s*\d+\s*页）$/);
    return pg?`<p class="page-break-sep">${seg}</p>`:`<p>${seg}</p>`;
  }).join('\n');
  return html;
}
// 站点噪音行特征：推广域名、阅读器操作提示（保守匹配，只命中营销/提示语，不碰正常叙述文字）
const AD_LINE_RE=/(一秒记住|新域名|本站网址|网址发布|请勿开启.{0,10}阅读模式|浏览器阅读模式|章节内容缺失)/;
/* 结构特征判广告（2026-10-22）—— 不依赖词表的那一层。
 *
 * 为什么需要它：`AD_LINE_RE` 只有 7 组特征、预设词只有 20 条，站点换个说法就漏。
 * 但广告有个**词表抓不住的结构规律**：整行就是一条链接、或整行只有分隔符、
 * 或"域名 + 推广词"同时出现。这些形态在小说叙述里几乎不可能成行出现。
 *
 * 三条判据都刻意收得很紧（"宁可漏，不可错删"）：
 *   ① 整行就是一个 URL / 域名 —— 正文不会这么排版；
 *   ② 含域名**且**含站点推广词（"本站/最新/发布/收藏/网址"）—— 缺一个都不删；
 *   ③ 整行只有分隔符（-----、====、***）—— 纯视觉噪音。
 * 反例（必须保住）：'他打开了 www.example.com 这个网站' 这类**含域名但成句**的叙述
 *   ①不匹配（整行不止域名）、②缺推广词 ⇒ 保留。
 * ⚠️ 不在这里做"点击/下载/关注"这类行为号召判定：'下载什么？'是正常对话，误删代价太大。 */
const AD_URL_ONLY_RE=/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i;
const AD_DOMAIN_RE=/(?:https?:\/\/|www\.)|[a-z0-9-]+\.(?:com|net|org|cn|cc|tv|me|info|xyz|top|vip)/i;
const AD_PROMO_RE=/(本站|最新|发布|收藏|网址|域名)/;
// 纯符号行：**整行既没有字母也没有数字**（≥3 字符）。比枚举字符集稳 ——
// 站点的装饰符五花八门（-----、====、***、☆☆☆、◆◆◆、……），枚举永远漏。
const AD_SEP_ONLY_RE=/^[^\p{L}\p{N}]{3,}$/u;
function looksLikeAdLine(plain){
  const t=String(plain==null?'':plain).trim();
  if(t.length<3)return false;
  if(AD_SEP_ONLY_RE.test(t))return true;
  // 整行 ≤ 80 才可能是"纯链接行"；长行即使有链接也更可能是正文/引用
  if(t.length<=80&&AD_URL_ONLY_RE.test(t))return true;
  if(t.length<=80&&AD_DOMAIN_RE.test(t)&&AD_PROMO_RE.test(t))return true;
  return false;
}
/* ===== 增量功能：T21 用户自定义净化词 =====
 * 数据结构（持久化在 preferences.purify，随阅读偏好一起写 IDB preferences/main + localStorage yuanread.preferences）：
 *   preferences.purify = {
 *     enabled: true,                     // 总开关：false 时全部规则休眠、正文原样输出
 *     rules: [{
 *       id:      'pf_xxx',               // 稳定标识：列表编辑/删除按 id 定位，避免下标错位
 *       word:    '笔趣派',                // 净化词（字面量；首尾空白自动去除；不解析为正则）
 *       match:   'contains' | 'exact',   // 匹配方式：包含匹配（默认）/ 精确匹配（整行等值）
 *       scope:   'line' | 'word',        // 过滤方式：移除整行（默认）/ 仅删除该词本身
 *       enabled: true,                   // 单条启停（与总开关是「与」关系）
 *       at:      1757680000000          // 创建时间戳
 *     }]
 *   }
 * 匹配语义：一律按**字面量**比较（用户输入绝不当作正则执行，避免元字符误伤与回溯风险）；比较时大小写不敏感
 *           （中文无影响，英文站点同一广告词大小写常不一致）。
 * 过滤粒度：以「行」为最小单位（段内 <br> 分隔视为独立行）。规则之间是「或」关系，任一命中即处理：
 *           scope=line → 整行丢弃；scope=word → 从行内删除所有命中词（删空则整行丢弃）。
 * 安全兜底：整章正文若被清空，则回退输出原始正文并提示，防止宽泛规则把书读成白屏。
 * 层次关系：书源规则的 ##正则## 与 sanitizeContentForReader 的 AD_LINE_RE 仍在各自层先执行，本模块只叠加在渲染前。
 */
const PURIFY_MATCHES=['contains','exact'],PURIFY_SCOPES=['line','word'];
// 预设净化词：只收录「几乎不可能出现在小说叙述里」的站点推广/导航短语，避免一键导入就误删正文。
const PURIFY_PRESET=[
  {word:'一秒记住',match:'contains',scope:'line'},
  {word:'请记住本站',match:'contains',scope:'line'},
  {word:'记住本书首发域名',match:'contains',scope:'line'},
  {word:'手机版阅读网址',match:'contains',scope:'line'},
  {word:'手机用户请浏览',match:'contains',scope:'line'},
  {word:'全文字更新',match:'contains',scope:'line'},
  {word:'更新最快',match:'contains',scope:'line'},
  {word:'无弹窗',match:'contains',scope:'line'},
  {word:'txt下载',match:'contains',scope:'line'},
  {word:'笔趣派',match:'contains',scope:'line'},
  // 2026-10-22 补三条高频站点广告语。筛选标准不变：**几乎不可能出现在小说叙述里**
  // （"本章未完"是分页广告、"请收藏本站/最新网址"是导航语，正常正文不会这么写）。
  {word:'本章未完',match:'contains',scope:'line'},
  {word:'请收藏本站',match:'contains',scope:'line'},
  {word:'最新网址',match:'contains',scope:'line'},
  /* 2026-10-22 用户点名要过滤的三类（色情/有声书/加速器推广）。
   * ⚠️ 刻意**不收录裸词**「AV」「加速器」：purifyLine 的 contains 是 `low.includes(word)`，
   *    · 'av' 会命中 have / leave / travel / save 等**所有**含 av 的英文行；
   *    · '加速器' 在科幻/网游小说里是正经正文词（粒子加速器、网游加速器）。
   *    所以只收「带上下文、正常叙述不会这么写」的短语。漏网的让用户发原句再加。 */
  {word:'激情AV',match:'contains',scope:'line'},
  {word:'免费看AV',match:'contains',scope:'line'},
  {word:'AV在线',match:'contains',scope:'line'},
  {word:'有声小说免费',match:'contains',scope:'line'},
  {word:'免费听书',match:'contains',scope:'line'},
  {word:'加速器免费',match:'contains',scope:'line'},
  {word:'加速器下载',match:'contains',scope:'line'}
];
function purifyNewId(){return 'pf_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,7);}
// 读取并规整净化配置：脏数据（非数组 / 缺字段 / 空词 / 完全重复项）都在这里收敛，调用方不必再判空。
function normalizePurifyRules(list){
  if(!Array.isArray(list))return [];
  const out=[],seen=new Set();
  for(const it of list){
    if(!it||typeof it!=='object')continue;
    const word=String(it.word==null?'':it.word).trim();
    if(!word)continue;
    const match=PURIFY_MATCHES.includes(it.match)?it.match:'contains';
    const scope=PURIFY_SCOPES.includes(it.scope)?it.scope:'line';
    const key=word.toLowerCase()+'\u0001'+match+'\u0001'+scope;
    if(seen.has(key))continue;
    seen.add(key);
    out.push({id:String(it.id||purifyNewId()),word,match,scope,enabled:it.enabled!==false,at:Number(it.at)||0});
  }
  return out;
}
function purifyConfig(){
  const raw=state.preferences&&state.preferences.purify;
  const cfg=raw&&typeof raw==='object'?raw:{};
  /* 首次使用自动载入预设词（2026-10-22）。
   *
   * 修的问题：净化开关默认是 on，但规则默认是空数组 ⇒ `compilePurify` 里
   * `if(!rules.length) return null` 直接短路 ⇒ **一条都不过滤**。
   * 表现就是"净化开着，但广告行照样出现"，看起来像不支持自动过滤。
   * 而 `PURIFY_PRESET` 那 10 条只是设置页里的"一键导入"候选，不点就不生效。
   *
   * 现在的语义：**从未保存过 rules 字段** ⇒ 用预设词；一旦用户增删过任何一条，
   * `cfg.rules` 就是数组 ⇒ 完全以用户编辑为准，不再自动注入（删掉的预设不会复活）。
   * id 用 `preset_<下标>` 固定，避免每次渲染重新生成导致列表项"跳动"。
   * ⚠️ 这里只读不写 state：真要落库仍由设置页的保存动作完成。 */
  const list=Array.isArray(cfg.rules)?cfg.rules
    :PURIFY_PRESET.map((p,i)=>({...p,id:'preset_'+i,at:0}));
  return {enabled:cfg.enabled!==false,rules:normalizePurifyRules(list)};
}
// 按语义预编译规则：命中判定不再逐行 filter/字符串比较；返回 null = 无需净化（默认无规则时零开销短路）。
function compilePurify(cfg){
  const all=cfg&&Array.isArray(cfg.rules)?cfg.rules:[];
  const rules=(cfg&&cfg.enabled!==false?all:[]).filter(r=>r&&r.word&&r.enabled!==false);
  // structural：结构特征判定（整行链接 / 分隔符 / 域名+推广词），**不依赖词表**，默认开启。
  // 单独一个开关，便于出问题时只关这一层而不影响用户自定义词。
  // ⚠️ 必须同时受总开关约束：cfg.enabled=false 时整块净化休眠（含结构判定），
  //    否则"关掉净化"却还在删行 —— 用户会以为关不掉。
  const on=!(cfg&&cfg.enabled===false);
  const c={dropContains:[],dropExact:[],wordDel:[],structural:on&&!(cfg&&cfg.structural===false)};
  for(const r of rules){
    const low=String(r.word).toLowerCase();
    if(r.scope==='word')c.wordDel.push({raw:String(r.word),low,match:r.match==='exact'?'exact':'contains'});
    else if(r.match==='exact')c.dropExact.push(low);
    else c.dropContains.push(low);
  }
  const ready=c.dropContains.length||c.dropExact.length||c.wordDel.length;
  // 没有用户词但结构判定在 ⇒ 仍要返回对象（原来这里 return null 会把结构判定一起跳过）
  return (ready||c.structural)?c:null;
}
// 净化词 → 正则：只转义元字符，规则本身绝不当模式解析（杜绝用户输入触发回溯爆炸）
function purifyEscapeRe(s){return String(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
const PURIFY_RE_CACHE=new Map();
function purifyWordRe(word){
  const k=String(word).toLowerCase();
  let re=PURIFY_RE_CACHE.get(k);
  if(!re){if(PURIFY_RE_CACHE.size>500)PURIFY_RE_CACHE.clear();re=new RegExp(purifyEscapeRe(word),'gi');PURIFY_RE_CACHE.set(k,re);}
  re.lastIndex=0;
  return re;
}
// 纯函数：判定单行文本。null = 原样保留；{drop:true} = 丢弃整行；{text} = 用删除命中词后的文本保留。
// 挂到 window 便于离线回归测试直接调用（不依赖 DOM）。
function purifyLine(plain,c){
  if(!c)return null;
  const t=String(plain==null?'':plain);
  const low=t.toLowerCase(),trimmed=low.trim();
  if(!trimmed)return null;// 空白行不参与判定，避免把分页空行整片吃掉
  // 结构特征先跑（整行链接 / 分隔符 / 域名+推广词）—— 与用户词表是「或」关系
  if(c.structural&&looksLikeAdLine(t))return {drop:true};
  if(c.dropExact.includes(trimmed))return {drop:true};
  for(const w of c.dropContains){if(low.includes(w))return {drop:true};}
  let hit=false,out=t;
  for(const r of c.wordDel){
    if(r.match==='exact'?trimmed!==r.low:!low.includes(r.low))continue;
    hit=true;
    out=out.replace(purifyWordRe(r.raw),'');
  }
  if(!hit)return null;
  out=out.replace(/[ \t\u00a0]+/g,' ').trim();
  return out?{text:out}:{drop:true};
}
// HTML 片段取纯文本（用于匹配）：只做标签剥离 + 常见实体反转义，无需建 DOM
function purifyPlain(html){return String(html==null?'':html).replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"').replace(/&#0?39;|&apos;/gi,"'").replace(/&amp;/gi,'&');}
// 对「已清洗的段落级 HTML」做行级净化：块级叶子为一段、段内 <br> 为一行。
// 返回 {html, removed, over}：removed = 移除行数；over = 净化后正文为空（上层据此回退原内容）。
function purifyContentHtml(html,cfg){
  const c=compilePurify(cfg);
  if(!c||!html)return {html,removed:0,over:false};
  let root=null;
  try{root=new DOMParser().parseFromString('<div id="__purify__">'+html+'</div>','text/html').querySelector('#__purify__');}catch{root=null;}
  if(!root)return {html,removed:0,over:false};
  const BLOCK='p,div,li,h1,h2,h3,h4,h5,h6,figcaption,blockquote,td';
  const leaves=[...root.querySelectorAll(BLOCK)].filter(el=>!el.querySelector(BLOCK));// 只取叶子块，嵌套元素交给其内层处理，避免重复过滤
  let removed=0;
  for(const el of leaves){
    const lines=el.innerHTML.split(/<br\s*\/?>/i);
    const kept=[];
    for(const ln of lines){
      const plain=purifyPlain(ln);
      const r=purifyLine(plain,c);
      if(!r){kept.push(ln);continue;}
      if(r.drop){if(plain.trim())removed++;continue;}
      const text=String(r.text).trim();
      if(!text){if(plain.trim())removed++;continue;}
      kept.push(htmlEscape(text));
    }
    if(!kept.length){el.remove();continue;}
    const joined=kept.join('<br>');
    if(joined!==el.innerHTML)el.innerHTML=joined;
  }
  return {html:root.innerHTML,removed,over:!purifyPlain(root.innerHTML).replace(/\s/g,'')};
}
/* ===== 净化词管理界面 ===== */
function purifyStatus(text,isErr){
  const el=$('#purify-error');if(!el)return;
  el.textContent=text||'';el.hidden=!text;el.classList.toggle('bad',!!isErr);
  clearTimeout(purifyStatus._t);
  if(text)purifyStatus._t=setTimeout(()=>{el.hidden=true;},6000);
}
function renderPurify(focus){
  const list=$('#purify-list');if(!list)return;
  const cfg=purifyConfig(),rules=cfg.rules;
  const cnt=$('#purify-count');
  if(cnt)cnt.textContent=rules.length?`共 ${rules.length} 条，启用 ${rules.filter(r=>r.enabled!==false).length} 条`:'还没有净化词';
  const en=$('#purify-enabled');if(en)en.checked=cfg.enabled;
  const card=$('#purify-card');if(card)card.classList.toggle('purify-off',!cfg.enabled);
  const clr=$('#purify-clear');if(clr)clr.disabled=!rules.length;
  if(!rules.length){list.innerHTML='<p class="purify-empty">正文按原样显示。想先看效果，用下面的「试一下」贴一段正文。</p>';return;}
  const opt=(v,t,cur)=>`<option value="${v}"${v===cur?' selected':''}>${t}</option>`;
  list.innerHTML=rules.map(r=>`<div class="purify-row${r.enabled===false?' off':''}" data-id="${attr(r.id)}">
      <input class="purify-word" type="text" data-field="word" value="${attr(r.word)}" aria-label="净化词" />
      <select data-field="match" aria-label="匹配方式">${opt('contains','包含匹配',r.match)}${opt('exact','精确匹配',r.match)}</select>
      <select data-field="scope" aria-label="过滤方式">${opt('line','移除整行',r.scope)}${opt('word','仅删该词',r.scope)}</select>
      <label class="purify-enable" title="启用/停用该条"><input type="checkbox" data-field="enabled"${r.enabled!==false?' checked':''} /><span>启用</span></label>
      <button class="purify-del" type="button" data-del="${attr(r.id)}" title="删除">✕</button>
    </div>`).join('');
  if(focus){const el=list.querySelector(`[data-id="${focus.id}"] [data-field="${focus.field}"]`);if(el){el.focus();if(el.setSelectionRange&&el.type==='text')el.setSelectionRange(el.value.length,el.value.length);}}
}
// 净化规则变更后的正文生效策略：阅读页可见则立即重渲染；否则打脏标记，回到阅读页时再渲染。
// （不无条件调用 rerenderCurrentContent —— 本地书会走 renderChapter 的 scrollTo(0)，在设置页里会突然跳回顶部）
function applyPurifyNow(){
  const reading=document.getElementById('reader');
  if(reading&&reading.classList.contains('active'))rerenderCurrentContent();
  else state.contentDirty=true;
}
async function savePurify(patch,focus){
  const cur=purifyConfig();
  const next={enabled:patch.enabled!==undefined?patch.enabled:cur.enabled,rules:patch.rules!==undefined?patch.rules:cur.rules};
  await updatePrefs({purify:next});
  renderPurify(focus);
  applyPurifyNow();
}
function purifyDupIndex(rules,word,match,scope,skip){
  const low=String(word).toLowerCase();
  return rules.findIndex((r,i)=>i!==skip&&String(r.word).toLowerCase()===low&&r.match===match&&r.scope===scope);
}
async function addPurifyRule(){
  const input=$('#purify-input'),match=$('#purify-match'),scope=$('#purify-scope');
  const word=String(input&&input.value||'').trim();
  if(!word){purifyStatus('请输入净化词。',true);if(input)input.focus();return;}
  const rules=purifyConfig().rules;
  if(purifyDupIndex(rules,word,match.value,scope.value)>=0){purifyStatus('已有完全相同的净化词（同匹配方式 + 同过滤方式）。',true);return;}
  rules.push({id:purifyNewId(),word,match:match.value,scope:scope.value,enabled:true,at:Date.now()});
  if(input)input.value='';
  await savePurify({rules},{id:rules[rules.length-1].id,field:'word'});
  purifyStatus(`已添加「${word}」，当前共 ${rules.length} 条。`);
  logAct('prefs','purify.add',word,'ok',`${match.value==='exact'?'精确':'包含'}匹配，${scope.value==='line'?'移除整行':'仅删该词'}，共 ${rules.length} 条`);
}
async function onPurifyListChange(e){
  const field=e.target&&e.target.dataset?e.target.dataset.field:'';
  const row=e.target&&e.target.closest?e.target.closest('.purify-row'):null;
  if(!field||!row)return;
  const id=row.dataset.id,rules=purifyConfig().rules,at=rules.findIndex(r=>r.id===id);
  if(at<0)return;
  const next=rules.slice();
  if(field==='word'){
    const word=String(e.target.value||'').trim();
    if(!word){const gone=next.splice(at,1)[0];await savePurify({rules:next});purifyStatus(`「${gone.word}」的净化词被清空，已删除该条。`);return;}
    if(purifyDupIndex(next,word,next[at].match,next[at].scope,at)>=0){purifyStatus('已存在完全相同的规则，本次修改未保存。',true);renderPurify();return;}
    next[at]={...next[at],word};
  }else if(field==='match'||field==='scope'){
    const val=e.target.value;
    if(field==='match'&&!PURIFY_MATCHES.includes(val))return;
    if(field==='scope'&&!PURIFY_SCOPES.includes(val))return;
    if(purifyDupIndex(next,next[at].word,field==='match'?val:next[at].match,field==='scope'?val:next[at].scope,at)>=0){purifyStatus('已存在完全相同的规则，本次修改未保存。',true);renderPurify({id,field});return;}
    next[at]={...next[at],[field]:val};
  }else if(field==='enabled'){
    next[at]={...next[at],enabled:!!e.target.checked};
  }else return;
  await savePurify({rules:next},{id,field});
}
async function onPurifyListClick(e){
  const del=e.target&&e.target.closest?e.target.closest('[data-del]'):null;
  if(!del)return;
  const id=del.dataset.del,rules=purifyConfig().rules,hit=rules.find(r=>r.id===id);
  await savePurify({rules:rules.filter(r=>r.id!==id)});
  purifyStatus(hit?`已删除「${hit.word}」。`:'已删除该条净化词。');
  logAct('prefs','purify.delete',hit?hit.word:id,'ok',`剩余 ${rules.length-1} 条`);
}
async function importPurifyPreset(){
  const rules=purifyConfig().rules;
  const seen=new Set(rules.map(r=>r.word.toLowerCase()+'\u0001'+r.match+'\u0001'+r.scope));
  let added=0;
  for(const p of PURIFY_PRESET){
    const key=p.word.toLowerCase()+'\u0001'+p.match+'\u0001'+p.scope;
    if(seen.has(key))continue;
    seen.add(key);
    rules.push({id:purifyNewId(),word:p.word,match:p.match,scope:p.scope,enabled:true,at:Date.now()});
    added++;
  }
  if(!added){purifyStatus('常见净化词已全部存在，未新增。');return;}
  await savePurify({rules});
  purifyStatus(`已导入 ${added} 条常见净化词（可逐条编辑或删除）。`);
  logAct('prefs','purify.preset',`${added} 条`,'ok',`常见净化词导入，现共 ${rules.length} 条`);
}
async function clearPurifyRules(){
  const rules=purifyConfig().rules;
  if(!rules.length){purifyStatus('当前没有净化词。');return;}
  const ok=await askConfirm('清空全部净化词？',`共 ${rules.length} 条净化词将被删除，正文恢复原始输出。此操作不可撤销。`,{okText:'清空',danger:true});
  if(!ok)return;
  await savePurify({rules:[]});
  purifyStatus('已清空全部净化词。');
  logAct('prefs','purify.clear',`${rules.length} 条`,'ok','清空全部净化词，正文恢复原始输出');
}
// 试一下：用同一套 purifyLine 逐行标注，让用户在套用到整本书之前先确认规则不会误伤正文
function runPurifyTest(){
  const out=$('#purify-test-out'),src=$('#purify-sample');
  if(!out||!src)return;
  const text=String(src.value||'');
  if(!text.trim()){out.innerHTML='<p class="purify-empty">先贴一段正文（每行一句）。</p>';return;}
  const c=compilePurify(purifyConfig());
  if(!c){out.innerHTML='<p class="purify-empty">没有启用的净化词（或总开关关着），所有内容都会原样保留。</p>';return;}
  const lines=text.split(/\r?\n/);
  let dropped=0;
  const rows=lines.map(ln=>{
    const r=purifyLine(ln,c);
    if(!r)return `<div class="pf-line pf-keep">${htmlEscape(ln)||'&nbsp;'}</div>`;
    if(r.drop){dropped++;return `<div class="pf-line pf-drop">${htmlEscape(ln)}<span>整行移除</span></div>`;}
    return `<div class="pf-line pf-edit">${htmlEscape(r.text)}<span>已删除命中词</span></div>`;
  });
  out.innerHTML=`<p class="purify-count">共 ${lines.length} 行，将移除 ${dropped} 行</p>${rows.join('')}`;
}
/* ===== 增量功能：T03 翻页 ===== */
function nextLinkOf(raw,rule,pageUrl){const next=extractRuleOr(raw,rule);if(!next)return'';const pick=Array.isArray(next)?next[0]:next;if(!pick)return'';if(/^(javascript:|#)/i.test(String(pick).trim()))return'';return pick?SourceEngine.absolute(pick,pageUrl):'';}
function appendNextButton(html,nextUrl){return appendNavButtons(html,nextUrl,'');}
function appendNavButtons(html,nextUrl,prevUrl){if(!nextUrl&&!prevUrl)return html;const btns=(prevUrl?`<button id="prev-content" data-prev="${attr(prevUrl)}">上一章</button>`:'')+(nextUrl?`<button id="next-content" data-next="${attr(nextUrl)}">下一章</button>`:'');return `${html}<div class="next-content-wrap">${btns}</div>`;}
function renderNextChapter(){const r=state.remoteInfo;if(!r?.nextUrl)return;loadRemoteChapter(r.source,r.nextUrl,null);}
function renderPrevChapter(){const r=state.remoteInfo;if(!r?.prevUrl)return;loadRemoteChapter(r.source,r.prevUrl,null);}
function findTocIndex(r,href,title){if(!r?.toc?.length)return-1;if(href){const at=r.toc.findIndex(t=>t.href===href);if(at>=0)return at;}if(title){const at=r.toc.findIndex(t=>t.title===title);if(at>=0)return at;}return-1;}
function titleOfHref(href){const r=state.remoteInfo,at=findTocIndex(r,href,'');return at>=0&&r.toc[at]?.title?r.toc[at].title:'';}
/* ===== 增量功能：T06 跳转章节原网页 ===== */
function openSourcePage(){const u=state.remoteInfo?.lastHref;if(!u)return;window.open(u,'_blank','noopener');}
/* 换源 / 切回（2026-10-31）：与「原网页」同步刷新 —— 三者都只对远程书有意义。
 * 「换源」要写 b.chapters / b.progress ⇒ 必须能在书架里找到这本（currentReaderBook）；
 * 「切回」额外要求 b.prevSource 存在（只有换过源才有）。
 * ⚠️ 原实现用了 `if(!el)return`，那会让这里的刷新一起被跳过 ⇒ 改成条件块。 */
function updateSourcePageBtn(){
  const el=$('#open-source-page');
  if(el){const u=state.remoteInfo?.lastHref;el.hidden=!u;if(u)el.title=`在源站点打开本章网页：${u}`;}
  updateSwitchSourceBtns();
}
function updateSwitchSourceBtns(){
  /* 不调 currentReaderBook()：那是 shelf.js 的私有函数（没导出到 window）。
   * 这里只需「按 remoteInfo.bookUrl 在书架里找一本」，两行纯数据查询，没必要为它扩契约。 */
  const rr=state.remoteInfo;
  const b=(rr&&rr.bookUrl)?(state.books||[]).find(x=>x.remote&&String(x.sourceUrl||'')===String(rr.bookUrl)):null;
  const sw=$('#reader-switch-source');
  if(sw)sw.hidden=!b;
  const rv=$('#reader-revert-source');
  if(rv){
    const ps=b&&b.prevSource;
    rv.hidden=!ps;
    if(ps)rv.title=`切回换源前的「${(ps.source&&ps.source.bookSourceName)||'原源'}」`;
  }
}
/* ===== 增量功能：T04 设置（统一正文渲染管线） ===== */
// 管线：原始正文 → sanitizeContentForReader（结构清洗/删广告行）→ 用户净化词行级过滤 → 简繁转换 → 附净化提示
// 用户净化刻意放在「渲染前」而不是「缓存前」：章节缓存保留原始正文，改/删净化词后当前章节立即重渲染，
// 无需重新抓取站点，也不会把内容永久删掉（禁用规则即可完整还原）。
/* 图片解码下沉（预取重量分级的落地部分）：只补 decoding="async"。
 * 刻意**不加** loading="lazy" —— 本页所有节点都是 overflow-anchor:none，懒加载撑高正文没有补偿者，
 * 会把上一轮刚修好的「滑动跳动」引回来；而「预取时连图片一起下」本来就不存在（预取只存 HTML、从不渲染）。
 * 幂等：站点自己写了 decoding 就不动。 */
function renderContentPipeline(rawHtml=''){
  const base=sanitizeContentForReader(rawHtml);
  const res=purifyContentHtml(base,purifyConfig());
  let body=res.over?base:res.html;// 兜底：整章被清空 → 回退原始正文，避免用户配了宽泛规则后读到白屏
  if(state.preferences.t2sEnabled)body=t2s(body);
  const note=res.over
    ?`净化规则把本章删空了，已回退成原始正文。看看「设置 → 净化词」是不是太宽（本章命中 ${res.removed} 行）。`
    :(res.removed?`已按净化规则移除 ${res.removed} 行`:'');
  return (note?`${body}<p class="purify-note">${note}</p>`:body)
    .replace(/<img\b([^>]*)>/gi,(m,a)=>(/\bdecoding\s*=/i.test(a)?m:'<img'+a+' decoding="async">'));
}
function rerenderCurrentContent(){if(window.yrVideo?.active())return;// 视频舞台不走文本流：净化词/简繁重渲染对它无意义，且会把舞台冲掉
if(flowOn()){flowRender();return;}// 无缝续读：整条章节流一起重渲染（净化词/简繁切换后所有已拼接章节同步生效），并按锚点保持阅读位置
const cur=state.current;if(cur&&cur.book>=0&&state.books[cur.book]){renderChapter();return;}const r=state.remoteInfo;if(!r?.lastHref)return;const cached=state.chapterCache.store.get(r.lastHref);if(cached?.status==='ready')$('#reading-content').innerHTML=appendNextButton(renderContentPipeline(cached.html),cached.nextUrl);}// 10 分钟内不重复检查同一本书（自动检查生效，手动检查强制刷新）
function updateStatusLine(text,autoHide){const el=$('#update-status');if(!el)return;el.textContent=text||'';el.hidden=!text;if(autoHide){clearTimeout(updateStatusLine._t);updateStatusLine._t=setTimeout(()=>{el.hidden=true},8000);}}

/* ===== 章节进度（阅读页页脚） =====
 *
 * 从 flow.js 搬来的（原处贴着 600 行上限，见 tests/qa-app-modules.js 的 MAX_LINES）。
 * 搬过来是对的：flow.js 管「拼接与位置」，这里管「把位置显示成人话」。
 *
 * flow.js 会在**每一帧滚动**里裸名调 updateChapterProgressLabel()，所以下面三条是硬要求：
 *   ① 幂等；② 只在文案真的变了才写 DOM；③ 绝不抛（它挂在 rAF 链上，抛一次就断流）。
 * 它调用的 flowSegEl / flowAbsTop 由 flow.js 暴露 —— reader.js 排在 flow.js 之后，天然安全。 */

function updateChapterProgressLabel(){
  const el=$('#chapter-progress');if(!el)return;
  const f=state.flow,seg=f?.segs?.[f.active];
  if(!seg){el.textContent='';chapterProgressBar(null);return;}
  const total=f.kind==='local'?(state.books[state.current?.book]?.chapters?.length||0):(state.remoteInfo?.toc?.length||0);
  const pct=chapterPercent();
  const head=total?`${seg.title||''} · ${seg.index+1}/${total}`:(seg.title||'');
  const txt=(pct===null)?head:`${head} · 本章 ${pct}%`;
  // 只在文案真的变了才写 DOM：这条路径现在挂在滚动的每一帧上（见 flowSync），
  // 无脑写字节点会让「手停在原地」也每帧产生一次样式失效。
  if(el.textContent!==txt)el.textContent=txt;
  chapterProgressBar(pct);
}
/* 章内百分比：**视口顶在当前章正文里的相对位置**。
 *
 * 为什么分母是「整段高度」而不是「可滚动高度」：
 *   后者在「章比视口还短」时恒为 0（没得滚），在长章里又会把视口高度白扣掉、
 *   让数字长期虚高。整段高度这个口径单调、与「读到哪一行」的直觉一致，
 *   而且与原生侧的 `blockIndex/(块数-1)` 是**同一定义**，只是单位不同
 *   （这边是像素、那边是段块序号）—— 两版的进度条因此不会各说各话。
 *
 * 段几何量不出来时（阅读页不可见、段还是占位段）返回 null：
 * **宁可不显示，也不显示一个假数**（0% 是假事实 —— 读者可能已经读到章末）。 */
function chapterPercent(){
  const f=state.flow;if(!f?.segs?.length)return null;
  const el=flowSegEl(f.segs[f.active]);if(!el)return null;
  const h=el.getBoundingClientRect().height;
  if(!(h>0))return null;
  const off=Math.max(0,window.scrollY-flowAbsTop(el));
  return Math.max(0,Math.min(100,Math.round(off/h*100)));
}
function chapterProgressBar(pct){
  const fill=$('#chapter-progress-fill'),box=$('#chapter-progress-bar');
  if(box)box.hidden=(pct===null);
  if(!fill)return;
  const w=(pct===null?0:pct)+'%';
  if(fill.style.width!==w)fill.style.width=w;
}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'changeChapter',{configurable:true,enumerable:true,get:()=>changeChapter,set:v=>{changeChapter=v;}});
Object.defineProperty(window,'markChapterRead',{configurable:true,enumerable:true,get:()=>markChapterRead,set:v=>{markChapterRead=v;}});
Object.defineProperty(window,'saveProgress',{configurable:true,enumerable:true,get:()=>saveProgress,set:v=>{saveProgress=v;}});
Object.defineProperty(window,'jumpToc',{configurable:true,enumerable:true,get:()=>jumpToc,set:v=>{jumpToc=v;}});
Object.defineProperty(window,'renderToc',{configurable:true,enumerable:true,get:()=>renderToc,set:v=>{renderToc=v;}});
Object.defineProperty(window,'openToc',{configurable:true,enumerable:true,get:()=>openToc,set:v=>{openToc=v;}});
Object.defineProperty(window,'closeToc',{configurable:true,enumerable:true,get:()=>closeToc,set:v=>{closeToc=v;}});
/* 章节倒序（2026-10-21）必须导出：本文件是 IIFE，而 app.js 里 `btn.onclick = toggleTocOrder`
 * 是**裸名**引用。漏了这行不会报语法错，而是 bind() 执行到那一行时抛 ReferenceError
 * ⇒ **后续所有事件绑定全部中断**（点击任何按钮都没反应）——典型静默失效。 */
Object.defineProperty(window,'toggleTocOrder',{configurable:true,enumerable:true,get:()=>toggleTocOrder,set:v=>{toggleTocOrder=v;}});
Object.defineProperty(window,'reverseByVolume',{configurable:true,enumerable:true,get:()=>reverseByVolume,set:v=>{reverseByVolume=v;}});
Object.defineProperty(window,'updatePrefs',{configurable:true,enumerable:true,get:()=>updatePrefs,set:v=>{updatePrefs=v;}});
// 阅读设置面板：app.js 的事件绑定与基准脚本都要调它们
Object.defineProperty(window,'openReaderSettings',{configurable:true,enumerable:true,get:()=>openReaderSettings,set:v=>{openReaderSettings=v;}});
Object.defineProperty(window,'syncReaderSettings',{configurable:true,enumerable:true,get:()=>syncReaderSettings,set:v=>{syncReaderSettings=v;}});
Object.defineProperty(window,'rsBump',{configurable:true,enumerable:true,get:()=>rsBump,set:v=>{rsBump=v;}});
Object.defineProperty(window,'themeOptions',{configurable:true,enumerable:true,get:()=>themeOptions,set:v=>{themeOptions=v;}});
Object.defineProperty(window,'applyPrefs',{configurable:true,enumerable:true,get:()=>applyPrefs,set:v=>{applyPrefs=v;}});
Object.defineProperty(window,'sanitizeContentForReader',{configurable:true,enumerable:true,get:()=>sanitizeContentForReader,set:v=>{sanitizeContentForReader=v;}});
Object.defineProperty(window,'normalizePurifyRules',{configurable:true,enumerable:true,get:()=>normalizePurifyRules,set:v=>{normalizePurifyRules=v;}});
Object.defineProperty(window,'compilePurify',{configurable:true,enumerable:true,get:()=>compilePurify,set:v=>{compilePurify=v;}});
Object.defineProperty(window,'purifyEscapeRe',{configurable:true,enumerable:true,get:()=>purifyEscapeRe,set:v=>{purifyEscapeRe=v;}});
Object.defineProperty(window,'purifyLine',{configurable:true,enumerable:true,get:()=>purifyLine,set:v=>{purifyLine=v;}});
// 导出 purifyConfig：净化配置的**唯一**读取口（含"首次自动载入预设词"的语义）。
// 设置页与渲染都走它，离线回归也据此断言，避免两处各读一份 state 而口径漂移。
Object.defineProperty(window,'purifyConfig',{configurable:true,enumerable:true,get:()=>purifyConfig,set:v=>{purifyConfig=v;}});
/* 章节内查找（2026-10-22）：app.js 绑定按钮时要裸名调用这四个（IIFE 必须导出）。 */
Object.defineProperty(window,'findOpen',{configurable:true,enumerable:true,get:()=>findOpen,set:v=>{findOpen=v;}});
Object.defineProperty(window,'findClose',{configurable:true,enumerable:true,get:()=>findClose,set:v=>{findClose=v;}});
Object.defineProperty(window,'findRun',{configurable:true,enumerable:true,get:()=>findRun,set:v=>{findRun=v;}});
Object.defineProperty(window,'findJump',{configurable:true,enumerable:true,get:()=>findJump,set:v=>{findJump=v;}});
Object.defineProperty(window,'findSupported',{configurable:true,enumerable:true,get:()=>findSupported,set:v=>{findSupported=v;}});
Object.defineProperty(window,'renderPurify',{configurable:true,enumerable:true,get:()=>renderPurify,set:v=>{renderPurify=v;}});
Object.defineProperty(window,'savePurify',{configurable:true,enumerable:true,get:()=>savePurify,set:v=>{savePurify=v;}});
Object.defineProperty(window,'purifyDupIndex',{configurable:true,enumerable:true,get:()=>purifyDupIndex,set:v=>{purifyDupIndex=v;}});
Object.defineProperty(window,'addPurifyRule',{configurable:true,enumerable:true,get:()=>addPurifyRule,set:v=>{addPurifyRule=v;}});
Object.defineProperty(window,'onPurifyListChange',{configurable:true,enumerable:true,get:()=>onPurifyListChange,set:v=>{onPurifyListChange=v;}});
Object.defineProperty(window,'onPurifyListClick',{configurable:true,enumerable:true,get:()=>onPurifyListClick,set:v=>{onPurifyListClick=v;}});
Object.defineProperty(window,'importPurifyPreset',{configurable:true,enumerable:true,get:()=>importPurifyPreset,set:v=>{importPurifyPreset=v;}});
Object.defineProperty(window,'clearPurifyRules',{configurable:true,enumerable:true,get:()=>clearPurifyRules,set:v=>{clearPurifyRules=v;}});
Object.defineProperty(window,'runPurifyTest',{configurable:true,enumerable:true,get:()=>runPurifyTest,set:v=>{runPurifyTest=v;}});
Object.defineProperty(window,'nextLinkOf',{configurable:true,enumerable:true,get:()=>nextLinkOf,set:v=>{nextLinkOf=v;}});
Object.defineProperty(window,'renderNextChapter',{configurable:true,enumerable:true,get:()=>renderNextChapter,set:v=>{renderNextChapter=v;}});
Object.defineProperty(window,'renderPrevChapter',{configurable:true,enumerable:true,get:()=>renderPrevChapter,set:v=>{renderPrevChapter=v;}});
Object.defineProperty(window,'findTocIndex',{configurable:true,enumerable:true,get:()=>findTocIndex,set:v=>{findTocIndex=v;}});
Object.defineProperty(window,'titleOfHref',{configurable:true,enumerable:true,get:()=>titleOfHref,set:v=>{titleOfHref=v;}});
Object.defineProperty(window,'openSourcePage',{configurable:true,enumerable:true,get:()=>openSourcePage,set:v=>{openSourcePage=v;}});
Object.defineProperty(window,'updateSourcePageBtn',{configurable:true,enumerable:true,get:()=>updateSourcePageBtn,set:v=>{updateSourcePageBtn=v;}});
Object.defineProperty(window,'renderContentPipeline',{configurable:true,enumerable:true,get:()=>renderContentPipeline,set:v=>{renderContentPipeline=v;}});
Object.defineProperty(window,'rerenderCurrentContent',{configurable:true,enumerable:true,get:()=>rerenderCurrentContent,set:v=>{rerenderCurrentContent=v;}});
Object.defineProperty(window,'updateStatusLine',{configurable:true,enumerable:true,get:()=>updateStatusLine,set:v=>{updateStatusLine=v;}});
// flow.js 在每一帧滚动里裸名调它（flow.js 排在前面，靠的就是这行把它挂成全局）。
// 漏了这行不会报语法错，只会让滚动的每一帧抛 ReferenceError —— 典型「静默失效」。
Object.defineProperty(window,'updateChapterProgressLabel',{configurable:true,enumerable:true,get:()=>updateChapterProgressLabel,set:v=>{updateChapterProgressLabel=v;}});
})();
