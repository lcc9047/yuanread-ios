/* 源阅 · Legado 沙箱的 Jsoup 子集（宿主侧实现，clean-room）
 *
 * 设计：解析与标准 CSS 选择**复用页面已有的 DOMParser / querySelectorAll**（同一个引擎，
 * 行为与声明式规则一致），只把 Jsoup 特有的伪类用「后置过滤」补上：
 *   :eq(n) · :first · :last · :has(sel) · :contains(text) · :not(sel)（:not 原生支持）
 * 元素用**句柄 id**在宿主与沙箱之间传递（沙箱里只有轻量包装对象，拿不到真实 DOM）。
 *
 * 未支持的选择器形态不做猜测：交给 querySelectorAll 抛错，由上层报"未支持"。
 */
(function () {
  const docs = new Map();
  const els = new Map();
  let seq = 1;
  const text = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();

  /* 顶层逗号切分（不切括号里的） */
  function splitTop(sel) {
    const out = []; let cur = ''; let depth = 0;
    for (const ch of String(sel)) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim()).filter(Boolean);
  }

  /* 把一个复合选择器拆成「原生部分 + 后置过滤链」 */
  function parsePart(part) {
    const filters = [];
    let base = String(part);
    base = base.replace(/:eq\((\d+)\)/g, (m, n) => { filters.push({ t: 'eq', n: Number(n) }); return ''; });
    base = base.replace(/:first\b/g, () => { filters.push({ t: 'eq', n: 0 }); return ''; });
    base = base.replace(/:last\b/g, () => { filters.push({ t: 'last' }); return ''; });
    base = base.replace(/:has\(([^)]*)\)/g, (m, s) => { filters.push({ t: 'has', sel: s }); return ''; });
    base = base.replace(/:contains(?:Own)?\(([^)]*)\)/g, (m, s) => {
      filters.push({ t: 'contains', text: String(s).replace(/^["']|["']$/g, '') }); return '';
    });
    if (!base.trim()) base = '*';
    return { base, filters };
  }

  /* 后置过滤：查表而不是 if/else 链（后者会把 applyFilters 的嵌套深度顶到 5，阈值 >3） */
  const FILTERS = {
    eq: (list, f) => list.slice(f.n, f.n + 1),
    last: (list) => list.slice(-1),
    has: (list, f) => list.filter((el) => { try { return !!el.querySelector(f.sel); } catch { return false; } }),
    contains: (list, f) => list.filter((el) => text(el).includes(f.text)),
  };

  function applyFilters(list, filters) {
    let out = list;
    for (const f of filters) {
      const fn = FILTERS[f.t];
      if (fn) out = fn(out, f);
    }
    return out;
  }

  const H = {
    /* HTML → 文档句柄 */
    parseDoc(html) {
      const doc = new DOMParser().parseFromString(String(html == null ? '' : html), 'text/html');
      const id = seq++; docs.set(id, doc);
      return id;
    },
    /* 选择：rootIsDoc=1 时 id 是文档句柄，否则是元素句柄；返回元素句柄数组（JSON） */
    select(id, sel, rootIsDoc) {
      const root = rootIsDoc ? docs.get(id) : els.get(id);
      if (!root) return '[]';
      const found = [];
      for (const part of splitTop(sel)) {
        const { base, filters } = parsePart(part);
        let got;
        try { got = Array.from(root.querySelectorAll(base)); }
        catch (e) { throw new Error(`选择器不被支持：${sel}（${e && e.message}）`); }
        found.push(...applyFilters(got, filters));
      }
      const ids = found.map((el) => { const i = seq++; els.set(i, el); return i; });
      return JSON.stringify(ids);
    },
    text(id) { const el = els.get(id); return el ? text(el) : ''; },
    html(id) { const el = els.get(id); return el ? String(el.innerHTML || '') : ''; },
    outer(id) { const el = els.get(id); return el ? String(el.outerHTML || '') : ''; },
    attr(id, name) {
      const el = els.get(id);
      if (!el) return '';
      const v = el.getAttribute(String(name));
      return v == null ? '' : String(v);
    },
    absUrl(id, name, base) {
      const el = els.get(id);
      if (!el) return '';
      const v = el.getAttribute(String(name));
      if (v == null) return '';
      try { return new URL(v, base || undefined).href; } catch { return String(v); }
    },
    /* 目录/列表场景：把元素句柄批量转成 {text, href} 之类的对象（供沙箱内自己组装） */
    elCount(id) { const el = els.get(id); return el ? el.children.length : 0; },
    /* Elements.remove()：把命中的子元素从文档里移除 */
    remove(id, sel) {
      const el = els.get(id);
      if (!el) return 0;
      let n = 0;
      try {
        for (const part of splitTop(sel)) {
          const { base, filters } = parsePart(part);
          for (const hit of applyFilters(Array.from(el.querySelectorAll(base)), filters)) { hit.remove(); n++; }
        }
      } catch { /* 非法选择器：按"未命中"处理 */ }
      return n;
    },
    /* 把已存在的 DOM 节点（如声明式引擎 list 的产物）登记成句柄 */
    attach(nodes) {
      const arr = Array.isArray(nodes) ? nodes : [];
      return arr.map((el) => { const i = seq++; els.set(i, el); return i; });
    },
    removeSelf(id) { const el = els.get(id); if (el && el.remove) el.remove(); return 0; },
    parent(id) {
      const el = els.get(id);
      const p = el && el.parentElement;
      if (!p) return '[]';
      const i = seq++; els.set(i, p);
      return JSON.stringify([i]);
    },
    /* 把某元素（或文档）整体序列化，供 String(elements) 用 */
    freeAll() { docs.clear(); els.clear(); },
  };

  window.YRLegadoJsoup = H;
})();
