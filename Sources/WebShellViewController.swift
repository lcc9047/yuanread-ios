import UIKit
import WebKit

/// 源阅 iOS 壳：一个 WKWebView 容器，加载同一套 Web 前端。
/// 前端更新后 App 无需重装即生效；这里只负责容器该管的事：外链、刷新、失败兜底、地址切换，
/// 以及「跟随页面主题」的状态栏与容器底色。
final class WebShellViewController: UIViewController {

    /// paper 主题的 --paper（styles.css 的 :root），与启动屏底色同值 ⇒ 从启动到首屏不闪白。
    private static let paperColor = UIColor(red: 248 / 255, green: 244 / 255, blue: 235 / 255, alpha: 1)
    private static let chromeBridgeName = "yuanreadChrome"
    /// 阅读进度桥：网页每次保存进度推到这里，原生同步落盘；启动时再注入回网页。
    /// 进度由原生持有（与主流小说 App 一致），不依赖 WebKit 的 IDB/localStorage 存活。
    private static let progressBridgeName = "yuanreadProgress"
    private static let progressFile: URL? = {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("YuanRead", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("readerSpot.json")
    }()

    private var currentURL: URL = ServerConfig.baseURL
    private var statusBarStyle: UIStatusBarStyle = .darkContent

    /// **仅供自动化验证**：`simctl launch … -themeOverride night` 时把 body 的 data-theme 钉在指定款，
    /// 用来在 CI 里截「深色主题」的图。走 NSArgumentDomain（不落盘）；只放行字母数字与 - _，防注入。
    private var themeOverride: String? {
        guard let raw = UserDefaults.standard.string(forKey: "themeOverride")?
            .trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        guard raw.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return nil }
        return raw
    }

    /// XCUITest 专用开关：`simctl launch … -uiTestProbe 1` 时注入可访问性标记脚本。
    /// 给关键元素打 aria-label，好让 UI 测试能精确点到「导航搜索 / 输入框 / 第一条小说结果 / 第一章」，
    /// 而不是靠猜文本；同时把**关键计数写进 label**（如 `search-results:54`），UI 测试可直接断言。
    private var uiTestProbeEnabled: Bool { UserDefaults.standard.bool(forKey: "uiTestProbe") }

    private let userContentController = WKUserContentController()

    /// 原生抓取桥：把页面的 `/api/fetch` 从「服务器代发」改成「手机自己发」。
    /// 见 NativeEgress.swift 头注释 —— 动机是部分书源站按出口地区整段拒绝机房 IP。
    private let egress = NativeEgress()

    /// 打包进 App 的网页根目录（`Web/`）。为 nil 说明是旧包（没带前端），退回从服务器加载。
    private let bundledWebRoot = Bundle.main.url(forResource: "Web", withExtension: nil)
    private var localServer: LocalServer?
    private lazy var webView: WKWebView = {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.userContentController = self.userContentController
        self.userContentController.add(self, name: Self.chromeBridgeName)
        if let stored = Self.storedProgressScript() {
            self.userContentController.addUserScript(WKUserScript(
                source: stored,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true))
        }
        self.userContentController.add(self, name: Self.progressBridgeName)
        /* 抓取桥：documentStart 注入，必须在 parser-engine 之前把 window.fetch 包好 ——
         * 晚一步的话页面拿到的已经是原生 fetch，再改它就没用了。 */
        self.userContentController.addScriptMessageHandler(
            self.egress, contentWorld: .page, name: NativeEgress.handlerName)
        self.userContentController.addUserScript(WKUserScript(
            source: NativeEgress.bridgeScript(bundled: self.bundledWebRoot != nil),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true))
        self.userContentController.addUserScript(WKUserScript(
            source: Self.chromeBridgeScript(overrideTheme: self.themeOverride),
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true))
        if self.uiTestProbeEnabled {
            self.userContentController.addUserScript(WKUserScript(
                source: Self.uiTestMarkScript,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true))
        }
        NSLog("[YuanRead] launch args: themeOverride=%@ uiTestProbe=%@",
              self.themeOverride ?? "(none)", self.uiTestProbeEnabled ? "1" : "0")
        let view = WKWebView(frame: .zero, configuration: config)
        view.allowsBackForwardNavigationGestures = true
        view.translatesAutoresizingMaskIntoConstraints = false
        return view
    }()

    private let refreshControl = UIRefreshControl()
    private let progressBar = UIProgressView(progressViewStyle: .bar)
    private let overlay = UIView()
    private let overlayTitle = UILabel()
    private let overlayDetail = UILabel()
    private var progressObservation: NSKeyValueObservation?

    override var preferredStatusBarStyle: UIStatusBarStyle { statusBarStyle }

    deinit {
        userContentController.removeScriptMessageHandler(forName: Self.chromeBridgeName)
        userContentController.removeScriptMessageHandler(forName: Self.progressBridgeName)
        userContentController.removeScriptMessageHandler(forName: NativeEgress.handlerName)
        localServer?.stop()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.paperColor
        setupWebView()
        setupOverlay()
        setupAddressGesture()
        observeProgress()
        NotificationCenter.default.addObserver(self, selector: #selector(flushReaderProgress),
                                               name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(flushReaderProgress),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(pageBecameActive),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)
        loadInitial()
    }

    /// 切后台时派发 `pagehide`，触发网页层 `checkpointReader`（保存章节 + 段内偏移 + 阅读会话）；
    /// 网页随即把最新位置推给 `yuanreadProgress`，原生落盘（平时滚动防抖时也在持续推）。
    @objc private func flushReaderProgress() {
        webView.evaluateJavaScript("window.dispatchEvent(new Event('pagehide')); true", completionHandler: nil)
    }

    /// 回到前台时派发 `pageshow`，复位网页层的 checkpoint 锁（`readerCheckpointed`）。
    @objc private func pageBecameActive() {
        webView.evaluateJavaScript("window.dispatchEvent(new Event('pageshow')); true", completionHandler: nil)
    }

    /// 启动注入脚本：把上次原生落盘的阅读位置挂到 `window.__YR_NATIVE_SPOT__`。
    /// 网页端 `init()` 会拿它和 localStorage 快照比时间戳取较新的那份（坏文件/非对象一律不注入）。
    private static func storedProgressScript() -> String? {
        guard let url = progressFile, let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data), obj is [String: Any],
              let text = String(data: data, encoding: .utf8), !text.isEmpty else { return nil }
        let safe = text
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.__YR_NATIVE_SPOT__ = \(safe);"
    }

    /// 网页推来的进度对象：原子写落盘（临时文件 + rename，同主流 App 的本地持久化做法）。
    private func persistProgress(_ body: Any) {
        guard JSONSerialization.isValidJSONObject(body),
              let data = try? JSONSerialization.data(withJSONObject: body),
              let url = Self.progressFile else { return }
        try? data.write(to: url, options: .atomic)
    }

    /// 启动路径（2026-12-10 重写）：**origin 永远只有一个**，即本地固定端口。
    ///
    /// 原实现是「远端优先 + 内置兜底」：服务器可达就加载 `https://lcc1107.ltd`，不可达换 `Web/`。
    /// 前端确实能热更，但 origin 会在两套之间跳 —— WebKit 的 localStorage / IndexedDB / Cookie
    /// 按 origin 隔离，跳一次书源和登录态就全读不到（用户看到「账号掉了、书源也掉了」）。
    ///
    /// 现在：本地服务起在固定端口，页面文件来自 `WebUpdater.root`
    /// （沙盒里的增量副本，没有则用 Bundle 内置），并在后台比对 `/api/web-manifest` 做增量下载。
    /// 于是前端热更（不用重装）、离线可用（内置副本兜底）、数据稳定（origin 不变）同时成立。
    private func loadInitial() {
        startLocalServer(root: WebUpdater.shared.root)
        refreshWebAssets()
    }

    /// 后台检查前端是否有更新；有就重新起本地服务（同 origin，数据不动）。
    private func refreshWebAssets() {
        WebUpdater.shared.checkForUpdate { [weak self] changed, error in
            guard let self else { return }
            if let error {
                NSLog("[YuanRead] 前端热更检查失败（不影响使用）：%@", error)
                return
            }
            guard changed else { return }
            NSLog("[YuanRead] 前端已更新到沙盒副本，重新加载（origin 不变）")
            /* origin 还是 http://127.0.0.1:48731，所以这只是一次普通 reload：
             * 新资源立刻生效，书源与登录态依然在。 */
            self.startLocalServer(root: WebUpdater.shared.root)
        }
    }

    private func startLocalServer(root: URL) {
        do {
            let server = try LocalServer(webRoot: root, upstream: { ServerConfig.baseURL })
            localServer = server
            server.start { [weak self] port in
                DispatchQueue.main.async {
                    guard let self else { return }
                    guard let url = URL(string: "http://127.0.0.1:\(port)/index.html") else {
                        self.loadBaseURL()
                        return
                    }
                    self.load(url)
                }
            }
        } catch {
            NSLog("[YuanRead] 本地服务起不来：%@，退回服务器加载", error.localizedDescription)
            loadBaseURL()
        }
    }

    // MARK: - 组装

    private func setupWebView() {
        webView.navigationDelegate = self
        webView.uiDelegate = self

        // 禁缩放：viewport 里没写 user-scalable=no（改了会影响安卓与桌面端），所以在容器侧钳住，
        // 避免阅读时双击把正文放大。
        webView.scrollView.maximumZoomScale = 1
        webView.scrollView.minimumZoomScale = 1
        webView.scrollView.bouncesZoom = false

        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])

        refreshControl.addTarget(self, action: #selector(doReload), for: .valueChanged)
        webView.scrollView.refreshControl = refreshControl

        progressBar.translatesAutoresizingMaskIntoConstraints = false
        progressBar.trackTintColor = .clear
        progressBar.isHidden = true
        view.addSubview(progressBar)
        NSLayoutConstraint.activate([
            progressBar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            progressBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            progressBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            progressBar.heightAnchor.constraint(equalToConstant: 2)
        ])
    }

    private func setupOverlay() {
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.backgroundColor = Self.paperColor
        overlay.alpha = 0
        overlay.isHidden = true
        view.addSubview(overlay)

        overlayTitle.text = "打不开源阅"
        overlayTitle.font = .preferredFont(forTextStyle: .headline)
        overlayTitle.textAlignment = .center
        overlayTitle.numberOfLines = 0

        overlayDetail.font = .preferredFont(forTextStyle: .footnote)
        overlayDetail.textAlignment = .center
        overlayDetail.numberOfLines = 0

        let stack = UIStackView(arrangedSubviews: [
            overlayTitle,
            overlayDetail,
            makeButton("重试") { [weak self] in self?.loadBaseURL() },
            makeButton("改地址") { [weak self] in self?.promptForAddress() },
            makeButton("用 Safari 打开") { [weak self] in
                guard let url = self?.currentURL else { return }
                UIApplication.shared.open(url)
            }
        ])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(stack)

        NSLayoutConstraint.activate([
            overlay.topAnchor.constraint(equalTo: view.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: overlay.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: overlay.trailingAnchor, constant: -32)
        ])

        applyOverlayColors(dark: false)
    }

    private func applyOverlayColors(dark: Bool) {
        let ink = dark ? UIColor.white : UIColor.black
        let link = UIColor(red: 0.88, green: 0.72, blue: 0.48, alpha: 1)
        overlayTitle.textColor = ink
        overlayDetail.textColor = ink.withAlphaComponent(0.7)
        for case let button as UIButton in (overlay.subviews.first as? UIStackView)?.arrangedSubviews ?? [] {
            button.setTitleColor(dark ? link : nil, for: .normal)
        }
    }

    private func makeButton(_ title: String, action: @escaping () -> Void) -> UIButton {
        let button = UIButton(type: .system)
        button.setTitle(title, for: .normal)
        button.titleLabel?.font = .preferredFont(forTextStyle: .body)
        button.addAction(UIAction { _ in action() }, for: .touchUpInside)
        return button
    }

    /// 两指长按 1.5 秒打开地址设置 —— 刻意做得不容易误触，避免和网页手势打架。
    private func setupAddressGesture() {
        let press = UILongPressGestureRecognizer(target: self, action: #selector(handleAddressPress))
        press.numberOfTouchesRequired = 2
        press.minimumPressDuration = 1.5
        view.addGestureRecognizer(press)
    }

    @objc private func handleAddressPress(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began else { return }
        promptForAddress()
    }

    private func observeProgress() {
        progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
            guard let self = self else { return }
            let value = Float(view.estimatedProgress)
            self.progressBar.isHidden = value >= 1.0
            self.progressBar.setProgress(value, animated: true)
        }
    }

    // MARK: - 与页面主题联动

    /// 注入到每个页面的桥：**页面主题一变就主动告诉原生**。
    /// 为什么不是「加载完成后读一次」：源阅的主题由前端 `applyPrefs()` 设置，而它在读完 IDB 之后才跑，
    /// 时机晚于 `didFinish`；用户在设置页切主题更是随时发生 —— 只在 didFinish 读一次必然漏。
    /// `overrideTheme` 非空时（仅 CI 验证用）还会**持续压制**成指定款，直到压住前端的 applyPrefs。
    private static func chromeBridgeScript(overrideTheme: String?) -> String {
        let value = overrideTheme.map { "'\($0)'" } ?? "''"
        return """
        (function () {
          var OVERRIDE = \(value);
          var lastBg = '';
          function bg() { try { return getComputedStyle(document.body).backgroundColor; } catch (e) { return ''; } }
          function notify() {
            var cur = bg();
            if (cur === lastBg) { return; }
            lastBg = cur;
            try {
              window.webkit.messageHandlers.\(chromeBridgeName).postMessage({
                bg: cur,
                theme: (document.body && document.body.dataset.theme) || '',
                override: OVERRIDE
              });
            } catch (e) {}
          }
          function enforce() {
            if (!OVERRIDE || !document.body) { return; }
            if (document.body.dataset.theme !== OVERRIDE) { document.body.dataset.theme = OVERRIDE; }
            document.body.style.removeProperty('background');
            document.body.style.removeProperty('background-color');
            document.documentElement.style.removeProperty('--reader-bg');
          }
          function start() {
            if (!document.body) { setTimeout(start, 50); return; }
            enforce();
            notify();
            var observer = new MutationObserver(function () { enforce(); notify(); });
            observer.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'style'] });
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
            // ⚠️ 必须**长期**压制：前端 applyPrefs() 读 IDB 之后才跑，在真机/模拟器上可能晚于 4 秒
            //    （上一版只压 20×200ms＝4s ⇒ CI 里 night 仍被覆盖回去，主题闸门直接变红）。
            if (OVERRIDE) { setInterval(function () { enforce(); notify(); }, 300); }
          }
          start();
        })();
        """
    }

    /// XCUITest 的定位标记：给关键元素打 aria-label / role，并把**关键计数写进 label**
    /// （如 `search-results:54`）—— UI 测试读不到页面 JS，这样它既能精确点、又能断言数量。
    /// 选择器依据的是本地实测（`_tmp/probe-flow3.js`）：章节项是 `<button>` 不是 `<a>`；
    /// 搜索结果卡片是 `article.book`，且**首个结果常来自影视源（🎬）**，必须跳过。
    private static let uiTestMarkScript = """
    (function () {
      function set(el, key, value) {
        if (el && el.getAttribute(key) !== value) { el.setAttribute(key, value); }
      }
      function firstNovelCard() {
        var blocks = document.querySelectorAll('#search-results .search-block');
        for (var i = 0; i < blocks.length; i++) {
          var head = (blocks[i].querySelector('.search-block-head') || {}).textContent || '';
          if (head.indexOf('🎬') >= 0) { continue; }
          var card = blocks[i].querySelector('article.book');
          if (card) { return card; }
        }
        return null;
      }
      function mark() {
        set(document.querySelector('[data-page="search"]'), 'aria-label', 'nav-search');
        set(document.getElementById('search-input'), 'aria-label', 'search-input');
        set(document.getElementById('search-btn'), 'aria-label', 'search-submit');
        set(document.getElementById('open-toc'), 'aria-label', 'open-toc');
        var results = document.getElementById('search-results');
        if (results) {
          set(results, 'role', 'region');
          set(results, 'aria-label', 'search-results:' + document.querySelectorAll('#search-results article.book').length);
        }
        var card = firstNovelCard();
        if (card) { set(card, 'role', 'button'); set(card, 'aria-label', 'result-first-novel'); }
        var chapters = document.getElementById('chapter-list');
        if (chapters) {
          set(chapters, 'role', 'region');
          set(chapters, 'aria-label', 'chapter-list:' + document.querySelectorAll('#chapter-list button').length);
        }
        var firstChapter = document.querySelector('#chapter-list button');
        if (firstChapter) { set(firstChapter, 'aria-label', 'toc-first'); }
        var tocPanel = document.getElementById('toc-panel');
        if (tocPanel) {
          set(tocPanel, 'role', 'region');
          set(tocPanel, 'aria-label', 'toc-panel:' + document.querySelectorAll('#toc-list button, #toc-list a').length);
        }
        var content = document.getElementById('reading-content');
        if (content) {
          set(content, 'role', 'region');
          set(content, 'aria-label', 'reading-content:' + ((content.textContent || '').replace(/\\s/g, '').length));
        }
      }
      function start() {
        if (!document.body) { setTimeout(start, 100); return; }
        mark();
        new MutationObserver(mark).observe(document.body, { childList: true, subtree: true });
        setInterval(mark, 800);
      }
      start();
    })();
    """

    /// 状态栏文字色与容器底色都从**页面真实背景色**推算：页面切到 night/oled 时状态栏自动转白字、
    /// 回弹区不再露白边；而且不必维护「主题名 → 颜色」映射表（那张表迟早与 styles.css 漂移）。
    private func applyChrome(raw: String, color: UIColor, via source: String, theme: String) {
        let luminance = Self.relativeLuminance(color)
        let dark = luminance < 0.5
        let style: UIStatusBarStyle = dark ? .lightContent : .darkContent
        DispatchQueue.main.async {
            if self.statusBarStyle != style {
                self.statusBarStyle = style
                self.setNeedsStatusBarAppearanceUpdate()
            }
            self.view.backgroundColor = color
            self.overlay.backgroundColor = color
            self.webView.scrollView.backgroundColor = color
            self.webView.underPageBackgroundColor = color
            self.applyOverlayColors(dark: dark)
            NSLog("[YuanRead] chrome sync via=%@ bg=%@ luminance=%.3f statusBar=%@ theme=%@",
                  source, raw, luminance, dark ? "lightContent" : "darkContent", theme)
        }
    }

    private func syncChromeFromPage() {
        webView.evaluateJavaScript("getComputedStyle(document.body).backgroundColor") { [weak self] result, error in
            guard let self = self else { return }
            guard error == nil, let raw = result as? String, let color = Self.parseCSSColor(raw) else {
                NSLog("[YuanRead] chrome probe failed raw=%@ err=%@",
                      String(describing: result), String(describing: error))
                return
            }
            self.applyChrome(raw: raw, color: color, via: "probe", theme: "")
        }
    }

    /// 解析 `rgb(r, g, b)` / `rgba(r, g, b, a)`。
    private static func parseCSSColor(_ raw: String) -> UIColor? {
        let digits = raw
            .replacingOccurrences(of: "rgba(", with: "")
            .replacingOccurrences(of: "rgb(", with: "")
            .replacingOccurrences(of: ")", with: "")
        let parts = digits.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        guard parts.count >= 3,
              let red = Double(parts[0]), let green = Double(parts[1]), let blue = Double(parts[2]) else { return nil }
        return UIColor(red: CGFloat(red / 255), green: CGFloat(green / 255), blue: CGFloat(blue / 255), alpha: 1)
    }

    private static func relativeLuminance(_ color: UIColor) -> Double {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        color.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return 0.299 * Double(red) + 0.587 * Double(green) + 0.114 * Double(blue)
    }

    // MARK: - 加载

    @objc private func doReload() {
        webView.reload()
    }

    private func load(_ url: URL) {
        hideOverlay()
        currentURL = url
        webView.load(URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 30))
    }

    private func loadBaseURL() {
        load(ServerConfig.baseURL)
    }

    private func showOverlay(_ message: String) {
        overlayDetail.text = message
        overlay.isHidden = false
        UIView.animate(withDuration: 0.2) { self.overlay.alpha = 1 }
    }

    private func hideOverlay() {
        guard !overlay.isHidden else { return }
        UIView.animate(withDuration: 0.15, animations: { self.overlay.alpha = 0 }) { _ in
            self.overlay.isHidden = true
        }
    }

    private func promptForAddress() {
        let alert = UIAlertController(
            title: "服务地址",
            message: "例如 https://lcc1107.ltd　或　http://192.168.3.84:4173（同一 Wi-Fi 调试用）",
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.placeholder = ServerConfig.fallback
            field.text = UserDefaults.standard.string(forKey: ServerConfig.defaultsKey)
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "保存并加载", style: .default) { [weak self, weak alert] _ in
            let text = alert?.textFields?.first?.text ?? ""
            if ServerConfig.set(text) != nil {
                self?.loadBaseURL()
            } else {
                self?.showOverlay("地址格式不正确")
            }
        })
        alert.addAction(UIAlertAction(title: "恢复默认", style: .destructive) { [weak self] _ in
            ServerConfig.reset()
            self?.loadBaseURL()
        })
        present(alert, animated: true)
    }
}

// MARK: - WKNavigationDelegate

extension WebShellViewController: WKNavigationDelegate {

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = (url.scheme ?? "").lowercased()
        if scheme != "http" && scheme != "https" {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? false
        if isMainFrame && !ServerConfig.isInApp(url) {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        refreshControl.endRefreshing()
        progressBar.isHidden = true
        hideOverlay()
        syncChromeFromPage()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        refreshControl.endRefreshing()
        showOverlay(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        refreshControl.endRefreshing()
        /* ⚠️ 这里**不再**「失败就切到另一套 origin」（2026-12-10）。
         * 原实现在远端加载失败时切到内置 `Web/`，等于把 origin 从 `https://lcc1107.ltd`
         * 换成 `http://127.0.0.1:<port>` —— WebKit 的本地存储按 origin 隔离，一切换
         * 书源与登录 Cookie 就读不到（用户看到「账号掉了、书源掉了」）。
         * 现在 origin 只有一个（本地固定端口），加载失败就照实报错 + 给重试，
         * 本地服务真起不来才由 startLocalServer 的 catch 兜。 */
        showOverlay(error.localizedDescription)
    }
}

// MARK: - WKUIDelegate

extension WebShellViewController: WKUIDelegate {

    /// 相机/麦克风授权（2026-12-17）：网页 getUserMedia（实时扫码导入书源）需要。
    /// 不实现这个回调时 WebKit 会直接拒绝 getUserMedia；这里放行，首次会由系统弹窗问是否允许源阅访问相机。
    @available(iOS 15.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.grant)
    }


    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            UIApplication.shared.open(url)
        }
        return nil
    }
}

// MARK: - 页面 → 原生 的主题桥

extension WebShellViewController: WKScriptMessageHandler {

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        if message.name == Self.progressBridgeName {
            guard message.frameInfo.isMainFrame,
                  let payload = message.body as? [String: Any] else { return }
            if let url = message.frameInfo.request.url, ServerConfig.isInApp(url) {
                persistProgress(payload)
            }
            return
        }
        guard message.name == Self.chromeBridgeName,
              let payload = message.body as? [String: Any],
              let raw = payload["bg"] as? String,
              let color = Self.parseCSSColor(raw) else { return }
        applyChrome(raw: raw, color: color, via: "bridge", theme: (payload["theme"] as? String) ?? "")
    }
}
