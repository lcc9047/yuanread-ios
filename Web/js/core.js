/* 源阅 · 核心层：全局状态 + 持久化门面 + 微工具
 *
 * 唯一持有 state / 本地持久化（IDB 优先、localStorage 兜底）与跨模块共用的极小工具。
其余模块一律不直接碰 idb / localStorage，只经这里。
 *
 * 在 index.html 中的加载次序：1 / 10（依赖层在前，装配层最后）。
 * 本文件由「按职责拆分 app.js」重构而来，代码逐字保留自原文件，只做搬迁与封装，
 * 未改写任何实现 —— 重构前后以 17 套 / 647 项回归基准 + 真机 E2E 验证行为等价。
 *
 * ⚠️ 末尾的对外契约（Object.defineProperty + getter/setter）只暴露「跨模块调用」与
 *    「测试 / 其它脚本 / index.html 引用」的名字，其余保持模块私有。
 *    往这里加名字前先问：能不能只在本模块内解决？
 */

(function () {
const $ = s => document.querySelector(s);
const state = { books: [], sources: [], preferences: { fontSize: 19, fontFamily: '', lineHeight: 1.9, theme: 'paper', paragraphSpacing: 1.35, t2sEnabled: false, exploreView: 'grid', seamless: true, purify: { enabled: true, rules: [] },
  /* 书源/分类的显示顺序（2026-10-13）：**只读叠加层**，绝不改 state.sources 本身的顺序 ——
   * 那等于改书源数据，任何一次 saveSources() 都会把新顺序全量 PUT 回写磁盘上的
   * data/sources.json（生产活数据）。顺序只存这里，渲染时算一遍。
   * sourceOrder.key = default | manual | name | url | status | cats（点列头选列），desc 是升降序；
   *   manual 时 ids 是拖动/调整后的 URL 序列。
   * categoryOrder.byUrl 按书源 URL 分别记分类顺序（各源的分类清单不一样），value 是分类名数组。 */
  sourceOrder: { key: 'default', desc: false, ids: [] }, categoryOrder: { mode: 'default', byUrl: {} } }, current: null, remoteInfo: null, readerBack: 'shelf', detailFrom: 'browse', chapterCache: { store: new Map(), max: 8, ttl: 10 * 60 * 1000, maxPersist: 100, ttlPersist: 30 * 24 * 3600 * 1000 }, searchPage: {}, explore: { books: [], page: 1, source: null, category: null }, recent: [], shelfManage: false, shelfSelect: new Set(), contentDirty: false, flow: null };
const sampleSource = { bookSourceUrl: 'https://example.com', bookSourceName: '通用 CSS 书源模板', bookSourceType: 0, enabled: true, proxy: 'auto', searchUrl: '/search?q={{key}}&page={{page}}', ruleSearch: { bookList: '@css:.search-result', name: '@css:.title@text', author: '@css:.author@text', bookUrl: '@css:a@href' }, ruleBookInfo: { name: '@css:h1@text', author: '@css:.author@text', tocUrl: '@css:.catalog-link@href' }, ruleToc: { chapterList: '@css:.chapter-list a', chapterName: 'text', chapterUrl: 'href' }, ruleContent: { content: '@css:.chapter-content@text', nextContentUrl: '' } };
// 同步通知：书架/阅读历史一变就告诉 sync.js「有本地改动，排一次推送」。书源与偏好不在同步范围，不通知。sync.js 未加载或未登录时静默忽略。
function syncNote(){try{if(window.YRSync)window.YRSync.markDirty();}catch{}}
const db = { async get(k){ if(k==='books'){const v=await idb.getAll('books'); if(v&&v.length)return v.slice().sort((a,b)=>(a.addedAt||0)-(b.addedAt||0)); return readLS('books')||readLS('books-backup');} if(k==='sources'){const v=await idb.getAll('sources'); if(v&&v.length)return v; return readLS('sources')||readLS('sources-backup');} if(k==='preferences'){const rec=await idb.get('preferences','main'); if(rec&&rec.value)return rec.value; return readLS('preferences');} return null; }, async put(k,v){ if(k==='books'){const arr=Array.isArray(v)?v:[]; const ok=await idb.putAll('books',arr); writeLS('books-backup',arr); if(ok)dropLS('books'); else writeLS('books',arr); syncNote(); return;} if(k==='sources'){const arr=Array.isArray(v)?v:[]; const ok=await idb.putAll('sources',arr); /* 备份永不删：IDB 被浏览器清理后，这里和 saveSources 写的 backup 是唯一还能救回来的副本 */ writeLS('sources-backup',arr); if(ok)dropLS('sources'); else writeLS('sources',arr); return;} if(k==='preferences'){const ok=await idb.put('preferences',{key:'main',value:v||{}}); if(!ok)writeLS('preferences',v||{}); return;} }, async getCache(href){return idb.get('chapterCache',href);}, async putCache(entry){return idb.put('chapterCache',entry);}, async getRecent(){const v=await idb.getAll('recent'); if(v&&v.length)return v.slice().sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)); return readLS('recent')||[];}, async putRecent(item){const ok=await idb.put('recent',item); if(!ok){const arr=readLS('recent')||[]; const i=arr.findIndex(x=>x.id===item.id); if(i<0)arr.push(item); else arr[i]=item; writeLS('recent',arr);} syncNote(); return ok;}, async delRecent(id){const ok=await idb.delete('recent',id); const arr=readLS('recent')||[]; writeLS('recent',arr.filter(x=>x.id!==id)); syncNote(); return ok;}, async clearRecent(){await idb.clear('recent'); writeLS('recent',[]); syncNote();} };
function readLS(k){try{return JSON.parse(localStorage.getItem('yuanread.'+k)||'null');}catch{return null;}}
function writeLS(k,v){try{localStorage.setItem('yuanread.'+k,JSON.stringify(v));}catch{/* 隐私模式等场景静默降级 */}}
/* IDB 写入成功后清掉 localStorage 兜底快照（2026-10-13 修「删不掉，一刷新又回来」）。
 * db.get 的回落判据是「IDB 里的集合非空」，于是 IDB 里合法的**空集合**与「IDB 不可用」被混为一谈：
 * 把书架删空 / 把书源删光之后刷新，就会回落到这份**从未被清理**的陈旧快照，书全回来了（已实测复现）。
 * 清掉它以后，读到空集合时回落链的终点是 null，与「从没存过」同义。
 * ⚠️ 只在 IDB 写成功时清：IDB 不可用（隐私模式）时那份快照正是唯一兜底，动不得。 */
function dropLS(k){try{localStorage.removeItem('yuanread.'+k);}catch{/* 与 writeLS 同样静默降级 */}}
// 书架写入串行化：防止多个并发 putAll('books') 互相覆盖（如 updateShelfProgress 与「加入书架」同时触发）。
let _booksWriteQueue = Promise.resolve();
function saveBooksQueue(){ _booksWriteQueue = _booksWriteQueue.then(() => db.put('books', state.books)); return _booksWriteQueue; }
// 启动加固：给可能挂起的异步操作加超时保护，超时返回 fallback，保证 init 永不卡死
const withTimeout = (p, ms = 5000, fallback = null) => Promise.race([p, new Promise(r => setTimeout(() => r(fallback), ms))]);
// T24 后台控制：① 运行参数读取（后台「常用参数控制」可调，admin-core.js 未加载时退回内置默认值，保证可独立运行）
function cfgNum(key,def){try{return (typeof YRConfig!=='undefined')?YRConfig.num(key,def):def;}catch{return def;}}
function cfgBool(key,def){try{return (typeof YRConfig!=='undefined')?YRConfig.bool(key,def):def;}catch{return def;}}
// ② 操作日志埋点：转发给 admin-core.js 提供的全局 logOp()（再落到 admin-ui.js 的 window.OpLog）。
// 刻意不叫 logOp —— 同名 function 声明会覆盖同名全局函数，转发会变成自我递归。
function logAct(cat,action,target,result,detail,weight){try{if(typeof window!=='undefined'&&window.logOp)window.logOp(cat,action,target,result,detail,weight);}catch{}}
function normalizeSource(s){if(s.bookSourceName)return s;return {...sampleSource,bookSourceName:s.name||'未命名书源',bookSourceUrl:s.origin||'',searchUrl:s.searchUrl||'',ruleToc:{...sampleSource.ruleToc,chapterList:s.toc||sampleSource.ruleToc.chapterList},ruleContent:{...sampleSource.ruleContent,content:s.content||sampleSource.ruleContent.content}}}
function extractRule(raw,rule,fallback=''){if(!rule)return fallback;try{const v=SourceEngine.extract(raw,rule);let s=Array.isArray(v)?v[0]:v;s=(s==null)?fallback:String(s).trim();return s||fallback;}catch{return fallback;}}
function extractRuleOr(raw,rule){if(!rule)return'';for(const part of String(rule).split('||')){const v=extractRule(raw,part);if(v)return v;}return'';}
async function saveSources(){writeLS('sources',state.sources);writeLS('sources-backup',state.sources);await idb.putAll('sources',state.sources);queueFetchAllowHosts();}// 书源**只存本地**（2026-10-26 用户定调：不放入服务器）：写 localStorage + IDB（按 bookSourceUrl 键幂等整体替换）即可，**不再 PUT /api/sources** —— 客户端是唯一真源，服务端不得反向覆盖，也不会被匿名 PUT 清空
/* ---- /api/fetch 白名单自动维护（2026-12-03）--------------------------------
 * 书源存在客户端，服务端的 data/sources.json 里没有它们，于是服务端白名单不含新域名 ——
 * 用户新加一条源，点分类就是 `403 目标域名 xxx 不在本地代理白名单中`。
 * 修法：保存书源后把「本机书源声明的域名」报给 `PUT /api/fetch-hosts`。
 *   · 只报**域名**（`YRSourceHosts.hostsOf`，与服务端 hostsOfSource 逐条对拍过），
 *     规则、Cookie、User-Agent 一概不出浏览器；
 *   · 服务端只增不减、逐条过内网闸门，并立刻重算白名单，无需重启；
 *   · 失败**静默**（离线、被墙、服务端未部署本接口都不该打断保存书源）；
 *   · 防抖 400ms + 指纹去重：编辑书源时 saveSources() 会被连续调用好几次。 */
let _allowHostsTimer=0,_allowHostsFp='';
function collectSourceHosts(){const set=new Set(),api=window.YRSourceHosts;try{for(const s of (api?state.sources||[]:[]))for(const h of api.hostsOf(s))set.add(h);}catch{}return[...set].sort();}
function queueFetchAllowHosts(){clearTimeout(_allowHostsTimer);_allowHostsTimer=setTimeout(pushFetchAllowHosts,400);}
function pushFetchAllowHosts(){const hosts=collectSourceHosts();const fp=hosts.join('\n');if(!hosts.length||fp===_allowHostsFp)return;const prev=_allowHostsFp;_allowHostsFp=fp;fetch('/api/fetch-hosts',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({hosts})}).then(r=>{if(!r.ok)_allowHostsFp=prev;return r.ok?r.json():null;}).then(d=>{if(d&&d.added)console.info('[白名单] 已自动加入 '+d.added+' 个域名（共 '+d.total+'）');}).catch(()=>{_allowHostsFp=prev;});}
function exportSources(){const blob=new Blob([JSON.stringify(state.sources,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=`yuanread-sources-${new Date().toISOString().slice(0,10)}.json`;document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);logAct('source','source.export',`${state.sources.length} 个书源`,'ok','导出为 JSON 文件');}
function fmtDuration(s=0){const m=Math.round(s/60);if(!m)return'0 分钟';return m<60?`${m} 分钟`:`${Math.floor(m/60)} 小时 ${m%60} 分钟`}
function cap(p,ms,label){return Promise.race([p,new Promise((_,rej)=>setTimeout(()=>rej(new Error(label+(ms>=1000?`（超时 ${Math.round(ms/1000)}s）`:'（超时）'))),ms))]);}
function hhmm(ts){try{return new Date(ts).toTimeString().slice(0,5)}catch{return''}}
function fmtRecentTime(ts){if(!ts)return '';const d=Date.now()-ts;if(d<60e3)return '刚刚';if(d<3600e3)return Math.floor(d/60e3)+' 分钟前';if(d<86400e3)return Math.floor(d/3600e3)+' 小时前';if(d<7*86400e3)return Math.floor(d/86400e3)+' 天前';const t=new Date(ts);return `${t.getMonth()+1} 月 ${t.getDate()} 日`;}
function htmlEscape(v=''){return String(v).replace(/[&<>]/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[x]))}function attr(v=''){return htmlEscape(v).replace(/"/g,'&quot;')}

/* ---- 对外契约（与拆分前的全局同名同义）----
 * 用访问器（getter/setter）而不是 Object.assign(window, {...}) 快照，理由是实测出来的两条：
 *   ① 快照会「冻住」模块内被重新赋值的绑定。例如 search.js 的 let _searchRendered 在中途被换成
 *      新数组，而 window 上的那份永远是初始的 [] —— 装配层 bind() 拿到旧数组去重画，表现为
 *      「点了搜索页码，结果整片消失」（qa-search-pager.js 实测命中）。
 *   ② 快照只是一份拷贝，外部改写（基准里包一层 window.flowRender 做跳页探针）拦不住模块内部的
 *      真实调用；getter/setter 让外部改写真正落到模块内的绑定上（qa-seamless.js 依赖这一点）。
 * function / let / var 带 setter（可被外部替换，如探针）；const 只给 getter（赋值会像拆分前一样失败）。 */
Object.defineProperty(window,'$',{configurable:true,enumerable:true,get:()=>$});
Object.defineProperty(window,'state',{configurable:true,enumerable:true,get:()=>state});
Object.defineProperty(window,'sampleSource',{configurable:true,enumerable:true,get:()=>sampleSource});
Object.defineProperty(window,'db',{configurable:true,enumerable:true,get:()=>db});
Object.defineProperty(window,'readLS',{configurable:true,enumerable:true,get:()=>readLS,set:v=>{readLS=v;}});
Object.defineProperty(window,'writeLS',{configurable:true,enumerable:true,get:()=>writeLS,set:v=>{writeLS=v;}});
Object.defineProperty(window,'saveBooksQueue',{configurable:true,enumerable:true,get:()=>saveBooksQueue,set:v=>{saveBooksQueue=v;}});
Object.defineProperty(window,'withTimeout',{configurable:true,enumerable:true,get:()=>withTimeout});
Object.defineProperty(window,'cfgNum',{configurable:true,enumerable:true,get:()=>cfgNum,set:v=>{cfgNum=v;}});
Object.defineProperty(window,'cfgBool',{configurable:true,enumerable:true,get:()=>cfgBool,set:v=>{cfgBool=v;}});
Object.defineProperty(window,'logAct',{configurable:true,enumerable:true,get:()=>logAct,set:v=>{logAct=v;}});
Object.defineProperty(window,'normalizeSource',{configurable:true,enumerable:true,get:()=>normalizeSource,set:v=>{normalizeSource=v;}});
Object.defineProperty(window,'extractRule',{configurable:true,enumerable:true,get:()=>extractRule,set:v=>{extractRule=v;}});
Object.defineProperty(window,'extractRuleOr',{configurable:true,enumerable:true,get:()=>extractRuleOr,set:v=>{extractRuleOr=v;}});
Object.defineProperty(window,'saveSources',{configurable:true,enumerable:true,get:()=>saveSources,set:v=>{saveSources=v;}});
Object.defineProperty(window,'exportSources',{configurable:true,enumerable:true,get:()=>exportSources,set:v=>{exportSources=v;}});
Object.defineProperty(window,'htmlEscape',{configurable:true,enumerable:true,get:()=>htmlEscape,set:v=>{htmlEscape=v;}});
Object.defineProperty(window,'attr',{configurable:true,enumerable:true,get:()=>attr,set:v=>{attr=v;}});
Object.defineProperty(window,'fmtDuration',{configurable:true,enumerable:true,get:()=>fmtDuration,set:v=>{fmtDuration=v;}});
Object.defineProperty(window,'cap',{configurable:true,enumerable:true,get:()=>cap,set:v=>{cap=v;}});
Object.defineProperty(window,'hhmm',{configurable:true,enumerable:true,get:()=>hhmm,set:v=>{hhmm=v;}});
Object.defineProperty(window,'fmtRecentTime',{configurable:true,enumerable:true,get:()=>fmtRecentTime,set:v=>{fmtRecentTime=v;}});
})();
