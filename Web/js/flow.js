/* 源阅 · 章节流：无缝续读（预加载 + 自动拼接）+ 预取
 *
 * 拼接绝不允许移动读者视口：正文 DOM 只经 flowMutateDom / flowRender 两个入口，
 * 判据恒为「视口顶所在章 + 段内偏移」；手势只认输入事件，绝不拿 scrollY 变化当判据。
 * 末尾契约（defineProperty getter/setter）只暴露跨模块/测试用到的名字，加名前先问能否只在本模块内解决。
 * 完整取证、反例与不变量 → docs/seamless-read.md */

(function () {

// 阅读页滚动：①本地书续读位置按「段内相对偏移」保存（多章同页，scrollY 是整条流绝对位置，直接存会错位）；
// ②rAF 节流同步「当前阅读段」并判断是否续接；③窗口尺寸变化会移动段边界，需强制重算。
// 只在阅读页可见时处理：其他页滚动时阅读页 display:none，段矩形全 0，会误判成「读到最后一段」。
// ── 程序性滚动 vs 用户滚动：三条硬规则（取证与反例 → docs/seamless-read.md §2）──
// ① 程序定位一律走 flowScrollTo（落静默期、期内不做续接判定），否则它派发的 scroll 会被当成「读到章末」：
//    拼接→回收→补锚点→又判章末，一次滚轮连拼到目录末章。
// ② 「用户手势」只认输入事件（wheel/touch/keydown 更新 f._gestureAt），绝不拿「scrollY 变了」当判据 ——
//    布局抖动同样改 scrollY 并派发 scroll，会用补偿滚动冒充手势，手没动却一路吞章。
// ③ 一次大幅滚动（惯性/一甩/拖条/End）把视口顶到文档底部后浏览器**不再派发 scroll** → 续接永久停摆，
//    故定位/手势/续接收尾三处都挂补判定 flowScheduleSettle()，且一次手势最多续接一章；
//    手势时间戳记在流对象上（f._gestureAt），模块级变量会让上一本书的手势漏进来（实测多拼两章）。
const FLOW_QUIET_MS = 220;
const FLOW_EXTEND_COOLDOWN_MS = 350;
let flowQuietUntil = 0;
let flowQuietTimer = 0;
// 补判定（trailing check）：静默期与冷却期都过去后再看一次「是否该续接」。三个挂载点：① 每次程序定位之后
// （防「定位完就停在章末」）；② 每次捕获手势时（当场判定可能被静默/冷却挡掉）；③ 每次续接收尾 ——
// 关键：到点时若上一章还在加载会被直接返回，那次手势就空转掉了，而用户在底部不再产生 scroll 事件。
function flowScheduleSettle(){
  const f = state.flow;
  clearTimeout(flowQuietTimer);
  flowQuietTimer = setTimeout(() => {
    if (state.flow !== f || !flowOn() || !readerPageActive()) return;
    if ((f._gestureAt || 0) <= (f._extendAt || 0)) return;// 这次续接就是该手势触发的，不重复（一次手势最多续接一章）
    flowMaybeExtend();
  }, Math.max(FLOW_QUIET_MS, FLOW_EXTEND_COOLDOWN_MS) + 40);
}
function flowScrollTo(top){
  flowQuietUntil = Date.now() + FLOW_QUIET_MS;
  /* 程序性定位的**对外信号**：`body.dataset.yrProg`（时间戳）。
   * 消费方是 reader-chrome.js 的滚动方向判定 —— 它若把这条 scroll 当成用户手势，
   * 就会在「拼接补偿」那一刻把顶栏收起来，而收顶栏会改文档高度（topbar 56px），
   * 在 overflow-anchor:none 的阅读页里等于又瞬移一次（见 reader-chrome.js 的 setFull 注释）。
   * 用 dataset 而不是 window 上的新名字：eslint.globals.json 是**生成物**，
   * 新增一个页面全局会让 globals-check 这个硬闸门变红，而这件事根本不需要全局。 */
  document.body.dataset.yrProg = String(Date.now());
  /* 诊断开关（不改行为）：控制台 `window.__yrFlowTrace=1` 后，每一次程序定位都打点。
   * 用来一次分清「视口被甩到章末」的两条成因：**没有**任何 scrollTo 却跳了 ⇒ 浏览器滚动锚定漏网；
   * **有一条 scrollTo(tgt≈maxY)** ⇒ 是补偿量算错。生产默认关闭，零成本。 */
  if (window.__yrFlowTrace) console.debug('[flow] scrollTo', Math.round(top), 'y', Math.round(window.scrollY), 'maxY', Math.round(document.documentElement.scrollHeight - window.innerHeight), 'segs', state.flow ? state.flow.segs.length : -1);
  window.scrollTo({top: Math.max(0, top)});
  flowScheduleSettle();
}
/* 二次校验：一次布局改动之后 300ms，若视口正贴在文档底部 8px 内、且这期间**没有真实手势**，
 * 就说明补偿被浏览器夹取吃掉、或某条路径上 off 为 null 静默跳过了 → 按锚点再拉回一次。
 * 手势判据沿用 _gestureAt（绝不拿 scrollY 变化当判据），所以读者自己滚到底不会被拉回。 */
function flowGuard(seg, off){
  const f = state.flow;
  if (!f || !seg || off === null || off === undefined) return;
  const g0 = f._gestureAt || 0;
  clearTimeout(f._gt);
  f._gt = setTimeout(() => {
    if (state.flow !== f || !readerPageActive() || (f._gestureAt || 0) > g0) return;
    const el = flowSegEl(seg);
    if (!el || window.scrollY < document.documentElement.scrollHeight - window.innerHeight - 8) return;
    flowScrollTo(flowAbsTop(el) + off);
  }, 300);
}
/* ===== 增量功能：T23 无缝续读：章节流（预加载 + 到底自动拼接下一章）=====
 * 目标：读到本章最底部时，下一章正文自动接在下方，继续下滑即可阅读，全程不跳页。
 * 结构：state.flow 维护一条「章节流」，一段 = 一章。DOM 上每段是 #reading-content 里的
 *       <section class="chap-seg" data-seg="…">；换章按钮与状态提示放在 #reading-content 之外的
 *       #flow-tail（index.html 里的空容器），这样 #reading-content 始终只含正文，正文/段落类断言不受干扰。
 * ① 预加载：距文档底部不足 flowTriggerRatio() 屏（后台 flow.triggerRatio，默认 1.4）时取下一章（远程复用 loadChapterIntoCache，命中缓存即瞬时拼接）。
 * ② 拼接：先插 loading 占位段，取回后只替换该段 DOM，不重排已读内容 → 视口不跳动。
 * ③ 回收：段数超过 flowMaxSegs()（后台 flow.maxSegs，默认 4）时增量移除「整段位于视口上方」的旧段，按锚点补偿位置。
 * ④ 进度：以「视口上 1/3 处所在的段」为当前阅读段，同步目录高亮 / 页脚章节 / 书架进度 / 本地书段内偏移。
 * ⑤ preferences.seamless=false 时只保留 1 段，退化为原有的单章显示 + 按钮换章。
 * 细节与不变量见 docs/seamless-read.md，真机 E2E 见 work/qa-seamless.js。
 */
const FLOW_AFTER_RENDER_MS=1200;
// T24：段数上限与预加载触发距离改由后台参数控制（改完保存即生效；admin-core.js 未加载时退回 4 / 1.4 屏）
const flowMaxSegs=()=>Math.max(1,Math.round(cfgNum('flow.maxSegs',4)));
const flowTriggerRatio=()=>{const v=cfgNum('flow.triggerRatio',1.4);return v>0?v:1.4;};
/* 预取开关与深度（flow.prefetch / flow.prefetchAhead）连同整条预取链一起搬到 flow-prefetch.js。
 * 本文件不再读这两个键 —— 状态行与目标计算都在那边，判据只能有一份。 */
function flowEnabled(){return state.preferences.seamless!==false;}
function flowOn(){return !!(state.flow&&state.flow.segs.length);}
/* 章节流的「归属」：这份流是给哪一本（哪份阅读上下文）建的。state.flow 与 state.remoteInfo /
 * state.current 生命周期不同步（先换目录快照、showPage('reader')，流要等换章才重建），中间窗口里
 * 「拿流的段索引去索引当前目录」必读到 undefined —— 线上 `[最近阅读] 续读失败: TypeError` 即此。
 * 归属不一致一律按「不属于当前这本书」处理；完整时序见 docs/seamless-read.md「流的归属」。 */
function flowContextKey(){
  const cur=state.current;
  if(cur&&cur.book>=0)return 'l:'+cur.book;
  const r=state.remoteInfo;
  return r?.bookUrl?'r:'+r.bookUrl:(r?.lastHref?'r:'+r.lastHref:'');
}
function flowOwnerOk(f){return !!f&&!!f.owner&&f.owner===flowContextKey();}
function flowReset(kind){
  const prev=state.flow;
  if(prev){clearTimeout(prev._rt);clearTimeout(prev._pt);clearTimeout(prev._lt);}
  /* 预取链属于上一条流，换书/跳章要当场掐断它的在飞请求 —— 旧实现只有一个挂在 flow 对象上的
   * `_pf` 布尔：换对象后旧链还在飞、新链又合法启动，弱网下真的会两条链并行（详见 flow-prefetch.js）。
   * 用 typeof 守卫是刻意的：本文件单独被引用（历史基准/工具）时不该因为缺了预取模块而抛错。 */
  if(typeof pfAbortAll==='function')pfAbortAll();
  state.flow={kind:kind||prev?.kind||'remote',segs:[],active:0,loading:false,owner:flowContextKey()};
  flowRenderTail();
}
function flowLastSeg(){return state.flow?.segs[state.flow.segs.length-1]||null;}
function flowSegEl(seg){const wrap=$('#reading-content');if(!wrap||!seg)return null;for(const el of wrap.querySelectorAll('.chap-seg')){if(el.dataset.seg===seg.key)return el;}return null;}
function flowAbsTop(el){return el?el.getBoundingClientRect().top+window.scrollY:0;}
/* 位置锚点 ＝ **视口顶所在的那一段**，是「记录阅读位置」与「改动后补偿」的唯一锚点。
 * 不用 f.active：active 按「视口上 1/3 处所在段」选，视口顶常还停在它前一段里，拿它算段内偏移会多出一整段
 * （负数被夹成 0，实测切回来往前跳 168px）。视口顶在整条流之前（停在页首）或阅读页不可见时退回 f.active。
 * ⚠️ 落到 fallback 分支（所有段都在视口上方＝已在文档底部）时返回的段可能正是 flowTrim 要回收的那段，
 * 所以「回收后一定还找得到锚点」这个假设不成立 —— flowRender 会静默跳过补偿，须由 flowGuard 兜住。
 * 「跳到下一章最末尾」的成因不是锚点定义，而是浏览器滚动锚定把锚点落到正文之下（见 styles.css）。 */
function flowAnchorSeg(){
  const f=state.flow;if(!f?.segs.length)return null;
  for(let k=0;k<f.segs.length;k++){
    const el=flowSegEl(f.segs[k]);if(!el)continue;
    const r=el.getBoundingClientRect();
    if(r.top<=0&&r.bottom>0)return f.segs[k];
    if(r.top>0)return f.segs[Math.max(0,k-1)];
  }
  return f.segs[f.active]||f.segs[0];
}
function flowLastSegH(){const el=flowSegEl(flowLastSeg());return el?el.getBoundingClientRect().height:0;}
function flowSegKey(kind,index,href){return (kind==='remote'?'R:':'L:')+(kind==='remote'&&href?href:index);}
function flowMakeSeg(kind,index,title,href,html,status){return{key:flowSegKey(kind,index,href),kind,index:Number.isFinite(index)?index:-1,title:title||'',href:href||'',html:html||'',status:status||'ready',error:'',nextUrl:'',prevUrl:''};}
// 段内相对偏移：本地书续读位置按此保存（整条章节流的 scrollY 是绝对位置，不能直接当章节内偏移用）
function flowScrollInSeg(){const f=state.flow;if(!f?.segs.length)return 0;const el=flowSegEl(f.segs[f.active]);return el?Math.max(0,Math.round(window.scrollY-flowAbsTop(el))):0;}
/* 「现在这一刻量得到真位置吗」—— 所有**延迟**写位置的路径都必须在回调里现判一次。
 * 阅读页切走后是 display:none：段内没有布局、rect 全 0，而 flowAbsTop 是 rect.top+scrollY，
 * 于是 flowScrollInSeg() 恒等于 scrollY-scrollY=**精确的 0**（不是接近 0）。定时器（滚动防抖 500ms /
 * 换章补写 400~500ms）完全可能在读者已经切走之后才到，那一刻把 0 写进最近阅读或书架，
 * 就把离开时刚记准的位置覆盖掉了（病例如 qa-resume-recent C1/C4，见 docs/seamless-read.md）。 */
function flowCanMeasure(){return readerPageActive()&&!!state.flow?.segs?.length;}
function flowSegHtml(seg,i){
  // 拼接处的章节分隔标题；第一段不带（其标题就在顶部工具栏）
  const head=i>0?`<h2 class="chap-sep"><span>${htmlEscape(seg.title||('第 '+(seg.index+1)+' 章'))}</span></h2>`:'';
  let body;
  if(seg.status==='ready')body=renderContentPipeline(seg.html);
  else if(seg.status==='loading')body='<div class="chap-loading">正在预加载下一章</div>';
  else body=`<div class="chap-fail"><div>下一章加载失败：${htmlEscape(seg.error||'未知错误')}</div><button type="button" class="secondary" data-flow-retry="${attr(seg.key)}">重试</button></div>`;
  return `<section class="chap-seg" data-seg="${attr(seg.key)}" data-seg-index="${seg.index}" data-seg-status="${seg.status}">${head}${body}</section>`;
}
// 尾部：续读提示 + 「上一章 / 下一章」按钮（沿用原 #prev-content / #next-content 契约）
function flowTailHtml(){
  const f=state.flow;if(!f?.segs.length)return '';
  const last=flowLastSeg(),next=flowNextTarget();
  const canNext=!!next||f.active<f.segs.length-1,canPrev=!!flowPrevTarget()||f.active>0;
  const btns=`<div class="next-content-wrap">${canPrev?'<button id="prev-content" type="button">上一章</button>':''}${canNext?'<button id="next-content" type="button">下一章</button>':''}</div>`;
  if(!flowEnabled())return btns;
  const hint=last?.status==='loading'?'正在预加载下一章…':(canNext?'继续下滑，自动接下一章':'已经是最后一章了');
  return `<div class="flow-hint">${htmlEscape(hint)}</div>${btns}`;
}
/* 常驻工具栏的换章按钮（页脚 #prev-chapter / #next-chapter）按与尾注**同一组判据**收口：
 * 流读到末段、目录里再没有下一章时，「下一章」点了不会有任何反应（flowGoNext 无目标时静默），
 * 留着它就让页脚的「已经是最后一章了」自相矛盾 —— 一个事实说了两遍，其中一遍还是假的。首章同理。
 * 只在无缝续读开启时接管：关闭态由 changeChapter / renderNextChapter 走原有逻辑，行为一字不改。 */
function flowSyncNavBtns(){
  const prev=$('#prev-chapter'),next=$('#next-chapter');if(!prev||!next)return;
  if(!flowOn()){prev.disabled=false;next.disabled=false;return;}
  const f=state.flow;
  prev.disabled=!(flowPrevTarget()||f.active>0);
  next.disabled=!(flowNextTarget()||f.active<f.segs.length-1);
}
function flowRenderTail(){
  const t=$('#flow-tail');if(!t)return;
  flowSyncNavBtns();// 与尾注同源、同处刷新，避免两边判据漂移
  const html=state.flow?flowTailHtml():'';
  // 内容没变就不动 DOM：视口停在文档底部时，收起「下一章」按钮会让文档变矮、浏览器把 scrollY 夹回来，
  // 读者会看到页面被往上顶一下。这条路径现在每次「当前阅读段」变化都会走，必须幂等。
  if(t.innerHTML===html)return;
  t.innerHTML=html;t.hidden=!html;
}
// 全量重建：以「当前阅读段 + 段内偏移」为锚点，重建后回到同一位置（回收旧段后位置不变也靠这一步）
function flowRender(){
  const wrap=$('#reading-content'),f=state.flow;if(!wrap||!f?.segs.length)return;
  // 阅读页不可见时元素矩形全为 0，算出来的偏移是别页的 scrollY，必须跳过恢复。判据用「可见性」而不是 off>0：
  // 视口恰好停在段顶时 off 就是 0，那种情况同样属于「可见且需要补偿」，漏掉会把视口留在回收前的绝对位置上。
  const visible=readerPageActive();
  // 锚点取「视口顶所在段」而不是 f.active（原因见 flowAnchorSeg 的注释）
  const anchor=flowAnchorSeg()||f.segs[f.active]||f.segs[0],el0=flowSegEl(anchor),off=(el0&&visible)?Math.max(0,window.scrollY-flowAbsTop(el0)):null;
  wrap.innerHTML=f.segs.map(flowSegHtml).join('');
  flowRenderTail();
  const el1=flowSegEl(anchor);
  if(el1&&off!==null)flowScrollTo(flowAbsTop(el1)+off);
  flowGuard(anchor,off);// el1 取不到时上面那行会静默跳过补偿，由二次校验兜住
  flowSync(true);
}
/* 正文 DOM 的**唯一**两个改动入口。语义：程序自己的布局改动不许移动读者的视口 ——
 * 改之前记下「视口顶所在段 + 段内偏移」，改完按同一内容位置拉回（浏览器没动过时是空操作）。
 * 必须我们自己做：正文变高会把正文之下的元素推下去，锚点落在那里时浏览器把 scrollY 一起推下去，
 * 视口就被甩到新文档底部＝刚拼进来那一章的末尾（styles.css 有实测）；CSS 已让锚点落不到正文之下，这里再兜一道。
 * pinSeg（可选）：用户刚点名要去的那一章，改完必须真把视口放在段顶（loading 占位段只有几十 px、
 * scrollTo 常被夹住，等正文撑高由 _pinKey 兑现，见 flowScrollToSeg）。 */
function flowMutateDom(fn,pinSeg){
  const seg=flowAnchorSeg(),el=seg?flowSegEl(seg):null;
  const off=(el&&readerPageActive())?Math.max(0,window.scrollY-flowAbsTop(el)):null;
  fn();
  if(pinSeg&&readerPageActive()){
    const pe=flowSegEl(pinSeg),top=pe?flowAbsTop(pe):null;
    // 只在视口还在目标段上方时才拉过去：读者已经滚进这一段（或更下面）就别多手
    if(top!==null&&window.scrollY<top-1){flowScrollTo(top-6);return;}
  }
  if(off===null)return;
  flowGuard(seg,off);// 先挂二次校验：下面一旦取不到 el1 就 return，那正是最需要兜住的路径
  const el1=flowSegEl(seg);if(!el1)return;
  const tgt=flowAbsTop(el1)+off;
  if(Math.abs(window.scrollY-tgt)>1)flowScrollTo(tgt);
}
function flowInsertSegDom(seg){const wrap=$('#reading-content');if(!wrap||!seg)return;flowMutateDom(()=>wrap.insertAdjacentHTML('beforeend',flowSegHtml(seg,state.flow.segs.indexOf(seg))));}
/* loading 占位段 → 正文段：整条流里唯一一次「同一段高度突变」（几十 px → 上千 px），
 * 也就是悬着的定位意图唯一需要兑现的时机。三条缺一不可：① 意图还悬着（_pinKey 是这个 key，取完即清）
 * ② 这次替换的确实是它 ③ 期间用户没自己滚过（与 flowScheduleSettle 同一套手势判据）。 */
function flowReplaceSegDom(seg){
  const el=flowSegEl(seg);if(!el)return;
  const f=state.flow;
  const pin=(f&&f._pinKey&&f._pinKey===seg.key&&(f._gestureAt||0)<=(f._pinAt||0))?seg:null;
  if(pin)f._pinKey='';
  flowMutateDom(()=>{el.outerHTML=flowSegHtml(seg,state.flow.segs.indexOf(seg));},pin);
}
function flowTrim(){
  const f=state.flow;if(!f||!flowEnabled()||f.segs.length<=flowMaxSegs())return;
  let n=0;
  while(f.segs.length-n>flowMaxSegs()){const el=flowSegEl(f.segs[n]);if(!el||el.getBoundingClientRect().bottom>0)break;n++;}// 视口内（含刚滚过的）一段都不回收
  if(!n||f.active-n<0)return;
  /* 🔴 增量移除，**不再**整篇 flowRender 重建。重建有三个代价，其中第三条是「跳到加载章末尾」的成因之一：
   * ① 对剩下的每一章重跑 renderContentPipeline（sanitize + 净化行过滤 + 简繁全文转换），主线程同步阻塞；
   * ② 销毁并重载已渲染章节里的图片；
   * ③ 锚点段一旦被这次 splice 掉（flowAnchorSeg 的 fallback 分支会返回 f.active 段，而它可能正是要被回收的那段），
   *    flowRender 的补偿就因取不到 el1 而**静默跳过** —— 文档缩短一整章而 scrollY 没跟着改，视口落在新底部。
   * 移除的段全在视口上方，「视口顶所在段 + 段内偏移」是不变量，仍由 flowMutateDom 补偿。
   * 新首段的分隔标题要自己摘掉：原实现整篇重建时 i=0 天然不带，增量移除不会自动消失。 */
  const drop=f.segs.slice(0,n),head=f.segs[n];
  flowMutateDom(()=>{
    for(const s of drop){const el=flowSegEl(s);if(el)el.remove();}
    const sep=flowSegEl(head),h=sep?.querySelector(':scope > .chap-sep');if(h)h.remove();
  });
  f.segs.splice(0,n);f.active-=n;flowSync(true);
}
/* 取「可用的流」：没有流、或流的归属与当前上下文不一致时返回 null。
 * flowNextTarget / flowPrevTarget 共用的前置（原为两份**逐字重复**，连注释都抄了一遍）。
 * ⚠️ 归属校验不可省：段的索引对**别的**目录没有意义（见 flowContextKey）。 */
function flowUsable(){const f=state.flow;if(!f?.segs.length)return null;if(!flowOwnerOk(f))return null;return f;}
/* 当前上下文若是**本地书**，返回它的章节表；否则 null（无章节 = 没有可续接的目标）。
 * 两个方向共用（原为两份逐字重复）。单点化的意义在判据本身：
 * 「cur.book>=0 即本地书」只此一处，将来这个语义变了不会漏改另一处。 */
function localChapters(){const cur=state.current,b=cur&&cur.book>=0?state.books[cur.book]:null;return b?.chapters?.length?b.chapters:null;}
function flowNextTarget(){
  const f=flowUsable();if(!f)return null;
  const last=flowLastSeg();if(!last||last.status==='loading')return null;
  if(f.kind==='remote'){
    const r=state.remoteInfo;if(!r)return null;
    const toc=r.toc||[];
    if(last.index>=0&&last.index+1<toc.length){const t=toc[last.index+1];return{index:last.index+1,title:t.title,href:t.href};}
    if(last.nextUrl){
      const at=findTocIndex(r,last.nextUrl,'');
      // 目录快照缺项时用章节自带导航兜底；但本段章号已知且已是目录末章时不再跟页内 next（末章页的 next 常指向
      // 不存在章节/首页/目录页，跟着拼会得到 404 或伪造页面，表现为「全本读完了还在无限续接」）→ 视为书末。
      if(at<0&&last.index>=0&&last.index>=toc.length-1)return null;
      return{index:at,title:at>=0?toc[at].title:'',href:last.nextUrl};
    }
    return null;
  }
  const chapters=localChapters();if(!chapters)return null;
  const next=last.index+1;if(next>=chapters.length)return null;
  return{index:next,title:chapters[next]?.title||'',href:''};
}
function flowPrevTarget(){
  const f=flowUsable();if(!f)return null;
  const first=f.segs[0];
  if(f.kind==='remote'){
    const r=state.remoteInfo;if(!r)return null;
    const toc=r.toc||[];
    /* ⚠️ 上界必须查（原来写的 `first.index-1>=0` 与 `first.index>0` 同义，等于没查）：first.index 来自**流**、
     * toc 来自**当前上下文**，不同步时 toc[at] 是 undefined，读 .title 抛 TypeError 并带走整条开卷链。
     * 越界按「与目录不同步」处理：不提供上一章，也**不**退到页内 prev 链接（那是拿不可信段去加载目录外页面）。 */
    const at=first.index-1;
    if(first.index>0){
      if(at>=toc.length)return null;
      const t=toc[at];return{index:at,title:t?.title||'',href:t?.href||''};
    }
    if(first.prevUrl){
      const at=findTocIndex(r,first.prevUrl,'');
      if(at<0&&first.index>=0)return null;// 已在目录首章：页内 prev 常指向目录页/首页这类目录外地址，不能真的去加载
      return{index:at,title:at>=0?toc[at].title:'',href:first.prevUrl};
    }
    return null;
  }
  const chapters=localChapters();if(!chapters)return null;
  const prev=first.index-1;if(prev<0)return null;
  return{index:prev,title:chapters[prev]?.title||'',href:''};
}
// 取单段正文：远程走章节缓存（命中即瞬时），本地直接取章节内容
async function flowLoadSeg(seg){
  const f=state.flow;if(!f||!seg)return false;
  if(f.kind==='local'){
    const ch=state.books[state.current?.book]?.chapters?.[seg.index];
    if(!ch){seg.status='error';seg.error='章节不存在';return false;}
    seg.html=ch.content||'';seg.title=seg.title||ch.title||'';seg.status='ready';return true;
  }
  const r=state.remoteInfo;if(!r?.source){seg.status='error';seg.error='书源上下文丢失';return false;}
  try{
    const entry=await loadChapterIntoCache(seg.href,r.source);
    if(entry?.status==='ready'){seg.html=entry.html||'';seg.title=seg.title||entry.title||'';seg.nextUrl=entry.nextUrl||'';seg.prevUrl=entry.prevUrl||'';seg.status='ready';seg.error='';flowFillNavFromToc(seg);return true;}
    seg.status='error';seg.error=entry?.error||'正文加载失败';
  }catch(err){seg.status='error';seg.error=err?.message||'正文加载失败';}
  return false;
}
async function flowExtend(){
  const f=state.flow;if(!f?.segs.length||!flowEnabled()||f.loading)return false;
  const tgt=flowNextTarget();if(!tgt)return false;
  const key=flowSegKey(f.kind,tgt.index,tgt.href);
  if(f.segs.some(s=>s.key===key))return false;
  f.loading=true;
  // _extendAt 记「开始」而不是「落地」：补判定（flowScheduleSettle）拿它和最后一次用户手势比时间，
  // 若记落地时刻，会把「加载期间用户又滚了一次」的那次手势一并算成已服务 → 用户停在文档底部就再没人来问了。
  f._extendAt=Date.now();
  let seg;
  if(f.kind==='local'){
    const ch=state.books[state.current?.book]?.chapters?.[tgt.index];
    if(!ch){f.loading=false;return false;}
    seg=flowMakeSeg('local',tgt.index,ch.title||tgt.title,'',ch.content||'','ready');
    f.segs.push(seg);flowInsertSegDom(seg);flowRenderTail();flowTrim();updatePrefetchState();f.loading=false;flowScheduleSettle();return true;
  }
  seg=flowMakeSeg('remote',tgt.index,tgt.title,tgt.href,'','loading');
  f.segs.push(seg);flowInsertSegDom(seg);flowRenderTail();updatePrefetchState();
  const ok=await flowLoadSeg(seg);
  f.loading=false;
  if(state.flow!==f)return ok;// 期间切书/跳章：丢弃这次结果，别往新页面里塞旧段
  // 拼接一落地就预取下一章：否则每章都要等用户滚到距底 1.4 屏才现场抓，章末必出现「正在预加载」的停顿。失败段不预取。
  flowReplaceSegDom(seg);flowTrim();flowRenderTail();flowSync();if(ok)prefetchNext();updatePrefetchState();flowScheduleSettle();
  return ok;
}
/* 反向拼接：把上一章拼到章节流顶部（与 flowExtend 的「往后接」对称）。
 * 只在「这一章已经在缓存里 ready」时才做 —— 没缓存时退回 loadRemoteChapter 的整页重载更稳
 * （那条路径带着错误页、坏链自愈、反爬归因，不能在这里重造一遍）。
 * DOM 侧刻意走整条流重渲染（flowRender 自带「视口顶段 + 段内偏移」补偿）：顶部插一段会让原来的
 * 首段不再是最前一段，分隔标题由 flowSegHtml 的 `i>0` 决定，手工 insertBefore 得同时补/摘两处标题，容易漏。 */
function flowExtendBack(){
  const f=state.flow,r=state.remoteInfo;
  if(!f?.segs.length||f.kind!=='remote'||!r)return false;
  if(f.loading)return false;
  const tgt=flowPrevTarget();if(!tgt?.href||tgt.index<0)return false;
  const key=flowSegKey('remote',tgt.index,tgt.href);
  if(f.segs.some(s=>s.key===key))return false;
  const entry=state.chapterCache.store.get(tgt.href);
  if(entry?.status!=='ready'||!entry.html)return false;
  const seg=flowMakeSeg('remote',tgt.index,tgt.title||entry.title||'',tgt.href,entry.html,'ready');
  seg.nextUrl=entry.nextUrl||'';seg.prevUrl=entry.prevUrl||'';
  flowFillNavFromToc(seg);
  f.segs.unshift(seg);
  f.active+=1;                      // 插在最前面，当前段下标整体后移一位
  flowRender();                     // 全量重建 + 锚点补偿（此刻视口还在原章节上，位置不动）
  flowScrollToSeg(0);               // 再滚到刚拼上来的那一章
  flowTrim();                       // 超上限时回收视口上方的旧段（刚插的段在视口内，不会被回收）
  scheduleFlowCheck();
  return true;
}
async function flowRetrySeg(seg){
  const f=state.flow;if(!f||!seg)return;
  // 重试也占用「加载中」位：占位段 ↔ 正文段的替换会让文档高度变化，浏览器夹紧滚动会抛 scroll 事件，
  // 不占位的话 flowMaybeExtend 会在重试途中又去拼下一章，用户看到的是「重试后凭空多出一段」。
  f.loading=true;
  seg.status='loading';seg.error='';flowReplaceSegDom(seg);flowRenderTail();
  const ok=await flowLoadSeg(seg);
  if(state.flow!==f)return;
  f.loading=false;// 无论成败都释放占位：失败时留 error 段 + 重试按钮，成功时由后续滚动自然继续续接
  flowReplaceSegDom(seg);flowRenderTail();flowSync();f._extendAt=Date.now();if(ok)prefetchNext();updatePrefetchState();
}
function flowRetryByKey(key){const seg=state.flow?.segs.find(s=>s.key===key);if(seg)flowRetrySeg(seg).catch(err=>console.error('[续读] 重试失败:',err));}
function flowScrollToSeg(i){
  const f=state.flow,seg=f?.segs?.[i];if(!seg)return;
  const el=flowSegEl(seg);f.active=i;
  /* 目标段还是 loading 占位段（几十 px 高、贴着文档底部，scrollTo 会被夹住）时，这个意图现在兑现不了：
   * 记下 _pinKey/_pinAt，等正文落地那一刻由 flowReplaceSegDom 补一次定位。 */
  if(el&&seg.status==='loading'){f._pinKey=seg.key;f._pinAt=Date.now();}
  if(el)flowScrollTo(flowAbsTop(el)-6);
  flowActiveChanged();
  /* 换章按钮与尾注的唯一判据来源是 f.active，而这里刚把它手改了 —— flowSync 发现「换段」靠的是
   * `idx!==f.active`，被我们先改掉就永远发现不了，页脚会停在上一章的状态（实测从末章点流尾「上一章」
   * 回首章，「上一章」还亮着、「下一章」还灰着，与「已经是最后一章了」自相矛盾）。命令式刷新一次；
   * flowRenderTail 幂等（内容不变即 return）。 */
  flowRenderTail();
}
function flowGoNext(){
  const f=state.flow;if(!f?.segs.length)return renderNextChapter();
  if(f.active<f.segs.length-1)return flowScrollToSeg(f.active+1);// 已拼在下方：直接滚过去，不重新加载
  const last=flowLastSeg();
  if(last?.status==='error')return flowRetrySeg(last).catch(err=>console.error('[续读] 重试失败:',err));
  if(last?.status==='loading')return flowScrollToSeg(f.segs.length-1);
  const tgt=flowNextTarget();if(!tgt)return;// 已是最后一章：静默（尾部提示已写明）
  // 关闭无缝续读时章节流恒为 1 段、flowExtend 被 flowEnabled() 拦掉，必须在这里退回原有换章路径，
  // 否则「下一章」按钮点了没反应（关闭态仍要保留换章能力）。
  if(!flowEnabled())return f.kind==='local'?openLocalChapter(tgt.index):loadRemoteChapter(state.remoteInfo.source,tgt.href,tgt.title);
  const key=flowSegKey(f.kind,tgt.index,tgt.href);
  flowExtend().catch(err=>console.error('[续读] 加载下一章失败:',err));
  // 本地书同步拼接、远程书先插 loading 占位段——两种情况都立刻滚到新段：本地书看得见「接上了」，远程书看得见「正在预加载」。
  // 按 key 定位而不是按下标：拼接尾部可能触发 flowTrim 回收首段，下标会整体位移。
  const at=f.segs.findIndex(s=>s.key===key);
  if(state.flow===f&&at>=0&&f.segs[at].status!=='error')flowScrollToSeg(at);
}
function flowGoPrev(){
  const f=state.flow;if(!f?.segs.length)return renderPrevChapter();
  if(f.active>0)return flowScrollToSeg(f.active-1);
  const tgt=flowPrevTarget();if(!tgt)return;
  if(f.kind==='local')return openLocalChapter(tgt.index);
  /* 上一章已预取到（内存里 ready）⇒ 拼到流顶部，不整页重载：
   * 旧路径会 flowReset + 显示「正在加载正文…」+ 重建整条流，与「下一章」的无缝体验完全不对称。
   * 拿不到缓存就原样退回 loadRemoteChapter，行为与改造前一字不差。 */
  if(flowEnabled()&&flowExtendBack())return;
  loadRemoteChapter(state.remoteInfo.source,tgt.href,tgt.title);
}
// 当前阅读段 = 视口上 1/3 处所在的段（文档顶部算起最后一个「上边已进入 1/3 线」的段）
function flowSync(force){
  const f=state.flow;if(!f?.segs.length)return;
  const line=window.scrollY+Math.max(140,window.innerHeight*0.34);
  let idx=0;
  f.segs.forEach((s,i)=>{const el=flowSegEl(s);if(el&&flowAbsTop(el)<=line)idx=i;});
  // 尾注判据里也有「下面还拼着没读到的段」，只挪下标时它同样会变 → 输入变了就重算，判据只有一份（收在 flowRenderTail）。
  if(idx!==f.active||force){f.active=idx;flowRenderTail();flowActiveChanged();}
  // 章没换也要刷新进度：滚动的每一帧都在改「本章读了百分之几」，只在换章时更新的话
  // 进度条会整整一章纹丝不动。该函数幂等、且只在数字真的变了才写 DOM。
  else updateChapterProgressLabel();
}
// 已读口径：视口「到达过」的章都算读过 —— 无缝续读是顺序流，视口进到第 i 段就意味着 0..i-1 段已从上方经过，
// 而快速滚动时 scroll 事件一步能跨过好几段（实测读完 6 章书架只有 [0,5]）；跳章由 flowReset 重建，不受影响。
function flowSeenAdd(){
  const f=state.flow;if(!f?.segs.length)return;
  if(!f.seen)f.seen=new Set();
  for(let i=0;i<=f.active;i++){const s=f.segs[i];if(s&&s.index>=0)f.seen.add(s.index);}
}
// 把「这一趟流里到达过的章」并入书架/最近阅读的已读集合（升序，便于稳定比较与渲染）
function flowSeenMerge(p){
  if(!p||!Array.isArray(p.readChapters))return;
  const seen=state.flow?.seen;if(!seen)return;
  let added=false;
  for(const i of seen)if(Number.isInteger(i)&&i>=0&&!p.readChapters.includes(i)){p.readChapters.push(i);added=true;}
  if(added)p.readChapters.sort((a,b)=>a-b);
}
function flowActiveChanged(){
  const f=state.flow;if(!f?.segs.length)return;
  const seg=f.segs[f.active];if(!seg)return;
  flowSeenAdd();
  // 换段采样（每章停留多久）交给预取模块：它决定「阅读速度自适应深度」要不要生效（默认关）
  if(typeof pfNoteChapterEnter==='function')pfNoteChapterEnter();
  recentTouch();
  if(f.kind==='remote'){
    const r=state.remoteInfo;
    if(r){if(seg.href)r.lastHref=seg.href;if(seg.title)r.lastTitle=seg.title;r.nextUrl=seg.nextUrl||'';r.prevUrl=seg.prevUrl||'';}
    updateSourcePageBtn();
    clearTimeout(f._pt);f._pt=setTimeout(()=>{if(state.flow===f&&f.kind==='remote'&&flowCanMeasure())try{updateShelfProgress()}catch{}},400);// 视口换章才写书架进度，避免滚动中反复写；flowCanMeasure 见上（离开阅读页后落库会把位置写成 0）
  }else{
    const cur=state.current;
    if(cur){cur.chapter=seg.index;markChapterRead();clearTimeout(f._lt);f._lt=setTimeout(()=>{if(state.flow===f&&f.kind==='local'&&flowCanMeasure())try{saveProgress()}catch{}},500);}
  }
  if(!readerPageActive())return;
  const titleEl=$('#reader-title');if(titleEl&&seg.title)titleEl.textContent=seg.title;
  updateChapterProgressLabel();
  updatePrefetchState();
  const panel=$('#toc-panel');if(panel&&!panel.hidden)renderToc($('#toc-search')?.value||'');// 目录开着时同步高亮
}
/* 章节进度的实现在 reader.js（阅读层）——「本章读了百分之几」是显示问题，不是章节流的职责，
 * 而本模块贴着 600 行上限（tests/qa-app-modules.js 的 MAX_LINES），再堆 UI 就是重新养巨石。
 *
 * ⚠️ 下面的调用是**裸名**：reader.js 把它挂成了 window 访问器，而 flow.js 早于 reader.js 加载 ——
 * 之所以成立，是因为这些调用全部发生在运行时（滚动/渲染之后）。要在模块加载期调它，
 * 必须先把 reader.js 挪到 flow.js 前面。
 */
// strict=true：只认「整章不足一屏」——渲染后的自动检查用这个口径，避免给「还能滚但已落在 1.4 屏触发区」的
// 正常章节无条件预拉下一章（用户还没读到那儿，白拉一次网络请求）；用户真实滚到触发区时 strict=false 正常续接。
function flowNearBottom(strict){
  const doc=document.documentElement,fits=doc.scrollHeight<=window.innerHeight+4;
  if(strict)return fits;
  const gap=doc.scrollHeight-window.scrollY-window.innerHeight;
  // 续接余量上限**不超过最后一段自身高度的一半**：一次续接＝拼一章+回收一章，文档净高为 0，「距底距离」前后几乎不变；
  // 余量若比一整章还长，条件续接完依然成立 → 短章站点上「每滚一格又拼一章」（实测 60 个滚轮 tick 从第 4 章吞到第 11 章）。
  // 取最后一段高度的一半：长章站点保留 1.4 屏提前量，短章站点自动收紧成「读到半章才拼下一章」，续接后 gap 必回到上限之上。
  // 它只管「提前量多大」，**不负责阻止视口被拖走** —— 那是滚动锚定干的（见 styles.css）。
  const lastH=flowLastSegH();
  const cap=lastH>0?Math.max(160,lastH*0.5):Infinity;
  return fits||gap<=Math.min(Math.max(600,window.innerHeight*flowTriggerRatio()),cap);
}
function flowMaybeExtend(strict){
  const f=state.flow;
  if(!f?.segs.length||!flowEnabled()||f.loading||!readerPageActive())return;
  if(!strict&&Date.now()<flowQuietUntil)return;// 程序定位派发的 scroll 不算「用户读到章末」（strict=渲染后自动补足，与用户滚动无关，不受静默期影响）
  // 刚拼完一章的布局抖动（占位段换正文、回收旧段、尾部提示伸缩）会改变文档高度并顺带派发 scroll，
  // 冷却期内一律不续接：否则短章站点上会出现「一次滚动连拼数章、视口被顶在文档底部」。
  if(Date.now()-(f._extendAt||0)<FLOW_EXTEND_COOLDOWN_MS)return;
  if($('#reading-content .load-error'))return;// 首章报错页不续读，交给错误页的「重试」
  if(flowLastSeg()?.status==='error')return;// 末段失败就停在失败点：先让用户看到失败提示与「重试」，不要越过它继续往后拼 4、5 章（否则正文出现「跳过一章」的错觉）
  if(!flowNearBottom(strict))return;
  flowExtend().catch(err=>console.error('[续读] 加载下一章失败:',err));
}
function scheduleFlowCheck(ms=FLOW_AFTER_RENDER_MS){const f=state.flow;if(!f)return;clearTimeout(f._rt);f._rt=setTimeout(()=>{if(state.flow===f&&flowOn()&&readerPageActive())flowMaybeExtend(true);},ms);}
async function onSeamlessToggle(on){
  await updatePrefs({seamless:!!on});
  const f=state.flow;if(!f?.segs.length)return;
  if(!on){const active=f.segs[f.active];f.segs=[active];f.active=0;flowRender();if(readerPageActive())window.scrollTo({top:0});updatePrefetchState();prefetchNext();return;}// 关闭：只留当前章，回到单章显示
  flowRenderTail();scheduleFlowCheck(300);
}
function flowFillNavFromToc(seg){const r=state.remoteInfo;if(!seg||!r?.toc?.length||seg.index<0)return;if(!seg.nextUrl&&r.toc[seg.index+1])seg.nextUrl=r.toc[seg.index+1].href;if(!seg.prevUrl&&seg.index-1>=0&&r.toc[seg.index-1])seg.prevUrl=r.toc[seg.index-1].href;}// 站点页面变体缺导航锚点时，按目录相邻章节兜底
function flowSeedRemote(href,title,entry){
  const r=state.remoteInfo||{};
  const at=findTocIndex(r,href,title);
  const seg=flowMakeSeg('remote',at,title||entry?.title||titleOfHref(href)||'未命名章节',href,entry?.html||'','ready');
  seg.nextUrl=entry?.nextUrl||'';seg.prevUrl=entry?.prevUrl||'';
  flowFillNavFromToc(seg);
  const f=state.flow=state.flow||{kind:'remote',segs:[],active:0,loading:false};
  f.kind='remote';f.segs=[seg];f.active=0;f.loading=false;
  f.owner=flowContextKey();// 归属按当前上下文盖戳：走到这里 remoteInfo 已经是这本书的了
  delete f._spot;delete f._pinKey;// 上一代的锚点与悬着的定位意图都属于上一本书，留着会让下一次切回阅读页去还原一个已不存在的位置
  return seg;
}
// 本地书章节入口：进入指定章并重建章节流
function openLocalChapter(index,{restore=false}={}){
  const cur=state.current;if(!cur||cur.book<0)return;
  const b=state.books[cur.book];if(!b?.chapters?.length)return;
  const at=Math.min(Math.max(Number(index)||0,0),b.chapters.length-1),ch=b.chapters[at]||{};
  cur.chapter=at;cur.scrollTop=restore?Math.max(0,cur.scrollTop||0):0;
  flowReset('local');
  const seg=flowMakeSeg('local',at,ch.title||`第 ${at+1} 章`,'',ch.content||'','ready');
  state.flow.segs=[seg];state.flow.active=0;
  flowRender();
  const el=flowSegEl(seg);
  if(readerPageActive())window.scrollTo({top:restore&&cur.scrollTop>0?Math.max(0,flowAbsTop(el)+cur.scrollTop):0,behavior:'auto'});
  markChapterRead();
  flowActiveChanged();
  scheduleFlowCheck();
}
/* 预取实现在 flow-prefetch.js（2026-11-25 拆出）——
 * 本文件只管「什么时候该续接」；「抓哪几章、怎么取消、失败怎么记账、状态行怎么显示」都在那边。
 * 拆分的直接原因：本文件已顶到 tests/qa-app-modules.js 的 MAX_LINES（600），再堆就是重新养巨石。
 * 跨模块调用一律裸名（prefetchNext / updatePrefetchState / pfAbortAll / pfNoteChapterEnter）——
 * 它们全部发生在运行时（滚动 / 拼接 / 换章之后），那时 flow-prefetch.js 早已加载完。
 * 分析与取舍 → docs/reports/chapter-prefetch-analysis-2026-11-25.md */
// 最近阅读上限（超出按 updatedAt 丢弃最旧）
// 跨会话续读的段内偏移：openBook / resumeRecent 先设好，由 loadRemoteChapter 渲染落地后消费一次
let flowPendingScroll = 0;
function flowConsumePendingScroll(){
  const off=flowPendingScroll;flowPendingScroll=0;
  if(!(off>0))return;
  const f=state.flow,seg=f?.segs?.[f.active],el=seg?flowSegEl(seg):null;
  if(el)flowScrollTo(flowAbsTop(el)+off);
}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'flowQuietUntil',{configurable:true,enumerable:true,get:()=>flowQuietUntil,set:v=>{flowQuietUntil=v;}});
Object.defineProperty(window,'flowScheduleSettle',{configurable:true,enumerable:true,get:()=>flowScheduleSettle,set:v=>{flowScheduleSettle=v;}});
Object.defineProperty(window,'flowScrollTo',{configurable:true,enumerable:true,get:()=>flowScrollTo,set:v=>{flowScrollTo=v;}});
Object.defineProperty(window,'flowEnabled',{configurable:true,enumerable:true,get:()=>flowEnabled,set:v=>{flowEnabled=v;}});
Object.defineProperty(window,'flowOn',{configurable:true,enumerable:true,get:()=>flowOn,set:v=>{flowOn=v;}});
Object.defineProperty(window,'flowReset',{configurable:true,enumerable:true,get:()=>flowReset,set:v=>{flowReset=v;}});
Object.defineProperty(window,'flowSegEl',{configurable:true,enumerable:true,get:()=>flowSegEl,set:v=>{flowSegEl=v;}});
Object.defineProperty(window,'flowAbsTop',{configurable:true,enumerable:true,get:()=>flowAbsTop,set:v=>{flowAbsTop=v;}});
Object.defineProperty(window,'flowAnchorSeg',{configurable:true,enumerable:true,get:()=>flowAnchorSeg,set:v=>{flowAnchorSeg=v;}});
Object.defineProperty(window,'flowScrollInSeg',{configurable:true,enumerable:true,get:()=>flowScrollInSeg,set:v=>{flowScrollInSeg=v;}});
// 与 flowScrollInSeg 成对：app.js / shelf.js 的防抖回调要跨文件调它（它们是独立 IIFE，只有显式挂到
// window 的名字才够得着 —— 漏了就是 ReferenceError，闸门一抛就变成「失败放行」，正是它要拦的那种写入）。
Object.defineProperty(window,'flowCanMeasure',{configurable:true,enumerable:true,get:()=>flowCanMeasure,set:v=>{flowCanMeasure=v;}});
Object.defineProperty(window,'flowRender',{configurable:true,enumerable:true,get:()=>flowRender,set:v=>{flowRender=v;}});
Object.defineProperty(window,'flowInsertSegDom',{configurable:true,enumerable:true,get:()=>flowInsertSegDom,set:v=>{flowInsertSegDom=v;}});
Object.defineProperty(window,'flowTrim',{configurable:true,enumerable:true,get:()=>flowTrim,set:v=>{flowTrim=v;}});
Object.defineProperty(window,'flowNextTarget',{configurable:true,enumerable:true,get:()=>flowNextTarget,set:v=>{flowNextTarget=v;}});
// 与 flowNextTarget 成对：基准要直接问「拿不到合法目标时返回什么」（qa-resume-recent.js E 段），
// 而这一对判据是「上一章/下一章按钮该不该可用」的唯一来源，对外暴露才可被断言锁住。
Object.defineProperty(window,'flowPrevTarget',{configurable:true,enumerable:true,get:()=>flowPrevTarget,set:v=>{flowPrevTarget=v;}});
Object.defineProperty(window,'flowExtend',{configurable:true,enumerable:true,get:()=>flowExtend,set:v=>{flowExtend=v;}});
/* flowExtendBack（上一章的「拼接而非重载」路径）**刻意不导出**：
 * 它只由本文件的 flowGoPrev 调用，基准要验它就从「点上一章」这条真实入口走。
 * eslint.globals.json 有名单上限，不给只有测试才用得着的内部函数占额度。 */
Object.defineProperty(window,'flowRetryByKey',{configurable:true,enumerable:true,get:()=>flowRetryByKey,set:v=>{flowRetryByKey=v;}});
Object.defineProperty(window,'flowGoNext',{configurable:true,enumerable:true,get:()=>flowGoNext,set:v=>{flowGoNext=v;}});
Object.defineProperty(window,'flowGoPrev',{configurable:true,enumerable:true,get:()=>flowGoPrev,set:v=>{flowGoPrev=v;}});
Object.defineProperty(window,'flowSync',{configurable:true,enumerable:true,get:()=>flowSync,set:v=>{flowSync=v;}});
Object.defineProperty(window,'flowSeenAdd',{configurable:true,enumerable:true,get:()=>flowSeenAdd,set:v=>{flowSeenAdd=v;}});
Object.defineProperty(window,'flowSeenMerge',{configurable:true,enumerable:true,get:()=>flowSeenMerge,set:v=>{flowSeenMerge=v;}});
Object.defineProperty(window,'flowMaybeExtend',{configurable:true,enumerable:true,get:()=>flowMaybeExtend,set:v=>{flowMaybeExtend=v;}});
Object.defineProperty(window,'scheduleFlowCheck',{configurable:true,enumerable:true,get:()=>scheduleFlowCheck,set:v=>{scheduleFlowCheck=v;}});
Object.defineProperty(window,'onSeamlessToggle',{configurable:true,enumerable:true,get:()=>onSeamlessToggle,set:v=>{onSeamlessToggle=v;}});
Object.defineProperty(window,'flowSeedRemote',{configurable:true,enumerable:true,get:()=>flowSeedRemote,set:v=>{flowSeedRemote=v;}});
Object.defineProperty(window,'openLocalChapter',{configurable:true,enumerable:true,get:()=>openLocalChapter,set:v=>{openLocalChapter=v;}});
Object.defineProperty(window,'flowConsumePendingScroll',{configurable:true,enumerable:true,get:()=>flowConsumePendingScroll,set:v=>{flowConsumePendingScroll=v;}});
Object.defineProperty(window,'flowPendingScroll',{configurable:true,enumerable:true,get:()=>flowPendingScroll,set:v=>{flowPendingScroll=v;}});
})();
