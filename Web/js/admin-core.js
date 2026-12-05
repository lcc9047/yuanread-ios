/* admin-core.js — 后台控制 · 纯逻辑层（无 DOM、无存储副作用，可被 Node 直接单测）
 *
 * 职责边界：
 *   ① 参数字典 ADMIN_PARAMS：后台「常用参数控制」模块的唯一事实来源
 *      （键 / 分组 / 类型 / 默认值 / 取值范围 / 作用域 / 生效方式 / 落盘映射）
 *   ② 配置中心 YRConfig：内存态参数仓库（app.js 在 app.js 之前读它取运行参数）
 *   ③ 校验器 validateParamValue：类型 + 范围 + 枚举白名单校验，非法值不得落库
 *   ④ SHA-256（纯 JS）：口令派生。不依赖 crypto.subtle，因此 http 非安全上下文同样可用
 *   ⑤ logOp：日志记录门面，转发给 window.OpLog（admin-ui.js 注册）；未加载时静默丢弃
 *
 * 分层约定：本文件不接触 IndexedDB / localStorage / DOM —— 存储与生效由 admin-ui.js 负责。
 */
'use strict';

/* ===================== 参数字典 =====================
 * scope  ：client = 浏览器侧运行参数（存 IDB config，即时生效）
 *          server = 本地服务参数（存 data/admin-config.json，热更或重启生效）
 * effect ：instant = 保存即生效；hot = 服务端热更（不重启）；restart = 需重启服务
 * target ：client 参数如何回写到既有偏好通道（空 = 仅存后台 config，由 app.js 运行时读取）
 */
const ADMIN_PARAMS = [
  // ---- 阅读 ----
  { key: 'reader.fontSize', group: '阅读', label: '正文字号', type: 'number', def: 19, min: 14, max: 28, step: 1, unit: 'px', scope: 'client', effect: 'instant', target: 'preferences.fontSize', desc: '' },
  { key: 'reader.lineHeight', group: '阅读', label: '行距', type: 'number', def: 1.9, min: 1.4, max: 2.6, step: 0.1, unit: '倍', scope: 'client', effect: 'instant', target: 'preferences.lineHeight', desc: '' },
  { key: 'reader.paragraphSpacing', group: '阅读', label: '段距', type: 'number', def: 1.35, min: 0.5, max: 3, step: 0.05, unit: 'em', scope: 'client', effect: 'instant', target: 'preferences.paragraphSpacing', desc: '' },
  { key: 'reader.theme', group: '阅读', label: '阅读背景', type: 'enum', def: 'paper', options: ['paper', 'mint', 'night'], scope: 'client', effect: 'instant', target: 'preferences.theme', desc: '' },
  { key: 'reader.t2s', group: '阅读', label: '简繁转换', type: 'bool', def: false, scope: 'client', effect: 'instant', target: 'preferences.t2sEnabled', desc: '' },
  // ---- 无缝续读 ----
  { key: 'flow.enabled', group: '无缝续读', label: '无缝续读总开关', type: 'bool', def: true, scope: 'client', effect: 'instant', target: 'preferences.seamless', desc: '关掉后一章一屏，点「下一章」换章' },
  { key: 'flow.maxSegs', group: '无缝续读', label: '同时保留章数', type: 'number', def: 4, min: 1, max: 8, step: 1, unit: '章', scope: 'client', effect: 'instant', desc: '越小越省内存' },
  { key: 'flow.triggerRatio', group: '无缝续读', label: '预加载触发距离', type: 'number', def: 1.4, min: 0.5, max: 3, step: 0.1, unit: '屏', scope: 'client', effect: 'instant', desc: '越小预取越早' },
  { key: 'flow.prefetch', group: '无缝续读', label: '预取开关', type: 'bool', def: true, scope: 'client', effect: 'instant', desc: '关掉后不提前抓' },
  { key: 'flow.prefetchAhead', group: '无缝续读', label: '预取章数', type: 'number', def: 1, min: 1, max: 5, step: 1, unit: '章', scope: 'client', effect: 'instant', desc: '每读一章，提前抓好后面几章' },
  { key: 'flow.prefetchPrev', group: '无缝续读', label: '同时预取上一章', type: 'bool', def: true, scope: 'client', effect: 'instant', desc: '让「上一章」不用整页重载' },
  { key: 'flow.prefetchIdle', group: '无缝续读', label: '停读补预取', type: 'bool', def: true, scope: 'client', effect: 'instant', desc: '停在同一章 15 秒后补一次' },
  { key: 'flow.prefetchAdaptive', group: '无缝续读', label: '按阅读速度自适应', type: 'bool', def: false, scope: 'client', effect: 'instant', desc: '读得快就多备一章（默认关）' },
  // ---- 正文净化 ----
  { key: 'purify.enabled', group: '正文净化', label: '净化总开关', type: 'bool', def: true, scope: 'client', effect: 'instant', target: 'preferences.purify.enabled', desc: '关掉后规则保留但不生效' },
  // ---- 缓存 ----
  { key: 'cache.memMax', group: '章节缓存', label: '内存缓存章数', type: 'number', def: 8, min: 1, max: 50, step: 1, unit: '章', scope: 'client', effect: 'instant', desc: '' },
  { key: 'cache.persistMax', group: '章节缓存', label: '持久缓存章数', type: 'number', def: 100, min: 10, max: 1000, step: 10, unit: '章', scope: 'client', effect: 'instant', desc: '离线重开也能读' },
  { key: 'cache.ttlMin', group: '章节缓存', label: '缓存有效期', type: 'number', def: 10, min: 1, max: 1440, step: 1, unit: '分钟', scope: 'client', effect: 'instant', desc: '过期后重新抓取' },
  // ---- 日志 ----
  { key: 'log.enabled', group: '操作日志', label: '日志开关', type: 'bool', def: true, scope: 'client', effect: 'instant', desc: '关掉后不再记新日志' },
  { key: 'log.level', group: '操作日志', label: '记录级别', type: 'enum', def: 'key', options: ['all', 'key', 'core'], scope: 'client', effect: 'instant', desc: '默认只记关键操作' },
  { key: 'log.maxEntries', group: '操作日志', label: '日志保留条数', type: 'number', def: 1000, min: 100, max: 5000, step: 100, unit: '条', scope: 'client', effect: 'instant', desc: '满了删最旧的' },
  // ---- 权限 ----
  { key: 'admin.sessionHours', group: '权限', label: '校验有效期', type: 'number', def: 8, min: 0, max: 72, step: 1, unit: '小时', scope: 'client', effect: 'instant', desc: '0 表示只在本标签页有效' },
  // ---- 本地服务（scope=server，落在 data/admin-config.json）----
  { key: 'server.port', group: '本地服务', label: '监听端口', type: 'number', def: 4173, min: 1024, max: 65535, step: 1, unit: '', scope: 'server', effect: 'restart', desc: '改动需重启服务' },
  { key: 'server.renderConcurrency', group: '本地服务', label: '并发渲染数', type: 'number', def: 2, min: 1, max: 4, step: 1, unit: '个', scope: 'server', effect: 'hot', desc: '调大更吃 CPU' },
  { key: 'server.cacheMaxEntries', group: '本地服务', label: '渲染缓存条数', type: 'number', def: 500, min: 50, max: 5000, step: 50, unit: '条', scope: 'server', effect: 'hot', desc: '' },
  { key: 'server.cacheTtlSec', group: '本地服务', label: '渲染缓存时长', type: 'number', def: 60, min: 10, max: 600, step: 10, unit: '秒', scope: 'server', effect: 'hot', desc: '' },
  { key: 'server.renderTimeoutSec', group: '本地服务', label: '渲染超时', type: 'number', def: 60, min: 10, max: 300, step: 5, unit: '秒', scope: 'server', effect: 'hot', desc: '' }
];

const ADMIN_PARAM_MAP = (() => { const m = new Map(); for (const p of ADMIN_PARAMS) m.set(p.key, p); return m; })();
const ADMIN_GROUPS = (() => { const out = []; for (const p of ADMIN_PARAMS) if (!out.includes(p.group)) out.push(p.group); return out; })();

/* ===================== 配置中心 ===================== */
const YRConfig = (() => {
  const values = new Map();
  const listeners = new Set();
  for (const p of ADMIN_PARAMS) values.set(p.key, p.def);

  const meta = key => ADMIN_PARAM_MAP.get(key) || null;
  function get(key, fallback) {
    if (!values.has(key)) return fallback;
    const v = values.get(key);
    return v === undefined ? fallback : v;
  }
  const num = (key, fallback) => { const v = Number(get(key, fallback)); return Number.isFinite(v) ? v : fallback; };
  const bool = (key, fallback) => { const v = get(key, fallback); return typeof v === 'boolean' ? v : !!fallback; };
  const load = obj => { if (!obj || typeof obj !== 'object') return; for (const [k, v] of Object.entries(obj)) { if (meta(k) && v !== undefined && v !== null) values.set(k, v); } };
  const snapshot = () => { const o = {}; for (const [k, v] of values) o[k] = v; return o; };
  const diff = obj => { const out = []; if (!obj) return out; for (const [k, v] of Object.entries(obj)) { const m = meta(k); if (m && values.get(k) !== v) out.push({ key: k, label: m.label, oldValue: values.get(k), newValue: v }); } return out; };
  function set(key, value) { if (!meta(key)) return false; const before = values.get(key); values.set(key, value); if (before !== value) listeners.forEach(fn => { try { fn(key, value, before); } catch { /* 单个监听器异常不影响其他 */ } }); return true; }
  const onChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const applyAll = obj => { for (const [k, v] of Object.entries(obj || {})) set(k, v); };
  const defaults = () => { const o = {}; for (const p of ADMIN_PARAMS) o[p.key] = p.def; return o; };
  return { get, num, bool, set, load, applyAll, snapshot, diff, onChange, defaults, meta, params: ADMIN_PARAMS, groups: ADMIN_GROUPS };
})();

/* ===================== 参数值校验 ===================== */
// 返回 { ok:true, value } 或 { ok:false, error }；value 已按类型归一（number/bool/string）
function validateParamValue(key, raw) {
  const m = ADMIN_PARAM_MAP.get(key);
  if (!m) return { ok: false, error: '未知参数：' + key };
  if (m.type === 'bool') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    if (raw === 'true' || raw === 1 || raw === '1') return { ok: true, value: true };
    if (raw === 'false' || raw === 0 || raw === '0') return { ok: true, value: false };
    return { ok: false, error: `${m.label} 只能是「开 / 关」` };
  }
  if (m.type === 'enum') {
    const v = String(raw == null ? '' : raw);
    if (!m.options.includes(v)) return { ok: false, error: `${m.label} 只能是 ${m.options.join(' / ')}` };
    return { ok: true, value: v };
  }
  // number
  if (raw === '' || raw === null || raw === undefined) return { ok: false, error: `${m.label} 不能为空` };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: false, error: `${m.label} 必须是数字` };
  if (n < m.min || n > m.max) return { ok: false, error: `${m.label} 需在 ${m.min} ~ ${m.max} 之间` };
  const step = m.step || 0;
  let v = n;
  if (step > 0) { v = Math.round(n / step) * step; v = Number(v.toFixed(4)); } // 滑块/步进对齐，避免 1.9000000000000001 这类浮点噪声
  return { ok: true, value: v };
}

/* ===================== SHA-256（纯 JS，零依赖） =====================
 * 不依赖 crypto.subtle：本地原型常以 http://局域网IP 打开，那种上下文不是 secure context，
 * crypto.subtle 为 undefined，口令校验会直接崩掉。
 */
const SHA256 = (() => {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  function bytesOf(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str));
    // 极端兜底（无 TextEncoder 环境）：手写 UTF-8 编码
    const out = [];
    for (const ch of String(str)) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }
  function digestHex(input) {
    const bytes = typeof input === 'string' ? bytesOf(input) : input;
    const len = bytes.length, bitLen = len * 8;
    const total = (((len + 8) >> 6) + 1) << 6;
    const buf = new Uint8Array(total);
    buf.set(bytes);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 4, bitLen >>> 0);
    dv.setUint32(total - 8, Math.floor(bitLen / 4294967296));
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
      for (let t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4);
      for (let t = 16; t < 64; t++) {
        const x = w[t - 15], y = w[t - 2];
        const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
        const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let t = 0; t < 64; t++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    let out = '';
    for (let i = 0; i < 8; i++) out += ('00000000' + H[i].toString(16)).slice(-8);
    return out;
  }
  return { digestHex, bytesOf };
})();

const ADMIN_HASH_ITER = 600; // 迭代次数：纯 JS 下约 10~30ms，足以拖慢离线爆破，又不至于让点击卡顿

function hashAdminPassword(password, salt, iter = ADMIN_HASH_ITER) {
  let h = SHA256.digestHex(String(salt) + '\u0001' + String(password));
  for (let i = 0; i < iter; i++) h = SHA256.digestHex(h + '\u0001' + String(salt));
  return h;
}
// 恒定时间比较，避免按字符提前返回泄露前缀信息
function safeEqualHex(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}
function randomSalt(len = 16) {
  const bytes = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, b => ('0' + b.toString(16)).slice(-2)).join('');
}

/* ===================== 日志门面 =====================
 * app.js 只依赖 logOp()，不依赖 admin-ui.js 是否加载成功（后台脚本异常不应影响阅读）。
 * weight 约定：core = 后台/权限/配置等审计必需；normal = 常规业务操作；low = 高频细粒度（翻章等）
 */
const LOG_WEIGHT_ORDER = { core: 0, normal: 1, low: 2 };
function shouldRecordLog(weight) {
  if (!YRConfig.bool('log.enabled', true)) return false;
  const level = YRConfig.get('log.level', 'key');
  const limit = level === 'core' ? 0 : level === 'key' ? 1 : 2;
  return (LOG_WEIGHT_ORDER[weight] ?? 1) <= limit;
}
function logOp(cat, action, target, result, detail, weight) {
  try {
    if (!shouldRecordLog(weight || 'normal')) return;
    if (typeof window !== 'undefined' && window.OpLog && typeof window.OpLog.record === 'function') {
      window.OpLog.record({ cat, action, target, result: result || 'ok', detail: detail || '', weight: weight || 'normal' });
    }
  } catch { /* 日志失败绝不能影响主流程 */ }
}

/* 操作类型 → 中文标签（日志表格「操作类型」列直接显示，避免用户记英文码） */
const ADMIN_ACTION_LABELS = {
  'book.add': '添加书籍', 'book.delete': '删除书籍', 'book.open': '开始阅读', 'book.update': '检查更新',
  'source.add': '添加书源', 'source.edit': '修改书源', 'source.delete': '删除书源', 'source.enable': '启用书源',
  'source.import': '导入书源', 'source.export': '导出书源', 'source.check': '校验书源', 'source.proxy': '切换代理策略',
  'reader.chapter': '切换章节', 'reader.local': '打开本地章节',
  'search.run': '搜索书籍', 'browse.category': '加载分类',
  // 拆页前的旧码保留为别名：操作日志是历史记录，改页名不该让旧日志失去中文标签
  'discover.category': '加载分类',
  'prefs.update': '修改阅读偏好',
  'purify.add': '添加净化词', 'purify.update': '修改净化词', 'purify.delete': '删除净化词', 'purify.clear': '清空净化词', 'purify.preset': '导入净化词预设',
  'auth.setup': '设置管理员口令', 'auth.login': '管理员校验', 'auth.logout': '退出管理员', 'auth.change': '修改管理员口令',
  'config.update': '修改参数', 'config.reset': '参数恢复默认',
  'log.clear': '清空操作日志', 'log.export': '导出操作日志',
  'admin.enter': '进入后台'
};
const ADMIN_CAT_LABELS = { auth: '权限', config: '参数', log: '日志', book: '书籍', source: '书源', reader: '阅读', search: '搜索', prefs: '偏好', system: '系统' };
const ADMIN_RESULT_LABELS = { ok: '成功', fail: '失败', deny: '被拒绝' };

if (typeof window !== 'undefined') {
  window.YRConfig = YRConfig;
  window.ADMIN_PARAMS = ADMIN_PARAMS;
  window.ADMIN_PARAM_MAP = ADMIN_PARAM_MAP;
  window.logOp = logOp;
}
