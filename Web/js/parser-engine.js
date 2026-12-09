/* 源阅规则引擎：兼容经授权的书源字段模型；不执行书源附带的任意 JS。
 *
 * v0.3 Legado 语法兼容增强：
 *  - 位置索引（tag.a.0 / tag.a.-1）、排除（!0:2 / !-1）、数组/区间（[1,3] / [!1] / [1:4] / [0:5:2] / [-1:0]）
 *  - 连接符：|| 首个有值（引擎级，与 app.js extractRuleOr 并存）、&& 顺序合并、%% 按列交错
 *  - OnlyOne 净化：##正则##替换###（3 个 #）= 仅首个；##正则##替换（2 个 #）= 循环（回归不变）
 *  - 安全边界：@js: / <js> / java.* / @put / @get 一律忽略并告警，不执行任意脚本
 *  - URL 模板白名单：{{java.encodeURI(key)}} / {{java.encodeURIComponent(key)}} / {{java.base64Encode(key)}} / {{Math.random()}} 受控映射；{{key}}/{{page}}/{{bookId}}/算术行为不变；其余不识别表达式返回 ''（安全）
 *  - 书籍标识变量 {{bookId}}（v0.4 新增）：由 `setBook(bookUrl)` 从书籍 URL 推出（pathname 末段去扩展名；
 *    整段是数字就取它，否则取该段最后一串数字）。**纯字符串提取，不执行任何脚本**。
 *    用于「章节地址要书号+章节号两段拼接」的站点（如七猫官网 /shuku/<书号>-<章节号>/），
 *    目录接口只给章节号、给不出书号。规则串里的 {{bookId}} 会在拆连接符/净化**之前**预替换，
 *    因此写在净化替换串里也生效（如 `$.id##^(.+)$##/shuku/{{bookId}}-$1/`）。
 *    未调用 setBook 时替换为空串（与 template 一致），不含该占位符的规则串原样返回 ⇒ 既有书源零影响。
 *  - 受控解码原语 `<b64>正则`：对原文全局匹配，取每个匹配的捕获组 1（无捕获组则取整段）做 Base64→UTF-8 解码，
 *    返回**片段数组**（由调用方按段拼接）。纯声明式正则变换，不执行任何脚本 —— 用于正文被 Base64 混淆的站点
 *    （如 snxsw 的 qsbs.bb），替代此前的 <js> 解码头，使站点在 plain 通道也能取到正文。
 *    注意：正则内不要出现 `##`（会被净化段解析抢先切分）；因含 `|`/`||` 的可能，连接符扫描对该前缀整体跳过。
 *
 * 解析管线：规则 → ①parseClean 拆净化段(##) → ②splitConnectors 拆连接符(||/&&/%%) → ③walkSegments 段链遍历 → ④mergeResults 合并 → ⑤applyClean 净化
 * extract 与 list 共用 walkSegments；list 跳过字段段、返回 Node[]；`-` 前缀反向不变。
 */
const SourceEngine = (() => {
  const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const absolute = (value, base) => { try { return new URL(value, base).href; } catch { return value || ''; } };
  // :contains(文本) 伪类支持（Legado 书源常用写法，如 a:contains(下一页)）。
  // 提取所有 :contains 的匹配文本后返回 { sel: 剥离后的标准选择器, needles: 文本列表 }。
  // 支持带引号（:contains('下一页') / :contains("下一页")）与不带引号两种写法。
  const splitContains = sel => {
    const needles = [];
    const cleaned = String(sel).replace(
      /:contains\((?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([^)]*))\)/g,
      (m, s1, s2, s3) => {
        const raw = s1 ?? s2 ?? s3;
        if (raw != null && String(raw).trim()) needles.push(String(raw).trim());
        return '';
      }
    );
    return { sel: cleaned.replace(/\s+/g, ' ').trim(), needles };
  };
  // Legado 风格 CSS 片段 → 标准 CSS 选择器：
  //   class.xxx → .xxx；id.xxx → #xxx；tag.xxx → :scope > xxx（Legado 的 tag 语义是直接子元素）
  //   其余（含标准 CSS、属性选择器等）原样返回，保证现有书源规则行为不变。
  const cssCompat = seg => {
    const s = String(seg).replace(/^@css:/, '');
    if (s.startsWith('class.')) return '.' + s.slice(6);
    if (s.startsWith('id.')) return '#' + s.slice(3);
    if (s.startsWith('tag.')) return ':scope > ' + s.slice(4);
    return s;
  };

  /* ===== 安全边界 ===== */
  const FIELD_RE = /^(text|textNodes|ownText|html|href|src|content|all)$/;
  // 段级危险模式：js:/put:/get: 前缀、<js> 脚本块、java.* 直接调用 —— 忽略并告警，不执行。
  const isUnsafe = seg => {
    const s = String(seg).trim();
    if (!s) return false;
    if (/^(js|put|get):/i.test(s)) return true;
    if (/^<js>/i.test(s)) return true;
    if (/^java\./i.test(s)) return true;
    return false;
  };
  const debugWarnings = [];
  /* ===== 脚本段（Legado `@js:` / `<js>`）=====
   * 只在**沙箱可用**时执行（见文件末尾的 LegadoSandbox 检测）；沙箱不可用（生产域名、App、
   * 或对拍夹具的 Node 环境）时，`parseSegment` 仍按原来的「忽略 + 告警」走，行为逐字不变。
   * 脚本上下文：baseUrl 由 extract/list 逐次写入；book/chapter/title 由调用方通过 setScriptContext 提供。 */
  let scen = { baseUrl: '', book: null, chapter: null, title: '' };
  function setScriptContext(obj) { scen = Object.assign({}, scen, obj || {}); }
  /* 切段/合成节点/脚本求值的实现搬到了 legado-sandbox/engine-helpers.js —— 本文件已逼近
   * code.large-file 阈值（>800 行），脚本分支留在 walkSegments 里还会把它的嵌套深度顶到 6（阈值 >3）。
   * ⚠️ 必须容忍"没有 window"的环境（qa-b64-rule 等套件把引擎放进 node:vm 里跑，那里没有 window），
   * 此时返回 null，调用方按"沙箱不可用"回落原行为。 */
  function legadoEng() {
    return typeof window !== 'undefined' && window.YRLegadoEngine ? window.YRLegadoEngine : null;
  }
  // 告警去重 + 上限（L3 可观测性必需，不是优化）：
  //   `debugWarnings` 是模块级数组，SPA 内不清空；阅读器每章都会跑若干次 extract/list，
  //   若不去重，一条稳定失败的规则（如御宅屋的 `//…pre@text`）会随章节数线性膨胀。
  //   注意 walkSegments 里那个 `selWarned` 是**函数局部** Set，只防单次调用内逐节点刷屏，
  //   跨调用/跨章一律无效；且 `extractPrimary` 的 `//`·`@XPath:` 分支完全绕过 walkSegments，
  //   那道去重对它一点作用都没有 —— 故此处必须另设模块级去重。
  const MAX_DEBUG_WARNINGS = 200;
  const warnedKeys = new Set(); // key = 能力ID|异常类型|规则片段（同因只留一条，跨章不重复追加）
  let warnLimitNoted = false;
  const recordWarnings = list => {
    for (const w of list) {
      if (debugWarnings.length >= MAX_DEBUG_WARNINGS) {
        if (!warnLimitNoted) { warnLimitNoted = true; debugWarnings.push(`告警已达上限 ${MAX_DEBUG_WARNINGS} 条，后续同类不再记录`); if (typeof console !== 'undefined' && console.warn) console.warn('[源阅] 规则提示：告警已达上限'); }
        continue;
      }
      debugWarnings.push(w);
      if (typeof console !== 'undefined' && console.warn) console.warn('[源阅] 规则提示：' + w);
    }
  };
  // 带去重的告警入口：同一「能力 ID + 异常类型 + 规则片段」只记一次（防逐章重复追加导致内存膨胀）。
  // 与 recordWarnings 并存：walkSegments 的既有条目走原路（其条数语义被测试依赖），
  // 新增的「规则执行失败」类告警一律走本入口。
  const recordWarnOnce = (capId, kind, where, rule, err) => {
    const snippet = String(rule == null ? '' : rule).trim().slice(0, 60);
    const key = `${capId}|${kind}|${snippet}`;
    if (warnedKeys.has(key)) return;
    warnedKeys.add(key);
    const errName = (err && err.name) || 'Error';
    recordWarnings([`[${capId}] 规则执行失败（${errName}）于 ${where}：${snippet}`]);
  };
  const getDebug = () => ({ warnings: debugWarnings.slice() });

  /* ===== 受控解码原语 `<b64>正则` ===== */
  // 用途：站点把正文以 Base64 分散写在页面脚本里（如 snxsw 的 `document.writeln(qsbs.bb('<b64>'))`），
  // 此前只能靠 <js> 规则解码，而 <js> 因安全边界被一律忽略 —— 于是正文永远取不到。
  // 本原语把「解码」这件事收敛成一个**声明式正则变换**：不给规则任何分支/循环/取值能力，
  // 因此可以在不放开任意脚本执行的前提下，让这类站点正常出正文。
  // 语义：全局匹配正则 → 每个匹配取捕获组 1（无捕获组则取整段）→ Base64→UTF-8 解码 → 返回片段数组。
  const B64_PREFIX = '<b64>';
  // Base64 → UTF-8 文本。容忍 URL-safe 字母表（-_）与缺失的 padding；解不出返回 ''（不抛错）。
  function base64Decode(value) {
    const s = String(value ?? '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!s) return '';
    const b64 = s + (s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '');
    try {
      if (typeof atob === 'function') {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder('utf-8').decode(bytes);
      }
      if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
    } catch { /* 非法 Base64：按空片段处理 */ }
    return '';
  }
  // 执行 `<b64>正则` 段：返回解码出的片段数组（保持文档顺序）。
  function b64Segments(raw, pattern) {
    const body = String(pattern || '').trim();
    if (!body) return [];
    let re;
    try { re = new RegExp(body, 'g'); } catch (e) {
      recordWarnOnce('b64', e && e.name, 'b64Segments/regex', body, e);
      return [];
    }
    const input = String(raw ?? '');
    const out = [];
    let matched = 0;
    for (const m of input.matchAll(re)) {
      matched++;
      // 有捕获组就取捕获组，否则取整段。用 `m[1] != null && m[1] !== ''` 而非 `m.length > 1`：
      // 捕获组写在 `(?:…)` 之外但参与不了本次匹配时（如 `(?:x)?`），m[1] 为 undefined，
      // 只判 length 会把 undefined 传给解码器、整段静默丢失。
      const payload = m[1] != null && m[1] !== '' ? m[1] : m[0];
      const decoded = base64Decode(payload);
      if (decoded) out.push(decoded);
    }
    // 有匹配却一个都没解出来 ⇒ 多半是取值形态写错（如捕获组落在非 Base64 片段上），
    // 这类静默失败最难排查，留一条告警给后台诊断面板。
    if (matched && !out.length) recordWarnings([`<b64> 规则匹配到 ${matched} 处，但均无法解码为文本，请检查正则的捕获组：${body}`]);
    return out;
  }

  /* ===== 净化（OnlyOne 支持） ===== */
  // `##正则##替换`（2 个 #）= 循环替换；`##正则##替换###`（3 个 #）= 仅首个（OnlyOne）。
  // 用 ^##(.*?)##(.*?)(#?)$ 判定：第 3 组捕获到 `#` ⇒ onlyOne。
  function parseClean(rule) {
    const s = String(rule);
    const idx = s.indexOf('##');
    if (idx === -1) return null;
    const primary = s.slice(0, idx).trim();
    const m = s.slice(idx).match(/^##(.*?)##(.*?)(#?)$/);
    if (m) return { primary, regex: m[1], replace: m[2] || '', onlyOne: m[3] === '#' };
    // `##正则`（省略第二组 ##）= 删除所有匹配（Legado 语义：空替换可省略）。
    // 旧实现把缺闭合的清洗段当「无操作」（regex=''），导致书源里 `@text##作者：` 这类删除规则静默失效、前缀残留。
    return { primary, regex: s.slice(idx + 2), replace: '', onlyOne: false };
  }
  function applyClean(value, clean) {
    if (!clean || !clean.regex) return value;
    const flags = clean.onlyOne ? '' : 'g';
    try { return String(value).replace(new RegExp(clean.regex, flags), clean.replace); } catch { return value; }
  }
  function applyCleanToResult(result, clean) {
    if (!clean || !clean.regex) return result;
    if (Array.isArray(result)) return result.map(v => applyClean(v, clean));
    return applyClean(result, clean);
  }

  /* ===== 连接符 ===== */
  // 顶层扫描，跳过 `[...]` 与 `##…##`；仅识别双字符 `||`/`&&`/`%%`；混用以首个出现者为准、不嵌套。
  // JSONPath / XPath / 正则段整体不拆分（正则段 `:…` 内可含连接符字符）。
  /* 扫首个连接符；`[...]`、`##…##` 与**脚本区**内部一律跳过 */
  function findConnector(s) {
    let depth = 0; let inHash = false; let inTag = false; let inJs = false;
    for (let i = 0; i < s.length - 1; i++) {
      const two = s.slice(i, i + 2);
      if (two === '##') { inHash = !inHash; i++; continue; }
      if (inHash) continue;
      if (inTag) { if (/^<\/js>/i.test(s.slice(i))) { inTag = false; i += 4; } continue; }
      if (/^<js>/i.test(s.slice(i))) { inTag = true; i += 3; continue; }
      if (inJs) { if (s[i] === '@') inJs = false; continue; }
      if ((i === 0 || s[i - 1] === '@') && /^js:/i.test(s.slice(i))) { inJs = true; i += 2; continue; }
      if (s[i] === '[') depth++;
      else if (s[i] === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (two === '||' || two === '&&' || two === '%%')) return two;
    }
    return null;
  }

  /* 按连接符切分（同一套跳过规则）。脚本区（`<js>…</js>` 块、`@js:` 尾巴）内部的 `||`/`&&`/`%%`
   * 是**脚本自己的运算符**，不是段连接符 —— 实测 2026-09-20：少年小说网的 `<js>` 正文规则含一个 `&&`，
   * 被这里切碎成两段非法 JS，正文恒空。 */
  function splitByConnector(s, connector) {
    const parts = []; let cur = ''; let depth = 0; let inHash = false; let inTag = false; let inJs = false;
    for (let i = 0; i < s.length; i++) {
      const two = s.slice(i, i + 2);
      if (two === '##') { inHash = !inHash; cur += two; i++; continue; }
      if (inHash) { cur += s[i]; continue; }
      if (inTag) {
        cur += s[i];
        if (/^<\/js>/i.test(s.slice(i))) { cur += s.slice(i + 1, i + 5); i += 4; inTag = false; }
        continue;
      }
      if (/^<js>/i.test(s.slice(i))) { cur += '<js>'; i += 3; inTag = true; continue; }
      if (inJs) { if (s[i] === '@') inJs = false; cur += s[i]; continue; }
      if ((i === 0 || s[i - 1] === '@') && /^js:/i.test(s.slice(i))) { cur += 'js:'; i += 2; inJs = true; continue; }
      if (s[i] === '[') { depth++; cur += s[i]; continue; }
      if (s[i] === ']') { depth = Math.max(0, depth - 1); cur += s[i]; continue; }
      if (depth === 0 && two === connector) { parts.push(cur); cur = ''; i++; continue; }
      cur += s[i];
    }
    parts.push(cur);
    return parts;
  }

  function splitConnectors(primary) {
    const s = String(primary).trim();
    if (!s) return { type: null, parts: [s] };
    // `<b64>` 段整体跳过连接符扫描：其后的正则可合法包含 `|`/`||`（交替）与 `##`，按连接符切分会切碎正则。
    if (/^(\$|\/\/|@XPath:|:)/.test(s) || s.startsWith(B64_PREFIX)) return { type: null, parts: [s] };
    const connector = findConnector(s);
    if (!connector) return { type: null, parts: [s] };
    return { type: connector, parts: splitByConnector(s, connector) };
  }

  /* ===== 段链遍历（extract/list 共用） ===== */
  // 仅当剥除后缀后 selector 有效才按索引解析（防 class.0 误判为位置）。
  function selectorValid(base) {
    if (!base) return false;
    try { document.querySelector(cssCompat(base)); return true; } catch { return false; }
  }
  // 解析单个段：剥离尾部位置/排除/数组区间后缀。
  // 返回 { selector, index, kind, unsafe, warn }；selector 空 / kind='children' = 直接子元素索引。
  /* 脚本段里的代码：`js:xxx` → xxx；`<js>xxx</js>` → xxx；不是脚本段 → null */
  function scriptOf(seg) {
    if (/^js:/i.test(seg)) return seg.slice(3);
    if (/^<js>/i.test(seg)) return seg.replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '');
    return null;
  }
  function parseSegment(rawSeg) {
    const seg = String(rawSeg).trim();
    // Legado 脚本段（`@js:` 之后是代码；`<js>…</js>` 是块）。沙箱不可用时由 walkSegments 回落原"忽略+告警"。
    const script = scriptOf(seg);
    if (script !== null) return { selector: '', index: null, kind: 'script', script, unsafe: false, warn: null };
    if (isUnsafe(seg)) return { selector: '', index: null, kind: 'children', unsafe: true, warn: `不支持的安全规则段：${seg}` };
    if (!seg) return { selector: '', index: null, kind: 'children', unsafe: false, warn: null };
    // 纯索引段：.N / [...]（作用于当前节点直接子元素 = children）
    // 判定必须严格：只认「整个段就是纯索引」的形态（.0 / .-1 / [1,3] / [1:4] / [!1]）。
    // 旧代码用宽松的 /^\./ 与 /^\[/ 判定 → 任何以 class 选择器开头的段（.newsContent li!0、.list a.2 等）
    // 都在第一步被当成纯索引段：parseIndexSpec 解析不出 → 原样当 CSS 选择器 →
    // querySelectorAll 对 `... li!0` 抛语法错误 → 被 catch 静默吞掉 → 整段返回空，
    // 于是「位置 / 排除 / 数组区间」后缀对所有标准 CSS 选择器整体失效。
    if (/^\.[-]?\d+$/.test(seg) || /^\[[^\]]*\]$/.test(seg)) {
      const spec = LegadoIndex.parseIndexSpec(seg);
      if (spec) return { selector: '', index: spec, kind: 'children', unsafe: false, warn: null };
      return { selector: seg, index: null, kind: 'css', unsafe: false, warn: null };
    }
    // 位置后缀：tag.a.0 / tag.a.-1
    let m = seg.match(/\.([-]?\d+)$/);
    if (m) {
      const base = seg.slice(0, seg.length - m[0].length);
      if (base && selectorValid(base)) {
        return { selector: base, index: LegadoIndex.parseIndexSpec('.' + m[1]), kind: base === 'children' ? 'children' : 'css', unsafe: false, warn: null };
      }
      return { selector: seg, index: null, kind: 'css', unsafe: false, warn: null };
    }
    // 排除后缀：class.li!0:2 / class.li!-1
    m = seg.match(/!([-]?\d+)(?::[-]?\d+)*$/);
    if (m) {
      const base = seg.slice(0, seg.length - m[0].length);
      if (base && selectorValid(base)) {
        return { selector: base, index: LegadoIndex.parseIndexSpec(m[0]), kind: base === 'children' ? 'children' : 'css', unsafe: false, warn: null };
      }
      return { selector: seg, index: null, kind: 'css', unsafe: false, warn: null };
    }
    // 数组/区间后缀：tag.li[1,3] / tag.li[1:4] / children[1]
    m = seg.match(/\[[^\]]*\]$/);
    if (m) {
      const base = seg.slice(0, seg.length - m[0].length);
      const spec = LegadoIndex.parseIndexSpec(m[0]);
      if (spec && base && selectorValid(base)) {
        return { selector: base, index: spec, kind: base === 'children' ? 'children' : 'css', unsafe: false, warn: null };
      }
      if (spec && !base) return { selector: '', index: spec, kind: 'children', unsafe: false, warn: null };
      return { selector: seg, index: null, kind: 'css', unsafe: false, warn: null };
    }
    if (seg === 'children') return { selector: 'children', index: null, kind: 'children', unsafe: false, warn: null };
    return { selector: seg, index: null, kind: 'css', unsafe: false, warn: null };
  }

  function applyIndexToNodes(nodes, spec) {
    if (!spec) return nodes;
    return LegadoIndex.applyToArray(nodes, spec);
  }

  function walkSegments(raw, primary, mode) {
    // raw 可为 HTML 字符串，也可为已解析的 Element（如 list 返回的单张卡片节点）。
    const isElement = typeof raw === 'object' && raw !== null && raw.nodeType === 1;
    const root = isElement ? raw : new DOMParser().parseFromString(String(raw), 'text/html');
    const eng = legadoEng();
    const segments = eng ? eng.splitSegs(primary) : String(primary).replace(/^@css:/, '').split('@');
    let nodes = [root];
    let values = [];
    const warnings = [];
    const selWarned = new Set(); // 同一非法选择器只告警一次（避免逐节点刷屏）
    for (let si = 0; si < segments.length; si++) {
      const rawSegment = segments[si];
      /* 后续段里若还有脚本段，本段（字段/属性段）命中后**不能** break —— 真实源大量是
       * `id.x@iframe@src @js: …`（先取片段，再用脚本加工）。纯声明式规则（后面没有脚本）
       * 仍走原来的 break，行为逐字不变。 */
      const restHasScript = segments.slice(si + 1).some((s) => /^\s*(js:|<js>)/i.test(s));
      if (mode === 'list' && (!rawSegment.trim() || FIELD_RE.test(rawSegment.trim()))) continue;
      const seg = parseSegment(rawSegment);
      if (seg.warn) warnings.push(seg.warn);
      if (seg.unsafe) { nodes = []; values = []; break; }
      /* 脚本段：`result` = 前序段的产物（Legado 语义）。沙箱不可用时**回落**到今天的行为
       * （空结果 + 同一条告警文案），保证对拍夹具与生产行为逐字不变。 */
      if (seg.kind === 'script') {
        const r = eng ? eng.applyScript(seg, { values, nodes, raw, isElement, root, mode, ctx: scen }) : { skipped: true };
        if (r.skipped) warnings.push(`不支持的安全规则段：${rawSegment.trim()}`);
        else if (r.failed) recordWarnOnce('js-script', 'run', 'walkSegments', seg.script, new Error(r.error));
        else { values = r.values; nodes = r.nodes; }
        if (r.skipped || r.failed) { nodes = []; values = []; }
        break;
      }
      if (mode === 'extract' && seg.selector && FIELD_RE.test(seg.selector)) {
        values = nodes.map(n => {
          if (seg.selector === 'html' || seg.selector === 'all') return n.innerHTML;
          if (['href', 'src', 'content'].includes(seg.selector)) return n.getAttribute(seg.selector);
          return text(n);
        });
        if (restHasScript) continue;   // 后面还有脚本段 ⇒ 把片段交给它
        break;
      }
      // 通用属性字段段（如 @title/@data-*）：节点带同名属性则取属性值，否则按同名子标签兜底。
      // Legado 语义：末段为任意属性名，因此只在 segments 的最后一段命中；前面段应是 CSS 选择器。
      // 不加这个限制会把标签选择器 'a' 误当属性名处理（如 a@href 中第一段 'a' 应选 <a> 节点）。
      const isLastSegment = rawSegment === segments.filter(Boolean).pop();
      if (mode === 'extract' && isLastSegment && seg.selector && /^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(seg.selector) && seg.index == null) {
        values = nodes.map(n => {
          const v = n.getAttribute?.(seg.selector);
          if (v != null && v !== '') return v;
          const child = n.querySelector?.(seg.selector);
          return child ? text(child) : (v ?? '');
        });
        break;
      }
      if (seg.kind === 'children' || !seg.selector) {
        // 空段（规则以 @ 开头时 split('@') 产生，如 @href/@onclick）表示「作用于当前节点本身」。
        // 旧实现把空段当子节点索引执行 nodes=[] 清空，@开头的字段规则全部取空（目录 @href 长期靠 getAttribute 兜底掩盖，
        // @onclick 这类无兜底的字段直接失效）——extract 模式跳过空段即可从根节点取属性。
        if (!rawSegment.trim()) continue;
        nodes = applyIndexToNodes(nodes.flatMap(n => (n.children ? [...n.children] : [])), seg.index);
        continue;
      }
      let sel = cssCompat(seg.selector);
      // :contains(文本) 伪类：先剥离成纯选择器，命中后再按文本过滤（jQuery 风格语义）
      let needles = [];
      if (/::?contains\(/i.test(sel)) {
        const c = splitContains(sel);
        sel = c.sel;
        needles = c.needles;
      }
      if (needles.length && !sel) sel = '*'; // 纯 :contains(文本) 段 → 匹配全部后代再过滤
      let next = [];
      for (const n of nodes) {
        // tag.* 兼容降级是【逐节点】判断：直接子元素为空的节点按后代重试。
        // 之前用全局 next.length 判断，多容器页面（如 snxsw 拆出「最新章节」+「章节列表」两个 ul.chapter-list）
        // 会让第一个容器命中后其余容器因 :scope 直查为 0 被整段跳过，目录静默缺章。
        let got = [];
        try { got.push(...n.querySelectorAll(sel)); } catch { if (!selWarned.has(sel)) { selWarned.add(sel); warnings.push(`选择器非法或不被支持，已跳过：${sel}`); } }
        if (!got.length && sel.startsWith(':scope > ')) {
          try { got.push(...n.querySelectorAll(sel.slice(':scope > '.length))); } catch { /* 忽略 */ }
        }
        if (needles.length) got = got.filter(el => needles.every(kw => text(el).includes(kw)));
        next.push(...got);
      }
      nodes = applyIndexToNodes(next, seg.index);
    }
    return { nodes, values, warnings };
  }

  /* ===== 结果合并 ===== */
  // `||` 首个非空（全量平铺取首个）；`&&` 顺序合并；`%%` 按列交错（短列表跳空不补 null）；
  // 无连接符时保持旧语义：空值保留，仅末尾按「单值→字符串 / 多值→数组」收敛。
  function mergeResults(results, type) {
    if (!type) {
      const flat = [];
      for (const r of results) {
        if (Array.isArray(r)) flat.push(...r);
        else flat.push(String(r ?? ''));
      }
      return flat.length <= 1 ? (flat[0] || '') : flat;
    }
    const asArray = r => (Array.isArray(r) ? r : [r]).map(v => String(v ?? '').trim()).filter(Boolean);
    if (type === '||') {
      const flat = results.flatMap(asArray);
      return flat[0] || '';
    }
    if (type === '&&') {
      const flat = results.flatMap(asArray);
      return flat.length <= 1 ? (flat[0] || '') : flat;
    }
    if (type === '%%') {
      const cols = results.map(asArray);
      const max = cols.reduce((mx, c) => Math.max(mx, c.length), 0);
      const out = [];
      for (let i = 0; i < max; i++) for (const col of cols) if (i < col.length) out.push(col[i]);
      return out.length <= 1 ? (out[0] || '') : out;
    }
    const flat = results.flatMap(asArray);
    return flat.length <= 1 ? (flat[0] || '') : flat;
  }

  function jsonPath(data, path) {
    const tokens = path.replace(/^\$\.?/, '').match(/[^.[\]]+|\[(?:\*|\d+)\]/g) || [];
    return tokens.reduce((items, token) => items.flatMap(value => {
      const key = token.replace(/^\[|\]$/g, '');
      if (key === '*') return Array.isArray(value) ? value : Object.values(value || {});
      return value?.[key] === undefined ? [] : [value[key]];
    }), [data]);
  }

  // 单段主规则提取（不处理连接符与净化）。
  function extractPrimary(raw, primary) {
    const p = String(primary).trim();
    if (!p) {
      // 纯净化规则（##…##，无主选择器）：被清洗对象就是原始内容本身。
      // （旧引擎此路径因 querySelectorAll('') 抛错而返回空，属死路；按 PRD 验收补正。
      //  字符串按 DOM 文本归一（去标签、折叠空白），Element 直接用其文本，与 extract 语义一致。）
      if (typeof raw === 'object' && raw !== null && raw.nodeType) return [text(raw)];
      const parsed = new DOMParser().parseFromString(String(raw ?? ''), 'text/html');
      return [text(parsed.body || parsed)];
    }
    // 受控解码原语：`<b64>正则` —— 解码片段即终值，不再进入 DOM 段链（返回数组，由调用方按段拼接）。
    if (p.startsWith(B64_PREFIX)) return b64Segments(raw, p.slice(B64_PREFIX.length));
    let values = [];
    // L3：四个原语分支的异常一律「捕获 + 告警 + 返回空」，不再向外抛。
    // 理由：向外抛会被 core.js 的 extractRule 裸 catch 吞成 fallback，规则失败与规则未命中
    // 在可观测层面完全无法区分（且该 catch 属 §0 核心区，不得改动）。
    // 结果等值：这些路径原本抛出后同样得到空值，故此改动不改变任何站点的可见结果。
    if (p.startsWith('$')) {
      // JSON 节点的值：`$.a.b` 之后可接 `@js:` 段（见 YRLegadoEngine.jsonChain）
      const jp = (r, q) => {
        try { return jsonPath(parseJsonLoose(r), q); }
        catch (e) { recordWarnOnce('jsonpath-value', e && e.name, 'extractPrimary/$', q, e); return []; }
      };
      const eng = legadoEng();
      values = eng && eng.jsonChain ? eng.jsonChain(raw, p, { jsonPath: jp }) : jp(raw, p);
    } else if (p.startsWith('//') || p.startsWith('@XPath:')) {
      try {
        const doc = new DOMParser().parseFromString(String(raw), 'text/html');
        const expression = p.replace('@XPath:', '');
        const result = doc.evaluate(expression, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        values = Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i));
      } catch (e) {
        recordWarnOnce('xpath-value', e && e.name, 'extractPrimary/xpath', p, e);
        values = [];
      }
    } else if (p.startsWith(':')) {
      try {
        const match = new RegExp(p.slice(1), 'g');
        values = Array.from(String(raw).matchAll(match), m => m[1] ?? m[0]);
      } catch (e) {
        recordWarnOnce('regex-value', e && e.name, 'extractPrimary/regex', p, e);
        values = [];
      }
    } else {
      const walked = walkSegments(raw, p, 'extract');
      if (walked.warnings.length) recordWarnings(walked.warnings);
      values = walked.values.length ? walked.values : walked.nodes.map(text);
    }
    return values.map(v => (typeof v === 'object' && v?.nodeType ? text(v) : String(v ?? '')));
  }

  function extract(raw, rule, baseUrl) {
    if (!rule) return '';
    if (baseUrl) scen.baseUrl = baseUrl;
    /* 脚本返回的"合成节点"（`ruleExplore.bookList` 常返回 [{name,url,author}]）：此时规则写作
     * 字段名（name/url/…），直接取该字段 —— 与 Legado 对"列表项是对象"的语义一致。 */
    if (raw && raw.__synth) { const e = legadoEng(); return e ? e.synthField(raw, rule) : ''; }
    // {{bookId}} 预替换必须在**拆连接符与净化之前**：否则 `$.id##^(.+)$##/shuku/{{bookId}}-$1/`
    // 这类写在净化替换串里的占位符永远换不掉（净化在提取之后执行）。
    // 先拆连接符再逐段净化：净化段（##…##）只作用于其所在的段。
    // 旧流程先 parseClean 会把首段净化后的 `||备选段` 整个吞进替换串（##…##||xxx 场景），备选段静默失效。
    // splitConnectors 原生跳过 ##…## 内部，可安全先行。
    const { type, parts } = splitConnectors(substVars(rule).trim());
    const results = parts.map(part => {
      const clean = parseClean(part);
      const primary = clean ? clean.primary : part.trim();
      const merged = mergeResults([extractPrimary(raw, primary)], null);
      return applyCleanToResult(merged, clean);
    });
    return mergeResults(results, type);
  }

  /* JSON 解析（带「HTML 外壳剥除」兜底）：上游返回的裸 JSON 一旦交给浏览器渲染，Chromium 会把它
   * 包成「JSON 查看器」页面 —— 真 JSON 原样落在 <pre> 内，Content-Type 变成 text/html：
   *   <html><head><meta charset="utf-8"></head><body><pre>{"code":0,…}</pre>
   *   <div class="json-formatter-container"></div></body></html>
   * 于是 JSONPath 规则拿到 HTML，JSON.parse 抛 SyntaxError，搜索/目录**静默零结果**
   * （2026-09-19 实测七猫：21172 字符的查看器页面 + 控制台 `[jsonpath-list] 规则执行失败（SyntaxError）`）。
   * 服务端渲染出口已做同一件事（src/services/render.js 的 unwrapJsonViewer）——这里再兜一层，
   * 覆盖不经渲染通道 / 用户在单页里直接喂 HTML 的情形。**只在 JSON.parse 失败时尝试**，
   * 解析成功或剥不出 JSON 时行为与改动前逐字相同（异常照旧上抛，告警口径不变）。 */
  function parseJsonLoose(raw) {
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); }
    catch (err) {
      const m = raw.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
      if (!m) throw err;
      const inner = m[1].replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, named) => {
        if (hex) return String.fromCodePoint(parseInt(hex, 16));
        if (dec) return String.fromCodePoint(Number(dec));
        const namedMap = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
        return namedMap[String(named).toLowerCase()] || all;
      });
      return JSON.parse(inner);
    }
  }

  function listSingle(raw, primary) {
    // L3：与 extractPrimary 同姿态 —— 原语异常捕获后告警并返回空列表，不向外抛。
    if (primary.startsWith('$')) {
      try {
        return jsonPath(parseJsonLoose(raw), primary);
      } catch (e) {
        recordWarnOnce('jsonpath-list', e && e.name, 'listSingle/$', primary, e);
        return [];
      }
    }
    if (primary.startsWith(':')) {
      try {
        return Array.from(String(raw).matchAll(new RegExp(primary.slice(1), 'g')), m => m[0]);
      } catch (e) {
        recordWarnOnce('regex-list', e && e.name, 'listSingle/regex', primary, e);
        return [];
      }
    }
    const walked = walkSegments(raw, primary, 'list');
    if (walked.warnings.length) recordWarnings(walked.warnings);
    return walked.nodes;
  }

  function list(raw, rule, baseUrl) {
    if (!rule) return [];
    if (baseUrl) scen.baseUrl = baseUrl;
    const ruleStr = substVars(rule);
    const clean = parseClean(ruleStr);
    const primaryRaw = clean ? clean.primary : String(ruleStr).trim();
    const reverse = primaryRaw.startsWith('-');
    const primary = primaryRaw.replace(/^-/, '').trim();
    if (!primary) return [];
    // 连接符支持：站点同一入口存在多套页面模板时（如 snxsw 新旧分类页并存），
    // bookList 可用 `||` 声明备选列表容器——取首个非空的节点集（与 extract 的 || 语义一致）。
    const { type, parts } = splitConnectors(primary);
    let result;
    if (type && !primary.startsWith('$') && !primary.startsWith(':')) {
      const lists = parts.map(p => listSingle(raw, p.trim()));
      result = type === '||' ? (lists.find(l => l.length) || []) : lists.flat();
    } else {
      result = listSingle(raw, primary);
    }
    return reverse ? result.reverse() : result;
  }

  /* ===== URL 模板（白名单函数：受控映射，不执行任意 JS） ===== */
  // base64Encode：浏览器 btoa（先 UTF-8 编码，支持中文），Node 环境 Buffer 兜底。
  function base64Encode(value) {
    const s = String(value ?? '');
    try {
      if (typeof btoa === 'function') {
        let bin = '';
        for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
        return btoa(bin);
      }
      if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
    } catch { /* 编码失败返回空串 */ }
    return '';
  }
  /* ===== 非 UTF-8 站点的百分号编码（GBK 搜索关键词） ===== */
  // 背景：部分中文小说站（如 bqgbi.net）声明 charset=gbk，其搜索接口按「站点编码」解析提交的字节，
  // 因此关键词必须做 GBK 百分号编码。用 encodeURIComponent（UTF-8）提交时，站点把 UTF-8 字节按 GBK 解，
  // 关键词变乱码 → 恒返回 0 条（bqgbi 实测：UTF-8 0 条 / GBK 100 条）。浏览器 TextEncoder 只支持 UTF-8，
  // 故用 TextDecoder('gbk') 反查「字符 → GBK 双字节」建表（一次性、约 2.4 万条，缓存复用）。
  let gbkTableCache = null;
  function gbkEncodeTable() {
    if (gbkTableCache) return gbkTableCache;
    const map = new Map();
    try {
      const dec = new TextDecoder('gbk');
      const pair = new Uint8Array(2);
      for (let b1 = 0x81; b1 <= 0xFE; b1++) {
        pair[0] = b1;
        for (let b2 = 0x40; b2 <= 0xFE; b2++) {
          if (b2 === 0x7F) continue; // 0x7F 不是合法 GBK 尾字节
          pair[1] = b2;
          const s = dec.decode(pair);
          if (s.length === 1 && s.charCodeAt(0) !== 0xFFFD && !map.has(s)) map.set(s, [b1, b2]);
        }
      }
    } catch { /* 该环境无 gbk 解码表：保持空表，调用方回落 UTF-8 */ }
    gbkTableCache = map;
    return map;
  }
  const HEX_UPPER = '0123456789ABCDEF';
  function percentEncodeAs(value, charset) {
    const name = String(charset || '').toLowerCase();
    if (/(^|x-)(gbk|gb2312|gb18030)$/.test(name)) {
      const table = gbkEncodeTable();
      if (table.size) {
        let out = '';
        for (const ch of String(value)) {
          if (ch.codePointAt(0) < 0x80) { out += encodeURIComponent(ch); continue; }
          const pair = table.get(ch);
          // 表外字符（GBK 不收的生僻字/emoji）回落 UTF-8：站点侧本来也搜不到，至少不产生非法字节
          if (!pair) { out += encodeURIComponent(ch); continue; }
          out += '%' + HEX_UPPER[pair[0] >> 4] + HEX_UPPER[pair[0] & 15] + '%' + HEX_UPPER[pair[1] >> 4] + HEX_UPPER[pair[1] & 15];
        }
        return out;
      }
    }
    return encodeURIComponent(value);
  }
  // 按逗号切分参数列表（引号内的逗号不切），供 java.encodeURI(key,'gbk') 这类双参调用使用
  function splitTemplateArgs(raw) {
    const parts = []; let cur = '', quote = null;
    for (const ch of String(raw || '')) {
      if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
      if (ch === ',') { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur);
    return parts.map(s => s.trim());
  }
  /* ── 当前书上下文（供 {{bookId}} 使用）─────────────────────────────
   * 为什么需要它：有些站点的章节地址形如 /shuku/<书号>-<章节号>/，路径里要**两段拼接**，
   * 而目录接口返回的章节项只有章节号、没有书号 —— 声明式规则无从得到书号。
   * 这里提供唯一一个受控变量 {{bookId}}：由**当前书的 bookUrl** 推出，纯字符串提取，不执行任何脚本。
   * 未调用 setBook 时 bookId 为空串，{{bookId}} 会被替换成空（既有书源不受影响）。
   */
  const bookCtx = { url: '', id: '' };

  /** 从书籍 URL 推书号：取 query 的 id/book_id，或 pathname 最后一段里的最后一串数字。
   *  query 在前、pathname 在后 ⇒ 取值优先级与旧实现一致（旧实现只看 pathname）。
   *  query 兜底是 2026-09-20 为七猫 App 域加的：它的详情地址形如
   *  `/api/v4/book/detail?id=143170&sign=…`，pathname 里一个数字都没有。 */
  function bookIdOf(url) {
    try {
      const u = new URL(String(url || ''), 'http://x/');
      const seg = (u.pathname.replace(/\/+$/, '').split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '');
      if (/^\d+$/.test(seg)) return seg;
      const nums = [u.searchParams.get('id') || '', u.searchParams.get('book_id') || ''].concat(seg.match(/\d+/g) || []);
      const hit = nums.filter((x) => /^\d+$/.test(x));
      return hit.length ? hit[hit.length - 1] : '';
    } catch { return ''; }
  }
  /** 书源**声明的全部域名** —— 实现收口在 `public/js/source-hosts.js`（浏览器与 Node 共用同一份；
   *  `tests/qa-source-hosts-parity.js` 拿它与 `src/services/sources.js:hostsOfSource` **逐条对拍**）。
   *
   *  为什么需要它：多域名书源（七猫 App 域线 `bookSourceUrl=www.qimao.com`，而搜索/详情在
   *  api-bc.wtzw.com、目录/正文在 api-ks.wtzw.com）的「这条地址属不属于本源」判据若只比一个域，
   *  会把**每一条**合法章节地址判非法 ⇒ 点章节白走一遍 repairBadHref 的网络重抓 ⇒ 用户看到
   *  「点章节没反应」（2026-09-20 实测）。
   *
   *  ⚠️ 环境里没有 `window`（如 node:vm 里跑的引擎单测）时返回**空集合**：调用方 `isSourceHost`
   *  会回落到「与 bookSourceUrl 同域」的旧判据，行为与引入本判据之前完全一致。 */
  function hostsOf(source) {
    const sh = typeof window !== 'undefined' && window.YRSourceHosts;
    return sh ? sh.hostsOf(source) : new Set();
  }
  /** 登记当前书（在进入详情/目录前调用）。返回解出的书号，便于调用方判断。 */
  function setBook(url) {
    bookCtx.url = String(url || '');
    bookCtx.id = bookIdOf(bookCtx.url);
    return bookCtx.id;
  }
  function getBookId() { return bookCtx.id; }
  /** 规则串里的 {{bookId}} 预替换。
   *  只在规则串**确实含该占位符**时才做替换（不含则原样返回，零回归）；
   *  未登记书时替换为空串 —— 与 template() 对 {{bookId}} 的处理保持一致（不保留字面量，避免选择器语义诡异）。 */
  function substVars(rule) {
    const s = String(rule == null ? '' : rule);
    if (s.indexOf('{{bookId}}') < 0 && !/\{\{\s*bookId\s*\}\}/.test(s)) return s;
    return s.replace(/\{\{\s*bookId\s*\}\}/g, bookCtx.id || '');
  }

  /* URL 模板求值。两条入口：整段 `@js:`（沙箱返回完整 URL）与 `{{…}}`（逐个求值）。
   * ⚠️ 沙箱分支只在「整段 @js:」或「白名单/变量/算术都不是」时才走到；存量源的模板不落在这里
   *    （静态可达性：改前扫描 11 个源 365 个字符串字段，URL 位置的 @js: 前缀 = 0 处）。 */
  function template(url, vars) {
    vars = vars || {};
    const raw = String(url || '');
    const js = raw.match(/^\s*@js:\s*([\s\S]*)$/);
    if (js) return templateUrlScript(js[1], vars);
    return raw.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_, exp) => resolveTemplate(String(exp).trim(), vars));
  }

  function templateUrlScript(src, vars) {
    const eng = legadoEng();
    if (!eng || typeof eng.evalUrlScript !== 'function') throw new Error('URL 的 @js: 需要 JS 沙箱（仅在本机回环 origin 启用）');
    return String(eng.evalUrlScript(src, vars) ?? '');
  }

  /* 单个 {{…}} 的求值顺序：白名单函数 → 变量 → 纯算术 → 沙箱表达式（失败回退空串 = 既有语义） */
  function resolveTemplate(e, vars) {
    const fn = e.match(/^(java\.(?:encodeURI|encodeURIComponent|base64Encode)|Math\.random)\s*\(([\s\S]*)\)$/);
    if (fn) return evalWhitelistFn(fn, vars);
    return resolveTemplateRest(e, vars);
  }

  function resolveTemplateRest(e, vars) {
    if (/^(key|page|bookId)$/.test(e)) return templateVar(e, vars);
    return resolveArithOrScript(e, vars);
  }

  function resolveArithOrScript(e, vars) {
    const sub = e.replace(/page/g, String(vars.page ?? 1));
    if (/^[\d\s()+*/%.-]+$/.test(sub)) return templateArith(e, vars);
    return templateScript(e, vars);
  }

  function templateVar(e, vars) {
    const v = vars[e] != null && vars[e] !== '' ? vars[e] : (e === 'bookId' ? bookCtx.id : '');
    return encodeURIComponent(v ?? '');
  }

  function templateArith(e, vars) {
    try { return String(Function(`"use strict";return (${e.replace(/page/g, String(vars.page ?? 1))})`)()); } catch { return ''; }
  }

  /* 白名单未命中的表达式：试探沙箱。沙箱不在、或该串其实是"语句块"
   * （存量源「御宅屋」的 `{{url=…; cookie.removeCookie(url);}}` 就是这种），一律回退空串。 */
  function templateScript(e, vars) {
    const eng = legadoEng();
    const r = eng && typeof eng.evalExpr === 'function' ? eng.evalExpr(e, vars) : null;
    return r && r.ok ? String(r.value ?? '') : '';
  }

  // 白名单函数（仅接受 `key` 或单/双引号字符串字面量，不接受任意表达式，防注入）：
  //   {{java.encodeURI(key)}} / {{java.encodeURIComponent(key)}} → encodeURIComponent(key)
  //   {{java.encodeURI(key,'gbk')}} → 按 GBK 做百分号编码（非 UTF-8 站点搜索要用，见 percentEncodeAs）
  //   {{java.base64Encode(key)}} / {{java.base64Encode('字面量')}} → Base64(key)
  //   {{Math.random()}} → String(Math.random())
  function evalWhitelistFn(fn, vars) {
    const argsRaw = (fn[2] || '').trim();
    if (fn[1] === 'Math.random') return argsRaw ? '' : String(Math.random());
    return encodeByArgs(fn[1], splitTemplateArgs(argsRaw), vars);
  }

  function encodeByArgs(name, args, vars) {
    const value = readTemplateArg(args[0], vars);
    if (value === null) return '';
    return name === 'java.base64Encode' ? base64Encode(value) : encodeCharset(value, args, vars);
  }

  function encodeCharset(value, args, vars) {
    const charset = args.length > 1 ? readTemplateArg(args[1], vars) : null;
    return charset && !/^utf-?8$/i.test(charset) ? percentEncodeAs(value, charset) : encodeURIComponent(value);
  }

  function readTemplateArg(raw, vars) {
    const a = String(raw ?? '').trim();
    if (a === 'key') return String(vars.key ?? '');
    const lit = a.match(/^(['"])([\s\S]*)\1$/);
    return lit ? lit[2] : null;
  }
  /* 剔除浏览器禁改的头（User-Agent / Cookie / Referer / Origin …）。
   * 这些由浏览器或中继/服务端自己填，页面里设了也发不出去；留在 headers 对象里只会让人
   * 以为「书源的 UA 生效了」。返回**新对象**，不改调用方的入参（书源对象常被直接复用）。 */
  const FORBIDDEN_HEADERS = /^(user-agent|cookie|referer|origin|host|connection|content-length|accept-encoding|sec-.*)$/i;
  function omitForbiddenHeaders(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
      if (FORBIDDEN_HEADERS.test(k)) continue;
      out[k] = v;
    }
    return out;
  }

  function parseUrl(spec, baseUrl, vars = {}) {
    // 从末尾找到 `,{"..."` 形式的分割点，避免 URL 中本身含 `,{` 时被误截断。
    let urlPart = String(spec || '').trim(), optionPart = null;
    let i = urlPart.lastIndexOf(',{');
    while (i > 0) {
      try { optionPart = JSON.parse(urlPart.slice(i + 1)); urlPart = urlPart.slice(0, i).trim(); break; }
      catch { i = urlPart.lastIndexOf(',{', i - 1); }
    }
    let options = {};
    try { options = optionPart ? optionPart : {}; } catch { /* 保持默认 */ }
    // body 同样应用模板替换（{{java.encodeURI(key)}} 等），保证 parseUrl 与 request 语义一致
    if (options.body) options.body = template(String(options.body), vars);
    return { url: absolute(template(urlPart, vars), baseUrl), ...options };
  }
  /* fetch 抛 TypeError 时 message 只有 `Failed to fetch`，对用户零信息量，还容易被误读成
   * 「源站挂了」。两种最常见的成因处理方式完全不同，直接翻译掉：
   *   ① 出口是中继（127.0.0.1 / localhost）—— 中继没起，或线上域名下被 Local Network Access 拒；
   *   ② 出口是裸源站 —— 站点不回 Access-Control-Allow-Origin，请求发出去了但读不到 body。
   * 其它错误原样返回，避免把真正的上游故障改写掉。 */
  function fetchHint(err, target, origin) {
    const msg = String((err && err.message) || err);
    if (!/Failed to fetch|NetworkError|Load failed|fetch failed|timed out/i.test(msg)) return err;
    const viaLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/i.test(String(target));
    const e = new Error(viaLocal
      ? '抓取失败：连不上本机中继。确认 node tools/local-relay.js 正在运行；用线上域名打开时浏览器会问「是否允许访问本地网络」，需点允许'
      : `抓取失败：请求没发出去（${origin}）。站点不回跨域头时浏览器读不到响应，请在设置里改用本机中继`);
    e.cause = err;
    return e;
  }
  /* 请求级取消（2026-11-25）：预取链切章/后台化时要能真的掐断在飞请求。
   * 只在调用方给了外部 signal 时才包一层；没给就与改造前**逐字节等价**（零行为变化）。
   * 不做 try/finally 清理：AbortSignal.timeout 自带 GC，转发监听一律 once，不需要手工摘。 */
  function requestSignal(ext) {
    const t = AbortSignal.timeout(75000);
    if (!ext) return t;
    if (typeof AbortSignal.any === 'function') { try { return AbortSignal.any([t, ext]); } catch { /* 落到手工转发 */ } }
    const c = new AbortController();
    const relay = e => { const s = (e && e.target) || e; try { c.abort(s && s.reason); } catch { /* 已中止 */ } };
    if (t.aborted || ext.aborted) relay(t.aborted ? t : ext);
    else { t.addEventListener('abort', relay, { once: true }); ext.addEventListener('abort', relay, { once: true }); }
    return c.signal;
  }
  /* ── 扩展通道（2026-12-04）───────────────────────────────────────────────────
   * 装了「源阅抓取桥」扩展时，请求由扩展的 service worker 发出：不受页面 CORS 约束，
   * 出口仍是用户自己的网络（家宽/移动），所以既不用跑本机中继，也不吃机房 ASN 的 403。
   * 没装就返回 null，调用方原样走中继/直连 —— 三条通道互不干扰。
   * 探测失败只缓存 5 秒：扩展刚装好但页面还没刷新时，别让一次失败锁死整个会话。 */
  let extProbe = null;
  let extProbeAt = 0;
  function makeExtClient() {
    const pending = new Map();
    window.addEventListener('message', e => {
      if (e.source !== window) return;
      const d = e.data;
      if (!d || d.__yuanread !== 1 || d.type !== 'res') return;
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      clearTimeout(p.timer);
      d.error ? p.reject(new Error(d.error)) : p.resolve(d);
    });
    return {
      request(payload) {
        return new Promise((resolve, reject) => {
          const id = 'r' + Math.random().toString(36).slice(2) + Date.now().toString(36);
          const timer = setTimeout(() => { pending.delete(id); reject(new Error('扩展超时')); }, 65000);
          pending.set(id, { resolve, reject, timer });
          window.postMessage({ __yuanread: 1, type: 'req', id, ...payload }, '*');
        });
      },
    };
  }
  function probeExt() {
    const now = Date.now();
    if (extProbe && now - extProbeAt < 5000) return extProbe;
    extProbeAt = now;
    extProbe = new Promise(resolve => {
      const id = 'p' + Math.random().toString(36).slice(2);
      const onMsg = e => {
        if (e.source !== window) return;
        const d = e.data;
        if (!d || d.__yuanread !== 1 || d.id !== id || d.type !== 'pong') return;
        window.removeEventListener('message', onMsg);
        resolve(makeExtClient());
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ __yuanread: 1, type: 'ping', id }, '*');
      setTimeout(() => { window.removeEventListener('message', onMsg); resolve(null); }, 400);
    }).then(c => markExt(c));
    return extProbe;
  }
  /* 同步标志，给别的文件用（`net.js` 据此把正文优先走 plain：扩展只能发 HTTP、不能渲染页面，
   * 让 webView 排第一等于每章先白等一次渲染队列）。 */
  function markExt(client) { window.__YREAD_EXT_READY = !!client; return client; }
  /* 返回 null = 「扩展不在」，调用方继续走中继；抛错 = 「扩展在但这次请求失败」，不再降级
   * （降级只会让真正的错误被中继的连接失败盖掉）。 */
  async function requestViaExt(opts, body) {
    const ext = await probeExt();
    if (!ext) return null;
    let r;
    try { r = await ext.request({ url: opts.url, method: opts.method || 'GET', headers: opts.headers || {}, body }); }
    catch (err) { console.warn('[ext] 扩展通道失败，降级中继：', err && err.message); return null; /* 扩展无响应/超时：当作没装，走中继 */ }
    if (r.status >= 200 && r.status < 300) return { raw: r.body, url: r.url || opts.url, finalUrl: r.finalUrl || '' };
    throw new Error(`请求失败：${r.status}${r.body && /<title>([^<]{1,60})/.test(r.body) ? `（${/<title>([^<]{1,60})/.exec(r.body)[1].trim()}）` : ''}`);
  }
  async function request(spec, baseUrl, vars, reqOpts) {
    // 超时 75s（原 35s 过短）：服务端最坏链路约 57s（20s 直接 fetch 失败后降级 renderPage：goto 30s + 智能等待 6s + 浏览器就绪约 1s），另有 serial 串行队列排队叠加；75s 覆盖最坏链路并留出排队缓冲，避免前端先抛 signal timed out
    const opts = parseUrl(spec, baseUrl, vars);
    /* 书源声明的 header 必须在这里兜底合上（2026-12-09）。
     * 背景：`/api/fetch` 的转发层只认**服务端**那份书源（`data/sources.json`），而网页端的书源
     * 是存在用户浏览器里的 —— 用户在书源面板里改 header、或导入一条服务端没有的源，转发层就拿不到。
     * 七猫这类接口（`api-bc.wtzw.com` 搜索/详情、`api-ks.wtzw.com` 目录/正文）把 `sign`、`qm-params`
     * 这些**空值头**也算进签名拼接串，少一个就是 44010102 / Unauthorized，症状是「搜得到、分类空白」。
     * 所以：调用方没显式传 headers 时，用书源 header 补上；传了就以后者为准（正文链路显式传了）。
     * 只在 opts.headers 缺失时合入 —— 显式 headers 是调用方的意图，不覆盖。 */
    if (!opts.headers && baseUrl) {
      try {
        const list = typeof window !== 'undefined' && window.state && Array.isArray(window.state.sources) ? window.state.sources : [];
        const key = String(baseUrl || '');
        const st = list.find((s) => s && (s.bookSourceUrl === key || (key && s.bookSourceUrl && key.indexOf(s.bookSourceUrl) === 0)));
        const h = st && st.header ? (typeof st.header === 'string' ? JSON.parse(st.header) : st.header) : null;
        if (h && typeof h === 'object') opts.headers = h;
      } catch { /* 书源 header 坏 JSON：当作没有，行为与引入本兜底之前一致 */ }
    }
    /* 浏览器把 User-Agent / Cookie / Referer 列为 forbidden header，页面 fetch 设不上去。
     * 走中继时由中继补 UA（见 tools/local-relay.js 的 fixUserAgent）；走服务端时由
     * buildUpstreamHeaders 补 —— 这里只需要别把它们混进来（混进来会被浏览器静默丢掉，
     * 表面上「传了」，实际上游收到的是浏览器自己的 UA，排查时会误判成签名错）。 */
    if (opts.headers && typeof opts.headers === 'object') {
      /* 浏览器把 User-Agent / Cookie / Referer 列为 forbidden header：页面 fetch 设不上去，
       * 混进来会被静默丢掉（表面上「传了」，上游收到的是浏览器自己的 UA，排查时会误判成签名错）。
       * 走中继由 local-relay 补 UA（fixUserAgent），走服务端由 buildUpstreamHeaders 补。 */
      opts.headers = omitForbiddenHeaders(opts.headers);
    }
    // body 同样应用模板替换（如 {{java.encodeURI(key)}}），否则 POST 关键词恒为空 → 搜索无效
    const body = opts.body ? template(String(opts.body), vars) : undefined;
    /* webView 请求不能走扩展（扩展只发 HTTP，不渲染页面）。 */
    if (!opts.webView) { const viaExt = await requestViaExt(opts, body); if (viaExt) return viaExt; }
    const target = window.READER_PROXY ? window.READER_PROXY + encodeURIComponent(opts.url) + (opts.webView ? '&webview=1' : '') + (opts.noCache ? '&nocache=1' : '') : opts.url;
    // 用 .catch 而不是 try/catch：不增加一层嵌套（deep-nesting 预算只许降不许升）
    const res = await fetch(target, { method: opts.method || 'GET', headers: opts.headers, body, signal: requestSignal(reqOpts && reqOpts.signal) })
      .catch(err => { throw fetchHint(err, target, opts.url); });
    if (!res.ok) { // Cloudflare 52x = 源站宕机/超时，detail 是错误页 HTML，不展示；其余非 HTML 才截断展示
    const cf = { 521: '源站拒绝连接（服务器宕机）', 522: '源站连接超时（服务器无响应）', 523: '源站不可达', 525: 'SSL 握手失败' }[res.status];
    let detail = '';
    if (!cf) { try { detail = (await res.text()).slice(0, 100); } catch { /* 忽略 */ } if (/<!DOCTYPE|<html/i.test(detail)) detail = ''; }
    throw new Error(`请求失败：${res.status}${cf ? `（Cloudflare：${cf}，站点暂时不可用，请稍后重试）` : detail ? `（${detail.trim()}）` : ''}`); } return { raw: await res.text(), url: res.url, finalUrl: res.headers.get('x-final-url') || '' };
  }
  /* 页面一加载就探一次扩展：装了的话 `__YREAD_EXT_READY` 立刻为真，正文走 plain 而不是先等渲染。 */
  try { probeExt(); } catch { /* 无 postMessage 环境（Node 侧测试） */ }
  return { extract, list, parseUrl, request, absolute, setBook, getBookId, bookIdOf, hostsOf, getDebug, setScriptContext, parseClean, splitConnectors };
})();
