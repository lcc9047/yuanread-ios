/* 源阅 · 书源面板：书源列表 / 编辑导入 / 网络策略 / 书源校验
 *
 * 书源是数据不是配置：这里的写操作会同时落 localStorage + IDB + 服务端磁盘文件。
 *
 * 在 index.html 中的加载次序：6 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {

// ===== T20 书源网络策略（是否走代理）：由用户在书源上控制，不再由服务端白名单猜测 =====
// 三态：auto=跟随全局（全局配了代理就走代理）/ on=强制走代理 / off=强制直连；缺省 auto，兼容 true/false 写法。
const PROXY_LABEL = { auto: '跟随全局', on: '🔒 走代理', off: '直连' };
function proxyModeOf(s){const v=s&&s.proxy;if(v==='on'||v===true)return'on';if(v==='off'||v===false)return'off';return'auto';}
function proxyChip(i,s){const m=proxyModeOf(s),next=m==='auto'?'走代理':m==='on'?'直连':'跟随全局',st=m==='on'?'warn':m==='off'?'ok':'idle';return`<button type="button" class="check-chip proxy-chip" data-proxy-cycle="${i}" data-state="${st}" title="网络策略：${PROXY_LABEL[m]}，点击切换为「${next}」">${PROXY_LABEL[m]}</button>`;}
function cycleProxy(i){const s=state.sources[i];if(!s)return;const m=proxyModeOf(s);s.proxy=m==='auto'?'on':m==='on'?'off':'auto';logAct('source','source.proxy',s.bookSourceName||(''+i),'ok',`网络策略改为 ${s.proxy}`);Promise.resolve(saveSources()).then(renderSources);}
function syncProxyField(v){const ta=$('#src-proxy-json');if(!ta)return;try{const o=JSON.parse(ta.value);o.proxy=v;ta.value=JSON.stringify(o,null,2);}catch{}}
/* ---- 书源显示顺序（2026-10-13）----
 * **只读叠加层**：算的是「怎么排」，绝不动 `state.sources` 本身的顺序 —— 改它等于改书源数据，
 * 任何一次 `saveSources()` 都会把新顺序全量 PUT 回写磁盘上的 `data/sources.json`（生产活数据）。
 * 顺序只存 `preferences.sourceOrder`（列 key + 升降序 + 手动时的 URL 序列），渲染时算一遍。
 * 两种设置方式落在同一个偏好上：**点列表上方的列头**（按该列升/降序）或**直接拖动卡片**。 */
const SOURCE_SORT_COLS=[{key:'default',label:'默认顺序'},{key:'name',label:'名称'},{key:'url',label:'地址'},{key:'status',label:'状态'},{key:'cats',label:'分类数'}];
function sourceOrderCfg(){
  const o=(state.preferences&&state.preferences.sourceOrder)||{};
  let key=o.key,desc=!!o.desc;
  /* 兼容同日上午那版「mode 串」：它当天就被换成了 key+desc，但可能已经落进某些浏览器的 preferences
   * （改动前用户已经点过）。不做这个映射，那些浏览器会永远停在默认顺序，而界面上看不出为什么。 */
  if(!key&&typeof o.mode==='string'){
    const legacy={manual:['manual',false],name:['name',false],nameDesc:['name',true],enabled:['status',false]}[o.mode];
    key=legacy?legacy[0]:'default';desc=legacy?legacy[1]:false;
  }
  return {key:key||'default',desc,ids:Array.isArray(o.ids)?o.ids:[]};
}
/* 带**原始下标**返回。卡片上的 data-*（校验/编辑/停用/删除/代理）与 `restoreSourceCheckUI(i)`
 * 全都依赖 `state.sources` 的原始下标 —— 排完序若改写成新下标，点「编辑规则」会改到另一个源，
 * 那是最难查的一类 bug。所以排序只改渲染顺序，下标一律原样带走。 */
function sourceRowsInOrder(){
  const rows=state.sources.map((s,i)=>({s,i})),cfg=sourceOrderCfg();
  const nm=r=>String(r.s.bookSourceName||r.s.name||'');
  // 每列一个取值函数：数值列比差值、文本列比 localeCompare（中文按拼音）
  const COLS={
    name:r=>nm(r),
    url:r=>String(r.s.bookSourceUrl||''),
    status:r=>r.s.enabled===false?1:0,                       // 0=启用 1=停用 ⇒ 升序时启用的在前
    cats:r=>{try{return categoryEntries(r.s).length}catch{return 0}},
  };
  if(cfg.key==='manual'){
    const at=new Map(cfg.ids.map((u,i)=>[u,i])),far=Number.MAX_SAFE_INTEGER;
    rows.sort((a,b)=>(at.has(a.s.bookSourceUrl)?at.get(a.s.bookSourceUrl):far)-(at.has(b.s.bookSourceUrl)?at.get(b.s.bookSourceUrl):far));
  }else if(COLS[cfg.key]){
    const f=COLS[cfg.key];
    rows.sort((a,b)=>{const x=f(a),y=f(b),c=(typeof x==='number')?x-y:String(x).localeCompare(String(y),'zh-Hans-CN');return cfg.desc?-c:c;});
  }
  return rows;
}
/** 点列头：同一列再点一次切升降序，第三次回到默认顺序（与常见表格的心智一致）。 */
function setSourceSortCol(key){
  const cfg=sourceOrderCfg();
  const next=(key==='default'||cfg.key!==key)?{key,desc:false}:(!cfg.desc?{key,desc:true}:{key:'default',desc:false});
  updatePrefs({sourceOrder:{key:next.key,desc:next.desc,ids:cfg.ids}}).then(()=>renderSources()).catch(()=>{});
}
/** 列头栏：当前排的是哪一列、朝哪个方向，必须看得见 —— 否则用户不知道列表为什么是这个顺序。 */
function renderSourceSortBar(){
  const bar=$('#source-sort-bar');if(!bar)return;
  const cfg=sourceOrderCfg();
  bar.innerHTML=SOURCE_SORT_COLS.map(c=>{
    const on=c.key!=='default'&&cfg.key===c.key;
    return `<button type="button" class="sort-col${on?' active':''}" data-sort-col="${c.key}" aria-pressed="${on?'true':'false'}" title="按「${c.label}」排序，再点一次反向">${c.label}${on?(cfg.desc?' ↓':' ↑'):''}</button>`;
  }).join('');
}
/** 拖动落定：把 `fromRaw`（原始下标）插到「摘掉它之后」的第 toPos 位，写进 preferences（不碰 state.sources）。 */
function applySourceDrag(fromRaw,toPos){
  const cur=sourceRowsInOrder().map(r=>r.i),at=cur.indexOf(fromRaw);
  if(at<0)return;
  const moved=cur.splice(at,1)[0];
  cur.splice(Math.max(0,Math.min(toPos,cur.length)),0,moved);
  // 存 URL 序列而不是下标：书源被增删后下标会错位，URL 不会
  updatePrefs({sourceOrder:{key:'manual',desc:false,ids:cur.map(i=>state.sources[i]&&state.sources[i].bookSourceUrl).filter(Boolean)}}).then(()=>renderSources()).catch(()=>{});
}
/* 通用拖动排序（书源与分类共用，后者由 explore.js 调用）。
 * ⚠️ 用 pointer 事件而不是 HTML5 drag-and-drop：后者在 Android WebView 里基本不可用，而拖动正是
 *    本次需求的核心交互 —— 不能只在桌面能用。
 * ⚠️ 事件挂在**容器**上做委托，不给每个条目绑：条目随渲染反复重建，逐个绑会留下失效监听。
 * 交互：按住条目移动超过 8px → 条目跟手 + 出现一条插入位置提示线 → 松手落定。
 *    条目内部的按钮/链接不触发拖动（否则点「校验」会变成拖动）。
 * `axis`='xy' 用于网格布局（分类条会换行），'y' 用于单列布局。 */
function enableDragSort(container,itemSelector,onDrop,axis){
  if(!container)return;
  let drag=null,hint=null,swallow=false;
  const items=()=>[...container.querySelectorAll(itemSelector)];
  /* 命中测试：被拖走的那个条目要**排除**在外 —— 它已经跟着手指移开了，拿它的 rect 去比会算错位置。
   * 于是 toPos 的语义是「摘掉它之后那串里的插入位」，applyXxxDrag 也按这个语义处理，两边一致。 */
  const hitPos=(list,y,x,skip)=>{
    let pos=list.length;
    for(const n of list){
      if(n===skip)continue;
      const r=n.getBoundingClientRect();
      if(y<r.top){pos=list.indexOf(n);break;}
      if(y<=r.bottom){pos=(axis==='xy'&&x>=r.left+r.width/2)?list.indexOf(n)+1:list.indexOf(n);break;}
    }
    return pos;
  };
  const finish=(commit)=>{
    if(!drag)return;
    const d=drag;drag=null;
    if(hint){hint.remove();hint=null;}
    container.classList.remove('dragsorting');
    d.el.classList.remove('dragging');d.el.style.transform='';
    if(commit&&d.active&&typeof d.pos==='number'){
      /* 拖动结束时浏览器还会**补发一次 click**（pointerdown+pointerup 落在同一元素上）——
       * 分类条的条目按下、拖动、松手后会顺带「点开那个分类」。这里吞掉紧跟着的那一次 click。 */
      swallow=true;setTimeout(()=>{swallow=false;},0);
      onDrop(d.idx,d.pos);
    }
  };
  // 捕获阶段拦截：app.js 的列表委托都在冒泡阶段，捕获期 stopPropagation 正好挡在它们之前
  container.addEventListener('click',e=>{if(swallow){e.stopPropagation();e.preventDefault();}},true);
  container.addEventListener('pointerdown',e=>{
    if(e.button!==0)return;
    const el=e.target.closest(itemSelector);if(!el)return;
    /* 条目**内部**的按钮/链接不触发拖动（否则点「校验」会变成拖动）；但条目本身就是按钮时要能拖
     * —— 分类条的每一项就是一个 `<button data-category>`。所以判据是「交互元素是条目的后代」，
     * 而不是「目标本身是交互元素」（后者会把分类条整体判死，表现为「分类拖不动」）。 */
    const it=e.target.closest('button,a,input,select,label');
    if(it&&it!==el&&el.contains(it))return;
    drag={el,idx:items().indexOf(el),x:e.clientX,y:e.clientY,active:false,pos:undefined,pid:e.pointerId};
  });
  container.addEventListener('pointermove',e=>{
    if(!drag||e.pointerId!==drag.pid)return;
    if(!drag.active){
      if(Math.abs(e.clientY-drag.y)+Math.abs(e.clientX-drag.x)<8)return;
      drag.active=true;drag.el.classList.add('dragging');container.classList.add('dragsorting');
      hint=document.createElement('div');hint.className='drop-hint';container.insertBefore(hint,drag.el);
    }
    e.preventDefault();
    drag.el.style.transform=`translateY(${e.clientY-drag.y}px)`;
    const list=items();
    drag.pos=hitPos(list,e.clientY,e.clientX,drag.el);
    const ref=list[drag.pos]||null;
    if(ref!==hint&&ref!==hint.nextSibling)container.insertBefore(hint,ref);
  },{passive:false});
  window.addEventListener('pointerup',e=>{if(drag&&e.pointerId===drag.pid)finish(true);});
  window.addEventListener('pointercancel',e=>{if(drag&&e.pointerId===drag.pid)finish(false);});
}
/* ── 批量处理（2026-10-29）─────────────────────────────────────────────────
 * 选中态用 **bookSourceUrl** 做键，不用下标：列表可按名称/地址/状态/分类数重排，
 * 下标会随排序与删除变化 ⇒ 用下标会在「选完再排序」时选错条目。
 * 状态放在模块内的 Set（不进 state、不持久化）：批量处理是一次性操作，关页面就该清空。
 * ⚠️ 勾选框用原生 input ⇒ enableDragSort 的起点判据 closest('button,a,input,select,label')
 *    天然豁免，不需要给拖动打补丁。 */
const pickedSources=new Set();

function renderBulkBar(){
  const bar=document.getElementById('source-bulk');
  if(!bar)return;
  /* 选中项可能已被别处删掉（单条删除/导入覆盖）⇒ 每次渲染顺手剔除，
   * 否则会出现「已选 3 项、实际只剩 1 条」这种对不上账的状态。 */
  const alive=new Set(state.sources.map(s=>s.bookSourceUrl));
  for(const u of [...pickedSources]) if(!alive.has(u)) pickedSources.delete(u);
  const n=pickedSources.size, total=state.sources.length;
  bar.hidden=false;
  if(!n){
    bar.innerHTML=`<span class="bulk-count">批量处理 · 勾选左侧方框后出现批量操作</span>`
      +`<span class="grow"></span><button class="small" data-bulk="all">全选（${total}）</button>`;
    return;
  }
  bar.innerHTML=`<span class="bulk-count">已选 <b>${n}</b> / ${total} 项</span>`
    +`<button class="small" data-bulk="all">全选</button>`
    +`<button class="small" data-bulk="invert">反选</button>`
    +`<button class="small" data-bulk="none">清除</button>`
    +`<span class="grow"></span>`
    +`<button class="small" data-bulk="enable">批量启用</button>`
    +`<button class="small" data-bulk="disable">批量停用</button>`
    +`<button class="small" data-bulk="export">导出选中</button>`
    +`<button class="small danger" data-bulk="delete">删除选中</button>`;
}

async function bulkAction(kind){
  if(kind==='all'){state.sources.forEach(s=>pickedSources.add(s.bookSourceUrl));renderSources();return;}
  if(kind==='none'){pickedSources.clear();renderSources();return;}
  if(kind==='invert'){state.sources.forEach(s=>{const u=s.bookSourceUrl;if(pickedSources.has(u))pickedSources.delete(u);else pickedSources.add(u);});renderSources();return;}
  const targets=state.sources.filter(s=>pickedSources.has(s.bookSourceUrl));
  if(!targets.length){toast('没有选中任何书源。');return;}
  if(kind==='enable'||kind==='disable'){
    const on=kind==='enable';
    for(const s of targets)s.enabled=on;
    await saveSources();renderSources();
    logAct('source','source.bulk',on?'enable':'disable','ok',`批量${on?'启用':'停用'} ${targets.length} 个书源`);
    toast(`已${on?'启用':'停用'} ${targets.length} 个书源`);
    return;
  }
  if(kind==='export'){
    const blob=new Blob([JSON.stringify(targets,null,2)],{type:'application/json'});
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);
    a.download='sources-picked-'+new Date().toISOString().slice(0,10)+'.json';
    a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);
    toast(`已导出 ${targets.length} 个书源`);
    return;
  }
  if(kind==='delete'){
    /* 不可撤销，必须确认；且**只删本地**（书源只存本地，不影响服务端那份）。 */
    if(!confirm(`确定删除选中的 ${targets.length} 个书源？只影响本机，删了要重新导入。`))return;
    const del=new Set(targets.map(s=>s.bookSourceUrl));
    state.sources=state.sources.filter(s=>!del.has(s.bookSourceUrl));
    pickedSources.clear();
    await saveSources();renderSources();
    logAct('source','source.bulk','delete','ok',`批量删除 ${del.size} 个书源`);
    toast(`已删除 ${del.size} 个书源`);
  }
}

/* 勾选走 change 委托：app.js 在 #source-list 上只监听 click 且按 data-* 精确匹配，
 * checkbox 的 click 不命中任何一项 ⇒ 两套委托互不干扰。 */
if(typeof document!=='undefined'&&typeof document.getElementById==='function'&&document.getElementById('source-list')){
  document.getElementById('source-list').addEventListener('change',e=>{
    const cb=e.target.closest('input[data-pick-src]');
    if(!cb)return;
    const url=cb.dataset.pickSrc;
    if(cb.checked)pickedSources.add(url);else pickedSources.delete(url);
    const card=cb.closest('.source');
    if(card)card.classList.toggle('picked',cb.checked);
    renderBulkBar();
  });
  const bulkEl=document.getElementById('source-bulk');
  if(bulkEl)bulkEl.addEventListener('click',e=>{
    const btn=e.target.closest('[data-bulk]');
    if(btn)bulkAction(btn.dataset.bulk);
  });
}

function renderSources(){/* 分类信息：与「未配置搜索」同一行的写法（2026-09-18）。判据取 browse 页真正用的那份
 * （`categoryEntries`），所以卡片说「36 个分类」就等于浏览页下拉选它时能点出 36 个。
 * ⚠️ 写成 renderSources 内部的局部函数，**不新增页面全局** —— 新增全局要同步重生成
 *    eslint.globals.json（globals-check 是硬闸门），而这里没有复用价值。 */
const catText=(s)=>{const n=categoryEntries(s).length;return n?n+' 个分类':'未配置分类'};
renderSourceSortBar();
$('#source-list').innerHTML=sourceRowsInOrder().map(({s,i})=>{const disabled=s.enabled===false;return`<article class="source${disabled?' disabled':''}${pickedSources.has(s.bookSourceUrl)?' picked':''}" data-source-idx="${i}"><input type="checkbox" class="pick" data-pick-src="${attr(s.bookSourceUrl||'')}"${pickedSources.has(s.bookSourceUrl)?' checked':''} title="选中以批量处理"><i class="source-dot"></i><div><h3>${htmlEscape(s.bookSourceName||s.name)}${disabled?'<span class="check-chip" data-state="warn" style="margin-left:6px">已停用</span>':''}${proxyChip(i,s)}<span class="check-chip idle" id="source-check-chip-${i}" data-state="idle">未校验</span></h3><p>${htmlEscape(s.bookSourceUrl||'未设置书源地址')} · ${htmlEscape(s.searchUrl||'未配置搜索')} · ${catText(s)}</p><div class="check-report" id="source-report-${i}" hidden></div></div><button class="small" data-check-source="${i}">校验</button><button class="small" data-edit-source="${i}">编辑规则</button>${disabled?`<button class="small" data-enable-source="${i}">启用</button>`:''}<button class="small" data-del-source="${i}">删除</button>}</article>`}).join('');state.sources.forEach((s,i)=>restoreSourceCheckUI(i));/* 拖动只挂一次：renderSources 会被反复调用，每调一次都挂一串监听会越积越多 */
if(!renderSources._dragBound){renderSources._dragBound=true;enableDragSort($('#source-list'),'.source',(fromIdx,toPos)=>{const rows=sourceRowsInOrder();if(rows[fromIdx])applySourceDrag(rows[fromIdx].i,toPos);},'y');}
renderBrowseSources();renderBulkBar();}
function sourceModal(i){const s=i===undefined?sampleSource:state.sources[i];const cur=proxyModeOf(s);const proxyOpts=[['auto','跟随全局（全局配了代理就走代理）'],['on','强制走代理'],['off','强制直连（不走代理）']].map(([v,t])=>`<option value="${v}"${cur===v?' selected':''}>${t}</option>`).join('');modal('导入或编辑书源规则',`<label class="field"><span>网络策略（是否走代理）</span><select name="sourceProxy" id="src-proxy-sel" onchange="syncProxyField(this.value)">${proxyOpts}</select></label><label class="field"><span>书源 JSON</span><textarea name="sourceJson" id="src-proxy-json" required spellcheck="false">${attr(JSON.stringify(s,null,2))}</textarea></label><p class="hint">支持搜索、详情、目录、正文规则，以及 CSS / XPath / JSONPath / 正则和 URL 请求参数。为保护设备安全，书源中的 JavaScript 与 WebView 自动化不会在前端执行。站点反爬（Cloudflare）时可在 JSON 顶部加 <code>header</code> 字段携带浏览器令牌：<code>"header":{"User-Agent":"你的浏览器UA","Cookie":"cf_clearance=…; 其他cookie=…"}</code>。先打开书源站完成验证，再从 DevTools→应用→Cookie 复制值填入（建议一并填 User-Agent，CF 校验令牌与 UA/IP 匹配）。本源<b>网络策略（是否走代理）</b>由你在上方下拉里选定，等价于 JSON 里的 <code>"proxy"</code> 字段，也可在书源列表点标签循环切换：<b>auto</b> 跟随全局代理（默认）；<b>on</b> 强制走代理（适合需翻墙才能访问的站）；<b>off</b> 强制直连（适合国内可直连站，免代理加速）。保存后抓取链路即时生效，浏览器渲染链路自动按新名单重建。</p>`,async d=>{let item;try{item=JSON.parse(d.sourceJson)}catch{toast('JSON 格式无效，请检查逗号、引号与括号。');throw new Error('invalid json')}if(!item.bookSourceUrl||!item.bookSourceName)throw new Error('缺少书源 URL 或名称');item.proxy=d.sourceProxy||'auto';if(i===undefined)state.sources.push(item);else state.sources[i]=item;await saveSources();renderSources();logAct('source',i===undefined?'source.add':'source.edit',item.bookSourceName||item.bookSourceUrl,'ok',`${i===undefined?'新增':'更新'}书源规则，网络策略 ${item.proxy}，共 ${state.sources.length} 个`)});}
/* 导入的三条入口（文件 / 粘贴 / 从网址）**共用这一段**。
 * 校验与合并只有这一份：三处各写一遍的话，「缺少书源名称或地址」这种判据迟早会分叉，
 * 而它们最终都会调 saveSources() 写同一份数据。
 * @returns {{total:number, added:number}}
 */
async function importSourcesFromText(text,label){const parsed=JSON.parse(text);const incoming=(Array.isArray(parsed)?parsed:[parsed]).map(normalizeSource);if(!incoming.length||incoming.some(x=>!x.bookSourceUrl||!x.bookSourceName))throw new Error('缺少书源名称或书源地址。');let added=0;for(const source of incoming){const at=state.sources.findIndex(s=>s.bookSourceUrl===source.bookSourceUrl);if(at>=0)state.sources[at]=source;else{state.sources.push(source);added++}}/* 导入到真实书源后，顺手去掉默认模板（与 init() 里同一条规矩）：模板只在「一条源都没有」时当占位，留着会让列表永远多出一条点不动的假源。 */
if(state.sources.length>1)state.sources=state.sources.filter(s=>s.bookSourceUrl!=='https://example.com');
await saveSources();renderSources();logAct('source','source.import',label,'ok',`导入 ${incoming.length} 个书源，新增 ${added} 个`);return{total:incoming.length,added};}
async function importSourceFile(event){const input=event.target,file=input.files?.[0];input.value='';if(!file)return;try{const r=await importSourcesFromText(await file.text(),file.name);toast(`已导入 ${r.total} 个书源${r.added?`，其中新增 ${r.added} 个`:'，已更新已有书源'}`)}catch(err){logAct('source','source.import',file.name,'fail',err.message||'JSON 解析失败');toast(`导入失败：${err.message||'请选择有效的 JSON 文件。'}`)}}

/* ── 从网址导入 ────────────────────────────────────────────────────────────
 * 用途：书源 JSON 放在**服务器或 CDN** 上（一份 sources.json，或一条订阅地址），
 * 用户填地址即可导入，不必先下载成文件再走文件选择器。
 *
 * 两道取数通道按顺序试：
 *   ① **浏览器直连** —— 目的站允许跨源时最省事，也不经过我们任何服务；
 *   ② **当前出口**（`READER_PROXY`，默认是本机中继 127.0.0.1:7899；只有用户显式
 *      选了 server 才是 `/api/fetch`）—— 补上跨域头才能读响应。被拒时把原话显示出来，
 *      不把它吞成一句「导入失败」（否则用户永远不知道是出口不通还是地址写错）。
 * 两条都不通时明确给出下一步（「先下载成文件再导入」），而不是让「导入失败」背所有锅。
 */
/* 「用户只填服务器地址」是常态（形如 https://lcc1107.ltd），但站点根路径回的是 HTML 首页。
 * 故按**候选链**依次试：原样 → {origin}/api/sources → {origin}/sources.json（仅在原地址无路径时）。
 * 判据是**内容像不像书源 JSON**，不是状态码 —— 静态托管常把 404 也回 200 + HTML 壳。 */
function sourceUrlCandidates(raw){
  const out=[];
  const push=u=>{ if(u&&!out.includes(u)) out.push(u); };
  push(raw);
  let u=null; try{ u=new URL(raw); }catch{ return out; }
  const path=u.pathname.replace(/\/+$/,'');
  if(!path||path==='/'){ push(u.origin+'/api/sources'); push(u.origin+'/sources.json'); }
  else if(!/\.json$/i.test(path)){ push(u.origin+path+'/api/sources'); }
  return out;
}
function looksLikeSources(txt){
  const t=String(txt||'').trim();
  if(!t||!/^[\[{]/.test(t))return false;      // 以 JSON 起始开头，直接挡住 HTML 壳
  try{
    const o=JSON.parse(t), arr=Array.isArray(o)?o:[o];
    return arr.some(x=>x&&typeof x==='object'&&(x.bookSourceUrl||x.bookSourceName));
  }catch{ return false; }
}
async function fetchSourceText(url){
  const cands=sourceUrlCandidates(url), tried=[];
  for(const cand of cands){
    let answered=false;
    try{
      const res=await fetch(cand,{signal:AbortSignal.timeout(15000)});
      answered=true;
      if(res.ok){const t=await res.text();if(looksLikeSources(t))return t;tried.push(`${cand} → 不是书源 JSON`);}
      else tried.push(`${cand} → HTTP ${res.status}`);
    }catch(err){tried.push(`${cand} → ${(err&&err.message)||'网络错误'}`);}
    /* 只有**没拿到响应**（跨源被拦/连不上）才改走服务端代理 —— 拿到了但内容不对，代理也救不了，
     * 多试一轮只是白白多付一次往返。 */
    if(!answered&&window.READER_PROXY){
      try{
        const res=await fetch(window.READER_PROXY+encodeURIComponent(cand),{signal:AbortSignal.timeout(30000)});
        if(res.ok){const t=await res.text();if(looksLikeSources(t))return t;tried.push(`${cand}（经服务端）→ 不是书源 JSON`);}
        else{const detail=(await res.text()).slice(0,120).trim();tried.push(`${cand}（经服务端）→ HTTP ${res.status}${detail?`（${detail}）`:''}`);}
      }catch(err){tried.push(`${cand}（经服务端）→ ${(err&&err.message)||'失败'}`);}
    }
  }
  throw new Error(`取不到书源 JSON，依次试过：\n${tried.join('\n')}\n可先把它下载成文件，再用「导入 JSON」。`);
}
/* ── 「我的分发」开关（GET /api/distribute）───────────────────────────────
 * 客户端只用它一个字段 `enabled`：管理员暂停分发时，导入入口给出明确提示并拒绝。
 * ⚠️ 2026-10-29 按用户要求**去掉了弹窗里的「管理员维护的书源」选择区** —— 导入框回归
 *    单一地址输入框。服务端仍保留分发地址配置（维护页可改），只是不再在客户端渲染；
 *    第三方地址导入从始至终不受该策略影响。
 * 拿不到策略时（纯静态部署 / 老服务端 / 网络错）返回 null，客户端退回旧行为 ——
 * 绝不能因为服务端没有这个接口就把功能锁死。 */
async function resolveDistribute(){
  try{
    const res=await fetch('/api/distribute',{signal:AbortSignal.timeout(8000),headers:{Accept:'application/json'}});
    if(!res.ok)return null;
    const d=await res.json();
    return d&&d.ok!==false?d:null;
  }catch{return null}
}
async function importSourceFromUrl(){
  const dist=await resolveDistribute();
  /* 关的是「我这份分发」，不是「导入功能」：暂停后用户仍可手填第三方地址。 */
  if(dist&&dist.enabled===false){
    toast('管理员已暂停书源分发：暂时不能从服务器地址导入。可以手动添加，或导入本地 JSON 文件。');
    return;
  }
  modal('从网址导入书源',`<label class="field"><span>书源 JSON 地址</span><input name="url" id="src-url" type="url" placeholder="https://example.com/sources.json" required spellcheck="false"></label><p class="hint"><b>只填服务器地址就行</b>（如 <code>https://example.com</code>）—— 会自动依次尝试 <code>/api/sources</code> 与 <code>/sources.json</code>；也可直接填 CDN 上某份 <code>.json</code> 的完整地址。取回后走与「导入 JSON」<b>完全相同</b>的校验与合并（同书源地址的按新内容覆盖，其余追加），并写入<b>本机</b>书源，不上传服务器。地址打不开时会自动改走本机服务代理，失败原因逐条列出。</p>`,async d=>{
    const url=String(d.url||'').trim();
    if(!/^https?:\/\//i.test(url))throw new Error('地址要以 http:// 或 https:// 开头。');
    const text=await fetchSourceText(url);
    const r=await importSourcesFromText(text,url);
    toast(`已导入 ${r.total} 个书源${r.added?`，其中新增 ${r.added} 个`:'，已更新已有书源'}`);
  });
  /* 通用 modal 的确认键文案是「保存」，这里是导入场景。 */
  const submit=document.getElementById('modal-save');if(submit)submit.textContent='导入';
}
/* 按钮绑定放在**本模块**而不是 app.js 的 bind()：那份「跨模块调用」的对外契约
 * 由 qa-app-modules.js 按 48 个名字钉着，为一条局部交互去扩大它对不上账。
 *
 * ⚠️ 必须做存在性判断：本模块也会被测试在**最小桩环境**里加载（qa-l1-caps-probe.js
 * 只给 window/document 的几个方法、连 $ 都没有）。缺 getElementById 时直接调会让
 * 整份源码「加载即抛」，连带把「能力推导器可用」也判红 —— 那是判据失灵，不是产品问题。
 * 真实页面里脚本在 body 末尾加载，此刻按钮已在 DOM 里。 */
if(typeof document!=='undefined'&&typeof document.getElementById==='function'){const b=document.getElementById('import-source-url');if(b)b.onclick=importSourceFromUrl;}
/* ===== 增量功能：T09 书源校验 ===== */
// 校验设计：①「站点连通」直连书源首页（纯 GET，走服务端 30s GET 缓存，不占 webview 渲染队列）；
// ②连通正常且书架有该书源的书时，自动取最近阅读的一本做「详情目录→正文」规则深测（与真实阅读同一条解析链路）；
// ③校验不触发搜索——snxsw/yswhub 搜索有 20~30s 站点级限流，自动校验打搜索会误伤用户真实搜索。结果存 localStorage 跨刷新显示。
const SOURCE_CHECK_LS='yuanread.sourceCheck';const sourceCheckInflight=new Map();

/* ===== T21 L1 静态能力预检（批 3）=====
 * 从规则**文本**静态推导所需能力 ID，再与**本端**能力清单比对，缺失即报。纯字符串运算：
 * 零网络、零引擎调用 —— 比站点连通更便宜，因此置于校验流程的 steps[0]。
 *
 * 为什么必须按端比对：两端能力清单是**各自手写**的两份（网页端 engine-caps.json / 安卓 EngineCaps.kt），
 * 且**故意不对称** —— 网页端有 XPath 实现（`xpath-value: true`），安卓端 jsoup 无 XPath（false）。
 * 故同一份规则在两端的 L1 结论可以不同：安卓报缺失、网页端不报（改由 L3 出运行时告警）。
 *
 * ⚠️ 刻意**不调 SourceEngine**：引擎告警（getDebug().warnings）是「规则跑了但引擎说了问题」的
 * L3 证据，若预检顺手跑一遍引擎会污染它，且会让「离线」名不副实。
 */
const CAP_APPLY_LIST=new Set(['bookList','chapterList']);
// 规则字段 → 应用位（`-value` / `-list`）。只列真实经过规则引擎的字段，与各 Loader 取用面一致。
const CAP_SCAN_FIELDS=['bookList','name','author','bookUrl','coverUrl','kind','intro','lastChapter','tocUrl','wordCount','chapterList','chapterName','chapterUrl','nextTocUrl','tocPageNextCss','content','title','nextContentUrl'];
const CAP_GROUPS=['ruleSearch','ruleExplore','ruleBookInfo','ruleToc','ruleContent'];
let _capsAll=null;
function loadCapsAll(){if(_capsAll)return _capsAll;try{_capsAll=(typeof YREngineCaps!=='undefined'&&YREngineCaps&&YREngineCaps.ALL)?YREngineCaps.ALL:null;}catch{_capsAll=null;}return _capsAll;}
// 推导单段主规则的能力 ID。判定顺序与 parser-engine.js 的 extractPrimary/listSingle 派分点**严格一致**，
// 防「引擎改了原语前缀、预检不跟」⇒ 拿到「预检说没问题、引擎跑不了」的假绿。
function capsOfSegment(seg,suffix){const s=String(seg||'').trim();if(!s)return[];if(s.startsWith('<b64>'))return['b64'];if(s.startsWith('$'))return['jsonpath-'+suffix];if(s.startsWith('//')||s.startsWith('@XPath:'))return['xpath-'+suffix];if(s.startsWith(':'))return['regex-'+suffix];if(s.startsWith('@css:'))return['css-chain'];return['field-seg','index-grammar'];}
// 推导单条规则：剥离净化段（##…##）与连接符后逐段推导 —— 它们的内部允许出现 `|`、`#`，直接扫会误判。
function capsOfRule(rule,apply){if(!rule)return[];const E=(typeof SourceEngine!=='undefined'&&SourceEngine)?SourceEngine:null;const suffix=apply==='list'?'list':'value';const out=new Set();const body=String(rule).trim();const P=(E&&E.parseClean)?E.parseClean:null;const S=(E&&E.splitConnectors)?E.splitConnectors:null;let segs=[body];try{const pc=(P?P(body):null)||{};const b2=pc.primary||body;if(S)segs=S(b2).parts||[body];}catch{segs=[body];}for(const part of segs){let p=String(part).trim();try{const pc2=(P?P(p):null)||{};p=pc2.primary||p;}catch{}for(const id of capsOfSegment(p,suffix))out.add(id);}return[...out];}
// 全源预检：返回 {ok, missing:[], hit:[]}
function probeCapsOffline(source){const caps=loadCapsAll();if(!caps)return{ok:true,missing:[],hit:[],unavailable:true};const isSupported=id=>{const c=caps.find(x=>x.id===id);return c?c.supported!==false:false;};const hit=new Set(),missing=new Set();
for(const g of CAP_GROUPS){const grp=source[g];if(!grp||typeof grp!=='object')continue;for(const f of CAP_SCAN_FIELDS){const rule=grp[f];if(!rule||typeof rule!=='string')continue;const apply=CAP_APPLY_LIST.has(f)?'list':'extract';for(const id of capsOfRule(rule,apply)){hit.add(id);if(!isSupported(id))missing.add(id);}}}
return{ok:missing.size===0,missing:[...missing],hit:[...hit]};}
function describeMissingCaps(missing){if(!missing.length)return'';const head=missing.slice(0,2).join('、');return missing.length>2?`缺能力：${head} 等 ${missing.length} 项`:`缺能力：${head}`;}
// ⓪ 离线档：不联网也能说「这条规则你这端跑不了」
function probeCaps(source){try{const r=probeCapsOffline(source);if(r.unavailable)return{ok:true,name:'规则能力预检',detail:'跳过：本端能力清单未加载'};if(r.ok)return{ok:true,name:'规则能力预检',detail:`离线通过（用到：${r.hit.length?r.hit.join('、'):'未声明规则'}）`};return{ok:false,name:'规则能力预检',detail:`${describeMissingCaps(r.missing)}（本端不支持，该字段将为空）`,missingCaps:r.missing};}catch(err){return{ok:false,name:'规则能力预检',detail:`预检执行失败：${err?.message||err}`};}}

function readSourceChecks(){try{return JSON.parse(localStorage.getItem(SOURCE_CHECK_LS)||'{}')}catch{return{}}}
function writeSourceChecks(v){try{localStorage.setItem(SOURCE_CHECK_LS,JSON.stringify(v))}catch{}}
function seedBookFor(source){let srcHost='';try{srcHost=new URL(source.bookSourceUrl).host}catch{return null}const hostOf=u=>{try{return new URL(u).host}catch{return''}};const list=(state.books||[]).filter(b=>b.remote&&b.sourceUrl&&b.chapters?.length&&(hostOf(b.sourceUrl)===srcHost||hostOf(b.source?.bookSourceUrl||'')===srcHost));if(!list.length)return null;return list.sort((a,b)=>(b.progress?.updatedAt||b.addedAt||0)-(a.progress?.updatedAt||a.addedAt||0))[0];}
async function probeBase(source){const t0=performance.now();try{const resp=await cap(SourceEngine.request(source.bookSourceUrl,source.bookSourceUrl,{}),25000,'连通测试');const ms=Math.round(performance.now()-t0);return{ok:true,name:'站点连通',detail:`首页可达，${ms}ms${resp.finalUrl&&resp.finalUrl!==source.bookSourceUrl?'，跳转 '+resp.finalUrl.slice(0,60):''}`};}catch(err){const ms=Math.round(performance.now()-t0),m=String(err?.message||''),code=(m.match(/请求失败：(\d+)/)||[])[1]||'',cf={521:'源站宕机',522:'源站宕机/超时',523:'源站不可达',525:'SSL 握手失败',403:'站点反爬拦截'}[code];return{ok:false,name:'站点连通',detail:`${cf?`HTTP ${code}（${cf}）`:`${friendlyErr(m)}`} · ${ms}ms`};}}
async function probeToc(source,seed){const t0=performance.now();try{const toc=await cap(fetchBookToc(source,seed.sourceUrl),50000,'目录解析');const ms=Math.round(performance.now()-t0);if(!toc.length)return{ok:false,name:'详情页·目录解析',detail:`解析到 0 章（${ms}ms）：详情页结构变了或反爬，重进该书确认`};return{ok:true,name:'详情页·目录解析',detail:`解析 ${toc.length} 章，${ms}ms，首章「${(toc[0].title||'').slice(0,18)}」`,first:toc[0]};}catch(err){const ms=Math.round(performance.now()-t0);return{ok:false,name:'详情页·目录解析',detail:`${friendlyErr(err.message)} · ${ms}ms`};}}
async function probeContent(source,first){if(!first?.href)return{ok:false,name:'正文页·内容解析',detail:'目录未给出章节链接，跳过'};const t0=performance.now();try{const r=await cap(fetchRemoteContent(source,first.href),50000,'正文解析');const ms=Math.round(performance.now()-t0),chars=(r.content||'').replace(/<[^>]+>/g,'').length;return{ok:chars>80,name:'正文页·内容解析',detail:`提取正文 ${chars} 字，${ms}ms${r.nextUrl?'，可翻下一章':''}`};}catch(err){const ms=Math.round(performance.now()-t0);return{ok:false,name:'正文页·内容解析',detail:`${friendlyErr(err.message)} · ${ms}ms`};}}
async function runSourceCheck(source){const url=source?.bookSourceUrl;if(!url)return null;if(sourceCheckInflight.has(url))return sourceCheckInflight.get(url);const p=(async()=>{/* ⓪ 离线档置于最前（比站点连通更便宜）：先回答「这条规则你这端跑不了」 */const checks=[probeCaps(source),await probeBase(source)];const base=checks[1];if(base.ok){const seed=seedBookFor(source);if(seed){const t=await probeToc(source,seed);checks.push(t);checks.push(t.ok?await probeContent(source,t.first):{ok:false,name:'正文页·内容解析',detail:'目录解析失败，跳过正文测试'});}else checks.push({ok:true,name:'规则深测（目录/正文）',detail:'跳过：书架里没有该书源的书，读一本之后可以深测'});}else checks.push({ok:false,name:'规则深测（目录/正文）',detail:'跳过：站点不可达'});return{at:Date.now(),ok:checks.every(c=>c.ok),checks,url};})();sourceCheckInflight.set(url,p);try{return await p}finally{sourceCheckInflight.delete(url)}}
function renderSourceReport(i,res){const chip=$('#source-check-chip-'+i),report=$('#source-report-'+i);if(!chip||!report)return;if(!res){chip.textContent='未校验';chip.dataset.state='idle';chip.title='';report.hidden=true;report.innerHTML='';return;}const baseFail=res.checks.some(c=>!c.ok&&c.name==='站点连通'),passN=res.checks.filter(c=>c.ok).length;
// 缺能力优先于「失效」（与安卓 CheckChip 同口径）：它带因果，且不会诱导用户无效重试。
const miss=(res.checks.find(c=>!c.ok&&c.missingCaps&&c.missingCaps.length)||{}).missingCaps||[];
chip.dataset.state=res.ok?'ok':(miss.length?'bad':(baseFail?'bad':'warn'));
chip.textContent=res.ok?'✓ 正常':(miss.length?`✗ ${describeMissingCaps(miss)}`:(baseFail?'✗ 失效':'△ 部分异常'));
chip.title=miss.length?`缺少引擎能力：${miss.join('、')}`:'';
report.hidden=false;report.innerHTML=`<div class="check-head"><span>上次校验 ${hhmm(res.at)}，${res.checks.length} 项，${passN} 项通过</span></div>${res.checks.map(c=>`<div class="check-row ${c.ok?'ok':'bad'}"><b>${c.ok?'✓':'✗'} ${htmlEscape(c.name)}</b><span>${htmlEscape(c.detail)}</span></div>`).join('')}`;}
function setSourceRunning(i){const chip=$('#source-check-chip-'+i),report=$('#source-report-'+i);if(!chip)return;chip.dataset.state='running';chip.textContent='校验中…';if(report){report.hidden=false;report.innerHTML='<div class="check-head"><span>正在校验（连通 → 目录 → 正文，慢的话半分钟）</span></div>';}}
/* 前端 catch 不得静默吞异常（批 3）——与安卓端姿态对齐。
 * 安卓侧 `SourceCheck.probe*` 的每个 catch 都产出 `Step(false, …, friendlyErr(e))`，用户能看见；
 * 而这里原先 `catch{}` 把异常丢掉，界面只显示「校验失败」四个字，**真因不可见**。
 * 网页端没有「引擎告警面板」这种载体，故统一把原因写进 chip 的 title（悬停可见）+ console，
 * 并在报告区留一行文字 —— 既不新增 UI 元素，也不再静默。 */
function checkErrText(err){const m=String(err?.message||err||'未知错误');try{return typeof friendlyErr==='function'?friendlyErr(m):m;}catch{return m;}}
async function runCardCheck(i){const s=state.sources[i];if(!s?.bookSourceUrl)return;setSourceRunning(i);try{const res=await runSourceCheck(s);if(res){const all=readSourceChecks();all[res.url]=res;writeSourceChecks(all);renderSourceReport(i,res);}}catch(err){const why=checkErrText(err);const chip=$('#source-check-chip-'+i);if(chip){chip.textContent='校验失败';chip.dataset.state='bad';chip.title='校验中断：'+why;}const report=$('#source-report-'+i);if(report){report.hidden=false;report.innerHTML=`<div class="check-head"><span>校验中断：${htmlEscape(why)}</span></div>`;}console.warn('[源阅] 书源校验中断：',s.bookSourceUrl,err);}}
async function checkAllSources(){const st=$('#source-check-status');const list=[];for(let i=0;i<state.sources.length;i++){const s=state.sources[i];if(s.bookSourceUrl&&s.bookSourceUrl!=='https://example.com')list.push({s,i});}if(!list.length){if(st){st.hidden=false;st.textContent='没有可校验的书源。';}return;}if(st){st.hidden=false;st.textContent=`正在校验 ${list.length} 个书源（顺序执行，避免同一时间打爆站点）…`;}let interrupted=0;for(let k=0;k<list.length;k++){const {s,i}=list[k];setSourceRunning(i);try{const res=await runSourceCheck(s);if(res){const all=readSourceChecks();all[res.url]=res;writeSourceChecks(all);renderSourceReport(i,res);}}catch(err){/* 单源失败继续下一源 —— 但不静默：逐源写进报告区并计数 */interrupted++;const why=checkErrText(err);const chip=$('#source-check-chip-'+i);if(chip){chip.textContent='校验失败';chip.dataset.state='bad';chip.title='校验中断：'+why;}const report=$('#source-report-'+i);if(report){report.hidden=false;report.innerHTML=`<div class="check-head"><span>校验中断：${htmlEscape(why)}</span></div>`;}console.warn('[源阅] 书源校验中断：',s.bookSourceUrl,err);}if(k<list.length-1)await new Promise(r=>setTimeout(r,1200));}if(st){const all=readSourceChecks(),items=list.map(x=>all[x.s.bookSourceUrl]).filter(Boolean),okN=items.filter(x=>x.ok).length;const tail=interrupted?`，${interrupted} 个校验中断（见各书源详情）`:'';st.textContent=items.length-okN?`校验完成：${okN} 个可用，${items.length-okN} 个异常${tail}。`:`校验完成：全部 ${okN} 个书源可用${tail}。`;logAct('source','source.check',`${list.length} 个书源`,'ok',`${okN} 可用 / ${items.length-okN} 异常 / ${interrupted} 中断`);}}
function restoreSourceCheckUI(i){const all=readSourceChecks(),s=state.sources[i];renderSourceReport(i,(s&&all[s.bookSourceUrl])||null);}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'proxyModeOf',{configurable:true,enumerable:true,get:()=>proxyModeOf,set:v=>{proxyModeOf=v;}});
Object.defineProperty(window,'cycleProxy',{configurable:true,enumerable:true,get:()=>cycleProxy,set:v=>{cycleProxy=v;}});
Object.defineProperty(window,'renderSources',{configurable:true,enumerable:true,get:()=>renderSources,set:v=>{renderSources=v;}});
/* 书源排序（2026-10-13）：`sourceRowsInOrder` 被 explore.js 的 renderBrowseSources 用（它排在本文件之前，
 * 只能运行期取），`setSourceSortCol` 被 app.js 的列头委托用，`enableDragSort` 被 explore.js 的分类条用。 */
Object.defineProperty(window,'sourceRowsInOrder',{configurable:true,enumerable:true,get:()=>sourceRowsInOrder,set:v=>{sourceRowsInOrder=v;}});
Object.defineProperty(window,'setSourceSortCol',{configurable:true,enumerable:true,get:()=>setSourceSortCol,set:v=>{setSourceSortCol=v;}});
Object.defineProperty(window,'enableDragSort',{configurable:true,enumerable:true,get:()=>enableDragSort,set:v=>{enableDragSort=v;}});
Object.defineProperty(window,'sourceModal',{configurable:true,enumerable:true,get:()=>sourceModal,set:v=>{sourceModal=v;}});
Object.defineProperty(window,'importSourceFile',{configurable:true,enumerable:true,get:()=>importSourceFile,set:v=>{importSourceFile=v;}});
Object.defineProperty(window,'sourceCheckInflight',{configurable:true,enumerable:true,get:()=>sourceCheckInflight});
Object.defineProperty(window,'probeBase',{configurable:true,enumerable:true,get:()=>probeBase,set:v=>{probeBase=v;}});
Object.defineProperty(window,'probeCaps',{configurable:true,enumerable:true,get:()=>probeCaps,set:v=>{probeCaps=v;}});
Object.defineProperty(window,'probeCapsOffline',{configurable:true,enumerable:true,get:()=>probeCapsOffline,set:v=>{probeCapsOffline=v;}});
Object.defineProperty(window,'capsOfRule',{configurable:true,enumerable:true,get:()=>capsOfRule,set:v=>{capsOfRule=v;}});
Object.defineProperty(window,'describeMissingCaps',{configurable:true,enumerable:true,get:()=>describeMissingCaps,set:v=>{describeMissingCaps=v;}});
Object.defineProperty(window,'runCardCheck',{configurable:true,enumerable:true,get:()=>runCardCheck,set:v=>{runCardCheck=v;}});
Object.defineProperty(window,'checkAllSources',{configurable:true,enumerable:true,get:()=>checkAllSources,set:v=>{checkAllSources=v;}});
})();
