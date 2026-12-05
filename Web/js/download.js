/* download.js — 源阅 · 整本下载：把「正在阅读的远程书」逐章抓下来，写成一本书架里的「本地书」
 *
 * 需求：详情/阅读页点「下载」→ 章节正文存到本地 → 在阅读器里打开（断网也能读）。
 *
 * ══ 数据模型（正文设备本地、不进同步载荷）══
 *   books 里的该书条目：{id, addedAt, title, author, sourceUrl, sourceName,
 *                        localContent:true, downloadedAt, chapters:[{title}]}
 *     ↑ 只留元数据与章节标题 ⇒ 同步载荷极小。
 *     为什么不能把正文内联进 books：实测每章正文 HTML ≈ 7.2KB（三章抽样 6807/7585/7725B），
 *     一本 1358 章 ≈ 9.5MB；而 books 在同步集合里（src/services/sync.js 的 COLLECTIONS），
 *     `/api/sync` 载荷上限 SYNC_MAX_BYTES 默认只有 8MB ⇒ 内联会打爆同步。
 *   正文落在 idb `localContent` store（v4 新增）：key=`${bookId}:${下标}`。
 *
 * ══ 为什么 flow.js / core.js 一行都不用改 ══
 *   openLocalChapter() 是**同步**读 `ch.content`；而 saveBooksQueue()（在 §0 禁改的 core.js 里）
 *   与同步载荷都会把 book 序列化出去。所以正文被挂成**不可枚举 getter**：
 *     · 读得到：ch.content 取值时走 getter ✅
 *     · 写不回：原生 structured clone（idb.putAll）与 JSON.stringify **都跳过不可枚举属性** ✅
 *   挂载点放在 shelf.js 的 openBook()（**本来就是 async**），一次 IDB 读回整本正文。
 *
 * ══ 限流壳（2026-12-05）══
 *   站点频控返回的是 HTTP 200 + 结构正常的残缺正文（见 content-guard.js）。下载侧只做两件事：
 *   ① 限流章**不进 failed**、单列到 `_job.throttled`，首轮也不把残缺正文当成功（只留占位）；
 *   ② 主循环跑完后按 `repairMs`（默认 30s / 90s 两轮）补抓，成功即覆盖占位。
 *   出网节奏由 net.js 的域名间距闸控制 —— 本文件的并发数只影响本地并行度，不会放大对站点的压力。
 *
 * ══ 复用而非重造 ══
 *   每章走 loadChapterIntoCache(href, source, {preferPlain:true}) —— 与在线阅读**同一条**抓取+净化+
 *   章内分页合并管线（只是抓取模式的优先序被反过来，见下面「加速」那段）；已读过的章直接命中章节缓存，不重复发请求。
 */
(function () {
  'use strict';

  /* ══ 加速二层（2026-12-05）：把三处「不是网络的等待」从关键路径上摘掉 ══
   * 起因：2026-10-14 那版已经能跑，但用户体感仍是「下载慢」。逐段量下来的三处浪费，都不在站点身上：
   *
   *  ① **限流占住 worker**（最大的一处）。限流壳的 3s/9s/27s 退避原本是在 net.js 的
   *     withShellRetry 里**原地 sleep** —— 一个 worker 被一章卡 39 秒。搬山人实测有 20~30% 的章
   *     会被限流 ⇒ 6 个 worker 很快全在睡，吞吐掉到近乎为零，用户看到的是「进度条不动」。
   *     现在下载侧传 shellRetry:false（只关**原地等待**，壳判据与 SHELL 码照旧），改由本文件的
   *     延迟重试队列按同样的 3s/9s/27s 重新排期，worker 立刻去干下一章。
   *  ② **每个 worker 各自 sleep gapMs** ⇒ N 路并发会在同一毫秒放出 N 个请求（对站点是「突发」，
   *     不是「节奏」）。现在按域名共用一条时间轴（paceWait），出网节奏恒为 1/gapMs，并发只用来
   *     覆盖 RTT 与本地解析/落盘的空档 —— 同样的克制，换来的是「不再互相撞车」。
   *  ③ **每章回扫 IndexedDB**：loadChapterIntoCache 默认每章 persistChapterCache，而它会顺手
   *     trimPersistentCache → getAllByUpdatedAt('chapterCache') 读**整个** store（上限 100 条 × 7KB）。
   *     下载的正文反正要写进 localContent，章节缓存那份写盘是纯浪费 ⇒ 传 skipPersist:true。
   *     缓存**读**保留（中断后再点下载仍能白拿已经抓过的章）。
   *
   * 自适应而不是写死：间距 = gapMs × (1 + 3 × 最近 16 章的失败率)，上限 1200ms ——
   * 站点一有风吹草动（限流 / 超时 / 5xx）下一槽立刻退让，失败一停窗口滚过去就自己回到 gapMs。
   * 所以「快」来自证据，不是来自赌站点不风控。
   * 回滚开关（运行期可覆盖，免改代码）：
   *   window.YR_DOWNLOAD_TUNING={concurrency:1,gapMs:350,preferPlain:false}
   *   —— 三个值同时设就是完全退回 2026-10-14 之前的节奏（pacer 的下限=gapMs，350 时与旧版一致）。
   *
   * ══ 加速一层（2026-10-14）══
   * 原来是「严格串行 + 每章固定等 350ms」⇒ 1358 章光睡眠就 ≈8 分钟。但真正的瓶颈不是那个间隔：
   * 缺省抓取是 **webView 优先**（net.js 的 fetchRemoteContent），每章要占一个 Playwright 渲染槽，
   * 而服务端 render.js 的信号量只有 server.renderConcurrency 个（默认 2）—— 客户端再并发也快不了，
   * 反而会把渲染队列堵死。所以两层一起改：
   *   ① 每章传 preferPlain ⇒ plain 命中就是一次普通 HTTP GET（plain 拿不到正文会自动翻 webview，
   *      parseRemoteContent 对空正文是抛错而不是静默返回空串 ⇒ 不会下出一堆空章）；
   *   ② 串行改 N 并发 worker。
   * **实测（2026-10-14 · 瀚海书阁搜索页 · 走 /api/fetch 的 `?url=` 与 `?url=&webview=1` 两条真通道）**：
   *   串行 plain 941ms vs webView 2065ms（plain 快 2.19×）；6 路并发墙钟 plain 2372ms vs webView 8151ms
   *   （plain 快 3.44×）。webView 并发时单请求耗时 2.5/2.6/4.7/4.7/6.5/8.2 秒**逐级抬升** —— 正是渲染
   *   信号量只放 2 个、后者排队等候的特征；plain 侧各请求基本齐平。这就是「同样并发换 3× 吞吐」的机制。
   *   ⚠️ 量这两条通道时**必须用 `&webview=1`**（api-fetch.js 的契约）；`url,{json}` 那种写法是页面内
   *   `SourceEngine.request` 的封装格式，直接拿去打 /api/fetch 会把 `,{}` 当成 URL 的一部分 ——
   *   结果是「两条通道其实都走 plain」，量出来的差异全是缓存与关键词污染造成的噪声。
   * 克制原则不变：**每个 worker 自己**在两次请求之间仍等 gapMs ⇒ 实际速率 ≈
   * concurrency/(gapMs+单次耗时)，是有节制的并发，不是无脑轰炸。
   * 回滚开关（运行期可覆盖，免改代码）：window.YR_DOWNLOAD_TUNING={concurrency:1,gapMs:350,preferPlain:false}
   *   —— 三个值同时设就是完全退回旧行为。
   * ⚠️ 副作用要知道：plain 与 webView 的产物**不保证逐字节相同**（书源声明 renderMode:'plain' 的
   *   那几个站是实测等价的，别的站没验过）。正文按 href 进同一个 chapterCache，所以「用哪个通道」
   *   取决于谁先抓到。若某个站用 plain 会返回试读片段（有正文但被截断），
   *   把它设回 webview 优先：单本用 window.YR_DOWNLOAD_TUNING.preferPlain=false，
   *   或给该源加 ruleContent.renderMode 显式声明。 */
  /* 批量通道（2026-12-05）：逐章的吞吐上限是「浏览器单域 6 连接 / RTT」——Chromium 对单个
   * origin 只开 6 条 HTTP/1.1 连接，客户端再并发也没用。实测 www.ingml.cc 单请求 1.4~1.5s：
   * 并发 6 → 2.82 req/s，并发 12 → 5.81 req/s（**单请求耗时没变**），并发 16 → 6.48 req/s。
   * 所以把「抓」交给服务端的 /api/fetch-batch（per-host 12 并发 + NDJSON 流式回吐），
   * 客户端只解析与落盘 ⇒ 白拿 2.0×。站点自己有频控的源（声明了 shellGuard）**不批量**，
   * 那种源的瓶颈是站点冷却，批量只会把冷启动提前。 */
  const TUNING = { concurrency: 6, gapMs: 80, preferPlain: true, batch: true, batchSize: 12 };
  /* 章节级重试曲线（2026-12-05，见文件头 ①）：限流章不占 worker，按这条曲线重新排期。
   * 短等解决的是「同一次滑动窗口内的偶发抖动」；真被整段冷却的章交给收尾的 repairMs 两轮。 */
  const RETRY_MS = [3000, 9000, 27000];
  /* 收尾补抓等待（见 downloadCurrentBook 的 repairThrottled）：
   * 两轮而非一轮：站点冷却实测 2~3 分钟，30s 时多数章节已恢复，90s 再补首轮仍被打回的。
   * 运行期可覆盖：window.YR_DOWNLOAD_TUNING.repairMs=[15000,45000] */
  const REPAIR_MS = [30000, 90000];
  /* 自适应间距的参数：间距 = gapMs × (1 + PACE_SLOPE × 最近 PACE_WINDOW 章的失败率)，上限 PACE_MAX。
   * 这组数字是实测出来的（_tmp/bench-download-throttle.js 的 30% 限流场景）：乘法式上升会一路顶到上限
   * 而收回太慢 ⇒ 吞吐反而掉到 0.5 章/秒；改成按失败率定间距后同一场景是 12 章/秒。 */
  const PACE_SLOPE = 3, PACE_WINDOW = 16, PACE_MAX = 1200;
  /* 单章耗时粗估（plain 一次 RTT + 本地解析）：**只用于确认框里报「预计多久」**，不参与调度。
   * 宁可报慢也别报快 —— 真跑起来后按钮上的实时速率才是准的（见 paintProgress）。 */
  const EST_MS_PER_CHAPTER = 600;
  /* 每 N 章落一次盘：兼顾「中断不丢太多」与「不频繁整体重写 books」 */
  const FLUSH_EVERY = 10;
  /* 超过这个章数先弹确认（让用户知道要跑多久） */
  const CONFIRM_OVER = 200;

  let _job = null;
  let _cancel = false;

  const $d = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

  /** 生效中的调优值：优先取运行期覆盖（window.YR_DOWNLOAD_TUNING）。
   *  越界一律**夹取**，避免一个手滑的 0 或 999 把批量抓取变成「无间隔轰炸」或「几十路并发」。 */
  function tuning() {
    const t = (typeof window !== 'undefined' && window.YR_DOWNLOAD_TUNING) || null;
    /* ⚠️ 必须显式判 null/undefined，不能靠 `v ?? d` 或 `t && t.x`：
     *   `t && t.x` 在 t 为空时得到的是 **null**，而 `Number(null) === 0` 是**有限数**
     *   ⇒ 会被当成「用户要求 0」，再被夹到下限 —— 表现为**没有任何覆盖时并发静默降成 1、
     *   间隔降成 0**（既没加速又丢掉了克制）。本函数第一版就是这么写的，
     *   被 tests/qa-book-download.js 的「生效调优 = 4 并发」那条抓出来。 */
    const num = (v, d, lo, hi) => {
      if (v === undefined || v === null || v === '') return d;
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
    };
    return {
      concurrency: Math.round(num(t ? t.concurrency : undefined, TUNING.concurrency, 1, 8)),
      gapMs: Math.round(num(t ? t.gapMs : undefined, TUNING.gapMs, 0, 5000)),
      preferPlain: (t && t.preferPlain === false) ? false : TUNING.preferPlain,
      /* 批量通道开关与批量大小：关掉（batch:false）就完全退回逐章 worker，用于现场排障。
       * 上限 24 是服务端 fetchBatchMaxUrls 的默认值，两边取同一个数，免得客户端先撞 400。 */
      batch: (t && t.batch === false) ? false : TUNING.batch,
      batchSize: Math.round(num(t ? t.batchSize : undefined, TUNING.batchSize, 1, 24)),
      /* 收尾补抓的等待曲线：每一轮等一次，轮数即补抓次数。夹到 0~10 分钟，防手滑写出 0 或 999999 */
      repairMs: (t && Array.isArray(t.repairMs) ? t.repairMs : REPAIR_MS)
        .slice(0, 4).map((v) => Math.round(num(v, REPAIR_MS[0], 0, 600000))),
      /* 章节级重试曲线：同上夹取（套件要把它压到几十毫秒，否则一条抖动要等 39 秒才能断言）。
       * ⚠️ 空数组必须回落默认：`retryMs: []` 会让「第几次重试」越界取到 undefined ⇒ readyAt=NaN
       * ⇒ 这一章永远排不上队，表现为「进度停在 N/M 不动、也不报失败」。 */
      retryMs: (function () {
        const arr = (t && Array.isArray(t.retryMs) ? t.retryMs : RETRY_MS)
          .slice(0, 4).map((v) => Math.round(num(v, RETRY_MS[0], 0, 600000)));
        return arr.length ? arr : RETRY_MS.slice();
      })(),
    };
  }

  /* ── 出网节奏：按域名一条共享时间轴（见文件头 ②）────────────────
   * 单线程 JS ⇒ 「读—改—写」是原子的，不需要锁。
   * 键取 host：一次下载全在同一站；两本书同时下载（源不同域）也互不挤。
   * gap 的语义是「相邻两个请求的**发起**时刻至少差这么多」，并发只用来覆盖 RTT 与本地解析空档。 */
  const _pace = new Map();
  function hostOf(url) {
    try { return new URL(url).host; } catch { return String(url || ''); }
  }
  /* 间距 = floor × (1 + PACE_SLOPE × 最近 PACE_WINDOW 章的失败率)，上限 PACE_MAX。
   * ⚠️ 这里刻意**不做「失败就 ×1.6、成功再慢慢收回」**：那样一旦站点稳定杀掉 30% 的章，
   * 乘法上升会一路顶到上限、而收回要连续成功 6 次才缩 25% ⇒ 间距卡死在 2 秒，
   * 实测（_tmp/bench 里 30% 限流场景）吞吐掉到 0.5 章/秒，比不改还慢。
   * 改成「按失败率定间距」之后：0% 失败 ⇒ 就是 floor；30% 失败 ⇒ 1.9×floor（≈150ms）；
   * 失败停止后窗口一滚就自动回到 floor，不需要靠运气攒连击。 */
  function paceOf(host, floor) {
    let st = _pace.get(host);
    if (!st) { st = { next: 0, floor, results: [] }; _pace.set(host, st); }
    st.floor = floor;   // 用户中途改 gapMs（或换源）立即生效
    return st;
  }
  function paceGap(st) {
    const n = st.results.length;
    if (!n) return st.floor;
    const errs = st.results.reduce((a, b) => a + b, 0);
    return Math.min(PACE_MAX, Math.max(st.floor, Math.round(st.floor * (1 + PACE_SLOPE * errs / n))));
  }
  async function paceWait(host, floor) {
    const st = paceOf(host, floor);
    const now = Date.now();
    const at = Math.max(now, st.next);
    st.next = at + paceGap(st);
    if (at > now) await new Promise((res) => setTimeout(res, at - now));
  }
  /* 记一次结果（1 = 失败/被限流，0 = 成功），并让**下一个槽位**退让一个当前间距：
   * 已经排队的请求不撤回（撤回只能靠 abort，那会把在飞请求掐断、白丢一条本可以存下来的正文）。 */
  function paceNote(host, floor, failed) {
    const st = paceOf(host, floor);
    st.results.push(failed ? 1 : 0);
    if (st.results.length > PACE_WINDOW) st.results.shift();
    if (failed) st.next = Math.max(st.next, Date.now() + paceGap(st));
  }
  function paceBump(host, floor) { paceNote(host, floor, true); }
  function paceEase(host, floor) { paceNote(host, floor, false); }
  /* 传输层抖动（超时 / 5xx / 连接被掐）也要让路：没有 shellGuard 的站点不会报「限流」，
   * 它们的反馈只有「变慢」和「失败」，节奏只能靠这个信号自适应。 */
  const PACE_BUMP_RE = /站点限流|请求失败：5\d\d|超时|timed out|timeout|fetch failed|ECONNRESET|ECONNREFUSED|socket hang up|ERR_CONNECTION/i;
  function spanText(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    if (sec < 60) return sec + ' 秒';
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ' 分' + (s ? s + ' 秒' : '');
  }

  /* 批量抓取的端点：从 READER_PROXY（形如 `/api/fetch?url=` 或绝对地址）推同级的 `/api/fetch-batch`。
   * 这样「本机中继 / 反代前缀 / 直连」三种出口都跟着同一条基准走，不在客户端硬编码路径。
   * 出口不是本服务（例如装了浏览器扩展、请求根本不经过 /api/fetch）时拿不到就回落 —— 见 _batchBroken。 */
  function batchEndpoint() {
    const p = String((typeof window !== 'undefined' && window.READER_PROXY) || '');
    const m = p.match(/^(.*?)\/fetch\?/);
    if (m) return m[1] + '/fetch-batch';
    return '/api/fetch-batch';
  }

  /* 通道级熔断：接口不存在（404）、出口不对（扩展/CORS）、网络失败 —— 本次任务内不再尝试，
   * 免得每批都白付一次往返还拖慢主流程。下一次点「下载」会重新试探。 */
  let _batchBroken = false;

  /** 批量抓原始 HTML → Map<href, {ok,status,body,finalUrl,error}>。
   *  NDJSON 逐行解析：一批 12 章要 18 秒，边收边用比攒成一个大 JSON 强（首章可以立刻开始解析落盘）。
   *  ⚠️ 返回空 Map ≠ 批里的章都失败：也代表通道不可用 —— 调用方要靠 _batchBroken 区分，
   *  否则会把「通道不可用」当成「整批 404」，把整本书都标成失败。 */
  async function fetchBatchRaw(hrefs) {
    const out = new Map();
    if (_batchBroken || !hrefs.length) return out;
    let res = null;
    try {
      res = await fetch(batchEndpoint(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: hrefs }),
        cache: 'no-store',
      });
    } catch { _batchBroken = true; return out; }
    if (!res.ok || !res.body) { _batchBroken = true; return out; }
    const dec = new TextDecoder();
    let buf = '';
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let o = null;
          try { o = JSON.parse(line); } catch { continue; }
          const href = o && Number.isInteger(o.i) ? hrefs[o.i] : null;
          if (href) out.set(href, o);
        }
      }
    } catch { /* 流被掐断：已收到的行照样可用（剩下的交给逐章通道） */ }
    return out;
  }

  function downloadJob() {
    return _job ? { running: _job.running, total: _job.total, done: _job.done, failed: _job.failed.length, throttled: _job.throttled.length, repaired: _job.repaired, title: _job.title, cancelled: _job.cancelled } : null;
  }
  function cancelDownload() {
    if (_job && _job.running) { _cancel = true; return true; }
    return false;
  }

  /* ── localContent 读写 ───────────────────────────────────── */
  async function putLocalContent(bookId, index, title, content) {
    return idb.put('localContent', { key: bookId + ':' + index, bookId, index, title, content, updatedAt: Date.now() });
  }
  /** 读回整本正文 → Map<章节下标, html>（openBook 挂 getter 用） */
  async function loadLocalContent(bookId) {
    const map = new Map();
    try {
      const all = await idb.getAll('localContent');
      for (const it of all || []) if (it && it.bookId === bookId) map.set(Number(it.index), it.content || '');
    } catch { /* IDB 不可用：返回空 Map，阅读时显示占位而不是崩 */ }
    return map;
  }
  /** 删书时清掉该书的正文，避免 IDB 里留幽灵数据 */
  async function deleteLocalContentOf(bookId) {
    let n = 0;
    try {
      const all = await idb.getAll('localContent');
      for (const it of all || []) {
        if (it && it.bookId === bookId) { await idb.delete('localContent', it.key); n++; }
      }
    } catch { /* best-effort */ }
    return n;
  }
  async function hasLocalContent(bookId) {
    try {
      const all = await idb.getAll('localContent');
      return !!(all && all.some((it) => it && it.bookId === bookId));
    } catch { return false; }
  }

  /** 把正文挂成不可枚举 getter（读得到、序列化写不回）。幂等，可重复调用。 */
  function attachLocalContent(book, map) {
    if (!book || !Array.isArray(book.chapters) || !map) return 0;
    let n = 0;
    for (let i = 0; i < book.chapters.length; i++) {
      const ch = book.chapters[i];
      if (!ch || typeof ch !== 'object') continue;
      const html = map.get(i) || '';
      try {
        Object.defineProperty(ch, 'content', { get: () => html, enumerable: false, configurable: true });
      } catch { ch.content = html; /* 极端情况退回普通属性：会变大，但功能不丢 */ }
      n++;
    }
    return n;
  }

  function setBtn(text, disabled, title) {
    const el = $d('download-book');
    if (!el) return;
    el.textContent = text;
    el.disabled = !!disabled;
    if (title) el.title = title;
  }

  /* ── 主流程 ─────────────────────────────────────────────── */
  async function downloadCurrentBook() {
    const r = state.remoteInfo;
    if (!r || !r.bookUrl) return { ok: false, msg: '当前不在阅读一本远程书，无法下载。' };
    if (state.current && state.current.book >= 0) return { ok: false, msg: '这本书已经是本地书了。' };
    /* 目录是按页加载的（详情页只抓前几页）：下载要落一整本，先把剩余页补完。
     * 不做这步的话，下载出来的「整本」只有用户滚到过的那几页。 */
    if (r.tocPlan && window.ensureFullToc) { setBtn('补全目录…', true); try { await window.ensureFullToc(); } finally { setBtn('下载到本地', false); } }
    const toc = Array.isArray(r.toc) ? r.toc : [];
    if (!toc.length) return { ok: false, msg: '这本书还没有目录，无法下载。' };
    if (_job && _job.running) return { ok: false, msg: '已有下载任务在进行中，请等它跑完或先取消。' };

    const title = r.bookTitle || '未命名书籍';
    /* 长任务先确认。预计耗时按**并发后的真实速率**算：concurrency 路各跑「单章耗时 + 间隔」 */
    if (toc.length > CONFIRM_OVER && typeof askConfirm === 'function') {
      const t0 = tuning();
      /* 声明了 shellGuard 的源，实际出网节奏由 net.js 的**域名间距闸**决定（所有请求共用一条时间轴），
       * 所以「N 路并发」只是本地并行度，吞吐上限仍是 1/gapMs —— 按真实速率报预计，别报个假快。 */
      const guard = typeof shellGuardOf === 'function' ? shellGuardOf(r.source) : null;
      const pace = guard ? Math.max(t0.gapMs, guard.gapMs) : t0.gapMs;
      const lanes = guard ? 1 : t0.concurrency;
      const mins = Math.ceil((toc.length * (EST_MS_PER_CHAPTER + pace) / lanes) / 60000);
      /* 报「节奏」而不是报「并发数」：并发只是本地并行度，真正决定快慢的是出网时间轴。
       * 声明了 shellGuard 的源，net.js 的域名间距闸才是上限（更慢的那个说了算）。 */
      const paceNote = guard
        ? ('本站有频控：请求按 ' + pace + 'ms 间隔排队发送，预计约 ' + mins + ' 分钟')
        : (t0.concurrency + ' 路并发、出网按 ' + pace + 'ms 一条时间轴排队（对站点克制），预计约 ' + mins + ' 分钟'
          + '；按钮上会显示实时速率与剩余时间');
      const go = await askConfirm('下载整本《' + title + '》？',
        '共 ' + toc.length + ' 章，' + paceNote + '。\n可随时再点一次按钮取消，已下载的章节会保留。',
        { okText: '开始下载' });
      if (!go) return { ok: false, msg: '已取消。' };
    }

    const book = {
      id: (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('b' + Date.now()),
      addedAt: Date.now(),
      title,
      author: r.author || '',
      cover: r.coverUrl || '',
      sourceUrl: r.bookUrl,
      sourceName: (r.source && r.source.bookSourceName) || '',
      localContent: true,
      downloadedAt: Date.now(),
      chapters: toc.map((t, i) => ({ title: t.title || ('第 ' + (i + 1) + ' 章') })),
    };
    /* 先入架：任务中断也能在书架里看到「已下多少章」 */
    state.books.push(book);
    await saveBooksQueue();
    if (typeof renderBooks === 'function') renderBooks();

    const cfg = tuning();
    const host = hostOf(r.bookUrl);
    _pace.delete(host);              // 新任务从基准间距起步，pacer 自己再按证据自适应
    _cancel = false;
    /* 每次点「下载」都重新试探批量通道：上一轮 404（例如当时服务端是旧版 / 用的是扩展出口）
     * 不该把这一轮也判死。 */
    _batchBroken = false;
    _job = { running: true, total: toc.length, done: 0, failed: [], throttled: [], repaired: 0, bookId: book.id, title, cancelled: false, startedAt: Date.now() };
    if (typeof logAct === 'function') logAct('book', 'book.download.start', title, 'ok', '整本下载 · ' + toc.length + ' 章 · ' + (cfg.batch ? '批量 ' + cfg.batchSize + ' 章/批' : cfg.concurrency + ' 并发 / ' + cfg.gapMs + 'ms 间距'));
    setBtn('下载中 0/' + toc.length, true, '再点一次取消下载');

    /* 共享游标 + N 个 worker：谁先干完谁领下一章 ⇒ 天然负载均衡（固定分片会让慢章拖住整条流）。
     * ⚠️ 进度只认完成计数 `done`，**不能用下标 i** —— 并发下 i 是乱序的，
     * 拿它当进度会跳号甚至回退，用户看到的是「进度条来回跳」。 */
    let cursor = 0, done = 0, pending = 0, inflight = 0;
    /* 被重新排期的限流章：{ i, tries, readyAt }。**不占 worker** —— worker 立刻去干下一章。 */
    const deferred = [];

    /* 进度/速率/预计剩余：速率是「跑起来之后」的真实值，不是确认框里那个估算。
     * 用户抱怨「下载慢」多半是在盯一个不动的数字 —— 给速率与剩余时间，卡住时也能自己判断。 */
    const paintProgress = () => {
      const el = $d('download-book');
      if (!el) return;
      const elapsed = Date.now() - _job.startedAt;
      const rate = done > 0 && elapsed > 1200 ? done / (elapsed / 1000) : 0;
      const left = toc.length - done;
      el.textContent = '下载中 ' + done + '/' + toc.length
        + (rate > 0 ? ' · ' + rate.toFixed(1) + ' 章/秒 · 剩 ' + spanText(left / rate * 1000) : '')
        + (deferred.length ? ' · 待重试 ' + deferred.length : '')
        + (_job.repaired ? ' · 已补回 ' + _job.repaired : '');
      el.disabled = true;
      el.title = '再点一次取消下载';
    };

    /* 失败分两类：**限流壳**（正文残缺，等冷却能补回来）与**真失败**（链接失效/空章）。
     * 限流壳不能当普通失败直接存残缺正文 —— 那是「下载成功但缺内容」，用户根本看不出来。 */
    const noteFail = (i, chTitle, errText) => {
      if (/站点限流/.test(String(errText || ''))) _job.throttled.push(i);
      else _job.failed.push({ index: i, title: chTitle, error: errText });
    };

    /* 抓一章。`tries` = 这是第几次尝试（0 = 首次）。
     * 与旧版的唯一行为差别：限流壳**不再在这里等 3s/9s/27s**，而是把这一章重新排期后立刻返回
     * —— worker 马上领下一章。这是「站点限流 ⇒ 整本卡住」的唯一原因，见文件头 ①。 */
    const fetchOne = async (i, tries, pre, skipPace) => {
      const ch = book.chapters[i];
      let content = '', chTitle = ch.title, ok = false, errText = '';
      inflight++;
      try {
        if (!skipPace) await paceWait(host, cfg.gapMs);
        const entry = await loadChapterIntoCache(toc[i].href, r.source, {
          ...(cfg.preferPlain ? { preferPlain: true } : {}),
          shellRetry: false,   // 只关 net.js 里的**原地**退避；壳判据与 SHELL 码照旧（见文件头 ①）
          skipPersist: true,   // 正文进 localContent，章节缓存不再写一份（见文件头 ③）
          ...(pre ? { preloaded: pre } : {}),   // 批量通道预取的原始 HTML（见文件头 ④）
        });
        if (entry && entry.status === 'ready' && entry.html) {
          content = entry.html;
          chTitle = entry.title || chTitle;
          ok = true;
          paceEase(host, cfg.gapMs);
        } else {
          errText = (entry && entry.error) || '未知错误';
        }
      } catch (e) {
        errText = String((e && e.message) || e);
      } finally {
        inflight--;
      }
      if (!ok) {
        if (PACE_BUMP_RE.test(errText)) paceBump(host, cfg.gapMs);
        /* 限流：还有重试额度就**排到后面重来**，不写占位、不计完成 —— 进度的分母不该被这种章吞掉 */
        const wait = cfg.retryMs[Math.min(tries, cfg.retryMs.length - 1)];
        if (/站点限流/.test(errText) && tries < cfg.retryMs.length) {
          deferred.push({ i, tries: tries + 1, readyAt: Date.now() + wait });
          paintProgress();
          return;
        }
        noteFail(i, chTitle, errText);
        content = '<p class="dl-missing">（本章下载失败，可重新下载本书补齐）</p>';
      } else if (tries > 0) {
        /* 首轮被打回、重排期后补齐的章：计入「已补回」，最终 toast 才不会把它们说成失败 */
        _job.repaired++;
      }
      ch.title = chTitle;
      await putLocalContent(book.id, i, chTitle, content);
      _job.done = ++done;
      paintProgress();
      if (++pending >= FLUSH_EVERY || done >= toc.length) { pending = 0; await saveBooksQueue(); }
    };

    /* 领活儿：主游标优先（先让整本过一遍，用户能连着读），游标见底后才回头吃重试队列。
     * 重试项按 readyAt 排序取最早的一条；没到期就让 worker 短暂等待 —— 冷却是按 IP 的滑动窗口，
     * 抢跑只会再被打回一次，白烧一个请求还拉长冷却。 */
    const nextTask = () => {
      if (_cancel) return null;
      if (cursor < toc.length) return { i: cursor++, tries: 0 };
      let best = -1, bestAt = Infinity;
      for (let k = 0; k < deferred.length; k++) {
        if (deferred[k].readyAt < bestAt) { bestAt = deferred[k].readyAt; best = k; }
      }
      if (best < 0) return null;
      if (bestAt > Date.now()) return { wait: bestAt - Date.now() };
      return deferred.splice(best, 1)[0];
    };

    const worker = async () => {
      for (;;) {
        if (_cancel) return;
        const t = nextTask();
        /* 没活儿了并不等于收工：别的 worker 手上那一章可能还会被限流、把活儿退回队列。
         * 靠 inflight 判「真的没活儿」—— 早退会让最后几章的重试永远排不上（静默丢章）。 */
        if (!t) {
          if (cursor >= toc.length && !deferred.length && inflight === 0) return;
          await new Promise((res) => setTimeout(res, 30));
          continue;
        }
        if (t.wait) {
          await new Promise((res) => setTimeout(res, Math.min(300, Math.max(20, t.wait))));
          continue;
        }
        await fetchOne(t.i, t.tries || 0);
      }
    };

    /* ── 批量通道的调度（见文件头 ④）──
     * 一次提交 batchSize 章给服务端抓，回来的原始 HTML 逐章送进**同一条**解析管线
     * （net.js 的 preloaded 分支），产物与逐章通道逐字节一致。
     * 失败/缺失的章一律回落到逐章通道 —— 那条路有 webview 兜底与更细的错误归因，
     * 快路径不许把失败自己吞掉（否则表现为「下载完成但缺章」）。 */
    const drainDeferred = async () => {
      for (;;) {
        if (_cancel || !deferred.length) return;
        const now = Date.now();
        let best = -1, bestAt = Infinity;
        for (let k = 0; k < deferred.length; k++) {
          if (deferred[k].readyAt < bestAt) { bestAt = deferred[k].readyAt; best = k; }
        }
        if (best < 0) return;
        if (bestAt > now) { await new Promise((res) => setTimeout(res, Math.min(300, Math.max(20, bestAt - now)))); continue; }
        const item = deferred.splice(best, 1)[0];
        await fetchOne(item.i, item.tries || 1);
      }
    };

    const runBatch = async () => {
      /* 用共享的 `cursor` 而不是局部计数：批量通道中途失效时，回落逐章必须**接着**没下的章继续，
       * 否则会把已经落盘的章再抓一遍（表现为 done 翻倍、书架里章节被覆盖两次）。 */
      while (!_cancel && cursor < toc.length && !_batchBroken) {
        setBtn('批量抓取 ' + (cursor + 1) + '~' + Math.min(cursor + cfg.batchSize, toc.length) + ' / ' + toc.length, true, '再点一次取消下载');
        const idx = [];
        for (let k = 0; k < cfg.batchSize && cursor < toc.length; k++) idx.push(cursor++);
        const raws = await fetchBatchRaw(idx.map((i) => toc[i].href));
        for (const i of idx) {
          if (_cancel) return;
          const hit = raws.get(toc[i].href);
          const usable = !!(hit && hit.ok === true && typeof hit.body === 'string' && hit.body);
          /* 通道整体不可用时 raws 是空 Map：这里逐章补抓，结果正确、只是慢 —— 不是错误路径 */
          await fetchOne(i, 0, usable ? { raw: hit.body, finalUrl: hit.finalUrl || '' } : undefined, usable);
        }
      }
      if (!_cancel && _batchBroken && cursor < toc.length) {
        /* 通道挂了（或本来就是旧版服务端 / 扩展出口）：剩下的用**逐章 worker** 跑完。
         * 这里必须走 worker 而不是串行 for —— 回落不该比改前更慢。
         * worker 自己会把 deferred 队列消费干净，所以直接 return。 */
        setBtn('批量通道不可用，改逐章继续 ' + done + '/' + toc.length, true, '再点一次取消下载');
        const left = toc.length - cursor;
        await Promise.all(Array.from({ length: Math.min(cfg.concurrency, left) }, worker));
        return;
      }
      await drainDeferred();
    };

    const batchOn = cfg.batch && !(typeof shellGuardOf === 'function' ? shellGuardOf(r.source) : null);
    setBtn('下载中 0/' + toc.length, true, '再点一次取消下载');
    if (batchOn) await runBatch();
    else await Promise.all(Array.from({ length: Math.min(cfg.concurrency, toc.length) }, worker));
    /* ── 收尾补抓：只剩「章节级重试也打光」的章（2026-12-05 改为并行）──
     * 站点的冷却是「按 IP 的滑动窗口」，补抓不能紧跟着做：先等 repairMs[0]，仍被打回的进第二轮。
     * 以前这里是**串行 for**：200 个限流章 × (RTT + 每章内部的 3s/9s/27s 退避) ⇒ 动辄一小时，
     * 用户看到的就是「下载卡在 99% 不动」。现在三件事一起改：
     *   · 并行补抓（repairLanes 路，比主循环保守 —— 这一段本来就是被打回之后的收尾）；
     *   · 走同一条域名时间轴（paceWait/paceBump），不会因为并行而变成突发；
     *   · 不在章内原地退避（shellRetry:false），打回就是打回，直接进下一轮。 */
    const REPAIR_LANES = Math.min(3, cfg.concurrency);
    const repairThrottled = async () => {
      if (_cancel || !_job.throttled.length) return;
      let left = [...new Set(_job.throttled)];
      for (const delayMs of cfg.repairMs) {
        if (_cancel || !left.length) break;
        setBtn('等待补抓 ' + left.length + ' 章…', true, '站点限流冷却中，请保持页面打开');
        await new Promise((res) => setTimeout(res, delayMs));
        const next = [];
        let taken = 0;
        const lane = async () => {
          for (;;) {
            if (_cancel) return;
            const slot = taken++;
            if (slot >= left.length) return;
            const i = left[slot];
            try {
              await paceWait(host, cfg.gapMs);
              const entry = await loadChapterIntoCache(toc[i].href, r.source, {
                noCache: true, preferPlain: cfg.preferPlain, shellRetry: false, skipPersist: true,
              });
              if (entry && entry.status === 'ready' && entry.html) {
                book.chapters[i].title = entry.title || book.chapters[i].title;
                await putLocalContent(book.id, i, book.chapters[i].title, entry.html);
                _job.repaired++;
                paceEase(host, cfg.gapMs);
              } else { next.push(i); paceBump(host, cfg.gapMs); }
            } catch { next.push(i); paceBump(host, cfg.gapMs); }
          }
        };
        await Promise.all(Array.from({ length: Math.min(REPAIR_LANES, left.length) }, lane));
        left = next;
      }
      _job.throttled = left;
      for (const i of left) _job.failed.push({ index: i, title: book.chapters[i].title, error: '站点限流：正文被截断，补抓两轮仍未恢复' });
      paintProgress();
      await saveBooksQueue();
    };
    await repairThrottled();
    if (_cancel) _job.cancelled = true;

    _job.running = false;
    await saveBooksQueue();
    if (typeof renderBooks === 'function') renderBooks();
    const ms = Date.now() - _job.startedAt;
    const res = { ok: true, title, done: _job.done, total: _job.total, failed: _job.failed.length, repaired: _job.repaired, throttled: _job.throttled.length, cancelled: _job.cancelled, bookId: book.id, ms };
    if (typeof logAct === 'function') {
      logAct('book', 'book.download.done', title, res.failed ? 'fail' : 'ok',
        '下载 ' + res.done + '/' + res.total + ' 章 / ' + spanText(ms) + (res.done && ms > 0 ? '（' + (res.done / (ms / 1000)).toFixed(1) + ' 章/秒）' : '')
        + (res.repaired ? '，限流补回 ' + res.repaired + ' 章' : '') + (res.failed ? '，失败 ' + res.failed + ' 章' : '') + (res.cancelled ? '（已取消）' : ''));
    }
    setBtn('下载到本地', false, '把这本书的全部章节抓下来存到本地，之后断网也能读');
    if (typeof updateShelfBtn === 'function') updateShelfBtn();
    return res;
  }

  /* ── 按钮入口：再点一次＝取消 ───────────────────────────── */
  async function onDownloadClick() {
    if (_job && _job.running) {
      cancelDownload();
      setBtn('正在取消…', true, '');
      return;
    }
    const res = await downloadCurrentBook();
    if (!res.ok) { if (res.msg) toast(typeof friendlyErr === 'function' ? friendlyErr(res.msg) : res.msg, { kind: 'error' }); return; }
    if (res.cancelled) toast('已取消下载。已下载的 ' + res.done + ' 章已保存，可再次点「下载到本地」补齐。');
    else if (res.failed) toast('《' + res.title + '》下载完成，但 ' + res.failed + ' 章失败（共 ' + res.total + ' 章）' + (res.repaired ? '；另有 ' + res.repaired + ' 章被站点限流后已补回' : '') + '。失败章节在阅读时显示为占位，可稍后重新下载补齐。', { kind: 'error' });
    else toast('《' + res.title + '》已下载到本地，共 ' + res.done + ' 章' + (res.ms > 0 ? '（用时 ' + spanText(res.ms) + '）' : '') + (res.repaired ? '，其中 ' + res.repaired + ' 章曾被限流、已补回' : '') + '。现在起断网也能读。', { kind: 'success' });
  }

  Object.defineProperty(window, 'downloadCurrentBook', { configurable: true, enumerable: true, get: () => downloadCurrentBook, set: (v) => { downloadCurrentBook = v; } });
  Object.defineProperty(window, 'onDownloadClick', { configurable: true, enumerable: true, get: () => onDownloadClick, set: (v) => { onDownloadClick = v; } });
  Object.defineProperty(window, 'downloadJob', { configurable: true, enumerable: true, get: () => downloadJob, set: (v) => { downloadJob = v; } });
  Object.defineProperty(window, 'cancelDownload', { configurable: true, enumerable: true, get: () => cancelDownload, set: (v) => { cancelDownload = v; } });
  /* 只读给探针/套件用：断言「生效中的并发/间隔/plain 优先」确实被夹取与采用 */
  Object.defineProperty(window, 'downloadTuning', { configurable: true, enumerable: true, get: () => tuning, set: (v) => { tuning = v; } });
  Object.defineProperty(window, 'loadLocalContent', { configurable: true, enumerable: true, get: () => loadLocalContent, set: (v) => { loadLocalContent = v; } });
  Object.defineProperty(window, 'attachLocalContent', { configurable: true, enumerable: true, get: () => attachLocalContent, set: (v) => { attachLocalContent = v; } });
  Object.defineProperty(window, 'deleteLocalContentOf', { configurable: true, enumerable: true, get: () => deleteLocalContentOf, set: (v) => { deleteLocalContentOf = v; } });
  Object.defineProperty(window, 'hasLocalContent', { configurable: true, enumerable: true, get: () => hasLocalContent, set: (v) => { hasLocalContent = v; } });
})();
