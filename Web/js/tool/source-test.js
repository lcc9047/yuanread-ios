/* 书源测试工具（public/tool/source-test.html 的脚本）
 *
 * 定位：**面向"这条书源为什么坏"的诊断页**，与书源管理面板（增删改）互补。
 * 四步流水线：搜索 → 详情 → 目录 → 正文，每步都留证：
 *   请求地址 / HTTP 状态 / 耗时 / 响应字节 / 响应片段 / 引擎告警 / 解析出的值。
 *
 * 三条边界（刻意的）：
 *   ① **只读**：不加载 core.js（它一打开页面就 saveSources() 全量 PUT），不保存书源、不写进度；
 *   ② 自己发 fetch 取状态码与字节数 —— SourceEngine.request 在非 2xx 时抛错，拿不到状态码；
 *   ③ 页面上所有来自外部的文本一律走 textContent（不拼 innerHTML），避免被书源响应注入。
 *
 * 放 public/js/tool/ 而不是 public/js/ 直下：globals 扫描只扫一层，这里不产生页面全局；
 * 反过来也就不能裸用 SourceEngine —— 一律显式写 ENG。
 */
(function () {
  'use strict';

  const PROXY = window.READER_PROXY || '';
  /* SourceEngine 由页面内联脚本桥接（它是顶层 const，不挂 window）：见 source-test.html 的说明 */
  const ENG = window.__YR_ENGINE__ || null;
  /* DOM / 主机名小工具（单独一个文件，见 source-test-dom.js 的文件头说明） */
  const DOM = window.YRToolDom;
  const el = DOM.el, kv = DOM.kv, bytes = DOM.bytes, scrollToCard = DOM.scrollToCard, hostsOfSource = DOM.hostsOfSource;
  const LABEL = { search: '搜索', detail: '详情', toc: '目录', content: '正文' };
  const ORDER = ['search', 'detail', 'toc', 'content'];

  const S = { sources: [], src: null, keyword: '剑来', page: 1, bookUrl: '', tocUrl: '', chapterUrl: '', chapters: [] };
  const state = {};          // 每步：{ status:'run'|'ok'|'warn'|'bad', url, resp, warns, error, ...fields }
  const allowedHosts = new Set();

  /* ───────────────────────── 小工具 ───────────────────────── */

  const $ = (id) => document.getElementById(id);




  /* 引擎的告警是模块级累积的 —— 取「执行前后差集」才能定位到是哪一步产生的 */
  function warnMark() { return (ENG.getDebug().warnings || []).length; }
  function warnSince(n) { return (ENG.getDebug().warnings || []).slice(n); }

  async function ensureSandbox() {
    const sb = window.LegadoSandbox;
    if (!sb || !sb.enabled()) return false;
    try { await sb.preload(); return sb.ready(); } catch { return false; }
  }

  /* 自己发请求：需要状态码、耗时与响应原文（引擎的 request 只给 2xx 的正文） */
  async function diag(url) {
    if (!PROXY) return { ok: false, status: 0, bytes: 0, text: '', error: '本页需要本地服务：/api/fetch 不可用' };
    const t0 = performance.now();
    try {
      const resp = await fetch(PROXY + encodeURIComponent(url), { cache: 'no-store' });
      const text = await resp.text();
      return {
        ok: resp.ok, status: resp.status, ms: Math.round(performance.now() - t0), bytes: text.length,
        text, ct: resp.headers.get('content-type') || '', finalUrl: resp.headers.get('x-final-url') || '',
      };
    } catch (e) {
      return { ok: false, status: 0, ms: Math.round(performance.now() - t0), bytes: 0, text: '', error: '请求未发出去：' + String((e && e.message) || e) };
    }
  }

  function nodesOf(text, rule, base) {
    if (!rule) return [];
    try { return ENG.list(text, rule, base) || []; } catch { return []; }
  }

  function valueOf(target, rule, base) {
    if (!rule) return '';
    if (target == null) return '';
    try { return String(ENG.extract(target, rule, base) ?? ''); } catch { return ''; }
  }

  /* ───────────────────── 域名 / 白名单诊断 ─────────────────────
   * 复刻服务端 src/services/sources.js 的口径：书源**声明过的域名** = bookSourceUrl ∪ 结构化 URL 字段
   * ∪ exploreUrl 每行；规则串里内嵌的绝对 URL 也要抠出来（七猫的 tocUrl 就长这样）。 */



  function computeAllowedHosts() {
    allowedHosts.clear();
    for (const s of S.sources) for (const h of hostsOfSource(s)) allowedHosts.add(h);
  }

  /* ───────────────────────── 书源装载 ───────────────────────── */

  function setSource(src, tag) {
    S.src = src;
    for (const k of ORDER) delete state[k];
    S.bookUrl = S.tocUrl = S.chapterUrl = '';
    S.chapters = [];
    renderSource(tag);
    $('sec-steps').hidden = false;
    renderSteps();
  }

  function renderSource(tag) {
    const box = $('src-info');
    box.replaceChildren();
    if (!S.src) return;
    const s = S.src;
    const b = el('div', 'box');
    const head = el('div', 'src-head');
    head.append(el('span', 'src-name', s.bookSourceName || '(未命名书源)'));
    head.append(el('span', 'badge', tag || '已装载'));
    head.append(el('span', 'sub', 'ruleVersion ' + (s.ruleVersion ?? '—')));
    b.append(head);
    b.append(kv([
      ['bookSourceUrl', s.bookSourceUrl || '(空)'],
      ['搜索地址', s.searchUrl || '(空 —— 该源不支持搜索)'],
      ['分组', s.bookSourceGroup || '—'],
      ['代理', s.proxy || 'auto'],
      ['含 @js/<js>', /@js\s*:|<js>/.test(JSON.stringify(s)) ? '是（需要 JS 沙箱）' : '否'],
    ]));
    box.append(b);
    renderAllowDiag();
  }

  function renderAllowDiag() {
    const box = $('allow-diag');
    box.replaceChildren();
    if (!S.src) return;
    const declared = hostsOfSource(S.src);
    const b = el('div', 'box');
    b.append(el('h3', null, '域名白名单核对'));
    b.append(el('p', 'sub', '源阅的 /api/fetch 只放行「书源声明过的域名」。若被测源的域名不在白名单里，请求会一律 403 —— 这是新书源最常见的"测不通"原因。'));
    if (!declared.length) {
      b.append(el('p', 'hint bad', '该源没有解析出任何域名（bookSourceUrl 是不是空的？）'));
    } else {
      const line = el('div');
      for (const h of declared) {
        line.append(el('span', allowedHosts.has(h) ? 'tag' : 'tag miss', h + (allowedHosts.has(h) ? '' : ' ✗ 不在白名单')));
      }
      b.append(line);
      const missing = declared.filter((h) => !allowedHosts.has(h));
      if (missing.length) b.append(el('p', 'hint', '处置：把该源保存进书源列表（它声明过的域名随即进白名单），或在书源管理里确认域名没写错。'));
    }
    b.append(el('p', 'sub', '当前白名单共 ' + allowedHosts.size + ' 个域名，来自已保存的 ' + S.sources.length + ' 条书源。'));
    box.append(b);
  }

  /* ───────────────────────── 四个环节 ───────────────────────── */

  /* 四步流水线共用的两类失败落盘（2026-10-12 去重）。
   * 这两段原先在各 step 里**逐字复制 4 份** —— 其中 `'HTTP ' + r.status + '：'` 这条文案
   * 有 4 份副本，改一处漏三处是迟早的事。
   * ⚠️ 只提取「逐字相同」的片段，**不**抽象四个 step 的骨架：骨架里的特有逻辑
   *    （bookList / ruleBookInfo / ruleToc / ruleContent）差异大，用回调塞进去只会更难读。 */
  function badFromResp(st, r) {
    st.status = 'bad';
    st.error = r.error || ('HTTP ' + r.status + '：' + String(r.text || '').slice(0, 160).replace(/\s+/g, ' '));
  }
  function badFromError(st, e) {
    st.status = 'bad';
    st.error = String((e && e.message) || e);
  }

  async function stepSearch() {
    const st = state.search = { status: 'run' };
    renderSteps();
    const mark = warnMark();
    try {
      await ensureSandbox();
      const spec = S.src.searchUrl;
      if (!spec) throw new Error('书源未配置 searchUrl（该源不支持搜索）');
      const parsed = ENG.parseUrl(spec, S.src.bookSourceUrl, { key: S.keyword, page: S.page });
      st.url = parsed.url;
      st.resp = await diag(st.url);
      const r = st.resp;
      if (!r.ok) {
        badFromResp(st, r);
      } else {
        const base = r.finalUrl || st.url;
        const rule = S.src.ruleSearch || {};
        const nodes = nodesOf(r.text, rule.bookList, base);
        st.count = nodes.length;
        st.items = nodes.slice(0, 5).map((n) => ({
          name: valueOf(n, rule.name, base), author: valueOf(n, rule.author, base), bookUrl: valueOf(n, rule.bookUrl, base),
        }));
        st.warns = warnSince(mark);
        st.status = (nodes.length && st.items.some((i) => i.name)) ? (st.warns.length ? 'warn' : 'ok') : 'warn';
        if (!nodes.length) st.error = 'bookList 未命中任何条目 —— 选择器/JSONPath 与响应结构不匹配';
        const first = st.items.find((i) => i.bookUrl);
        if (first) S.bookUrl = first.bookUrl;
      }
    } catch (e) {
      badFromError(st, e);
    }
    renderSteps();
  }

  async function stepDetail(bookUrl) {
    const st = state.detail = { status: 'run' };
    if (bookUrl) S.bookUrl = bookUrl;
    renderSteps();
    const mark = warnMark();
    try {
      if (!S.bookUrl) throw new Error('没有书籍地址：先跑搜索，或手工填入 bookUrl');
      await ensureSandbox();
      ENG.setBook(S.bookUrl); // {{bookId}} 预替换靠它（目录/正文的规则常依赖）
      st.url = S.bookUrl;
      st.resp = await diag(st.url);
      const r = st.resp;
      if (!r.ok) {
        badFromResp(st, r);
      } else {
        const base = r.finalUrl || st.url;
        const info = S.src.ruleBookInfo || {};
        st.title = valueOf(r.text, info.name, base);
        st.author = valueOf(r.text, info.author, base);
        st.cover = valueOf(r.text, info.coverUrl, base);
        st.intro = valueOf(r.text, info.intro, base);
        st.lastChapter = valueOf(r.text, info.lastChapter, base);
        st.tocUrl = valueOf(r.text, info.tocUrl, base);
        if (st.tocUrl) S.tocUrl = st.tocUrl;
        st.warns = warnSince(mark);
        st.status = st.title ? (st.warns.length ? 'warn' : 'ok') : 'warn';
        if (!st.title) st.error = '书名规则未命中 —— ruleBookInfo.name 与响应结构不匹配';
      }
    } catch (e) {
      badFromError(st, e);
    }
    renderSteps();
  }

  async function stepToc() {
    const st = state.toc = { status: 'run' };
    renderSteps();
    const mark = warnMark();
    try {
      if (!S.tocUrl) throw new Error('没有目录地址：先跑详情（由 ruleBookInfo.tocUrl 产出），或该站的目录与详情同页');
      await ensureSandbox();
      st.url = S.tocUrl;
      st.resp = await diag(st.url);
      const r = st.resp;
      if (!r.ok) {
        badFromResp(st, r);
      } else {
        const base = r.finalUrl || st.url;
        const rule = S.src.ruleToc || {};
        const chapters = nodesOf(r.text, rule.chapterList, base);
        S.chapters = chapters;
        st.count = chapters.length;
        st.warns = warnSince(mark);
        st.items = chapters.slice(0, 5).map((c) => ({
          name: valueOf(c, rule.chapterName, base), url: valueOf(c, rule.chapterUrl, base),
        }));
        const first = st.items.find((i) => i.url);
        if (first) S.chapterUrl = first.url;
        st.status = chapters.length ? (st.warns.length ? 'warn' : 'ok') : 'warn';
        if (!chapters.length) st.error = 'chapterList 未命中任何章节 —— 规则与目录响应结构不匹配';
      }
    } catch (e) {
      badFromError(st, e);
    }
    renderSteps();
  }

  async function stepContent(chapterUrl) {
    const st = state.content = { status: 'run' };
    if (chapterUrl) S.chapterUrl = chapterUrl;
    renderSteps();
    const mark = warnMark();
    try {
      if (!S.chapterUrl) throw new Error('没有章节地址：先跑目录，或手工填入章节 URL');
      await ensureSandbox();
      st.url = S.chapterUrl;
      st.resp = await diag(st.url);
      const r = st.resp;
      if (!r.ok) {
        badFromResp(st, r);
      } else {
        const base = r.finalUrl || st.url;
        const rule = S.src.ruleContent || {};
        const html = valueOf(r.text, rule.content, base);
        const plain = html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
        st.chars = plain.length;
        st.paras = (html.match(/<p[\s>]|<br/gi) || []).length;
        st.head = plain.slice(0, 200);
        st.warns = warnSince(mark);
        st.status = plain.length > 200 ? (st.warns.length ? 'warn' : 'ok') : 'warn';
        if (plain.length <= 200) st.error = '正文过短（<' + 200 + ' 字）—— 内容规则未命中，或该章需要解密/分页合并';
      }
    } catch (e) {
      badFromError(st, e);
    }
    renderSteps();
  }

  /* ───────────────────────── 渲染 ───────────────────────── */

  function badges(st) {
    const wrap = el('div', 'row');
    const map = { idle: ['— 未执行', ''], run: ['执行中…', 'run'], ok: ['✅ 可用', 'ok'], warn: ['⚠️ 部分', 'warn'], bad: ['❌ 失败', 'bad'] };
    const [text, cls] = map[st ? st.status : 'idle'];
    wrap.append(el('span', 'badge ' + cls, text));
    if (st && st.resp) {
      wrap.append(el('span', 'sub', 'HTTP ' + (st.resp.status || '—') + ' · ' + (st.resp.ms != null ? st.resp.ms + ' ms' : '—') + ' · ' + bytes(st.resp.bytes || 0)
        + (st.resp.ct ? ' · ' + st.resp.ct.split(';')[0] : '')));
    }
    return wrap;
  }


  function card(key, extraButtons) {
    const st = state[key];
    const box = el('div', 'card');
    const head = el('div', 'card-head');
    head.append(el('h3', null, LABEL[key]));
    head.append(badges(st));
    const tools = el('div', 'row');
    if (extraButtons) extraButtons.forEach((b) => tools.append(b));
    head.append(tools);
    box.append(head);

    const body = el('div', 'card-body');
    if (st && st.url) body.append(el('div', 'url', st.url));
    if (st && st.error) body.append(el('p', st.error.startsWith('HTTP') || st.resp && !st.resp.ok ? 'hint bad' : 'hint', st.error));

    if (st) {
      if (key === 'search' && st.items) {
        body.append(kv([['命中条数', st.count == null ? '' : st.count + ' 条']]));
        if (st.items.some((i) => i.bookUrl)) body.append(el('p', 'sub', '点任意一行 → 用这本测详情（并自动往下跑目录与正文）'));
        const ul = el('ul', 'results');
        st.items.forEach((it) => {
          const li = el('li', it.bookUrl ? 'row-click' : '');
          li.append(el('span', 't', it.name || '(书名规则未命中)'), el('span', 'a', it.author || '—'));
          if (it.bookUrl) {
            li.append(el('button', null, '用这本测详情')); // 只作视觉提示，点击由整行接管（避免双触发）
            li.addEventListener('click', async () => {
              await stepDetail(it.bookUrl);
              await stepToc();
              await stepContent();
              scrollToCard(2);
            });
          }
          ul.append(li);
        });
        body.append(ul);
      }
      if (key === 'detail') {
        body.append(kv([['书名', st.title], ['作者', st.author], ['封面', st.cover], ['最新章', st.lastChapter],
          ['简介', st.intro ? st.intro.slice(0, 160) + (st.intro.length > 160 ? '…' : '') : ''], ['目录地址(tocUrl)', st.tocUrl]]));
      }
      if (key === 'toc' && st.items) {
        body.append(kv([['章数', st.count == null ? '' : st.count + ' 章']]));
        if (st.items.some((i) => i.url)) body.append(el('p', 'sub', '点任意一行 → 读该章正文'));
        const ul = el('ul', 'results');
        st.items.forEach((it) => {
          const li = el('li', it.url ? 'row-click' : '');
          li.append(el('span', 't', it.name || '(章名规则未命中)'));
          if (it.url) {
            li.append(el('button', null, '读这一章')); // 同上：点击由整行接管
            li.addEventListener('click', async () => { await stepContent(it.url); scrollToCard(4); });
          } else {
            li.append(el('span', 'a', '（chapterUrl 规则未命中 —— 该行不可点）'));
          }
          ul.append(li);
        });
        body.append(ul);
      }
      if (key === 'content' && st.chars != null) {
        body.append(kv([['正文字数', st.chars + ' 字'], ['段落/换行', st.paras + ' 处']]));
        if (st.head) body.append(kv([['正文开头', st.head]]));
      }
      if (st.warns && st.warns.length) {
        const ul = el('ul', 'warns');
        st.warns.slice(0, 6).forEach((w) => ul.append(el('li', null, w)));
        body.append(el('h3', null, '引擎告警（' + st.warns.length + ' 条）'));
        body.append(ul);
      }
      if (st.resp && st.resp.text) {
        const det = el('details');
        det.append(el('summary', null, '响应原文（前 2000 字，共 ' + bytes(st.resp.bytes) + '）'));
        det.append(el('pre', null, st.resp.text.slice(0, 2000)));
        body.append(det);
      }
    }
    box.append(body);
    return box;
  }

  function renderSteps() {
    const box = $('steps');
    box.replaceChildren();
    const runBtn = (label, fn) => { const b = el('button', null, label); b.addEventListener('click', fn); return b; };
    box.append(card('search', [runBtn('跑搜索', stepSearch)]));
    box.append(card('detail', [runBtn('跑详情', () => stepDetail())]));
    box.append(card('toc', [runBtn('跑目录', stepToc)]));
    box.append(card('content', [runBtn('跑正文', () => stepContent())]));
    renderVerdict();
  }

  function renderVerdict() {
    const v = $('verdict');
    const done = ORDER.filter((k) => state[k]);
    if (!done.length) { v.hidden = true; return; }
    const firstBad = ORDER.find((k) => state[k] && state[k].status === 'bad');
    const firstWarn = ORDER.find((k) => state[k] && state[k].status === 'warn');
    const allOk = done.length === ORDER.length && ORDER.every((k) => state[k].status === 'ok');
    v.hidden = false;
    v.className = 'verdict ' + (allOk ? 'ok' : firstBad ? 'bad' : 'warn');
    if (allOk) v.textContent = '✅ 四环节全部可用 —— 这条书源可以正常搜索、看详情、读目录与正文。';
    else if (firstBad) v.textContent = '❌ 不可用 —— 首个失败环节：' + LABEL[firstBad] + '（' + (state[firstBad].error || '见该卡片') + '）';
    else if (firstWarn) v.textContent = '⚠️ 部分可用 —— ' + LABEL[firstWarn] + ' 有响应但数据不完整（见该卡片），其余环节可继续验证。';
    else v.textContent = '已跑 ' + done.length + '/4 步，继续往下跑完再判定。';
  }

  /* ───────────────────────── 启动 ───────────────────────── */

  function setChip(dotId, txtId, cls, text) {
    const d = $(dotId); if (d) d.className = 'dot ' + cls;
    const t = $(txtId); if (t) t.textContent = text;
  }

  async function boot() {
    setChip('dot-proxy', 'txt-proxy', PROXY ? 'ok' : 'bad', PROXY ? '本地服务已连' : '不可用');
    if (!ENG) { $('chip-count').textContent = '引擎未装载（页面脚本顺序有误）'; return; }

    const ready = await ensureSandbox();
    setChip('dot-sandbox', 'txt-sandbox', ready ? 'ok' : 'warn', ready ? '已就绪' : '不可用（@js 源测不了）');

    try {
      const resp = await fetch('/api/sources', { cache: 'no-store' });
      const data = await resp.json();
      S.sources = Array.isArray(data) ? data : (data.sources || []);
      computeAllowedHosts();
      $('chip-count').textContent = '书源 ' + S.sources.length + ' 条';
      const sel = $('sel-source');
      sel.replaceChildren();
      S.sources.forEach((s, i) => {
        const o = el('option', null, (s.bookSourceName || '(未命名)') + '  ·  ' + (s.bookSourceUrl || ''));
        o.value = String(i);
        sel.append(o);
      });
    } catch (e) {
      $('chip-count').textContent = '书源加载失败';
      $('sel-source').replaceChildren(el('option', null, '读取 /api/sources 失败：' + String((e && e.message) || e)));
    }

    $('btn-use-stored').addEventListener('click', () => {
      const i = Number($('sel-source').value);
      const s = S.sources[i];
      if (s) setSource(s, '来自书源列表');
    });

    $('btn-use-pasted').addEventListener('click', () => {
      let obj = null;
      try { obj = JSON.parse($('ta-json').value); } catch (e) { alert('JSON 解析失败：' + String((e && e.message) || e)); return; }
      const base = S.src || {};
      setSource(Object.assign({}, base, obj), S.src ? '粘贴（与已选源合并）' : '粘贴');
    });

    $('btn-run-all').addEventListener('click', async () => {
      S.keyword = $('in-keyword').value || S.keyword;
      S.page = Math.max(1, Number($('in-page').value) || 1);
      await stepSearch();
      if (!state.search || state.search.status === 'bad') return;
      await stepDetail();
      if (state.detail && state.detail.status !== 'bad') await stepToc();
      if (state.toc && state.toc.status !== 'bad') await stepContent();
    });

    $('btn-reset').addEventListener('click', () => {
      for (const k of ORDER) delete state[k];
      S.bookUrl = S.tocUrl = S.chapterUrl = '';
      S.chapters = [];
      renderSteps();
    });
  }

  window.addEventListener('DOMContentLoaded', boot);
})();
