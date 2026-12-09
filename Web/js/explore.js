/* 源阅 · 浏览页：书源分类导航 + 结果分页（每页 9 本）
 *
 * 与「搜索页」是两个独立页面、两个独立模块：容器（#browse-books / #search-results）、
 * state 字段（state.explore / state.searchPage）、data-action（explore-pg / search-pg）、
 * 每页尺寸（9 / 20）全不共用。切页不重置任何一方。
 *
 * 只切分「本次已解析到的结果集」，不额外请求站点。分页状态一律进 state.preferences。
 *
 * 在 index.html 中的加载次序：5 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

/* 浏览页的书源下拉：**只列已启用的**（停用的选了就是自相矛盾 —— 用户在书源面板里
 * 已经说过「这个先别用」）。
 *
 * 🔴 option 的 `value` 必须是**原 `state.sources` 的下标**，不能用「过滤后的新下标」：
 * `loadCategories()` 是按 `state.sources[+$('#browse-source').value]` 取源的，
 * 写成新下标会在「前面有停用源」时**静默张冠李戴** —— 选了 A 却加载 B 的分类，
 * 不报错、不抛异常，只是数据不对。所以先带上下标 `{s,i}` 过滤，最后才取 `x.i`。 */
function renderBrowseSources(){const select=$('#browse-source');/* 顺序与书源页一致（同一份 preferences.sourceOrder）。
 * ⚠️ `value` 必须仍是 state.sources 的**原始下标** —— 下面的 loadCategories 用 +sel.value 去索引 state.sources。
 * ⚠️ 排序函数用 typeof 守卫：本文件在 index.html 里排在 sources-panel.js 之前，模块**求值期**它还不存在
 *    （这里只在运行期渲染时调用，所以安全）—— 与 sync.js 访问 app.js 全局同一个套路。 */
const rows=typeof sourceRowsInOrder==='function'?sourceRowsInOrder():state.sources.map((s,i)=>({s,i}));
select.innerHTML=rows.filter(x=>x.s.enabled!==false).map(x=>`<option value="${x.i}">${htmlEscape(x.s.bookSourceName||x.s.name)}</option>`).join('');}
function categoryEntries(source){const raw=String(source.exploreUrl||'').trim();if(!raw)return[];if(raw.startsWith('[')){try{const arr=JSON.parse(raw);if(Array.isArray(arr))return arr.map(x=>x&&x.title&&x.url?{name:String(x.title),url:String(x.url)}:null).filter(Boolean)}catch{/* JSON 数组解析失败时回落到下方 name::url 解析 */}}return raw.split('\n').map(line=>{const [name,url]=line.split('::');return name&&url?{name,url}:null}).filter(Boolean)}
/* 加载分类。
 *
 * 🔴 必须先判「下拉里到底有没有书源」：下拉为空时 `+$('#browse-source').value` 是
 * **`+'' === 0`（不是 NaN）**，会静默落到 `state.sources[0]`。而「下拉为空」恰恰就是
 * **所有书源都被停用**这个状态（上面 renderBrowseSources 只列启用的）—— 用户刚拿到
 * 「停用」这个能力，全停是一个很容易到达的状态。不早退的话：下拉说没有可浏览的书源，
 * 点「加载分类」却把**停用源**的分类加载出来、状态行还报「已加载 N 个分类」——
 * 正是本轮要消灭的同一类缺陷（静默用到停用源、不报错）。
 *
 * 判定必须落在**函数里**，不能只把按钮 disabled 掉：点按钮不是唯一入口（脚本、回车都行）。
 *
 * 早退时把与「当前分类源」有关的状态一并清空：`_currentCategories` / `_currentCategorySource`
 * 是 app.js 点分类按钮、点书卡片时的判据（`if(!entries||!source)return`），清掉即等于
 * 「现在没有可点、可读的东西」，而不是留着上一个源的残留。 */
/* ---- 分类显示顺序（2026-10-13）----
 * 分类条目来自书源声明的 `exploreUrl`，**列表本体不动**，只算显示顺序；顺序存
 * `preferences.categoryOrder.byUrl[书源URL]`（各源的分类清单不一样，必须按源分别记）。
 * ⚠️ 与书源排序同一个坑：分类按钮的 `data-category` 是 `entries` 的**原始下标**，
 *    排序后必须原样带走 —— 否则点「都市小说」会加载成别的分类，且完全不报错。 */
function categoryOrderCfg(srcUrl){const m=(state.preferences&&state.preferences.categoryOrder)||{},o=(m.byUrl&&m.byUrl[srcUrl])||null;return{mode:m.mode||'default',names:Array.isArray(o)?o:[]};}
function categoryRowsInOrder(entries,source){
  const url=(source&&source.bookSourceUrl)||'',cfg=categoryOrderCfg(url),rows=(entries||[]).map((e,i)=>({e,i}));
  const nm=r=>String(r.e.name||'');
  if(cfg.mode==='name')rows.sort((a,b)=>nm(a).localeCompare(nm(b),'zh-Hans-CN'));
  else if(cfg.mode==='nameDesc')rows.sort((a,b)=>nm(b).localeCompare(nm(a),'zh-Hans-CN'));
  else if(cfg.mode==='manual'){
    const at=new Map(cfg.names.map((n,i)=>[n,i])),far=Number.MAX_SAFE_INTEGER;
    rows.sort((a,b)=>(at.has(a.e.name)?at.get(a.e.name):far)-(at.has(b.e.name)?at.get(b.e.name):far));
  }
  return rows;
}
/* 只重画分类条本身。**刻意不复用 loadCategories()** —— 那个会把 `exploreState().books` 清空、
 * 把已加载的分类结果列表一并抹掉：用户只是想挪一下顺序，不该丢掉正在看的那一页书。 */
function renderCategoryList(){
  const src=state._currentCategorySource,entries=state._currentCategories||[],box=$('#category-list');
  if(!box)return;
  if(!src||!entries.length){box.innerHTML='';box.classList.remove('manual');return;}
  const mode=categoryOrderCfg(src.bookSourceUrl).mode;
  box.classList.toggle('manual',mode==='manual');
  /* 分类拖动（与书源共用同一套 pointer 实现）。容器 #category-list 是稳定的，渲染只换 innerHTML，
   * 所以监听挂一次就够 —— 用函数上的标记守住，免得每次重画都叠一串。 */
  if(!renderCategoryList._dragBound){renderCategoryList._dragBound=true;enableDragSort(box,'[data-category]',(fromIdx,toPos)=>{const rows=categoryRowsInOrder(state._currentCategories||[],state._currentCategorySource);if(rows[fromIdx])applyCategoryDrag(rows[fromIdx].i,toPos);},'xy');}
  box.innerHTML=categoryRowsInOrder(entries,src).map(r=>`${mode==='manual'?`<span class="cat-move"><button type="button" data-move-category="${r.i}" data-move-dir="-1" title="上移">↑</button><button type="button" data-move-category="${r.i}" data-move-dir="1" title="下移">↓</button></span>`:''}<button data-category="${r.i}">${htmlEscape(r.e.name)}</button>`).join('');
}
/** 分类上移/下移：以当前显示顺序为手动序列的起点，存分类**名字**序列（站点改顺序也能对上）。 */
function moveCategoryByOffset(rawIndex,dir){
  const src=state._currentCategorySource,entries=state._currentCategories||[];
  if(!src||!entries.length)return;
  const cur=categoryRowsInOrder(entries,src).map(r=>r.i),at=cur.indexOf(rawIndex);
  if(at<0)return;
  const to=at+dir;if(to<0||to>=cur.length)return;
  [cur[at],cur[to]]=[cur[to],cur[at]];
  const m=(state.preferences&&state.preferences.categoryOrder)||{};
  const byUrl=Object.assign({},m.byUrl||{});
  byUrl[src.bookSourceUrl]=cur.map(i=>entries[i]&&entries[i].name).filter(Boolean);
  updatePrefs({categoryOrder:{mode:'manual',byUrl}}).then(()=>renderCategoryList()).catch(()=>{});
}
/** 分类拖动落定：把 `fromRaw` 插到「摘掉它之后」的第 toPos 位。语义与书源那边完全一致。 */
function applyCategoryDrag(fromRaw,toPos){
  const src=state._currentCategorySource,entries=state._currentCategories||[];
  if(!src||!entries.length)return;
  const cur=categoryRowsInOrder(entries,src).map(r=>r.i),at=cur.indexOf(fromRaw);
  if(at<0)return;
  const moved=cur.splice(at,1)[0];
  cur.splice(Math.max(0,Math.min(toPos,cur.length)),0,moved);
  const m=(state.preferences&&state.preferences.categoryOrder)||{},byUrl=Object.assign({},m.byUrl||{});
  byUrl[src.bookSourceUrl]=cur.map(i=>entries[i]&&entries[i].name).filter(Boolean);
  updatePrefs({categoryOrder:{mode:'manual',byUrl}}).then(()=>renderCategoryList()).catch(()=>{});
}
/** 切换分类排序模式（只改显示顺序，分类清单本体与 `_currentCategories` 都不动）。 */
function setCategorySortMode(mode){
  const m=(state.preferences&&state.preferences.categoryOrder)||{};
  updatePrefs({categoryOrder:Object.assign({},m,{mode:mode||'default'})}).then(()=>renderCategoryList()).catch(()=>{});
}
function loadCategories(){
  const sel=$('#browse-source'),idx=sel.options.length?+sel.value:-1;
  const source=idx>=0?state.sources[idx]:null,entries=source?categoryEntries(source):[];
  state._currentCategories=entries;state._currentCategorySource=source;
  const st=exploreState();st.books=[];st.page=1;st.category=null;st.source=source;
  $('#browse-books').innerHTML='';renderExplorePager(1,1);
  if(!source){$('#category-list').innerHTML='';$('#browse-status').textContent='没有可浏览的书源。';return}
  if(!entries.length){$('#category-list').innerHTML='';$('#browse-status').textContent='该书源没有配置分类列表。';return}
  $('#browse-status').textContent=`已加载 ${entries.length} 个分类。`;renderCategoryList();
}
/* ── 封面地址提取 ──
 *
 * 三层来源，优先用书源规则：
 *   ① `ruleExplore.coverUrl` / `ruleSearch.coverUrl`（书源自带的封面规则）；
 *   ② 通用兜底：列表项里第一个可用的 <img>（多数站的列表项本来就有封面图，
 *      只是书源没写规则）；
 *   ③ 都没有 → 空串，界面改用**生成式封面**（`CoverArt`，见 coverart.js）。
 *
 * ⚠️ 为什么必须有 ②：逐条核对过现有书源，只有极少数声明了 `coverUrl`，
 *    而 bqgbi / snxsw 这类站的列表项里**明明有** `<img>`。只认规则的话，
 *    「给浏览的书加图片」这件事对绝大多数书源等于没做。
 *
 * ⚠️ 排除词不能省：列表项里几乎一定有 logo / 二维码 / 占位图，认错会让**每本书显示同一个站标**——
 *    看上去像「封面功能坏了」，其实是匹配到了别的东西。
 */
const COVER_IMG_ATTRS=['src','data-original','data-src'];
const NON_COVER_RE=/logo|icon|\/qr|qrcode|blank|placeholder|spacer/i;
function firstCoverSrc(node){
  let imgs=[];
  try{imgs=node.querySelectorAll('img')||[];}catch{return '';}
  for(const img of imgs){
    for(const a of COVER_IMG_ATTRS){
      const v=String(img.getAttribute(a)||'').trim();
      if(!v||NON_COVER_RE.test(v))continue;
      return v;
    }
  }
  return '';
}
/** 一张封面的绝对地址；取不到返回空串（**不**回落成站点首页之类的瞎猜值）。 */
function bookCoverUrl(node,rule,base){
  const raw=(extractRule(node,rule,'')||'').trim()||firstCoverSrc(node);
  if(!raw)return '';
  return SourceEngine.absolute(raw,base||'')||raw;
}
async function loadCategory(source,category){
  await window.yrEnsureSandbox?.(source); // 分类 URL 可能含 @js/{{}}（无脚本需求 = 零开销）
  const status=$('#browse-status'),grid=$('#browse-books'),st=exploreState();
  st.source=source;st.category=category;st.books=[];st.page=1;
  status.textContent=`正在加载「${category.name}」…`;
  grid.className=exploreView()==='list'?'book-list':'book-grid explore-grid';
  grid.innerHTML='';renderExplorePager(1,1);
  try{
    if(!window.READER_PROXY)throw new Error('当前是浏览器直连模式，站点不回跨域头时读不到响应；去「设置 → 抓取出口」改回本机中继。');
    // 双向降级重试：webView 渲染与普通 fetch 拿到的页面结构可能不同（snxsw 依赖普通 fetch 的
    // sort_list，yaoluku 依赖 webView 渲染），首次解析为空时自动换另一种模式再试一次。
    const rawUrl=String(category.url||'');
    const hasWebView=/webView/i.test(rawUrl)||/,\s*\{/i.test(rawUrl);
    const plainUrl=rawUrl.replace(/,\s*\{[^}]*\}\s*$/,'').trim();
    const webviewUrl=plainUrl+',{"webView":true}';
    const attempts=hasWebView?[rawUrl,plainUrl]:[rawUrl,webviewUrl];
    let response=null,cards=[];
    /* ⚠️ 判定「解析出 0 本」时**不能只看主通道**：主通道（plain）、webView 兜底，两条都可能返回
     * 0 本而其中一条其实拿到了数据。原实现只在 `cards.length` 时才 `break`，但 `response` 已经被
     * 最后一次尝试覆盖 —— 抛「该分类没有书」时，真正的失败原因（例如主通道 401、兜底通道解析不出）
     * 被这句假话盖掉了。实测 2026-12-09 七猫《热血》：站点返回 10 本，界面报「无法加载」。
     * 现在逐通道保留**首个非空结果 + 各通道的错误**，全空时把真实原因一起报出来。
     * `requestWithFallback` 里还带 header 注入（书源 header 是七猫这类签名接口的硬需求，
     * 分类通道原先把 header 丢了，等于每次都被上游判成 401）。 */
    let firstErr=null;
    for(const spec of attempts){
      /* 书源 header 只在这里取一次；net.js 的 sourceHeaderObj 是模块私有（不在全局契约里），
       * 所以本文件自己解一遍 —— 解析失败当作没有，与 net.js 的语义一致。 */
      let hdr=null;try{const h=source&&source.header;hdr=h?(typeof h==='object'?h:JSON.parse(String(h))):null;}catch{hdr=null;}
      try{const r=await requestWithFallback(spec,source.bookSourceUrl,{page:1},hdr);response=r;}
      catch(err){firstErr=firstErr||err;continue;}
      try{cards=SourceEngine.list(response.raw,source.ruleExplore?.bookList,response.url);}catch{cards=[];}
      if(cards.length)break;
    }
    if(!cards.length&&!response&&firstErr)throw firstErr;
    if(!cards.length&&!response)throw new Error('该分类没有书（站点的列表是空的）。');
    if(!cards.length){
      /* 拿到了响应却解析空：把 bookList 规则和响应体型写进报错 —— 「规则对不上」和「站点改版」
       * 用户自己能分辨；只报「没有书」的话，永远只能靠猜。规则含 @js 段时沙箱可能被静默忽略。 */
      const rule=String(source.ruleExplore?.bookList||'');
      const hint=/@|<js>/i.test(rule)?'（bookList 规则里带 @js 脚本段，沙箱不可用时会被忽略）':'';
      throw new Error(`该分类没有解析出书：规则 ${rule||'(空)'} 在响应里没有命中${hint}。响应 ${String(response.raw||'').length} 字节。`);
    }
    /* ⚠️ 绝对化基准必须用 `finalUrl`（服务端 X-Final-URL，即**上游页面**地址），不能用 `response.url`
     * —— 后者是 `/api/fetch?url=…` 这个**代理端点自身**的地址，拿它当基准会把站点的相对路径（如
     * `/img/345013.jpg`）解析到本源（lcc1107.ltd）上，封面一律 404，而页面其它部分看起来完全正常。
     * 这与 net.js 既有写法（`resp.finalUrl||resp.url`）保持一致。 */
    const base=response.finalUrl||response.url||source.bookSourceUrl;
    /* ⚠️ DOM 兜底必须写成 `node.querySelector?.(…)`（可选链在**调用前**）：JSON 卡片没有
     * querySelector，写成 `node.querySelector(…)?.` 会对 JSON 条目直接抛 TypeError，整批 map 挂掉，
     * 界面只报「无法加载该分类：node.querySelector is not a function」——规则看起来完全正常。
     * 安卓端一直是对的（ExploreLoader 的 `domOrNull()` 显式处理了这条），网页端少了这层；
     * 2026-09-18 番茄成为第一条「用 JSON 做分类」的书源时才暴露。 */
    st.books=cards.map((node,i)=>{const r=source.ruleExplore||{},title=extractRule(node,r.name,node.querySelector?.('h2')?.textContent?.trim()||`第 ${i+1} 本`),author=extractRule(node,r.author,node.querySelector?.("a[href^='/author/']")?.textContent?.trim()||'未知作者'),href=extractRule(node,r.bookUrl,node.querySelector?.('div.img_span a')?.getAttribute('href')||'');return{title,author,href,kind:extractRule(node,r.kind,''),lastChapter:extractRule(node,r.lastChapter,''),coverUrl:bookCoverUrl(node,r.coverUrl,base)};});
    renderExploreBooks();
    logAct('search','browse.category',`${category.name}（${source.bookSourceName||''}）`,'ok',`解析到 ${st.books.length} 本`);
  }catch(err){status.textContent=`无法加载「${category.name}」：${err.message}`;logAct('search','browse.category',`${category.name}（${source.bookSourceName||''}）`,'fail',err.message);}
}
/* ===== 增量功能：T22 分类结果分页（每页 9 本）+ 网格/列表双视图 ===== */
// ⚠️ 分页按钮一律用 data-pg 承载页码，禁止用 data-page：data-page 是全站导航切页属性（nav / brand），
// 早期搜索分页误用 data-page，点页码会被全局导航委托当成「切到某页」→ 所有 .page 失活、界面变空白（本轮一并修正）。
// 分页只切分「本次已解析到的结果集」（分类 URL 多不带 {{page}}，真实翻页由书源 exploreUrl 决定），
// 不额外请求站点；页码与视图偏好都随 preferences 持久化，刷新后保留。
const EXPLORE_PAGE_SIZE=9,EXPLORE_VIEWS=['grid','list'];
function exploreState(){if(!state.explore)state.explore={books:[],page:1,source:null,category:null};return state.explore;}
function exploreView(){return state.preferences.exploreView==='list'?'list':'grid';}
function explorePageCount(books){const n=Array.isArray(books)?books.length:0;return Math.max(1,Math.ceil(n/EXPLORE_PAGE_SIZE));}
// 页码窗口：页数少时全列；页数多时折叠为 [1 … 当前±2 … 末页]，避免站点分类上百页时页码铺满屏幕
// 分类分页与详情页章节目录分页共用；explorePageWindow 保留为别名（旧基准脚本按此名调用）
function pagerWindow(cur,total){const picks=[];const push=p=>{if(p>=1&&p<=total&&!picks.includes(p))picks.push(p)};if(total<=9){for(let p=1;p<=total;p++)push(p);}else{push(1);for(let p=cur-2;p<=cur+2;p++)push(p);push(total);}const sorted=picks.sort((a,b)=>a-b),out=[];for(let i=0;i<sorted.length;i++){out.push(sorted[i]);if(i<sorted.length-1&&sorted[i+1]-sorted[i]>1)out.push('…');}return out;}
function explorePageWindow(cur,total){return pagerWindow(cur,total);}
function renderExplorePager(page,total){const box=$('#explore-pager');if(!box)return;if(total<=1){box.hidden=true;box.innerHTML='';return;}box.hidden=false;const nums=explorePageWindow(page,total).map(p=>p==='…'?'<span class="pg-gap">…</span>':`<button class="pg-num ${p===page?'active':''}" data-action="explore-pg" data-pg="${p}" aria-label="第 ${p} 页">${p}</button>`).join('');box.innerHTML=`<button class="pg-step" data-action="explore-pg" data-pg="${page-1}"${page<=1?' disabled':''}>上一页</button>${nums}<button class="pg-step" data-action="explore-pg" data-pg="${page+1}"${page>=total?' disabled':''}>下一页</button><span class="pg-info">第 ${page}/${total} 页 · 每页 ${EXPLORE_PAGE_SIZE} 本</span>`;}
function setExplorePage(page){const st=exploreState(),total=explorePageCount(st.books);st.page=Math.min(Math.max(1,Math.round(Number(page))||1),total);renderExploreBooks();}
function switchExploreView(view){const v=EXPLORE_VIEWS.includes(view)?view:'grid';if(exploreView()===v){renderExploreBooks();return;}updatePrefs({exploreView:v}).then(()=>renderExploreBooks()).catch(()=>renderExploreBooks());}
/* 卡片版式。**网格与列表都要封面**：列表视图原先只有文字，于是「切到列表就看不到封面」
 * 变成一个纯 UI 副作用（同一批书，换个视图就少一样东西）。
 *
 * 封面本身交给 `CoverArt.blockHtml`（coverart.js）：有真图就叠真图，没有就画生成式封面，
 * 图挂了也只 remove() 自己、露出底下那张 —— 所以这里永远不会出现空框或裂图。
 * 两处都用同一份实现，网格与列表的封面配色/短名不会各算一套。 */
function exploreCardHtml(b,idx,view){const title=htmlEscape(b.title||'未命名书籍'),author=htmlEscape(b.author||'未知作者');const extra=[b.kind,b.lastChapter].map(x=>String(x||'').trim()).filter(Boolean).map(x=>htmlEscape(x));
  if(view==='list')return `<article class="book-row" data-detail="${attr(b.href)}"><span class="row-idx">${idx}</span>${CoverArt.blockHtml(b.title||'未命名书籍',b.author||'未知作者',b.coverUrl,'cover--thumb')}<div class="row-main"><h3>${title}</h3><p>${author}${extra.length?` · ${extra.join(' · ')}`:''}</p></div><span class="row-go">阅读 ›</span></article>`;
  return `<article class="book" tabindex="0" role="button" data-detail="${attr(b.href)}">${CoverArt.blockHtml(b.title||'未命名书籍',b.author||'未知作者',b.coverUrl)}<div class="book-info"><h3>${title}</h3><p>${author}</p></div></article>`;}
function renderExploreBooks(){
  const grid=$('#browse-books'),status=$('#browse-status'),st=exploreState(),view=exploreView();
  if(!grid)return;
  grid.className=view==='list'?'book-list':'book-grid explore-grid';
  const total=explorePageCount(st.books);st.page=Math.min(Math.max(1,st.page||1),total);
  const start=(st.page-1)*EXPLORE_PAGE_SIZE,slice=st.books.slice(start,start+EXPLORE_PAGE_SIZE);
  grid.innerHTML=slice.map((b,i)=>exploreCardHtml(b,start+i+1,view)).join('');
  renderExplorePager(st.page,total);
  if(status){const name=st.category?.name||'';status.textContent=st.books.length?`「${name}」共解析到 ${st.books.length} 本书${total>1?` · 第 ${st.page}/${total} 页`:''}。`:`「${name}」暂无书籍。`;}
  // 翻页后结果区若已滚出视口上方，把它拉回来（否则点「下一页」看不到内容变化）
  const rect=grid.getBoundingClientRect();
  if(rect.top<0)window.scrollTo({top:Math.max(0,window.scrollY+rect.top-96),behavior:'smooth'});
}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'renderBrowseSources',{configurable:true,enumerable:true,get:()=>renderBrowseSources,set:v=>{renderBrowseSources=v;}});
/* 分类排序（2026-10-13）：由 app.js 在 #category-list 的点击委托里调用（上移/下移按钮）。
 * `categoryRowsInOrder` / `renderCategoryList` 只在本文件内用，刻意**不挂** —— 每多一个页面全局
 * 就要重生成 eslint.globals.json（globals-check 是硬闸门）。 */
Object.defineProperty(window,'moveCategoryByOffset',{configurable:true,enumerable:true,get:()=>moveCategoryByOffset,set:v=>{moveCategoryByOffset=v;}});
Object.defineProperty(window,'setCategorySortMode',{configurable:true,enumerable:true,get:()=>setCategorySortMode,set:v=>{setCategorySortMode=v;}});
Object.defineProperty(window,'categoryEntries',{configurable:true,enumerable:true,get:()=>categoryEntries,set:v=>{categoryEntries=v;}});
Object.defineProperty(window,'loadCategories',{configurable:true,enumerable:true,get:()=>loadCategories,set:v=>{loadCategories=v;}});
Object.defineProperty(window,'loadCategory',{configurable:true,enumerable:true,get:()=>loadCategory,set:v=>{loadCategory=v;}});
Object.defineProperty(window,'EXPLORE_PAGE_SIZE',{configurable:true,enumerable:true,get:()=>EXPLORE_PAGE_SIZE});
Object.defineProperty(window,'exploreState',{configurable:true,enumerable:true,get:()=>exploreState,set:v=>{exploreState=v;}});
Object.defineProperty(window,'exploreView',{configurable:true,enumerable:true,get:()=>exploreView,set:v=>{exploreView=v;}});
Object.defineProperty(window,'explorePageCount',{configurable:true,enumerable:true,get:()=>explorePageCount,set:v=>{explorePageCount=v;}});
Object.defineProperty(window,'pagerWindow',{configurable:true,enumerable:true,get:()=>pagerWindow,set:v=>{pagerWindow=v;}});
Object.defineProperty(window,'explorePageWindow',{configurable:true,enumerable:true,get:()=>explorePageWindow,set:v=>{explorePageWindow=v;}});
Object.defineProperty(window,'setExplorePage',{configurable:true,enumerable:true,get:()=>setExplorePage,set:v=>{setExplorePage=v;}});
Object.defineProperty(window,'switchExploreView',{configurable:true,enumerable:true,get:()=>switchExploreView,set:v=>{switchExploreView=v;}});
Object.defineProperty(window,'renderExploreBooks',{configurable:true,enumerable:true,get:()=>renderExploreBooks,set:v=>{renderExploreBooks=v;}});
/* 卡片与封面地址提取对外暴露：search.js 复用（搜索结果也是书目，两处封面必须同一份实现），
 * 基准脚本也要能直接验「书源规则 / 兜底 img / 都没有」三条分支。 */
Object.defineProperty(window,'exploreCardHtml',{configurable:true,enumerable:true,get:()=>exploreCardHtml,set:v=>{exploreCardHtml=v;}});
Object.defineProperty(window,'firstCoverSrc',{configurable:true,enumerable:true,get:()=>firstCoverSrc,set:v=>{firstCoverSrc=v;}});
Object.defineProperty(window,'bookCoverUrl',{configurable:true,enumerable:true,get:()=>bookCoverUrl,set:v=>{bookCoverUrl=v;}});
})();
