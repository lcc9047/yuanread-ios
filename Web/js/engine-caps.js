/* 源阅 · 网页端能力清单（对 public/js/engine-caps.json 的同步包装）
 *
 * 为什么要这个文件：`engine-caps.json` 是**手写声明**（不是从代码推导），批 1 引入，
 * 但它此前只被 Node 侧工具 `android-app/tools/gen-engine-parity.js` 读取，
 * **浏览器端从未加载** ⇒ 前端无法做 L1 静态能力预检（批 3 的需求），
 * 也让它在测试清单里成了「无人认领的产品文件」。
 *
 * 这里把 JSON **内联**成同步常量，而不是运行时 `fetch('js/engine-caps.json')`，理由三条：
 *  ① L1 预检必须**同步、零等待**（它要放在校验流程最前面，比站点连通更便宜）；
 *  ② 离线可用 —— 预检的意义正是「不联网也能说这条规则你这端跑不了」，若依赖 fetch 就自相矛盾；
 *  ③ 少一次网络往返，且不受服务端缓存/404 影响。
 *
 * ⚠️ 数据一致性靠测试钉住，不是靠自觉：
 *   `tests/qa-engine-caps-sync.js` 逐项比对本文件与 engine-caps.json，
 *   任何一侧改动而另一侧没跟 → 该测试立即变红。
 */

(function () {
  const CAPS = [
    { id: 'css-chain', supported: true },
    { id: 'field-seg', supported: true },
    { id: 'index-grammar', supported: true },
    { id: 'connector', supported: true },
    { id: 'purify', supported: true },
    { id: 'b64', supported: true },
    { id: 'jsonpath-value', supported: true },
    { id: 'jsonpath-list', supported: true },
    { id: 'regex-value', supported: true },
    { id: 'regex-list', supported: true },
    { id: 'xpath-value', supported: true },
    { id: 'xpath-list', supported: false }
  ];

  Object.defineProperty(window, 'YREngineCaps', {
    configurable: true,
    enumerable: true,
    get: () => ({
      engine: 'web',
      updatedAt: '2026-09-16',
      /** 与 engine-caps.json 的 `caps` 同构；`ALL` 是别名，供 sources-panel 的预检按 id 比对。 */
      ALL: CAPS,
      caps: CAPS,
      isSupported(id) {
        const c = CAPS.find((x) => x.id === id);
        return c ? c.supported !== false : false;
      }
    })
  });
})();
