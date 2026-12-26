import Foundation

/// 壳要加载的服务地址：默认走公网（https），也可在 App 内「改地址」切到局域网 http://192.168.x.x:4173 调试。
enum ServerConfig {

    static let defaultsKey = "yuanread.baseUrl"
    static let fallback = "https://lcc1107.ltd"

    /// 这些 host 视为「源阅自己」，留在 WebView 内导航；其余一律交给系统浏览器。
    private static let builtinHosts: Set<String> = ["lcc1107.ltd", "www.lcc1107.ltd"]

    static var baseURL: URL {
        if let saved = UserDefaults.standard.string(forKey: defaultsKey),
           let url = normalize(saved) {
            return url
        }
        return URL(string: fallback)!
    }

    @discardableResult
    static func set(_ raw: String) -> URL? {
        guard let url = normalize(raw) else { return nil }
        UserDefaults.standard.set(url.absoluteString, forKey: defaultsKey)
        return url
    }

    static func reset() {
        UserDefaults.standard.removeObject(forKey: defaultsKey)
    }

    /// 允许用户只填 "192.168.3.84:4173" 这种，自动补 https://（本地回环补 http://）。
    static func normalize(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let hasScheme = trimmed.contains("://")
        let text = hasScheme ? trimmed : "https://" + trimmed
        guard let parts = URLComponents(string: text), let host = parts.host, !host.isEmpty,
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              parts.user == nil, parts.password == nil, let url = parts.url else { return nil }
        if !hasScheme && isLoopbackOrLAN(host) { return swapToHTTP(url) }
        guard scheme == "https" || isLoopbackOrLAN(host) else { return nil }
        return url
    }

    static func isInApp(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.user == nil, url.password == nil else { return false }
        let base = baseURL
        func port(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
        if host == base.host?.lowercased() && scheme == base.scheme?.lowercased() && port(url) == port(base) { return true }
        return builtinHosts.contains(host) && scheme == "https" && port(url) == 443
    }

    private static func isLoopbackOrLAN(_ host: String) -> Bool {
        let normalized = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if normalized == "localhost" || normalized == "::1" { return true }
        let parts = normalized.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let octets = parts.compactMap { part -> Int? in
            guard !part.isEmpty, part.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let value = Int(part), (0...255).contains(value) else { return nil }
            return value
        }
        guard octets.count == 4 else { return false }
        return octets[0] == 127 || octets[0] == 10
            || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 172 && (16...31).contains(octets[1]))
    }

    private static func swapToHTTP(_ url: URL) -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        components.scheme = "http"
        return components.url ?? url
    }
}
