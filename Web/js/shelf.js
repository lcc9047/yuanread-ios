/* 源阅 · 书架层：书架 / 最近阅读 / 阅读会话
 *
 * 三份数据分开管：books（书架）/ recent（最近 30 条 LRU）/ preferences.readerSession（阅读位置）。
阅读位置一律存「段 key + 段内偏移」，绝不用 scrollY。
 *
 * 在 index.html 中的加载次序：4 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

// 切页时阅读页 display:none，文档高度塌成别的页的高度，浏览器会把 scrollY 夹紧到新的最大滚动位置；
// 切回阅读页后文档恢复了，但 scrollY 不会自己回到原处——所以离开前按「段内相对偏移」记位置
// （段内偏移跨页稳定，与整条流的绝对 scrollY 无关），切回时按锚点段补回去。
// 离开阅读页前记下锚点：段 key + 段内偏移。锚点段一律走 flowAnchorSeg()（＝视口顶所在段），
// 用 f.active 的话偏移可能是负数、被 flowScrollInSeg 夹成 0，切回来会往前跳最多 1/3 屏（实测 168px）。
function saveReaderSpot(){
  const f=state.flow;if(!f?.segs.length)return;
  const seg=flowAnchorSeg();if(!seg)return;
  const el=flowSegEl(seg);
  f._spot={key:seg.key,off:el?Math.max(0,Math.round(window.scrollY-flowAbsTop(el))):0};
}
/* 位置还原是**尽力而为**：它的失败绝不能把开卷本身一起带走。
 * 这条链曾经是线上崩溃的传染通道 —— showPage 里同步调它，它内部 flowSync → flowRenderTail →
 * flowSyncNavBtns → flowPrevTarget 抛了 TypeError，异常从 showPage 冒出去打断 resumeRecent / openBook，
 * 于是位置没还原、正文没换、章节导航也没刷新，用户看到的只是「点了没反应」。
 * 根因已在 flowPrevTarget 的越界判断与 flowContextKey 的归属判断上堵住；这里再兜一道：
 * 任何意外都只降级成「停在当前段顶部」，不再阻断后面真正要紧的正文加载。 */
function restoreReaderSpot(){
  const f=state.flow;if(!f?.segs.length||!f._spot)return;
  const seg=f.segs.find(s=>s.key===f._spot.key);if(!seg)return;
  const el=flowSegEl(seg);if(!el)return;
  try{flowScrollTo(flowAbsTop(el)+f._spot.off);flowSync(true);}
  catch(err){console.error('[阅读] 位置还原失败（已降级为停在原处，不影响开卷）:',err);}
}
/* 书架 / 最近阅读的封面块（2026-10-21）。
 *
 * 为什么复用 CoverArt：浏览页（explore.js）与搜索页早就在用它了，只有书架和最近阅读
 * 还停在「横向色带 + 书名」的老版式（styles.css 里那句「本轮不动」），于是同一个应用里
 * 书目列表有封面、自己的书架反而没有 —— 看起来就像封面坏了。
 *
 * 三个要点：
 *  ① **占位是天然的**：CoverArt 的 <img> 自带 `onerror="this.remove()"`，图裂了就把自己删掉，
 *     露出底下按书名 hash 生成的色块 + 书名，不会出现灰框或裂图图标。
 *  ② 真图地址用 `item.cover`（加入书架 / 记最近阅读时从 remoteInfo 存下来）。
 *  ③ 角标、删除按钮、勾选圈必须留在封面**内部**（CSS 是按 `.cover` 绝对定位的），
 *     所以这里把 CoverArt 产出的收尾 `</div>` 切开再塞进去，而不是在外面套新容器。 */
function coverBlock(item, inner) {
  const html = CoverArt.blockHtml(item.title || '未命名', item.author || '', item.cover || '');
  const i = html.lastIndexOf('</div>');
  return i < 0 ? html : html.slice(0, i) + inner + html.slice(i);
}

/* 老书封面回填（2026-10-21）—— 同步、零网络。
 *
 * 背景：封面透传是这一轮才接上的，**在此之前加入书架的书没有 cover 字段**，
 * 于是出现「搜索结果里有图、一进书架就没了」的现象（书架只剩生成式色块）。
 * 但这些书的详情页访问过 ⇒ `writeTocCache` 一直把 `coverUrl` 一起写进
 * localStorage 的目录缓存（键 `yuanread.tocCache.v3`，2026-12-03 起带版本），而 `readTocCache` 是**同步**读的。
 * 所以这里直接补，不需要用户删了重加，也不发任何请求。
 *
 * ⚠️ tocCache 有 6 小时 TTL：更早的书补不到，会继续显示生成式封面 ——
 *    重新打开一次详情页、或重新加入书架，就能拿到真图（这是预期降级，不是 bug）。
 * ⚠️ 只返回**真的补到值**的条目，调用方据此决定是否落库，避免每次渲染都产生无谓写入。 */
function backfillCovers() {
  const filled = [];
  const fill = (item, href) => {
    if (!item || item.cover || !href) return;
    let c = null;
    try { c = readTocCache(href); } catch { c = null; }
    if (c && c.coverUrl) { item.cover = c.coverUrl; filled.push(item); }
  };
  for (const b of state.books || []) if (b && b.remote) fill(b, b.sourceUrl);
  for (const it of state.recent || []) if (it && it.kind === 'remote') fill(it, it.sourceUrl);
  return filled;
}

/* 书架视图：搜索过滤 + 排序（2026-10-22）。
 *
 * 🔴 硬规则：**只影响显示顺序，绝不重排 `state.books`**。
 *    `state.books` 的下标同时被批量选择、删除、打开书籍使用，动它就是数据错位
 *    （书源排序上已经踩过这条：动 `state.sources` 会整表 PUT 回写生产）。
 *    所以这里返回 `{b, i}`，卡片上的 `data-book` 始终是**原始下标**。
 *
 * 排序口径：
 *   recent   —— 最近阅读：`progress.updatedAt`，没有就读到的书回落到 `addedAt`
 *   progress —— 已读比例降序（读到一半的排在前面）
 *   title    —— 书名（`localeCompare(...,'zh')` 保证中文按拼音而非码位排）
 * 状态字段 `state.shelfQuery / state.shelfSort` 都是会话级：书架排序是「这次想看什么」，
 * 不像主题那样需要长期记住。 */
/* ── 书架备份：导出 / 导入（2026-10-22） ──
 *
 * 为什么必须有：书源能导出（`exportSources`），但**书架和阅读进度完全不能**。
 * 清一次浏览器数据、换一台设备，攒了几年的书单和进度直接归零。
 * 书源只是配置，书架才是用户资产 —— 这个不对称会直接变成不信任。
 *
 * 导出内容：`books`（剔掉 `localContent` 这类运行期引用）+ `recent`。
 * **不含**离线正文：正文在 IDB 里按 `bookId:下标` 存，体积大且跨设备没有意义，
 * 硬塞进 JSON 会让文件从几十 KB 涨到几十 MB。
 *
 * 导入策略：按 `sourceUrl`（远程书）/ `id`（本地书）判重，**冲突时保留进度更新的那条**
 * —— 不覆盖正在读的书，也不把书架变成两本同名书。成功后回写 books 与 recent。 */
const LIB_KIND='yuanread.library',LIB_VERSION=1;

function setLibHint(text,isErr){
  const el=$('#library-hint');
  if(!el)return;
  el.textContent=text;
  el.style.color=isErr?'#b23b2a':'';
}

function libraryPayload(){
  const books=state.books.map(b=>{const o={...b};delete o.localContent;return o;});
  const recent=(state.recent||[]).map(it=>({...it}));
  return {kind:LIB_KIND,version:LIB_VERSION,exportedAt:Date.now(),books,recent};
}

function exportLibrary(){
  try{
    const data=libraryPayload();
    const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a');
    const d=new Date(),p=n=>String(n).padStart(2,'0');
    a.href=url;
    a.download=`yuanread-书架-${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}.json`;
    document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    setLibHint(`已导出 ${data.books.length} 本书、${data.recent.length} 条阅读记录。`);
  }catch(err){
    setLibHint('导出失败：'+((err&&err.message)||err),true);
  }
}

async function importLibrary(file){
  if(!file)return;
  try{
    const data=JSON.parse(await file.text());
    if(!data||data.kind!==LIB_KIND||!Array.isArray(data.books))throw new Error('这不是源阅的书架备份文件');
    const keyOf=b=>(b&&b.remote&&b.sourceUrl)?('r:'+b.sourceUrl):('l:'+String((b&&b.id)||''));
    const stamp=x=>Number(x&&x.progress&&x.progress.updatedAt)||Number(x&&x.addedAt)||0;
    const idx=new Map(state.books.map((b,i)=>[keyOf(b),i]));
    let added=0,updated=0;
    for(const raw of data.books){
      if(!raw||typeof raw!=='object')continue;
      const b={...raw};delete b.localContent;
      const k=keyOf(b),at=idx.get(k);
      if(at==null){
        state.books.push(b);idx.set(k,state.books.length-1);added++;
      }else if(stamp(b)>stamp(state.books[at])){
        // 保留现有的 id（它可能已被 recent / 本地正文引用），只覆盖内容
        state.books[at]={...state.books[at],...b,id:state.books[at].id};updated++;
      }
    }
    for(const it of (Array.isArray(data.recent)?data.recent:[])){
      if(!it||!it.id)continue;
      const at=state.recent.findIndex(x=>x.id===it.id);
      if(at<0)state.recent.push(it);else state.recent[at]={...state.recent[at],...it};
    }
    state.recent.sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
    await saveBooksQueue();
    for(const it of state.recent)db.putRecent(it).catch(()=>{});
    renderBooks();renderRecent();
    setLibHint(`导入完成：新增 ${added} 本，更新 ${updated} 本。`);
  }catch(err){
    setLibHint('导入失败：'+((err&&err.message)||err),true);
  }
}

/* ── 换源（2026-10-22） ──
 * 解决的真实痛点：某个源缺章/挂了/正文乱码时，原来只能重新搜索、重找书、重定位。
 *
 * 刻意保守的边界（宁可拒绝，也不猜）：
 *  ① 只对远程书开放；本地书没有源可换。
 *  ② 候选必须 **书名与作者都逐字相等**（归一空白后比较）才列出。
 *     同名不同书真实存在，模糊匹配会把人读进另一本书，且往往几十章后才发现 —— 这比"换不了"糟糕得多。
 *  ③ 换源前先把对照显示出来（原 N 章 / 新 M 章 / 定位到第 K 章）；换完把原源存进 `prevSource`，可切回。
 *  ④ 章节定位顺序：「第 N 章」序号 → 标题全等 → 按比例 → 第 1 章。前两种命中才叫"对齐"，
 *     后两种会在提示里明说定位方式，不让用户以为无缝。
 *  ⑤ `readChapters`（已读标记）按同一套映射换算；映射不到的丢弃（不会把已读算到别的章上）。 */
function chOrdinal(title){
  const m=String(title||'').match(/第\s*(\d{1,5})\s*[章节回]/);
  return m?Number(m[1]):0;
}
function mapChapterIndex(oldToc,oldIdx,newToc){
  const oldList=Array.isArray(oldToc)?oldToc:[];
  const newList=Array.isArray(newToc)?newToc:[];
  if(!newList.length)return 0;
  const idx=Math.min(Math.max(Number(oldIdx)||0,0),Math.max(0,oldList.length-1));
  const oldTitle=String((oldList[idx]||{}).title||'').trim();
  const n=chOrdinal(oldTitle);
  if(n>0){
    const hit=newList.findIndex(c=>chOrdinal(c.title)===n);
    if(hit>=0)return hit;
  }
  if(oldTitle){
    const exact=newList.findIndex(c=>String(c.title||'').trim()===oldTitle);
    if(exact>=0)return exact;
  }
  if(oldList.length>1&&newList.length>1){
    const ratio=(idx+0.5)/oldList.length;
    return Math.min(newList.length-1,Math.max(0,Math.round(ratio*newList.length-0.5)));
  }
  return 0;
}
function normName(v){return String(v==null?'':v).replace(/[\s\u3000]+/g,'').toLowerCase();}

/* 2026-10-31：新增可选入参 `bookArg` —— 阅读页要能对自己正在读的那本发起换源，
 * 而阅读页没有「书架选中态」。不传时行为与原来**逐字一致**（走批量管理的选中逻辑）。
 * 传了也要走下面同一套校验，不因为入口不同就放宽。 */
async function openSourceSwitch(bookArg){
  let book=bookArg;
  if(!book){
    const sel=state.shelfSelect instanceof Set?state.shelfSelect:new Set(state.shelfSelect||[]);
    const picked=(state.books||[]).filter(b=>sel.has(b.id));
    if(picked.length!==1){toast('换源请只选中一本书（批量管理里点选一本）',{kind:'error'});return;}
    book=picked[0];
  }
  if(!book.remote||!book.sourceUrl){toast('本地书没有可换的书源。',{kind:'error'});return;}
  if(!String(book.title||'').trim()){toast('这本书没有书名，无法匹配其他源。',{kind:'error'});return;}

  modal('换源：'+htmlEscape(book.title),
    `<p class="hint" id="switch-status">正在搜索其他书源…（多源并发，约需 10~60 秒）</p>
     <label class="field"><span>目标书源（仅列出书名与作者都一致的）</span>
     <select name="pick" id="switch-pick" disabled><option value="">（搜索中）</option></select></label>
     <p class="hint">换源会保留原源进度，可随时切回。</p>`,
    async (d)=>{
      const i=Number(d.pick);
      if(!Number.isInteger(i)||i<0)throw new Error('请选择一个书源');
      await applySourceSwitch(book,i);
    });

  const sources=(state.sources||[]).filter(s=>s.enabled!==false&&s.searchUrl);
  const results=await Promise.all(sources.map(s=>{
    try{return window.searchSingleSource(s,book.title).catch(()=>null);}catch{return Promise.resolve(null);}
  }));
  const cands=[];
  for(const r of results){
    if(!r||!r.ok)continue;
    const url=String((r.source&&r.source.bookSourceUrl)||'');
    if(book.source&&url===String(book.source.bookSourceUrl||''))continue; // 跳过当前源
    for(const bk of (r.books||[])){
      if(normName(bk.title)!==normName(book.title))continue;
      if(normName(bk.author)!==normName(book.author))continue;
      cands.push({source:r.source,href:bk.href,title:bk.title});
      break;
    }
  }
  const pick=$('#switch-pick'),status=$('#switch-status');
  if(!pick||!status)return; // 用户已经关掉弹窗
  if(!cands.length){
    status.textContent='没有找到书名与作者都一致的其他书源。可能这本书只有一个源收录，或作者字段在各源写法不同。';
    return;
  }
  pick.innerHTML=cands.map((c,i)=>`<option value="${i}">${htmlEscape(c.source.bookSourceName||'未命名源')}</option>`).join('');
  pick.disabled=false;
  status.textContent=`找到 ${cands.length} 个候选源。选中后点「保存」，会跳到新源详情页让你确认。`;
  state.switchCands=cands;
}

/* ── 阅读页入口（2026-10-31）────────────────────────────────────────────────
 * 之前换源只有「书架 → 批量管理 → 勾一本」一条路：正读到某章发现源挂了，要先退出阅读、
 * 回书架、进管理模式、勾选、再换 —— 中间四步。这里给阅读页一个直达入口。
 *
 * 前提写死：**这本书必须在书架里**。因为 commitSourceSwitch 改的是 `b.chapters` / `b.progress`，
 * 而「最近阅读」进来或搜索直接开读的书在 books 里没有条目 ⇒ 没有可写的目标。
 * 与其把它悄悄加进书架（用户没同意），不如明确让他先点「加入书架」。 */
function currentReaderBook(){
  const r=state.remoteInfo;
  if(!r||!r.bookUrl)return null;
  const u=String(r.bookUrl);
  return (state.books||[]).find(x=>x.remote&&String(x.sourceUrl||'')===u)||null;
}

/* 「切回原源」：`prevSource` 从 10-22 起就一直在存（source/sourceUrl/chapters/progress 全套），
 * 但**全仓没有任何地方读它** —— 换过去发现新源更差就只能干瞪眼。这里补上入口。
 *
 * 做成**可来回切**：切回时把「当前源」也写进 prevSource，所以再点一次又换回去。
 * 进度直接沿用 prevSource 里那份快照：它记的是**换源前**的 chapterIndex/readChapters，
 * 正好对应旧目录，不需要再算一次映射。 */
async function revertSourceSwitch(){
  const b=currentReaderBook();
  if(!b){toast('这本书不在书架里，无法切回原源。',{kind:'error'});return;}
  const ps=b.prevSource;
  if(!ps){toast('这本书没有可切回的原源（还没换过源）。',{kind:'error'});return;}

  const cur={source:b.source,sourceUrl:b.sourceUrl,chapters:b.chapters,progress:b.progress?{...b.progress}:null,bookTitle:b.title,author:b.author};
  b.source=ps.source;
  b.sourceUrl=ps.sourceUrl;
  b.chapters=Array.isArray(ps.chapters)?ps.chapters:[];
  b.progress=ps.progress?{...ps.progress}:{chapterIndex:0,scrollTop:0,totalSeconds:0,readChapters:[],updatedAt:0,status:'reading'};
  b.prevSource=cur;
  b.newChaptersCount=0;
  await saveBooksQueue();

  const name=(ps.source&&ps.source.bookSourceName)||'原源';
  toast(`已切回「${name}」`,{kind:'success'});
  /* 用 openBook 重开，而不是手改 state.remoteInfo.toc：openBook 会连 flow 一起重建。
   * 手动改 toc 容易漏掉段索引（flow 里存的是旧流的段位置），那类错最难查。 */
  const idx=(state.books||[]).indexOf(b);
  if(idx>=0&&typeof openBook==='function')openBook(idx);
}

/* 选完候选：只记录上下文并跳到新源详情页 —— **真正的替换在详情页二次确认后执行**，
 * 因为只有到了详情页才拿得到新源的完整目录（用来算章节对齐）。 */
async function applySourceSwitch(book,candIdx){
  const cands=state.switchCands||[];
  const c=cands[candIdx];
  if(!c)throw new Error('候选源已失效，请重新换源');
  state.switchCtx={bookId:book.id,cand:c};
  const dlg=$('#modal');if(dlg&&dlg.open)dlg.close();
  await loadBookDetail(c.source,c.href);
  toast('确认新源无误后，点「用这个源替换」',{ms:4000});
}

/* 详情页二次确认后真正替换。
 * 顺序很关键：**先把旧章的映射算完**（用旧 toc），再覆盖 b.chapters —— 否则映射会拿新表算旧下标。 */
async function commitSourceSwitch(){
  const ctx=state.switchCtx;
  if(!ctx){toast('没有待换源的书。',{kind:'error'});return;}
  const b=(state.books||[]).find(x=>x.id===ctx.bookId);
  const r=state.remoteInfo;
  if(!b){toast('这本书已不在书架里。',{kind:'error'});state.switchCtx=null;return;}
  if(!r||!Array.isArray(r.toc)||!r.toc.length){toast('新源没有可用目录，无法换源。',{kind:'error'});return;}

  const oldChapters=Array.isArray(b.chapters)?b.chapters:[];
  const oldIdx=Math.min(Math.max((b.progress&&b.progress.chapterIndex)||0,0),Math.max(0,oldChapters.length-1));
  const newToc=r.toc.map(t=>({title:t.title,href:t.href}));
  const newIdx=mapChapterIndex(oldChapters,oldIdx,newToc);
  const oldRead=Array.isArray(b.progress&&b.progress.readChapters)?b.progress.readChapters:[];
  const newRead=oldRead.map(i=>mapChapterIndex(oldChapters,i,newToc)).filter((v,i,arr)=>arr.indexOf(v)===i);
  const aligned=chOrdinal((oldChapters[oldIdx]||{}).title)===chOrdinal((newToc[newIdx]||{}).title)
    || String((oldChapters[oldIdx]||{}).title||'').trim()===String((newToc[newIdx]||{}).title||'').trim();

  b.prevSource={source:b.source,sourceUrl:b.sourceUrl,chapters:oldChapters,progress:b.progress?{...b.progress}:null,bookTitle:b.title,author:b.author};
  b.source=r.source;
  b.sourceUrl=r.bookUrl;
  b.chapters=newToc;
  b.progress={...(b.progress||{}),chapterIndex:newIdx,readChapters:newRead};
  b.newChaptersCount=0;
  if(r.coverUrl&&!b.cover)b.cover=r.coverUrl;
  await saveBooksQueue();
  state.switchCtx=null;
  renderBooks();
  const srcName=(r.source&&r.source.bookSourceName)||'新源';
  toast(`已换到「${srcName}」：${oldChapters.length} 章 → ${newToc.length} 章，${aligned?'已对齐到':'约定位到'}第 ${newIdx+1} 章`,
    {kind:'success',ms:6000});
}

/* 阅读统计（2026-10-22）。
 * 这些数字一直存在（每本书的 `progress.totalSeconds` / `readChapters` / `chapters`），
 * 但从来没有汇总过 —— 用户看不到「我到底读了多少」。放在设置页，与「书架备份」并列。
 * 口径说明：累计时长 = 各书 `totalSeconds` 之和（由阅读页按停留时间累加）；
 * 「读完」= 已读章节数 ≥ 章节总数；换源后 `readChapters` 会按新表重映射，所以统计跟着换后的表走。 */
function renderReadingStats(){
  const box=$('#stats-body');
  if(!box)return;
  const books=state.books||[];
  let sec=0,readCh=0,done=0;
  for(const b of books){
    const p=(b&&b.progress)||{};
    sec+=Number(p.totalSeconds)||0;
    const readList=Array.isArray(p.readChapters)?p.readChapters:[];
    readCh+=readList.length;
    const total=(b&&Array.isArray(b.chapters))?b.chapters.length:0;
    if(total>0&&readList.length>=total)done++;
  }
  const hh=Math.floor(sec/3600),mm=Math.round((sec%3600)/60);
  const dur=sec>0?(hh>0?`${hh} 小时 ${mm} 分钟`:`${mm} 分钟`):'还没开始读';
  const row=(k,v)=>`<div class="stat-row"><span>${k}</span><b>${v}</b></div>`;
  box.innerHTML=row('累计阅读',dur)
    +row('书架',`${books.length} 本${done?`（读完 ${done} 本）`:''}`)
    +row('已读章节',`${readCh} 章`)
    +row('最近阅读',`${(state.recent||[]).length} 条记录`);
}

function shelfRows(){
  const kw=String(state.shelfQuery||'').trim().toLowerCase();
  const mode=state.shelfSort||'recent';
  let rows=state.books.map((b,i)=>({b,i}));
  if(kw)rows=rows.filter(({b})=>String(b.title||'').toLowerCase().includes(kw)||String(b.author||'').toLowerCase().includes(kw));
  const at=x=>Number(x.b.progress&&x.b.progress.updatedAt)||Number(x.b.addedAt)||0;
  const pct=x=>{const total=(x.b.chapters||[]).length||1;const read=((x.b.progress&&x.b.progress.readChapters)||[]).length;return read/total;};
  if(mode==='title')rows.sort((x,y)=>String(x.b.title||'').localeCompare(String(y.b.title||''),'zh'));
  else if(mode==='progress')rows.sort((x,y)=>pct(y)-pct(x));
  else rows.sort((x,y)=>at(y)-at(x));
  return rows;
}

function renderBooks(){
  if(backfillCovers().length)saveBooksQueue();
  const grid=$('#book-grid');
  if(!grid)return;
  // 数据还没从 IDB 读完 ⇒ 给骨架，而不是让人对着"书架是空的"发呆（2026-10-22）
  if(!state.booksReady){grid.innerHTML=skeletonCards(6);return;}
  const manage=!!state.shelfManage, sel=state.shelfSelect instanceof Set?state.shelfSelect:(state.shelfSelect=new Set());
  const selCount=state.books.filter(b=>sel.has(b.id)).length;
  grid.classList.toggle('managing',manage);
  const bar=$('#shelf-bulkbar'); if(bar)bar.hidden=!manage;
  const cnt=$('#shelf-sel-count'); if(cnt)cnt.textContent=`已选 ${selCount} 本`;
  const allBtn=$('#shelf-select-all');
  if(allBtn)allBtn.textContent=(state.books.length>0&&selCount===state.books.length)?'取消全选':'全选';
  const mgBtn=$('#shelf-manage'); if(mgBtn)mgBtn.textContent=manage?'完成':'批量管理';
  const delSel=$('#shelf-delete-selected');
  if(delSel){delSel.disabled=!selCount;delSel.textContent=selCount?`删除选中(${selCount})`:'删除选中';}
  const rows=shelfRows();
  grid.innerHTML=rows.length?rows.map(({b,i})=>{const p=b.progress,status=p?.readChapters?.length?(p.readChapters.length>=b.chapters.length?'read':'reading'):'unread',upd=b.newChaptersCount>0,badge=upd?`更新 +${b.newChaptersCount}`:(b.localContent?'离线':(status==='read'?'已读':status==='reading'?'阅读中':'')),badgeCls=upd?'update':(b.localContent?'offline':status),sub=status==='unread'?'':`上次读到第 ${p.chapterIndex+1} 章，已读 ${p.readChapters.length}/${b.chapters.length} 章，累计 ${fmtDuration(p.totalSeconds)} · ${relTimeText(p.updatedAt||b.addedAt)}`;const on=sel.has(b.id);return `<article class="book${on?' selected':''}" tabindex="0" role="button" aria-label="《${attr(b.title)}》${attr(b.author||'')}" data-book="${i}" data-book-id="${attr(b.id)}">${coverBlock(b,(badge?`<span class="badge ${badgeCls}">${badge}</span>`:'')+`<button class="book-del" type="button" data-action="del-book" data-book-id="${attr(b.id)}" title="从书架删除" aria-label="从书架删除《${attr(b.title)}》">✕</button><span class="book-check" aria-hidden="true">✓</span>`)}<div class="book-info"><h3>${htmlEscape(b.title)}</h3><p>${htmlEscape(b.author||'未知作者')} · ${b.chapters?.length||0} 章</p>${sub?`<p class="reading-state">${htmlEscape(sub)}</p>`:''}</div></article>`}).join(''):(state.books.length?'<div class="empty">没有匹配的书，换个词试试。</div>':'<div class="empty">书架是空的。<br><button class="ghost" type="button" data-action="goto-search">去搜索找书</button> 或点「+ 添加书籍」导入本地书。</div>');
}
/* ===== 书架删除（单本 ✕ / 批量多选）===== */
// 通用确认弹窗：复用 #modal（与书源/添加书籍同一套 UI），比 window.confirm 更可控（危险按钮配色 + 富文本说明）
function askConfirm(title,body,opts={}){
  return new Promise(resolve=>{
    const dlg=$('#modal'),form=$('#modal-form'),error=$('#modal-error'),saveBtn=$('#modal-save'),cancelBtn=$('#modal-cancel');
    if(!dlg||!form||!saveBtn){resolve(window.confirm(String(title).replace(/<[^>]+>/g,'')));return;}// 兜底：dialog 不可用时退回原生 confirm
    const prevText=saveBtn.textContent,prevCls=saveBtn.className;
    $('#modal-body').innerHTML=`<h2>${title}</h2>${body}`;
    error.textContent='';error.classList.remove('show');
    saveBtn.textContent=opts.okText||'确定';
    saveBtn.className=prevCls+(opts.danger?' danger':'');
    let done=false;
    function finish(v){if(done)return;done=true;dlg.removeEventListener('close',onClose);saveBtn.textContent=prevText;saveBtn.className=prevCls;resolve(v);}
    function onClose(){finish(false);}// ESC / 点击遮罩关闭 → 视为取消
    cancelBtn.onclick=()=>{dlg.close();finish(false);};
    form.onsubmit=e=>{e.preventDefault();finish(true);dlg.close();};
    dlg.addEventListener('close',onClose);
    if(dlg.open)dlg.close();
    dlg.showModal();
  });
}
function setShelfManage(on){state.shelfManage=!!on;if(!on)state.shelfSelect=new Set();renderBooks();}
function shelfToggleSelect(id){if(!id)return;const s=state.shelfSelect instanceof Set?state.shelfSelect:(state.shelfSelect=new Set());if(s.has(id))s.delete(id);else s.add(id);renderBooks();}
function shelfSelectAll(){const s=state.shelfSelect instanceof Set?state.shelfSelect:(state.shelfSelect=new Set());const all=state.books.map(b=>b.id);const allSel=all.length>0&&all.every(id=>s.has(id));state.shelfSelect=allSel?new Set():new Set(all);renderBooks();}
// 删除按 book.id（不是数组下标）：批量删除时下标会随 splice 错位，用 id 过滤天然幂等
async function deleteBooks(ids){
  const want=new Set((Array.isArray(ids)?ids:[ids]).filter(Boolean));
  const targets=state.books.filter(b=>want.has(b.id));
  if(!targets.length){toast('没有可删除的书籍。', { kind: 'error' });return;}
  const label=targets.length<=3?targets.map(b=>`《${b.title}》`).join('、'):`《${targets[0].title}》等 ${targets.length} 本`;
  const ok=await askConfirm('从书架删除',`<p>确定删除 ${htmlEscape(label)}？</p><p class="hint">只移除书架记录、目录快照与阅读进度，不影响书源与站点内容。<b>此操作不可恢复。</b></p>`,{okText:`删除 ${targets.length} 本`,danger:true});
  if(!ok)return;
  const curBook=(state.current&&state.current.book>=0)?state.books[state.current.book]:null;
  if(curBook&&want.has(curBook.id))state.current=null;// 正在读的书被删 → 断开阅读上下文，避免下标错位指向别的书
  const before=state.books.length;
  state.books=state.books.filter(b=>!want.has(b.id));
  const removed=before-state.books.length;
  /* T29：删书要顺带清掉 IDB 里的下载正文（localContent 是独立 store，books 删了它不会跟着走，
   * 不清就会留幽灵数据——书架上看不见、IDB 里却还占着几 MB）。 */
  for(const t of targets){if(t&&t.localContent){try{await deleteLocalContentOf(t.id);}catch{/* best-effort */}}}
  state.shelfSelect=new Set();
  if(!state.books.length)state.shelfManage=false;// 书架清空后自动退出管理模式
  await saveBooksQueue();
  renderBooks();
  await syncRecentInShelf();// 最近阅读里这本书的标记要跟着变（记录本身保留，见 T28）
  console.log(`[书架] 已删除 ${removed} 本`);
  logAct('book','book.delete',label,removed?'ok':'fail',`删除 ${removed} 本，书架剩余 ${state.books.length} 本`);
}
function bookModal(){modal('添加本地书籍',`<label class="field"><span>书名</span><input name="title" required placeholder="例如：示例小说"></label><label class="field"><span>作者</span><input name="author" placeholder="选填"></label><label class="field"><span>章节内容（每章一段；可稍后接入书源）</span><textarea name="content" placeholder="第一章\n正文内容……\n\n第二章\n正文内容……"></textarea></label>`,async d=>{const parts=d.content.split(/\n\s*\n/).filter(Boolean);state.books.push({id:crypto.randomUUID(),addedAt:Date.now(),title:d.title,author:d.author,chapters:parts.map((text,i)=>({title:text.split('\n')[0]||`第 ${i+1} 章`,content:text}))});await saveBooksQueue();renderBooks();logAct('book','book.add',d.title||'未命名书籍','ok',`本地书籍 · ${parts.length} 章`);});}
function modal(title,body,save){$('#modal-body').innerHTML=`<h2>${title}</h2>${body}`;const dlg=$('#modal'),form=$('#modal-form'),error=$('#modal-error');error.textContent='';error.classList.remove('show');$('#modal-cancel').onclick=()=>dlg.close();form.onsubmit=async e=>{e.preventDefault();error.textContent='';error.classList.remove('show');try{const d=Object.fromEntries(new FormData(form));await save(d);dlg.close()}catch(err){error.textContent=err.message||'保存失败，请检查输入内容。';error.classList.add('show')}};dlg.showModal();}
async function openBook(i){console.log('[openBook] index=',i,'book=',state.books[i]);const b=state.books[i];if(!b?.chapters?.length){toast('这本书还没有可阅读的章节。');logAct('book','book.open',b?.title||('#'+i),'fail','没有可阅读的章节');return}logAct('book','book.open',b.title||('#'+i),'ok',`${b.remote?'远程书源':'本地'}，共 ${b.chapters.length} 章，从第 ${(b.progress?.chapterIndex||0)+1} 章续读`);if(b.remote){// 远程型书架书：按书源 + 章节 URL 续读；打开即清除「有更新」徽标
  if(b.newChaptersCount){b.newChaptersCount=0;saveBooksQueue();}
  // 旧版本 bug 可能把章节标题存成 href：打开时若发现非法 href，自动重抓目录修复书架
  const bad=b.chapters.filter(c=>!isValidChapterHref(c.href,b.source)).length;
  console.log('[openBook] 非法 href 数量=',bad,'sourceUrl=',b.sourceUrl);
  if(bad>0){try{const fresh=await fetchBookToc(b.source,b.sourceUrl);console.log('[openBook] 重抓目录结果=',fresh.length,'首章=',fresh[0]);if(fresh.length){b.chapters=fresh;await saveBooksQueue();}}catch(err){console.warn('[openBook] 重抓目录失败:',err.message);/* 重抓失败仍用原数据，loadRemoteChapter 会再兜底 */}}
  state.current=null;state.readerBack='shelf';const start=Math.min(Math.max(b.progress?.chapterIndex||0,0),b.chapters.length-1),toc=b.chapters.map((c,j)=>({title:c.title,href:c.href}));state.remoteInfo={source:b.source,toc,lastTitle:b.chapters[start].title,bookTitle:b.title,bookUrl:b.sourceUrl,author:b.author};/* ⚠️ 换书必须先丢掉上一本的章节流再切页（顺序不能倒）：state.flow 要等 loadRemoteChapter 才重建，
而 showPage('reader') 里会同步调 restoreReaderSpot → flowSync → flowPrevTarget 拿**旧流的段索引**去索引
**新书的目录** —— 越界成 undefined 后读 .title 抛 TypeError，异常从 showPage 冒出去，后面的
flowPendingScroll 与 loadRemoteChapter 一行都不执行（线上 [最近阅读]/[书架] 打开失败即此，见 flowContextKey）。 */
flowReset('remote');flowPendingScroll=Math.max(0,b.progress?.scrollTop||0);closeToc();showPage('reader');console.log('[openBook] 进入阅读 start=',start,'href=',toc[start]?.href,'title=',toc[start]?.title);loadRemoteChapter(state.remoteInfo.source,toc[start].href,toc[start].title);return;}
  /* T29 整本下载的书：正文存在 idb localContent（**不进 books、不进同步载荷**），开书时读回来挂成
 * **不可枚举 getter** —— openLocalChapter 同步读 ch.content 能取到值，而 idb 的 structured clone
 * 与同步载荷的 JSON.stringify 都会跳过不可枚举属性 ⇒ 正文不会被写回 books（否则又会撑爆 8MB 同步上限）。
 * 放在 flowReset/openLocalChapter **之前**：后者要立刻读 ch.content，晚了就渲染成空章。 */
  if(b.localContent){try{attachLocalContent(b,await loadLocalContent(b.id));}catch(err){console.warn('[下载] 正文回填失败:',err&&err.message);}}
  state.remoteInfo=null;state.readerBack='shelf';// 进入本地书阅读：清空远程上下文
  const p=b.progress||{},start=Math.min(Math.max(p.chapterIndex||0,0),b.chapters.length-1),resume=p.chapterIndex===start?Math.max(0,p.scrollTop||0):0;
  state.current={book:i,chapter:start,scrollTop:resume,startAt:Date.now()};flowReset('local');closeToc();showPage('reader');updateShelfBtn();openLocalChapter(start,{restore:resume>0});}
function updateShelfProgress(){const r=state.remoteInfo;if(!r?.bookUrl)return;const b=state.books.find(x=>x.remote&&x.sourceUrl===r.bookUrl);if(!b)return;const at=findTocIndex(r,r.lastHref,r.lastTitle);if(at<0)return;const p=b.progress=b.progress||{chapterIndex:0,scrollTop:0,totalSeconds:0,readChapters:[],updatedAt:0,status:'reading'};p.chapterIndex=at;p.scrollTop=flowScrollInSeg();flowSeenMerge(p);p.status=p.readChapters.length>=b.chapters.length?'read':'reading';p.updatedAt=Date.now();saveBooksQueue();}
/* ═══ T28：最近阅读（自动记录）与书架（主动收藏）分离 ═══
 * 阅读本身不再自动入架——读到哪本只写「最近阅读」；进书架必须由阅读页「加入书架」显式添加。
 * 最近阅读条目自带续读所需的全部上下文（书源快照 + 目录快照 + 位置），因此不依赖书架：
 * 从书架删掉一本书，它的历史记录仍在，只是标记为「不在书架」。
 */
const RECENT_MAX = 30;
let _recentTimer = 0;
function recentEntryOf(){
  const f=state.flow,cur=state.current,r=state.remoteInfo;
  if(cur&&cur.book>=0){
    const b=state.books[cur.book];if(!b)return null;
    return {id:'l:'+b.id,kind:'local',bookId:b.id,title:b.title||'未命名',author:b.author||'',cover:b.cover||'',
      chapterTotal:b.chapters?.length||0,chapterIndex:cur.chapter,
      scrollTop:flowScrollInSeg(),readChapters:[...(b.progress?.readChapters||[])],
      totalSeconds:b.progress?.totalSeconds||0,inShelf:true,updatedAt:Date.now()};
  }
  if(!r?.bookUrl)return null;
  const at=Math.max(0,findTocIndex(r,r.lastHref,r.lastTitle));
  return {id:'r:'+r.bookUrl,kind:'remote',title:r.bookTitle||r.lastTitle||'未命名',author:r.author||'',cover:r.cover||r.coverUrl||'',
    sourceUrl:r.bookUrl,source:r.source,chapters:(r.toc||[]).map(t=>({title:t.title,href:t.href})),
    chapterTotal:(r.toc||[]).length,chapterIndex:at,scrollTop:flowScrollInSeg(),
    readChapters:[...(f?.seen||[])].sort((a,b)=>a-b),
    totalSeconds:0,inShelf:state.books.some(b=>b.remote&&b.sourceUrl===r.bookUrl),updatedAt:Date.now()};
}
async function recentSaveNow(){
  const e=recentEntryOf();if(!e)return;
  const i=state.recent.findIndex(x=>x.id===e.id);
  if(i<0)state.recent.unshift(e);else state.recent[i]={...state.recent[i],...e};
  state.recent.sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
  const dropped=state.recent.splice(RECENT_MAX);
  await db.putRecent(e);
  for(const d of dropped)await db.delRecent(d.id);
  saveReaderSession(e);
  if($('#recent')?.classList.contains('active'))renderRecent();
}
/* 位置变化很频繁，统一 500ms 防抖落库（滚动/换章都走这里）。
 * ⚠️ 回调必须现判「现在还在阅读页吗」：这个定时器可能在读者切走之后才到，那时阅读页是 display:none、
 * 段内没有任何布局，flowScrollInSeg() 算出来是**精确的 0**，一写就把离开时刚记准的位置覆盖掉
 * （实测：第 8 章中部 254px 处切到「最近」，落库 scrollTop=0，再点同一本书续读回到章首）。
 * 离开阅读页那一次由 showPage 在页还可见时同步记过，不需要这个补记。见 flowCanMeasure 的注释。 */
function recentTouch(){clearTimeout(_recentTimer);_recentTimer=setTimeout(()=>{if(!flowCanMeasure())return;recentSaveNow().catch(()=>{});},500);}
// 书架增删后同步最近阅读条目的「在书架」标记：两者数据独立，但标记得跟着变
// （否则从书架删完书，最近阅读还写着「在书架」）
async function syncRecentInShelf(){
  let dirty=false;
  for(const it of state.recent){
    if(it.kind!=='remote')continue;
    const inShelf=state.books.some(b=>b.remote&&b.sourceUrl===it.sourceUrl);
    if(it.inShelf!==inShelf){it.inShelf=inShelf;dirty=true;await db.putRecent(it);}
  }
  if(dirty&&$('#recent')?.classList.contains('active'))renderRecent();
  return dirty;
}
async function recentRemove(id){if(!id)return;state.recent=state.recent.filter(x=>x.id!==id);await db.delRecent(id);renderRecent();logAct('reader','recent.remove','最近阅读','ok','移除一条阅读记录');}
async function recentClear(){const n=state.recent.length;state.recent=[];await db.clearRecent();renderRecent();logAct('reader','recent.clear','最近阅读','ok',`清空 ${n} 条阅读记录`);}
// 会话指针只记「上次在读哪一本」；位置以最近阅读条目为唯一数据源，避免两处各存一份导致不一致
function saveReaderSession(e){state.preferences.readerSession={kind:e.kind,id:e.id,updatedAt:Date.now()};db.put('preferences',state.preferences).catch(()=>{});updateNavReader();}
function renderRecent(){
  // 最近阅读同样补封面（老条目没有 cover）；补到的写回 IDB，刷新后仍在
  const filledRecent=backfillCovers().filter(x=>x&&x.kind==='remote');
  if(filledRecent.length)for(const it of filledRecent)db.putRecent(it).catch(()=>{});
  const grid=$('#recent-list');if(!grid)return;
  if(!state.recent.length){grid.innerHTML='<div class="empty">还没有阅读记录。从「搜索」或「浏览」打开一本书开始读，这里会自动记下读到哪儿。</div>';return;}
  grid.innerHTML=state.recent.map((it,i)=>{
    const at=it.chapterIndex||0,total=it.chapterTotal||0,read=(it.readChapters||[]).length;
    const sub=[`上次读到第 ${at+1} 章`,total?`已读 ${read}/${total} 章`:'',it.inShelf?'在书架':'不在书架',fmtRecentTime(it.updatedAt)].filter(Boolean).join(' · ');
    return `<article class="book" data-recent="${i}" data-recent-id="${attr(it.id)}">${coverBlock(it,`<button class="book-del" type="button" data-action="del-recent" data-recent-id="${attr(it.id)}" title="从最近阅读移除" aria-label="从最近阅读移除《${attr(it.title)}》">✕</button>`)}<div class="book-info"><h3>${htmlEscape(it.title)}</h3><p>${htmlEscape(it.author||'未知作者')} · ${it.kind==='remote'?'书源书':'本地书'}</p><p class="reading-state">${htmlEscape(sub)}</p></div></article>`;
  }).join('');
}
// 从最近阅读续读：远程书用记录里的书源/目录快照重建上下文（书源被改过时优先取当前配置）
async function resumeRecent(i){
  const it=state.recent[i];if(!it)return false;
  if(it.kind==='local'){
    const bi=state.books.findIndex(b=>b.id===it.bookId);
    if(bi<0){toast('这本书已从书架移除，无法继续阅读。', { kind: 'error' });return false;}
    const b=state.books[bi],at=Math.min(Math.max(it.chapterIndex||0,0),Math.max(0,(b.chapters?.length||1)-1));
    state.remoteInfo=null;state.readerBack='recent';
    state.current={book:bi,chapter:at,scrollTop:Math.max(0,it.scrollTop||0),startAt:Date.now()};
    flowReset('local');closeToc();showPage('reader');openLocalChapter(at,{restore:(it.scrollTop||0)>0});
    return true;
  }
  const saved=it.source||{};
  const src=state.sources.find(s=>s.bookSourceUrl===it.sourceUrl)||state.sources.find(s=>s.bookSourceUrl===saved.bookSourceUrl)||saved;
  if(!src?.bookSourceUrl){toast('这本书对应的书源已被删除，无法续读。可到「书源」页重新导入后再试。', { kind: 'error' });return false;}
  const toc=(it.chapters||[]).map(t=>({title:t.title,href:t.href}));
  if(!toc.length){toast('这本书没有可用的目录快照，无法续读。', { kind: 'error' });return false;}
  const at=Math.min(Math.max(it.chapterIndex||0,0),toc.length-1);
  state.current=null;state.readerBack='recent';
  state.remoteInfo={source:src,toc,lastTitle:toc[at].title,lastHref:toc[at].href,bookTitle:it.title,bookUrl:it.sourceUrl,author:it.author||''};
  /* ⚠️ 同上：先丢掉上一本的章节流再切页。这一步顺带清掉 f._spot —— 续读位置改由 flowPendingScroll
   *    （下一行）负责，远程书的跨会话位置本来就只走它，旧锚点对这本书没有意义。 */
  flowReset('remote');
  closeToc();showPage('reader');
  flowPendingScroll=Math.max(0,it.scrollTop||0);
  await loadRemoteChapter(src,toc[at].href,toc[at].title);
  return true;
}
// 阅读页「加入书架」：这是唯一把远程书写入书架的入口（阅读本身不再自动入架）
/* ⚠️ 现在是 async（2026-12-03）：详情页的目录是**按页加载**的，加入书架要落库一份完整目录，
 * 所以先把剩下的页抓完（ensureFullToc）。抓完才快照，否则书架上这本书会永远只有前 60 章。 */
async function addCurrentBookToShelf(){
  const r=state.remoteInfo;
  if(state.current?.book>=0)return{ok:false,msg:'这是一本本地书，内容本来就在书架里。'};
  if(!r?.bookUrl||!r.toc?.length)return{ok:false,msg:'当前没有可加入书架的书籍。'};
  if(state.books.some(b=>b.remote&&b.sourceUrl===r.bookUrl))return{ok:false,msg:'这本书已经在书架里了。'};
  if(r.tocPlan&&window.ensureFullToc){toast('正在补全目录（约十几秒）…');try{await window.ensureFullToc();}catch{/* 抓不全也让它加入，章节数按已抓到的来 */}}
  const at=Math.max(0,findTocIndex(r,r.lastHref,r.lastTitle));
  const title=r.bookTitle||r.lastTitle||'未命名';
  state.books.push({id:crypto.randomUUID(),addedAt:Date.now(),title,author:r.author||'',cover:r.cover||r.coverUrl||'',remote:true,source:r.source,sourceUrl:r.bookUrl,chapters:r.toc.map(t=>({title:t.title,href:t.href})),progress:{chapterIndex:at,scrollTop:flowScrollInSeg(),totalSeconds:0,readChapters:[...(state.flow?.seen||[])].sort((a,b)=>a-b),updatedAt:Date.now(),status:'reading'}});
  saveBooksQueue();renderBooks();updateShelfBtn();syncRecentInShelf().catch(()=>{});recentTouch();
  logAct('book','book.add',title,'ok','从阅读页加入书架');
  return{ok:true,msg:`《${title}》已加入书架。`};
}
function updateShelfBtn(){
  const el=$('#add-to-shelf'),dl=$('#download-book');if(!el)return;
  const cur=state.current,r=state.remoteInfo;
  el.disabled=false;
  // 本地书的内容本来就存在书架里，没有「加入」这回事；没有远程上下文时也不显示
  if((cur&&cur.book>=0)||!r?.bookUrl||!r.toc?.length){el.hidden=true;if(dl)dl.hidden=true;return;}
  const inShelf=state.books.some(b=>b.remote&&b.sourceUrl===r.bookUrl);
  el.hidden=false;el.disabled=inShelf;el.textContent=inShelf?'已在书架':'加入书架';
  el.title=inShelf?'这本书已在书架中':'把这本书加入书架，之后可从书架一键续读';
  // 「下载到本地」（T29）：与「加入书架」同一显隐判据。下载中由 download.js 接管文案，这里保持一致口径不打架。
  if(dl){
    const job=typeof downloadJob==='function'?downloadJob():null;
    const done=state.books.some(b=>b.localContent&&b.sourceUrl===r.bookUrl);
    dl.hidden=false;
    if(job&&job.running){dl.disabled=false;dl.textContent='下载中 '+job.done+'/'+job.total;dl.title='再点一次取消下载';}
    else if(done){dl.disabled=false;dl.textContent='重新下载';dl.title='重新抓取全部章节（已下载的会被覆盖）';}
    else{dl.disabled=false;dl.textContent='下载到本地';dl.title='把这本书的全部章节抓下来存到本地，之后断网也能读';}
  }
}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'renderBooks',{configurable:true,enumerable:true,get:()=>renderBooks,set:v=>{renderBooks=v;}});
/* 书架备份（2026-10-22）：app.js 绑定按钮时要裸名调用，IIFE 必须显式导出。
 * 漏了不会报语法错，而是 bind() 执行到那行抛 ReferenceError ⇒ 后续绑定全断（同 reader.js 的坑）。 */
/* 换源（2026-10-22）：openSourceSwitch 由 app.js 的按钮裸名调用，commitSourceSwitch 由
 * catalog.js 的详情页按钮调用 —— 两者都必须导出（IIFE 漏导 = 运行时 ReferenceError）。 */
/* 章节对齐是纯函数，导出供离线回归直接断言（同 reader.js 的 purifyLine 做法）。 */
Object.defineProperty(window,'mapChapterIndex',{configurable:true,enumerable:true,get:()=>mapChapterIndex,set:v=>{mapChapterIndex=v;}});
Object.defineProperty(window,'chOrdinal',{configurable:true,enumerable:true,get:()=>chOrdinal,set:v=>{chOrdinal=v;}});
Object.defineProperty(window,'openSourceSwitch',{configurable:true,enumerable:true,get:()=>openSourceSwitch,set:v=>{openSourceSwitch=v;}});
Object.defineProperty(window,'commitSourceSwitch',{configurable:true,enumerable:true,get:()=>commitSourceSwitch,set:v=>{commitSourceSwitch=v;}});
Object.defineProperty(window,'renderReadingStats',{configurable:true,enumerable:true,get:()=>renderReadingStats,set:v=>{renderReadingStats=v;}});
Object.defineProperty(window,'exportLibrary',{configurable:true,enumerable:true,get:()=>exportLibrary,set:v=>{exportLibrary=v;}});
Object.defineProperty(window,'importLibrary',{configurable:true,enumerable:true,get:()=>importLibrary,set:v=>{importLibrary=v;}});
Object.defineProperty(window,'askConfirm',{configurable:true,enumerable:true,get:()=>askConfirm,set:v=>{askConfirm=v;}});
Object.defineProperty(window,'setShelfManage',{configurable:true,enumerable:true,get:()=>setShelfManage,set:v=>{setShelfManage=v;}});
Object.defineProperty(window,'shelfToggleSelect',{configurable:true,enumerable:true,get:()=>shelfToggleSelect,set:v=>{shelfToggleSelect=v;}});
Object.defineProperty(window,'shelfSelectAll',{configurable:true,enumerable:true,get:()=>shelfSelectAll,set:v=>{shelfSelectAll=v;}});
Object.defineProperty(window,'deleteBooks',{configurable:true,enumerable:true,get:()=>deleteBooks,set:v=>{deleteBooks=v;}});
Object.defineProperty(window,'updateShelfProgress',{configurable:true,enumerable:true,get:()=>updateShelfProgress,set:v=>{updateShelfProgress=v;}});
Object.defineProperty(window,'recentSaveNow',{configurable:true,enumerable:true,get:()=>recentSaveNow,set:v=>{recentSaveNow=v;}});
Object.defineProperty(window,'recentTouch',{configurable:true,enumerable:true,get:()=>recentTouch,set:v=>{recentTouch=v;}});
Object.defineProperty(window,'recentRemove',{configurable:true,enumerable:true,get:()=>recentRemove,set:v=>{recentRemove=v;}});
Object.defineProperty(window,'recentClear',{configurable:true,enumerable:true,get:()=>recentClear,set:v=>{recentClear=v;}});
Object.defineProperty(window,'renderRecent',{configurable:true,enumerable:true,get:()=>renderRecent,set:v=>{renderRecent=v;}});
Object.defineProperty(window,'resumeRecent',{configurable:true,enumerable:true,get:()=>resumeRecent,set:v=>{resumeRecent=v;}});
Object.defineProperty(window,'addCurrentBookToShelf',{configurable:true,enumerable:true,get:()=>addCurrentBookToShelf,set:v=>{addCurrentBookToShelf=v;}});
Object.defineProperty(window,'updateShelfBtn',{configurable:true,enumerable:true,get:()=>updateShelfBtn,set:v=>{updateShelfBtn=v;}});
Object.defineProperty(window,'saveReaderSpot',{configurable:true,enumerable:true,get:()=>saveReaderSpot,set:v=>{saveReaderSpot=v;}});
Object.defineProperty(window,'restoreReaderSpot',{configurable:true,enumerable:true,get:()=>restoreReaderSpot,set:v=>{restoreReaderSpot=v;}});
Object.defineProperty(window,'modal',{configurable:true,enumerable:true,get:()=>modal,set:v=>{modal=v;}});
Object.defineProperty(window,'bookModal',{configurable:true,enumerable:true,get:()=>bookModal,set:v=>{bookModal=v;}});
Object.defineProperty(window,'openBook',{configurable:true,enumerable:true,get:()=>openBook,set:v=>{openBook=v;}});

/* 阅读页「换源 / 切回」两个按钮由**本模块自己绑**，不放 app.js：
 * 放过去就得把 revertSourceSwitch / currentReaderBook 导出到 window，而 qa-app-modules
 * 按名字钉着对外契约（记忆里那条「别为局部交互给 window 加新名字」）——
 * 为两个按钮扩大它对不上账。这与 sources-panel.js 自绑「从网址导入」是同一种做法。 */
if(typeof document!=='undefined'&&typeof document.getElementById==='function'){
  const swBtn=document.getElementById('reader-switch-source');
  if(swBtn)swBtn.onclick=()=>{
    const b=currentReaderBook();
    if(!b){toast('这本书不在书架里：先在顶部点「加入书架」，再换源。',{kind:'error'});return;}
    Promise.resolve(openSourceSwitch(b)).catch(err=>toast('换源失败：'+((err&&err.message)||err),{kind:'error'}));
  };
  const rvBtn=document.getElementById('reader-revert-source');
  if(rvBtn)rvBtn.onclick=()=>Promise.resolve(revertSourceSwitch()).catch(err=>toast('切回失败：'+((err&&err.message)||err),{kind:'error'}));
}
})();
