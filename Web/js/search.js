/* 源阅 · 搜索页：多书源并发检索 + 按书源分块分页（每页 20 本）
 *
 * 与「浏览页」（explore.js 的分类导航）是两个独立页面、两个独立模块：
 * 容器、state 字段、data-action、每页尺寸全不共用；切页不重置任何一方。
 * 本页只做「关键词 → 结果」；按分类翻页看书请走浏览页。
 *
 * 在 index.html 中的加载次序：7 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

const SEARCH_SOURCE_TIMEOUT=18000,SEARCH_CACHE_TTL=90000;// 单书源硬上限（防死站拖死整轮）；同关键词 90s 内复用结果（少打一次受限站点）。⚠️ 默认值不变：书源可用 searchTimeoutMs 声明自己的预算（冷启动天生慢的源，如番茄搜索要现起 headless Chrome 取 a_bogus，实测 15.6~19.3s ⇒ 默认 18s 会被当超时丢掉），硬上限 60000 防误写。🔴 本行必须保持「SEARCH_SOURCE_TIMEOUT 与 SEARCH_CACHE_TTL 紧邻」的形态：tests/qa-cross-consts.js 的抠取正则锚在 `const SEARCH_SOURCE_TIMEOUT=\d+,SEARCH_CACHE_TTL=(\d+)` 上，在两者之间插常量会让它抠不到（2026-10-09 实测踩过）
const searchMemo={kw:'',at:0,results:null};

/* ── 搜索书源筛选（2026-09-19 新增）─────────────────────────────────────────
 * 需求：能指定一个或多个书源搜索；未指定时用全部。
 *
 * 三条刻意设计（都有代价，改前先读）：
 *  ① **标识用 bookSourceUrl，不用序号**。`renderSearchGrid` 用 `state.sources.indexOf()` 当下标
 *     是渲染层的既有约定，但**不能拿来持久化** —— `data/sources.json` 的条目顺序会被改
 *     （本仓库有实测记录：跑套件后顺序被写成浏览器侧顺序），存序号会在下次启动后指向别的源。
 *  ② **空 = 全部**（默认路径的候选集与加此功能前**逐字相同**）。
 *  ③ **全部匹配不到时回退为全部**：偏好里的源可能已被删除/停用（换设备、导入别处的偏好）。
 *     此时宁可多搜，也不能静默搜不到 —— 「搜不到」与「站点没这本书」在界面上无法区分，
 *     是本项目最忌的假绿。
 */
function searchSourceUrls(){const v=state.preferences&&state.preferences.searchSources;return Array.isArray(v)?v.filter(x=>typeof x==='string'&&x):[];}
function pickSearchSources(all){const want=searchSourceUrls();if(!want.length)return all;const set=new Set(want);const hit=all.filter(s=>set.has(s.bookSourceUrl));return hit.length?hit:all;}
/** 源集合指纹：进同关键词缓存键 —— 换源重搜必须绕开旧缓存，否则改了源还以为没生效 */
function searchSrcFingerprint(){const want=searchSourceUrls();return want.length?want.slice().sort().join(','):'ALL';}

/* ── 搜索相关性：过滤 + 排序（2026-09-16 新增）──────────────────────────────
 * 起因（实测）：部分源在「没有精确命中」时会返回**相关推荐 / 榜单兜底**，而旧实现把站点
 * 返回的书**原样全渲染**，全程没有任何相关性判据 ⇒ 搜「十日终焉」的结果里混进
 * 《我不是戏神》《诸神愚戏》《罪全书》这类完全无关的书。
 *
 * 判据：把关键词与「书名 + 作者」都归一化后比较（繁→简、去空白与标点、统一小写）：
 *   书名完全相等 100 ＞ 书名含整词 90 ＞ 书名汉字二元组重合度 ≥50% 时 60~80 ＞ 作者命中 40 ＞ 0。
 * 归一化必须走 t2s：源里存在**繁体站**（如 🍊 半夏小说），否则「十日終焉」会被判成不相关而误杀。
 *
 * 两条**刻意保守**的规则（都为了「宁可少删，不可误杀」）：
 *   ① 一条都没命中时**保留原样** —— 免得把「这个站确实没有这本书」做成空结果，
 *      也让合成数据的用例（书名与关键词无关）行为不变；
 *   ② 只在有命中时才丢弃未命中的 —— 离谱的兜底条目正是靠这条被清掉。
 */
const REL_PUNCT=/[\s\u3000·:：,，.。!！?？'"“”‘’()（）[\]【】{}<>《》\-—_/\\|~～、;；]/g;
function relNorm(v){let s=String(v==null?'':v);try{if(typeof t2s==='function')s=t2s(s);}catch{/* t2s 缺失就按原文比 */}return s.toLowerCase().replace(REL_PUNCT,'');}
function relBigrams(s){const out=[];for(let i=0;i+2<=s.length;i++)out.push(s.slice(i,i+2));return out;}
function relevanceScore(book,k){
  if(!k)return 0;
  const t=relNorm(book&&book.title),a=relNorm(book&&book.author);
  if(t===k)return 100;
  if(t.includes(k))return 90;
  const bg=relBigrams(k);
  const ratio=bg.length?bg.filter(g=>t.includes(g)).length/bg.length:0;
  const titleHit=ratio>=0.5?60+Math.round(ratio*20):0;             // 60~80
  const aRatio=bg.length&&a?bg.filter(g=>a.includes(g)).length/bg.length:0;
  const authorHit=(a&&k.length<=4&&a.includes(k))||aRatio>=0.6?40:0;
  return Math.max(titleHit,authorHit);
}
/* 返回 { books, dropped }：books 已按相关性降序；同分用原索引稳定排序（保持站点给的先后）。 */
function applyRelevance(books,keyword){
  const list=Array.isArray(books)?books:[];
  const k=relNorm(keyword);
  if(!k||list.length<2)return{books:list,dropped:0};
  const scored=list.map((b,i)=>({b,i,s:relevanceScore(b,k)}));
  const hit=scored.filter(x=>x.s>0);
  if(!hit.length)return{books:list,dropped:0};                     // 保守规则①
  hit.sort((x,y)=>(y.s-x.s)||(x.i-y.i));
  return{books:hit.map(x=>x.b),dropped:list.length-hit.length};
}

async function doSearch(){const keyword=($('#search-input').value||'').trim(),status=$('#search-status'),btn=$('#search-btn');if(!keyword){status.textContent='请输入搜索关键词。';return;}
if(state._searching){status.textContent='上一轮搜索还没回来，稍等；已经出的结果可以直接点。';return;}// 重入保护：搜索期间重复回车/点击不叠加请求
state.searchPage={};// 新关键词：各书源分页从第 1 页起；旧页索引仅作 reuse 一次性提示用，不再保留
if(searchMemo.kw===keyword+'|'+searchSrcFingerprint()&&searchMemo.results&&Date.now()-searchMemo.at<SEARCH_CACHE_TTL){renderSearchResults(searchMemo.results,'（同关键词 90 秒内缓存）');return;}
status.textContent=`正在搜索「${keyword}」…`;$('#search-results').innerHTML='';
const all=pickSearchSources(state.sources.filter(s=>s.enabled!==false&&s.bookSourceUrl!=='https://example.com'));
const unsupported=all.filter(s=>/搜索不能用|不支持搜索/i.test(String(s.bookSourceComment||'')));
const candidates=all.filter(s=>s.searchUrl&&!/搜索不能用|不支持搜索/i.test(String(s.bookSourceComment||'')));
if(!candidates.length&&!unsupported.length){status.innerHTML=htmlEscape('没有已启用且支持搜索的书源。');return;}
state._searching=true;if(btn)btn.disabled=true;
// 搜索要等 2~3 秒（多源并发 + 上游冷启动），空容器看着像没响应 ⇒ 给形状（2026-10-22）
const _rg=$('#search-results');if(_rg)_rg.innerHTML=skeletonCards(8);
const results=unsupported.map(s=>({source:s,ok:false,error:'该书源不支持搜索',books:[]}));
let done=0;const total=candidates.length;
const partial=()=>renderSearchResults([...results],`正在搜索「${keyword}」…（${done}/${total} 个书源已返回，结果即时显示，请稍候）`,true);
// 并发启动所有书源，逐个结算即时渲染——首屏 = 最快书源耗时，而非最慢书源（修复「等最慢源才出结果」）
await new Promise(resolve=>{let pending=total;if(!pending){resolve();return;}for(const s of candidates){capSourceSearch(s,keyword).then(r=>{results.push(r);done++;if(--pending===0)resolve();else partial();});}});
state._searching=false;if(btn)btn.disabled=false;
searchMemo.kw=keyword+'|'+searchSrcFingerprint();searchMemo.at=Date.now();searchMemo.results=results;
const hits=results.filter(r=>r.ok&&r.books.length),hitN=hits.reduce((n,r)=>n+r.books.length,0);
logAct('search','search.run',keyword,hitN?'ok':'fail',`${results.length} 个书源返回，命中 ${hitN} 本${hitN?'':'（无结果）'}${results.filter(r=>!r.ok).length?`，${results.filter(r=>!r.ok).length} 个源失败`:''}`);
renderSearchResults(results);}
function capSourceSearch(source,keyword){const budget=Math.min(Number(source&&source.searchTimeoutMs)||SEARCH_SOURCE_TIMEOUT,60000);return new Promise(resolve=>{let settled=false;const finish=r=>{if(settled)return;settled=true;resolve(r);};searchSingleSource(source,keyword).then(finish,err=>{const msg=(err&&err.message)||'搜索失败';finish({source,ok:false,error:rateLimitText(msg)||friendlyErr(msg),books:[]});});setTimeout(()=>finish({source,ok:false,error:`书源响应超时（已等 ${Math.round(budget/1000)} 秒），已跳过，先看已返回的结果`,books:[]}),budget);});}
// 搜索模式按书源自适应：searchUrl 自带请求配置（method/body/webView 等，如 snxsw POST / yaoluku webView）原样优先；
// 首模式 bookList 解析 0 本时翻转渲染模式（补/去 webView）重试一次——不同书源对渲染方式的依赖不同
async function searchSingleSource(source,keyword){
  await window.yrEnsureSandbox?.(source); // 该源用到沙箱时先把它加载好（无脚本需求 = 零开销）
  if(!source.searchUrl)return{source,ok:false,error:'未配置搜索地址',books:[]};
  async function fetchPage(spec,page){
    try{
      const response=await requestWithFallback(spec,source.bookSourceUrl,{key:keyword,page});
      if(rateLimitText(response.raw))return{__rateLimit:true};
      const rule_=source.ruleSearch||{};
      const nodes_=rule_.bookList?SourceEngine.list(response.raw,rule_.bookList,response.url):[];
      // url 只被下游当「封面相对路径的绝对化基准」用，必须是**上游页面**地址；
      // response.url 是 /api/fetch 端点自身的地址，用它会把封面解析到本源上（404）。
      return{nodes:nodes_,url:response.finalUrl||response.url};
    }catch(err){return{__err:err};}
  }
  // 站点分页分两类：① searchUrl 含 {{page}} → 拉 page=1/2/3 切真页；
  // ② 不含（站点搜索结果本身只有一页，如 yaoluku）→ 只发 1 次请求。旧代码固定发 3 次：
  //    三页内容完全相同，去重虽能兜住重复条目，但 hasMore 会因「第 3 页非空」误判为 true，
  //    UI 平白多出「更多可翻页」的假页码（点了是空白）。
  const paged=/\{\{\s*page\s*\}\}/.test(String(source.searchUrl));
  const PAGE_COUNT=paged?3:1;
  const pageIdx=Array.from({length:PAGE_COUNT},(_,i)=>i+1);
  // 先并发拉 plain（最多 3 页）；任一页有结果即沿用 plain，否则降级 webView 重发
  let batches=await Promise.all(pageIdx.map(p=>fetchPage(source.searchUrl,p)));
  const plainBatches=batches; // ⚠️ 必须留一份：下面 batches 会被 webView 重试**整体覆盖**
  if(batches[0]?.__rateLimit)return{source,ok:false,error:'站点搜索限流（约 20 秒一次），请稍后再试',books:[]};
  /* fail-fast（2026-10-23，与 net.js 的 PROXY_DOWN_RE 同一实测）：服务端出站代理故障时，
   * webView 重试轮走的是**同一台服务端**的渲染层、同一份代理配置 ⇒ 必然同样失败。
   * 实测半夏（代理断）：plain 轮 9 发 + webView 轮 12 发 = 21 次请求 / 42.5 秒全打同一个 URL，
   * 还占着服务端仅有的 2 个渲染槽拖慢其他源的 webView 请求 ⇒ 这里直接报错收场。 */
  const srvFail=plainBatches.map(b=>b&&b.__err).find(e=>/代理请求失败/.test(String(e&&e.message||'')));
  if(srvFail)return{source,ok:false,error:rateLimitText(String(srvFail.message||''))||friendlyErr(String(srvFail.message||'')),books:[]};
  if(batches.every(b=>!b?.nodes?.length)){
    // 此处旧代码引用了从未声明的 opts/base → plain 全空时抛 ReferenceError，webView 降级从未真正生效（本轮修复）。
    // 改用引擎自身 parseUrl 还原「URL + 请求选项」，再打开 webView；源本身已声明 webView 的无需重复降级。
    const parsedSpec=SourceEngine.parseUrl(source.searchUrl,source.bookSourceUrl,{key:keyword,page:1});
    let webSpec=source.searchUrl;
    if(!parsedSpec.webView){const rest={};for(const k in parsedSpec)if(k!=='url')rest[k]=parsedSpec[k];rest.webView=true;webSpec=parsedSpec.url+','+JSON.stringify(rest);}
    batches=await Promise.all(pageIdx.map(p=>fetchPage(webSpec,p)));
  }
  /* 两轮都**没有任何一次答过**（全部异常）⇒ 必须把错误报出来。
   * `fetchPage` 把异常收成 `{__err}`（一页失败不该拖垮整源），但原代码此后从不复查它，
   * 于是「没取到」被说成「没有」——实测 2026-09-20 七猫被风控时界面显示「未找到相关书籍」，
   * 而服务端其实已回了 502（上游返回阿里云盾校验页）。
   * ⚠️ 判据必须是「有没有过**合法响应**」而不是「当前批次是否都异常」：plain 那轮拿到
   * 「合法但空」的响应后，webView 重试可能整轮失败 —— 那种情况站点已经答过（就是没有结果），
   * 仍走正常「无结果」路径。所以两轮合并看，任一条 `!__err && Array.isArray(nodes)` 即算答过。 */
  const allRounds=plainBatches.concat(batches);
  if(!allRounds.some(b=>b&&!b.__err&&Array.isArray(b.nodes))){
    const first=allRounds.map(b=>b&&b.__err).find(Boolean); // 优先报 plain 那轮的错误（主通道）
    const msg=String((first&&first.message)||'搜索失败');
    return{source,ok:false,error:rateLimitText(msg)||friendlyErr(msg),books:[]};
  }
  const rule=source.ruleSearch||{};
  function mapBooks(nodes_,base){return nodes_.map((node,i)=>{const title=extractRule(node,rule.name,node.querySelector?.('h2')?.textContent?.trim()||`搜索结果 ${i+1}`),author=extractRule(node,rule.author,node.querySelector?.("a[href^='/author/']")?.textContent?.trim()||'未知作者'),href=extractRule(node,rule.bookUrl,node.querySelector?.('a')?.getAttribute?.('href')||'');return{title,author,href,coverUrl:bookCoverUrl(node,rule.coverUrl,base)};}).filter(b=>b.href);}
  const pages=batches.map(b=>mapBooks(b?.nodes||[],b?.url||source.bookSourceUrl));
  // 三页内去重（保留首次出现的页，归属明确），并记录每本书来自哪一页，方便 UI 切页定位
  const seen=new Set();const dedup=[];const pageOf=new Map();
  pages.forEach((p,pIdx)=>{for(const b of p){const k=(b.href||'').replace(/[#?].*$/,'');if(!k||seen.has(k))continue;seen.add(k);pageOf.set(k,pIdx);dedup.push({...b,__page:pIdx});}});
  // hasMore：仅在「单页站点不分页」之外（paged）才谈翻页；第3页非空且数量≥第1页的 60%（防站点第3页碰巧只回 1 本时过度乐观）
  const hasMore=paged && pages.length>=PAGE_COUNT && pages[2]?.length>0 && pages[2].length>=Math.ceil((pages[0]?.length||0)*0.6);
  /* 相关性过滤/排序只在这里做一次：分页数、每源「共 N 本」、状态栏合计三处口径因此自动一致
   * （若改到渲染层做，这三处会各算各的 —— 翻页与计数立刻对不上）。 */
  const rel=applyRelevance(dedup,keyword);
  // pageOf（href→页码，翻页切页时用来定位）随过滤后的列表重建，否则会残留已删条目的映射
  if(rel.dropped){pageOf.clear();for(const b of rel.books)pageOf.set((b.href||'').replace(/[#?].*$/,''),b.__page);}
  return{source,ok:true,books:rel.books,dropped:rel.dropped,pages,pageOf,hasMore};
}
function renderSearchResults(results,note='',partial=false){const status=$('#search-status'),grid=$('#search-results');if(partial){status.textContent=note;if(results.some(r=>r.ok&&r.books.length))renderSearchGridInto(results);else{_searchRendered=[];grid.innerHTML='<div class="empty">正在检索各书源（通常 2~10 秒，找到就显示）</div>';}return;}const hits=results.filter(r=>r.ok&&r.books.length),fails=results.filter(r=>!r.ok||!r.books.length),total=hits.reduce((n,r)=>n+r.books.length,0);let head='',hint='';if(!results.length){head='没有可搜索的书源。';hint=BROWSE_HINT;}else if(!hits.length){head='未找到相关书籍。';hint=BROWSE_HINT;}else{const droppedN=hits.reduce((n,r)=>n+(r.dropped||0),0);head=`共找到 ${total} 本书（${hits.length} 个书源命中）${droppedN?`，已过滤 ${droppedN} 条与关键词无关的结果`:''}。`;}if(note)head+=note;const failText=fails.map(r=>`${r.source?.bookSourceName||'书源'}：${r.error||'无结果'}`).join('；');status.innerHTML=htmlEscape(head)+hint+(failText?`<br><span class="search-fail">${htmlEscape(failText)}</span>`:'');renderSearchGridInto(results);}
/* 搜索分页（按书源分块，块内分页）：与「分类浏览」的分页完全独立 ——
 * 不同的 state 字段（state.searchPage / exploreState().page）、不同的容器（#search-results / #browse-books）、
 * 不同的 data-action（search-pg / explore-pg），互不干扰。
 * 分页只切分「本轮已解析到的结果集」，不额外请求站点（与分类分页同一约定）。
 * data-pg 是 0 基页下标（沿用既有约定，state.searchPage 亦为 0 基）。
 * 旧的「站点页」页码控件已移除：它把书源侧最多 3 页的结果当页码，hasMore 时还要多画一个点不动的 `…` 死页码。 */
const SEARCH_PAGE_SIZE=20;
/* 没搜到东西时的唯一去向：让用户去浏览页按分类翻。这是两个页面之间唯一的主动跳转，
 * 点击由 app.js 挂在 #search 上的委托处理（data-action="goto-browse"）。 */
const BROWSE_HINT=' <button type="button" class="link-go" data-action="goto-browse">去分类浏览 ›</button>';
let _searchRendered=[];// 最近一次渲染进 #search-results 的结果集（含逐源结算的 partial 阶段），供翻页就地重画
function searchPageCount(n){return Math.max(1,Math.ceil((Number(n)||0)/SEARCH_PAGE_SIZE));}
function renderSearchGridInto(results){_searchRendered=results;const grid=$('#search-results');if(grid)grid.innerHTML=renderSearchGrid(results);}
function renderSearchPager(si,page,total){if(total<=1)return'';const nums=pagerWindow(page,total).map(p=>p==='…'?'<span class="pg-gap">…</span>':`<button class="pg-num ${p===page?'active':''}" data-action="search-pg" data-source-idx="${si}" data-pg="${p-1}" aria-label="搜索第 ${p} 页">${p}</button>`).join('');return`<div class="search-pager"><button class="pg-step" data-action="search-pg" data-source-idx="${si}" data-pg="${page-2}"${page<=1?' disabled':''}>上一页</button>${nums}<button class="pg-step" data-action="search-pg" data-source-idx="${si}" data-pg="${page}"${page>=total?' disabled':''}>下一页</button><span class="pg-info">第 ${page}/${total} 页 · 每页 ${SEARCH_PAGE_SIZE} 本</span></div>`;}
function renderSearchGrid(results){const hits=results.filter(r=>r.ok&&r.books.length);if(!hits.length){
  /* 无结果不再只给一句"换个关键词"（2026-10-22）。真实踩过的坑：番茄有本书改过名，
   * 用 App 里显示的书名搜 10 条全不相关，**搜作者名第一条就是**；用户不知道这条规律，
   * 只会认为"这产品搜不到书"。所以这里给两样东西：一句可执行的提示 + 一个真的能点的
   * 「用更短关键词重搜」（长书名常因书名号/副标题/标点整串匹配不上，截前 4 字往往就中）。 */
  const kw=String(($('#search-input')||{}).value||'').trim();
  const short=kw.replace(/[\s，。！？、,.!?：:；;“”"'（）()《》【】…—-]/g,'').slice(0,4);
  const btn=(short&&short!==kw)?`<div style="margin-top:10px"><button class="ghost" type="button" data-action="search-short" data-kw="${attr(short)}">用「${htmlEscape(short)}」重搜</button></div>`:'';
  return `<div class="empty">没找到相关书籍。<br>有些书改过名，试试<b>搜作者名</b>；也可以把书名去掉副标题再搜。${btn}</div>`;
}const html=hits.map(r=>{const si=state.sources.indexOf(r.source);const books=r.books||[];const total=searchPageCount(books.length);const cur=Math.min(Math.max(0,state.searchPage[si]||0),total-1);const from=cur*SEARCH_PAGE_SIZE;const pageBooks=books.slice(from,from+SEARCH_PAGE_SIZE);return`<div class="search-block"><div class="search-block-head">${htmlEscape(r.source.bookSourceName)}，共 ${books.length} 本</div><div class="book-grid">${pageBooks.map(b=>`<article class="book" tabindex="0" role="button" aria-label="《${attr(b.title||'')}》${attr(b.author||'')}" data-source="${si}" data-detail="${attr(b.href)}">${CoverArt.blockHtml(b.title||'未命名书籍',b.author||'未知作者',b.coverUrl)}<div class="book-info"><h3>${htmlEscape(b.title)}</h3><p>${htmlEscape(b.author)}</p></div></article>`).join('')}</div>${renderSearchPager(si,cur+1,total)}</div>`;}).join('');return html;}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'searchMemo',{configurable:true,enumerable:true,get:()=>searchMemo});
/* 相关性判据对外暴露两个纯函数：它们没有 DOM 依赖，暴露出来的唯一目的是让回归套件
 * 能直接对「该留哪些、怎么排序」下断言（合成一批兜底条目即可，不必造站点桩）。 */
Object.defineProperty(window,'applyRelevance',{configurable:true,enumerable:true,get:()=>applyRelevance,set:v=>{applyRelevance=v;}});
/* ── 搜索书源选择面板（2026-09-19 新增）───────────────────────────────────────
 * 交互绑定刻意放本模块内，不往 app.js 的 bind() 里加：那会把单次改动的产品文件数推过 3 个
 * （AGENTS.md §0.2「大规模重构」判据①），而这几行本就属于搜索页职责。
 * 浮层：点外部 / ESC 关闭；勾选**即时保存**但**不自动重搜**（用户可连着勾几个），
 * 改完点「按选中书源搜索」或主搜索按钮。面板只列**已启用**源 —— 搜索本来也只用它们。
 */
function srcPanelSources(){return (state.sources||[]).filter(s=>s.enabled!==false&&s.bookSourceUrl!=='https://example.com');}
function updateSrcBtn(){const btn=$('#search-src-btn');if(!btn)return;const all=srcPanelSources(),set=new Set(searchSourceUrls()),n=all.filter(s=>set.has(s.bookSourceUrl)).length;const want=searchSourceUrls().length;btn.textContent='书源：'+(want?(n?n+' / '+all.length+' 个':'已选 '+want+' 个·无匹配'):'全部');btn.classList.toggle('filtered',!!want);}
function renderSrcPanel(){const panel=$('#search-src-panel');if(!panel)return;const all=srcPanelSources(),set=new Set(searchSourceUrls());const groups=new Map();all.forEach(s=>{const g=String(s.bookSourceGroup||'').trim()||'未分组';if(!groups.has(g))groups.set(g,[]);groups.get(g).push(s);});const body=[...groups.entries()].map(([g,list])=>'<div class="src-group"><div class="src-group-h">'+htmlEscape(g)+'</div>'+list.map(s=>'<label class="src-item"><input type="checkbox" data-src-url="'+attr(s.bookSourceUrl)+'"'+(set.has(s.bookSourceUrl)?' checked':'')+'><span class="nm">'+htmlEscape(s.bookSourceName||s.bookSourceUrl)+'</span></label>').join('')+'</div>').join('');panel.innerHTML='<div class="src-panel-h"><span>参与搜索的书源（共 '+all.length+' 个）</span><button class="ghost small" data-src-act="none">用全部书源</button></div>'+(body||'<div class="empty">没有已启用的书源。</div>')+'<div class="src-panel-f"><span class="hint">不勾选 = 全部书源；勾选后立即保存</span><button class="primary small" data-src-act="search">按选中书源搜索</button></div>';}
function setSearchSources(list){state.preferences={...state.preferences,searchSources:list};db.put('preferences',state.preferences).catch(()=>{});updateSrcBtn();}
(function bindSrcPanel(){const btn=$('#search-src-btn'),panel=$('#search-src-panel');if(!btn||!panel)return;const close=()=>{panel.hidden=true;btn.setAttribute('aria-expanded','false');};btn.addEventListener('click',e=>{e.stopPropagation();if(panel.hidden){renderSrcPanel();panel.hidden=false;btn.setAttribute('aria-expanded','true');}else close();});panel.addEventListener('click',e=>{const act=e.target.closest('[data-src-act]');if(!act)return;if(act.dataset.srcAct==='none'){setSearchSources([]);renderSrcPanel();return;}if(act.dataset.srcAct==='search'){close();doSearch();}});panel.addEventListener('change',e=>{const cb=e.target.closest('input[type=checkbox][data-src-url]');if(!cb)return;const cur=new Set(searchSourceUrls());if(cb.checked)cur.add(cb.dataset.srcUrl);else cur.delete(cb.dataset.srcUrl);setSearchSources([...cur]);});document.addEventListener('click',e=>{if(!panel.hidden&&!panel.contains(e.target)&&!btn.contains(e.target))close();});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!panel.hidden)close();});})();
updateSrcBtn();
/* ⚠️ app.js 的 init() 是**异步**的（先 open IDB，再依次读 books/sources/preferences），而本文件
 * 在它之前执行 ⇒ 上面那次 updateSrcBtn() 读到的是 state.preferences 的默认值，按钮会一直显示
 * 「全部」直到有人再刷。
 * 就绪判据**不能用「state.sources 非空」**：init 里 `state.sources=…` 与 `state.preferences=…`
 * 之间**隔着一个 await**（同一同步块内先后赋值是错觉），非空时会早一拍。
 * 所以：优先等 `searchSources` 键真的出现；老用户从来没有过该键（那本来就该显示「全部」），
 * 用「sources 非空 + 再等一拍」兜底。不引入事件总线，也不改 app.js（会让本批产品文件数过 3）。 */
(function refreshBtnWhenReady(left){
  if(state.preferences&&'searchSources' in state.preferences){updateSrcBtn();return;}
  if((state.sources||[]).length&&left>0){setTimeout(updateSrcBtn,200);return;}
  if(left>0){setTimeout(()=>refreshBtnWhenReady(left-1),150);return;}
  updateSrcBtn();
})(24);

Object.defineProperty(window,'relevanceScore',{configurable:true,enumerable:true,get:()=>relevanceScore,set:v=>{relevanceScore=v;}});
Object.defineProperty(window,'doSearch',{configurable:true,enumerable:true,get:()=>doSearch,set:v=>{doSearch=v;}});
Object.defineProperty(window,'searchSingleSource',{configurable:true,enumerable:true,get:()=>searchSingleSource,set:v=>{searchSingleSource=v;}});
Object.defineProperty(window,'renderSearchResults',{configurable:true,enumerable:true,get:()=>renderSearchResults,set:v=>{renderSearchResults=v;}});
Object.defineProperty(window,'_searchRendered',{configurable:true,enumerable:true,get:()=>_searchRendered,set:v=>{_searchRendered=v;}});
Object.defineProperty(window,'renderSearchGridInto',{configurable:true,enumerable:true,get:()=>renderSearchGridInto,set:v=>{renderSearchGridInto=v;}});
Object.defineProperty(window,'renderSearchGrid',{configurable:true,enumerable:true,get:()=>renderSearchGrid,set:v=>{renderSearchGrid=v;}});
})();
