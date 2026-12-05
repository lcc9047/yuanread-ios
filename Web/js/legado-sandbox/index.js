/* 源阅 · Legado JS 沙箱（主线程同步执行）
 *
 * 给书源里的 `@js:` / `<js>` 一个能跑的环境。边界（刻意的）：
 *   · 沙箱内**没有** window / document / fetch / XMLHttpRequest / storage —— QuickJS-WASM 里本来就没有，
 *     只注入显式的宿主函数；网络**只能**走 java.ajax → 同源 sync XHR → /api/fetch（既有守卫）。
 *   · 未支持的 API **抛错**（不返回 undefined，否则脚本会静默算错）。
 *   · **2026-10-21 起对所有 http(s) origin 启用**（原为「仅本机回环」；改动理由与安全依据
 *     写在 `enabled()` 里 —— 出网守卫在 /api/fetch 那层，不在这里）。一键回滚：
 *     `window.__YR_LEGADO_SANDBOX__ = false`。App 端仍不执行 @js（原生引擎没有 JS 运行时）。
 *
 * 为什么主线程同步：实测 111 个真实 Legado 源里 0 个用 await（java.* 是同步语义），
 * 而主线程 sync XHR 实测可用且真阻塞 ⇒ 引擎不必改异步。代价是执行期间 UI 冻结（已知）。
 *
 * 2026-09-20 补：脚本**返回 Promise 时也能取到完成值**了 —— 求值后先 `executePendingJobs()`
 * 泵一次微任务队列（实测 `.then` 链 1 个 Job、两层 await 链 2 个 Job），再 dump 并剥掉
 * `{type:"fulfilled",value}` 摘要；仍为 pending 则**显式报错**（不静默成空串）。
 * 因此「未来若引入 JS 文件式书源（大量 await）」这条路在沙箱侧已不阻塞。
 *
 * 沙箱内的环境源码在 bootstrap-source.js（一段字符串，单独放是为了不顶破 code.long-function 预算）。
 */
(function () {
  const VENDOR = '/js/vendor/quickjs/quickjs-sync.js';
  const BUDGET_MS = 5000;
  const MEM_LIMIT = 64 * 1024 * 1024;
  const MAX_OUT = 2 * 1024 * 1024;
  const logs = [];
  const kv = new Map(); // 会话级 java.get/put
  let QuickJS = null;
  let readyErr = null;
  let ready = null;

  function enabled() {
    const proto = (() => { try { return location.protocol; } catch { return ''; } })();
    if (proto !== 'http:' && proto !== 'https:') return false;
    /* 2026-10-21：放开到任意 http(s) origin（原先**只认回环**四种写法）。
     * 起因：七猫中文网这类源整条链路都是 @js（`searchUrl` 是 md5 签名、正文是 AES 解密，
     * 连搜索请求都发不出去），而生产是 https://lcc1107.ltd ⇒ 域名访客（含手机）全量不可用。
     * 依据（别再靠"感觉不安全"判断）：**出网守卫不在这一层**。沙箱内没有
     * window/document/fetch/XHR/storage，唯一出口是 java.ajax → 同源 XHR → /api/fetch，
     * 而后者只放行「https + 书源白名单内的 hostname」（api-fetch.js:4，按 hostname
     * 精确匹配；实测 `evil@qimao.com`、`qimao.com.evil.example`、`127.0.0.1:9200` 全被拒）。
     * 另有 5s / 64MB 执行预算。⇒ 脚本跑在**访客自己的浏览器**，服务器不执行任何用户脚本，
     * 可达域名与匿名用户直接用 /api/fetch 完全一致 ⇒ 本开关**不增加可达面**。
     * 一键回滚：`window.__YR_LEGADO_SANDBOX__ = false`（第三个判断保留，从未删除）。 */
    return window.__YR_LEGADO_SANDBOX__ !== false;
  }

  function preload() {
    if (ready || readyErr) return ready || Promise.reject(readyErr);
    if (!enabled()) { readyErr = new Error('沙箱未启用（仅本机可用）'); ready = Promise.reject(readyErr); return ready; }
    ready = import(VENDOR)
      .then((m) => m.getQuickJS())
      .then((q) => { QuickJS = q; return q; })
      .catch((e) => { readyErr = e; throw e; });
    return ready;
  }
  window.addEventListener('load', () => { if (enabled()) preload().catch(() => {}); });

  /* 自定义头（独立成函数：留在 ajaxSync 里会把它的嵌套深度顶到 4，阈值 >3） */
  function applyHeaders(xhr, headers) {
    if (!headers || typeof headers !== 'object') return;
    for (const [k, v] of Object.entries(headers)) {
      try { xhr.setRequestHeader(k, String(v)); } catch { /* 忽略非法头 */ }
    }
  }

  /* 出网唯一通道：同步 XHR 打 READER_PROXY（默认本机中继，出口 = 本机 IP） */
  function ajaxSync(url, method, body, headers) {
    if (!window.READER_PROXY) throw new Error('java.ajax 需要一个出口：当前是浏览器直连模式，请在设置里改回本机中继');
    const xhr = new XMLHttpRequest();
    xhr.open(method || 'GET', window.READER_PROXY + encodeURIComponent(String(url)), false); // 同步
    applyHeaders(xhr, headers);
    xhr.send(body == null ? null : body);
    if (xhr.status < 200 || xhr.status >= 300) {
      throw new Error(`java.ajax 失败：HTTP ${xhr.status}${xhr.responseText ? ' ' + String(xhr.responseText).slice(0, 120) : ''}`);
    }
    return xhr.responseText == null ? '' : xhr.responseText;
  }

  function mkFn(vm, h, name, impl) { const f = vm.newFunction(name, impl); vm.setProp(h, name, f); f.dispose(); }
  const strFn = (vm) => (v) => vm.newString(v == null ? '' : String(v));
  const readFn = (vm) => (hnd) => { const s = vm.dump(hnd); hnd.dispose(); return s == null ? '' : String(s); };

  function regHttp(vm, h, st) {
    const S = strFn(vm); const rd = readFn(vm);
    mkFn(vm, h, 'ajax', (u) => S(ajaxSync(rd(u), 'GET')));
    mkFn(vm, h, 'post', (u, b, hd) => {
      let hdr = {};
      try { hdr = JSON.parse(rd(hd) || '{}'); } catch { hdr = {}; }
      return S(ajaxSync(rd(u), 'POST', rd(b), hdr));
    });
    mkFn(vm, h, 'log', (m) => {
      const s = rd(m); logs.push(s); if (logs.length > 200) logs.shift();
      if (window.console) console.log('[legado] ' + s);
    });
    mkFn(vm, h, 'setContent', (v) => { st.content = rd(v); });
    mkFn(vm, h, 'getString', (r) => S(String(SourceEngine.extract(st.content, rd(r), st.baseUrl) ?? '')));
    mkFn(vm, h, 'getElements', (r) => S(JSON.stringify(window.YRLegadoJsoup.attach(SourceEngine.list(st.content, rd(r), st.baseUrl)))));
  }

  function regDom(vm, h) {
    const S = strFn(vm); const rd = readFn(vm);
    const J = () => window.YRLegadoJsoup;
    mkFn(vm, h, 'parseDoc', (html) => vm.newNumber(J().parseDoc(rd(html))));
    mkFn(vm, h, 'select', (id, sel, isDoc) => S(J().select(vm.dump(id), rd(sel), !!vm.dump(isDoc))));
    mkFn(vm, h, 'text', (id) => S(J().text(vm.dump(id))));
    mkFn(vm, h, 'html', (id) => S(J().html(vm.dump(id))));
    mkFn(vm, h, 'outer', (id) => S(J().outer(vm.dump(id))));
    mkFn(vm, h, 'attr', (id, n) => S(J().attr(vm.dump(id), rd(n))));
    mkFn(vm, h, 'absUrl', (id, n, base) => S(J().absUrl(vm.dump(id), rd(n), rd(base))));
    mkFn(vm, h, 'removeSelf', (id) => { J().removeSelf(vm.dump(id)); return vm.undefined; });
  }

  function regUtil(vm, h) {
    const S = strFn(vm); const rd = readFn(vm);
    mkFn(vm, h, 'cookieGet', () => S(document.cookie || ''));
    mkFn(vm, h, 'cookieRemove', () => { logs.push('cookieRemove 未实现（登录流程）'); return vm.undefined; });
    mkFn(vm, h, 'b64d', (s) => {
      const raw = String(rd(s) || '').replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(raw + '='.repeat((4 - (raw.length % 4)) % 4));
      return S(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    });
    mkFn(vm, h, 'b64e', (s) => {
      let bin = '';
      for (const b of new TextEncoder().encode(String(rd(s)))) bin += String.fromCharCode(b);
      return S(btoa(bin));
    });
    mkFn(vm, h, 'enc', (s, cs) => {
      const c = rd(cs);
      if (c && String(c).toLowerCase() !== 'utf-8') throw new Error('未支持：非 UTF-8 的 encodeURI（' + c + '）');
      return S(encodeURIComponent(rd(s)));
    });
    mkFn(vm, h, 't2s', (s) => S(typeof window.t2s === 'function' ? window.t2s(String(rd(s))) : String(rd(s))));
    mkFn(vm, h, 'timeFormat', (t) => {
      const n = Number(rd(t)) || Date.now();
      const d = new Date(n < 1e12 ? n * 1000 : n);
      const p = (x) => String(x).padStart(2, '0');
      return S(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`);
    });
    mkFn(vm, h, 'ua', () => S('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36'));
    mkFn(vm, h, 'kvGet', (k) => S(kv.get(String(rd(k))) ?? ''));
    mkFn(vm, h, 'kvPut', (k, v) => { kv.set(String(rd(k)), String(rd(v))); return vm.undefined; });
  }

  /* 同步密码学（实现在 crypto-mini.js，纯 JS）。
   * 走宿主而不写进沙箱源码串：AES 要 ~150 行，塞进 bootstrap 既难读也难跟 node:crypto 对拍。 */
  function regCrypto(vm, h) {
    const S = strFn(vm); const rd = readFn(vm);
    const lib = () => {
      const c = window.YRLegadoCrypto;
      if (!c) throw new Error('密码学模块未加载（crypto-mini.js）');
      return c;
    };
    mkFn(vm, h, 'md5', (s) => S(lib().md5Hex(rd(s))));
    mkFn(vm, h, 'aesDec', (data, key) => S(lib().aesCbcDecryptWithIvPrefixB64(rd(data), rd(key))));
  }

  function makeHost(vm, st) {
    const h = vm.newObject();
    regHttp(vm, h, st);
    regDom(vm, h);
    regUtil(vm, h);
    regCrypto(vm, h);
    return h;
  }

  /* 释放 handle。🔴 必须**防御性**释放：`vm.dump()` 对 **Promise** 值会接管该 handle 并使其失效
   * （实测 dump 前 `alive=true`、dump 后 `alive=false`），此后 dispose 会抛
   * `QuickJSUseAfterFree: Lifetime not alive` —— 旧实现的 collect() 正是把这条异常当"脚本执行失败"
   * 上报，于是 **async 脚本的成功被报成失败**（`_tmp/probe-facade-trace.js` 逐行复刻定位）。
   * `alive` 是 vendor 的公开 getter。 */
  function safeDispose(h) {
    try { if (h && h.alive) h.dispose(); } catch { /* 已失效/已释放 → 无需处理 */ }
  }

  /* 释放 evalCode 的返回值 handle（成功释放 value、失败释放 error）。
   * 🔴 必须做：QuickJS 的 `rt.dispose()` 在 GC 对象链非空时会**断言失败**（debug 构建直接 abort），
   * 症状是每次求值都往控制台喷 `Aborted(Assertion failed: list_empty(&rt->gc_obj_list) …
   * JS_FreeRuntime)` —— 看着像"沙箱崩了"，实际是我们漏 dispose 了 handle。 */
  function dropResult(r) {
    if (!r) return;
    if (r.error) safeDispose(r.error);
    else safeDispose(r.value);
  }

  /* 推进微任务队列（实测：`.then` 链 1 个 Job、两层 await 链 2 个 Job 即可结算）。
   * 必须在 `dump()` **之前**泵，否则 dump 只给出 `{type:"pending"}` 而取不到完成值。
   * 上限 200 个 Job：算术上有限，脚本无法自喂无限任务把主线程拖死。 */
  function pumpJobs(rt) {
    try { if (rt && typeof rt.executePendingJobs === 'function') rt.executePendingJobs(200); } catch { /* 中断/已销毁 → 当没推进 */ }
  }

  /* `dump()` 对 Promise 给出的是**状态摘要**而非值本身：
   *   {type:"fulfilled",value:X} → 真正的值就该是 X（不剥掉会被当成 JSON 串 `{"type":"fulfilled"…}` 返回）
   *   {type:"pending"}           → 没有值，交由调用方回落全局 `result` 并**显式报错**（不静默成空串） */
  function unwrapSettled(val) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return { value: val };
    const ks = Object.keys(val);
    if (val.type === 'fulfilled' && ks.length === 2 && 'value' in val) return { value: val.value };
    if (val.type === 'pending' && ks.length === 1) return { value: undefined, pending: true };
    return { value: val };
  }

  function evalScript(code, ctx) {
    const t0 = Date.now();
    if (!enabled()) return { ok: false, error: '沙箱未启用（仅本机回环 origin 可用）' };
    if (!QuickJS) { preload().catch(() => {}); return { ok: false, error: '沙箱尚未就绪（首次加载中，稍后重试）' }; }
    const rt = QuickJS.newRuntime();
    rt.setMemoryLimit(MEM_LIMIT);
    rt.setInterruptHandler(() => Date.now() - t0 > BUDGET_MS);
    const vm = rt.newContext();
    try {
      const st = { content: String((ctx && ctx.src) || ''), baseUrl: (ctx && ctx.baseUrl) || '' };
      const h = makeHost(vm, st);
      vm.setProp(vm.global, '__h', h);
      safeDispose(h); // setProp 已持引用，本地的这份必须释放
      const ctxStr = vm.newString(JSON.stringify(Object.assign({}, ctx, { result: (ctx && ctx.result) ?? '' })));
      vm.setProp(vm.global, '__ctx', ctxStr);
      ctxStr.dispose(); // setProp 已持引用，本地的这份必须释放
      dropResult(vm.evalCode('__ctx = JSON.parse(__ctx);'));
      dropResult(vm.evalCode(window.YRLegadoBootstrapSource));
      let r = vm.evalCode(String(code));
      if (r.error) {
        const err = vm.dump(r.error); safeDispose(r.error);
        if (!/return/.test(String(code))) return { ok: false, error: '脚本执行失败：' + JSON.stringify(err), ms: Date.now() - t0 };
        r = vm.evalCode('(function(){' + String(code) + '\n})()');
      }
      const got = collect(vm, rt, r);
      if (got.pending) {
        return { ok: false, ms: Date.now() - t0, error: '脚本返回了未完成的 Promise（await 的对象无法即时结算）：沙箱是主线程同步执行，不等待真异步 I/O' };
      }
      return { ok: true, ms: Date.now() - t0, kind: got.kind, value: got.value };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), ms: Date.now() - t0 };
    } finally { try { vm.dispose(); rt.dispose(); } catch { /* 忽略 */ } }
  }

  /* 取值：优先脚本的完成值，其次全局 result；字符串原样，对象转 JSON，超长截断
   * ⚠️ 两条分支都要释放 handle（旧实现只在成功分支 dispose value，失败分支漏了 error） */
  function collect(vm, rt, r) {
    let val;
    let pending = false;
    if (r.error) { safeDispose(r.error); }
    else {
      pumpJobs(rt); // 🔴 必须先泵再 dump：否则 async/.then 的完成值取不到
      const u = unwrapSettled(vm.dump(r.value));
      safeDispose(r.value); // dump 对 Promise 已接管该 handle ⇒ safeDispose 会跳过
      val = u.value;
      pending = !!u.pending;
    }
    if (val === undefined || val === null) {
      const hr = vm.evalCode('typeof result === "undefined" ? undefined : result');
      if (hr.error) safeDispose(hr.error);
      else { val = vm.dump(hr.value); safeDispose(hr.value); }
    }
    let kind = 'string';
    let out;
    if (val === undefined) { kind = 'undefined'; out = ''; }
    else if (typeof val === 'string') out = val;
    else if (typeof val === 'object') { kind = 'json'; out = JSON.stringify(val); }
    else out = String(val);
    return { kind, value: out.length > MAX_OUT ? out.slice(0, MAX_OUT) : out, pending };
  }

  Object.defineProperty(window, 'LegadoSandbox', {
    configurable: true,
    enumerable: true,
    get: () => ({ enabled, evalScript, preload, logs, ready: () => !!QuickJS }),
  });
})();
