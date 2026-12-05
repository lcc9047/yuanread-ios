/* 源阅 · Legado 索引纯函数模块（无 DOM，可独立单测）
 *
 * 提供位置 / 排除 / 数组 / 区间四种索引规格的解析与对任意数组的应用，
 * 供 parser-engine.js 的段链遍历使用；不依赖浏览器 API，可在 Node 中直接 require 验证。
 *
 * 约定：
 *  - 负索引按 len 归一（-1 = 最后一个）；
 *  - 区间含端点（[1:4] -> 1,2,3,4）；
 *  - a > b 时反向（[-1:0] -> len-1..0 全反向）；
 *  - 越界项丢弃、不抛错；
 *  - 数组保持书写序（[3,1] -> 先 3 后 1）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LegadoIndex = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** 安全转整数；非有限数值返回 null。 */
  function toInt(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  /**
   * 归一化索引：负索引按 len 反向；越界返回 null（调用方丢弃、不抛错）。
   * @param {number} index 原始索引（可为负）
   * @param {number} len 数组长度
   * @returns {number|null} 归一化后的非负索引，或 null
   */
  function normalizeIndex(index, len) {
    const n = toInt(index);
    if (n === null || !(len > 0)) return null;
    const idx = n < 0 ? len + n : n;
    return idx >= 0 && idx < len ? idx : null;
  }

  /**
   * 展开区间索引（含端点）。
   * @param {number} a 区间起点
   * @param {number} b 区间终点（含）
   * @param {number} [step] 步长；0 / 缺省时按方向取 ±1
   * @param {number} len 数组长度
   * @returns {number[]} 归一化后的索引数组（升序或降序，越界钳制）
   */
  function expandRange(a, b, step, len) {
    if (!(len > 0)) return [];
    let start = toInt(a);
    let end = toInt(b);
    if (start === null || end === null) return [];
    if (start < 0) start += len;
    if (end < 0) end += len;
    if (start === end) {
      const idx = normalizeIndex(start, len);
      return idx === null ? [] : [idx];
    }
    const reverse = start > end;
    let low = reverse ? end : start;
    let high = reverse ? start : end;
    low = Math.max(0, Math.min(len - 1, low));
    high = Math.max(0, Math.min(len - 1, high));
    let st = toInt(step);
    if (st === null || st === 0) st = reverse ? -1 : 1;
    if (reverse) st = st > 0 ? -st : st;
    else st = st < 0 ? -st : st;
    const out = [];
    if (reverse) { for (let i = high; i >= low; i += st) out.push(i); }
    else { for (let i = low; i <= high; i += st) out.push(i); }
    return out;
  }

  /**
   * 全序剔除指定索引（负归一），返回保留的索引数组（升序）。
   * @param {Array<number>} indices 要剔除的索引列表
   * @param {number} len 数组长度
   * @returns {number[]} 保留索引
   */
  function excludeIndices(indices, len) {
    const drop = new Set();
    for (const item of indices || []) {
      const idx = normalizeIndex(item, len);
      if (idx !== null) drop.add(idx);
    }
    const keep = [];
    for (let i = 0; i < len; i++) if (!drop.has(i)) keep.push(i);
    return keep;
  }

  /**
   * 解析索引规格文本。
   * 支持：`.N`（位置）、`!a:b`（排除）、`[n]`（位置）、`[a,b]`（数组）、
   *       `[!n]`（排除）、`[a:b]`（区间）、`[a:b:step]`（区间步长）。
   * @param {string} text 索引规格文本
   * @returns {{kind:'pos'|'exclude'|'array'|'slice', ...}|null} 解析失败返回 null
   */
  function parseIndexSpec(text) {
    if (text == null) return null;
    const t = String(text).trim();
    if (!t) return null;
    // 位置：.N
    let m = t.match(/^\.([-]?\d+)$/);
    if (m) {
      const index = Number(m[1]);
      return Number.isFinite(index) ? { kind: 'pos', index } : null;
    }
    // 排除：!a(:b)*
    m = t.match(/^!([-]?\d+)(?::[-]?\d+)*$/);
    if (m) {
      const indices = t.slice(1).split(':').map(Number);
      if (indices.every(Number.isFinite)) return { kind: 'exclude', indices };
      return null;
    }
    // 数组 / 区间：[...]
    m = t.match(/^\[([^\]]*)\]$/);
    if (!m) return null;
    const inner = m[1];
    if (!inner) return null;
    // [!n]
    m = inner.match(/^!([-]?\d+)$/);
    if (m) {
      const index = Number(m[1]);
      return Number.isFinite(index) ? { kind: 'exclude', indices: [index] } : null;
    }
    // [a:b(:step)?]
    if (inner.includes(':')) {
      const parts = inner.split(':').map(p => p.trim());
      if (parts.length === 2) {
        const a = Number(parts[0]);
        const b = Number(parts[1]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        return { kind: 'slice', a, b, step: 1 };
      }
      if (parts.length === 3) {
        const a = Number(parts[0]);
        const b = Number(parts[1]);
        const step = parts[2] === '' ? 1 : Number(parts[2]);
        if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(step)) return null;
        return { kind: 'slice', a, b, step };
      }
      return null;
    }
    // [a,b,...] / [n]
    const items = inner.split(',').map(p => Number(p.trim()));
    if (items.some(n => !Number.isFinite(n))) return null;
    if (items.length === 1) return { kind: 'pos', index: items[0] };
    return { kind: 'array', indices: items };
  }

  /**
   * 将索引规格应用于任意数组（与 DOM 解耦）。
   * @param {Array} arr 源数组
   * @param {{kind:string, ...}|null} spec 索引规格
   * @returns {Array} 按规格取出的新数组（保持书写序，越界项丢弃）
   */
  function applyToArray(arr, spec) {
    if (!Array.isArray(arr)) return [];
    if (!spec) return arr.slice();
    const len = arr.length;
    switch (spec.kind) {
      case 'pos': {
        const idx = normalizeIndex(spec.index, len);
        return idx === null ? [] : [arr[idx]];
      }
      case 'exclude': {
        return excludeIndices(spec.indices, len).map(i => arr[i]);
      }
      case 'array': {
        const out = [];
        for (const item of spec.indices) {
          const idx = normalizeIndex(item, len);
          if (idx !== null) out.push(arr[idx]);
        }
        return out;
      }
      case 'slice': {
        return expandRange(spec.a, spec.b, spec.step, len).map(i => arr[i]);
      }
      default:
        return arr.slice();
    }
  }

  return { normalizeIndex, expandRange, excludeIndices, parseIndexSpec, applyToArray };
});
