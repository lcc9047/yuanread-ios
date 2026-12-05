/* crypto-mini.js —— 宿主侧最小密码学实现（纯 JS、零依赖）
 *
 * 为什么自己写而不用 WebCrypto：
 *   沙箱是**主线程同步**执行的（QuickJS release-sync 变体），而 `crypto.subtle.*` 全部返回
 *   Promise ⇒ 规则求值期间拿不到同步结果。所以这里提供同步的 md5 与 AES-128-CBC 解密。
 *
 * 算法都是公开标准（RFC 1321 / FIPS-197），本文件是 clean-room 实现：
 *   · S 盒与 GF(2^8) 表**由算法生成**而非常量表 —— 少 256 项手抄，也就少 256 个出错机会；
 *   · 不依赖任何第三方库，浏览器（<script> 挂 window）与 Node（require 供离线对拍）都能加载。
 *
 * 暴露：root.YRLegadoCrypto = { md5Hex, aesCbcDecryptWithIvPrefixB64 }
 *   · md5Hex(str)                            → 32 位小写十六进制（UTF-8 输入）
 *   · aesCbcDecryptWithIvPrefixB64(b64, key) → 明文（UTF-8）；密文 = 前 16B IV + CBC 密文，PKCS7
 */
(function (root) {
  'use strict';

  /* ───────────────────────── 跨环境基础件 ───────────────────────── */

  function utf8Bytes(str) {
    return new Uint8Array(new TextEncoder().encode(String(str)));
  }

  function utf8Decode(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  /* base64 → 字节。Node 优先 Buffer（对拍时走这条），浏览器走 atob。 */
  function b64ToBytes(b64) {
    const s = String(b64).replace(/\s+/g, '');
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return new Uint8Array(Buffer.from(s, 'base64'));
    }
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ───────────────────────── MD5（RFC 1321） ───────────────────────── */

  /* K[i] = floor(abs(sin(i+1)) * 2^32)：标准定义的生成式，无需手抄 64 个常量。
   * 双精度尾数 52 位，2^32 量级下精度充足；正确性由对拍 node:crypto 兜底。 */
  function buildK() {
    const k = new Uint32Array(64);
    for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    return k;
  }

  /* 每轮的移位数：轮 1/2/3/4 各为 4 个值的循环 */
  function buildS() {
    const base = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
    const s = new Uint8Array(64);
    for (let i = 0; i < 64; i++) s[i] = base[i >> 4][i & 3];
    return s;
  }

  /* 消息字索引 g：轮 0 → i；轮 1 → (5i+1)%16；轮 2 → (3i+5)%16；轮 3 → 7i%16 */
  function buildG() {
    const g = new Uint8Array(64);
    for (let i = 0; i < 16; i++) g[i] = i;
    for (let i = 16; i < 32; i++) g[i] = (5 * i + 1) % 16;
    for (let i = 32; i < 48; i++) g[i] = (3 * i + 5) % 16;
    for (let i = 48; i < 64; i++) g[i] = (7 * i) % 16;
    return g;
  }

  const MD5_K = buildK();
  const MD5_S = buildS();
  const MD5_G = buildG();

  /* 四个轮函数。用数组索引选函数（而不是 if/else 链）是为了不引入分支。 */
  function f1(b, c, d) { return (b & c) | (~b & d); }
  function f2(b, c, d) { return (d & b) | (~d & c); }
  function f3(b, c, d) { return b ^ c ^ d; }
  function f4(b, c, d) { return c ^ (b | ~d); }
  const MD5_F = [f1, f2, f3, f4];

  function rotl32(x, n) { return ((x << n) | (x >>> (32 - n))) >>> 0; }

  function sum32(list) {
    let s = 0;
    for (let i = 0; i < list.length; i++) s = (s + list[i]) >>> 0;
    return s;
  }

  function readWords16(bytes, off) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + off, 64);
    const m = new Uint32Array(16);
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(i * 4, true);
    return m;
  }

  function md5Block(h, m) {
    let a = h[0], b = h[1], c = h[2], d = h[3];
    for (let i = 0; i < 64; i++) {
      const f = MD5_F[i >> 4](b, c, d);
      const tmp = d;
      d = c;
      c = b;
      b = sum32([b, rotl32(sum32([a, f, MD5_K[i], m[MD5_G[i]]]), MD5_S[i])]);
      a = tmp;
    }
    h[0] = sum32([h[0], a]); h[1] = sum32([h[1], b]);
    h[2] = sum32([h[2], c]); h[3] = sum32([h[3], d]);
  }

  function md5Pad(bytes) {
    const bitLen = bytes.length * 8;
    const total = Math.ceil((bytes.length + 9) / 64) * 64;
    const out = new Uint8Array(total);
    out.set(bytes, 0);
    out[bytes.length] = 0x80;
    const dv = new DataView(out.buffer);
    dv.setUint32(total - 8, bitLen >>> 0, true);
    dv.setUint32(total - 4, Math.floor(bitLen / 4294967296) >>> 0, true);
    return out;
  }

  function hex2(v) { return ('0' + (v & 0xff).toString(16)).slice(-2); }

  /* MD5 输出是**小端字节序**：字 0x01234567 要写成 "67452301" */
  function toHexLE(v) {
    const x = v >>> 0;
    return hex2(x) + hex2(x >>> 8) + hex2(x >>> 16) + hex2(x >>> 24);
  }

  function md5Hex(input) {
    const bytes = md5Pad(utf8Bytes(input));
    const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
    for (let off = 0; off < bytes.length; off += 64) md5Block(h, readWords16(bytes, off));
    return toHexLE(h[0]) + toHexLE(h[1]) + toHexLE(h[2]) + toHexLE(h[3]);
  }

  /* ───────────────────────── AES-128-CBC（FIPS-197） ───────────────────────── */

  /* GF(2^8) 的 xtime：乘 2。`(a>>7)` 恰为 0/1，所以乘 0x1b 即可，无需分支。 */
  function xtime(a) { return ((a << 1) ^ ((a >> 7) * 0x1b)) & 0xff; }

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);

  (function buildGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x = x ^ xtime(x); // 生成元 3
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gmul(a, b) {
    return (a && b) ? GF_EXP[(GF_LOG[a] + GF_LOG[b]) % 255] : 0;
  }

  const SBOX = new Uint8Array(256);
  const INV_SBOX = new Uint8Array(256);

  function affine(v) {
    const x = v;
    return (x ^ rotl8(x, 1) ^ rotl8(x, 2) ^ rotl8(x, 3) ^ rotl8(x, 4) ^ 0x63) & 0xff;
  }

  function rotl8(x, n) { return ((x << n) | (x >>> (8 - n))) & 0xff; }

  (function buildSbox() {
    for (let i = 0; i < 256; i++) SBOX[i] = affine(i ? GF_EXP[255 - GF_LOG[i]] : 0);
    for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
  })();

  const RCON = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

  /* 按掩码在两个字节间选择：mask=0xff 取 a，mask=0x00 取 b。
   * 密钥扩展要按「i 是否为 4 的倍数」切换两种取字节方式，写成掩码选择可以不带分支。 */
  function pick(mask, a, b) { return (a & mask) | (b & ~mask & 0xff); }

  /* 密钥扩展：AES-128 → 44 个字（176 字节）。
   * ⚠️ 只有 i 是 4 的倍数时才做 SubWord(RotWord(w[i-1]))^Rcon；其余 i 直接 w[i-4]^w[i-1]。
   * 第一版对所有 i 都做了 SubWord(RotWord(...))，w[5] 起全错（对拍立刻暴露）。 */
  function expandKey(key) {
    const w = new Uint8Array(176);
    w.set(key.subarray(0, 16), 0);
    for (let i = 4; i < 44; i++) {
      const o = i * 4, p = o - 4;
      const m = ((i & 3) === 0) ? 0xff : 0x00;
      const rcon = RCON[i >> 2] & m;
      w[o] = w[o - 16] ^ pick(m, SBOX[w[p + 1]], w[p]) ^ rcon;
      w[o + 1] = w[o - 15] ^ pick(m, SBOX[w[p + 2]], w[p + 1]);
      w[o + 2] = w[o - 14] ^ pick(m, SBOX[w[p + 3]], w[p + 2]);
      w[o + 3] = w[o - 13] ^ pick(m, SBOX[w[p]], w[p + 3]);
    }
    return w;
  }

  function addRoundKey(s, w, round) {
    const o = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[o + i];
  }

  function invSubBytes(s) {
    for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
  }

  /* state 按列主序索引：s[4*col + row]。
   * 解密是加密的逆：加密把行 r 循环**左**移 r 位，解密就要把行 r 循环**右**移 r 位，
   * 即 new[r][c] = old[r][(c - r + 4) % 4]（写成 (col+row) 就会朝反方向转，整块全错）。 */
  function invShiftRows(s) {
    const t = new Uint8Array(16);
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 4; row++) t[4 * col + row] = s[4 * ((col - row + 4) % 4) + row];
    }
    return t;
  }

  function invMixColumns(s) {
    const t = new Uint8Array(16);
    for (let c = 0; c < 4; c++) {
      const o = 4 * c, a0 = s[o], a1 = s[o + 1], a2 = s[o + 2], a3 = s[o + 3];
      t[o] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
      t[o + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
      t[o + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
      t[o + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
    }
    return t;
  }

  function invCipher(block, w) {
    let s = new Uint8Array(block);
    addRoundKey(s, w, 10);
    for (let round = 9; round >= 1; round--) {
      s = invShiftRows(s);
      invSubBytes(s);
      addRoundKey(s, w, round);
      s = invMixColumns(s);
    }
    s = invShiftRows(s);
    invSubBytes(s);
    addRoundKey(s, w, 0);
    return s;
  }

  function stripPkcs7(bytes) {
    const n = bytes.length ? bytes[bytes.length - 1] : 0;
    const ok = n > 0 && n <= 16 && n <= bytes.length;
    return ok ? bytes.subarray(0, bytes.length - n) : bytes;
  }

  /* 解密为**字节**（未去填充）—— 单独抽出来是因为「解出来是不是合法 UTF-8」与
   * 「AES 轮函数对不对」是两件事；用 FIPS-197 向量验证时必须看字节，看字符串会被
   * U+FFFD 掩盖（随机字节解码后必然失真）。 */
  function aesCbcDecryptBytes(raw, keyBytes) {
    if (raw.length <= 16 || (raw.length - 16) % 16 !== 0) {
      throw new Error('密文长度非法：' + raw.length + ' 字节（应为 16 + 16n）');
    }
    const w = expandKey(keyBytes);
    const out = new Uint8Array(raw.length - 16);
    for (let off = 16; off < raw.length; off += 16) {
      const blk = invCipher(raw.subarray(off, off + 16), w);
      const prev = raw.subarray(off - 16, off);
      for (let i = 0; i < 16; i++) out[off - 16 + i] = blk[i] ^ prev[i];
    }
    return out;
  }

  function aesCbcDecryptWithIvPrefixB64(cipherB64, keyStr) {
    return utf8Decode(stripPkcs7(aesCbcDecryptBytes(b64ToBytes(cipherB64), utf8Bytes(keyStr))));
  }

  const api = {
    md5Hex, aesCbcDecryptWithIvPrefixB64, xtime, gmul, SBOX, INV_SBOX,
    // 测试钩子（对拍脚本用；运行时不依赖）
    _bytes: { b64ToBytes, utf8Bytes, aesCbcDecryptBytes, stripPkcs7, expandKey, invCipher },
  };

  root.YRLegadoCrypto = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
