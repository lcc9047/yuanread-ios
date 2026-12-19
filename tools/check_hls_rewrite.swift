import Foundation

// 本机媒体代理自检（macOS runner 上由 ios-ipa-fast 工作流编译运行）：
// ① HLS 清单改写必须把相对/绝对分片、KEY URI 都改成同源 /api/hls?url=…&ref=…；
// ② 注释标签（#EXTM3U / #EXTINF / #EXT-X-KEY 的其余部分）必须原样保留；
// ③ 无 ref 时不拼 ref 参数；④ 主机边界沿用 NativeEgress 的判据。

let base = URL(string: "https://cdn.example.com/hls/abc/index.m3u8")!
let ref = "https://jable02.net/"
let sample = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x1",
    "#EXTINF:4.0,",
    "seg-1.ts",
    "#EXTINF:4.0,",
    "https://cdn2.example.com/seg-2.ts",
    "#EXT-X-ENDLIST",
].joined(separator: "\n")

let out = LocalServer.rewritePlaylist(sample, base: base, ref: ref)
let encRef = "&ref=https%3A%2F%2Fjable02.net%2F"

func expect(_ cond: Bool, _ msg: String) {
    if !cond {
        print("FAIL: \(msg)\n--- rewritten ---\n\(out)\n---")
        exit(1)
    }
    print("PASS: \(msg)")
}

expect(out.contains("\n#EXTM3U\n"), "保留 #EXTM3U")
expect(out.contains("#EXTINF:4.0,"), "保留 #EXTINF")
expect(out.contains("/api/hls?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fabc%2Fseg-1.ts" + encRef), "相对分片 → 同源链接")
expect(out.contains("/api/hls?url=https%3A%2F%2Fcdn2.example.com%2Fseg-2.ts" + encRef), "绝对分片 → 同源链接")
expect(out.contains("URI=\"/api/hls?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fabc%2Fkey.bin" + encRef + "\""), "KEY URI 改写")
expect(out.contains("METHOD=AES-128,") && out.contains(",IV=0x1"), "KEY 其余属性保留")

let noRef = LocalServer.rewritePlaylist("seg-1.ts", base: base, ref: "")
expect(noRef == "/api/hls?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fabc%2Fseg-1.ts", "无 ref 不拼 ref 参数")

expect(!NativeEgress.isPublicHost("127.0.0.1"), "拒绝 IP 字面量")
expect(!NativeEgress.isPublicHost("localhost"), "拒绝本地名")
expect(!NativeEgress.isPublicHost("router.local"), "拒绝 .local")
expect(NativeEgress.isPublicHost("jable02.net"), "放行公网域名")

print("ALL PASS")
