import Foundation
import CryptoKit

/// 前端热更新：把服务器上的前端**增量**下载到沙盒，LocalServer 从沙盒起服务。
///
/// ## 为什么不是「直接加载线上页面」
/// 壳里原来有两套加载路径：服务器可达就走 `https://lcc1107.ltd`，不可达退回打包的 `Web/`。
/// 看似兼顾热更与离线，实际埋了一个致命问题：**WKWebView 的 localStorage / IndexedDB / Cookie
/// 按 origin 隔离**，线上是 `https://lcc1107.ltd`、内置是 `http://127.0.0.1:<port>`。
/// 网络抖一下、服务器重启一次（部署时必然发生），origin 就换了 —— 书源、登录 Cookie 全部读不到，
/// 用户看到的是「更新之后账号掉了、书源也掉了」（2026-12-09 实测）。
///
/// ## 现在的形态
/// origin 永远固定为 `http://127.0.0.1:48731`（端口由 LocalServer 钉死），
/// 页面文件来自沙盒目录 `Documents/WebLive/`，由本类维护：
///   · 冷启动：比对 `/api/web-manifest` 与本地的 `manifest.json`，只下载 sha256 变了的文件；
///   · 下载完成：原地替换（同 origin，reload 即可生效，数据不动）；
///   · 首次启动或沙盒为空：回落到 Bundle 里那份 `Web/`（离线可用）。
/// 于是热更、离线、数据稳定三件事同时成立 —— 这才是「跟安卓一样装上就能用、改了前端马上生效」。
///
/// ## 边界
///   · 只下载清单里声明的文件，路径必须落在沙盒目录内（`..` 一律拒绝）；
///   · 单个文件失败不写 manifest，下次重跑会重试该文件；
///   · 全部成功才更新 manifest —— 半套新半套旧比不更新更糟（页面会引用不存在的资源）。
final class WebUpdater {

    static let shared = WebUpdater()

    /// 沙盒里的前端目录。`manifest.json` 与页面文件同级。
    private let liveDir: URL
    private let manifestURL: URL
    private let session: URLSession
    private let maxFiles = 400
    private let maxBytesPerFile = 12 * 1024 * 1024

    private init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        liveDir = docs.appendingPathComponent("WebLive", isDirectory: true)
        manifestURL = ServerConfig.baseURL.appendingPathComponent("api/web-manifest")
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 90
        /* 不用默认缓存：清单与文件都靠 sha256 判定新鲜度，走 HTTP 缓存反而可能拿到旧文件。 */
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg)
    }

    /// LocalServer 应该用哪个目录：沙盒里有完整前端就用它，否则用 Bundle 里那份。
    var root: URL {
        let index = liveDir.appendingPathComponent("index.html")
        if FileManager.default.fileExists(atPath: index.path) { return liveDir }
        if let bundled = Bundle.main.url(forResource: "Web", withExtension: nil) { return bundled }
        return liveDir
    }

    /// 沙盒副本是否就绪（决定要不要在启动后提示「正在准备离线副本」）。
    var hasLiveCopy: Bool {
        FileManager.default.fileExists(atPath: liveDir.appendingPathComponent("index.html").path)
    }

    // MARK: - 清单

    private struct Entry: Codable {
        let path: String
        let sha256: String
        let bytes: Int
    }

    private struct Manifest: Codable {
        let version: String
        let files: [Entry]
        let totalBytes: Int?
    }

    /// 本地记录的清单（上一次成功下载的那份）。
    private func readLocalManifest() -> Manifest? {
        do {
            let data = try Data(contentsOf: liveDir.appendingPathComponent("manifest.json"))
            return try JSONDecoder().decode(Manifest.self, from: data)
        } catch { return nil }
    }

    // MARK: - 更新

    /// 拉远端清单 → 只下变更文件 → 全部成功才落 manifest。
    /// 完成后回调在主线程；`changed == true` 表示可以 reload 让新版本生效。
    func checkForUpdate(completion: @escaping (Bool, String?) -> Void) {
        session.dataTask(with: manifestURL) { [weak self] data, response, error in
            guard let self else { return }
            guard let data,
                  let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                DispatchQueue.main.async { completion(false, error?.localizedDescription ?? "清单请求失败") }
                return
            }
            guard let remote = try? JSONDecoder().decode(Manifest.self, from: data), !remote.files.isEmpty else {
                DispatchQueue.main.async { completion(false, "清单为空或格式不对") }
                return
            }
            guard remote.files.count <= self.maxFiles else {
                DispatchQueue.main.async { completion(false, "清单条目过多（\(remote.files.count)）") }
                return
            }
            let local = self.readLocalManifest()
            if let local, local.version == remote.version,
               FileManager.default.fileExists(atPath: self.liveDir.appendingPathComponent("index.html").path) {
                DispatchQueue.main.async { completion(false, nil) }   // 已是最新
                return
            }
            self.applyRemote(remote, local: local) { changed, err in
                DispatchQueue.main.async { completion(changed, err) }
            }
        }.resume()
    }

    private func applyRemote(_ remote: Manifest, local: Manifest?, completion: @escaping (Bool, String?) -> Void) {
        let localHash = Dictionary(uniqueKeysWithValues: (local?.files ?? []).map { ($0.path, $0.sha256) })

        var dirty: [Entry] = []
        for entry in remote.files {
            let file = liveDir.appendingPathComponent(entry.path)
            /* 路径守卫：清单来自网络，`..` 或绝对路径都必须拒绝，否则能把文件写到沙盒外。 */
            if entry.path.contains("..") || entry.path.hasPrefix("/") { continue }
            if entry.bytes > maxBytesPerFile { continue }
            if localHash[entry.path] == entry.sha256, FileManager.default.fileExists(atPath: file.path) { continue }
            dirty.append(entry)
        }
        if dirty.isEmpty {
            writeManifest(remote)
            completion(false, nil)
            return
        }

        try? FileManager.default.createDirectory(at: liveDir, withIntermediateDirectories: true)
        let group = DispatchGroup()
        let lock = NSLock()
        var failure: String?

        for entry in dirty {
            group.enter()
            let url = ServerConfig.baseURL.appendingPathComponent("web").appendingPathComponent(entry.path)
            session.dataTask(with: url) { data, response, error in
                defer { group.leave() }
                guard let data, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    lock.lock(); failure = failure ?? "\(entry.path)：\(error?.localizedDescription ?? "HTTP 错误")"; lock.unlock()
                    return
                }
                guard WebUpdater.sha256Hex(data) == entry.sha256 else {
                    lock.lock(); failure = failure ?? "\(entry.path)：哈希不符"; lock.unlock()
                    return
                }
                let dest = self.liveDir.appendingPathComponent(entry.path)
                do {
                    try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try data.write(to: dest, options: .atomic)
                } catch {
                    lock.lock(); failure = failure ?? "\(entry.path)：写入失败"; lock.unlock()
                }
            }.resume()
        }

        group.notify(queue: .global(qos: .utility)) { [weak self] in
            guard let self else { return }
            if let failure {
                /* 部分文件失败：**不写 manifest**，下次冷启动会把没成功的再抓一遍。
                 * 页面此时可能新旧混杂，所以也不 reload（保持当前已加载的那份）。 */
                completion(false, failure)
                return
            }
            self.writeManifest(remote)
            completion(true, nil)
        }
    }

    private func writeManifest(_ manifest: Manifest) {
        do {
            let data = try JSONEncoder().encode(manifest)
            try data.write(to: liveDir.appendingPathComponent("manifest.json"), options: .atomic)
        } catch {
            NSLog("[WebUpdater] 写 manifest 失败：%@", error.localizedDescription)
        }
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
