import Foundation
import WebKit

/// 原生抓取桥（2026-12-05）。
///
/// 为什么需要它：`.net` 的 `/api/fetch` 是由**服务器**代发的，而部分书源站按出口 IP 的
/// 地区整段拒绝（实测：韩国机房 → `The region has been denied`），UA / Cookie / 渲染都救不了。
/// 把这一步搬进 App，请求就从**手机自己的网络**发出，地区封禁自然不存在，
/// 服务器也不再替任何人出网。
///
/// 与 Android 端的差别：Android 有 `shouldInterceptRequest` 这种「子资源级」拦截，
/// iOS 没有等价物。所以这里用两条官方通道拼出来：
///   ① `WKUserScript` 在 documentStart 把 `window.fetch` 包一层（只认同源的 `/api/fetch`）；
///   ② `WKScriptMessageHandlerWithReply`（iOS 14+）把请求交给原生 `URLSession`，
///      结果以 Promise 的形式还回页面 —— 页面侧完全不知道请求换了执行者。
///
/// 边界（与服务器侧 `lib/host-guard.js` 同一套判据，故意不放宽）：
///   - 只允许 https；
///   - 拒绝 IP 字面量与本机/内网域名（localhost / *.local / *.internal / 私网段）。
/// 这层不做 DNS 解析后的 IP 校验（与服务器侧同样的已知边界：DNS rebinding 不在能力内）。
final class NativeEgress: NSObject {

    static let handlerName = "yuanreadEgress"

    private static let maxBytes = 8 * 1024 * 1024
    private static let privateSuffixes = ["localhost", "local", "internal", "intranet", "lan", "home.arpa", "localdomain"]

    private let session: URLSession

    override init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 45
        /* 不吃 App 的 Cookie 存储：书源要的 Cookie 由页面通过 headers 显式给，
         * 让系统会话替它记一套反而会让「同一账号两本书串味」。 */
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg)
        super.init()
    }

    // MARK: - 注入脚本

    /// documentStart 注入：只包 `同源 + /api/fetch` 的 fetch，其它一律透传。
    /// ⚠️ 必须在应用脚本之前执行（parser-engine 一旦拿到的是原生 fetch，就绕不过去了）。
    /// 内置页面专用：把出口钉死在同源 `/api/fetch`。
    /// 页面自己的判据是「http(s) 协议 + localStorage」，内置场景下会算出 `127.0.0.1:7899`
    /// （一台根本不存在的本机中继）⇒ 用访问器覆盖：读到的永远是 `/api/fetch?url=`，赋值无效。
    /// ⚠️ 访问器而不是直接赋值：页面那段 IIFE 会 `window.READER_PROXY = …` 覆盖回去，
    /// 直接赋值挡不住；也不是 `writable:false`（严格模式下赋值会抛错，页面可能整段不执行）。
    private static let bundledProxyOverride = """
    (function () {
      try {
        Object.defineProperty(window, 'READER_PROXY', {
          get: function () { return '/api/fetch?url='; },
          set: function () {},
          configurable: true
        });
      } catch (e) { /* 覆盖失败也不致命：页面会用中继地址，抓取退回服务器 */ }
    })();
    """

    static func bridgeScript(bundled: Bool) -> String {
        bundled ? (bundledProxyOverride + "\n" + bridgeCore) : bridgeCore
    }

    private static let bridgeCore = """
    (function () {
      /* 打上 iOS 外壳标记：public/ios-shell.css 的所有规则都挂在 [data-shell="ios"] 下，
       * 浏览器与安卓不加载它 —— 一份前端同时服务三端，外壳观感不能靠改公共骨架实现。 */
      try { document.documentElement.setAttribute('data-shell', 'ios'); } catch (e) {}
      if (window.__YREAD_IOS_EGRESS__) return;
      var handlers = window.webkit && window.webkit.messageHandlers;
      var bridge = handlers && handlers.yuanreadEgress;
      if (!bridge) return;
      window.__YREAD_IOS_EGRESS__ = true;
      var nativeFetch = window.fetch.bind(window);

      function headerObject(raw) {
        var out = {};
        if (!raw) return out;
        if (typeof raw.forEach === 'function' && typeof raw.get === 'function') {
          raw.forEach(function (v, k) { out[k] = v; });
          return out;
        }
        Object.keys(raw).forEach(function (k) { out[k] = raw[k]; });
        return out;
      }

      window.fetch = function (input, init) {
        var target = null;
        try {
          var probe = new URL(typeof input === 'string' ? input : (input && input.url) || '', location.href);
          if (probe.origin !== location.origin || probe.pathname !== '/api/fetch') return nativeFetch(input, init);
          /* webview=1 是「这条规则要跑 JS 才能出内容」的显式声明：原生只发 HTTP、不渲染，
           * 硬接会把原本能靠服务器 Playwright 渲染出来的站变成空壳 ⇒ 交回原通道。 */
          if (probe.searchParams.get('webview') === '1') return nativeFetch(input, init);
          target = probe.searchParams.get('url');
        } catch (e) {
          return nativeFetch(input, init);
        }
        if (!target) return nativeFetch(input, init);
        var opts = init || {};
        var body = typeof opts.body === 'string' ? opts.body : null;
        return bridge.postMessage({
          url: target,
          method: (opts.method || 'GET').toUpperCase(),
          headers: headerObject(opts.headers),
          body: body
        }).then(function (res) {
          if (!res || res.error) throw new Error('原生抓取失败：' + ((res && res.error) || '无响应'));
          var status = Number(res.status) || 0;
          var headers = new Headers();
          if (res.contentType) headers.set('content-type', res.contentType);
          if (res.finalUrl) headers.set('x-final-url', res.finalUrl);
          /* 204/205/304 不允许带 body（构造器会抛），这三种状态本来也没有正文 */
          var noBody = (status === 204 || status === 205 || status === 304);
          var response = new Response(noBody ? null : String(res.text || ''), { status: status, headers: headers });
          /* Response.url 是只读访问器：页面靠它解析相对链接，所以实例上盖一个同名属性。
           * 盖失败也不致命 —— 页面在拿不到时用的是请求前的绝对地址。 */
          try { Object.defineProperty(response, 'url', { value: res.finalUrl || target }); } catch (e) {}
          return response;
        });
      };
    })();
    """

    // MARK: - 判据

    /// 供 LocalServer 的媒体代理复用同一套主机判据（/api/hls、/api/img）。
    static func isPublicHost(_ host: String) -> Bool {
        let h = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if h.isEmpty { return false }
        /* 纯 IP 字面量一律拒：书源用 IP 极罕见，而放开它要处理十进制/十六进制等一整类变体 */
        if h.range(of: "^[0-9.]+$", options: .regularExpression) != nil { return false }
        /* 单段名（无点）视为内网别名 */
        if !h.contains(".") { return false }
        for suffix in privateSuffixes where h == suffix || h.hasSuffix("." + suffix) { return false }
        return true
    }

    private static func cfEncoding(for charset: String) -> UInt? {
        switch charset.lowercased() {
        /* ⚠️ 这两个不能用 CFStringEncodings：该枚举里没有 UTF8 / isoLatin1 这两个 case
         * （CI 实测报 "type 'CFStringEncodings' has no member 'UTF8'"）。
         * 它们本来就是 Foundation 的 String.Encoding 原语，直接取 rawValue。 */
        case "utf-8", "utf8": return UInt(String.Encoding.utf8.rawValue)
        case "gbk", "gb2312", "gb18030", "x-gbk": return UInt(CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)))
        case "big5", "big5-hkscs": return UInt(CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.big5.rawValue)))
        case "shift_jis", "sjis": return UInt(CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.shiftJIS.rawValue)))
        case "euc-kr": return UInt(CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.EUC_KR.rawValue)))
        case "iso-8859-1", "latin1": return UInt(String.Encoding.isoLatin1.rawValue)
        default: return nil
        }
    }

    /// 与服务器 `decodeUpstream` 同一个思路：先看 header 的 charset，再嗅 `<meta charset>`，
    /// 都没有才按 UTF-8。GBK 站直读 UTF-8 会整片 U+FFFD（服务端踩过一次，这里不重犯）。
    private static func decode(_ data: Data, contentType: String?) -> (String, String) {
        var charset = ""
        if let ct = contentType, let range = ct.range(of: "charset=", options: .caseInsensitive) {
            let tail = ct[range.upperBound...]
            charset = String(tail.split(separator: ";").first ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
        }
        if charset.isEmpty {
            let head = String(decoding: data.prefix(2048), as: UTF8.self).lowercased()
            if let r = head.range(of: "charset=") {
                let tail = head[r.upperBound...]
                charset = String(tail.prefix(24).split(whereSeparator: { "\"' >;/".contains($0) }).first ?? "")
            }
        }
        if let enc = cfEncoding(for: charset.isEmpty ? "utf-8" : charset),
           let text = NSString(data: data, encoding: enc) as String? {
            return (text, "text/html; charset=utf-8")
        }
        /* 声明的编码解不开（或系统不认识）→ 退回 UTF-8，至少不整片空白 */
        return (String(decoding: data, as: UTF8.self), "text/html; charset=utf-8")
    }

    // MARK: - 执行

    private func run(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let raw = payload["url"] as? String, let url = URL(string: raw) else {
            reply(["error": "地址不合法"], nil); return
        }
        guard url.scheme?.lowercased() == "https" else {
            reply(["error": "只允许 https"], nil); return
        }
        guard let host = url.host, Self.isPublicHost(host) else {
            reply(["error": "拒绝访问内网 / 保留地址"], nil); return
        }

        var request = URLRequest(url: url)
        request.httpMethod = (payload["method"] as? String) ?? "GET"
        request.timeoutInterval = 30
        if let headers = payload["headers"] as? [String: Any] {
            for (key, value) in headers {
                let name = key.trimmingCharacters(in: .whitespaces)
                if name.isEmpty { continue }
                /* URLSession 自己管的头不让页面写（写了会被忽略或直接报错） */
                if ["host", "content-length", "connection", "accept-encoding"].contains(name.lowercased()) { continue }
                request.setValue(String(describing: value), forHTTPHeaderField: name)
            }
        }
        if let body = payload["body"] as? String, !body.isEmpty {
            request.httpBody = body.data(using: .utf8)
            if request.value(forHTTPHeaderField: "Content-Type") == nil {
                request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            }
        }

        session.dataTask(with: request) { data, response, error in
            DispatchQueue.main.async {
                if let error = error {
                    reply(["error": error.localizedDescription], nil); return
                }
                guard let http = response as? HTTPURLResponse else {
                    reply(["error": "不是 HTTP 响应"], nil); return
                }
                let rawBody = data ?? Data()
                if rawBody.count > Self.maxBytes {
                    reply(["error": "响应体超过 8MB"], nil); return
                }
                let (text, forcedType) = Self.decode(rawBody, contentType: http.value(forHTTPHeaderField: "Content-Type"))
                reply([
                    "status": http.statusCode,
                    "text": text,
                    "contentType": forcedType,
                    "finalUrl": http.url?.absoluteString ?? url.absoluteString
                ], nil)
            }
        }.resume()
    }
}

// MARK: - WKScriptMessageHandlerWithReply

extension NativeEgress: WKScriptMessageHandlerWithReply {

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == Self.handlerName else { replyHandler(["error": "未知通道"], nil); return }
        guard let payload = message.body as? [String: Any] else { replyHandler(["error": "请求体不是对象"], nil); return }
        run(payload, reply: replyHandler)
    }
}
