import Foundation
import Network

/// 内置网页的本地服务（2026-12-05）。
///
/// 为什么需要它：把 `public/` 打进 App 之后，页面必须有一个**真正的 http 源**才能用。
/// 三条路都不行：
///   · `file://` —— WKWebView 里 localStorage / IndexedDB 是禁用的，书源和书架存不住；
///   · 自定义 scheme + `WKURLSchemeHandler` —— WebKit 对自定义 scheme 的 origin 处理不一致，
///     存储能不能用取决于系统版本，赌不起；
///   · 继续从服务器加载 —— 那就回到了「服务器不能挂、不能被墙」的老问题。
/// 所以起一个只在回环监听的迷你 HTTP 服务：`http://127.0.0.1:<固定端口>`。
///
/// ⚠️ 端口**必须固定**（2026-12-09 修）。原实现是 `NWListener(on: .any)` 让系统每次分配，
/// 理由写的是「不会和别的进程撞」，但漏掉了一条更要紧的事实：
/// **WKWebView 的 localStorage / IndexedDB / Cookie 是按 origin 隔离的，而 origin 含端口。**
/// 端口一变（冷启动重新分配），页面就是一个全新的站点 —— 书源、书架、登录 Cookie 全部读不到，
/// 表现是「更新后账号掉了、书源也掉了」。书架因为还有云端同步会被拉回来，
/// 于是只剩「书源 + 登录态」两样消失，症状极具误导性（会让人去怀疑服务器或浏览器清缓存）。
/// 现在先试固定端口，被占用才回退到系统分配（回退时 origin 仍会变，但那是唯一能启动的选择）。
///
/// 它只做两件事：
///   ① 静态：把 `Web/` 目录下的文件按 MIME 发出去；
///   ② 代理：`/api/*` 转发到 ServerConfig.baseURL（账号/书源同步仍可用）；
///   ③ 抓取 `/api/fetch` 已被 NativeEgress 在 JS 层接管，正常情况下到不了这里，
///      真漏过来也只是转发到服务器——不会比原来更差。
final class LocalServer {

    /// 只允许这几个扩展名之外的路径做静态服务没有意义，但 MIME 表要覆盖页面实际用到的类型。
    private static let mime: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "json": "application/json; charset=utf-8",
        "svg": "image/svg+xml",
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "webp": "image/webp",
        "ico": "image/x-icon",
        "woff": "font/woff",
        "woff2": "font/woff2",
        "ttf": "font/ttf",
        "wasm": "application/wasm",
        "txt": "text/plain; charset=utf-8",
        "map": "application/json; charset=utf-8"
    ]

    /// 固定端口。改它等于换 origin，等于让所有老用户的本地书源失联 —— 不要随手改。
    private static let preferredPort: UInt16 = 48731

    private var listener: NWListener
    private let webRoot: URL
    private let upstream: () -> URL
    private let queue = DispatchQueue(label: "yuanread.localserver")

    /// 是否已经因为端口被占用回退过一次（只回退一次，避免失败循环）
    private var didFallbackPort = false

    private(set) var port: UInt16 = 0

    init(webRoot: URL, upstream: @escaping () -> URL) throws {
        self.webRoot = webRoot
        self.upstream = upstream
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        /* 先钉死端口：origin（scheme+host+port）一旦变化，WebKit 会把页面当成另一个站点，
         * 本地存储全部读不到。端口被占用时在 start() 的 .failed 分支回退一次。 */
        if let fixed = NWEndpoint.Port(rawValue: Self.preferredPort) {
            listener = try NWListener(using: params, on: fixed)
        } else {
            listener = try NWListener(using: params, on: .any)
            didFallbackPort = true
        }
    }

    func start(onReady: @escaping (UInt16) -> Void) {
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                if let assigned = self.listener.port?.rawValue {
                    self.port = assigned
                    onReady(assigned)
                }
            case .failed(let error):
                NSLog("[LocalServer] 监听失败：%@", error.localizedDescription)
                self.listener.cancel()
                /* 固定端口被占用 → 回退到系统分配，保证 App 至少能打开页面。
                 * 这一次的 origin 会变，本地书源/登录态读不到（用户需重新登录并导入书源），
                 * 但比「整个 App 打不开」好；只回退一次，不会来回抖动。 */
                guard !self.didFallbackPort else { return }
                self.didFallbackPort = true
                let retryParams = NWParameters.tcp
                retryParams.allowLocalEndpointReuse = true
                guard let retry = try? NWListener(using: retryParams, on: .any) else { return }
                NSLog("[LocalServer] 固定端口 %d 不可用，回退到系统分配（origin 会变）", Self.preferredPort)
                self.listener = retry
                self.start(onReady: onReady)
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }
        listener.start(queue: queue)
    }

    func stop() {
        listener.cancel()
    }

    // MARK: - 连接处理

    private func accept(_ connection: NWConnection) {
        connection.start(queue: queue)
        receive(connection, buffer: Data())
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 128 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { connection.cancel(); return }
            var accumulated = buffer
            if let data, !data.isEmpty { accumulated.append(data) }

            if let parsed = Self.parse(accumulated) {
                self.route(parsed, on: connection)
                return
            }
            if isComplete || error != nil || accumulated.count > 8 * 1024 * 1024 {
                connection.cancel()
                return
            }
            self.receive(connection, buffer: accumulated)
        }
    }

    // MARK: - 请求解析

    private struct Request {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data
    }

    /// 返回 nil 表示「还没收全」；返回 Request 表示可以处理了。
    /// 只支持 Content-Length（浏览器对本地表单/JSON 请求都会给），不实现 chunked ——
    /// 页面发往 /api/* 的请求体都是小 JSON，够用。
    private static func parse(_ data: Data) -> Request? {
        guard let headerEnd = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = data[..<headerEnd.lowerBound]
        guard let headText = String(data: head, encoding: .utf8) else { return nil }
        /* ⚠️ 用 components(separatedBy:) 而不是 split(separator: "\r\n")：
         * 后者只接受 Character 分隔符，传字符串会被当成单个字符比较（编译期就报错）。 */
        let lines = headText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let method = String(parts[0]).uppercased()
        let path = String(parts[1])

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let sep = line.firstIndex(of: ":") else { continue }
            /* 先转成 String 再 trim：Substring 上没有 trimmingCharacters(in:) */
            let name = String(line[..<sep]).trimmingCharacters(in: .whitespaces).lowercased()
            let value = String(line[line.index(after: sep)...]).trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }
        let length = Int(headers["content-length"] ?? "0") ?? 0
        let bodyStart = headerEnd.upperBound
        let available = data.count - bodyStart
        guard available >= length else { return nil }
        let body = data.subdata(in: bodyStart..<(bodyStart + length))
        return Request(method: method, path: path, headers: headers, body: body)
    }

    // MARK: - 路由

    private func route(_ request: Request, on connection: NWConnection) {
        let pathOnly = request.path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
            .first.map(String.init) ?? ""
        if pathOnly == "/api/hls" || pathOnly == "/api/img" {
            handleMedia(request, on: connection)
            return
        }
        if request.path.hasPrefix("/api/") {
            proxy(request, on: connection)
        } else {
            serveStatic(request, on: connection)
        }
    }

    private func serveStatic(_ request: Request, on connection: NWConnection) {
        guard request.method == "GET" || request.method == "HEAD" else {
            respond(connection, status: 405, type: "text/plain; charset=utf-8", body: Data("method not allowed".utf8))
            return
        }
        var relative = request.path.split(separator: "?").first.map(String.init) ?? "/"
        relative = relative.removingPercentEncoding ?? relative
        if relative == "/" { relative = "/index.html" }
        /* 防目录穿越：拆段后逐段拒绝 ".."，再拼回 —— 比字符串前缀比较更难写错 */
        let segments = relative.split(separator: "/").map(String.init)
        guard !segments.contains("..") else {
            respond(connection, status: 403, type: "text/plain; charset=utf-8", body: Data("forbidden".utf8))
            return
        }
        var fileURL = webRoot
        for segment in segments { fileURL.appendPathComponent(segment) }

        var isDirectory: ObjCBool = false
        if FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory), isDirectory.boolValue {
            fileURL.appendPathComponent("index.html")
        }

        guard let data = try? Data(contentsOf: fileURL) else {
            respond(connection, status: 404, type: "text/plain; charset=utf-8", body: Data("not found".utf8))
            return
        }
        let ext = fileURL.pathExtension.lowercased()
        let type = Self.mime[ext] ?? "application/octet-stream"
        respond(connection, status: 200, type: type, body: request.method == "HEAD" ? Data() : data,
                extraHeaders: ["Content-Length": String(data.count)])
    }

    private func proxy(_ request: Request, on connection: NWConnection) {
        let base = upstream()
        guard let target = URL(string: request.path, relativeTo: base) else {
            respond(connection, status: 502, type: "text/plain; charset=utf-8", body: Data("bad upstream".utf8))
            return
        }
        var urlRequest = URLRequest(url: target.absoluteURL)
        urlRequest.httpMethod = request.method
        urlRequest.timeoutInterval = 20
        for (name, value) in request.headers where !["host", "content-length", "connection", "accept-encoding"].contains(name) {
            urlRequest.setValue(value, forHTTPHeaderField: name)
        }
        if !request.body.isEmpty { urlRequest.httpBody = request.body }

        URLSession.shared.dataTask(with: urlRequest) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.respond(connection, status: 502, type: "text/plain; charset=utf-8",
                             body: Data("upstream error: \(error.localizedDescription)".utf8))
                return
            }
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 502
            var extra: [String: String] = [:]
            if let type = http?.value(forHTTPHeaderField: "Content-Type") { extra["X-Upstream-Type"] = type }
            if let final = http?.url?.absoluteString { extra["X-Final-URL"] = final }
            /* 2026-12-23：转发上游 Set-Cookie（登录会话 yr_session）—— 此前只挑 Content-Type/Final-URL，
             * Cookie 被吃掉 ⇒ 登录后一刷新 /api/account/me 就是 401，用户看到「账号被清掉」。
             * 页面 origin 是 http://127.0.0.1:<port>（非 HTTPS），上游给的 `Secure` 会被 WebKit 拒收 ⇒
             * 这一层回环去掉 Secure，其余属性（Path/HttpOnly/SameSite/Max-Age）原样保留。 */
            if let sc = http?.value(forHTTPHeaderField: "Set-Cookie"), !sc.isEmpty {
                extra["Set-Cookie"] = sc
                    .replacingOccurrences(of: "; Secure", with: "", options: [.caseInsensitive])
                    .replacingOccurrences(of: ";Secure", with: "", options: [.caseInsensitive])
            }
            self.respond(connection, status: status, type: "application/json; charset=utf-8",
                         body: data ?? Data(), extraHeaders: extra)
        }.resume()
    }

    // MARK: - 媒体代理（/api/hls、/api/img）

    /* 手机侧媒体代理（2026-12-19）：
     * Jable 这类片源要 Referer 才给真 m3u8（不带只回 10 秒占位 tip.ts），而页面 JS 设不了 Referer、
     * WKWebView 的 <video> 也没法带自定义头。此前 `video.js` 在没有桌面扩展时把地址交给**服务器**
     * `/api/hls` 代取 —— 视频流量全算服务器出网。现在在 App 内由本机服务直接取：清单里的分片/密钥
     * 改写成同源 `/api/hls?url=…&ref=…`，AVPlayer 后续请求仍回到这里 ⇒ 全部走手机自己的网络。
     * `/api/img`（漫画图床二进制代理）同一套：省掉手机→服务器→图床两跳。
     * 边界与 NativeEgress 相同：只允许 http(s) + 公网域名（拒 IP 字面量与内网域）。 */

    private static let mediaUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36"

    /// 与 JS `encodeURIComponent` 一致的非保留字符集（`-_.!~*'()` 之外全部转义）。
    private static let urlComponentAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-_.!~*'()")
        return set
    }()

    private static func queryItems(of path: String) -> [String: String] {
        guard let mark = path.firstIndex(of: "?") else { return [:] }
        let query = String(path[path.index(after: mark)...])
        guard !query.isEmpty, let comps = URLComponents(string: "http://local/?" + query) else { return [:] }
        var out: [String: String] = [:]
        for item in comps.queryItems ?? [] {
            if let value = item.value { out[item.name] = value }
        }
        return out
    }

    private static func isProxyable(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return false }
        guard let host = url.host, NativeEgress.isPublicHost(host) else { return false }
        return true
    }

    private static func looksLikePlaylist(url: URL, body: Data, contentType: String?) -> Bool {
        if url.pathExtension.lowercased() == "m3u8" { return true }
        if let ct = contentType?.lowercased(), ct.contains("mpegurl") { return true }
        return String(decoding: body.prefix(48), as: UTF8.self).hasPrefix("#EXTM3U")
    }

    /// 把播放列表里的分片 / 密钥 / 变体地址改写成**同源** `/api/hls?url=…&ref=…`。
    /// 解析基准必须用**最终响应 URL**（pumpres 会 302 到 CDN 随机域名，相对路径按最终域名才算得对）。
    static func rewritePlaylist(_ text: String, base: URL, ref: String) -> String {
        let refSuffix = ref.isEmpty ? "" : "&ref=" + (ref.addingPercentEncoding(withAllowedCharacters: urlComponentAllowed) ?? ref)
        func localLink(_ raw: String) -> String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let abs = URL(string: trimmed, relativeTo: base)?.absoluteURL else { return raw }
            let scheme = abs.scheme?.lowercased() ?? ""
            guard scheme == "https" || scheme == "http" else { return raw }
            let enc = abs.absoluteString.addingPercentEncoding(withAllowedCharacters: urlComponentAllowed) ?? abs.absoluteString
            return "/api/hls?url=" + enc + refSuffix
        }
        let uriPattern = try? NSRegularExpression(pattern: "URI=\"([^\"]+)\"")
        let lines = text.components(separatedBy: "\n")
        let out = lines.map { rawLine -> String in
            let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return rawLine }
            if trimmed.hasPrefix("#") {
                guard let re = uriPattern else { return rawLine }
                let ns = rawLine as NSString
                let matches = re.matches(in: rawLine, range: NSRange(location: 0, length: ns.length))
                var result = rawLine
                for match in matches.reversed() where match.numberOfRanges > 1 {
                    let replacement = localLink(ns.substring(with: match.range(at: 1)))
                    if let range = Range(match.range(at: 1), in: result) {
                        result.replaceSubrange(range, with: replacement)
                    }
                }
                return result
            }
            return localLink(trimmed)
        }
        return out.joined(separator: "\n")
    }

    private func handleMedia(_ request: Request, on connection: NWConnection) {
        guard request.method == "GET" || request.method == "HEAD" else {
            respond(connection, status: 405, type: "text/plain; charset=utf-8", body: Data("method not allowed".utf8))
            return
        }
        let query = Self.queryItems(of: request.path)
        guard let raw = query["url"], !raw.isEmpty, let target = URL(string: raw) else {
            /* 旧式 `page=` / `meta=` 用法：本地不处理，仍转发服务器 */
            proxy(request, on: connection)
            return
        }
        guard Self.isProxyable(target) else {
            respond(connection, status: 403, type: "text/plain; charset=utf-8", body: Data("只允许 http(s) 公网地址".utf8))
            return
        }
        let isHls = !request.path.hasPrefix("/api/img")
        let ref = query["ref"] ?? ""
        var urlRequest = URLRequest(url: target)
        urlRequest.httpMethod = "GET"
        urlRequest.timeoutInterval = 25
        urlRequest.setValue(Self.mediaUA, forHTTPHeaderField: "User-Agent")
        if !ref.isEmpty { urlRequest.setValue(ref, forHTTPHeaderField: "Referer") }
        if let range = request.headers["range"], !range.isEmpty { urlRequest.setValue(range, forHTTPHeaderField: "Range") }
        urlRequest.setValue("*/*", forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: urlRequest) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.respond(connection, status: 502, type: "text/plain; charset=utf-8",
                             body: Data("upstream error: \(error.localizedDescription)".utf8))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                self.respond(connection, status: 502, type: "text/plain; charset=utf-8", body: Data("bad upstream response".utf8))
                return
            }
            let body = data ?? Data()
            let finalURL = http.url ?? target
            let upstreamType = http.value(forHTTPHeaderField: "Content-Type")
            if isHls, http.statusCode < 400, Self.looksLikePlaylist(url: finalURL, body: body, contentType: upstreamType) {
                let text = String(decoding: body, as: UTF8.self)
                let rewritten = Self.rewritePlaylist(text, base: finalURL, ref: ref)
                self.respond(connection, status: 200, type: "application/vnd.apple.mpegurl", body: Data(rewritten.utf8))
                return
            }
            var extra: [String: String] = ["Accept-Ranges": "bytes"]
            if let cr = http.value(forHTTPHeaderField: "Content-Range") { extra["Content-Range"] = cr }
            /* 分片 CDN 常回 application/octet-stream（AVPlayer 对 TS 分片更认 video/mp2t）：
             * 上游没给明确类型时按扩展名兜底。 */
            var type = upstreamType ?? ""
            if type.isEmpty || type.lowercased().contains("octet-stream") {
                type = Self.guessMediaType(url: finalURL)
            }
            self.respond(connection, status: http.statusCode, type: type,
                         body: request.method == "HEAD" ? Data() : body, extraHeaders: extra)
        }.resume()
    }

    private static func guessMediaType(url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "m3u8": return "application/vnd.apple.mpegurl"
        case "ts": return "video/mp2t"
        case "m4s", "mp4": return "video/mp4"
        case "aac": return "audio/aac"
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        default: return "application/octet-stream"
        }
    }

    // MARK: - 响应

    private func respond(_ connection: NWConnection,
                         status: Int,
                         type: String,
                         body: Data,
                         extraHeaders: [String: String] = [:]) {
        var head = "HTTP/1.1 \(status) \(Self.reason(status))\r\n"
        head += "Content-Type: \(type)\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Cache-Control: no-store\r\n"
        for (key, value) in extraHeaders { head += "\(key): \(value)\r\n" }
        head += "Content-Length: \(body.count)\r\n"
        head += "Connection: close\r\n\r\n"

        var payload = Data(head.utf8)
        payload.append(body)
        connection.send(content: payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private static func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 301: return "Moved Permanently"
        case 302: return "Found"
        case 304: return "Not Modified"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 500: return "Internal Server Error"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }
}
