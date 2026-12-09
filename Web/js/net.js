/* 源阅 · 抓取层：请求规格 / 通道降级 / 正文解析 / 站点自适应
 *
 * 只负责「拿到网页文本并解析成结构化结果」，不碰界面。
站点特有行为全部由书源字段驱动，本模块不硬编码任何站点特征。
 *
 * 在 index.html 中的加载次序：2 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

// ===== 书源自适应辅助：站点特有行为全部由书源字段驱动，app 层不再硬编码站点特征 =====
// bookDetailUrlPattern（书源级）：详情页 pathname 正则（如 snxsw '^/book/[^/]+/?$'），驱动章节重定向检测与导航链接过滤
function detailRe(source){try{return source?.bookDetailUrlPattern?new RegExp(source.bookDetailUrlPattern):null}catch{return null}}
function isBookDetailPath(u,re){if(!re)return false;try{return re.test(new URL(u).pathname)}catch{return false}}
// 翻页提取链（顺序）：ruleContent.nextContentUrl/prevContentUrl 规则 → navFallback!==false 时通用 DOM <a> → JS 变量导航探测
function chapterNavUrl(doc,kw,base,re){for(const a of doc.querySelectorAll('a')){const t=(a.textContent||'').trim();if(t&&t.includes(kw)){const h=a.getAttribute('href')||'';if(!h||/^javascript/i.test(h))continue;const abs=SourceEngine.absolute(h,base);if(isBookDetailPath(abs,re))continue;return abs;}}return '';}
// JS 变量导航探测（反爬变体，最后兜底）：无 href 的 span + onclick → function fn(){location=v} → var v='/read/..html'
function jsNavUrl(raw,kw,base,re){try{const inj=new RegExp("\\.([\\w-]+)'?\\)\\.attr\\('onclick'\\s*,\\s*'(\\w+)\\(\\)'\\)\\.text\\('"+kw+"'\\)").exec(raw);if(!inj)return '';const fn=inj[2],def=new RegExp('function\\s+'+fn+'\\s*\\(\\)\\s*\\{\\s*location\\s*=\\s*(\\w+)').exec(raw);if(!def)return '';const val=new RegExp("var\\s+"+def[1]+"\\s*=\\s*'([^']+)'").exec(raw);if(!val)return '';const abs=SourceEngine.absolute(val[1],base);if(isBookDetailPath(abs,re))return '';return abs;}catch{return ''}}
// T15：判断 nextUrl 是否为当前章节的内部分页（同章第 2/3/…页）。
// 站点常用分页 URL 模式：① …/1234_2.html ② …/1234-2.html ③ …/1234?page=2 / ?p=2 → 全部算「页内翻页」而非真下一章。
// 设计：仅匹配同源的 URL，避免把跨书 / 跨章节误判成「内部分页」。
// T15c：站点分页序号偏移（书源级 ruleContent.pageIndexOffset，默认 0）。
// 多数站点用「第 1 页 = /1234.html，第 2 页 = /1234_2.html」；但部分笔趣阁系模板用
// 「第 1 页 = /1234.html，第 2 页 = /1234_1.html，第 3 页 = /1234_2.html」——序号比真实页码小 1。
// 此时书源声明 pageIndexOffset: 1，判定阈值从「序号 ≥ 2」放宽为「序号 ≥ 1」，合并链才能从第 1 页触发。
// 默认 0 时逻辑与历史版本完全一致，不影响既有书源。
function pageOffset(source){const n=Number(source?.ruleContent?.pageIndexOffset);return Number.isFinite(n)&&n>=0?n:0;}
// T15d：把章节 URL 的 pathname 拆成 {prefix, num, seq}——num 为章节主段 ID，seq 为分页序号（0 表示无后缀首页）。
// 关键：`([-_]\d+)?` 让「基准 URL 本身就是分页 URL」（如 …/10443614_1.html）也能正确拆出主段 ID。
// 旧实现用 `^(.*?)(\d+)\.[a-zA-Z]+$` 从带后缀的 URL 取基准，会把 `10443614_` 当前缀、`1` 当主段号，
// 于是拿 `_2.html` 去比对必然失败 → 合并链最多只走 2 页（实测 biquga/biquh 的首章都只合并到第 2 页就停）。
function splitChapterPath(pathname){
  const m=String(pathname||'').match(/^(.*?)(\d+)([-_](\d+))?\.[a-zA-Z]+$/);
  if(!m)return null;
  return { prefix:m[1], num:m[2], seq:m[3]?Number(m[4]):0 };
}
function isPageOf(url,baseUrl,offset=0){
  if(!url||!baseUrl)return false;
  const minSeq=2-(Number(offset)||0);
  try{
    const u=new URL(url,baseUrl),b=new URL(baseUrl);
    if(u.host!==b.host)return false;/* 跨域直接短路；同 path + query 分页由下方独立分支处理 */
    if(u.href===b.href)return false;/* 自身不算自己的下一页（防自引用导致合并空转） */
    const B=splitChapterPath(b.pathname),U=splitChapterPath(u.pathname);
    if(!B||!U)return false;
    // …/1234_N.ext 或 …/1234-N.ext：同前缀 + 同主段 ID + 序号达标
    if(B.prefix===U.prefix&&B.num===U.num&&U.seq>0&&U.seq>=minSeq)return true;
    // …/1234.html?page=N 或 ?p=N ≥ minSeq（base 与 u 同 pathname）
    if(u.pathname===b.pathname){
      const qp=parseInt(u.searchParams.get('page')||u.searchParams.get('p')||'0',10);
      if(qp>=minSeq)return true;
    }
  }catch{}
  return false;
}
// T15b 反向：给定一个 URL，判断它是不是某章的子页（_N / -N / ?page=N≥2），若是则返回「基章节 URL」。
// 用于「上一章/下一章」链到分页（如 /read/101903/10615309_2.html）时，自动回退到首页 /read/101903/10615309.html
// 再走合并逻辑，避免分页 URL 被当成独立章节、缺失前面页的内容。
function findChapterBase(href,offset=0){
  if(!href)return null;
  const minSeq=2-(Number(offset)||0);// 见 pageOffset：站点序号比真实页码小 1 时，_1 也应回退到无后缀首页
  try{
    const u=new URL(href);
    // …/1234_N.ext / …/1234-N.ext（N≥minSeq）
    const m=u.pathname.match(/^(.*?\d+)([-_])(\d+)(\.[a-zA-Z]+)(\?.*)?$/);
    if(m&&Number(m[3])>=minSeq)return new URL(m[1]+m[4]+(m[5]||''),u).href;
    // …/1234.html?page=N / ?p=N ≥ minSeq
    if(u.search){
      const qp=parseInt(u.searchParams.get('page')||u.searchParams.get('p')||'0',10);
      if(qp>=minSeq){
        u.searchParams.delete('page');u.searchParams.delete('p');
        return u.href;
      }
    }
  }catch{}
  return null;
}
// splitSpec：把 'url,{...options}' 拆成 [url, options]；用 JSON.parse 校验，避免被 URL 内嵌 {{}} 干扰
function splitSpec(rawUrl){rawUrl=String(rawUrl||'');let i=rawUrl.lastIndexOf(',{');while(i>0){try{return[rawUrl.slice(0,i).trim(),JSON.parse(rawUrl.slice(i+1))]}catch{i=rawUrl.lastIndexOf(',{',i-1)}}return[rawUrl,null]}
// 通用正文容器白名单：识别准确度从高到低，避免被 nav/footer 卷进去。
// 既有通用站（#content/.content/#chaptercontent/#booktxt/#book_text/#txtContent 等），
// 也覆盖御宅屋(yswhub.cc) 的 #nr/#nr1/.nr_nr，以及 .Readcontent/.con_main 等老牌小说站。
// 阈值 80 字符：在 yswhub 这种短章节（开头几行只有"作者按"的番外序章）也能命中但不误中导航短链。
// ⚠️ 多个候选同时命中时**丢弃「还包着另一个候选」的外层容器**：外层容器常把章节标题与翻页导航一起圈进来。
//    snxsw 实测 .content（9944 字、含 4 个 <a> 翻页链接与 <h1 id="chaptername">）正好包住真正的
//    div#txt.txt（9895 字、0 链接）；旧实现按白名单顺序取首个命中，于是把标题和「上一页/下一页」当成正文渲染。
//    只在候选互相嵌套时改变结果，因此对「并列候选」的站点行为完全不变。
function pickChapterContainer(doc){
  const WHITELIST=[
    '#content','.content','#chaptercontent','#booktxt','#book_text','.chapter-content','#txtContent',
    '#nr','#nr1','.nr_nr',          // 御宅屋 (yswhub.cc) — div id="nr" > div id="nr1" > p
    '.Readcontent','.read_content','.read_con','#readcontent',
    '.con_main','.con_top','#con_main','.article-body','#article','.article_content',
    '.txt','#txt'                   // 极常见的正文容器名，优先级最低（常紧贴外层 .content 内）
  ];
  const cands=[];
  for(const sel of WHITELIST){
    for(const n of doc.querySelectorAll(sel)){
      if(n.textContent.replace(/\s/g,'').length>80&&!cands.some(c=>c.node===n))cands.push({sel,node:n});
    }
  }
  if(!cands.length)return null;
  const kept=cands.filter(c=>!cands.some(o=>o!==c&&c.node.contains(o.node)));
  return (kept[0]||cands[0]).node;
}
// 源规则 content 回退：通用白名单未命中时，直接用 source.ruleContent.content 规则（如 #nr1 p@textNodes）抽取。
// 兜底场景：站点用 id 的容器名不在白名单（书源维护者写得不错但客户端没列）——这条路径让源规则真正起作用。
function pickContentByRule(raw,rule){if(!rule)return'';try{const v=SourceEngine.extract(raw,rule);if(v==null)return'';return Array.isArray(v)?v.join('\n\n'):String(v);}catch{return'';}}
// 独立目录页解析（规则驱动）：ruleToc.nextTocUrl 给目录入口/翻页链接（如 snxsw btn-mulu→/index/、page_num 翻页），
// ruleToc.tocPageCss 给目录页章节链接选择器。站点常把全量目录拆两半（详情页 1~60 章+最新章节，目录页从 61 章起）→ 与主目录合并去重。
// entryHref 参数：调用方已探测到目录入口时直接传入（跳过自身探测，用于「详情页无目录、目录外置独立页」场景如御宅屋 /indexlist/）
/* 目录分页「页列表」探测（2026-12-03 加）：杰奇类模板把分页做成
 *   <select name="pageselect" onchange="self.location.href=options[selectedIndex].value">
 *     <option value="/html/951221/asc-2/">第21 - 40章</option> … 共 75 个
 *   </select>
 * **没有「下一页」链接**（只有 <a class="before">上一页</a> 这种无 href 的装饰）。只认 nextTocUrl 的后果：
 * 实测 m.kudushu.org/book/951221/ 详情页只给 20 章，站点实际 75 页 / 约 1500 章，而合并一步都走不出去
 * —— 用户看到的正是「已加载 20 个章节，正在后台合并完整目录…」永远不动。
 * 就算有「下一页」，MAX_TOC_PAGES=60 也吃不下 75 页（静默漏后 15 页 ≈ 300 章）。
 * 所以优先读站点**自己声明**的完整页列表：这比猜更可信，也一次解决上面两个坑。
 * 判据刻意保守（选项文本必须是「第N-M章」或纯数字页码），免得把「分类下拉 / 排序下拉」当成目录页。 */
function tocPagerUrls(doc,baseUrl){
  if(!doc)return[];
  for(const sel of doc.querySelectorAll('select')){
    const opts=[...sel.querySelectorAll('option')];
    if(opts.length<2)continue;
    const isPager=opts.some(o=>/第\s*\d+\s*[-–—~至]\s*\d+\s*章/.test((o.textContent||'').trim())||/^\d+$/.test((o.textContent||'').trim()));
    if(!isPager)continue;
    const urls=[];
    for(const o of opts){const v=(o.getAttribute('value')||'').trim();if(!v||/^(javascript:|#)/i.test(v))continue;const abs=SourceEngine.absolute(v,baseUrl);if(abs&&!urls.includes(abs))urls.push(abs);}
    if(urls.length>=2)return urls;
  }
  return[];
}
// 单页目录抓取：先 plain，抽到 0 章节再 webview 重取（站点把章节列表塞进脚本渲染时的既有兜底）
async function crawlOneTocPage(url,ctx){
  const {source,seen,req}=ctx;
  let resp=req?await req(url,source.bookSourceUrl,{}):await requestWithFallback(url,source.bookSourceUrl,{});
  let links=grabTocLinks(resp,source,seen);
  if(links.length)return{links,resp};
  resp=req?await req(url+',{ "webView": true }',source.bookSourceUrl,{},SourceEngine.request):await SourceEngine.request(url+',{ "webView": true }',source.bookSourceUrl,{});
  return{links:grabTocLinks(resp,source,seen),resp};
}
// 老链路续页：tocPageNextCss（页码条「下一页」）优先 → nextTocUrl 规则；已在 seq 里的一律不再入队（防回环）
function pushNextTocUrl(seq,resp,url,tocRule){
  const d=new DOMParser().parseFromString(resp.raw,'text/html');
  const nextRaw=(tocRule.tocPageNextCss?d.querySelector(tocRule.tocPageNextCss)?.getAttribute('href'):'')||d.querySelector('.page_num a.y')?.getAttribute('href')||extractRuleOr(resp.raw,tocRule.nextTocUrl)||'';
  if(!nextRaw||/^(javascript:|#)/.test(nextRaw))return;
  const absNext=SourceEngine.absolute(nextRaw,url);
  if(absNext&&absNext!==url&&!seq.includes(absNext))seq.push(absNext);
}
/* 目录翻页上限两档（原来内联在 fetchTocFromIndexPage 里，2026-12-03 提到模块级给 tocPlan 共用）。
 * 老链路跟着「下一页」逐页走：60 页 × 50 章 ≈ 3000 章，够用（原值 10 页会让千章书静默漏 60%）。
 * paged 是站点自报的 <select> 页列表，页数是站点自己写的、比猜可信，另给 200 页封顶
 * （≈4000 章 @20/页），防某个站塞上千个 option 把用户拖死。两档都必须**严格串行**。 */
const MAX_TOC_PAGES=60,MAX_TOC_PAGES_DECLARED=200;

/* 翻页计划（2026-12-03）：把「站点有哪几页」和「这次抓哪几页」拆开。
 * 起因：苦读书 82 页的书一次性抓完要 3~4 分钟，用户打开详情页只看到 20 章且不知道在跑什么。
 * 现在详情页只抓前几页给出可读目录，剩下的滚到底再抓 —— `plan.i` 就是那条游标，**有状态**，
 * 由调用方持有（catalog.js 存在 state.remoteInfo.tocPlan 上），crawlTocStep 每次原地推进。
 * 返回 null 表示这本没有目录页可抓（既没分页、也没目录入口），调用方沿用详情页目录即可。 */
function tocPlan(doc,response,source,entryHref){
  const tocRule=source.ruleToc||{},pageUrl=response.finalUrl||response.url||source.bookSourceUrl;
  const pager=tocPagerUrls(doc,pageUrl);
  // 目录入口：优先调用方传入 → nextTocUrl 规则 → 通用识别「开始阅读(目录)/全本目录/章节目录」等按钮（不硬编码站点路径）
  if(!entryHref)entryHref=extractRuleOr(response.raw,tocRule.nextTocUrl);
  if(!entryHref&&!pager.length)entryHref=findTocEntryHref(doc,response.raw);
  if(!entryHref&&!pager.length)return null;
  const paged=pager.length>0,seq=paged?pager.filter(u=>u!==pageUrl):[SourceEngine.absolute(entryHref,source.bookSourceUrl)];
  return{seq,paged,i:0,failed:0,limit:paged?Math.min(seq.length,MAX_TOC_PAGES_DECLARED):MAX_TOC_PAGES};
}
/* 抓 count 页，游标原地前进，新章节**追加**进调用方给的 all（同一个数组，合并侧按 idx 增量读）。
 * count=Infinity 表示抓到底（fetchTocFromIndexPage 的老行为不变）。
 * 返回值 more=true 表示队列里还有没抓的页 —— 详情页据此决定要不要显示「加载更多」。
 * ⚠️ 2026-10-23 **实测否决**「预推测并发翻页」：少年小说网《十日终焉》串行 22 次/8.2s/1173 章 vs 6 路并发
 *    44 次/33.7s/**184 章** —— 并发打同一站点的目录页触发风控，章数静默丢 84%。所以这里只有串行。
 * ⚠️ 单页失败不许整体放弃：跳过继续抓，并把失败记进 plan.failed（上层据此标「不完整」、不写缓存）。
 * ⚠️「200 + 0 章」也算失败：风控页 / 挑战页 / 空壳页都是 200 + 完整外壳、只是列表空 ——
 *    只看「抛没抛错」会把它们算成抓成功的页，目录少几百章而 partial 仍是 false。 */
async function crawlTocStep(plan,ctx,count,all){
  all=all||[];
  const{tocRule,onProgress}=ctx;
  for(let took=0;took<count&&plan.i<plan.limit&&plan.i<plan.seq.length;took++){
    const url=plan.seq[plan.i++];
    try{
      const r=await crawlOneTocPage(url,ctx);
      if(!r.links.length){plan.failed++;console.warn('[toc] 目录页 0 章，按失败处理：',url);continue;}
      all.push(...r.links);
      if(!plan.paged)pushNextTocUrl(plan.seq,r.resp,url,tocRule);
      if(onProgress)onProgress(plan.i,plan.limit,all);
    }catch(err){plan.failed++;console.warn('[toc] 目录页失败已跳过：',url,(err&&err.message)||err);}
  }
  return{all,more:plan.i<plan.limit&&plan.i<plan.seq.length,done:plan.i,total:plan.limit};
}
// 独立目录页解析（规则驱动）：ruleToc.nextTocUrl 给目录入口/翻页链接（如 snxsw btn-mulu→/index/、page_num 翻页），
// ruleToc.tocPageCss 给目录页章节链接选择器。站点常把全量目录拆两半（详情页 1~60 章+最新章节，目录页从 61 章起）→ 与主目录合并去重。
// entryHref 参数：调用方已探测到目录入口时直接传入（跳过自身探测，用于「详情页无目录、目录外置独立页」场景如御宅屋 /indexlist/）
// onProgress(done,total,list)：total=0 表示页数未知（老链路）；list 是**同一个**持续增长的数组，供调用方边抓边并。
async function fetchTocFromIndexPage(doc,response,source,entryHref,req,onProgress){
  const plan=tocPlan(doc,response,source,entryHref);
  if(!plan)return[];
  const all=[],ctx={source,tocRule:source.ruleToc||{},seen:new Set(),req,onProgress};
  let step;
  do{step=await crawlTocStep(plan,ctx,Infinity,all);}while(step.more);
  /* 「不完整」三种来源，都要报：① 有页抛错被跳过；② 有页 200 但 0 章（风控/空壳页）；
   * ③ 到上限时队列里还有没抓的页（paged = 站点声明的页数超过 200；老链路 = 跟「下一页」跟到 60 页还没跟完）。
   * 第三种原来漏判：70 页的书只抓了 60 页却标 partial=false ⇒ 被当定稿缓存 6 小时。 */
  Object.defineProperty(all,'partial',{value:plan.failed>0||plan.i<plan.seq.length,enumerable:false});
  return all;
}
// 详情页目录入口探测：识别「开始阅读(目录)」「全本目录」「章节目录」「查看目录」「点击查看目录」等按钮/链接
// （文本含"目录"，或为"开始阅读"；长度 ≤12 防正文误抓），排除导航黑名单与 javascript: 伪链接；不硬编码站点路径。
// 站点改版把完整目录外置到独立页（如御宅屋详情页只留「开始阅读(目录)」→ /indexlist/{id}/）时靠它找到入口
function findTocEntryHref(doc,raw){
  if(doc){for(const a of doc.querySelectorAll('a')){const t=(a.textContent||'').trim(),h=a.getAttribute('href')||'';if(!h||/^javascript/i.test(h))continue;if(t&&t.length<=12&&(t.includes('目录')||t==='开始阅读')&&!/加入书架|存书签|上一章|下一章|阅读记录|小说分类/.test(t))return h;}}
  if(typeof raw==='string'){const m=/<a[^>]+href="([^"]+)"[^>]*>\s*<[^>]*>\s*([^<]{1,10}(?:目录|开始阅读)[^<]{0,6})/i.exec(raw);if(m)return m[1];}
  return '';
}
// 目录页链接提取：书源 chapterList 规则优先，落空用 tocPageCss/通用 CSS 兜底；黑名单标题防把导航当章节
function grabTocLinks(resp,source,seen){
  const tocRule=source.ruleToc||{},out=[];
  let nodes=tocRule.chapterList?SourceEngine.list(resp.raw,tocRule.chapterList,resp.url):[];
  if(!nodes.length){const d=new DOMParser().parseFromString(resp.raw,'text/html');nodes=[...d.querySelectorAll(tocRule.tocPageCss||'ul.txt-list a,ul.chapter-list a,#ul_all_chapters a')];}
  for(const n of nodes){
    const rawHref=extractRule(n,tocRule.chapterUrl)||n.getAttribute?.('href')||n.querySelector?.('a')?.getAttribute('href')||'';
    if(!rawHref)continue;
    const abs=SourceEngine.absolute(rawHref,resp.finalUrl||resp.url),t=extractRule(n,tocRule.chapterName)||(n.textContent||'').trim();
    if(!abs||!t||/^(开始阅读|章节目录|加入书架|上一章|下一章|目录|存书签)$/.test(t)||seen.has(abs))continue;
    seen.add(abs);out.push({title:t,href:abs});
  }
  return out;
}
// 正文获取：渲染模式按书源自适应。
// 默认先 webview 后 plain：实测 yaoluku 等站点对纯 HTTP fetch 不稳定（20s 超时），而 webview 走完整浏览器栈可在 2-3s 内稳定拿到正文；
// 只有书源明确声明 renderMode:'plain' 时才优先 plain（适合站点响应快、无需 JS 渲染的书源）。
// 首模式解析/请求失败后自动翻转重试一次；noCache 只影响 webview 模式。
// ⚠️ 第二轮补试：上面这条链路的每个通道**只跑一次**，且这里是直接调 SourceEngine.request —— 绕过了
//    requestWithFallback 的瞬时故障重试。于是站点抖动时会同时踩两件事：webview 恰好失败、plain 拿到页面却
//    没有正文（正文由脚本运行时生成，plain 只有 <script>），最终抛「没找到正文：这页不是章节页，或者站点结构变了。」
//    ——把可恢复的抖动报成了站点改版。故两个通道都没出正文时，把「传输层失败」的那个单独再试一次；
//    「拿到页面却没正文」的通道不重试（同一份 HTML 再解析一次结果不会变，只会白等）。
/* 书源 header 字段（JSON 串或对象）→ 对象。扩展通道要靠它改 UA：浏览器里 fetch 设不了
 * User-Agent，只能把书源声明的值随请求带过去，由扩展在网络层写入。解析失败一律当没有。 */
function sourceHeaderObj(source){
  const h=source&&source.header;
  if(!h)return null;
  if(typeof h==='object')return h;
  try{const o=JSON.parse(String(h));return o&&typeof o==='object'?o:null;}catch{return null;}
}
/* 限流壳判据与请求间距闸在 content-guard.js（shellGuardOf / contentParaStats / paceHost）——
 * 策略留在本文件：下面的 attempt 过间距闸，外层按 err.code==='SHELL' 退避重放整轮。 */
async function fetchRemoteContent(source,href,extra={}){
  const re=detailRe(source),opt=()=>extra.noCache?{noCache:true}:{};
  const hdr=sourceHeaderObj(source);
  const mk=mode=>SourceEngine.absolute(href,source.bookSourceUrl)+','+JSON.stringify({...opt(),...(mode==='webview'?{webView:true}:{}),...(hdr?{headers:hdr}:{})});
  const explicitMode=source.ruleContent?.renderMode;
  /* 模式顺序（三档，优先级从高到低）：
   *   ① 书源显式声明 renderMode:'plain' —— 书源层契约，最高；
   *   ② 调用方 extra.preferPlain —— 按场景要求。**整本下载是唯一调用方**：一次要抓几百章，
   *      plain 命中就是一次普通 HTTP GET，而缺省 webview 每章要占一个 Playwright 渲染槽
   *      （服务端 render.js 的信号量只有 server.renderConcurrency 个，默认 2）⇒ 实测 6 路并发下
   *      吞吐差 3.4×（plain 墙钟 2372ms vs webView 8151ms），webView 单请求耗时逐级抬升＝在排队。
   *      **安全前提**：plain 拿不到正文时 parseRemoteContent 会抛错（本文件 227/238 行），
   *      下面两个 for 循环随即自动翻到 webview ⇒ 最坏只多花一次 plain 请求，不会静默出空章。
   *   ③ 都没有 ⇒ webview 优先（历史默认，阅读路径行为一行不变）。 */
  const preferPlain=explicitMode==='plain'||extra.preferPlain===true||window.__YREAD_EXT_READY===true;
  const order=preferPlain?['plain','webview']:['webview','plain'];
  const errs=new Map();
  /* 限流壳守卫（见 content-guard.js）：未声明 ⇒ guard=null，行为与改动前逐字节一致 */
  const guard=shellGuardOf(source);
  let guardHost='';
  if(guard){try{guardHost=new URL(SourceEngine.absolute(href,source.bookSourceUrl)).host;}catch{guardHost='';}}
  /* 批量通道预取的原始 HTML（2026-12-05）：`/api/fetch-batch` 已经把整批正文取回来了，
   * 这里把它当作「已经拿到的响应」送进**同一条**解析管线 —— 换通道/重试/解析/壳判据
   * 一行都不重复实现，产物与逐章通道逐字节一致（这一点由 qa-book-download 的 ⑧ 段守着）。
   * 传了 preloaded 就不再发请求，也不会过间距闸（节奏由服务端的 per-host 并发闸负责）。 */
  if(extra.preloaded){
    const pre=extra.preloaded;
    const fake={raw:String(pre.raw==null?'':pre.raw),finalUrl:pre.finalUrl||''};
    const runPre=()=>parseRemoteContent(source,href,fake,re);
    return extra.shellRetry===false?runPre():withShellRetry({guard,signal:extra.signal,run:runPre});
  }
  const attempt=async mode=>{
    console.log(`[fetchRemoteContent] mode=${mode} spec=${mk(mode)}`);
    /* 间距闸放在**发请求之前**：多个 worker / 预取 / 退避重试共用同一时间轴，
     * 所以「4 并发」对站点呈现的是 gapMs 的节奏（见 content-guard.js 文件头）。 */
    if(guard)await paceHost(guardHost,guard.gapMs);
    // 第 4 个参数是请求级选项：预取链切章时要能真的掐断在飞请求（extra.signal 由 catalog.js 透传）
    const response=await SourceEngine.request(mk(mode),source.bookSourceUrl,{},{signal:extra.signal});
    return parseRemoteContent(source,href,response,re);
  };
  /* 两个通道各跑一轮 + 瞬时失败的补试一轮。抽成函数，好让外层按退避节奏重放整轮。 */
  const attemptAll=async()=>{
    for(const mode of order){
      try{return await attempt(mode);}
      catch(err){
        console.warn(`[fetchRemoteContent] mode=${mode} 失败:`,err.message);
        // 被调用方取消：不要再翻下一个通道（继续试只会白烧一个请求，还会把错误信息覆盖成「都失败了」）
        if(extra.signal?.aborted||err?.aborted||err?.name==='AbortError')throw err;
        // 限流壳：换通道拿到的是同一个残缺页，翻通道只会白烧一次请求 ⇒ 直接交给外层退避重试
        if(err?.definitive||err?.code==='SHELL')throw err;
        errs.set(mode,err);
      }
    }
    for(const mode of order){
      const e=errs.get(mode);
      if(!e||!RETRYABLE_REQ_RE.test(String(e.message||'')))continue;
      try{return await attempt(mode);}
      catch(err){
        console.warn(`[fetchRemoteContent] mode=${mode} 补试仍失败:`,err.message);
        if(err?.definitive||err?.code==='SHELL')throw err;
        errs.set(mode,err);
      }
    }
    throw errs.get(order[order.length-1])||errs.get(order[0])||new Error('正文加载失败');
  };
  /* 退避重放在 content-guard.js：命中 SHELL 时按 3s/9s/27s 重放整轮（换通道没意义）。
   * extra.shellRetry===false（2026-12-05，整本下载专用）：调用方自己管重试节奏 —— 下载的
   * 延迟重试队列要的是「立刻把限流报上去，worker 马上去干下一章」，而这里每个 worker 原地睡
   * 3s+9s+27s 会把整条流拖死（搬山人 20~30% 的章会被限流 ⇒ 全在睡）。
   * 只关**原地等待**：contentShellHit 判据与 err.code==='SHELL' 照旧，下载侧据此分流。 */
  if (extra.shellRetry === false) return attemptAll();
  return withShellRetry({ guard, signal: extra.signal, run: attemptAll });
}
// 正文解析：重定向检测（bookDetailUrlPattern 驱动）→ 正文提取 → 翻页链（规则→DOM→JS 探测，navFallback 控制）→ 标题
function parseRemoteContent(source,href,response,re){
const reqPath=(()=>{try{return new URL(SourceEngine.absolute(href,source.bookSourceUrl)).pathname}catch{return ''}})(),finPath=(()=>{try{return new URL(response.finalUrl||'').pathname}catch{return ''}})();
if(finPath&&reqPath&&isBookDetailPath(finPath,re)&&!isBookDetailPath(reqPath,re)){const err=new Error('这一章的链接失效了：站点改版把旧章节 ID 下线，页面会跳到详情页。用「目录」进最新章节，或翻上/下一章。');err.definitive=true;throw err;}
const rc=source.ruleContent||{};
// 正文提取优先级（仅在非 encoded 章节时）：
//   ① 源规则 ruleContent.content（如 #nr1 p@textNodes、.txt p@html）—— 让书源自定义规则真正生效
//   ② 通用容器白名单（pickChapterContainer 覆盖 #content/#nr/.Readcontent 等）
//   ③ 都拿不到 → 报错。三层之间互斥：源规则拿出来的内容不再二次找 #content（避免把 nav 拉进来）。
const match=response.raw.match(/encoded\s*=\s*"([^"]+)"/),
      hadEncoded=!!match,
      decoded=match?new TextDecoder().decode(Uint8Array.from(atob(match[1]),c=>c.charCodeAt(0))):response.raw,
      doc=new DOMParser().parseFromString(decoded,'text/html');
let rawContent='';
if(!hadEncoded){
  const ruleHit=(rc.content?pickContentByRule(response.raw,rc.content):'').trim();
  if(ruleHit)rawContent=`<div class="rule-hit">${ruleHit}</div>`;
  else{const container=pickChapterContainer(doc);if(container)rawContent=container.innerHTML;}
  if(!rawContent||!rawContent.replace(/<[^>]+>/g,'').replace(/\s/g,'')){
    /* 站点把正文**画**在 canvas 上（防复制）时，HTML 里没有任何文字节点：
     * 2026-09-20 实测七猫《剑来》第301/901章 = 200 + 30KB、含 `<canvas id="txtCanvas-0">` 与
     * `reader-login-code`，而第1/2/6/51/1279章是文本版（48–54KB）。抽样 7 章里 2 章如此。
     * 这不是"站点结构变了"，说清楚才不会让用户去查书源/站点，也才知道该往哪走（登录 Cookie / 手机端）。 */
    if(/<canvas[^>]*id=["']?txtCanvas|<canvas[^>]*class=["'][^"']*(?:txt|text)/i.test(decoded))throw new Error('这一章的正文被站点用「画布」绘制（页面里没有文字），声明式规则取不到：可在书源 header 里带上登录后的 Cookie，或改用手机端/App 阅读。');
    throw new Error('没找到正文：这页不是章节页，或者站点结构变了。');
  }
}else{
  rawContent=decoded;
}
const content=sanitizeContentForReader(rawContent).replace(/永久地址.*?com|更多精彩小说地址.*?com|要撸小说/g,'');if(!content)throw new Error('未找到正文内容。');
/* 限流壳判据（阈值与实现见 content-guard.js）：段落数与字数**同时**落在阈值内才算壳，
 * 单看段数会把诗歌/公告/分卷说明误判，单看字数会把整页只返回一句提示的站点误判。 */
{const hit=contentShellHit(source,content);if(hit){
    const err=new Error(`站点限流：这一章只取到 ${hit.paras} 段 / ${hit.chars} 字，正文被截断（站点对连续抓取会返回 HTTP 200 的残缺页）。已自动退避重试；仍失败就等一两分钟再点「重试」，整本下载会在收尾阶段补抓。`);
    err.code='SHELL';err.stats=hit;throw err;}}
const pageUrl=response.finalUrl||SourceEngine.absolute(href,source.bookSourceUrl),navFb=rc.navFallback!==false;
// 翻页/上下章按钮文案默认值可由书源规则（ruleContent）覆盖：
//   nextChapterText / nextPageText / prevChapterText / prevPageText
// 规则里写了 nextContentUrl/prevContentUrl（含 :contains(下一页) 等）时优先走规则，这里仅作无规则兜底。
const kwNext=[rc.nextChapterText||'下一章',rc.nextPageText||'下一页'];
let nextUrl=nextLinkOf(response.raw,rc.nextContentUrl,pageUrl);
for(const kw of kwNext){if(nextUrl||!navFb)break;nextUrl=chapterNavUrl(doc,kw,pageUrl,re);}
for(const kw of kwNext){if(nextUrl||!navFb)break;nextUrl=jsNavUrl(response.raw,kw,pageUrl,re);}
if(isBookDetailPath(nextUrl,re))nextUrl='';
const kwPrev=[rc.prevChapterText||'上一章',rc.prevPageText||'上一页'];
let prevUrl=nextLinkOf(response.raw,rc.prevContentUrl,pageUrl);
for(const kw of kwPrev){if(prevUrl||!navFb)break;prevUrl=chapterNavUrl(doc,kw,pageUrl,re);}
for(const kw of kwPrev){if(prevUrl||!navFb)break;prevUrl=jsNavUrl(response.raw,kw,pageUrl,re);}
if(isBookDetailPath(prevUrl,re))prevUrl='';
const rawTitle=extractRuleOr(response.raw,rc.title||rc.chapterName)||doc.querySelector('#chaptername')?.textContent.trim().replace(/（第\d+页）\s*$/,'').replace(/（\d+\s*\/\s*\d+）\s*$/,'')||doc.querySelector('h1')?.textContent.trim().replace(/（第\d+页）\s*$/,'').replace(/（\d+\s*\/\s*\d+）\s*$/,'')||'';
// T15：判定 nextUrl 是否为当前章节的内部分页（_N / -N / ?page=N 等）——上层据此决定自动合并到当前章节
const isPageNext=!!nextUrl&&isPageOf(nextUrl,pageUrl,pageOffset(source));
return{content,nextUrl,prevUrl,rawTitle,isPageNext};}
// ⚠️ 「代理请求失败」是**本机服务端**（src/controllers/api-fetch.js）在出站代理转发失败时给出的固定前缀，
// 它后面跟的是上游 error.message —— 常为 `fetch failed` / `ECONNREFUSED`。若这条判据排在下面那条
// `fetch failed` 之后，就会被误判成「前端自己连不上本地服务」，把用户引向重启一个**本来健康**的服务
// （2026-10-10 生产实测：mihomo 出口节点挂掉 ⇒ 全站 502「代理请求失败：fetch failed」⇒ 页面却提示去重启 node）。
// 故它必须排第一，并直接给出真实病因与处置方向。
function friendlyErr(msg){const m=String(msg||'');return /代理请求失败/.test(m)?'取页失败：本机源阅服务的出站代理不通（服务本身正常，重启无用）。请检查 proxy-config.json —— 把该域名加入 noProxy，或清空 proxyUrl 改走直连':/请求失败：52[1-5]/.test(m)?'站点暂时不可用（Cloudflare 报源站宕机或超时），一般几分钟到几小时恢复；稍后点「重试」':/signal timed out|AbortError|aborted/i.test(m)?'请求超时：站点响应较慢或服务繁忙，请稍后重试':/Failed to fetch|NetworkError|fetch failed|ECONNREFUSED/i.test(m)?'连不上本地服务：确认 node server.js 在跑，重启后刷新页面':m;}
// 识别 Cloudflare 反爬挑战页：HTML 中包含 challenge 标记（如 __CF$cv$params / cdn-cgi/challenge-platform / cf_clearance）。
// 命中表示源站拒绝自动化请求（即便启用 webview 也常被拦），不是书源规则问题；诊断消息据此给出明确指引，避免把站点反爬误报为「页面未匹配到目录」。
// T14：CF challenge 收紧——只认挑战页的专属文案/结构（h1 "Checking your browser…"、data-translate="turn"、
// "Attention Required" 403 页等）。注意：CF 放行后的真实页面末尾也会注入 __CF$cv$params + jsd/main.js 探测脚本，
// 若据此误判会把「目录外置到独立页」的正常站点当反爬拦截。__CF$cv$params 仅作辅助（须无真实标题正文时才采信）。
function isCfChallenge(html){if(typeof html!=='string'||!html)return false;if(/Checking your browser|data-translate="turn"|cf-browser-verification|Attention Required/i.test(html))return true;return /__CF\$cv\$params|cdn-cgi\/challenge-platform/i.test(html)&&!/<title[^>]*>[^<]{2,}<\/title>/i.test(html)&&(html.match(/<a\s/gi)||[]).length<3;}
// T11 诊断：site
// 搜索限流识别：站点返回「搜索间隔【20】秒，请于 … 后再进行搜索！」等提示 → 明确提示，避免静默零结果
function rateLimitText(msg){return /搜索间隔|搜索过于频繁|频繁搜索|操作太频繁|请于[\s\S]{0,40}后再(?:进行)?搜索/i.test(String(msg||''))?'站点搜索限流（约 20 秒一次），请稍后再试':null;}
function renderLoadError(msg){clearInterval(state.loadRetryTimer);state.loadRetryTimer=null;const m=String(msg||''),retryable=/请求失败：52[1-5]|超时|signal timed out|AbortError|aborted|无法连接|fetch failed|ECONNREFUSED|站点限流/i.test(m);
/* 归因分类（2026-10-22）：原来所有错误都只是「重试」，但「这个源没有这一章」重试一万次也没用 ——
 * 用户看不出是**源站缺章**、还是**产品坏了**，只会反复点重试然后放弃。
 * 现在把缺章/404 单独识别：文案说清是源的问题，并给「返回目录」这个真正有用的出口。 */
const missing=/未找到正文内容|章节内容为空|内容为空|正文为空|404|not\s*found/i.test(m);
const hint=missing?'这个书源没有这一章的内容（可能是源站缺章、已下架，或该章的链接失效）。<br>返回目录换一章，或到「书源」页换一个源再试。':friendlyErr(msg);
$('#reading-content').innerHTML=`<div class="load-error"><p>${missing?hint:htmlEscape(hint)}</p>${retryable?'<p id="retry-countdown" style="opacity:.65;font-size:.9em"></p>':''}<button id="retry-load">重试</button>${missing?' <button id="back-toc">返回目录</button>':''}</div>`;const retryNow=()=>{clearInterval(state.loadRetryTimer);state.loadRetryTimer=null;const r=state.remoteInfo;if(!r)return;const at=findTocIndex(r,r.lastHref,r.lastTitle),t=r.toc[at];if(t)loadRemoteChapter(r.source,t.href,t.title);};$('#retry-load').onclick=()=>{state.loadRetryCount=0;retryNow();};const backToc=$('#back-toc');if(backToc)backToc.onclick=()=>{try{openToc();}catch{/* 目录不可用就算了，不要因为出口再抛错 */}};if(!retryable)return;// 站点宕机/超时类错误：30 秒倒计时自动重试（最多 10 次），成功后计数清零
if((state.loadRetryCount||0)>=10){$('#retry-countdown').textContent='已自动重试 10 次仍失败，站点可能长时间宕机；稍后可手动点「重试」';return;}state.loadRetryCount=(state.loadRetryCount||0)+1;let left=30;const cd=$('#retry-countdown');const cdText=()=>`站点暂时不可用，${left} 秒后自动重试（第 ${state.loadRetryCount}/10 次）`;cd.textContent=cdText();state.loadRetryTimer=setInterval(()=>{if(!document.getElementById('retry-countdown')){clearInterval(state.loadRetryTimer);state.loadRetryTimer=null;return;}left--;if(left<=0){retryNow();return;}cd.textContent=cdText();},1000);}
// 判断 href 是否是合法且同源的章节 URL；旧版本 bug 曾把章节标题误存为 href，点「原网页」会 404。
/* 「同源」判据 = 该地址的 host 落在**书源声明的域名集合**里（parser-engine 的 hostsOf）。
 * 不能只比 bookSourceUrl 一个域：多域名书源的「站点域」与「接口域」本就不同名 —— 七猫 App 域线
 * 的 bookSourceUrl 是 www.qimao.com，而目录/正文全在 api-ks.wtzw.com，单域比对会把**每一条合法
 * 章节地址**判成非法：于是点章节白走一遍 repairBadHref 的网络重抓，最终错误只写进 #reading-content
 * （此时页面还停在详情页）⇒ 用户看到的就是「点章节没反应」（2026-09-20 实测）。
 * 书源一个域名都没声明出来时，仍回落到「与 bookSourceUrl 同域」的旧语义。 */
function isSourceHost(host,srcHost,source){const h=SourceEngine.hostsOf?SourceEngine.hostsOf(source):null;return(h&&h.size)?h.has(host):host===srcHost;}
function isValidChapterHref(href,source){
  if(!href||typeof href!=='string')return false;
  if(!/^https?:\/\//i.test(href))return false;
  try{
    const u=new URL(href),src=new URL(source?.bookSourceUrl||href);
    if(!isSourceHost(u.host,src.host,source))return false;
    // 标题型非法 URL 特征：路径里含「第X章」且无常见章节后缀
    const path=decodeURIComponent(u.pathname);
    if(/第[0-9一二三四五六七八九十百千]+章/.test(path)&&!/\.(html?|php|asp|jsp)$/i.test(path))return false;
    return true;
  }catch{return false;}
}
// href 损坏时按标题重新抓取整本目录，修复 remoteInfo.toc 与书架数据
async function repairBadHref(source,badHref,title){
  const r=state.remoteInfo;
  // 若目录里已有该标题的合法 href，直接采用
  if(r?.toc?.length&&title){
    const good=r.toc.find(t=>t.title===title&&isValidChapterHref(t.href,source));
    if(good)return good.href;
  }
  const bookUrl=r?.bookUrl||source?.bookSourceUrl;
  if(!bookUrl)return null;
  try{
    const fresh=await fetchBookToc(source,bookUrl);
    if(!fresh.length)return null;
    const match=title?fresh.find(t=>t.title===title):null;
    const target=match&&isValidChapterHref(match.href,source)?match.href:(fresh[0]&&isValidChapterHref(fresh[0].href,source)?fresh[0].href:null);
    if(!target)return null;
    // 修复 remoteInfo 目录与书架
    if(r)r.toc=fresh.map(c=>({title:c.title,href:c.href}));
    const b=state.books.find(x=>x.remote&&x.sourceUrl===bookUrl);
    if(b){b.chapters=fresh;await saveBooksQueue();}
    return target;// 按标题匹配优先；匹配不到时返回首章合法 href，避免彻底卡死
  }catch{return null;}
}
/* ===== 增量功能：T02 搜索 ===== */
// 统一抓取入口：瞬时故障重试 + 403/webView 降级。
// 背景：部分站点（如 yaoluku）会间歇返回 502 / ERR_CONNECTION_CLOSED，实测单次成功率仅约 1/3，
// 同一 URL 重试即恢复——旧实现对此直接抛错，导致「搜索有点进不去详情、目录加载失败」。
// 策略：可重试错误（5xx / 连接类）最多重试 3 次（500ms、1000ms 退避）；403 与非瞬时错误（404 等）不重试；
// 最后若仍是 403 或 5xx 且规则未声明 webView，则用 webView 通道再兜一次（Chromium 栈常能绕过）。
// 只重试「快速失败的瞬时故障」：5xx 与连接类错误（实测 502 约 1s 返回，3 次重试总计 3~4s）。
// 刻意不含「超时」——超时意味着站点真的慢（单次 75s），重试只会把等待放大 3 倍。
const RETRYABLE_REQ_RE=/(请求失败：5\d\d|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|Failed to fetch)/i;
const PROXY_DOWN_RE=/代理请求失败/;
async function requestWithFallback(spec,base,vars={},headers=null){
  const hasWv=/webview/i.test(String(spec));
  let lastErr=null;
  for(let i=0;i<3;i++){
    try{ return await SourceEngine.request(spec,base,vars,headers?{headers}:undefined); }
    catch(err){
      lastErr=err;
      const msg=String(err?.message||'');
      /* fail-fast（2026-10-23，实测取证）：「代理请求失败」= 服务端出站代理转发失败的固定前缀。
       * 这是**环境故障**：渲染层（Chromium）在同一台机器、读同一份 proxy-config 出站，webView 通道
       * 必然同样不通；配置也不会在 500ms 重试间隔里自己变好。实测半夏（代理断时搜索）：
       * 3 页 × (3 次重试 + webView 轮 4 发) = 21 次请求 / 42.5 秒，次次同错 —— 重试只是把失败放大。 */
      if(PROXY_DOWN_RE.test(msg))throw err;
      if(/403/i.test(msg)||!RETRYABLE_REQ_RE.test(msg))break;// 403 交下方 webView 降级；其余非瞬时错误立即抛出
      await new Promise(r=>setTimeout(r,500*(i+1)));
    }
  }
  const msg=String(lastErr?.message||'');
  if(PROXY_DOWN_RE.test(msg))throw lastErr;
  if(!hasWv&&(/403/i.test(msg)||RETRYABLE_REQ_RE.test(msg))){
    // ⚠️ 不能把 `,{"webView":true}` 直接拼在 spec 尾巴上：spec 常形如 `url,{"method":"POST","body":…}`，
    // 拼完是 `url,{…},{"webView":true}` —— parseUrl 只吃掉最后一对花括号，真正的请求地址里残留 `,{"method":…}`。
    // 服务端日志实测到这种畸形地址（ERR_CONNECTION_CLOSED at https://m.fushutxt.cc/e/search/index.php,{"method":"POST",…}），
    // 表现为「搜索/目录/正文在需要降级 webView 时必失败」。这里改为**合并**选项。
    const[plainUrl,opts]=splitSpec(spec);
    return SourceEngine.request(plainUrl+','+JSON.stringify({...(opts||{}),webView:true}),base,vars);
  }
  throw lastErr;
}
/* ===== 增量功能：T05 书籍更新检查 ===== */
// 拉取并解析书籍目录。性能关键：先尝试 plain GET（通常 <1s），若拿到的 HTML 不含目录容器再降级 webview。
/* 目录与详情**分离**的站点（七猫官网：详情页只有最新章节，目录在 /qimaoapi/api/book/chapter-list）
 * 必须靠 `ruleBookInfo.tocUrl` —— `fetchBookToc` 原来把**详情页当目录页**，这类站点恒解析 0 章。
 * 影响面不止书架：`app.js:112`（更新检查）、`repairBadHref`（坏链修复）、`shelf.js:111`（打开时重抓目录）、
 * `sources-panel.js`（书源校验的「目录解析」探针）**全都走 fetchBookToc** ——
 * 2026-09-20 实测七猫：站点目录接口 1279 章，而这里恒 0 章，校验里报「解析到 0 章（详情页结构变了或反爬）」。
 * 判据与 `catalog.js` 详情页同款（同一 `ruleBookInfo.tocUrl`、同样的绝对化基准与「同址短路」）。
 * ⚠️ 单独成函数还有一个硬约束：`code.deep-nesting` 存量预算只许降不许升，写回 fetchBookToc 体内会把它从 3 顶到 4。 */
async function tocResponseViaRuleText(source,response,abs,req){
  const raw=source.ruleBookInfo?.tocUrl?extractRuleOr(response.raw,source.ruleBookInfo.tocUrl):'';
  if(!raw)return response;
  const href=SourceEngine.absolute(raw,response.finalUrl||abs);
  if(!href||href===response.url||href===abs)return response;
  try{
    const tocResp=req?await req(href,source.bookSourceUrl,{}):await requestWithFallback(href,source.bookSourceUrl,{}); // 目录改从**该响应**提取，详情字段不受影响
    return (tocResp&&tocResp.raw)?tocResp:response;
  }catch(err){console.warn('[fetchBookToc] ruleBookInfo.tocUrl 抓取失败，沿用详情页响应:',err.message);return response;}
}

/* 目录分页合并（2026-10-13 修）：详情页目录常被站点按页切分（杰奇类模板站每页 1000 章，
 * 「下一页」在 `#pages a.gr` 里），而 fetchBookToc 只解析**当次响应**一次 —— 于是只拿到第一页。
 * 后果不是「少几章」而是**静默失效**：app.js 的 checkBookUpdate 用 `fresh` 与旧目录求差集算新增，
 * fresh 恒为旧目录的子集 ⇒ added 恒为 0 ⇒「检查更新」永远报「已是最新」（实测速读谷停在 1502 章、
 * 站点已到 1506，对照探针见 `_tmp/ys-probe/`）。加书架走的是 catalog.js:60 那条**会合并**的路径，
 * 两条路径此前不一致。
 * ⚠️ 单独成函数、不写回 fetchBookToc 体内：那里加一层嵌套会把 `code.deep-nesting` 从 3 顶到 4
 *    （存量预算只许降不许升）。 */
async function mergePagedToc(source,response,doc,chapters,req){
  if(!chapters||!chapters.length)return chapters||[];
  try{
    const extra=await fetchTocFromIndexPage(doc,response,source,undefined,req);
    const seen=new Set(chapters.map(c=>c.href));
    for(const c of extra)if(c.href&&!seen.has(c.href)){seen.add(c.href);chapters.push(c);}
  }catch(err){console.warn('[fetchBookToc] 目录翻页合并失败，仅用详情页列表:',err.message);}
  return chapters;
}

/* 一次「拉目录」内部的请求去重（2026-10-23，实测取证的浪费）。
 * 少年小说网《十日终焉》目录一次加载发了 **23 次** /api/fetch，其中**详情页被抓了两遍**：
 * 详情页 → 翻到第 1~20 页 → 末页的 next 又指回详情页 ⇒ 白付一次往返（全串行时约 360ms），
 * 同一份 HTML 还要被 DOMParser 反复解析。
 *
 * **范围是单次 fetchBookToc 调用栈**（memo 由调用方顺着参数往下传，不是模块级缓存）——刻意如此：
 *   ① 跨调用的缓存是 `cache`（服务端 30s 短缓存）与 catalog.js 的 6h 目录缓存的职责；
 *   ② 目录会变（新章节），在这里做跨调用缓存会退化成「永远看不到新章」，正是 `checkBookUpdate` 最忌的假绿。
 *
 * key 刻意**不用原始 spec** 而是「URL + 通道」：目录链路上同一个 URL 会以两种形态出现
 * （`fetchBookToc` 传带 `,{}` 的完整 spec，翻页循环传**裸 URL**），按 spec 比对会漏判——
 * 少年小说网最后一次重复正是这么躲过去的。反过来 `,{"webView":true}` 必须算不同 key：
 * 那是另一条（贵得多的）通道，产物也不保证一致。
 * 存的是 **Promise 而不是值**：万一将来这里出现并发，同一个 URL 也只发一次请求（in-flight 合并）。 */
function memoRequest(memo,spec,base,vars,fn){
  if(!memo)return (fn||requestWithFallback)(spec,base,vars||{});
  const [u,opts]=splitSpec(spec);
  const key=String(u)+'||'+(opts&&opts.webView?'wv':'plain')+'||'+String(base||'');
  if(memo.has(key))return memo.get(key);
  const p=(fn||requestWithFallback)(spec,base,vars||{});
  memo.set(key,p);
  return p;
}
async function fetchBookToc(source,href,memo){
  /* memo 不传就自建：去重是本函数**自身**的正确性修复（详情页在本轮里被抓两遍），不能指望调用方记得传。
   * 允许传入是为了将来的嵌套复用（如整本下载连抓多章时共享），当前所有调用点都不传 ⇒ 行为完全一致。 */
  if(!(memo instanceof Map))memo=new Map();
  const abs=SourceEngine.absolute(href,source.bookSourceUrl);
  const tocRule=source.ruleToc||{};
  // 快速判定 HTML 是否含目录容器：优先用简单 CSS 选择器，避免调用完整规则引擎（SourceEngine.list 对大页面可能耗时）
  const hasContainer=(html)=>{
    const d=new DOMParser().parseFromString(html,'text/html');
    if(d.querySelector('#ul_all_chapters, .chapter-list, .list-group'))return true;
    if(!tocRule.chapterList)return false;
    // 仅检查规则引擎能否取到至少一个节点，不做完整章节解析
    try{const nodes=SourceEngine.list(html,tocRule.chapterList,href);return nodes.length>0;}catch{return false;}
  };
  let response=null;
  try{
    response=await memoRequest(memo,abs+',{}',source.bookSourceUrl,{},SourceEngine.request);
    if(!hasContainer(response.raw))throw new Error('plain 目录页缺少容器，降级 webview');
  }catch(err){
    console.warn('[fetchBookToc] plain 失败/缺目录，降级 webview:',err.message);
    response=await memoRequest(memo,abs+',{"webView":true}',source.bookSourceUrl,{});
  }
  const req=(spec,base,vars,fn)=>memoRequest(memo,spec,base,vars,fn);
  response=await tocResponseViaRuleText(source,response,abs,req);
  const doc=new DOMParser().parseFromString(response.raw,'text/html');
  const rawChapters=tocRule.chapterList?SourceEngine.list(response.raw,tocRule.chapterList,response.url):[...doc.querySelectorAll('ul#ul_all_chapters > li a')];
  const chapters=rawChapters.map(n=>{
    const rawHref=extractRule(n,tocRule.chapterUrl)||n.querySelector?.('a')?.getAttribute('href')||n.getAttribute?.('href')||'';
    return{title:extractRule(n,tocRule.chapterName)||(n.textContent||'').trim()||'未命名章节',href:SourceEngine.absolute(rawHref,source.bookSourceUrl)};
  }).filter(c=>c.href);
  /* 详情页目录只是第一页时补上后续页（杰奇类模板站每页 1000 章）。零章节的站点直接返回，
   * 不额外发请求 —— 保持「详情页即目录页」站点的原有开销不变。 */
  return mergePagedToc(source,response,doc,chapters,req);
}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'requestWithFallback',{configurable:true,enumerable:true,get:()=>requestWithFallback,set:v=>{requestWithFallback=v;}});
Object.defineProperty(window,'fetchRemoteContent',{configurable:true,enumerable:true,get:()=>fetchRemoteContent,set:v=>{fetchRemoteContent=v;}});
Object.defineProperty(window,'friendlyErr',{configurable:true,enumerable:true,get:()=>friendlyErr,set:v=>{friendlyErr=v;}});
Object.defineProperty(window,'isCfChallenge',{configurable:true,enumerable:true,get:()=>isCfChallenge,set:v=>{isCfChallenge=v;}});
Object.defineProperty(window,'rateLimitText',{configurable:true,enumerable:true,get:()=>rateLimitText,set:v=>{rateLimitText=v;}});
Object.defineProperty(window,'renderLoadError',{configurable:true,enumerable:true,get:()=>renderLoadError,set:v=>{renderLoadError=v;}});
Object.defineProperty(window,'pageOffset',{configurable:true,enumerable:true,get:()=>pageOffset,set:v=>{pageOffset=v;}});
Object.defineProperty(window,'isPageOf',{configurable:true,enumerable:true,get:()=>isPageOf,set:v=>{isPageOf=v;}});
Object.defineProperty(window,'findChapterBase',{configurable:true,enumerable:true,get:()=>findChapterBase,set:v=>{findChapterBase=v;}});
Object.defineProperty(window,'pickChapterContainer',{configurable:true,enumerable:true,get:()=>pickChapterContainer,set:v=>{pickChapterContainer=v;}});
Object.defineProperty(window,'pickContentByRule',{configurable:true,enumerable:true,get:()=>pickContentByRule,set:v=>{pickContentByRule=v;}});
Object.defineProperty(window,'fetchTocFromIndexPage',{configurable:true,enumerable:true,get:()=>fetchTocFromIndexPage,set:v=>{fetchTocFromIndexPage=v;}});
/* 按页加载的两个原语（catalog.js 持有游标，抓几页就调几次）：tocPlan 建计划、crawlTocStep 推进一批。 */
Object.defineProperty(window,'tocPlan',{configurable:true,enumerable:true,get:()=>tocPlan,set:v=>{tocPlan=v;}});
Object.defineProperty(window,'crawlTocStep',{configurable:true,enumerable:true,get:()=>crawlTocStep,set:v=>{crawlTocStep=v;}});
Object.defineProperty(window,'tocPagerUrls',{configurable:true,enumerable:true,get:()=>tocPagerUrls,set:v=>{tocPagerUrls=v;}});
Object.defineProperty(window,'findTocEntryHref',{configurable:true,enumerable:true,get:()=>findTocEntryHref,set:v=>{findTocEntryHref=v;}});
Object.defineProperty(window,'grabTocLinks',{configurable:true,enumerable:true,get:()=>grabTocLinks,set:v=>{grabTocLinks=v;}});
Object.defineProperty(window,'fetchBookToc',{configurable:true,enumerable:true,get:()=>fetchBookToc,set:v=>{fetchBookToc=v;}});
Object.defineProperty(window,'isValidChapterHref',{configurable:true,enumerable:true,get:()=>isValidChapterHref,set:v=>{isValidChapterHref=v;}});
Object.defineProperty(window,'repairBadHref',{configurable:true,enumerable:true,get:()=>repairBadHref,set:v=>{repairBadHref=v;}});
})();
