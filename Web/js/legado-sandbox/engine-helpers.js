/* 引擎侧与沙箱的接合层（从 parser-engine.js 抽出来，理由有二）：
 *   ① `parser-engine.js` 已经 800+ 行，逼近 code.large-file 阈值（>800）；
 *   ② 脚本段的处理逻辑放进 walkSegments 会把它的嵌套深度顶到 6（阈值 >3）。
 * 这里保持"每个函数短、深度浅"：splitSegs / synthNode / applyScript 三个小函数。
 */
(function () {
  /* 按 @ 切段，但 js 块内部的 @ 不参与切分（真实源里脚本常含 @ 字符） */
  function splitSegs(primary) {
    const s = String(primary).replace(/^@css:/, '');
    if (s.indexOf('<js>') < 0) return s.split('@');
    const out = []; let cur = ''; let inJs = false;
    for (let i = 0; i < s.length; i++) {
      if (!inJs && s.startsWith('<js>', i)) { inJs = true; cur += '<js>'; i += 3; continue; }
      if (inJs && s.startsWith('</js>', i)) { inJs = false; cur += '</js>'; i += 4; continue; }
      if (!inJs && s[i] === '@') { out.push(cur); cur = ''; continue; }
      cur += s[i];
    }
    out.push(cur);
    return out;
  }

  /* 脚本在 list 模式返回数组（如 ruleToc.chapterList 返回 [{text,href}]）时包成"合成节点"，
   * 让既有链路（getAttribute('href') / textContent / querySelector）无需改动即可消费。 */
  function synthNode(o) {
    const obj = o && typeof o === 'object' ? o : { text: String(o == null ? '' : o) };
    const pick = (k) => (obj[k] == null ? null : String(obj[k]));
    return {
      __synth: true,
      textContent: pick('text') || pick('title') || '',
      outerHTML: '',
      get href() { return pick('href') || pick('url') || ''; },
      getAttribute(k) { return k === 'text' ? this.textContent : pick(k); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      get children() { return []; },
    };
  }

  function box() {
    const b = typeof window !== 'undefined' ? window.LegadoSandbox : null;
    if (!b || typeof b.evalScript !== 'function' || typeof b.enabled !== 'function') return null;
    return b.enabled() ? b : null;
  }

  function toValues(res) {
    if (res.kind !== 'json') return [res.value];
    try { const v = JSON.parse(res.value); return Array.isArray(v) ? v : [v]; } catch { return [res.value]; }
  }

  function toNodes(res) {
    if (res.kind === 'json') {
      try { const a = JSON.parse(res.value); return Array.isArray(a) ? a.map(synthNode) : []; } catch { return []; }
    }
    return res.value ? [synthNode(res.value)] : [];
  }

  /* 执行一个脚本段。st = { values, nodes, raw, isElement, root, mode, ctx } */
  function applyScript(seg, st) {
    const b = box();
    if (!b) return { skipped: true };
    const prior = st.values.length
      ? (st.values.length === 1 ? st.values[0] : st.values)
      : (st.isElement ? (st.root.outerHTML || '') : String(st.raw));
    const src = st.isElement ? (st.root.outerHTML || '') : String(st.raw);
    const res = b.evalScript(seg.script, Object.assign({}, st.ctx, { src, result: prior }));
    if (!res.ok) return { failed: true, error: res.error };
    return st.mode === 'list'
      ? { values: [], nodes: toNodes(res) }
      : { values: toValues(res), nodes: [] };
  }

  /* 合成节点按字段名取值（规则写作 name/url/… 时走这里） */
  function synthField(raw, rule) {
    const v = raw.getAttribute(String(rule).trim());
    return v == null ? '' : String(v);
  }

  /* ── URL 位置的脚本支持（2026-09-20 加：七猫 App 域需要 md5 签名，签名依赖 {{key}}/{{page}}） ──
   *
   * 三条边界：
   *   ① 只有 URL **以 `@js:` 开头**时才把整段交给沙箱；`{{…}}` 只对「白名单未命中」的表达式试探，
   *      试探失败**回退既有行为（空串）** —— 存量源「御宅屋」的 searchUrl 正是
   *      `{{url=source.getKey(); cookie.removeCookie(url);}}` 这种副作用块，它今天就依赖"被替换成空串"。
   *   ② 沙箱未就绪时 `@js:` 直接抛错（新写的源必须知道自己坏了），不做静默降级。
   *   ③ 判据只认「沙箱是否在跑」，与具体站点无关。 */

  const SIMPLE_VAR = /\{\{\s*(?:key|page|bookId)\s*\}\}/g;
  const WL_FN = /\{\{\s*(?:java\.(?:encodeURI|encodeURIComponent|base64Encode)|Math\.random)\s*\([^}]*\)\s*\}\}/g;

  /* 这条源里有没有需要沙箱的写法（决定要不要先 await 预加载） */
  function needsSandbox(source) {
    const s = JSON.stringify(source || {});
    if (s.indexOf('@js:') >= 0) return true;
    return s.replace(SIMPLE_VAR, '').replace(WL_FN, '').indexOf('{{') >= 0;
  }

  function ensureForSource(source) {
    const b = box();
    if (!b || !needsSandbox(source)) return Promise.resolve(false);
    const p = typeof b.preload === 'function' ? b.preload() : Promise.resolve();
    return p.then(() => true).catch(() => false);
  }

  function evalUrlScript(src, vars) {
    const b = box();
    if (!b) throw new Error('URL 的 @js: 需要本机 JS 沙箱（仅在回环 origin 启用）');
    const res = b.evalScript(String(src), Object.assign({}, vars));
    if (!res.ok) throw new Error('URL 的 @js 执行失败：' + res.error);
    return res.value;
  }

  /* 表达式求值：成功返回 {ok:true,value}，失败返回 {ok:false,error}（由调用方决定回退还是抛错） */
  function evalExpr(expr, vars) {
    const b = box();
    if (!b) return { ok: false, error: '沙箱不可用' };
    const res = b.evalScript('(function(){ return (' + String(expr) + '); })()', Object.assign({}, vars));
    return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error };
  }

  /* ── JSON 节点上的段链 ──
   * JSON 字段规则常写成 `$.id@js:…`（Legado 里"用 id 现算地址"的通用写法；七猫 App 域的
   * bookUrl / tocUrl / 正文三处都这样）。旧实现把**整段**丢给 JSONPath ⇒ 解析失败 ⇒ 恒空，
   * 症状是「搜索有结果，点进去书名/目录/正文全空」。
   * 逻辑放这里而不在 parser-engine：那边已贴着 code.large-file 阈值（>800 行）。 */

  function jsonChain(raw, path, deps) {
    const segs = splitSegs(path);
    let vals = deps.jsonPath(raw, segs[0]);
    for (let i = 1; i < segs.length; i++) vals = scriptStep(vals, segs[i]);
    return vals;
  }

  /* 脚本段 → 代码体；非脚本段返回 null。
   * ⚠️ 必须接受**不带 @** 的 `js:` 形式：`splitSegs` 是按 `@` 切段的，`$.id@js:…` 切完第二段
   * 就是 `js:…`（与 parser-engine 里 scriptOf 的判据一致）。第一版只认 `@js:` ⇒ 脚本段被当成
   * 普通段跳过，`$.id@js:…` 直接返回了裸 id（症状：bookUrl = "143170"）。 */
  function scriptBodyOf(seg) {
    const m = String(seg || '').trim().match(/^(?:@?js\s*:|<js>)([\s\S]*?)(?:<\/js>)?\s*$/);
    return m ? m[1] : null;
  }

  function scriptStep(vals, seg) {
    const script = scriptBodyOf(seg);
    if (script === null) return vals;
    const cur = vals.length === 1 ? vals[0] : vals.join('');
    const st = { values: [cur], nodes: [], raw: cur, isElement: false, mode: 'extract', ctx: {} };
    const r = applyScript({ script }, st);
    return r && r.values && r.values.length ? r.values : vals;
  }

  Object.defineProperty(window, 'YRLegadoEngine', {
    configurable: true,
    enumerable: true,
    get: () => ({ splitSegs, synthNode, applyScript, synthField, needsSandbox, ensureForSource, evalUrlScript, evalExpr, jsonChain }),
  });

  /* 调用方在「要发请求 / 要跑规则」之前 await 一次。
   * 无脚本需求时零开销（不碰网络、不加载 vendor）；沙箱未启用（生产域名）时立即返回，
   * 不把「拿不到沙箱」变成整个流程的阻塞点 —— 真需要沙箱的源会由 template() 抛明确错误。 */
  function ensureSandboxReady(source) {
    const b = box();
    if (!b || !needsSandbox(source)) return Promise.resolve();
    return ensureForSource(source);
  }

  Object.defineProperty(window, 'yrEnsureSandbox', {
    configurable: true,
    enumerable: true,
    value: ensureSandboxReady,
  });
})();
