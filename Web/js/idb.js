/* idb.js — IndexedDB 封装（DB yuanread v4）
 * stores:
 *   books         keyPath: id                值=现有 book 对象（含 remote 型）
 *   recent        keyPath: id                T28 最近阅读（自动记录，与书架分离）；索引 updatedAt 供 LRU
 *   sources       keyPath: bookSourceUrl     值=normalizeSource 后书源
 *   preferences   keyPath: key               记录 {key:'main', value:{...}}
 *   chapterCache  keyPath: href              值 {href, html, nextUrl, title, status, updatedAt}；索引 updatedAt 供 LRU
 *   oplogs        keyPath: id                T24 后台操作日志；索引 ts（时间倒序）、result（按结果筛选）
 *   config        keyPath: key               T24 后台参数（一条一键，便于 diff 与审计）；记录 {key, value, scope, updatedAt, updatedBy}
 *   configHistory keyPath: id                T24 参数变更记录 {id,key,oldValue,newValue,reason,ts,actor,result}；索引 key、ts
 *   auth          keyPath: key               T24 管理员口令 {key:'admin', algo, iter, salt, hash, ...}
 *   localContent  keyPath: key               ⬇ 新增（v4）：整本下载的**章节正文**，key=`${bookId}:${章节下标}`
 *                                           值 {key, bookId, index, title, content, updatedAt}
 * IDB 不可用（隐私模式等）时所有操作静默返回 null/false，由上层降级 localStorage，不阻塞功能。
 * v1→v2 升级：只新增 store，不改既有结构（老用户升级不丢书/书源/偏好）。
 * v2→v3 升级：同样只新增 recent（最近阅读与书架分离），既有 store 结构与数据一律不动。
 * v3→v4 升级：只新增 localContent（整本下载的正文**设备本地**存放），既有结构与数据一律不动。
 *   为什么正文不进 books：实测每章正文 HTML ≈ 7.2KB，一本 1358 章 ≈ 9.5MB，
 *   而 `/api/sync` 的载荷上限 SYNC_MAX_BYTES 默认仅 8MB ⇒ 内联进 books（books 在同步集合里）会打爆同步。
 *   故 books 只留元数据（标题/作者/章节标题），正文落在本 store，语义对齐「离线正文保存在设备上」。
 */
const idb = (() => {
  const DB_NAME = 'yuanread';
  const DB_VERSION = 4;
  const KEY_PATHS = { books: 'id', recent: 'id', sources: 'bookSourceUrl', preferences: 'key', chapterCache: 'href', oplogs: 'id', config: 'key', configHistory: 'id', auth: 'key', localContent: 'key' };
  let dbPromise = null;
  let unavailable = false;

  function open() {
    if (dbPromise) return dbPromise;
    if (unavailable || typeof indexedDB === 'undefined') { unavailable = true; return Promise.resolve(null); }
    dbPromise = new Promise(resolve => {
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); }
      catch (err) { unavailable = true; dbPromise = null; resolve(null); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
        // T28：最近阅读独立于书架（书架=主动收藏，最近阅读=自动浏览历史），只加 store 不改既有结构
        if (!d.objectStoreNames.contains('recent')) {
          const s = d.createObjectStore('recent', { keyPath: 'id' });
          s.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!d.objectStoreNames.contains('sources')) d.createObjectStore('sources', { keyPath: 'bookSourceUrl' });
        if (!d.objectStoreNames.contains('preferences')) d.createObjectStore('preferences', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('chapterCache')) {
          const s = d.createObjectStore('chapterCache', { keyPath: 'href' });
          s.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        // T24 后台控制
        if (!d.objectStoreNames.contains('oplogs')) {
          const s = d.createObjectStore('oplogs', { keyPath: 'id' });
          s.createIndex('ts', 'ts', { unique: false });
          s.createIndex('result', 'result', { unique: false });
        }
        if (!d.objectStoreNames.contains('config')) d.createObjectStore('config', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('configHistory')) {
          const s = d.createObjectStore('configHistory', { keyPath: 'id' });
          s.createIndex('ts', 'ts', { unique: false });
          s.createIndex('key', 'key', { unique: false });
        }
        if (!d.objectStoreNames.contains('auth')) d.createObjectStore('auth', { keyPath: 'key' });
        // v4：整本下载的章节正文（设备本地，不进同步载荷）。只加 store，不改既有结构。
        if (!d.objectStoreNames.contains('localContent')) d.createObjectStore('localContent', { keyPath: 'key' });
      };
      req.onsuccess = () => { dbPromise = Promise.resolve(req.result); resolve(req.result); };
      req.onerror = () => { unavailable = true; dbPromise = null; resolve(null); };
      req.onblocked = () => { unavailable = true; dbPromise = null; resolve(null); /* 版本升级被其他标签页占用：降级 localStorage，不再无限等待 */ };
    });
    return dbPromise;
  }

  /* ---- 事务内核（2026-10-12 去重）----
   * 下面 8 个公开方法此前各自复制了同一段事务模板（≈50 行重复，两处注释还各写了一遍相同的
   * 「IDB 不可用返回 null/false」降级说明）。抽成 readTx / writeTx 两个内核，8 个方法收敛为一行。
   *
   * 两条**必须保留**的差异，故意不统一：
   *   ① 读接口的 result 收敛规则不同 —— get 用 `?? null`（保留 0 / ''），getAll 与
   *      getAllByUpdatedAt 用 `|| []`（falsy 一并归 []）。统一成任一种都会改掉既有返回值边界。
   *   ② 写接口的降级值也不同 —— 写返回 false，读返回 null。
   *
   * 内核仍带 `async`：使 8 个方法的对外形态（AsyncFunction / length / name）与改前逐字一致，
   * 便于按既有基准做等价对照。run() 必须是**同步**回调 —— IDB 事务在微任务边界会自动提交，
   * 若改成 async 回调，事务会在 await 处失效（操作丢失且不报错）。
   */
  async function readTx(store, pick, map) {
    const database = await open();
    if (!database) return null;
    return new Promise(resolve => {
      try {
        const t = database.transaction(store, 'readonly');
        const req = pick(t.objectStore(store));
        req.onsuccess = () => resolve(map(req.result));
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  async function writeTx(store, run) {
    const database = await open();
    if (!database) return false;
    return new Promise(resolve => {
      try {
        const t = database.transaction(store, 'readwrite');
        run(t.objectStore(store));
        t.oncomplete = () => resolve(true);
        t.onerror = () => resolve(false);
        t.onabort = () => resolve(false);
      } catch { resolve(false); }
    });
  }

  // 读：get 保留 0/''（`?? null`）；getAll / getAllByUpdatedAt 把 falsy 归 []（`|| []`）
  async function get(store, key) { return readTx(store, os => os.get(key), r => r ?? null); }

  async function getAll(store) { return readTx(store, os => os.getAll(), r => r || []); }

  // 供 LRU 清理使用：按 updatedAt 索引升序取全部（仅 chapterCache）
  async function getAllByUpdatedAt(store) { return readTx(store, os => os.index('updatedAt').getAll(), r => r || []); }

  // put(store, value)：value 必须包含对应 keyPath 字段（books.id / sources.bookSourceUrl / preferences.key / chapterCache.href）
  async function put(store, value) { return writeTx(store, os => os.put(value)); }

  // putAll(store, items)：整体替换（clear + 逐条 put），用于 books / sources 全量集合，按 keyPath 幂等合并
  async function putAll(store, items) {
    const arr = Array.isArray(items) ? items : [];
    return writeTx(store, os => { os.clear(); for (const item of arr) os.put(item); });
  }

  async function remove(store, key) { return writeTx(store, os => os.delete(key)); }

  async function clear(store) { return writeTx(store, os => os.clear()); }

  return { open, get, getAll, put, putAll, delete: remove, remove, clear, getAllByUpdatedAt, KEY_PATHS };
})();
// 兼容设计文档中的大写别名（app.js 统一使用小写 idb）
const IDB = idb;
