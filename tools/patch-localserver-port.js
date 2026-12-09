const fs = require('fs');
const p = 'Sources/LocalServer.swift';
let s = fs.readFileSync(p, 'utf8');
const before = s;

// ① doc：随机端口 → 固定端口，并写明为什么
s = s.replace(
  '/// 所以起一个只在回环监听的迷你 HTTP 服务：`http://127.0.0.1:<随机端口>`。\n' +
  '/// 端口由系统分配（`NWListener(on: .any)`），不会和别的进程撞。\n',
  '/// 所以起一个只在回环监听的迷你 HTTP 服务：`http://127.0.0.1:<固定端口>`。\n' +
  '///\n' +
  '/// ⚠️ 端口**必须固定**（2026-12-09 修）。原实现是 `NWListener(on: .any)` 让系统每次分配，\n' +
  '/// 理由写的是「不会和别的进程撞」，但漏掉了一条更要紧的事实：\n' +
  '/// **WKWebView 的 localStorage / IndexedDB / Cookie 是按 origin 隔离的，而 origin 含端口。**\n' +
  '/// 端口一变（冷启动重新分配），页面就是一个全新的站点 —— 书源、书架、登录 Cookie 全部读不到，\n' +
  '/// 表现是「更新后账号掉了、书源也掉了」。书架因为还有云端同步会被拉回来，\n' +
  '/// 于是只剩「书源 + 登录态」两样消失，症状极具误导性（会让人去怀疑服务器或浏览器清缓存）。\n' +
  '/// 现在先试固定端口，被占用才回退到系统分配（回退时 origin 仍会变，但那是唯一能启动的选择）。\n'
);

// ② 字段：listener 改 var + 固定端口常量 + 回退标记
s = s.replace(
  '    private let listener: NWListener\n',
  '    /// 固定端口。改它等于换 origin，等于让所有老用户的本地书源失联 —— 不要随手改。\n' +
  '    private static let preferredPort: UInt16 = 48731\n\n' +
  '    private var listener: NWListener\n'
);
s = s.replace(
  '    private(set) var port: UInt16 = 0\n',
  '    /// 是否已经因为端口被占用回退过一次（只回退一次，避免失败循环）\n' +
  '    private var didFallbackPort = false\n\n' +
  '    private(set) var port: UInt16 = 0\n'
);

// ③ init：先钉固定端口
s = s.replace(
  '        listener = try NWListener(using: params, on: .any)\n' +
  '    }\n',
  '        /* 先钉死端口：origin（scheme+host+port）一旦变化，WebKit 会把页面当成另一个站点，\n' +
  '         * 本地存储全部读不到。端口被占用时在 start() 的 .failed 分支回退一次。 */\n' +
  '        if let fixed = NWEndpoint.Port(rawValue: Self.preferredPort) {\n' +
  '            listener = try NWListener(using: params, on: fixed)\n' +
  '        } else {\n' +
  '            listener = try NWListener(using: params, on: .any)\n' +
  '            didFallbackPort = true\n' +
  '        }\n' +
  '    }\n',
  1
);

// ④ failed 分支：回退到系统分配
s = s.replace(
  '            case .failed(let error):\n' +
  '                NSLog("[LocalServer] 监听失败：%@", error.localizedDescription)\n' +
  '                self.listener.cancel()\n',
  '            case .failed(let error):\n' +
  '                NSLog("[LocalServer] 监听失败：%@", error.localizedDescription)\n' +
  '                self.listener.cancel()\n' +
  '                /* 固定端口被占用 → 回退到系统分配，保证 App 至少能打开页面。\n' +
  '                 * 这一次的 origin 会变，本地书源/登录态读不到（用户需重新登录并导入书源），\n' +
  '                 * 但比「整个 App 打不开」好；只回退一次，不会来回抖动。 */\n' +
  '                guard !self.didFallbackPort else { return }\n' +
  '                self.didFallbackPort = true\n' +
  '                let retryParams = NWParameters.tcp\n' +
  '                retryParams.allowLocalEndpointReuse = true\n' +
  '                guard let retry = try? NWListener(using: retryParams, on: .any) else { return }\n' +
  '                NSLog("[LocalServer] 固定端口 %d 不可用，回退到系统分配（origin 会变）", Self.preferredPort)\n' +
  '                self.listener = retry\n' +
  '                self.start(onReady: onReady)\n'
);

if (s === before) { console.error('未发生任何替换'); process.exit(1); }
fs.writeFileSync(p, s);

// 自检：花括号配平必须回到 0，且关键片段各出现一次
let d = 0; for (const c of s) { if (c === '{') d++; if (c === '}') d--; }
const count = re => (s.match(re) || []).length;
console.log('花括号净值:', d);
console.log('preferredPort 定义:', count(/preferredPort: UInt16 = 48731/g));
console.log('final class 次数:', count(/final class LocalServer/g));
console.log('回退分支:', count(/didFallbackPort/g));
