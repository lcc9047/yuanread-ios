/* admin-ui.js — 后台控制 · 存储 / 权限 / 界面层
 *
 * 三个模块：
 *   ① 操作日志（OpLog）  写入来自 app.js 的 logOp()（见 admin-core.js），本文件负责持久化、筛选、分页、导出、清空
 *   ② 参数控制（Config） 客户端参数存 IndexedDB `config`，服务端参数存 data/admin-config.json（经 /api/admin/config）
 *   ③ 权限（Auth）       管理员口令 + 会话；写操作（改参数 / 清日志 / 改口令）一律要求已校验
 *
 * 存储降级：IDB 不可用（隐私模式）时，日志与参数镜像到 localStorage，功能不中断，仅去掉索引能力。
 * 生效方式：见 admin-core.js 的参数表 —— client 参数保存后立即作用到运行中的应用（改字号/段数/缓存上限等），
 *           server 参数 PUT 到本地服务后热更（并发数、缓存条数/时长、渲染超时），端口需重启。
 */
(() => {
  const $ = s => document.querySelector(s);
  const LS = { logs: 'yuanread.oplogs', config: 'yuanread.adminConfig', auth: 'yuanread.adminAuth' };
  const SESSION_KEY = 'yuanread.admin.session';
  const REMEMBER_KEY = 'yuanread.admin.remember';
  const MAX_FAIL = 5, LOCK_MS = 60 * 1000;
  const esc = v => (typeof htmlEscape === 'function' ? htmlEscape(v) : String(v == null ? '' : v).replace(/[&<>]/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[x])));

  const A = {
    role: 'viewer', authedUntil: 0, record: null, recordHash: '',
    logs: [], idbOk: true, tab: 'logs',
    filter: { range: 'all', cat: '', result: '', kw: '', page: 1, size: 20 },
    server: { values: {}, spec: [], runtime: null, localOnly: true, error: '' },
    editing: null, // 正在修改口令 / 设置口令的表单状态
    booted: false, msg: { params: '', logs: '' },
    /* 服务端管理权（/api/admin/whoami 的答案）。与浏览器本地口令是**两层不同的门**：
     * 这一层决定「能不能进后台」（服务端说了算、跨设备有效），
     * 本地口令决定「进了之后能不能改参数」（防的是别人用你开着的这台电脑乱改）。 */
    access: { checked: false, admin: false, via: 'none', user: null, session: null, error: '' }
  };

  /* ===================== 工具 ===================== */
  function readLS(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 隐私模式静默 */ } }
  const pad = n => String(n).padStart(2, '0');
  function stamp(ts) {
    const d = new Date(ts);
    if (!ts || isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function relTime(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  }
  const activePageId = () => { const el = document.querySelector('.page.active'); return el ? el.id : ''; };

  /* ===================== ① 操作日志 ===================== */
  const OpLog = (() => {
    let writeQueue = Promise.resolve();

    async function loadAll() {
      const rows = await idb.getAll('oplogs');
      if (rows) { A.idbOk = true; return rows; }
      A.idbOk = false;
      return readLS(LS.logs) || [];
    }
    function record(rec) {
      const r = {
        id: 'lg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
        ts: Date.now(),
        actor: A.role === 'admin' ? 'admin' : 'viewer',
        page: activePageId(),
        cat: rec.cat || 'system',
        action: rec.action || 'unknown',
        target: String(rec.target == null ? '' : rec.target).slice(0, 160),
        result: ['ok', 'fail', 'deny'].includes(rec.result) ? rec.result : 'ok',
        detail: String(rec.detail == null ? '' : rec.detail).slice(0, 400),
        weight: rec.weight || 'normal'
      };
      writeQueue = writeQueue.then(() => persist(r)).catch(() => { });
      return r;
    }
    async function persist(r) {
      A.logs.push(r);
      if (A.idbOk) {
        const ok = await idb.put('oplogs', r);
        if (!ok) A.idbOk = false;
      }
      if (!A.idbOk) writeLS(LS.logs, A.logs);
      await trim();
      // 日志面板可见时即时刷新（否则新增记录要等下次进后台才出现）
      if (isAdminPageVisible() && A.tab === 'logs') renderLogs();
    }
    async function trim() {
      const max = YRConfig.num('log.maxEntries', 1000);
      if (A.logs.length <= max) return 0;
      A.logs.sort((a, b) => a.ts - b.ts);
      const drop = A.logs.splice(0, A.logs.length - max);
      if (A.idbOk) for (const d of drop) await idb.delete('oplogs', d.id);
      else writeLS(LS.logs, A.logs);
      return drop.length;
    }
    // 纯函数筛选：时间范围 / 模块 / 结果 / 关键词（对象 + 详情 + 操作码中文名），供 UI 与单测共用
    function match(log, f) {
      if (f.range && f.range !== 'all') {
        const now = Date.now(), day = 86400000;
        if (f.range === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); if (log.ts < d.getTime()) return false; }
        else if (f.range === '24h' && log.ts < now - day) return false;
        else if (f.range === '7d' && log.ts < now - 7 * day) return false;
        else if (f.range === '30d' && log.ts < now - 30 * day) return false;
      }
      if (f.cat && log.cat !== f.cat) return false;
      if (f.result && log.result !== f.result) return false;
      if (f.kw) {
        const kw = String(f.kw).trim().toLowerCase();
        if (kw) {
          const hay = [log.target, log.detail, log.action, ADMIN_ACTION_LABELS[log.action] || '', log.cat].join(' ').toLowerCase();
          if (!hay.includes(kw)) return false;
        }
      }
      return true;
    }
    const query = f => A.logs.filter(l => match(l, f)).sort((a, b) => b.ts - a.ts);
    async function clear() {
      A.logs = [];
      const ok = await idb.clear('oplogs');
      if (!ok) A.idbOk = false;
      writeLS(LS.logs, []);
      return true;
    }
    const all = () => A.logs;
    return { loadAll, record, query, match, clear, all, trim };
  })();

  /* ===================== ② 权限 ===================== */
  const Auth = (() => {
    async function loadRecord() {
      const rec = await idb.get('auth', 'admin');
      A.record = rec || readLS(LS.auth) || null;
      A.recordHash = A.record ? A.record.hash : '';
      return A.record;
    }
    async function saveRecord(rec) {
      A.record = rec; A.recordHash = rec.hash;
      const ok = await idb.put('auth', rec);
      if (!ok) writeLS(LS.auth, rec);
    }
    async function setup(password) {
      const salt = randomSalt(16);
      const rec = {
        key: 'admin', algo: 'sha256-iter', iter: ADMIN_HASH_ITER, salt,
        hash: hashAdminPassword(password, salt), role: 'admin',
        createdAt: Date.now(), updatedAt: Date.now(), failCount: 0, lockedUntil: 0
      };
      await saveRecord(rec);
      A.role = 'admin'; // 设完口令直接以管理员身份进入本次会话
      A.authedUntil = sessionSave();
      return true;
    }
    async function verify(password) {
      const rec = A.record;
      if (!rec) return { ok: false, error: '尚未设置管理员口令' };
      if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
        return { ok: false, locked: true, error: `口令连续错误次数过多，请 ${Math.ceil((rec.lockedUntil - Date.now()) / 1000)} 秒后重试` };
      }
      const hit = safeEqualHex(hashAdminPassword(password, rec.salt, rec.iter || ADMIN_HASH_ITER), rec.hash);
      if (!hit) {
        rec.failCount = (rec.failCount || 0) + 1;
        if (rec.failCount >= MAX_FAIL) { rec.lockedUntil = Date.now() + LOCK_MS; rec.failCount = 0; }
        await saveRecord(rec);
        const left = rec.lockedUntil > Date.now() ? `（已锁定 ${LOCK_MS / 1000} 秒）` : `（还可尝试 ${MAX_FAIL - rec.failCount} 次）`;
        return { ok: false, error: '口令不正确' + left };
      }
      rec.failCount = 0; rec.lockedUntil = 0;
      await saveRecord(rec);
      A.role = 'admin'; A.authedUntil = sessionSave();
      return { ok: true };
    }
    async function changePassword(oldPw, newPw) {
      const r = await verify(oldPw);
      if (!r.ok) return r;
      const salt = randomSalt(16);
      const rec = { ...A.record, salt, hash: hashAdminPassword(newPw, salt), updatedAt: Date.now(), failCount: 0, lockedUntil: 0 };
      await saveRecord(rec);
      A.authedUntil = sessionSave(); // 口令变更会换 recordHash → 其他标签页的会话自动失效
      return { ok: true };
    }
    async function reset() { // 忘记口令：清掉口令记录，重新设置（本地单机场景的兜底通道）
      A.record = null; A.recordHash = '';
      await idb.delete('auth', 'admin');
      try { localStorage.removeItem(LS.auth); } catch { }
      logout();
    }
    function sessionSave() {
      const hours = YRConfig.num('admin.sessionHours', 8);
      const token = { until: hours > 0 ? Date.now() + hours * 3600e3 : 0, v: A.recordHash };
      try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(token)); } catch { }
      if (hours > 0) writeLS(REMEMBER_KEY, token);
      return token.until;
    }
    function sessionRestore() {
      let t = null;
      try { t = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { }
      if (!t) t = readLS(REMEMBER_KEY);
      if (!t || !A.recordHash || t.v !== A.recordHash) return false;
      if (t.until && t.until < Date.now()) return false;
      A.role = 'admin'; A.authedUntil = t.until || 0;
      return true;
    }
    function logout() {
      A.role = 'viewer'; A.authedUntil = 0;
      try { sessionStorage.removeItem(SESSION_KEY); } catch { }
      try { localStorage.removeItem(REMEMBER_KEY); } catch { }
    }
    const isAdmin = () => A.role === 'admin';
    return { loadRecord, setup, verify, changePassword, reset, logout, isAdmin, sessionRestore, sessionSave };
  })();

  /* ===================== ③ 参数控制 ===================== */
  // 客户端参数 → 运行中的应用。PREF_KEYS 映射到既有偏好通道，其余直接改运行时字段。
  // 注：原先每行还挂一条 EFFECT_NOTES「保存后会发生什么」的说明，与行内的「即时生效/保存即热更」
  // 标记重复，2026-09-13 去模板味时删掉——同一件事不说两遍。
  const PREF_KEYS = { 'reader.fontSize': 'fontSize', 'reader.lineHeight': 'lineHeight', 'reader.paragraphSpacing': 'paragraphSpacing', 'reader.theme': 'theme', 'reader.t2s': 't2sEnabled', 'flow.enabled': 'seamless' };

  const Config = (() => {
    async function loadClient() {
      const rows = await idb.getAll('config');
      const vals = {};
      if (rows && rows.length) { for (const r of rows) if (r && r.key) vals[r.key] = r.value; }
      else { const ls = readLS(LS.config) || {}; for (const [k, v] of Object.entries(ls)) vals[k] = v; }
      YRConfig.load(vals);
      return vals;
    }
    async function putOne(key, value, actor) {
      const rec = { key, value, scope: 'client', updatedAt: Date.now(), updatedBy: actor || A.role };
      const ok = await idb.put('config', rec);
      if (!ok) { const ls = readLS(LS.config) || {}; ls[key] = value; writeLS(LS.config, ls); }
      return true;
    }
    async function save(patch, reason, source) {
      const applied = [], rejected = [];
      for (const [k, raw] of Object.entries(patch || {})) {
        const r = validateParamValue(k, raw);
        if (!r.ok) { rejected.push({ key: k, error: r.error }); continue; }
        const before = YRConfig.get(k);
        if (before === r.value) continue; // 同值不写库、不记变更
        applied.push({ key: k, label: YRConfig.meta(k).label, oldValue: before, newValue: r.value });
      }
      if (!applied.length) return { ok: rejected.length === 0, applied, rejected, noChange: rejected.length === 0 };
      for (const a of applied) { await putOne(a.key, a.newValue, source === 'settings' ? 'user' : A.role); YRConfig.set(a.key, a.newValue); }
      await historyAdd(applied, reason, source);
      applyEffects(applied.map(a => a.key));
      return { ok: true, applied, rejected };
    }
    async function historyAdd(applied, reason, source) {
      const ts = Date.now();
      for (const a of applied) {
        const rec = {
          id: 'ch_' + ts.toString(36) + '_' + Math.random().toString(36).slice(2, 6),
          key: a.key, label: a.label, oldValue: a.oldValue, newValue: a.newValue,
          reason: String(reason || '').slice(0, 200) || '（未填写）',
          source: source || 'admin', actor: source === 'settings' ? '用户（设置页）' : (A.role === 'admin' ? '管理员' : '只读用户'),
          ts, result: 'ok'
        };
        A.history.unshift(rec);
        const ok = await idb.put('configHistory', rec);
        if (!ok) { const ls = readLS(LS.config + '.history') || []; ls.unshift(rec); writeLS(LS.config + '.history', ls.slice(0, 200)); }
      }
      if (A.history.length > 300) A.history.length = 300;
    }
    async function loadHistory() {
      const rows = await idb.getAll('configHistory');
      if (rows && rows.length) A.history = rows.sort((a, b) => b.ts - a.ts).slice(0, 300);
      else A.history = readLS(LS.config + '.history') || [];
      return A.history;
    }
    // 客户端参数真正作用到应用（保存与启动时都走这里，保证「刷新后仍然生效」）
    function applyEffects(keys) {
      const patch = {}, want = new Set(keys || Object.keys(PREF_KEYS));
      for (const [ck, pk] of Object.entries(PREF_KEYS)) if (want.has(ck)) patch[pk] = YRConfig.get(ck);
      if (want.has('purify.enabled') && typeof state !== 'undefined' && state.preferences) {
        const cur = state.preferences.purify || { enabled: true, rules: [] };
        patch.purify = { ...cur, enabled: YRConfig.bool('purify.enabled', true) };
      }
      const cc = (typeof state !== 'undefined') ? state.chapterCache : null;
      if (cc) {
        if (want.has('cache.memMax')) cc.max = YRConfig.num('cache.memMax', cc.max);
        if (want.has('cache.persistMax')) cc.maxPersist = YRConfig.num('cache.persistMax', cc.maxPersist);
        if (want.has('cache.ttlMin')) cc.ttl = YRConfig.num('cache.ttlMin', 10) * 60000;
      }
      const needPrefs = Object.keys(patch).length > 0;
      try {
        if (needPrefs && typeof updatePrefs === 'function') {
          updatePrefs(patch).then(() => {
            if (want.has('reader.t2s') || want.has('purify.enabled')) { if (typeof rerenderCurrentContent === 'function') rerenderCurrentContent(); }
            if (typeof renderPurify === 'function') renderPurify();
          }).catch(err => console.error('[后台] 应用偏好失败:', err));
        }
        if (cc) {
          if (typeof trimCache === 'function') trimCache();
          if (want.has('cache.persistMax') && typeof trimPersistentCache === 'function') trimPersistentCache().catch(() => { });
        }
        if (want.has('flow.maxSegs') && typeof flowTrim === 'function') flowTrim();
        // 预取开关与预取章数变化都要立刻重算并接上预取链：
        // prefetchNext() 内部按当前配置判定——关掉时只刷新状态行（把「下一章已就绪 ✓」撤掉），
        // 打开/调大时立刻抓后续章节（章数调小则等下一次拼接自然收敛，不必回退已抓内容）。
        // ⚠️ 这里曾漏掉 flow.prefetch：它属于「直接改运行时字段」类参数（不在 PREF_KEYS 里），
        // 而 applyEffects 只列了 flow.maxSegs 与 flow.prefetchAhead，于是保存开关后**没有任何副作用**
        // ——表现为「预取开关关不掉、也打不开」，整条预加载功能看起来不可用（刷新后才生效，因为
        // YRConfig 启动时会从 IDB 装载该值）。flow.enabled 走的是 onSeamlessToggle 自己的回调，不受影响。
        if ((want.has('flow.prefetch') || want.has('flow.prefetchAhead')) && typeof prefetchNext === 'function') prefetchNext();
      } catch (err) { console.error('[后台] 参数生效失败:', err); }
    }
    /* --- 服务端参数 --- */
    async function loadServer(force) {
      try {
        const res = await fetch('/api/admin/config', { signal: AbortSignal.timeout(6000), cache: 'no-store' });
        const j = await res.json();
        A.server.spec = Array.isArray(j.spec) ? j.spec : [];
        A.server.values = j.values || {};
        A.server.localOnly = j.localOnly !== false;
        A.server.error = '';
      } catch (err) { A.server.error = '无法连接本地服务：' + (err && err.message ? err.message : err); }
      try {
        const res = await fetch('/api/admin/runtime', { signal: AbortSignal.timeout(6000), cache: 'no-store' });
        A.server.runtime = await res.json();
      } catch (err) { /* 运行时视图拿不到不影响参数读写 */ }
      return A.server;
    }
    async function saveServer(patch, reason) {
      const res = await fetch('/api/admin/config', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: patch }), signal: AbortSignal.timeout(8000)
      });
      const j = await res.json().catch(() => ({ ok: false, error: '响应不是合法 JSON' }));
      if (j.ok) {
        A.server.values = j.values || A.server.values;
        await loadServer();
        await historyAdd((j.applied || []).map(a => {
          const spec = A.server.spec.find(s => s.key === a.key) || {};
          return { key: a.key, label: spec.label || a.key, oldValue: '（服务端）', newValue: a.value };
        }), reason || '通过后台修改服务端参数');
      }
      return j;
    }
    return { loadClient, save, loadHistory, loadServer, saveServer, applyEffects, putOne };
  })();

  /* ===================== 页面渲染 ===================== */
  const isAdminPageVisible = () => { const el = $('#admin'); return !!el && el.classList.contains('active'); };

  function roleChip(id) {
    const attrs = id ? ` id="${id}"` : '';
    if (!A.record) return `<span class="adm-chip warn"${attrs}>未设口令，只读</span>`;
    return Auth.isAdmin()
      ? `<span class="adm-chip ok"${attrs}>管理员${A.authedUntil ? '，至 ' + stamp(A.authedUntil).slice(5, 16) : '，本次会话'}</span>`
      : `<span class="adm-chip"${attrs}>只读</span>`;
  }

  function authCard() {
    if (!A.record) {
      return `<div class="adm-card" id="adm-auth-card">
        <div class="adm-card-head"><div><h2 class="adm-h2">管理员口令</h2></div>${roleChip()}</div>
        <p class="adm-desc">改参数、清日志、改口令都要这个口令。只存在这台浏览器里。</p>
        <form id="admin-setup-form" class="adm-form" autocomplete="off">
          <input id="admin-pw" type="password" autocomplete="new-password" placeholder="口令（至少 6 位）" aria-label="管理员口令" />
          <input id="admin-pw2" type="password" autocomplete="new-password" placeholder="再次输入口令" aria-label="确认口令" />
          <button class="primary" type="submit" id="admin-setup-submit">设口令</button>
        </form>
        <p class="adm-msg" id="admin-auth-msg" hidden></p>
      </div>`;
    }
    if (!Auth.isAdmin()) {
      const locked = A.record.lockedUntil && A.record.lockedUntil > Date.now();
      return `<div class="adm-card" id="adm-auth-card">
        <div class="adm-card-head"><div><h2 class="adm-h2">管理员校验</h2></div>${roleChip()}</div>
        <p class="adm-desc">现在是只读：日志和参数都能看，要改就先校验口令。</p>
        <form id="admin-login-form" class="adm-form" autocomplete="off">
          <input id="admin-login-pw" type="password" autocomplete="current-password" placeholder="管理员口令" aria-label="管理员口令" ${locked ? 'disabled' : ''} />
          <button class="primary" type="submit" id="admin-login-submit" ${locked ? 'disabled' : ''}>校验</button>
          <button class="secondary" type="button" id="admin-forgot">忘记口令</button>
        </form>
        <p class="adm-msg" id="admin-auth-msg" hidden></p>
      </div>`;
    }
    return `<div class="adm-card" id="adm-auth-card">
      <div class="adm-card-head"><div><h2 class="adm-h2">已通过校验</h2></div>${roleChip()}</div>
      <p class="adm-desc">口令设于 ${stamp(A.record.createdAt || A.record.updatedAt)}，最近修改 ${stamp(A.record.updatedAt)}。校验能保持多久见下方 <code>admin.sessionHours</code>（当前 ${YRConfig.num('admin.sessionHours', 8)} 小时）。</p>
      <form id="admin-change-form" class="adm-form" autocomplete="off">
        <input id="admin-old-pw" type="password" autocomplete="current-password" placeholder="原口令" aria-label="原口令" />
        <input id="admin-new-pw" type="password" autocomplete="new-password" placeholder="新口令（至少 6 位）" aria-label="新口令" />
        <button class="secondary" type="submit" id="admin-change-submit">修改口令</button>
        <button class="secondary danger" type="button" id="admin-logout">退出管理员</button>
      </form>
      <p class="adm-msg" id="admin-auth-msg" hidden></p>
    </div>`;
  }

  function tabsHtml() {
    const t = (id, label, n) => `<button class="adm-tab${A.tab === id ? ' active' : ''}" data-adm-tab="${id}" id="admin-tab-${id}">${label}${n != null ? ` <span class="adm-tab-n">${n}</span>` : ''}</button>`;
    return `<div class="adm-tabs" role="tablist">${t('logs', '操作日志', A.logs.length)}${t('params', '常用参数', clientParams().length + A.server.spec.length)}</div>`;
  }
  // 参数字典里 server.* 是「文档 + 校验口径」，实际取值与渲染以服务端 /api/admin/config 的 spec 为准，
  // 因此客户端分组只渲染 scope=client 的项，避免同一参数出现两行（一行读本地、一行读服务端）。
  const clientParams = () => ADMIN_PARAMS.filter(p => p.scope === 'client');

  function logsPanel() {
    const f = A.filter, rows = OpLog.query(f);
    const total = rows.length, pages = Math.max(1, Math.ceil(total / f.size));
    if (f.page > pages) f.page = pages;
    const page = rows.slice((f.page - 1) * f.size, f.page * f.size);
    const cnt = { ok: 0, fail: 0, deny: 0 };
    for (const r of A.logs) cnt[r.result] = (cnt[r.result] || 0) + 1;
    const opt = (v, label, cur) => `<option value="${v}"${cur === v ? ' selected' : ''}>${label}</option>`;
    return `<div class="adm-card">
      <div class="adm-card-head"><div><h2 class="adm-h2">操作日志</h2></div>
        <div class="adm-actions">
          <button class="secondary" id="log-export-json">导出 JSON</button>
          <button class="secondary" id="log-export-csv">导出 CSV</button>
          <button class="secondary danger" id="log-clear"${Auth.isAdmin() ? '' : ' disabled title="需管理员校验后清空"'}>清空日志</button>
        </div>
      </div>
      <p class="adm-desc">谁在什么时候做了什么、成没成${A.idbOk ? '' : '（存储降级：localStorage）'}。记录范围与保留条数见「常用参数」。</p>
      <div class="adm-filters">
        <label>时间范围<select id="log-filter-range">${opt('all', '全部', f.range)}${opt('today', '今天', f.range)}${opt('24h', '近 24 小时', f.range)}${opt('7d', '近 7 天', f.range)}${opt('30d', '近 30 天', f.range)}</select></label>
        <label>模块<select id="log-filter-cat">${opt('', '全部模块', f.cat)}${Object.entries(ADMIN_CAT_LABELS).map(([k, v]) => opt(k, v, f.cat)).join('')}</select></label>
        <label>结果<select id="log-filter-result">${opt('', '全部结果', f.result)}${Object.entries(ADMIN_RESULT_LABELS).map(([k, v]) => opt(k, v, f.result)).join('')}</select></label>
        <label>关键词<input id="log-filter-kw" type="search" placeholder="对象 / 详情 / 操作名" value="${esc(f.kw)}" /></label>
        <button class="secondary" id="log-filter-reset">重置</button>
      </div>
      <p class="adm-stat" id="log-stat">共 <b>${A.logs.length}</b> 条日志，筛出 <b>${total}</b> 条（成功 ${cnt.ok || 0}，失败 ${cnt.fail || 0}，被拒 ${cnt.deny || 0}）</p>
      <div class="adm-table-wrap">
        <table class="adm-table" id="log-table"><thead><tr><th>时间</th><th>身份</th><th>模块</th><th>操作类型</th><th>对象</th><th>结果</th><th>详情</th></tr></thead>
        <tbody id="log-tbody">${page.length ? page.map(logRow).join('') : `<tr><td colspan="7" class="adm-empty">没有符合条件的日志</td></tr>`}</tbody></table>
      </div>
      <nav class="adm-pager" id="log-pager">${pagerHtml(f.page, pages)}</nav>
    </div>`;
  }
  function logRow(l) {
    const label = ADMIN_ACTION_LABELS[l.action] || l.action;
    return `<tr data-log-id="${l.id}">
      <td class="adm-nowrap" title="${stamp(l.ts)}">${stamp(l.ts).slice(5)}<span class="adm-dim"> · ${relTime(l.ts)}</span></td>
      <td>${l.actor === 'admin' ? '<span class="adm-chip ok">管理员</span>' : '<span class="adm-chip">只读</span>'}</td>
      <td>${ADMIN_CAT_LABELS[l.cat] || l.cat}</td>
      <td>${esc(label)}<span class="adm-dim adm-code">${esc(l.action)}</span></td>
      <td>${esc(l.target) || '<span class="adm-dim">—</span>'}</td>
      <td><span class="adm-res ${l.result}">${ADMIN_RESULT_LABELS[l.result] || l.result}</span></td>
      <td class="adm-detail">${esc(l.detail) || '<span class="adm-dim">—</span>'}</td>
    </tr>`;
  }
  function pagerHtml(cur, pages) {
    if (pages <= 1) return `<span class="adm-dim">共 1 页</span>`;
    const btns = [];
    btns.push(`<button class="secondary" data-log-pg="${cur - 1}"${cur <= 1 ? ' disabled' : ''}>上一页</button>`);
    const win = [1, cur - 1, cur, cur + 1, pages].filter((p, i, a) => p >= 1 && p <= pages && a.indexOf(p) === i).sort((a, b) => a - b);
    let last = 0;
    for (const p of win) {
      if (p - last > 1) btns.push('<span class="adm-dim">…</span>');
      btns.push(`<button class="secondary${p === cur ? ' active' : ''}" data-log-pg="${p}">${p}</button>`);
      last = p;
    }
    btns.push(`<button class="secondary" data-log-pg="${cur + 1}"${cur >= pages ? ' disabled' : ''}>下一页</button>`);
    btns.push(`<span class="adm-dim">第 ${cur}/${pages} 页</span>`);
    return btns.join('');
  }

  function paramsPanel() {
    const groups = YRConfig.groups;
    const canWrite = Auth.isAdmin();
    const client = groups.map(g => {
      const rows = clientParams().filter(p => p.group === g);
      if (!rows.length) return '';
      return `<div class="adm-group"><h3 class="adm-h3">${g}<span class="adm-dim">（${rows.length} 项）</span></h3>${rows.map(p => paramRow(p, canWrite)).join('')}</div>`;
    }).join('');
    const server = serverGroup(canWrite);
    return `<div class="adm-card">
      <div class="adm-card-head"><div><h2 class="adm-h2">常用参数</h2></div>
        <div class="adm-actions">
          <button class="secondary" id="param-reset-all"${canWrite ? '' : ' disabled'}>全部恢复默认</button>
          <button class="primary" id="param-save-all"${canWrite ? '' : ' disabled'}>保存全部改动</button>
        </div>
      </div>
      <p class="adm-desc">改动即时生效，刷新后保留。每次修改都会记进下面的变更记录。</p>
      <div class="adm-reason">
        <label>修改原因（必填）<input id="param-reason" type="text" placeholder="例如：按客服反馈调小同时保留章数" value="${esc(A.reason || '')}" ${canWrite ? '' : 'disabled'} /></label>
      </div>
      <div id="param-msg" class="adm-msg" hidden></div>
      ${canWrite ? '' : `<p class="adm-msg warn">先完成口令校验才能改参数。</p>`}
      <div id="param-rows">${client}</div>
      ${server}
      <div class="adm-group"><h3 class="adm-h3">变更记录<span class="adm-dim">（最近 ${A.history.length} 条）</span></h3>
        <div class="adm-table-wrap"><table class="adm-table" id="param-history"><thead><tr><th>时间</th><th>参数</th><th>变更</th><th>原因</th><th>操作人</th></tr></thead>
        <tbody>${A.history.length ? A.history.map(historyRow).join('') : `<tr><td colspan="5" class="adm-empty">还没有修改记录</td></tr>`}</tbody></table></div>
      </div>
    </div>`;
  }
  function paramRow(p, canWrite) {
    const v = YRConfig.get(p.key);
    let input;
    if (p.type === 'bool') {
      input = `<select data-param-input${canWrite ? '' : ' disabled'}><option value="true"${v === true ? ' selected' : ''}>开</option><option value="false"${v === false ? ' selected' : ''}>关</option></select>`;
    } else if (p.type === 'enum') {
      const names = { paper: '纸张米白', mint: '浅薄荷', night: '夜间深色', all: '全部记录', key: '关键操作', core: '仅后台与权限' };
      input = `<select data-param-input${canWrite ? '' : ' disabled'}>${p.options.map(o => `<option value="${o}"${v === o ? ' selected' : ''}>${esc(names[o] || o)}</option>`).join('')}</select>`;
    } else {
      input = `<input data-param-input type="number" min="${p.min}" max="${p.max}" step="${p.step || 1}" value="${v}"${canWrite ? '' : ' disabled'} />`;
    }
    return `<div class="adm-row" data-param-key="${p.key}">
      <div class="adm-row-main">
        <div class="adm-row-name"><b>${p.label}</b><code>${p.key}</code><span class="adm-chip ${p.effect === 'instant' ? 'ok' : p.effect === 'hot' ? 'warn' : ''}">${p.effect === 'instant' ? '即时生效' : p.effect === 'hot' ? '保存即热更' : '重启后生效'}</span></div>
        ${p.desc ? `<div class="adm-row-desc">${p.desc}</div>` : ''}
      </div>
      <div class="adm-row-edit">
        ${input}${p.unit ? `<span class="adm-unit">${p.unit}</span>` : ''}
        <button class="secondary" data-param-save${canWrite ? '' : ' disabled'}>保存</button>
        <button class="secondary" data-param-reset${canWrite ? '' : ' disabled'}>默认</button>
      </div>
      <div class="adm-row-meta">默认 <b>${p.def}</b>${p.type === 'number' ? `，范围 ${p.min}~${p.max}` : ''}，当前 <b data-param-cur>${v}</b></div>
    </div>`;
  }
  function serverGroup(canWrite) {
    const rt = A.server.runtime;
    const rows = A.server.spec.length ? A.server.spec.map(s => {
      const v = A.server.values[s.key];
      const canEdit = canWrite && A.server.localOnly && s.effect !== 'restart';
      return `<div class="adm-row" data-server-key="${s.key}">
        <div class="adm-row-main">
          <div class="adm-row-name"><b>${s.label}</b><code>${s.key}</code><span class="adm-chip ${s.effect === 'hot' ? 'ok' : ''}">${s.effect === 'hot' ? '保存即热更' : '重启后生效'}</span></div>
          ${s.effect === 'restart' ? '<div class="adm-row-desc">写入配置文件，重启服务后生效</div>' : ''}
        </div>
        <div class="adm-row-edit">
          <input data-param-input type="number" min="${s.min}" max="${s.max}" step="${s.step || 1}" value="${v}"${canEdit ? '' : ' disabled'} />
          ${s.unit ? `<span class="adm-unit">${s.unit}</span>` : ''}
          <button class="secondary" data-param-save${canEdit ? '' : ' disabled'}>保存</button>
          <button class="secondary" data-param-reset${canEdit ? '' : ' disabled'}>默认</button>
        </div>
        <div class="adm-row-meta">默认 <b>${s.def}</b>，范围 ${s.min}~${s.max}，文件值 <b>${v}</b></div>
      </div>`;
    }).join('') : `<p class="adm-msg warn">本地服务没连上（${esc(A.server.error || '接口无响应')}）。用 <code>node server.js</code> 启动后刷新。</p>`;
    const rtHtml = rt ? `<div class="adm-runtime">
      <div><span class="adm-dim">运行时长</span><b>${Math.floor(rt.uptimeSec / 60)} 分 ${rt.uptimeSec % 60} 秒</b></div>
      <div><span class="adm-dim">实际监听端口</span><b>${rt.listeningPort}</b></div>
      <div><span class="adm-dim">并发渲染</span><b>${rt.render.running}/${rt.render.limit}</b>${rt.render.queued ? `<span class="adm-dim">（排队 ${rt.render.queued}）</span>` : ''}</div>
      <div><span class="adm-dim">渲染缓存</span><b>${rt.cache.renderEntries}/${rt.cache.maxEntries}</b></div>
      <div><span class="adm-dim">允许域名</span><b>${rt.sources.allowedHosts}</b></div>
      <div><span class="adm-dim">Node</span><b>${esc(rt.node)}</b></div>
    </div>` : '';
    return `<div class="adm-group"><h3 class="adm-h3">本地服务（server.js）${A.server.localOnly ? '' : '<span class="adm-chip warn">非本机访问，只读</span>'}</h3>
      <div class="adm-actions"><button class="secondary" id="server-refresh">刷新运行时视图</button></div>
      ${rtHtml}${rows}</div>`;
  }
  function historyRow(h) {
    return `<tr><td class="adm-nowrap">${stamp(h.ts).slice(5, 16)}</td>
      <td>${esc(h.label || h.key)}<span class="adm-dim adm-code">${esc(h.key)}</span></td>
      <td><span class="adm-old">${esc(String(h.oldValue))}</span> → <span class="adm-new">${esc(String(h.newValue))}</span></td>
      <td class="adm-detail">${esc(h.reason)}</td>
      <td>${esc(h.actor || '')}${h.source === 'settings' ? '<span class="adm-dim">，来自设置页</span>' : ''}</td></tr>`;
  }

  async function render() {
    const box = $('#admin');
    if (!box) return;
    box.innerHTML = `
      <div class="section-head"><div><h1>后台</h1></div>
        <div class="adm-actions">${roleChip('admin-head-chip')}<button class="secondary" id="admin-refresh">刷新</button></div></div>
      ${authCard()}
      ${tabsHtml()}
      <div id="admin-panel-logs"${A.tab === 'logs' ? '' : ' hidden'}>${A.tab === 'logs' ? logsPanel() : ''}</div>
      <div id="admin-panel-params"${A.tab === 'params' ? '' : ' hidden'}>${A.tab === 'params' ? paramsPanel() : ''}</div>`;
  }
  // 局部刷新：只重画与数据相关的部分，避免整页重绘导致输入框失焦
  function paintLogs() { const box = $('#admin-panel-logs'); if (box) box.innerHTML = A.tab === 'logs' ? logsPanel() : ''; }
  function paintParams() { const box = $('#admin-panel-params'); if (box) box.innerHTML = A.tab === 'params' ? paramsPanel() : ''; }
  function paintAuth() {
    const cur = $('#adm-auth-card');
    if (!cur) { render(); return; }
    cur.outerHTML = authCard();
    const head = $('#admin-head-chip');
    if (head) head.outerHTML = roleChip('admin-head-chip');
    const logsBtn = $('#log-clear'), saveAll = $('#param-save-all'), resetAll = $('#param-reset-all'), reason = $('#param-reason');
    const canWrite = Auth.isAdmin();
    if (logsBtn) logsBtn.disabled = !canWrite;
    if (saveAll) saveAll.disabled = !canWrite;
    if (resetAll) resetAll.disabled = !canWrite;
    if (reason) reason.disabled = !canWrite;
    if (A.tab === 'params') paintParams();
  }
  // 顶部/卡片内的提示行：#log-stat 与 #param-msg 各自承载文案，kind 决定配色（ok/err/warn）
  function msg(where, text, kind) {
    const el = where === 'logs' ? $('#log-stat') : $('#param-msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = (where === 'logs' ? 'adm-stat ' : 'adm-msg ') + (kind || '');
    if (where !== 'logs') el.hidden = !text;
  }

  function renderLogs() { if ($('#log-tbody')) paintLogs(); }

  /* ===================== 服务端权限门 =====================
   * 进后台前先问服务端「我是谁、有没有管理权」。判据与服务端 authz.resolve **同源**
   * （/api/admin/whoami 返回的就是它的结果），因此不会出现「界面放行、点下去却 403」的矛盾。 */
  async function checkAccess() {
    try {
      const res = await fetch('/api/admin/whoami', { signal: AbortSignal.timeout(6000), cache: 'no-store' });
      const j = await res.json();
      A.access = {
        checked: true, admin: j.admin === true, via: j.via || 'none',
        user: j.user || null, session: j.session || null, error: '',
      };
    } catch (err) {
      /* 拿不到答案时**按无权限处理**：后台是管理面，宁可让人多登一次，
       * 也不能因为一次探针请求失败就把运行时视图与参数面板敞开放出去。 */
      A.access = {
        checked: true, admin: false, via: 'none', user: null, session: null,
        error: '无法确认管理权：' + (err && err.message || err),
      };
    }
    return A.access;
  }

  /* 未通过校验时，后台页只渲染这一张卡片 —— 运行时、参数、日志都不进 DOM。 */
  function renderDenied(acc) {
    const box = $('#admin');
    if (!box) return;
    const signed = !!(acc.session && acc.session.username);
    const why = acc.error
      ? esc(acc.error)
      : signed
        ? `当前登录的是 ${esc(acc.session.username)}，不是管理员账号。`
        : '后台只对管理员开放，请先用管理员账号登录。';
    const actions = signed
      ? '<button class="secondary" id="adm-denied-out">退出登录</button>'
      : '<button class="primary" id="adm-denied-login">去登录</button>';
    box.innerHTML = `
      <div class="section-head"><div><h1>后台</h1></div></div>
      <div class="adm-card adm-denied">
        <div class="adm-card-head"><div><h2 class="adm-h2">需要管理员身份</h2></div><span class="adm-chip warn">未通过校验</span></div>
        <p class="adm-desc">${why}</p>
        <div class="adm-actions">${actions}</div>
      </div>`;
  }

  /* ===================== 事件绑定 ===================== */
  async function onPageShow() {
    // 权限门放在最前：没有管理权就到此为止，既不加载本地数据、也不写「后台已加载」日志
    const acc = await checkAccess();
    if (!acc.admin) return renderDenied(acc);
    if (!A.booted) await boot();
    await Promise.all([Config.loadHistory(), Config.loadServer()]);
    await render();
  }
  async function boot() {
    if (A.booted) return;
    A.booted = true;
    await Auth.loadRecord();
    await Config.loadClient();
    // 日志按 id 去重合并：boot 期间若已有操作写入（A.logs 已增长），不能简单覆盖
    const loaded = await OpLog.loadAll();
    const seen = new Set(loaded.map(l => l.id));
    for (const l of A.logs) if (!seen.has(l.id)) loaded.push(l);
    A.logs = loaded;
    await OpLog.trim();
    Auth.sessionRestore();
    Config.applyEffects(); // 启动即让已保存的参数生效（刷新后仍成立）
    A.history = [];
    // 控制台加载是「明细级」系统事件：默认级别（key）不落库，避免每次刷新都写一条占满操作日志；级别切到「全部」时才可见
    logOp('system', 'admin.enter', '后台控制台已加载', 'ok', `已登录=${Auth.isAdmin() ? '是' : '否'}，日志 ${A.logs.length} 条`, 'low');
  }

  function bindAdmin() {
    const root = document.body;
    root.addEventListener('submit', e => {
      const f = e.target;
      if (f.id === 'admin-setup-form') { e.preventDefault(); doSetup(); }
      else if (f.id === 'admin-login-form') { e.preventDefault(); doLogin(); }
      else if (f.id === 'admin-change-form') { e.preventDefault(); doChangePassword(); }
    });
    root.addEventListener('click', e => {
      const t = e.target;
      // 权限门上的两个动作：去登录（打开首页的账号弹窗）、退出登录（换账号重试）
      if (t.closest('#adm-denied-login')) { if (window.YRSync && YRSync.openAccount) YRSync.openAccount(); return; }
      if (t.closest('#adm-denied-out')) {
        fetch('/api/account/logout', { method: 'POST' }).then(() => onPageShow()).catch(() => { });
        return;
      }
      const tab = t.closest('[data-adm-tab]');
      if (tab) { A.tab = tab.dataset.admTab; render().then(() => { if (A.tab === 'params') loadParamsData(); }); return; }
      if (t.closest('#admin-refresh')) { onPageShow(); return; }
      if (t.closest('#admin-logout')) { Auth.logout(); logOp('auth', 'auth.logout', '管理员退出', 'ok', '', 'core'); paintAuth(); return; }
      if (t.closest('#admin-forgot')) { doForgot(); return; }
      if (t.closest('#log-filter-reset')) { A.filter = { ...A.filter, range: 'all', cat: '', result: '', kw: '', page: 1 }; paintLogs(); return; }
      const pg = t.closest('[data-log-pg]');
      if (pg && !pg.disabled) { A.filter.page = Math.max(1, +pg.dataset.logPg || 1); paintLogs(); return; }
      if (t.closest('#log-export-json')) { exportLogs('json'); return; }
      if (t.closest('#log-export-csv')) { exportLogs('csv'); return; }
      if (t.closest('#log-clear')) { doClearLogs(t.closest('#log-clear')); return; }
      if (t.closest('#server-refresh')) { Config.loadServer().then(() => paintParams()); return; }
      const save = t.closest('[data-param-save]');
      if (save) { doSaveRow(save); return; }
      const reset = t.closest('[data-param-reset]');
      if (reset) { doResetRow(reset); return; }
      if (t.closest('#param-save-all')) { doSaveAll(); return; }
      if (t.closest('#param-reset-all')) { doResetAll(); return; }
    });
    // 筛选：下拉即时生效，关键词输入 200ms 防抖
    root.addEventListener('change', e => {
      const id = e.target.id;
      if (id === 'log-filter-range') { A.filter.range = e.target.value; A.filter.page = 1; paintLogs(); }
      else if (id === 'log-filter-cat') { A.filter.cat = e.target.value; A.filter.page = 1; paintLogs(); }
      else if (id === 'log-filter-result') { A.filter.result = e.target.value; A.filter.page = 1; paintLogs(); }
    });
    root.addEventListener('input', e => {
      if (e.target.id === 'log-filter-kw') {
        A.filter.kw = e.target.value; A.filter.page = 1;
        clearTimeout(bindAdmin._kw);
        bindAdmin._kw = setTimeout(paintLogs, 200);
      } else if (e.target.id === 'param-reason') { A.reason = e.target.value; }
    });
  }
  async function loadParamsData() { await Config.loadHistory(); paintParams(); }

  /* ---- 权限交互 ---- */
  async function doSetup() {
    const pw = ($('#admin-pw') || {}).value || '', pw2 = ($('#admin-pw2') || {}).value || '';
    const bad = pw.length < 6 ? '口令至少 6 位' : (pw !== pw2 ? '两次输入的口令不一致' : '');
    if (bad) { logOp('auth', 'auth.setup', '设置管理员口令', 'fail', bad, 'core'); return showAuthMsg(bad, 'err'); }
    await Auth.setup(pw);
    logOp('auth', 'auth.setup', '设置管理员口令', 'ok', '首个管理员口令已建立', 'core');
    paintAuth();
    showAuthMsg('口令已设置，当前身份：管理员', 'ok');
  }
  async function doLogin() {
    const pw = ($('#admin-login-pw') || {}).value || '';
    if (!pw) return showAuthMsg('请输入口令', 'err');
    const r = await Auth.verify(pw);
    if (!r.ok) { logOp('auth', 'auth.login', '管理员校验', 'fail', r.error, 'core'); paintAuth(); showAuthMsg(r.error, 'err'); return; }
    logOp('auth', 'auth.login', '管理员校验', 'ok', `会话至 ${A.authedUntil ? stamp(A.authedUntil) : '本次会话结束'}`, 'core');
    paintAuth();
    showAuthMsg('校验通过，已进入管理员模式', 'ok');
  }
  async function doChangePassword() {
    const oldPw = ($('#admin-old-pw') || {}).value || '', newPw = ($('#admin-new-pw') || {}).value || '';
    if (newPw.length < 6) { logOp('auth', 'auth.change', '修改管理员口令', 'fail', '新口令不足 6 位', 'core'); return showAuthMsg('新口令至少 6 位', 'err'); }
    const r = await Auth.changePassword(oldPw, newPw);
    if (!r.ok) { logOp('auth', 'auth.change', '修改管理员口令', 'fail', r.error, 'core'); return showAuthMsg(r.error, 'err'); }
    logOp('auth', 'auth.change', '修改管理员口令', 'ok', '口令已更新，其他标签页会话失效', 'core');
    showAuthMsg('口令已更新', 'ok');
  }
  async function doForgot() {
    if (!confirm('清掉本机保存的口令，之后重新设置。\n日志和参数不受影响。\n确认重置？')) {
      logOp('auth', 'auth.reset', '重置管理员口令', 'deny', '用户在确认框取消', 'core');
      return;
    }
    await Auth.reset();
    logOp('auth', 'auth.reset', '管理员口令', 'ok', '口令已清除，重新设置即可（日志与参数保留）', 'core');
    paintAuth();
    showAuthMsg('口令已重置，请重新设置', 'warn');
  }
  function showAuthMsg(text, kind) {
    const el = $('#admin-auth-msg');
    if (!el) return;
    el.textContent = text;
    el.className = 'adm-msg ' + (kind || '');
    el.hidden = false;
  }

  /* ---- 日志交互 ---- */
  function logsToCSV(rows) {
    const head = ['时间', '角色', '模块', '操作类型', '操作码', '对象', '结果', '详情'];
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [head.join(',')];
    for (const l of rows) lines.push([stamp(l.ts), l.actor, ADMIN_CAT_LABELS[l.cat] || l.cat, ADMIN_ACTION_LABELS[l.action] || l.action, l.action, l.target, ADMIN_RESULT_LABELS[l.result] || l.result, l.detail].map(q).join(','));
    return '\ufeff' + lines.join('\r\n'); // BOM：Excel 打开中文不乱码
  }
  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }
  function exportLogs(kind) {
    const rows = OpLog.query(A.filter);
    const stampStr = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    if (kind === 'csv') download(`yuanread-oplog-${stampStr}.csv`, logsToCSV(rows), 'text/csv;charset=utf-8');
    else download(`yuanread-oplog-${stampStr}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), filter: A.filter, count: rows.length, logs: rows }, null, 2), 'application/json');
    logOp('log', 'log.export', `导出 ${rows.length} 条日志`, 'ok', `格式 ${kind.toUpperCase()}`, 'core');
    msg('logs', `已导出 ${rows.length} 条日志（${kind.toUpperCase()}）`, 'ok');
  }
  async function doClearLogs(btn) {
    if (!Auth.isAdmin()) { logOp('log', 'log.clear', '清空操作日志', 'deny', '未通过管理员校验', 'core'); return paintLogs(); }
    if (btn && btn.disabled) return;
    const n = A.logs.length;
    if (!confirm(`清空全部 ${n} 条日志？不可撤销。`)) { logOp('log', 'log.clear', '清空操作日志', 'deny', '用户在确认框取消', 'core'); return; }
    await OpLog.clear();
    logOp('log', 'log.clear', '操作日志', 'ok', `已清空 ${n} 条（本条是清空后写的）`, 'core');
    await render();
  }

  /* ---- 参数交互 ---- */
  function readRowValue(row) {
    const input = row.querySelector('[data-param-input]');
    if (!input) return undefined;
    return input.value;
  }
  async function doSaveRow(btn) {
    const row = btn.closest('.adm-row');
    if (!row) return;
    const key = row.dataset.paramKey || row.dataset.serverKey;
    const isServer = !!row.dataset.serverKey;
    if (!Auth.isAdmin()) { logOp('config', 'config.update', key, 'deny', '未通过管理员校验', 'core'); return msg('params', '只读模式：请先完成管理员校验', 'err'); }
    const reason = ($('#param-reason') || {}).value || '';
    if (String(reason).trim().length < 2) { logOp('config', 'config.update', key, 'fail', '未填写修改原因', 'core'); return msg('params', '先填修改原因（至少 2 个字）', 'err'); }
    const raw = readRowValue(row);
    if (isServer) {
      const r = await Config.saveServer({ [key]: raw }, reason);
      if (!r.ok) { logOp('config', 'config.update', key, 'fail', r.error || '服务端拒绝', 'core'); return msg('params', '保存失败：' + (r.error || '服务端拒绝'), 'err'); }
      logOp('config', 'config.update', key, 'ok', `改为 ${raw}：${reason}`, 'core');
      A.reason = ''; paintParams();
      return msg('params', `已保存 ${key}=${raw}${r.restartPending ? '，需重启服务' : '，已热更'}`, 'ok');
    }
    const r = await Config.save({ [key]: raw }, reason);
    if (r.rejected && r.rejected.length) { logOp('config', 'config.update', key, 'fail', r.rejected[0].error, 'core'); return msg('params', '校验未通过：' + r.rejected[0].error, 'err'); }
    if (r.noChange) { return msg('params', '值没有变化，未写入变更记录', 'warn'); }
    const a = r.applied[0];
    logOp('config', 'config.update', `${a.label}（${key}）`, 'ok', `${a.oldValue} → ${a.newValue}：${reason}`, 'core');
    A.reason = ''; paintParams();
    msg('params', `已保存：${a.label} ${a.oldValue} → ${a.newValue}`, 'ok');
  }
  async function doResetRow(btn) {
    const row = btn.closest('.adm-row');
    if (!row) return;
    const key = row.dataset.paramKey || row.dataset.serverKey;
    if (!Auth.isAdmin()) { logOp('config', 'config.reset', key, 'deny', '未通过管理员校验', 'core'); return msg('params', '只读模式：请先完成管理员校验', 'err'); }
    if (row.dataset.serverKey) {
      const spec = A.server.spec.find(s => s.key === key) || {};
      const r = await Config.saveServer({ [key]: spec.def }, '恢复默认值');
      if (!r.ok) return msg('params', '恢复失败：' + (r.error || '服务端拒绝'), 'err');
      logOp('config', 'config.reset', key, 'ok', `恢复默认 ${spec.def}`, 'core');
      paintParams();
      return msg('params', `${spec.label || key} 已恢复默认值 ${spec.def}`, 'ok');
    }
    const meta = YRConfig.meta(key);
    const r = await Config.save({ [key]: meta.def }, `恢复默认值 ${meta.def}`);
    if (r.noChange) return msg('params', `${meta.label} 已经是默认值`, 'warn');
    logOp('config', 'config.reset', `${meta.label}（${key}）`, 'ok', `恢复默认 ${meta.def}`, 'core');
    paintParams();
    msg('params', `${meta.label} 已恢复默认值`, 'ok');
  }
  async function doSaveAll() {
    if (!Auth.isAdmin()) return msg('params', '只读模式：请先完成管理员校验', 'err');
    const reason = ($('#param-reason') || {}).value || '';
    if (String(reason).trim().length < 2) return msg('params', '先填修改原因（至少 2 个字）', 'err');
    const patch = {}, serverPatch = {};
    for (const row of document.querySelectorAll('#admin-panel-params .adm-row')) {
      const key = row.dataset.paramKey || row.dataset.serverKey;
      const raw = readRowValue(row);
      if (!key) continue;
      if (key.startsWith('server.')) serverPatch[key] = raw; else patch[key] = raw;
    }
    const r = await Config.save(patch, reason);
    if (r.rejected && r.rejected.length) return msg('params', '校验未通过：' + r.rejected[0].error, 'err');
    let n = r.applied.length;
    if (Object.keys(serverPatch).length) {
      const sr = await Config.saveServer(serverPatch, reason);
      if (sr.ok) n += (sr.applied || []).length;
      else if (!n) return msg('params', '服务端保存失败：' + (sr.error || '拒绝'), 'err');
    }
    logOp('config', 'config.update', `批量保存 ${n} 项参数`, n ? 'ok' : 'fail', n ? `变更 ${n} 项：${reason}` : '没有实际变化', 'core');
    A.reason = ''; paintParams();
    msg('params', n ? `已保存并生效 ${n} 项参数` : '没有检测到改动', n ? 'ok' : 'warn');
  }
  async function doResetAll() {
    if (!Auth.isAdmin()) return msg('params', '只读模式：请先完成管理员校验', 'err');
    if (!confirm('全部恢复默认？每项都会记一条变更。')) return;
    const patch = {};
    for (const p of clientParams()) patch[p.key] = p.def; // 只复位客户端参数：服务端参数走各自「默认」按钮（写入服务端文件）
    const r = await Config.save(patch, '一键恢复全部默认值');
    logOp('config', 'config.reset', '全部参数', 'ok', `恢复 ${r.applied.length} 项默认值`, 'core');
    paintParams();
    msg('params', `已恢复 ${r.applied.length} 项默认值`, 'ok');
  }

  /* ===================== 对外接口 ===================== */
  // 设置页改偏好 → 同步到后台参数（否则「设置页改过的值」会在下次启动被后台旧值覆盖）
  let syncTimer = null;
  function syncFromPrefs(prefs) {
    if (!prefs || !A.booted) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      const patch = {};
      for (const [ck, pk] of Object.entries(PREF_KEYS)) {
        const cur = YRConfig.get(ck);
        if (prefs[pk] !== undefined && prefs[pk] !== cur) patch[ck] = prefs[pk];
      }
      if (prefs.purify && YRConfig.bool('purify.enabled', true) !== (prefs.purify.enabled !== false)) patch['purify.enabled'] = prefs.purify.enabled !== false;
      if (!Object.keys(patch).length) return;
      const r = await Config.save(patch, '（设置页修改）', 'settings');
      if (r.applied.length) logOp('prefs', 'prefs.update', r.applied.map(a => a.label).join('、'), 'ok', r.applied.map(a => `${a.key} ${a.oldValue} → ${a.newValue}`).join('；'), 'low');
      if (isAdminPageVisible() && A.tab === 'params') paintParams();
    }, 900);
  }

  window.OpLog = OpLog;
  window.AdminConsole = { boot, onPageShow, syncFromPrefs, applyEffects: Config.applyEffects, state: A, render, resetAuth: () => Auth.reset() };
  bindAdmin();
})();
