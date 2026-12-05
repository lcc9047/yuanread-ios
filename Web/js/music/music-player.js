/* 源阅 · 音乐播放条：三态呈现（完整 / 仅试听 / 不可播）
 *
 * 三态是这套播放器的**核心契约**，不是装饰：
 *   完整   —— 服务端返回 url 且 trial 为空，正常播完
 *   仅试听 —— 返回 url 且带 trial{start,end}。平台对非会员的 VIP 曲只给一段固定片段
 *             （实测 2026-10-17：恒定 45 秒 / 128kbps / ≈720KB，与请求音质无关）。
 *             播到 end 自动停并明确提示，**不装作还在缓冲**。
 *   不可播 —— url 为空（下架/地区限制）。进按钮前就置灰，点了给一句明确原因。
 *
 * ⚠️ 判断依据只能是 `song/url` 的真实返回，不能用列表里的 fee 字段猜（见 music-core.js 的注释）。
 * ⚠️ 音频地址一律走 `/api/music/stream`：平台 CDN 校验 Referer，浏览器直连会被 403。
 */
(function () {
'use strict';

const M = window.YRMusic;
if (!M) return;
const { state, api, fmtDuration } = M;

let audio = null;
const el = {};
let seeking = false;

function cache() {
  el.bar = document.getElementById('m-playbar');
  el.cover = document.getElementById('m-pb-cover');
  el.title = document.getElementById('m-pb-title');
  el.sub = document.getElementById('m-pb-sub');
  el.tag = document.getElementById('m-pb-tag');
  el.seek = document.getElementById('m-pb-seek');
  el.time = document.getElementById('m-pb-time');
  el.toggle = document.getElementById('m-pb-toggle');
  el.close = document.getElementById('m-pb-close');
  audio = document.getElementById('m-audio');
  return !!el.bar && !!audio;
}

function paint() {
  const cur = state.current;
  /* 播放状态变了就广播一次：音质面板要跟着改「正在播：极高 · 320k」这类**实际**信息，
   * 它自己没法知道 play() 取到了什么。用事件而不是回调，是为了让音质模块可以缺席
   * （它独立成文件，加载失败不该拖垮播放）。 */
  try { document.dispatchEvent(new CustomEvent('yr-music-changed')); } catch { /* 老浏览器没有 CustomEvent 构造器 */ }
  if (!cur) { el.bar.hidden = true; return; }
  el.bar.hidden = false;
  const s = cur.song;
  el.cover.innerHTML = s.cover ? '<img src="' + M.escapeAttr(s.cover) + '" alt="" />' : '';
  el.title.textContent = s.name || '未知曲目';
  el.sub.textContent = [s.artists, s.album].filter(Boolean).join(' · ');
  const trial = cur.url && cur.url.trial;
  el.tag.hidden = !trial;
  if (trial) el.tag.textContent = '试听 ' + Math.max(0, Math.round(trial.end - trial.start)) + 's';
  el.toggle.textContent = audio && !audio.paused ? '暂停' : '播放';
}

function paintProgress() {
  if (!audio) return;
  const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  if (!seeking && dur) el.seek.value = String(Math.round((audio.currentTime / dur) * 1000));
  el.time.textContent = fmtDuration((audio.currentTime || 0) * 1000) + (dur ? ' / ' + fmtDuration(dur * 1000) : '');
}

/* 提示写到**两处**：底部播放条（`#m-play-note`）与播放器页控制条（`#m-np-note`）。
 * 播放器页打开时播放条被整条 `display:none`，只写播放条等于用户什么都看不到 ——
 * 那会被直接理解成「按钮点了没反应」。 */
function note(msg, bad) {
  ['m-play-note', 'm-np-note'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box) return;
    box.textContent = msg || '';
    box.hidden = !msg;
    box.classList.toggle('bad', !!bad);
  });
}

/* 播一首歌。返回 true 表示真的开始播了。 */
async function play(song, queue) {
  if (!cache()) return false;
  if (Array.isArray(queue)) state.queue = queue;
  note('');
  let rows = null;
  try {
    rows = await api(urlPath(song, state.quality));
  } catch (e) {
    note('取播放地址失败：' + e.message, true);
    return false;
  }
  const first = (rows.items || []).find(r => String(r.id) === String(song.id)) || (rows.items || [])[0];
  /* 🔴 「仅试听」与「不可播」都先试一次跨平台兜底：另一家能听完整就换过去。
   * 能正常播的歌曲**一条额外请求都不发** —— 兜底要串行搜另外两家，首播会慢好几秒。 */
  let item = first;
  let target = song;
  let switched = null;
  /* 兜底失败的原因。留着只为在提示里说一句「其它平台也试过了」——
   * 不写这句，用户看到「非会员只能试听 45 秒」会以为我们根本没帮他找别家。 */
  let missWhy = '';
  if (!item || !item.playable || item.trial) {
    note(!item || !item.playable ? '本平台没有可播地址，正在找其它平台的完整版…'
      : '本平台只给试听，正在找其它平台的完整版…', false);
    const sw = await switchToFull(song);
    if (sw.found) {
      switched = song;
      target = sw.song;
      item = { playable: true, trial: null, level: sw.quality.level || '', br: sw.quality.br || 0 };
    } else if (!item || !item.playable) {
      state.current = { song, url: item || null };
      paint();
      note('该曲目没有可播地址（可能已下架或受地区限制）。' + sw.why, true);
      return false;
    } else {
      missWhy = sw.why;
    }
  }
  state.current = { song: target, url: item, switchedFrom: switched };
  rememberCeiling(target, item.level, state.quality);
  audio.src = streamSrc(target);
  try {
    await audio.play();
  } catch (e) {
    // 浏览器自动播放策略会 reject（NotAllowedError）；此时保留 src，让用户点一下「播放」
    if (e && e.name !== 'NotAllowedError') {
      note('播放失败：' + (e.message || e.name), true);
    }
  }
  paint();
  paintProgress();
  /* 歌词模块可能在也可能不在（它独立成文件、失败也不该拖垮播放）——
   * 所以 try 包住，且只传 song，由它自己决定要不要请求。
   * 刻意放在 paint 之后：让播放条先出来，歌词慢一拍不影响「歌已经开始播了」的反馈。 */
  if (window.YRLyric) {
    try { window.YRLyric.onTrack(target); } catch { /* 歌词是增强功能，不阻断播放 */ }
  }
  /* 提示优先级：**切换成功 > 音质压回 > 仅试听**。
   * 「仅试听」放在最低不是疏忽：提示条只有一行，而「源站最高只提供标准」这条
   * 是 qa-music-ui 明确锁定的语义（不能把音质被压回的原因说成「非会员」——
   * 实测会员账号同样会被压回），两者同时成立时必须让音质那条胜出。
   * 而「切到了哪家」是本次新增、信息量最高的一条，所以它反过来压过其它所有提示。 */
  if (switched) {
    note('《' + target.name + '》在' + labelOf(pidOf(switched)) + '只能试听或不可播，已切到' +
      labelOf(target.provider) + '播放完整版' +
      (item.level && item.level !== state.quality ? '（该平台最高' + levelLabel(item.level) + '）' : ''), false);
  } else {
    if (item.trial) {
      note('这首是会员曲目，非会员只能试听 ' + Math.round(item.trial.end - item.trial.start) + ' 秒' +
        (missWhy ? '；其它平台也试过了：' + missWhy : ''));
    }
    if (item.level && item.level !== state.quality) note(levelMismatchText(item), false);
  }
  return true;
}

/* 这条歌属于哪一家，由 `song.provider` 决定，**不是**「当前选中的平台」。
 * 🔴 多平台之后这是真的会串的一条：切到 QQ 再点回正在播的网易云歌，
 *    用 state.provider 拼路径就等于拿网易云的 id 去问 QQ ⇒ 空地址或张冠李戴。 */
function pidOf(song) {
  return (song && song.provider) || state.provider;
}

/* 音频 src。音质必须带上 —— 前端播的是这条代理，不是 song/url 里那串临时地址；
 * 漏了 level 的话界面显示「无损」，实际永远是默认音质（最隐蔽的一类不一致）。 */
function streamSrc(song) {
  return '/api/music/stream?p=' + encodeURIComponent(pidOf(song)) +
    '&id=' + encodeURIComponent(song.id) +
    '&level=' + encodeURIComponent(state.quality);
}

/* 取地址的路径也按 song 自己的平台拼（同上，不能用 p() 的全局 provider）。 */
function urlPath(song, level) {
  return '/' + encodeURIComponent(pidOf(song)) +
    '/song/url?ids=' + encodeURIComponent(song.id) +
    '&level=' + encodeURIComponent(level);
}

/* 平台名，仅用于提示文案。名册还没加载时退回 id —— 宁可显示 "qq" 也不能显示 undefined。 */
function labelOf(pid) {
  const pr = (state.providers || []).find(x => x.id === pid);
  return (pr && pr.label) || pid;
}

/* 跨平台兜底：本平台只给片段 / 给不出地址时，问服务端「另一家有没有同一首歌的完整版」。
 *
 * 只做取数，**不碰 UI** —— 提示条只有一行，所有文案集中由 play() 决定，
 * 否则几处 note() 互相覆盖，用户最后看到的不一定是重要的那句。
 * 判定「同一首歌」全在服务端（services/music/match.js），前端不做任何名称猜测。
 * 返回 { found, song, quality, why }。 */
async function switchToFull(song) {
  const qs = new URLSearchParams({
    from: pidOf(song),
    name: song.name || '',
    artists: song.artists || '',
    duration: String(song.duration || 0),
    level: state.quality,
  });
  let r = null;
  try {
    r = await api('/fallback?' + qs.toString());
  } catch (e) {
    return { found: false, why: '查询失败：' + e.message };
  }
  if (r && r.ok && r.song) return { found: true, song: r.song, quality: r.quality || {}, why: '' };
  const tried = ((r && r.tried) || []).filter(t => !t.ok && t.reason)
    .map(t => t.label + '（' + t.reason + '）');
  return { found: false, why: tried.length ? tried.join('、') : '其它平台也没找到完整版' };
}

/* 平台把请求音质**压回去**时的说法。非会员请求 lossless 会被静默降到 standard，
 * 这不是故障，但必须说清楚，否则用户会以为切换没生效。 */
/* 记下「这首歌源站最高给到哪一档」。
 * 实测（会员态，2026-10-17）：同一批搜索结果里，有的曲目四档齐全，有的曲目**三档全被压回
 * standard**（127kbps），换音质参数也不会变 —— 这是逐曲的版权方限制。
 *
 * 🔴 **只有「请求更高却拿回更低」才算上限的证据。**
 * 第一版把「任何一次返回的 level」都当成上限，于是用户自己从极高切到标准之后，
 * 这首歌就永久被标成「源站最高：标准」，再切无损连请求都不发了 —— 明明只是他自己的选择。
 * 所以这里必须比较 `requested` 与 `level`：
 *   · 请求 > 实际  ⇒ 上限 ≤ 实际（记下，取更低的那个）
 *   · 实际 > 已知上限 ⇒ 旧结论失效（平台状态变了），删掉上限
 *   · 请求 == 实际 ⇒ 什么也证明不了，不记 */
function rememberCeiling(song, level, requested) {
  if (!song || !level) return;
  const key = M.songKey(song);
  const idx = (lv) => M.QUALITIES.findIndex(x => x.id === lv);
  const got = idx(level);
  if (got < 0) return;
  const want = idx(requested);
  const cur = idx(state.ceilings[key]);
  if (want > got) {
    if (cur < 0 || got < cur) state.ceilings[key] = level;
    return;
  }
  if (cur >= 0 && got > cur) delete state.ceilings[key];
}

function ceilingOf(song) {
  return (song && state.ceilings[M.songKey(song)]) || '';
}

/* 降级说明。**不要写成「非会员/版权方限制」这种并列猜测** —— 实测会员账号同样会被压回，
 * 真正原因只有一条：这首歌源站最高就给到这一档。说错原因会把人引去「是不是我没会员」。 */
function levelMismatchText(item) {
  const want = M.qualityOf(state.quality).label;
  const got = levelLabel(item.level);
  const br = item.br ? ' · ' + Math.round(item.br / 1000) + 'kbps' : '';
  return '这首源站最高只提供' + got + br + '，请求' + want + '也会被压回（版权方限制，换歌再试）';
}

function levelLabel(level) {
  const hit = M.QUALITIES.find(x => x.id === level);
  if (hit) return hit.label;
  return level ? String(level) : '未知音质';
}

/* 切音质。难点是**不能从头播**：换 src 会让播放位置归零，
 * 所以先记下 currentTime 与播放状态，等 loadedmetadata 再回填。
 * 返回 { ok, applied, actual, note } —— UI 据此决定提示，不要在别处再猜一遍。 */
async function setQuality(id) {
  const want = M.normQuality(id);
  if (!cache()) { M.saveQuality(want); return { ok: true, applied: want, actual: '', note: '' }; }
  const cur = state.current;
  if (!cur || !cur.song) {
    /* 还没在播：只记偏好，等下次 play() 生效（不主动去取地址，避免无谓请求） */
    M.saveQuality(want);
    return { ok: true, applied: want, actual: '', note: '' };
  }
  /* 🔴 只有当**实际拿到的那一档**就等于目标档位时，才算「已经在目标档位」。
   * 早先写的是「偏好 == 目标 就直接返回」，于是胶囊显示「极高→标准」时，
   * 用户去点菜单里高亮的「极高」—— 函数立刻 return，不发请求、不改任何东西、连提示都没有，
   * 表现就是**「音质切换不了」**（这是 2026-10-17 用户报的那个 bug）。
   * 现在的行为：偏好相同但实际被压回 ⇒ 照样重发一次请求（相当于「重试」），
   * 平台权益恢复了就能拿到；拿不到就由下面的降级分支给出说明。 */
  if (want === state.quality && cur.url && cur.url.level === want) {
    return { ok: true, applied: want, actual: cur.url.level, br: cur.url.br || 0, note: '' };
  }

  let rows;
  try {
    rows = await api(urlPath(cur.song, want));
  } catch (e) {
    note('切换音质失败：' + e.message, true);
    return { ok: false, applied: state.quality, actual: (cur.url && cur.url.level) || '', note: '切换音质失败：' + e.message };
  }
  const item = (rows.items || []).find(r => String(r.id) === String(cur.song.id)) || (rows.items || [])[0];
  /* 目标档位取不到地址（无损常见：非会员/无该版权）——**保持原音质继续播**，
   * 不要把已经能听的歌弄停。偏好也不落盘，否则下次打开会「记住一个播不出来的档位」。 */
  if (!item || !item.playable) {
    const msg = levelLabel(want) + '下源站没有可播地址，已保持' + M.qualityOf(state.quality).label;
    note(msg, true);
    return { ok: false, applied: state.quality, actual: (cur.url && cur.url.level) || '', note: msg };
  }

  const at = audio.currentTime || 0;
  const wasPaused = audio.paused;
  rememberCeiling(cur.song, item.level, want);
  M.saveQuality(want);
  cur.url = item;
  audio.src = streamSrc(cur.song);
  restorePosition(at);
  if (!wasPaused) audio.play().catch(() => {});
  paint();
  paintProgress();
  const noted = item.level && item.level !== want ? levelMismatchText(item) : '';
  if (noted) note(noted, false);
  return { ok: true, applied: want, actual: item.level || '', note: noted };
}

/* 换 src 之后把播放位置放回去。
 * 只挂一个 `loadedmetadata` 是不够的：那一刻 duration 可能是 NaN（流式/缓存命中各浏览器不一致），
 * 光看一眼就放弃 → 用户听到的是「从头开始」。所以这里带有限次重试，且**只在位置不对时**才重设，
 * 免得把正常播放中的进度反复往回拽。 */
function restorePosition(seconds) {
  if (!(seconds > 0)) return;
  let tries = 0;
  const tick = () => {
    tries += 1;
    const ok = Math.abs((audio.currentTime || 0) - seconds) <= 0.4;
    if (!ok) {
      try { audio.currentTime = seconds; } catch { /* duration 还没就绪，下一轮再来 */ }
    }
    if (tries < 8 && Math.abs((audio.currentTime || 0) - seconds) > 0.4) setTimeout(tick, 140);
  };
  audio.addEventListener('loadedmetadata', tick, { once: true });
  tick();
}

function toggle() {
  if (!audio || !audio.src) return;
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

function close() {
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  state.current = null;
  note('');
  paint();
}

function step(dir) {
  const q = state.queue || [];
  if (!q.length) return;
  const curId = state.current && state.current.song && String(state.current.song.id);
  let i = q.findIndex(x => String(x.id) === curId);
  if (i < 0) i = 0;
  else i = Math.min(Math.max(i + dir, 0), q.length - 1);
  play(q[i], q);
}

function bind() {
  if (!cache()) return;
  el.toggle.addEventListener('click', toggle);
  el.close.addEventListener('click', close);
  el.seek.addEventListener('input', () => { seeking = true; });
  el.seek.addEventListener('change', () => {
    const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (dur) audio.currentTime = (Number(el.seek.value) / 1000) * dur;
    seeking = false;
  });
  audio.addEventListener('timeupdate', () => {
    paintProgress();
    /* 试听边界：片段本身就是 45s 文件，正常会自然 ended；这条兜底防
     * 「平台某天给了完整文件但依旧标了 trial」时越过边界继续播（那就是白嫖了会员权益）。 */
    const cur = state.current;
    const trial = cur && cur.url && cur.url.trial;
    if (trial && audio.currentTime >= trial.end - 0.2) {
      audio.pause();
      note('试听结束。完整版需登录会员账号后在源站收听。', false);
    }
  });
  audio.addEventListener('play', paint);
  audio.addEventListener('pause', paint);
  audio.addEventListener('ended', () => {
    const cur = state.current;
    if (cur && cur.url && cur.url.trial) note('试听结束。完整版需登录会员账号后在源站收听。', false);
    paint();
  });
  audio.addEventListener('error', () => {
    if (audio.src) note('音频加载失败：可能是网络或地址已过期，重新点播放可再取一次地址。', true);
  });
}

window.YRMusicPlayer = {
  play, toggle, close, step, paint, bind, setQuality, levelLabel, streamSrc,
  note, ceilingOf,
};
})();
