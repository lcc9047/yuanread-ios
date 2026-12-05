/* sync.js — 账号与跨设备同步（书架 / 阅读进度 / 阅读历史）
 *
 * 设计要点（改代码前先读这三条，否则容易改坏）：
 *
 * 1. **客户端不做合并。** 合并算法只有服务端一份（src/services/sync.js）。本文件的职责是
 *    「把本地的变化增量报上去 → 把服务端算出的全量结果应用回本地」。若在这里再实现一份合并，
 *    两套实现迟早会漂移出「两台设备各自认为自己是最终状态」的故障，而那种 bug 极难复现。
 *
 * 2. **删除靠墓碑，不靠「列表里没有它」。** 服务端把集合当全量快照，「删除」与「还没同步到」长得
 *    一模一样。所以这里维护一份「上次推送时的 id→时刻」快照，每次推送前 diff 出「本地已有、
 *    现在没了」的 id，写成墓碑一起上报。墓碑由服务端权威裁定（响应里带回来），本地照抄。
 *
 * 3. **应用服务端结果时必须回填设备本地字段。** 服务端会剥掉 newChaptersCount 这类字段
 *    （它是我这台设备上次检查更新的结果，同步过去会让别的设备显示一个自己没检查出的数字），
 *    但本地这份要留住 —— 否则一同步，书架上的「更新 +3」徽标就没了。
 *
 * 与 app.js 的关系：**本文件必须排在 app.js 之前加载**（见 index.html 的 script 顺序）。
 * app.js 末尾会**同步**调用 init()，而 init() 里要调 YRSync.boot()；若本文件排在 app.js 之后，
 * 那一刻 window.YRSync 还不存在，boot() 会被静默跳过、账号面板永远不渲染
 * （admin-ui.js 的 AdminConsole.boot() 踩过同一个坑，见 .workbuddy/memory/MEMORY.md）。
 *
 * app.js 是 classic script，其顶层 `const state/db` 与 `function renderAll()` 都在全局词法作用域里，
 * 本文件在运行期（boot 之后）访问它们是安全的。但读取时仍一律加 `typeof xxx !== 'undefined'` 守卫：
 * 本文件的 IIFE 求值发生在 app.js **之前**，此时那些 `const` 还在 TDZ 中，直接引用会抛 ReferenceError。
 */
const YRSync = (() => {
  'use strict';

  const REC_KEY = 'sync';          // localStorage: yuanread.sync（不存令牌——令牌在 HttpOnly Cookie 里）
  const PUSH_DEBOUNCE_MS = 4000;   // 本地改动后多久推送
  const PUSH_MIN_GAP_MS = 45000;   // 两次自动推送的最小间隔（边读边同步会一直改进度，不能每 4 秒打一次）
  const STATUS_KEEP_MS = 6000;     // 状态行自动消失时间

  /* 同步的集合：名字 → 主键字段。顺序即 UI 上的显示顺序。 */
  const COLLECTIONS = [
    { name: 'books', key: 'id', label: '书架与阅读进度', desc: '书架上的书、每本读到第几章、已读章节。' },
    { name: 'recent', key: 'id', label: '阅读历史', desc: '最近读过的书与续读位置；关掉则浏览记录只留在这台设备。' },
  ];

  /* 设备本地字段：应用服务端结果时用本地的值覆盖回去（对应服务端 sync.js 的 DEVICE_LOCAL_KEYS）。
   * 两处必须一致，改一处要同步改另一处。 */
  const DEVICE_LOCAL = ['newChaptersCount', 'checking', 'checkingUpdate'];

  const st = {
    user: null,
    policy: { allowRegister: true, inviteRequired: false, minPasswordLength: 8, sessionTtlDays: 30 },
    form: 'login',           // 'login' | 'register'
    busy: false,
    applying: false,         // 正在应用服务端结果 → 抑制「本地改动」判定，防自激
    status: '',
    statusBad: false,
    inflight: null,
    timer: 0,
    statusTimer: 0,
    dirty: false,
    draft: {},               // 表单里已填的内容（登录↔注册切换、面板重绘都要留住）
    peek: {},                // 「显示密码」开关状态，键是字段名
    pwOpen: false,           // 改密码区是否展开（用普通按钮而不是 <details>：paint 重建后才能一致复原）
  };

  /* ---------- 账号表单的本地校验 ----------
   *
   * 服务端 src/services/accounts.js 仍然会**独立**校验一遍，这里是「提前拦下」：
   * 少一次往返、少消耗一格限流额度、错误在点提交的当下就能看到。
   *
   * ⚠️ 两条红线，改规则时两边必须同时改（qa-account-api.js 有断言逐字对拍这两个常量）：
   *   ① 前端规则**不能比服务端更严** —— 否则用户被前端挡死、服务端其实允许，表现为「按钮点了没反应」；
   *   ② 文案**逐字照抄服务端** —— 同一件事在两处说法不同，会让人以为遇到了两个问题。 */
  const USERNAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{3,24}$/;
  const RESERVED_NAMES = new Set(['admin', 'root', 'system', 'yuanread', 'administrator']);
  const MAX_PASSWORD = 200;

  function badUsername(name) {
    const n = String(name || '').trim();
    if (!USERNAME_RE.test(n)) return '用户名需 3~24 位，可用中英文、数字、下划线和短横线';
    if (RESERVED_NAMES.has(n.toLowerCase())) return '该用户名为系统保留，请换一个';
    return '';
  }

  function badPassword(pw) {
    const p = String(pw || '');
    const min = st.policy.minPasswordLength || 8;
    if (p.length < min) return `密码至少 ${min} 位`;
    if (p.length > MAX_PASSWORD) return `密码最长 ${MAX_PASSWORD} 位`;
    if (/^\d+$/.test(p)) return '密码不能是纯数字';
    if (new Set(p).size < 4) return '密码过于简单（重复字符太多）';
    return '';
  }

  /* 密码框旁边那个「显示 / 隐藏」开关。刻意不用眼睛图标：这个界面通篇是文字，
   * 插一个图标既没有对应的图形语言，又得额外挂 aria-label 才读得懂。 */
  const peekBtn = name => `<button type="button" class="account-peek" data-acct="peek" data-peek="${name}" aria-label="显示密码" aria-pressed="false">显示</button>`;

  /* ---------- 基础工具 ---------- */

  const esc = s => (typeof htmlEscape === 'function' ? htmlEscape(String(s == null ? '' : s))
    : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  const readRec = () => { try { return JSON.parse(localStorage.getItem('yuanread.' + REC_KEY) || '{}') || {}; } catch { return {}; } };
  const writeRec = r => { try { localStorage.setItem('yuanread.' + REC_KEY, JSON.stringify(r)); } catch { /* 隐私模式：同步记账本存不下，退化为「每次全量推送」 */ } };

  const appState = () => (typeof state !== 'undefined' ? state : null);

  /* 🔴 空态熔断（2026-11-26 事故）。appState() 只判「变量在不在」，不判「数据读出来了没有」：
   * 初始化抛错 / IDB 没读完 / 白屏时 state 照样在，但 books 是空数组 —— 这和「用户把书删光了」
   * 在结构上完全不可区分。而同步表达删除的唯一方式是「上次推过、现在没有了」，于是这种空态
   * 一旦同步，就会把云端全量判死（11-26 15:56 实证：书架 2 本 + 阅读历史 32 条被墓碑清空，
   * 界面无自助恢复路径，只能改库时间戳救回）。
   * booksReady 由 app.js 在 renderAll 之前置 true，是唯一可信的就绪信号。 */
  const appReady = () => { const s = appState(); return !!(s && s.booksReady === true); };

  function stampOf(item) {
    if (!item || typeof item !== 'object') return 0;
    let best = 0;
    for (const c of [item.updatedAt, item.progress && item.progress.updatedAt, item.addedAt]) {
      if (Number.isFinite(c) && c > best) best = c;
    }
    return best;
  }

  function collectionItems(name) {
    const s = appState();
    if (!s) return [];
    if (name === 'books') return Array.isArray(s.books) ? s.books : [];
    if (name === 'recent') return Array.isArray(s.recent) ? s.recent : [];
    return [];
  }

  function snapshot(name) {
    const out = {};
    for (const item of collectionItems(name)) {
      const id = item && item.id;
      if (id === undefined || id === null || id === '') continue;
      out[String(id)] = stampOf(item);
    }
    return out;
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.body !== undefined) {
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      init.headers['Content-Type'] = 'application/json';
    }
    if (opts.keepalive) init.keepalive = true;
    try {
      const res = await fetch(path, init);
      let json = null;
      try { json = await res.json(); } catch { /* 非 JSON（如 405 纯文本） */ }
      return { ok: res.ok, status: res.status, json };
    } catch (err) {
      return { ok: false, status: 0, json: null, netError: true, error: String(err && err.message || err) };
    }
  }

  /* ---------- 同步范围（每台设备各自设定，随 preferences 存本地，不上传） ---------- */
  function scopes() {
    const s = appState();
    const rec = readRec();
    const saved = (s && s.preferences && s.preferences.syncScopes) || rec.scopes || null;
    const out = {};
    for (const c of COLLECTIONS) {
      out[c.name] = saved && typeof saved[c.name] === 'boolean' ? saved[c.name] : true; // 默认全开
    }
    return out;
  }

  function setScope(name, on) {
    const s = appState();
    if (!s || !s.preferences) return;
    s.preferences.syncScopes = { ...scopes(), [name]: !!on };
    if (typeof db !== 'undefined' && db.put) db.put('preferences', s.preferences).catch(() => {});
    const rec = readRec();
    rec.scopes = s.preferences.syncScopes;
    writeRec(rec);
    // 刚打开的范围要立刻补传一次；关掉的范围不推（服务端会保留旧数据，重新打开即恢复）
    schedule(0, true);
  }

  /* ---------- 同步主流程 ---------- */

  function setStatus(text, bad) {
    st.status = text || '';
    st.statusBad = !!bad;
    clearTimeout(st.statusTimer);
    if (st.status) st.statusTimer = setTimeout(() => { st.status = ''; paint(); }, STATUS_KEEP_MS);
    paint();
  }

  async function syncNow({ force = false, keepalive = false } = {}) {
    if (!st.user) return { ok: false, reason: 'guest' };
    if (st.inflight) return st.inflight;
    /* 被闸门拦下后 10 分钟内不再自动重试，否则 schedule 会每分钟重放一次同样的请求。force 不受限。 */
    if (!force && st.blockedAt && Date.now() - st.blockedAt < 10 * 60 * 1000) {
      return { ok: true, skipped: true, reason: 'blocked-cooldown' };
    }
    st.inflight = (async () => {
      /* 🔴 没就绪就绝不同步（空态熔断第一道）：此时 collectionItems() 返回空数组，
       * 而同步把「上次推过、现在没有」解释成删除 —— 一同步就是全量清空。 */
      if (!appReady()) return { ok: true, skipped: true, reason: 'not-ready' };

      const rec = readRec();
      const sc = scopes();
      const plan = {};
      let changed = 0;
      let tombDirty = false;
      let killTotal = 0;   // 本轮被判死的条数（只数「新判死」，历史墓碑不重复计）
      let prevTotal = 0;   // 上次推送过、且本轮参与同步的条目数，作为比例的分母

      for (const c of COLLECTIONS) {
        const enabled = !!sc[c.name];
        const prevPush = (rec.pushed && rec.pushed[c.name]) || {};
        const prevTomb = (rec.tomb && rec.tomb[c.name]) || {};
        const tomb = { ...prevTomb };
        const items = collectionItems(c.name);
        const cur = new Map();
        for (const it of items) {
          if (it && it.id !== undefined && it.id !== null && it.id !== '') cur.set(String(it.id), stampOf(it));
        }
        // 上次推过、现在没了 → 这是「删除」唯一可靠的表达方式
        const now = Date.now();
        let killed = 0;
        for (const id of Object.keys(prevPush)) {
          if (cur.has(id)) continue;
          if (!tomb[id]) killed++;   // 已判死过的不再计数，否则历史墓碑会永久顶住比例
          tomb[id] = Math.max(tomb[id] || 0, now);
        }
        // 又被改活（写入比墓碑新）→ 撤销墓碑，免得刚恢复的书又被判死
        for (const [id, ts] of cur) if (tomb[id] && ts > tomb[id]) delete tomb[id];

        /* 关闭的范围**照常记账、只是不上报**。若这里直接 `continue`，
         * 「关掉同步 → 删了几本书 → 重新打开」就会因为记账被清空而认不出这几处删除，
         * 表现是那几本书从云端又回来了。 */
        const delta = enabled
          ? items.filter(it => force || prevPush[String(it.id)] === undefined || stampOf(it) > prevPush[String(it.id)])
          : [];
        if (enabled) {
          changed += delta.length;
          if (JSON.stringify(tomb) !== JSON.stringify(prevTomb)) tombDirty = true;
          killTotal += killed;
          prevTotal += Object.keys(prevPush).length;
        }
        plan[c.name] = { enabled, tomb, items: delta };
      }

      /* 🔴 删除速率闸门（2026-11-26 事故的第二道）。一次同步把「大半」条目判死，
       * 几乎必然是本地没读全（白屏 / 清缓存 / 初始化失败 / 换设备），而不是用户手动删。
       * 此时拒绝上报，云端保持原样。阈值取 2/3：真删一两本永远放行，全量清空必被拦。
       * force 可绕过 —— 「清空云端」之后的重建走这条路，不能把自己锁死。 */
      if (!force && killTotal >= 2 && killTotal >= Math.ceil(prevTotal * 2 / 3)) {
        st.dirty = true;              // 保留待同步，别把用户真实改动一起丢掉
        st.blockedAt = Date.now();
        setStatus(`已阻止一次异常删除（${killTotal}/${prevTotal} 项）：本地书架可能没加载完整，云端数据已保护`, true);
        return { ok: false, reason: 'too-many-deletions', blocked: killTotal };
      }

      if (!force && !changed && !tombDirty) { st.dirty = false; return { ok: true, skipped: true }; }

      const payload = {};
      for (const c of COLLECTIONS) {
        payload[c.name] = { items: plan[c.name].items, tombstones: plan[c.name].enabled ? plan[c.name].tomb : {} };
      }

      const res = await api('/api/sync', { method: 'PUT', body: force ? { collections: payload, force: true } : { collections: payload }, keepalive });
      if (!res.ok) {
        if (res.status === 401) {
          st.user = null;
          const r = readRec(); r.loggedIn = false; writeRec(r);
          setStatus('登录已失效，请重新登录', true);
        } else if (res.status === 409 && res.json && res.json.code === 'TOO_MANY_DELETIONS') {
          /* 服务端兜底拦下：客户端闸门可能被 App / 别的设备绕过，或本地记账与服务端不同步。 */
          st.blockedAt = Date.now();
          setStatus(res.json.error || '云端已阻止本次批量删除', true);
        } else if (res.netError) setStatus('网络不通，稍后自动重试', true);
        else setStatus('同步失败：' + ((res.json && res.json.error) || ('HTTP ' + res.status)), true);
        return { ok: false, status: res.status };
      }

      const cols = (res.json && res.json.collections) || {};
      await applyMerged(cols, sc);

      /* 记账。三条规则各自有理由：
       *   pushed —— 必须是**应用之后**的快照：那才是与云端一致的那一份；
       *            关闭的范围置空，这样重新打开时会整份补传（不会漏掉本地新增的书）。
       *   tomb   —— 开启的范围照抄服务端口径（它才是权威）；关闭的范围沿用本地累积值。 */
      const next = readRec();
      next.account = st.user.username;
      next.loggedIn = true;
      next.revision = res.json.revision;
      next.lastSyncAt = Date.now();
      next.remoteBytes = res.json.bytes || 0;
      next.scopes = sc;
      next.pushed = {}; next.tomb = {};
      for (const c of COLLECTIONS) {
        if (plan[c.name].enabled) {
          next.pushed[c.name] = snapshot(c.name);
          next.tomb[c.name] = (cols[c.name] && cols[c.name].tombstones) || {};
        } else {
          next.pushed[c.name] = {};
          next.tomb[c.name] = plan[c.name].tomb;
        }
      }
      writeRec(next);
      st.dirty = false;
      const total = sumStats(res.json.stats, 'total');
      setStatus(total ? `已同步，云端现有 ${total} 条` : '已同步');
      return { ok: true, revision: res.json.revision };
    })();
    try { return await st.inflight; } finally { st.inflight = null; }
  }

  const sumStats = (stats, field) => {
    if (!stats) return 0;
    let n = 0;
    for (const k of Object.keys(stats)) n += (stats[k] && stats[k][field]) || 0;
    return n;
  };

  /* 把服务端算出的全量结果应用到本地。
   * 顺序很关键：先取「当前正在读的书 / 批量选中的书」的 id，替换数组后再按 id 找回下标 ——
   * 直接替换会让 state.current.book（书架下标）与 shelfSelect（下标集合）指到别的书上。 */
  async function applyMerged(cols, sc) {
    const s = appState();
    if (!s) return;
    st.applying = true;
    try {
      const curBookId = s.current && s.current.book >= 0 && s.books[s.current.book] ? s.books[s.current.book].id : null;

      for (const c of COLLECTIONS) {
        if (!sc[c.name] || !cols[c.name]) continue;
        const incoming = Array.isArray(cols[c.name].items) ? cols[c.name].items : [];
        const local = collectionItems(c.name);
        const byId = new Map();
        for (const it of local) if (it && it.id !== undefined) byId.set(String(it.id), it);

        const next = incoming.map(m => {
          const mId = m && m.id;
          if (mId === undefined || mId === null) return null;
          const l = byId.get(String(mId));
          if (!l) return m;                       // 别的设备新增的，本地没有 → 直接用
          const merged = { ...l, ...m };          // 云端为准
          for (const k of DEVICE_LOCAL) if (k in l) merged[k] = l[k]; // 设备本地字段留本地的
          return merged;
        }).filter(Boolean);

        if (c.name === 'books') {
          // 与 db.get('books') 一致：按 addedAt 升序，保证刷新前后顺序相同
          next.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
          s.books = next;
          /* state.shelfSelect 装的是**书的 id**（见 renderBooks 里的 `sel.has(b.id)`），
           * 不是下标 —— 所以替换数组不会让它失效，无需重映射。
           * 只有 state.current.book（下标）会失准，下面按 id 找回。 */
          if (curBookId) {
            const idx = next.findIndex(b => b.id === curBookId);
            if (idx >= 0 && s.current) s.current.book = idx;
          }
        } else {
          next.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); // 最近阅读按时间倒序
          s.recent = next;
        }
      }

      // 落库：books 走串行写队列（与其它写书架的地方共用一条链，避免互相覆盖）
      if (typeof saveBooksQueue === 'function') await saveBooksQueue();
      else if (typeof db !== 'undefined' && db.put) await db.put('books', s.books);
      // recent 用整体重建：可能有条目被别的设备删掉，逐条 put 不会删掉多余的
      if (typeof db !== 'undefined') {
        if (db.clearRecent) await db.clearRecent();
        for (const it of (s.recent || [])) if (db.putRecent) await db.putRecent(it);
      }
      if (typeof renderAll === 'function') renderAll();
    } finally {
      st.applying = false;
    }
  }

  /* 本地改动通知：app.js 的 db 写入点会调它。
   * 这里**不判断改了哪个集合** —— 判断「有没有变化」的成本已经由 syncNow 的 diff 承担，
   * 在写入点做集合级判断反而会漏掉（比如删书走的是 putAll，看起来像普通写入）。 */
  function markDirty() {
    if (st.applying) return;
    st.dirty = true;
    if (st.user) schedule(PUSH_DEBOUNCE_MS, false);
  }

  function schedule(delay, force) {
    if (!st.user) return;
    clearTimeout(st.timer);
    const rec = readRec();
    const sinceLast = Date.now() - (rec.lastSyncAt || 0);
    // 自动推送有最小间隔：阅读时进度会持续变化，每次都打一次服务端既费流量也没必要
    const wait = force ? delay : Math.max(delay, PUSH_MIN_GAP_MS - sinceLast, 0);
    st.timer = setTimeout(() => { syncNow({ force }).catch(() => {}); }, wait);
  }

  /* ---------- 账号动作 ---------- */

  async function refreshIdentity() {
    const res = await api('/api/account/me');
    if (res.ok && res.json) {
      st.user = res.json.user || null;
      if (res.json.policy) st.policy = { ...st.policy, ...res.json.policy };
      const rec = readRec();
      rec.loggedIn = !!st.user;
      if (st.user) rec.account = st.user.username;
      writeRec(rec);
    }
    paint();
    return st.user;
  }

  async function doSubmit(form) {
    if (st.busy) return;
    const scope = form || document.getElementById('account-card');
    if (!scope) return;
    /* 用 name 取值而不是 id：同一套表单会同时渲染在设置页（#account-form）与首页弹窗
     * （#dlg-account-form），id 前缀不同；按 name 取值则两处共用同一份代码。 */
    const val = n => { const el = scope.querySelector(`[name="${n}"]`); return el ? el.value : ''; };
    /* 弹窗句柄必须在 await 之前抓住：下面的 paint() 会把容器整个重绘（未登录表单 → 已登录面板），
     * scope 那个节点随即脱离文档、父链断开 —— 等 await 回来再 scope.closest('#account-dialog')
     * 只会得到 null，弹窗永远收不起来，它的遮罩挡住后续所有点击（实测把后台入口整段点不动）。 */
    const hostDialog = scope.closest && scope.closest('#account-dialog');

    const username = val('username');
    const password = val('password');
    const invite = val('invite');
    const confirm = val('confirm');
    const isReg = st.form === 'register';
    if (!username.trim() || !password) {
      setStatus('请填写用户名与密码', true);
      focusField(scope, !username.trim() ? 'username' : 'password');
      return;
    }
    /* 注册前先本地拦一道。服务端还会再校验一遍（它才是权威），但本地拦下来能省一次往返，
     * 更不至于让用户用一次次手误去消耗服务端那点限流额度 —— 额度耗光之后，
     * 真正想登录的时候反而被 429 挡住，那是最冤的一种失败。 */
    if (isReg) {
      const badName = badUsername(username);
      if (badName) { setStatus(badName, true); focusField(scope, 'username'); return; }
      const weak = badPassword(password);
      if (weak) { setStatus(weak, true); focusField(scope, 'password'); return; }
      if (password !== confirm) { setStatus('两次输入的密码不一致', true); focusField(scope, 'confirm'); return; }
    }

    st.busy = true;
    setStatus(isReg ? '正在注册…' : '正在登录…');
    try {
      const path = isReg ? '/api/account/register' : '/api/account/login';
      const res = await api(path, { method: 'POST', body: { username: username.trim(), password, invite: invite.trim() || undefined } });
      if (!res.ok || !res.json || !res.json.ok) {
        setStatus((res.json && res.json.error) || (res.netError ? '网络不通，请稍后重试' : '失败：HTTP ' + res.status), true);
        return;
      }
      st.user = res.json.user;
      st.draft = {};   // 密码不留在内存里多存一份；面板马上要切成已登录态，草稿也不再需要
      const rec = readRec();
      const prev = rec.account;
      const same = prev && prev === st.user.username;
      /* 同一账号重新登录：**保留 pushed/tomb 记账** —— 服务端那份与记账仍然对得上，
       *   中间在未登录状态下删掉的书才能被 diff 认出来（否则它们会从云端复活）。
       * 换了账号：记账里的 id 属于上一个账号，对新账号毫无意义，清掉重来。 */
      if (!same) { rec.pushed = {}; rec.tomb = {}; }
      rec.loggedIn = true;
      rec.account = st.user.username;
      writeRec(rec);
      st.form = 'login';
      paint();
      if (prev && !same) {
        setStatus(`这台设备上还有 ${prev} 的本地数据，已一并合并到当前账号`);
      } else {
        setStatus('正在与云端合并…');
      }
      // 强制全量推一次：否则「本地已有、云端没有」的书永远不会出现在云端
      await syncNow({ force: true });
      // 从首页弹窗登录的，成功后把它收起来：用户的目的已达成，不必再看一遍面板
      if (hostDialog) closeDialog();
    } finally {
      st.busy = false;
      paint();
    }
  }

  async function doLogout() {
    await api('/api/account/logout', { method: 'POST' });
    st.user = null;
    // 表单一并复位：换个人登录时不该看见上一个人填到一半的用户名与密码
    st.draft = {}; st.pwOpen = false; st.peek = {};
    const rec = readRec();
    rec.loggedIn = false;
    /* 只改登录标记，**不清 pushed/tomb、更不动本地书架**：
     *   动本地数据 → 退出登录让用户丢书，绝对不行；
     *   清记账    → 未登录期间删掉的书会在下次登录时随云端一起回来（见 doSubmit 的注释）。 */
    writeRec(rec);
    clearTimeout(st.timer);
    setStatus('已退出登录，本地书架保留不变');
  }

  async function doClearCloud() {
    if (!st.user) return;
    const okGo = typeof confirm !== 'function' || confirm('清空云端同步数据？\n\n云端（服务器）上的书架与阅读历史会被删除，这台设备上的本地书架不受影响。\n下次同步时，本地的书会重新上传。');
    if (!okGo) return;
    const res = await api('/api/sync', { method: 'DELETE' });
    if (!res.ok) { setStatus('清空失败：' + ((res.json && res.json.error) || res.status), true); return; }
    const rec = readRec();
    rec.pushed = {}; rec.tomb = {}; rec.revision = 0;
    writeRec(rec);
    setStatus('云端数据已清空');
  }

  function switchForm(mode) {
    st.form = mode === 'register' ? 'register' : 'login';
    st.status = '';
    /* 已填内容**不清**：paint() 重建容器后由 restoreDraft() 从 st.draft 回填。
     * 「填好用户名想改主意去注册，结果一切回空」是注册流失最典型的一步。 */
    paint();
  }

  /* 自助改密码。当前密码只能交给服务端验（本地无从校验），其余三条先在本地说清楚：
   * 新密码强度、两次输入是否一致、是否与旧密码相同 —— 与服务端用的是同一套规则与文案。 */
  async function doChangePassword(form) {
    if (st.busy) return;
    const scope = form || document.getElementById('account-card');
    if (!scope) return;
    const val = n => { const el = scope.querySelector(`[name="${n}"]`); return el ? el.value : ''; };
    const oldPassword = val('oldPassword');
    const newPassword = val('newPassword');
    const pwConfirm = val('pwConfirm');

    if (!oldPassword) { setStatus('请填写当前密码', true); focusField(scope, 'oldPassword'); return; }
    const weak = badPassword(newPassword);
    if (weak) { setStatus(weak, true); focusField(scope, 'newPassword'); return; }
    if (newPassword !== pwConfirm) { setStatus('两次输入的新密码不一致', true); focusField(scope, 'pwConfirm'); return; }
    if (newPassword === oldPassword) { setStatus('新密码不能与当前密码相同', true); focusField(scope, 'newPassword'); return; }

    st.busy = true;
    setStatus('正在修改密码…');
    try {
      const res = await api('/api/account/password', { method: 'POST', body: { oldPassword, newPassword } });
      if (!res.ok || !res.json || !res.json.ok) {
        setStatus((res.json && res.json.error) || (res.netError ? '网络不通，请稍后重试' : '失败：HTTP ' + res.status), true);
        return;
      }
      st.draft = {};
      st.pwOpen = false;
      /* 服务端改完会把其他设备的会话全部作废（改密码的动机通常就是怀疑密码外泄，
       * 不踢等于没改）。踢掉几台要说清楚 —— 否则用户回到另一台设备发现自己被登出了，
       * 只会以为是又出了个 bug。 */
      const kicked = res.json.othersLoggedOut || 0;
      setStatus(kicked > 0 ? `密码已修改，其他 ${kicked} 台设备的登录已失效` : '密码已修改');
    } finally {
      st.busy = false;
      paint();
    }
  }

  /* ---------- 界面 ---------- */

  function fmtTime(ts) {
    if (!ts) return '';
    const d = Date.now() - ts;
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
    const t = new Date(ts);
    return `${t.getMonth() + 1} 月 ${t.getDate()} 日`;
  }

  /* 未登录时的表单要渲染在**两处**：设置页的卡片、以及首页右上角入口打开的弹窗。
   * 用 `p`（id 前缀）区分二者，否则两处同时存在于 DOM 时 getElementById 会撞车。
   * 输入框同时带 name，于是取值一律走 [name=...]，doSubmit 不需要知道自己在哪个容器里。 */
  function guestHtml(p = '') {
    const reg = st.policy.allowRegister;
    const isReg = st.form === 'register';
    return `
      <div class="purify-head">
        <h2 class="purify-title">账号与同步</h2>
        ${reg ? `<div class="account-tabs" role="tablist">
          <button type="button" class="small${isReg ? '' : ' on'}" data-acct="tab-login">登录</button>
          <button type="button" class="small${isReg ? ' on' : ''}" data-acct="tab-register">注册</button>
        </div>` : ''}
      </div>
      <p class="purify-desc">登录后书架与阅读进度会在多台设备之间同步。不登录也能照常使用，数据只保存在这台设备上。</p>
      <form class="account-form" id="${p}account-form" autocomplete="on">
        <input id="${p}account-username" name="username" type="text" placeholder="用户名" aria-label="用户名" autocomplete="username" />
        <div class="account-field">
          <input id="${p}account-password" name="password" type="password" placeholder="${isReg ? '设置密码' : '密码'}" aria-label="密码" autocomplete="${isReg ? 'new-password' : 'current-password'}" />
          ${peekBtn('password')}
        </div>
        ${isReg ? `<div class="account-field">
          <input id="${p}account-confirm" name="confirm" type="password" placeholder="再输一次密码" aria-label="确认密码" autocomplete="new-password" />
          ${peekBtn('confirm')}
        </div>` : ''}
        ${isReg && st.policy.inviteRequired ? `<input id="${p}account-invite" name="invite" type="text" placeholder="邀请码" aria-label="邀请码" />` : ''}
        <button class="primary" type="submit"${st.busy ? ' disabled' : ''}>${isReg ? '注册并登录' : '登录'}</button>
      </form>`;
  }

  function memberHtml() {
    const rec = readRec();
    const sc = scopes();
    const rows = COLLECTIONS.map(c => `
      <label class="account-scope">
        <input type="checkbox" data-acct="scope" data-scope="${c.name}"${sc[c.name] ? ' checked' : ''} />
        <span class="account-scope-name">${esc(c.label)}</span>
        <span class="account-scope-desc">${esc(c.desc)}</span>
      </label>`).join('');
    const bytes = rec.remoteBytes ? `，云端 ${(rec.remoteBytes / 1024).toFixed(1)} KB` : '';
    /* 改密码区：默认收起（低频操作，不该跟「立即同步」抢位置），展开状态存在 st.pwOpen。
     * ⚠️ 表单与输入框都**不带 id**：memberHtml() 会同时渲染进设置页卡片和首页弹窗，
     *    两处 id 相撞会让 getElementById 拿到另一个容器里的框。取值一律走 scope 内的 [name]。 */
    const pwBlock = `
      <div class="account-pw">
        <button type="button" class="small account-pw-toggle" data-acct="pw-open" aria-expanded="${st.pwOpen ? 'true' : 'false'}">${st.pwOpen ? '收起' : '修改密码'}</button>
        ${st.pwOpen ? `<form class="account-pwform" autocomplete="on">
          <div class="account-field">
            <input name="oldPassword" type="password" placeholder="当前密码" aria-label="当前密码" autocomplete="current-password" />
            ${peekBtn('oldPassword')}
          </div>
          <div class="account-field">
            <input name="newPassword" type="password" placeholder="新密码" aria-label="新密码" autocomplete="new-password" />
            ${peekBtn('newPassword')}
          </div>
          <div class="account-field">
            <input name="pwConfirm" type="password" placeholder="再输一次新密码" aria-label="确认新密码" autocomplete="new-password" />
            ${peekBtn('pwConfirm')}
          </div>
          <button class="primary" type="submit"${st.busy ? ' disabled' : ''}>保存新密码</button>
        </form>` : ''}
      </div>`;
    return `
      <div class="purify-head">
        <h2 class="purify-title">账号与同步</h2>
        <label class="purify-enable account-who"><span>已登录</span> <b>${esc(st.user.username)}</b></label>
      </div>
      <p class="purify-desc">书架与阅读进度会在这台设备与云端之间双向同步${esc(bytes)}。</p>
      <div class="account-scopes">${rows}</div>
      <div class="purify-bar">
        <span class="purify-count">${rec.lastSyncAt ? '上次同步：' + esc(fmtTime(rec.lastSyncAt)) : '尚未同步'}</span>
        <button class="secondary" type="button" data-acct="sync"${st.busy ? ' disabled' : ''}>${st.busy ? '同步中…' : '立即同步'}</button>
        <button class="secondary" type="button" data-acct="logout">退出登录</button>
        <button class="secondary danger" type="button" data-acct="clear">清空云端</button>
      </div>
      ${pwBlock}`;
  }

  function statusHtml() {
    if (!st.status) return '';   // 无内容就不占位（沿用全站约定）
    return `<p class="purify-error account-status${st.statusBad ? ' bad' : ''}">${esc(st.status)}</p>`;
  }

  /* 渲染进一个容器：签名相同就不碰 DOM（避免输入框失焦），并恢复光标位置。
   * 返回值 = 这次是否真的重建了 DOM —— 只有重建过才需要把草稿值回填（见 paint）。 */
  function paintInto(el, html) {
    if (!el) return false;
    if (el.dataset.signature === html) return false;
    el.dataset.signature = html;
    const ae = document.activeElement;
    const inScope = !!(ae && el.contains(ae));
    const focusId = inScope ? ae.id : '';
    /* 改密码表单里的输入框**没有 id**（两处渲染会撞车），只认 name —— 焦点恢复必须先按 name 找。 */
    const focusName = inScope && ae.getAttribute ? (ae.getAttribute('name') || '') : '';
    const caret = inScope ? ae.selectionStart : undefined;
    el.innerHTML = html;
    let node = focusName ? el.querySelector(`[name="${focusName}"]`) : null;
    if (!node && focusId) node = document.getElementById(focusId);
    if (node) { node.focus(); try { node.setSelectionRange(caret, caret); } catch { /* 非文本输入 */ } }
    return true;
  }

  /* 把草稿值写回刚重建出来的输入框。
   * 为什么需要：paint() 会把整个面板的 innerHTML 换掉（切「登录/注册」、busy 态变化都会触发），
   * 重建出来的框是空的 —— 用户在登录框填好用户名、点一下「注册」就全没了，
   * 这是最容易让人当场放弃注册的一步。草稿在每次输入时写入（见 onInput），所以这里拿到的是最新值。 */
  function restoreDraft(el) {
    if (!el) return;
    el.querySelectorAll('[name]').forEach(node => {
      const v = st.draft[node.name];
      if (v !== undefined && node.value !== v) node.value = v;
    });
    applyPeek(el);
  }

  /* 「显示密码」是命令式改 input.type 的，不进 HTML 字符串 —— 否则每敲一个字都会改签名、
   * 触发整容器重绘、把光标顶到末尾。代价是重建之后要按 st.peek 重新应用一次。 */
  function applyPeek(el) {
    if (!el) return;
    el.querySelectorAll('[data-acct="peek"]').forEach(btn => {
      const field = btn.closest('.account-field');
      const input = field && field.querySelector('input');
      if (!input) return;
      const on = !!st.peek[btn.dataset.peek];
      input.type = on ? 'text' : 'password';
      btn.textContent = on ? '隐藏' : '显示';
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('aria-label', on ? '隐藏密码' : '显示密码');
    });
  }

  function paint() {
    /* 同一个账户面板渲染到两处：设置页卡片（id 无前缀，回归基准依赖这些选择器）
     * 与首页入口打开的弹窗（前缀 dlg-，避免两处 id 撞车）。 */
    const targets = [
      [document.getElementById('account-card'), (st.user ? memberHtml() : guestHtml()) + statusHtml()],
      [document.getElementById('account-dialog-body'), (st.user ? memberHtml() : guestHtml('dlg-')) + statusHtml()],
    ];
    for (const [el, html] of targets) {
      if (paintInto(el, html)) restoreDraft(el);
    }

    const entry = document.getElementById('account-entry');
    if (entry) {
      // 未登录显示「登录」，已登录显示用户名 —— 状态由文字本身表达，不再叠徽标
      const label = st.user ? st.user.username : '登录';
      if (entry.textContent !== label) entry.textContent = label;
      entry.classList.toggle('signed', !!st.user);
      entry.title = st.user ? '账号与同步' : '登录 / 注册';
    }
  }

  /* ---------- 首页入口与弹窗 ----------
   * 顶栏入口在导航之外（不是 data-page 按钮，不参与切页），点击只负责开合账号弹窗。
   * 弹窗用原生 <dialog>：焦点陷阱、ESC 关闭、::backdrop 都由浏览器给，不必自己写一套。 */
  function dialogEl() { return document.getElementById('account-dialog'); }
  function dialogOpen() { const d = dialogEl(); return !!(d && d.open); }
  function openDialog() {
    const d = dialogEl();
    if (!d) return;
    st.status = '';   // 每次打开清掉上次的残留提示，避免看到已经过期的文案
    if (typeof d.showModal === 'function' && !d.open) d.showModal();
    else d.setAttribute('open', '');
    paint();
  }
  function closeDialog() {
    const d = dialogEl();
    if (!d) return;
    if (typeof d.close === 'function' && d.open) d.close();
    else d.removeAttribute('open');
  }

  /* 把焦点送到出问题的那个框，并全选 —— 用户可以立刻重打，不必先点进去再删一遍。
   *
   * ⚠️ 不能直接拿传进来的 scope 取元素：调用方一律是「setStatus() 之后再 focusField()」，
   * 而 setStatus 会 paint() 把容器内容整个换掉，手里那个 <form> 随即脱离文档 ——
   * 对脱离文档的元素调 focus() 是静默无效的（既不报错，光标也不动）。
   * 稳定的是**容器**（#account-card / #account-dialog-body 只换 innerHTML），所以按容器重取一次。
   * 输入框都没有 id（两处渲染会撞车），只能认 name。 */
  function focusField(scope, name) {
    const host = (scope && scope.closest && scope.closest('#account-card, #account-dialog-body'))
      || document.getElementById('account-card')
      || document.getElementById('account-dialog-body');
    const el = host && host.querySelector(`[name="${name}"]`);
    if (!el) return;
    el.focus();
    try { el.select(); } catch { /* 少数 input type 不支持 select */ }
  }

  /* 只摘掉状态行、不整容器重绘：在输入过程中重建 DOM 会打断输入法与光标。
   * ⚠️ 必须同时作废容器的 signature —— paintInto 认为「签名没变就不用重建」，
   * 而我们已经手动删了节点；不作废的话下次设成同一句提示时它不会再重建，提示就永远不出现了。 */
  function clearStatus() {
    if (!st.status) return;
    st.status = '';
    st.statusBad = false;
    clearTimeout(st.statusTimer);
    for (const id of ['account-card', 'account-dialog-body']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.dataset.signature = '';
      const node = el.querySelector('.account-status');
      if (node) node.remove();
    }
  }

  /* 每次输入都把值记进草稿：paint() 重建容器后靠它回填（切换登录/注册尤其需要），
   * 顺带清掉上一次的错误提示 —— 用户已经动手改了，那条提示就过期了。 */
  function onInput(e) {
    const el = e.target;
    if (!el || !el.name || !el.closest) return;
    if (!el.closest('.account-form, .account-pwform')) return;
    st.draft[el.name] = el.value;
    clearStatus();
  }

  /* 显示 / 隐藏密码：只改这一个 input 的 type，不重建容器（重建会丢光标）。 */
  function togglePeek(btn) {
    const field = btn.closest('.account-field');
    const input = field && field.querySelector('input');
    if (!input) return;
    const name = btn.dataset.peek;
    st.peek[name] = !st.peek[name];
    applyPeek(btn.closest('form') || document);
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* 非文本输入 */ }
  }

  function onClick(e) {
    if (e.target.closest('#account-entry')) { e.preventDefault(); if (dialogOpen()) closeDialog(); else openDialog(); return; }
    if (e.target.closest('#account-dialog-close')) { e.preventDefault(); closeDialog(); return; }
    const el = e.target.closest('[data-acct]');
    if (!el) return;
    const act = el.dataset.acct;
    if (act === 'tab-login') { e.preventDefault(); switchForm('login'); }
    else if (act === 'tab-register') { e.preventDefault(); switchForm('register'); }
    else if (act === 'peek') { e.preventDefault(); togglePeek(el); }
    else if (act === 'pw-open') { e.preventDefault(); st.pwOpen = !st.pwOpen; st.status = ''; paint(); }
    else if (act === 'sync') { e.preventDefault(); st.busy = true; paint(); setStatus('正在同步…'); syncNow({ force: true }).finally(() => { st.busy = false; paint(); }); }
    else if (act === 'logout') { e.preventDefault(); doLogout().catch(() => {}); }
    else if (act === 'clear') { e.preventDefault(); doClearCloud().catch(() => {}); }
  }

  function onChange(e) {
    const el = e.target.closest('[data-acct="scope"]');
    if (!el) return;
    setScope(el.dataset.scope, el.checked);
  }

  function onSubmit(e) {
    /* 按 class 而不是写死 id 识别：账号表单有两处渲染（设置页 #account-form、首页弹窗
     * #dlg-account-form）。写死 id 的话弹窗里的提交会被静默忽略，浏览器随即执行默认提交
     * 把整页刷新一遍 —— 表现成「点了登录，页面闪一下，仍然是未登录状态」。 */
    const form = e.target;
    if (!form || !form.classList) return;
    const fail = err => setStatus('出错：' + (err && err.message || err), true);
    // 改密码表单排在前面判：两者都带 account-form 之外的类，但顺序写反就会掉进下面那个分支
    if (form.classList.contains('account-pwform')) { e.preventDefault(); doChangePassword(form).catch(fail); return; }
    if (!form.classList.contains('account-form')) return;
    e.preventDefault();
    doSubmit(form).catch(fail);
  }

  /* ---------- 生命周期 ---------- */

  /* 登录状态与本地记账的「是否登录过」提示：未登录过的浏览器**一个账号请求都不发**。
   * 这不只是省流量 —— 全站回归里有「缓存命中零网络请求」这类断言，
   * 若每次开页都去打 /api/account/me，会给所有性能基准引入一个额外的启动期请求而把它们打挂。 */
  function boot() {
    paint();
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
    document.addEventListener('submit', onSubmit);
    document.addEventListener('input', onInput);

    // 阅读中途切走/关页面时把进度推上去：keepalive 让请求能在页面卸载后完成
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && st.user && st.dirty) syncNow({ keepalive: true }).catch(() => {});
    });
    window.addEventListener('pagehide', () => {
      if (st.user && st.dirty) syncNow({ keepalive: true }).catch(() => {});
    });

    const rec = readRec();
    if (rec.loggedIn) {
      st.user = rec.account ? { id: '', username: rec.account } : null; // 先用记账里的名字占位，避免界面闪「未登录」
      paint();
      const kick = () => {
        refreshIdentity().then(u => { if (u) schedule(1200, false); }).catch(() => {});
      };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(kick, { timeout: 3000 });
      else setTimeout(kick, 1500);

      /* 兜底推送：本地改动会把推送定时器一次次重置（那是有意的——等阅读停顿下来再推），
       * 但如果用户长时间不停顿地滚动，定时器就永远不会到点。
       * 这个每分钟一次的检查保证「迟早会同步」，同时因为 syncNow 内部会 diff，
       * 没有真实变化时是一个纯本地的空操作，不会产生请求。 */
      setInterval(() => {
        if (st.user && st.dirty && !st.inflight) syncNow({}).catch(() => {});
      }, 60000);
    }
  }

  return { boot, syncNow, markDirty, refreshIdentity, scopes, setScope, openAccount: openDialog, _st: st };
})();

window.YRSync = YRSync;
