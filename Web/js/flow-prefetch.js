/* 源阅 · 章节预取（2026-11-25 从 flow.js 拆出）
 *
 * 为什么独立成模块：flow.js 已经顶到 tests/qa-app-modules.js 的 MAX_LINES（600），
 * 预取是「策略」而不是「位置与拼接」，继续往 flow.js 堆就是重新养巨石。
 *
 * 职责边界：
 *   本文件 —— 算什么章要预取、怎么取消、失败怎么记账、状态行怎么显示。
 *   flow.js —— 章节流本身（拼接 / 回收 / 锚点补偿 / 续接判定）。
 *   两者只经 window 契约互相调用：flowNextTarget / flowPrevTarget / flowOn /
 *   loadChapterIntoCache / updatePrefetchState / prefetchNext / pfNoteChapterEnter / pfAbortAll。
 *
 * 本轮（2026-11-25）相对改造前的差异，逐条对应
 * docs/reports/chapter-prefetch-analysis-2026-11-25.md 的改进项：
 *   P0-1 预取成果可复用 —— 见 catalog.js 的 IDB 回源
 *   P0-2 目标每轮重算 —— 旧实现用链启动那一刻的快照，用户翻章后还在追废弃目标
 *   P0-3 可取消 —— AbortController 贯穿到 fetch（catalog.js / net.js / parser-engine.js）
 *   P0-4 跨 flow 单链 —— 旧 _pf 挂在 flow 对象上，换对象后新旧两链并存
 *   P1-5 反向预取 1 章 —— 让「上一章」有机会走 flowExtendBack 而不是整页重载
 *   P1-6 失败分级 + 有限退避 + 冷却，避免频繁切章反复重撞同一个失败章
 *   P1-7 并发 2 路（前向链 + 反向 1 章），弱网时读的下一章不再排在队尾等 75s
 *   P1-8 网络分级（saveData / 2G 不预取、3G 只 1 章）
 *   P2-9 阅读速度自适应深度（默认关，见 flow.prefetchAdaptive）
 *   P2-10 停读 15s 补预取（默认开，见 flow.prefetchIdle）
 */
(function () {

const PF_RETRY_DELAY_MS = 1000;      // 静默重试退避基数（第 n 次等 n×1000ms）
const PF_RETRY_MAX = 2;              // 同一章最多尝试次数（含首次）——超过就进冷却，别无限撞
const PF_FAIL_COOLDOWN_MS = 60000;   // 失败后 60s 内不再重撞（频繁切章会反复触发预取）
const PF_IDLE_MS = 15000;            // 停读多久补一次预取
const PF_LOOP_GUARD = 32;            // 单条链最多处理的章数（防御性上限，正常远小于它）
const PF_DWELL_KEEP = 3;             // 自适应深度只看最近 3 章的停留时长

/* 「瞬时故障可重试」与「源缺章/鉴权类不可重试」两套判据。
 * ⚠️ 代理请求失败是**环境故障**（服务端出站代理不通）：重试一万次也一样，
 *    与 net.js requestWithFallback 的 fail-fast 是同一个结论。 */
const PF_TRANSIENT_RE = /请求失败：5\d\d|超时|timed out|timeout|ECONN|ERR_CONNECTION|socket hang up|fetch failed|Failed to fetch|无法连接|渲染失败|render/i;
const PF_PERMANENT_RE = /404|页面不存在|缺章|暂无此章|章节不存在|Invalid|解析不到正文|未找到正文|无正文/;
const PF_ENV_RE = /代理请求失败/;

let pfChain = null;                  // { f, ctrl } —— 跨 flow 的唯一一条链
let pfIdleTimer = 0;
const pfDwell = [];                  // 最近几章的停留时长（ms）
let pfDwellKey = '', pfDwellAt = 0;

function pfSleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ---------- 网络分级 ---------- */
/* 取不到 NetworkInformation（桌面 Chromium / 老浏览器）时按「好网」放行 ——
 * 默认行为必须与改造前一致，不能因为读不到连接类型就偷偷关掉预取。 */
function pfNetClass() {
  try {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return 'ok';
    if (c.saveData) return 'save';
    const t = String(c.effectiveType || '').toLowerCase();
    if (t === 'slow-2g' || t === '2g') return 'save';
    if (t === '3g') return 'slow';
  } catch { /* 读不到就当好网 */ }
  return 'ok';
}

function flowPrefetchOn() { return cfgBool('flow.prefetch', true); }

/* 后台配置的原始深度（1~5），不做网络与自适应调整 */
function flowPrefetchAhead() {
  const v = Math.round(cfgNum('flow.prefetchAhead', 1));
  return Number.isFinite(v) ? Math.max(1, Math.min(5, v)) : 1;
}

function pfDwellAvg() {
  if (!pfDwell.length) return 0;
  let s = 0;
  for (const d of pfDwell) s += d;
  return s / pfDwell.length;
}

/* 实际生效深度：配置 → 网络门槛 → 阅读速度自适应。返回 0 表示「这一轮不预取」。 */
function pfAheadEffective() {
  if (!flowPrefetchOn()) return 0;
  const net = pfNetClass();
  if (net === 'save') return 0;
  let n = flowPrefetchAhead();
  if (net === 'slow') n = 1;
  if (cfgBool('flow.prefetchAdaptive', false)) {
    const avg = pfDwellAvg();
    if (avg > 0 && avg < 90000 && n < 5) n += 1;        // 读得快（平均 <90s/章）：多备一章
    else if (avg > 300000) n = 1;                        // 读得慢（>5min/章）：1 章足够
  }
  return n;
}

/* 换段时由 flow.js 的 flowActiveChanged 调一次：记录「上一章读了多久」。
 * 只用相邻两次换段的间隔，且滤掉 <2s（快速翻章不算阅读）与 >30min（挂着不看）。 */
function pfNoteChapterEnter() {
  const f = state.flow;
  if (!f || !f.segs || !f.segs.length) return;
  const seg = f.segs[f.active];
  if (!seg) return;
  const key = seg.key || String(seg.href || seg.index);
  const now = Date.now();
  if (pfDwellKey && pfDwellKey !== key) {
    const d = now - pfDwellAt;
    if (d > 2000 && d < 30 * 60 * 1000) {
      pfDwell.push(d);
      if (pfDwell.length > PF_DWELL_KEEP) pfDwell.shift();
    }
  }
  pfDwellKey = key;
  pfDwellAt = now;
}

/* ---------- 目标 ---------- */
/* 前向目标：接下来要提前抓的 N 章。第一跳仍走 flowNextTarget()——它带着
 * 「目录末章不跟页内 next 往目录外走」的边界规则；第 2 章起沿目录顺序往后推。 */
function prefetchTargets() {
  const f = state.flow, r = state.remoteInfo, out = [];
  if (!f || !f.segs.length || f.kind !== 'remote' || !r) return out;
  const n = pfAheadEffective();
  if (n <= 0) return out;
  const first = flowNextTarget();
  if (!first || !first.href) return out;
  out.push(first);
  const toc = r.toc || [];
  if (first.index >= 0) {
    for (let k = 1; k < n; k++) {
      const t = toc[first.index + k];
      if (!t || !t.href) break;
      out.push({ index: first.index + k, title: t.title, href: t.href });
    }
  }
  return out;
}

/* 反向目标：只补 1 章。它排在前向之后（进链尾），且单独成一条并行支路。 */
function prefetchPrevTarget() {
  const f = state.flow, r = state.remoteInfo;
  if (!f || !f.segs.length || f.kind !== 'remote' || !r) return null;
  if (!flowPrefetchOn() || pfNetClass() === 'save') return null;
  if (!cfgBool('flow.prefetchPrev', true)) return null;
  const t = flowPrevTarget();
  if (!t || !t.href || t.index < 0) return null;
  return t;
}

/* ---------- 失败记账 ---------- */
function pfRetryable(entry) {
  const m = String(entry && entry.error || '');
  if (!m) return false;
  if (PF_ENV_RE.test(m)) return false;
  if (PF_PERMANENT_RE.test(m) && !PF_TRANSIENT_RE.test(m)) return false;
  return PF_TRANSIENT_RE.test(m);
}
function pfCooling(href, now) {
  const c = state.chapterCache && state.chapterCache.store.get(href);
  return !!(c && c.status === 'error' && (c.nextRetryAt || 0) > now);
}
function pfWanted(t, tried, now) {
  if (!t || !t.href) return false;
  if (tried.has(t.href)) return false;
  const c = state.chapterCache.store.get(t.href);
  if (c && c.status === 'ready') return false;
  if (pfCooling(t.href, now)) return false;
  return true;
}

/* ---------- 取消 ---------- */
/* 旧实现只有一个 `_pf` 布尔、挂在 flow 对象上：flowReset 换新对象后旧链还在飞，
 * 新链又能起来，弱网下真的会两条链并行。改成模块级单链 + AbortController。 */
function pfAbortAll() {
  const prev = pfChain;
  pfChain = null;
  if (prev && prev.ctrl) { try { prev.ctrl.abort(); } catch { /* 已中止 */ } }
  try { updatePrefetchState(); } catch { /* 状态行还没渲染时忽略 */ }
}

/* ---------- 抓取 ---------- */
async function pfLoadOne(t, r, ctrl) {
  if (!t || !t.href || !r) return null;
  let entry = null, attempt = 0;
  for (;;) {
    entry = await loadChapterIntoCache(t.href, r.source, { prefetch: true, signal: ctrl ? ctrl.signal : undefined });
    if (entry && entry.status === 'ready') return entry;
    if (!entry || entry.aborted) return entry;         // 被取消：不算失败，不记账
    if (!pfRetryable(entry)) break;                    // 缺章/环境故障：立即停手
    attempt++;
    if (attempt >= PF_RETRY_MAX) break;
    await pfSleep(PF_RETRY_DELAY_MS * attempt);
    if (!pfChain) return entry;                        // 等待期间整条链被取消
  }
  if (entry) {
    entry.retryCount = (entry.retryCount || 0) + 1;
    if (pfRetryable(entry)) entry.nextRetryAt = Date.now() + PF_FAIL_COOLDOWN_MS;
  }
  return entry;
}

async function pfRunForward(f, r, ctrl) {
  const tried = new Set();
  for (let guard = 0; guard < PF_LOOP_GUARD; guard++) {
    if (state.flow !== f || !pfChain) return;
    const now = Date.now();
    /* 每轮重算目标（P0-2）：用户翻章后 flowNextTarget 会给出新的一章，
     * 拿链启动时的快照一路追到底＝白抓用户已经放弃的章节。 */
    const list = prefetchTargets();
    let t = null;
    for (const x of list) if (pfWanted(x, tried, now)) { t = x; break; }
    if (!t) return;
    tried.add(t.href);
    updatePrefetchState();
    await pfLoadOne(t, r, ctrl);
  }
}

async function pfRunPrev(f, r, ctrl) {
  const t = prefetchPrevTarget();
  if (!t) return;
  if (!pfWanted(t, new Set(), Date.now())) return;
  updatePrefetchState();
  await pfLoadOne(t, r, ctrl);
  if (state.flow === f) updatePrefetchState();
}

/* 串行接力 + 至多两路（前向链 / 反向 1 章）：一次只发一个请求，站点慢时不会同时打满；
 * 但「用户马上要读的下一章」不至于排在反向请求或重试之后干等。 */
async function prefetchChain() {
  const f = state.flow;
  if (!f || !f.segs.length || f.kind !== 'remote') return;
  const r = state.remoteInfo;
  if (!r) return;
  if (pfChain && pfChain.f === f) return;              // 同一条流已在跑
  if (pfChain) pfAbortAll();                           // 上一代残留：立刻止损，不陪它跑完
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  pfChain = { f, ctrl };
  try {
    await Promise.all([
      pfRunForward(f, r, ctrl).catch(() => {}),
      pfRunPrev(f, r, ctrl).catch(() => {}),
    ]);
  } finally {
    if (pfChain && pfChain.f === f) pfChain = null;
    updatePrefetchState();
  }
}

function prefetchNext() {
  if (!flowPrefetchOn()) { updatePrefetchState(); return; }
  if (pfAheadEffective() <= 0) { updatePrefetchState(); return; }   // 省流/2G：不预取，但要把状态行收掉
  prefetchChain().catch(() => {});
}

/* ---------- 状态行 ---------- */
function pfRetryNow(href) {
  const c = state.chapterCache.store.get(href);
  if (c) { c.retryCount = 0; c.nextRetryAt = 0; }     // 手动重试要能破冷却
  const r = state.remoteInfo;
  if (!r) return;
  loadChapterIntoCache(href, r.source).catch(() => {});
  prefetchNext();
}

function updatePrefetchState() {
  const el = $('#prefetch-state');
  if (!el) return;
  const f = state.flow;
  const last = f && f.segs.length ? f.segs[f.segs.length - 1] : null;
  if (!f || !f.segs.length) { el.hidden = true; el.textContent = ''; return; }
  if (last && last.status === 'loading') {
    el.hidden = false; el.className = 'prefetch loading';
    el.textContent = f.kind === 'local' ? '正在拼接下一章…' : '下一章预加载中…';
    return;
  }
  if (f.kind === 'local') { el.hidden = true; el.textContent = ''; return; }   // 本地书无需网络预取
  if (!flowPrefetchOn()) { el.hidden = true; el.textContent = ''; return; }    // 关掉后不再承诺「已就绪」
  const list = prefetchTargets();
  if (!list.length) { el.hidden = true; el.textContent = ''; return; }
  const st = list.map(t => state.chapterCache.store.get(t.href));
  const ready = st.filter(c => c && c.status === 'ready').length;
  const errAt = st.findIndex(c => c && c.status === 'error');
  const label = list.length === 1 ? '下一章' : `后 ${list.length} 章`;   // 1 章时保持原有文案（基准锁定「下一章已就绪 ✓」）
  el.hidden = false;
  if (errAt >= 0) {
    el.className = 'prefetch error';
    el.innerHTML = `${label}预加载失败 <button id="retry-prefetch" class="retry">重试</button>`;
    const btn = $('#retry-prefetch');
    if (btn) btn.onclick = () => pfRetryNow(list[errAt].href);
  } else if (st.some(c => c && c.status === 'loading')) {
    el.className = 'prefetch loading'; el.textContent = `${label}加载中…`;
  } else if (ready === list.length) {
    el.className = 'prefetch ready'; el.textContent = `${label}已就绪 ✓`;
  } else if (ready > 0) {
    el.className = 'prefetch ready'; el.textContent = `${label}已就绪 ${ready}/${list.length}`;
  } else {
    el.hidden = true; el.textContent = '';
  }
}

/* ---------- 停读补预取（P2-10）----------
 * 「落地即预取」在用户读得慢时会浪费流量：他已经停在同一章里，后面那几章可能半小时后才读。
 * 停读 15s 再补一次，既覆盖「首次预取失败后被冷却挡住」的情况，也不额外制造滚动期请求。 */
function pfIdleArm() {
  clearTimeout(pfIdleTimer);
  if (!cfgBool('flow.prefetchIdle', true)) return;
  pfIdleTimer = setTimeout(() => {
    try {
      if (!document.hidden && readerPageActive() && flowOn() && flowPrefetchOn() && pfAheadEffective() > 0) prefetchNext();
    } catch { /* 阅读页未就绪时忽略 */ }
    pfIdleArm();
  }, PF_IDLE_MS);
}
['scroll', 'wheel', 'touchstart', 'keydown', 'pointerdown'].forEach(evt => {
  window.addEventListener(evt, pfIdleArm, { passive: true });
});
/* 切到后台就止损：旧实现离开阅读页后仍会把手上 1~5 章跑完（纯浪费流量）。 */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pfAbortAll();
  else pfIdleArm();
});
pfIdleArm();

/* 对外只暴露 flow.js 与历史基准真正够得着的四个名字。
 * 刻意**不导出** prefetchTargets / pfNetClass / pfRetryable 这些纯内部判据：
 * eslint.globals.json 有名单上限（gen-eslint-globals 的硬闸门），每多一个名字都在挤别人的额度，
 * 而且它们本来就能从 `prefetchNext()` + state.chapterCache 的可观察结果反推（基准断言走那条路更真实）。 */
Object.defineProperty(window, 'flowPrefetchOn', { configurable: true, enumerable: true, get: () => flowPrefetchOn });
Object.defineProperty(window, 'prefetchNext', { configurable: true, enumerable: true, get: () => prefetchNext, set: v => { prefetchNext = v; } });
Object.defineProperty(window, 'updatePrefetchState', { configurable: true, enumerable: true, get: () => updatePrefetchState, set: v => { updatePrefetchState = v; } });
Object.defineProperty(window, 'pfAbortAll', { configurable: true, enumerable: true, get: () => pfAbortAll, set: v => { pfAbortAll = v; } });
Object.defineProperty(window, 'pfNoteChapterEnter', { configurable: true, enumerable: true, get: () => pfNoteChapterEnter, set: v => { pfNoteChapterEnter = v; } });
})();
