/* 源阅 · 目录层：详情页 / 目录抓取 / 章节分页 / 章节缓存
 *
 * 书籍详情与目录的一切：目录缓存（IDB + 内存双级）、目录分页渲染、章节正文缓存与逐章加载。
 *
 * 在 index.html 中的加载次序：3 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

async function loadBookDetail(source,href){if(!href)return;await window.yrEnsureSandbox?.(source);showPage('book-detail');const status=$('#detail-status'),absHref=SourceEngine.absolute(href,source.bookSourceUrl);SourceEngine.setBook(absHref);
// T08 目录缓存：6 小时内重复打开同一本书直接本地渲染，不请求站点（新章节由书架「检查更新」10 分钟周期补充）
const cached=readTocCache(absHref);
// 旧版本 bug 可能把章节标题存成 href，污染本地目录缓存；若缓存里有非法 href，直接丢弃重抓
const badInCache=cached?.chapters?.filter(c=>!isValidChapterHref(c.href,source)).length||0;
if(cached&&badInCache===0){renderDetailHead(source,cached.title,cached.author,cached.coverUrl,absHref,cached.intro);state.remoteInfo={source,toc:cached.chapters,bookTitle:cached.title,bookUrl:absHref,author:cached.author,coverUrl:cached.coverUrl||''};renderChapterList(cached.chapters,absHref,true);status.textContent=`已加载 ${cached.chapters.length} 个章节（本地缓存 ${Math.max(1,Math.round((Date.now()-cached.at)/60000))} 分钟前）。`;return;}
status.textContent='正在加载书籍目录…';renderChapterList([],absHref,true);let response=null;try{
/* 详情/目录这一跳默认走 webview（不少站点的详情页由 JS 注入，plain 拿不到目录）。
 * 但**规则用 JSONPath 的源返回的是 JSON**：交给 Chromium 只会拿到「JSON 查看器」页面
 * （Chromium 把裸 JSON 包成 <html><head><pre>…），于是 SourceEngine.list 里的 JSON.parse
 * 直接抛 `Unexpected token '<' … is not valid JSON` —— 2026-09-16 实测：番茄代理源的
 * 目录因此**永远**加载失败（现象是「目录加载失败：Unexpected token '<'」）。
 * 判据取「目录规则是不是 JSONPath」：这是既有的、能区分「该渲染」与「不该渲染」的信息。 */
const jsonToc=/^\s*\$/.test(String((source.ruleToc||{}).chapterList||''));
/* 渲染通道选择（2026-10-16 修）：与 fetchRemoteContent 同款口径 —— 书源声明 renderMode:'plain' 时
 * 详情/目录这一跳**直接走 plain**。起因（实测）：「要撸小说」的 webView 通道被站点断连
 * （page.goto ERR_CONNECTION_CLOSED ⇒ 服务端 502），同一 URL plain 却 200/3.7s；旧实现一律先撞 webView，
 * 撞失败就整条目录加载失败（用户侧「看不了」），哪怕书源注释早就写明本源走 plain。
 * 非 plain 源行为不变（先 webView），仅新增「失败回落 plain」这一层兜底，取代原来的直接抛错。 */
const plainFirst=jsonToc||String((source.ruleContent||{}).renderMode||'').toLowerCase()==='plain';
const specOf=(mode)=>mode==='plain'?absHref:absHref+',{ "webView": true }';
const fallbackPlain=(err)=>{if(plainFirst)throw err;console.warn('[loadBookDetail] 渲染通道失败，回落 plain:',err.message);return SourceEngine.request(specOf('plain'),source.bookSourceUrl,{});};
response=await requestWithFallback(specOf(plainFirst?'plain':'webview'),source.bookSourceUrl,{}).catch(fallbackPlain);let doc=new DOMParser().parseFromString(response.raw,'text/html'),title=extractRuleOr(response.raw,source.ruleBookInfo?.name)||doc.querySelector('h1')?.textContent.trim()||'未命名书籍',author=extractRuleOr(response.raw,source.ruleBookInfo?.author)||doc.querySelector("a[href^='/author/']")?.textContent.trim()||'',coverUrl=SourceEngine.absolute(extractRuleOr(response.raw,source.ruleBookInfo?.coverUrl)||'',source.bookSourceUrl),intro=extractRuleOr(response.raw,source.ruleBookInfo?.intro),pageUrl=absHref;renderDetailHead(source,title,author,coverUrl,pageUrl,intro);
// ruleBookInfo.tocUrl：详情与目录分离的站点（如七猫官网：详情页只有最新章节，目录在 /qimaoapi/... 接口）用它声明目录地址。
// 规则与其它字段同语法（可提取 + ##净化## 构造），基准是**详情页响应的 URL**；随后章节列表从该响应提取，详情仍来自详情页。
const tocEntryRaw=source.ruleBookInfo?.tocUrl?extractRuleOr(response.raw,source.ruleBookInfo.tocUrl):'';
/* ⚠️ 绝对化基准必须用 `finalUrl`（服务端 X-Final-URL，即**上游页面**地址），不能用 `response.url`
 * —— 后者是 `/api/fetch` 这个**代理端点自身**的地址。规则产出相对路径时（七猫官网的 tocUrl 就是
 * `/qimaoapi/api/book/chapter-list?book_id=…`），拿它当基准会把站点的相对路径解析到**本源**上：
 * 请求打到我们自己的 /api/fetch 白名单之外 → 403 → 目录恒 0 章（用户看到的是「页面未匹配到目录」，
 * 控制台另有 `[jsonpath-list] 规则执行失败`，因为回退成用目录规则解析详情页 HTML）。
 * 与 explore.js 既有约定（同一类坑的历史修复）保持一致。 */
if(tocEntryRaw){const tocHref=SourceEngine.absolute(tocEntryRaw,response.finalUrl||absHref);if(tocHref&&tocHref!==response.url&&tocHref!==absHref){try{const tocResp=await requestWithFallback(jsonToc?tocHref:tocHref+',{ "webView": true }',source.bookSourceUrl,{});if(tocResp&&tocResp.raw){response=tocResp;doc=new DOMParser().parseFromString(tocResp.raw,'text/html');}}catch{/* 目录地址抓取失败：沿用详情页响应，继续走下方兜底链 */}}}
const tocRule=source.ruleToc||{};let rawChapters=tocRule.chapterList?SourceEngine.list(response.raw,tocRule.chapterList,response.url):[];// 规则落空（如站点改版后同名容器分裂成多个/换类名）时用 DOM 兜底选择器
if(!rawChapters.length)rawChapters=[...doc.querySelectorAll(tocRule.chapterListCss||'ul#ul_all_chapters > li a, ul.chapter-list > li a')];let chapters=rawChapters.map(n=>{const rawHref=extractRule(n,tocRule.chapterUrl)||n.querySelector?.('a')?.getAttribute('href')||n.getAttribute?.('href')||'';const href=SourceEngine.absolute(rawHref,source.bookSourceUrl);return{title:extractRule(n,tocRule.chapterName)||(n.textContent||'').trim()||'未命名章节',href};}).filter(c=>c.href);
/* 渲染通道「拿到结果」≠「结果可用」：站点对自动化浏览器回 200 + 空壳页时既不抛错、规则也确实不是 JSONPath，
 * 上面那条 jsonToc 判据对它完全失效 —— 2026-09-19 实测 cbbnb.com：同一 URL plain=20489B（有播放列表）/
 * webView=330B（空壳，只有一个 <iframe src="http:///域名/none.html">），于是目录 0 章 → 「页面未匹配到目录」。
 * 故判据改成看**结果**：渲染通道摘到 0 个节点时补一次 plain；失败静默沿用原结果，原路径一行不动。
 * 与 App 端对齐：RemoteApi 一律忽略书源里的 webView 声明、本来就只走 plain（同一份书源「App 好、Web 坏」即为此因）。 */
if(!jsonToc&&!chapters.length){try{const plainResp=await SourceEngine.request(absHref,source.bookSourceUrl,{}),plainDoc=new DOMParser().parseFromString(plainResp.raw,'text/html');let rawPlain=tocRule.chapterList?SourceEngine.list(plainResp.raw,tocRule.chapterList,plainResp.url):[];if(!rawPlain.length)rawPlain=[...plainDoc.querySelectorAll(tocRule.chapterListCss||'ul#ul_all_chapters > li a, ul.chapter-list > li a')];const plainChapters=rawPlain.map(n=>{const rawHref=extractRule(n,tocRule.chapterUrl)||n.querySelector?.('a')?.getAttribute('href')||n.getAttribute?.('href')||'';const href=SourceEngine.absolute(rawHref,source.bookSourceUrl);return{title:extractRule(n,tocRule.chapterName)||(n.textContent||'').trim()||'未命名章节',href};}).filter(c=>c.href);if(plainChapters.length){response=plainResp;doc=plainDoc;chapters=plainChapters;
/* 详情头（片名/作者/封面/简介）也必须改用 plain 的响应重取：pageUrl 那次 renderDetailHead 是从**壳页**提取的，
 * 故片名恒「未命名书籍」、封面恒「无封面」——用户截图里的两个症状其实是同一根因的两层。
 * 这里必须与下方 writeTocCache 共用同一组值，否则会踩「第一次打开有、第二次（命中缓存）没有」那个坑。 */
title=extractRuleOr(plainResp.raw,source.ruleBookInfo?.name)||plainDoc.querySelector('h1')?.textContent.trim()||title;author=extractRuleOr(plainResp.raw,source.ruleBookInfo?.author)||plainDoc.querySelector("a[href^='/author/']")?.textContent.trim()||author;coverUrl=SourceEngine.absolute(extractRuleOr(plainResp.raw,source.ruleBookInfo?.coverUrl)||'',source.bookSourceUrl)||coverUrl;intro=extractRuleOr(plainResp.raw,source.ruleBookInfo?.intro)||intro;renderDetailHead(source,title,author,coverUrl,absHref,intro);}}catch{/* plain 复取失败：沿用渲染通道结果，继续走下方既有兜底链 */}}
// 站点详情页章节数过少时补齐目录：① 优先跟随详情页「开始阅读(目录)/全本目录」入口抓独立目录页（站点改版把目录外置时，
// 如御宅屋 → /indexlist/{id}/，此时详情页规则永远 0 章）；② 无目录入口才视为 AJAX 注入抢跑，绕过渲染缓存重试详情页一次
let tocFromEntry=false;const tocFromDetail=chapters.length>0;
/* 顺序契约（2026-10-16 修）：详情页**已经给出目录**时不再在这里阻塞补齐 ——
 * 先让首屏渲染（下方 T08），补齐挪到渲染后的后台阶段；只有详情页 0 章才同步补齐（那时没有可渲染的内容）。
 * 起因（实测）：原实现把整条补齐链放在渲染前，「要撸小说」1 章的书首屏被硬拖 9.9s —— 那次 `&nocache=1`
 * 重抓详情页拿回的内容与已有目录相同；冷启动（服务端 Chromium 未热）超过 60s，用户侧表现为「目录一直转圈」。
 * 语义等价：补齐逻辑整体搬进 fillSparseToc，判据（<10 章、tocFromEntry、兜底顺序）逐字保留。 */
if(!jsonToc&&!tocFromDetail){const filled=await fillSparseToc(source,absHref,{doc,response,chapters});chapters=filled.chapters;response=filled.response;doc=filled.doc;tocFromEntry=filled.tocFromEntry;}
if(!chapters.length){const cfErr=isCfChallenge(response.raw);throw new Error(cfErr?`页面里没解析到目录，疑似被 Cloudflare 拦了（详情页含 challenge 标记）。在浏览器打开 ${source.bookSourceUrl} 过一遍验证再试，或给该书源换一个更真实的 User-Agent。`:'页面未匹配到目录。');}
// T08：主目录先渲染可交互（首屏从「全部目录页串行抓完」提前到「详情页一次渲染」），完整目录随后台合并
state.remoteInfo={source,toc:chapters,bookTitle:title,bookUrl:absHref,author,coverUrl:coverUrl||''};renderChapterList(chapters,absHref,true);status.textContent=`已加载 ${chapters.length} 个章节，正在后台合并完整目录…`;
/* 后台补齐：详情页给了 1~9 章（短篇 / 首屏是 AJAX 壳）时在这里补，不阻塞上面的首屏渲染。
 * 与 0 章路径互斥 —— 0 章那条已同步补齐过，不会重复发请求。 */
if(!jsonToc&&tocFromDetail&&chapters.length<10){const filled=await fillSparseToc(source,absHref,{doc,response,chapters});chapters=filled.chapters;response=filled.response;doc=filled.doc;tocFromEntry=filled.tocFromEntry;}
let tocPartial=false,tocManaged=false;
if(!tocFromEntry){const m={chapters,haveHref:new Set(chapters.map(c=>c.href)),haveTitle:new Set(chapters.map(c=>c.title)),status,key:absHref,idx:0,meta:{title,author,coverUrl:coverUrl||'',intro}};
try{
  /* 目录按页加载（2026-12-03）：先抓 TOC_FIRST_PAGES 页给出可读目录，剩下的交给滚动/按钮 —— 见 TOC_FIRST_PAGES 注释。 */
  const plan=tocPlan(doc,response,source);
  if(plan){
    tocManaged=true;
    const s={plan,m,all:[],ctx:{source,tocRule:source.ruleToc||{},seen:new Set(),onProgress:()=>{}}};
    await crawlTocStep(plan,s.ctx,TOC_FIRST_PAGES,s.all);
    mergeTocChunk(s,s.all);
    /* 还有没抓的页 ⇒ 把游标挂到这本书上，等滚动/按钮继续；抓完了就地收尾（endToc 负责写缓存）。 */
    if(tocMore(s)&&state.remoteInfo&&state.remoteInfo.bookUrl===absHref)state.remoteInfo.tocPlan=s;
    else endToc(s);
  }
}catch{tocPartial=true;/* 合并失败不影响主目录，但**不许**当完整目录缓存（见下方 writeTocCache 的条件） */}
}
/* 缓存与界面分开处理：缓存只跟「这份目录完不完整」有关，与用户此刻停在哪一页无关；
 * 界面渲染与状态行必须先确认**当前详情页就是这本书**（合并跑几分钟，中途切书是常态）。
 * `tocManaged` = 这次走了分页加载，缓存与状态行已由 endToc/mergeTocChunk 处理，别再写一遍。 */
if(!tocPartial&&!tocManaged)writeTocCache(absHref,{title,author,coverUrl:coverUrl||'',intro,chapters});
if(!tocManaged&&state.remoteInfo&&state.remoteInfo.bookUrl===absHref){state.remoteInfo.toc=chapters;const st=window.scrollY;renderChapterList(chapters,absHref);if(st)window.scrollTo(0,st);$('#detail-status').textContent=tocPartial?`已加载 ${chapters.length} 个章节（目录没合并完整：站点响应慢或有目录页失败，重进本页会重试）。`:`已加载全部 ${chapters.length} 个章节。`;}
const firstHref=chapters[0]?.href;if(firstHref)SourceEngine.request(SourceEngine.absolute(firstHref,source.bookSourceUrl)+(jsonToc?'':',{ "webView": true }'),source.bookSourceUrl,{}).catch(()=>{});}catch(err){const raw=response?.raw;const cf=isCfChallenge(raw);if(cf){const idx=state.sources.indexOf(source);status.innerHTML=`目录加载失败：被站点反爬拦截（Cloudflare challenge）。<div class="cf-actions"><a href="${attr(source.bookSourceUrl)}" target="_blank" rel="noopener noreferrer" class="small">在浏览器打开验证页</a><button class="small" id="disable-cf-source">停用该书源</button></div><p class="cf-hint">说明：浏览器通过 CF 后拿到的 <code>cf_clearance</code> 令牌只发给你的浏览器，无法传给本应用的代理服务，所以"再做一次验证"通常不会改变结果。这种情况一般是站点开了强反爬（无解），最稳的是停用该书源。你可以在「书源」页随时重新启用。</p>`;const b=$('#disable-cf-source');if(b)b.onclick=async()=>{if(idx<0)return;state.sources[idx].enabled=false;await saveSources();renderSources();status.innerHTML='已停用「'+htmlEscape(source.bookSourceName)+'」。后续搜索与选书将不再使用该书源；如站点恢复或想换 UA 试探，可在「书源」页重新启用。';};}else status.textContent=`目录加载失败：${friendlyErr(err.message)}`;}}
/* 详情页只给出 1~9 章时补齐目录（站点把目录外置成独立页，或首屏是 AJAX 抢跑的壳）。
 * 抽成独立函数的两个硬理由：
 *   ① 两处调用时机不同 —— 详情页 **0 章**时必须同步补齐（补不到就抛「页面未匹配到目录」）；
 *      已给 1~9 章时改到首屏渲染**之后**后台补齐（见 loadBookDetail 里的顺序契约注释）。
 *   ② 内联回 loadBookDetail 会把 `code.deep-nesting` 从 3 顶到 4（存量预算只许降不许升）。
 * 返回补齐后的 chapters／response／doc 与 tocFromEntry（详情头字段不在此重取，与原实现一致）。 */
async function fillSparseToc(source,absHref,ctx){
const tocRule=source.ruleToc||{};let tocFromEntry=false,doc=ctx.doc,response=ctx.response,chapters=ctx.chapters;
const entryHref=findTocEntryHref(doc,response.raw);
if(entryHref){try{const full=await fetchTocFromIndexPage(doc,response,source,entryHref);if(full.length){chapters=full;tocFromEntry=true;}}catch{/* 目录页抓取失败沿用详情页结果 */}}
if(chapters.length<10&&!tocFromEntry){try{const resp2=await SourceEngine.request(absHref+','+JSON.stringify({webView:true,noCache:true}),source.bookSourceUrl,{}),doc2=new DOMParser().parseFromString(resp2.raw,'text/html');let rc2=tocRule.chapterList?SourceEngine.list(resp2.raw,tocRule.chapterList,resp2.url):[];if(!rc2.length)rc2=[...doc2.querySelectorAll(tocRule.chapterListCss||'ul#ul_all_chapters > li a, ul.chapter-list > li a')];const ch2=rc2.map(n=>{const rawHref=extractRule(n,tocRule.chapterUrl)||n.querySelector?.('a')?.getAttribute('href')||n.getAttribute?.('href')||'';const h2=SourceEngine.absolute(rawHref,source.bookSourceUrl);return{title:extractRule(n,tocRule.chapterName)||(n.textContent||'').trim()||'未命名章节',href:h2};}).filter(c=>c.href);if(ch2.length){response=resp2;doc=doc2;chapters=ch2;}}catch{/* 重取失败沿用首次结果，走下方合并兜底 */}}
return{chapters,response,doc,tocFromEntry};
}

/* ── 目录按页加载（2026-12-03）────────────────────────────────────────────────
 * 起因：苦读书《篮坛之氪金无敌》站点 82 页 / 1633 章，一次性抓完要 3~4 分钟（一页 1.2~3s，偶发 20s+）。
 * 这段时间界面只停在 20 章，用户看到的就是「为什么只显示 20 章」——而 82 页里绝大多数他根本不会翻到。
 * 现在：打开详情页只抓**当前这一页**（第 1 页，约 1.5s），详情页自带的 20 章 + 这页即刻可点，
 *       剩下的滚到底自动续抓 5 页，或点状态行上的「加载后续 N 页」一次补完。
 * 为什么首批是 1 而不是 3：用户打开书是先看「有没有这本书 / 目录长得对不对」，不是来读目录的。
 *       3 页要 5s 且站点慢时 26s，那段时间界面还是只有详情页的 20 章 —— 与「一次性抓完」只差程度，
 *       仍是「点了没反应」。1 页把首个可用目录压到 1~2s，代价是少 40 章预取（滚动续抓同样能拿到）。
 * 数据完整性不靠这个策略兜底：「加入书架」「下载到本地」这两个要落库的动作会先 ensureFullToc()。
 * ⚠️ 必须串行（并发打目录页会被风控，实测 1173 → 184 章），所以这里没有并发参数可调。 */
const TOC_FIRST_PAGES=1,TOC_MORE_PAGES=5;
function tocMore(s){return !!s&&s.plan.i<s.plan.limit&&s.plan.i<s.plan.seq.length;}
function tocPageTotal(s){return Math.min(s.plan.limit,s.plan.seq.length)||s.plan.limit;}
/* 状态行文案。三态：还有页可抓 / 抓完且干净 / 抓完但有页失败（不谎报「全部」）。 */
function tocStatusText(s){
  const n=s.m.chapters.length;
  if(!tocMore(s))return s.plan.failed?`已加载 ${n} 个章节（有 ${s.plan.failed} 页没抓到，目录可能不全；重进本页会重试）。`:`已加载全部 ${n} 个章节。`;
  return `已加载 ${n} 个章节（第 ${s.plan.i}/${tocPageTotal(s)} 页），继续往下滚会自动加载后续页。`;
}
function paintTocStatus(s){
  const el=s?.m?.status;if(!el)return;
  const text=htmlEscape(tocStatusText(s));
  if(!tocMore(s)){el.innerHTML=text;return;}
  const left=Math.max(1,tocPageTotal(s)-s.plan.i);
  el.innerHTML=`${text} <button class="small" type="button" id="toc-more-btn">加载后续 ${left} 页</button>`;
  const b=$('#toc-more-btn');if(b)b.onclick=()=>loadMoreToc(s);
}
/* 把新抓到的章节并进目录并重绘（每批一次，不再按「每 8 页」抽稀：批次本身就是 5 页）。
 * m.idx = 已并进 chapters 的位置（all 是同一个持续增长的数组，不能每轮从头重扫）。
 * 去重同时按 href 与标题：站点的详情页与目录页常给出不同形式的同一章地址。
 * ⚠️ 每轮都要确认「界面还停在这本书上」：抓取要跑几十秒，用户完全可能中途去点另一本 ——
 *    不挡的话 A 书的章节会被画进 B 书的详情页。 */
function mergeTocChunk(s,list){
  const m=s.m;
  for(;m.idx<list.length;m.idx++){const c=list[m.idx];if(!c||m.haveTitle.has(c.title)||(c.href&&m.haveHref.has(c.href)))continue;if(c.href)m.haveHref.add(c.href);m.haveTitle.add(c.title);m.chapters.push(c);}
  if(!state.remoteInfo||state.remoteInfo.bookUrl!==m.key)return;
  paintTocStatus(s);
  const st=window.scrollY;state.remoteInfo.toc=m.chapters;renderChapterList(m.chapters,m.key);if(st)window.scrollTo(0,st);
}
/* 收尾：把「还有页」这条游标摘掉，干净的话写 6 小时缓存（有失败页就不写，下次重进重试）。 */
function endToc(s){
  s.done=true;
  if(state.remoteInfo&&state.remoteInfo.tocPlan===s)state.remoteInfo.tocPlan=null;
  if(!s.plan.failed)writeTocCache(s.m.key,{...s.m.meta,chapters:s.m.chapters});
  paintTocStatus(s);
}
async function loadMoreToc(s){
  s=s||state.remoteInfo?.tocPlan;
  if(!s||s.busy||!tocMore(s))return;
  s.busy=true;
  try{
    const st=await crawlTocStep(s.plan,s.ctx,TOC_MORE_PAGES,s.all);
    mergeTocChunk(s,s.all);
    if(!st.more)endToc(s);
  }catch(err){console.warn('[toc] 续抓失败：',(err&&err.message)||err);}
  finally{s.busy=false;}
}
/* 「加入书架」「下载到本地」要落库，必须拿到完整目录；这里把剩余页串行抓完。
 * 返回 true = 目录已完整（或本来就没有可抓的页）。
 * ⚠️ 不能在这里置 busy：loadMoreToc 自己会置，撞上就直接 return，循环会原地空转。 */
async function ensureFullToc(){
  let s=state.remoteInfo?.tocPlan;
  while(s&&tocMore(s)){await loadMoreToc(s);if(s.busy)break;s=state.remoteInfo?.tocPlan;}
  return !s||!s.plan.failed;
}
/* 滚到底自动续抓：详情页目录动辄上千章，用户翻到列表末尾就是想看后面的，再让他去点按钮是多余的一步。
 * rAF 合帧：滚动事件一秒几十个，直接触发会把 loadMoreToc 顶成并发。 */
let tocAutoQueued=false;
function maybeAutoLoadToc(){
  const s=state.remoteInfo?.tocPlan;
  if(!s||s.busy||!tocMore(s))return;
  if(!document.getElementById('book-detail')?.classList.contains('active'))return;
  const doc=document.documentElement;
  if(window.innerHeight+window.scrollY>=doc.scrollHeight-800)loadMoreToc(s);
}
window.addEventListener('scroll',()=>{if(tocAutoQueued)return;tocAutoQueued=true;requestAnimationFrame(()=>{tocAutoQueued=false;maybeAutoLoadToc();});},{passive:true});

// T08 工具：详情头渲染（封面懒加载）/ 目录缓存（localStorage LRU，6h TTL）/ 超长章节列表分帧渲染
function renderDetailHead(source,title,author,coverUrl,pageUrl,intro){$('#detail-head').innerHTML=`<div class="detail-cover">${coverUrl?`<img id="detail-cover-img" src="${attr(coverUrl)}" alt="${attr(title)}" referrerpolicy="no-referrer" loading="lazy" decoding="async">`:'<div class="cover-placeholder">无封面</div>'}</div><div class="detail-meta"><h1>${htmlEscape(title)}</h1><p>${htmlEscape(author)}</p><p id="detail-meta-extra" class="detail-meta-extra"></p>${intro?`<p class="detail-intro">${htmlEscape(intro)}</p>`:''}<p class="detail-source"><a href="${attr(pageUrl)}" target="_blank" rel="noopener noreferrer">原网站：${htmlEscape(pageUrl)}</a></p></div>`;const img=$('#detail-cover-img');if(img)img.onerror=()=>{img.parentNode.innerHTML='<div class="cover-placeholder">无封面</div>'};}
/* 缓存键带版本（2026-12-03）。旧版本会把「详情页那 20 章」当成完整目录写进缓存（合并失败也不报错），
 * 命中它的用户重进看到 20 章 +「本地缓存 X 分钟前」，会以为新版本没修 —— 换键 = 一次性作废这些毒缓存。
 * 旧键在下次写入时顺手删掉，别让它白占 localStorage 配额。 */
const TOC_CACHE_KEY='yuanread.tocCache.v3';
function tocCacheKey(href){try{return new URL(href).href}catch{return href}}
function readTocCache(href){const key=tocCacheKey(href);try{const all=JSON.parse(localStorage.getItem(TOC_CACHE_KEY)||'{}'),c=all[key];if(!c||!Array.isArray(c.chapters)||!c.chapters.length||Date.now()-c.at>6*3600*1000)return null;return c;}catch{return null}}
function writeTocCache(href,data){const key=tocCacheKey(href);try{localStorage.removeItem('yuanread.tocCache');localStorage.removeItem('yuanread.tocCache.v2');const all=JSON.parse(localStorage.getItem(TOC_CACHE_KEY)||'{}');all[key]={at:Date.now(),...data};let size=0;for(const k of Object.keys(all)){try{size+=JSON.stringify(all[k]).length}catch{}}if(size>1024*1024){Object.keys(all).sort((a,b)=>all[a].at-all[b].at).slice(0,Math.max(1,Math.floor(Object.keys(all).length/2))).forEach(k=>delete all[k]);}localStorage.setItem(TOC_CACHE_KEY,JSON.stringify(all));}catch{/* 隐私模式/配额满静默 */}}
function fillChapterListChunked(container,chapters,per=600){if(!container||!chapters)return;const chunks=[];for(let i=0;i<chapters.length;i+=per){chunks.push(chapters.slice(i,i+per).map(c=>`<button data-chapter="${attr(c.href)}">${htmlEscape(c.title)}</button>`).join(''));}if(chunks.length<=1){container.innerHTML=chunks[0]||'';return;}container.innerHTML=chunks[0];let i=1;const step=()=>{if(i>=chunks.length)return;container.insertAdjacentHTML('beforeend',chunks[i++]);requestAnimationFrame(step);};requestAnimationFrame(step);}
// ===== T30 详情页章节目录分页（每页 100 章）=====
// 站点动辄上千章，整本铺开会把详情页拉成一条无底长列表。只切分「已解析到的目录」、不额外请求站点（与分类分页同原则）。
// 页码只属于「当前这本书」：换书回到第 1 页；同一本书在后台合并完整目录后重渲染时保留当前页码（reset=false），
// 否则用户刚翻到第 3 页就被弹回第 1 页。分帧渲染仍复用 fillChapterListChunked（它只认「一批章节」、不认页码，
// 每页 100 章远小于它的分帧阈值，所以一页一次 innerHTML 落地）。
// ⚠️ 分页按钮一律用 data-pg 承载页码 + data-action="chapter-pg"，禁用 data-page（全站导航切页属性，撞名会让界面整片空白）。
const CHAPTER_PAGE_SIZE=100;
function chapterPager(){if(!state.chapterPager)state.chapterPager={key:'',chapters:[],page:1,query:''};if(typeof state.chapterPager.query!=='string')state.chapterPager.query='';return state.chapterPager;}
function chapterPageCount(n){return Math.max(1,Math.ceil((n||0)/CHAPTER_PAGE_SIZE));}
/* 详情页「开始 / 继续阅读」按钮（2026-10-22）。
 *
 * 为什么加：详情页原来**只有封面 + 标题 + 目录**，`#add-to-shelf` / `#download-book`
 * 都在**阅读页**的工具栏里。想接着读只能滚到目录、自己找上次那章点进去 ——
 * 这是全站最高频的一个动作，却在最该一步完成的页面上被拆成三步。
 *
 * 数据本来就有：`findTocIndex(r,lastHref,lastTitle)` 一直返回「上次读到的章下标」
 * （加入书架、最近阅读都在用它算进度），缺的只是这个按钮。
 * 文案分两态：读到过 ⇒「继续阅读 · 第508章 xxx」；没读过 ⇒「开始阅读 · 第1章 xxx」。
 * 由 `renderChapterList` 末尾统一调用，所以缓存命中/首取/后台补齐三条路径都会更新。 */
function updateDetailReadBtn(){
  const btn=$('#detail-read'),box=$('#detail-actions');
  if(!btn||!box)return;
  /* 换源二次确认（2026-10-22）：从书架「换源」进来的，详情页要能确认「就用这个源替换」。
   * 放在这里而不是静态 DOM，是因为它只在换源流程中存在，且文案要带原书名。 */
  const stale=box.querySelector('#detail-switch');
  if(stale)stale.remove();
  if(state.switchCtx){
    const orig=(state.books||[]).find(x=>x.id===state.switchCtx.bookId);
    if(orig){
      const sw=document.createElement('button');
      sw.id='detail-switch';sw.type='button';sw.className='secondary';
      sw.textContent='用这个源替换《'+(orig.title||'原书')+'》';
      sw.onclick=()=>{Promise.resolve(commitSourceSwitch()).catch(err=>{if(typeof toast==='function')toast('换源失败：'+((err&&err.message)||err),{kind:'error'});});};
      box.appendChild(sw);
    }
  }
  const r=state.remoteInfo;
  if(!r||!Array.isArray(r.toc)||!r.toc.length){box.hidden=true;return;}
  /* 信息层级（2026-10-22）：详情页原来只有书名/作者/简介，用户看不出「这本书来自哪个源、
   * 有多少章、我是不是已经加过书架」。这三项决定的正是「要不要读它」。 */
  const extra=$('#detail-meta-extra');
  if(extra){
    const srcName=String((r.source&&r.source.bookSourceName)||'未知来源');
    const inShelf=(state.books||[]).some(b=>b&&b.remote&&b.sourceUrl===r.bookUrl);
    extra.textContent=`来源：${srcName} · 共 ${r.toc.length} 章${inShelf?' · 已在书架':''}`;
  }
  const idx=Math.max(0,findTocIndex(r,r.lastHref,r.lastTitle));
  const row=r.toc[idx]||{};
  box.hidden=false;
  btn.dataset.idx=String(idx);
  const label=row.title||('第'+(idx+1)+'章');
  btn.textContent=(idx>0?'继续阅读 · ':'开始阅读 · ')+label;
}

function renderChapterList(chapters,key,reset){
  const p=chapterPager();
  if(reset||p.key!==key){
    p.key=key;p.page=1;
    // 换书必须清掉搜索词：否则新书的目录会被上一本的查询词过滤掉，而输入框里那个词还显眼地留着
    clearChapterQuery();
  }
  p.chapters=Array.isArray(chapters)?chapters:[];
  p.page=Math.min(Math.max(1,p.page||1),chapterPageCount(p.chapters.length));
  paintChapterPage();
  updateDetailReadBtn();
}

/* ── 目录搜索 ──
 *
 * 判据与原生版 / 阅读页目录抽屉**逐条相同**：标题 `includes`、忽略大小写。
 * 两处口径一旦不同，同一个关键词在详情页与阅读页会给出不同结果，用户只会认为其中一个坏了。
 *
 * ⚠️ 搜索**跨全部章节**，不只在当前这一页：
 *   目录动辄一两千章、每页 100 章，只搜当前页等于「搜不到就说没有」——是骗人的。
 *   命中集也不再分页：命中通常就那几条，翻页只会让用户怀疑自己漏了。
 *   （分页与搜索是两种浏览方式，同时开着只会互相干扰，所以搜索时页码条整体隐藏。）
 *
 * ⚠️ 查询词**不进 preferences**：它是「我现在想找一章」这个动作，不是一条要跨设备同步的偏好。
 *   （`state.chapterPager` 本来就不是持久化字段，与 `state.explore.page` 同性质。）
 */
function chapterHits(){const p=chapterPager(),q=(p.query||'').trim();if(!q)return null;const lc=q.toLowerCase();return p.chapters.filter(c=>String(c.title||'').toLowerCase().includes(lc));}
function setChapterQuery(q){const p=chapterPager();const next=String(q==null?'':q);if(p.query===next)return;p.query=next;paintChapterPage();}
/* 清掉搜索词并**恢复全量目录视图**（含清空输入框）。
 *
 * ⚠️ 重绘必须发生在这里。早先的实现只 `p.query=''` 不重绘，而调用方写的是
 *   `clearChapterQuery(); setChapterQuery('')` —— setChapterQuery 看到 p.query 已经是空串就直接 return，
 *   于是**整条链上一次重绘都没有**，列表停在搜索结果上：
 *   点「清除」之后输入框空了、但目录还是那几条命中（零命中时就是那句空态提示），
 *   而分页条也回不来。用户口径就是「点了清除没反应」。
 *   现在语义收口为「清除 = 清词 + 清输入框 + 恢复全量」，调用方只调它一个。 */
function clearChapterQuery(){
  const p=chapterPager(),input=$('#chapter-search');
  if(input)input.value='';
  if(!p.query)return;// 本来就没在搜索：不重绘（换书路径会紧跟 renderChapterList，避免多余一次渲染）
  p.query='';paintChapterPage();
}
function paintChapterPage(){
  const p=chapterPager(),query=(p.query||'').trim();
  const list=$('#chapter-list'),count=$('#chapter-search-count'),clear=$('#chapter-search-clear');
  if(clear)clear.hidden=!query;
  if(query){
    const hits=chapterHits()||[];
    if(count)count.textContent=`${hits.length}/${p.chapters.length}`;
    renderChapterPager(1,1);// 命中集不分页 → 顺带把页码条藏起来
    if(!hits.length){if(list)list.innerHTML=`<div class="empty">目录里没有匹配「${htmlEscape(query)}」的章节。</div>`;return;}
    fillChapterListChunked(list,hits);
    return;
  }
  if(count)count.textContent='';
  const total=chapterPageCount(p.chapters.length),from=(p.page-1)*CHAPTER_PAGE_SIZE;
  fillChapterListChunked(list,p.chapters.slice(from,from+CHAPTER_PAGE_SIZE));
  renderChapterPager(p.page,total);
}
// 翻页后列表若已滚出视口上方，把它拉回来：翻页按钮在列表下方，点完不回到列表顶就只能看到页脚，像是没反应。
function setChapterPage(page){const p=chapterPager(),total=chapterPageCount(p.chapters.length),next=Math.min(Math.max(1,Math.round(Number(page))||1),total);if(next===p.page)return;p.page=next;paintChapterPage();const box=$('#chapter-list'),rect=box&&box.getBoundingClientRect();if(rect&&rect.top<0)window.scrollTo({top:Math.max(0,window.scrollY+rect.top-96),behavior:'smooth'});}
function renderChapterPager(page,total){const box=$('#chapter-pager');if(!box)return;if(total<=1){box.hidden=true;box.innerHTML='';return;}box.hidden=false;const nums=pagerWindow(page,total).map(p=>p==='…'?'<span class="pg-gap">…</span>':`<button class="pg-num ${p===page?'active':''}" data-action="chapter-pg" data-pg="${p}" aria-label="第 ${p} 页">${p}</button>`).join('');box.innerHTML=`<button class="pg-step" data-action="chapter-pg" data-pg="${page-1}"${page<=1?' disabled':''}>上一页</button>${nums}<button class="pg-step" data-action="chapter-pg" data-pg="${page+1}"${page>=total?' disabled':''}>下一页</button><span class="pg-info">第 ${page}/${total} 页 · 每页 ${CHAPTER_PAGE_SIZE} 章</span>`;}
// 陈旧章节链接自愈：正文提取失败（典型：站点改版把旧章节 ID 301 到详情页）时，重取站点全量目录，
// 按标题把整本目录的旧 href 回填为新 href（并同步书架），然后重试加载当前章节；每「书+章节标题」只自愈一次防循环。
// 注意："未找到正文内容"可能由 CF challenge / 缓存坏变体/临时超时引起，不直接判定站点已下架。
const tocHealTried=new Set();
async function handleChapterLoadError(err){
  const r=state.remoteInfo,msg=String(err?.message||'');
  if(!/未找到正文内容/.test(msg)||!r?.bookUrl||!r?.lastTitle||!r?.source){renderLoadError(`正文加载失败：${msg}`);return;}
  const key=r.bookUrl+'|'+r.lastTitle;
  if(tocHealTried.has(key)){renderLoadError(`正文加载失败：${msg}`);return;}
  // 第一步：先绕过渲染缓存重取当前章节，排除「缓存了 CF 挑战页/坏变体」导致的假阴性
  $('#reading-content').innerHTML='<div class="load-error"><p>正文解析失败，正在绕过缓存重试当前章节…</p></div>';
  try{
    const retried=await fetchRemoteContent(r.source,r.lastHref,{noCache:true});
    if(retried.content&&retried.content.replace(/<[^>]+>/g,'').length>80){
      // 重试成功：说明是缓存或临时问题，直接按正常路径加载（复用 loadChapterIntoCache 写缓存）
      const entry=await loadChapterIntoCache(r.lastHref,r.source);
      entry.html=retried.content;entry.nextUrl=retried.nextUrl;entry.prevUrl=retried.prevUrl||'';entry.title=retried.rawTitle||'';entry.status='ready';entry.error='';entry.updatedAt=Date.now();
      await persistChapterCache(entry);
      loadRemoteChapter(r.source,r.lastHref,r.lastTitle);return;
    }
  }catch{/* 重试仍失败，继续走目录自愈 */}
  $('#reading-content').innerHTML='<div class="load-error"><p>章节链接可能已失效，正在按标题重新定位目录…（首次约需 10~60 秒，整本目录会一并修复）</p></div>';
  let siteDead=false;
  try{
    const resp=await requestWithFallback(r.bookUrl,r.source.bookSourceUrl,{});
    if(isCfChallenge(resp.raw))throw new Error('目录页被 Cloudflare 反爬拦截，无法用于自愈定位');
    const doc=new DOMParser().parseFromString(resp.raw,'text/html');
    const seen=new Set();
    const fresh=grabTocLinks(resp,r.source,seen);
    try{for(const c of await fetchTocFromIndexPage(doc,resp,r.source))if(!seen.has(c.href)){seen.add(c.href);fresh.push(c);}}catch{/* 目录页合并失败则仅用详情页列表 */}
    // 标题→新 href 映射：目录页条目后入列、覆盖详情页同名旧链
    const map=new Map();for(const c of fresh)map.set(c.title,c.href);
    tocHealTried.add(key);// 目录数据抓全才记「已自愈」；限流等临时失败不标记，允许稍后重试再自愈
    const target=map.get(r.lastTitle);
    // 域名安全校验：只接受与书源同域的新链接，防止代理地址（localhost）等异常基准混入目录
    let srcHost='';try{srcHost=new URL(r.source.bookSourceUrl).host}catch{}
    const sameHost=u=>{try{return new URL(u).host===srcHost}catch{return false}};
    if(target&&sameHost(target)&&target!==r.lastHref){
      for(const t of r.toc){const m=map.get(t.title);if(m&&sameHost(m)&&m!==t.href){t.href=m;}}
      const b=state.books.find(x=>x.remote&&x.sourceUrl===r.bookUrl);
      if(b){b.chapters=r.toc.map(t=>({title:t.title,href:t.href}));await saveBooksQueue();}
      loadRemoteChapter(r.source,target,r.lastTitle);return;
    }
    // 目录存在该标题但 href 未变：需要再次确认正文确实拿不到，且不是反爬页，才判定站点已下架
    if(target&&sameHost(target)&&target===r.lastHref){
      try{
        const verify=await fetchRemoteContent(r.source,target,{noCache:true});
        if(verify.content&&verify.content.replace(/<[^>]+>/g,'').length>80){
          // 居然拿到了：说明之前是缓存/临时问题，直接加载
          const entry=await loadChapterIntoCache(r.lastHref,r.source);
          entry.html=verify.content;entry.nextUrl=verify.nextUrl;entry.prevUrl=verify.prevUrl||'';entry.title=verify.rawTitle||'';entry.status='ready';entry.error='';entry.updatedAt=Date.now();
          await persistChapterCache(entry);
          loadRemoteChapter(r.source,target,r.lastTitle);return;
        }
      }catch{/* 确认拿不到 → siteDead */}
      siteDead=true;// 站点目录同样指向该（失效）链接，且正文确实拿不到 → 源站点已无此章节内容
    }
  }catch(e){
    // 自愈过程中被反爬/超时：不标记 siteDead，给用户明确的反爬提示
    if(/Cloudflare|反爬|challenge/i.test(String(e.message||''))){
      renderLoadError(`自愈被站点反爬拦住了，没法确认章节状态。要么在浏览器过一遍验证，要么把 cf_clearance / User-Agent 填进书源 header，要么过会儿再试。`);
      return;
    }
    /* 自愈失败 → 走常规错误页 */
  }
  if(siteDead){
    renderLoadError('章节在源站点已失效：站点目录同样指向死链，该章节内容已被站点下架/迁移，暂时无法阅读；可点「上一章 / 下一章」阅读相邻章节');
  }else{
    renderLoadError(`正文加载失败：${friendlyErr(msg)}`);
  }
}
// 注：原 nextRemoteEntry()（按 lastHref 取目录下一章）已被 flowNextTarget() 取代——无缝续读下「下一章」要基于
// 章节流最后一段（而非当前阅读段）推导，否则会出现「已拼接到第 3 章却按第 1 章取下一章」的错位。
/* 源版本指纹（2026-11-25）：源规则一变，旧章节缓存自动失效。
 * 改造前只有入口常量 v=4 —— 改规则必须手工 bump，忘了就永远读到「按旧规则解析」的正文。
 * 判据刻意宽松：老行没有 srcFp 时按 v 放行（不一次性作废 100 章），只有「两边都有且不同」才判失效。
 * 哈希用 FNV-1a/32：只服务「变没变」，不要求抗碰撞；零新依赖、不新增页面全局。 */
function chapterSrcFp(source){
  try{
    const key=[source?.bookSourceUrl||'',JSON.stringify(source?.ruleContent||{}),JSON.stringify(source?.ruleToc||{}),JSON.stringify(source?.ruleBookInfo||{})].join('|');
    let h=2166136261;
    for(let i=0;i<key.length;i++){h^=key.charCodeAt(i);h=Math.imul(h,16777619);}
    return (h>>>0).toString(36);
  }catch{return '';}
}
/* 预取请求的可取消信号（P0-3）：外部 signal 只是「建议」——
 * 一旦有非预取调用方 join 进来（entry._keep），就不能再中止：
 * 两者共用同一个 _promise，掐断预取会把读者正要看的那一章一起掐掉。 */
function pfSignalFor(entry,opts){
  const ext=opts?.signal;
  if(!ext||typeof AbortController!=='function')return null;
  const ctrl=new AbortController();
  const fire=()=>{if(!entry._keep){try{ctrl.abort();}catch{/* 已中止 */}}};
  if(ext.aborted)fire();else ext.addEventListener('abort',fire,{once:true});
  return ctrl;
}
async function loadChapterIntoCache(href,source,opts){
  /* ⚠️ _keep 必须在**第一个 await 之前**登记：预取链的 abort 与读者的 join 可能落在同一个 tick，
   * 晚一个微任务就漏判 —— 实测（tests/qa-prefetch.js A3）读者的调用与 ctrl.abort() 背靠背时，
   * 请求被误杀。这里先同步打标，下面那条 loading 分支再补一次（幂等）。 */
  if(!opts?.prefetch){
    const cur=state.chapterCache.store.get(href);
    if(cur&&cur.status==='loading')cur._keep=true;
  }
  await window.yrEnsureSandbox?.(source);
  const cache=state.chapterCache,existing=cache.store.get(href);
  /* 有非预取调用方（阅读正文 / 首章 / 手动翻章）join 进来就记一笔 _keep：
   * 这条请求从此不可被预取链取消（见 pfSignalFor）。 */
  if(existing?.status==='loading'&&existing._promise){if(!opts?.prefetch)existing._keep=true;return existing._promise;}
  if(existing?.status==='ready')return existing;
  /* P0-1（2026-11-25）：内存未命中 → 回源 IndexedDB。
   * 改造前只有「首章入口」读 IDB，预取与续接只看内存 8 条 ⇒ 预取过的章一溢出就得重抓，
   * 而磁盘里 100 条 / 30 天的正文完全没人用。四条门槛：ready + v===4 + 未过 TTL + 源指纹一致。
   * opts.noCache（整本下载 / 手动刷新）与 opts.skipIdb（调用方刚查过）都不走这条路。 */
  if(!opts?.noCache&&!opts?.skipIdb){
    const hit=await db.getCache(href).catch(()=>null);
    const fp=chapterSrcFp(source);
    if(hit&&hit.status==='ready'&&hit.v===4&&hit.html&&hit.href===href
       &&Date.now()-(hit.updatedAt||0)<=cache.ttlPersist
       &&(!hit.srcFp||!fp||hit.srcFp===fp)){
      const revived={href,status:'ready',html:hit.html,nextUrl:hit.nextUrl||'',prevUrl:hit.prevUrl||'',title:hit.title||'',isPageNext:false,pageCount:1,error:'',v:4,srcFp:fp||hit.srcFp||'',updatedAt:Date.now()};
      cache.store.set(href,revived);trimCache();return revived;
    }
  }
  const entry={href,status:'loading',html:'',nextUrl:'',prevUrl:'',title:'',isPageNext:false,pageCount:1,error:'',v:4,srcFp:chapterSrcFp(source),updatedAt:Date.now(),retryCount:0,nextRetryAt:0};
  cache.store.set(href,entry);trimCache();
  const ctrl=pfSignalFor(entry,opts);   // 预取链可取消；有非预取 join 后自动失效（见 pfSignalFor）
  const promise=(async()=>{try{
  // 抓取模式由 fetchRemoteContent 决定：**缺省是 webView 优先** —— 只有书源声明
  // `renderMode:'plain'`、或调用方传 `opts.preferPlain` 时才 plain 优先。opts 原样透传，
  // 整本下载正是靠它按场景要求 plain 优先，从而绕开每章一次的 Playwright 渲染。
  // 不再因「导航锚点缺失」重取，避免同一章节发起两次完整请求；导航缺失由 loadRemoteChapter 用目录相邻章节兜底。
  const fetched=await fetchRemoteContent(source,href,ctrl?{...opts,signal:ctrl.signal}:opts);
  entry.html=fetched.content;entry.nextUrl=fetched.nextUrl;entry.prevUrl=fetched.prevUrl||'';entry.title=fetched.rawTitle||'';entry.isPageNext=fetched.isPageNext===true;entry.status='ready';
  // T15：章节内分页自动合并——御宅屋 yswhub 等站点把一章拆成 _2/_3 多个分页，
  // 用户读完第一页后 nextUrl 仍是同章第二页；这里自动链式预取并追加到 entry.html，到非分页（真下一章）或达到上限为止。
  // 合并后 entry.nextUrl 指向「最后分页之后的真下一章」；阅读器点「下一章」直接跳过去，不会卡分页。
  // 【规则驱动】分页合并是否启用由书源声明：ruleContent.mergePages===true 才合并（默认不合并，防误并）；
  //   单章合并上限 ruleContent.maxPages（默认 8）。按钮文案可经 nextChapterText/nextPageText 等覆盖。
  if(entry.isPageNext && source.ruleContent?.mergePages===true){
    const MAX_PAGES=Math.min(Number(source.ruleContent?.maxPages)||8,50);
    while(entry.isPageNext && entry.pageCount<MAX_PAGES && entry.nextUrl){
      const more=await fetchRemoteContent(source,entry.nextUrl,opts);
      entry.pageCount++;
      // 每一页（含第 2 页）正文前都标注页码。此前 `pageCount>2` 的旧判断会让恰好 2 页的章节漏标「（第 2 页）」，
      // 且第 3 页起的标记内容与页码错位——改为无条件插入：pageCount 先自增、后拼页标，页码天然对应当前分页。
      entry.html+=`<p class="page-break-sep">（第 ${entry.pageCount} 页）</p>`+more.content;
      entry.nextUrl=more.nextUrl||'';
      entry.isPageNext=!!more.isPageNext&&!!entry.nextUrl;
    }
    if(entry.isPageNext){entry.isPageNext=false;entry.nextUrl='';/* 超过页数上限：放弃剩余分页，避免无界递归 */}
  }
}catch(err){entry.status='error';entry.error=err.message||'预加载失败';if(err?.name==='AbortError'||err?.aborted||ctrl?.signal?.aborted)entry.aborted=true;}entry.updatedAt=Date.now();/* 整本下载传 skipPersist：正文反正要写进 localContent，章节缓存再写一份只是白白
 * 触发 trimPersistentCache（getAllByUpdatedAt 读**整个** store，上限 100 条 × 7KB）——
 * 1000 章的书等于白读几百 MB / 白做几百次淘汰。缓存**读**不受影响（opts.skipIdb 才有那效果）。 */
if(opts?.skipPersist!==true)await persistChapterCache(entry);updatePrefetchState();return entry;})();entry._promise=promise;return promise;}
function trimCache(){const{store,max,ttl}=state.chapterCache,now=Date.now();for(const[k,v]of store){if(now-v.updatedAt>ttl)store.delete(k);}if(store.size>max){const oldest=[...store.entries()].sort((a,b)=>a[1].updatedAt-b[1].updatedAt).map(e=>e[0]);for(const k of oldest.slice(0,store.size-max))store.delete(k);}}
async function persistChapterCache(entry){try{await db.putCache({href:entry.href,html:entry.html,nextUrl:entry.nextUrl,prevUrl:entry.prevUrl||'',title:entry.title,status:entry.status,error:entry.error,v:entry.v||4,srcFp:entry.srcFp||'',updatedAt:entry.updatedAt});}catch{}await trimPersistentCache();}
async function trimPersistentCache(){try{const all=await idb.getAllByUpdatedAt('chapterCache');if(!all||!all.length)return;const now=Date.now(),cutoff=now-state.chapterCache.ttlPersist,expired=all.filter(e=>e.updatedAt&&e.updatedAt<cutoff),fresh=all.filter(e=>!(e.updatedAt&&e.updatedAt<cutoff)).sort((a,b)=>(a.updatedAt||0)-(b.updatedAt||0)),overflow=fresh.slice(0,Math.max(0,fresh.length-state.chapterCache.maxPersist));for(const e of [...new Set([...expired.map(x=>x.href),...overflow.map(x=>x.href)])]){if(e)await idb.delete('chapterCache',e);}}catch{}}
async function loadRemoteChapter(source,href,title){state.current=null;// 进入远程阅读：清空本地书上下文，防止 changeChapter/trackScroll 误操作上一本书
logAct('reader','reader.chapter',title||href||'',href?'ok':'fail','远程书源换章','low');
// 旧版本 bug 导致书架/目录中 href 被存成标题文本，点击「原网页」会 404；先尝试按标题重抓目录修复
if(!isValidChapterHref(href,source)){
  /* 先切到阅读页再修：repairBadHref 要重抓整本目录（网络，可能十几秒），期间还停在详情页的话，
   * 用户看到的就是「点了没反应」；失败时 renderLoadError 写的也是 #reading-content —— 不切页同样看不到。
   * 2026-09-20 就是这个组合把「多域名书源章节地址被判非法」伪装成了「点击无响应」。 */
  flowReset('remote');showPage('reader');$('#reader-title').textContent=title||'加载中…';$('#reading-content').innerHTML='正在校验章节地址…';
  const fixed=await repairBadHref(source,href,title);
  if(fixed){href=fixed;title=title||titleOfHref(href)||'未命名章节';}
  else{renderLoadError(`章节链接无效：${htmlEscape(String(href||'').slice(0,80))} 不是有效的章节地址。这本书的数据可能被旧版本写坏了：从目录重选一章，或删掉重新添加。`);return;}
}
// T15b：上一章/下一章可能把用户引到分页 URL（如 /read/101903/10615309_2.html），
// 落在「第 2 页」时 isPageNext=false 不会触发分页合并 → 漏掉第 1 页内容。
// 启用 mergePages 的书源：自动把分页 URL 回退到首页 /read/101903/10615309.html，由合并循环串起所有分页。
if(source.ruleContent?.mergePages===true){
  const baseHref=findChapterBase(href,pageOffset(source));
  if(baseHref&&baseHref!==href){href=baseHref;title=title||titleOfHref(href)||'未命名章节';}
}
state.remoteInfo={...state.remoteInfo,lastTitle:title,lastHref:href};/* ⚠️ 顺序：先把新流上下文建起来（flowReset 顺带清掉旧流与旧锚点），再切页 —— showPage('reader') 里同步调 restoreReaderSpot → flowSync → flowPrevTarget，用的是**当前** remoteInfo 的目录；反过来的话那一瞬间流与目录分属两本书，越界读 .title 抛 TypeError 会打断整个换章（见 flowContextKey）。 */
flowReset('remote');showPage('reader');updateSourcePageBtn();$('#reader-title').textContent=title||'加载中…';let cached=state.chapterCache.store.get(href);if(!(cached?.status==='ready')){const persisted=await db.getCache(href);if(persisted?.status==='ready'&&persisted.v===4){// v4 起才可信：v1/v2 可能含「整页垃圾」/「合并前」旧数据；v3 含「上游降级时的网页试读片段」（番茄 content='Invalid' 那几分钟），且片段本身不带任何标记可识别 ⇒ 只能整体作废重抓一次。整本下载的正文在 localContent，不受影响
cached=persisted;state.chapterCache.store.set(href,cached);trimCache();}}if(cached?.status==='ready'){state.remoteInfo.nextUrl=cached.nextUrl;state.remoteInfo.prevUrl=cached.prevUrl||'';if(!title)title=cached.title||titleOfHref(href)||'未命名章节';state.remoteInfo.lastTitle=title;$('#reader-title').textContent=title;
// 站点页面变体可能缺导航锚点：按目录相邻章节兜底（目录 href 过期时点击会报明确错误，不影响自愈链路）
const at0=findTocIndex(state.remoteInfo,href,title);if(!state.remoteInfo.nextUrl&&at0>=0)state.remoteInfo.nextUrl=state.remoteInfo.toc[at0+1]?.href||'';if(!state.remoteInfo.prevUrl&&at0>=0)state.remoteInfo.prevUrl=state.remoteInfo.toc[at0-1]?.href||'';
{const _v=window.yrVideo?.urlOf(source,cached.html,href);if(_v){window.yrVideo.show(_v,{title,index:at0,total:state.remoteInfo.toc?.length||0,source,href});updatePrefetchState();updateShelfProgress();updateShelfBtn();recentSaveNow().catch(()=>{});return;}}flowSeedRemote(href,title,cached);flowRender();flowScrollTo(0);flowConsumePendingScroll();updatePrefetchState();prefetchNext();updateShelfProgress();updateShelfBtn();recentSaveNow().catch(()=>{});scheduleFlowCheck();return;}$('#reading-content').innerHTML='正在加载正文…';const loadT0=Date.now(),loadTick=setInterval(()=>{const el=document.querySelector('#reading-content');if(el&&el.textContent.startsWith('正在加载正文'))el.textContent=`正在加载正文…（已等 ${Math.round((Date.now()-loadT0)/1000)} 秒，站点有点慢）`;},3000);try{const entry=await loadChapterIntoCache(href,source,{skipIdb:true});clearInterval(loadTick);if(entry.status==='error')throw new Error(entry.error||'正文加载失败');state.remoteInfo.nextUrl=entry.nextUrl;state.remoteInfo.prevUrl=entry.prevUrl||'';if(!title)title=entry.title||titleOfHref(href)||'未命名章节';state.remoteInfo.lastTitle=title;$('#reader-title').textContent=title;healTocHref(title,href);
// DOM 翻页缺失时按目录相邻章节兜底
const at=findTocIndex(state.remoteInfo,href,title);if(!state.remoteInfo.nextUrl&&at>=0)state.remoteInfo.nextUrl=state.remoteInfo.toc[at+1]?.href||'';if(!state.remoteInfo.prevUrl&&at>=0)state.remoteInfo.prevUrl=state.remoteInfo.toc[at-1]?.href||'';
{const _v=window.yrVideo?.urlOf(source,entry.html,href);if(_v){window.yrVideo.show(_v,{title,index:at,total:state.remoteInfo.toc?.length||0,source,href});updatePrefetchState();updateShelfProgress();updateShelfBtn();recentSaveNow().catch(()=>{});return;}}flowSeedRemote(href,title,entry);flowRender();flowScrollTo(0);flowConsumePendingScroll();state.loadRetryCount=0;updatePrefetchState();prefetchNext();updateShelfProgress();updateShelfBtn();recentSaveNow().catch(()=>{});scheduleFlowCheck();}catch(err){clearInterval(loadTick);flowReset('remote');handleChapterLoadError(err);}}
// 目录自愈：站内「上一章/下一章」实际可用的章节地址回填目录，替换站点过期 ID
function healTocHref(title,href){const r=state.remoteInfo;if(!title||!href||!r?.toc?.length)return;const at=r.toc.findIndex(t=>t.title===title&&t.href!==href);if(at<0)return;r.toc[at].href=href;const b=state.books.find(x=>x.remote&&x.sourceUrl===r.bookUrl);if(b&&b.chapters?.[at]){b.chapters[at].href=href;saveBooksQueue();}}
function tocEntries(){const cur=state.current;if(cur&&cur.book>=0&&state.books[cur.book]){const b=state.books[cur.book];return b.chapters.map((c,i)=>({title:c.title,index:i}));}const r=state.remoteInfo;return (r?.toc||[]).map((t,i)=>({title:t.title,href:t.href,index:i}));}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'loadBookDetail',{configurable:true,enumerable:true,get:()=>loadBookDetail,set:v=>{loadBookDetail=v;}});
Object.defineProperty(window,'readTocCache',{configurable:true,enumerable:true,get:()=>readTocCache,set:v=>{readTocCache=v;}});
Object.defineProperty(window,'writeTocCache',{configurable:true,enumerable:true,get:()=>writeTocCache,set:v=>{writeTocCache=v;}});
Object.defineProperty(window,'fillChapterListChunked',{configurable:true,enumerable:true,get:()=>fillChapterListChunked,set:v=>{fillChapterListChunked=v;}});
Object.defineProperty(window,'chapterPageCount',{configurable:true,enumerable:true,get:()=>chapterPageCount,set:v=>{chapterPageCount=v;}});
Object.defineProperty(window,'renderDetailHead',{configurable:true,enumerable:true,get:()=>renderDetailHead,set:v=>{renderDetailHead=v;}});
Object.defineProperty(window,'renderChapterList',{configurable:true,enumerable:true,get:()=>renderChapterList,set:v=>{renderChapterList=v;}});
// 目录搜索：app.js 的事件绑定与基准脚本都要调它们
Object.defineProperty(window,'setChapterQuery',{configurable:true,enumerable:true,get:()=>setChapterQuery,set:v=>{setChapterQuery=v;}});
Object.defineProperty(window,'chapterHits',{configurable:true,enumerable:true,get:()=>chapterHits,set:v=>{chapterHits=v;}});
Object.defineProperty(window,'clearChapterQuery',{configurable:true,enumerable:true,get:()=>clearChapterQuery,set:v=>{clearChapterQuery=v;}});
Object.defineProperty(window,'setChapterPage',{configurable:true,enumerable:true,get:()=>setChapterPage,set:v=>{setChapterPage=v;}});
Object.defineProperty(window,'loadChapterIntoCache',{configurable:true,enumerable:true,get:()=>loadChapterIntoCache,set:v=>{loadChapterIntoCache=v;}});
Object.defineProperty(window,'trimCache',{configurable:true,enumerable:true,get:()=>trimCache,set:v=>{trimCache=v;}});
Object.defineProperty(window,'trimPersistentCache',{configurable:true,enumerable:true,get:()=>trimPersistentCache,set:v=>{trimPersistentCache=v;}});
Object.defineProperty(window,'loadRemoteChapter',{configurable:true,enumerable:true,get:()=>loadRemoteChapter,set:v=>{loadRemoteChapter=v;}});
Object.defineProperty(window,'healTocHref',{configurable:true,enumerable:true,get:()=>healTocHref,set:v=>{healTocHref=v;}});
Object.defineProperty(window,'tocEntries',{configurable:true,enumerable:true,get:()=>tocEntries,set:v=>{tocEntries=v;}});
/* 目录是「按页加载」的（见 TOC_FIRST_PAGES），要落库的动作（加入书架/下载）先调它把剩余页抓完。 */
Object.defineProperty(window,'ensureFullToc',{configurable:true,enumerable:true,get:()=>ensureFullToc,set:v=>{ensureFullToc=v;}});
})();
