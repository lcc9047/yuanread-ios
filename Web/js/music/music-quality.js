/* 源阅 · 音质切换（播放器页右上角那枚「极高」胶囊）
 *
 * 这一块只做三件事：显示当前**偏好**档位、列出可选档位、把选择交给播放器。
 * 取流、换 src、回填播放位置全部在 music-player.js —— 队列指针和 audio 只有一份，
 * 这里再实现一次就会「切完音质从头播」或「两处各自记一个档位」。
 *
 * 🔴 **偏好 ≠ 实际**：非会员请求无损时平台会静默压回 standard，
 *    所以菜单底部固定显示「实际：X · Nkbps」，胶囊在该情况下变色并在 title 里说明。
 *    不这么标，用户会以为切换按钮坏了 —— 这是本功能最容易被当成 bug 的地方。
 */
(function () {
'use strict';

const M = window.YRMusic;
if (!M) return;
const { state, QUALITIES, qualityOf, normQuality } = M;

const el = {};
let opened = false;

function $(id) { return document.getElementById(id); }

function cache() {
  el.pill = $('m-np-quality');
  el.menu = $('m-q-menu');
  el.list = $('m-q-list');
  el.actual = $('m-q-actual');
  return !!(el.pill && el.menu && el.list);
}

/* 当前**实际**音质的可读描述（来自 songUrl 的返回值，不是用户的选择）。 */
function actualInfo() {
  const u = (state.current && state.current.url) || null;
  const lv = (u && u.level) || '';
  if (!lv) return { id: '', label: '', text: '' };
  const br = (u && u.br) || 0;
  const label = levelText(lv);
  const kbps = br ? Math.round(br / 1000) + 'kbps' : '';
  return { id: lv, label, text: label + (kbps ? ' · ' + kbps : '') };
}

function levelText(level) {
  const hit = QUALITIES.find(x => x.id === level);
  return hit ? hit.label : String(level || '');
}

/* 这首歌源站最高给到哪一档（由播放器在每次取流后记下）。查不到返回 -1 = 没有信息。 */
function ceilingIdx(song) {
  const pl = window.YRMusicPlayer;
  const ceil = (pl && typeof pl.ceilingOf === 'function') ? pl.ceilingOf(song) : '';
  return QUALITIES.findIndex(x => x.id === ceil);
}

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[x]));
}

/* 当前平台是否支持选音质。服务端名册里 `qualities:false` 表示「只有单一档位」
 * （QQ / 酷狗只给 128k 直链）。找不到这个字段时按支持处理 —— 那是旧服务端，
 * 而旧服务端只有网易云。 */
/* 能不能选音质看的是**正在播的那首**属于哪个平台，不是「当前选中平台」
 * —— 三家聚合之后已经没有「当前平台」这个概念了。
 * 还没在播时按支持处理（默认档位对网易云成立，对别家只是多一个入口）。 */
function qualitySupported() {
  const cur = state.current && state.current.song;
  const pid = cur && cur.provider;
  if (!pid) return true;
  const pr = (state.providers || []).find(x => x.id === pid);
  return !pr || pr.qualities !== false;
}

function paint() {
  if (!cache()) return;
  if (!qualitySupported()) {
    /* 不支持就别显示：留一个「极高」而实际永远是标准，等于骗人。
     * 顺手把已展开的菜单收起来（切平台后菜单还开着会指向不存在的档位）。 */
    el.pill.hidden = true;
    if (opened) { opened = false; el.menu.hidden = true; }
    return;
  }
  el.pill.hidden = false;
  const want = qualityOf(state.quality);
  const act = actualInfo();
  const downgraded = !!act.id && act.id !== want.id;

  /* 胶囊文案平时就是「当前偏好」；**降级时写成 `极高→标准`**。
   * 早先只靠变红提示，实测太隐晦（红色小字在模糊封面上几乎看不出来），
   * 而把胶囊直接改成「标准」又会让人以为选择没保存 —— 两个都摆在上面才没有歧义。 */
  el.pill.textContent = downgraded ? (want.label + '→' + act.label) : want.label;
  el.pill.classList.toggle('downgraded', downgraded);
  el.pill.setAttribute('aria-expanded', opened ? 'true' : 'false');
  el.pill.title = downgraded
    ? '请求' + want.label + '，源站只给到 ' + act.text
    : '音质：' + want.label + (act.text ? '（正在播 ' + act.text + '）' : '');

  if (!opened) return;
  const curSong = state.current && state.current.song;
  const ci = ceilingIdx(curSong);
  el.list.innerHTML = QUALITIES.map((q, qi) => {
    const on = q.id === want.id;
    const live = q.id === act.id;
    /* 超过源站上限的档位：点了也只会被压回，提前标出来，省掉一轮「点了没变化」。 */
    const capped = ci >= 0 && qi > ci;
    return '<button type="button" role="menuitemradio" aria-checked="' + (on ? 'true' : 'false') +
      '" class="m-q-item' + (on ? ' active' : '') + (capped ? ' capped' : '') + '" data-q="' + esc(q.id) + '">' +
      '<span class="m-q-name">' + esc(q.label) +
        (live ? '<em class="m-q-live">正在播</em>' : '') +
        /* 徽标必须用**独立 class**：和「正在播」共用 .m-q-live 时，任何「找 .m-q-live」的
         * 代码（测试、以及将来可能的高亮逻辑）都会把两种语义混成一种。 */
        (capped ? '<em class="m-q-cap">源站最高</em>' : '') +
      '</span>' +
      '<span class="m-q-hint">' + esc(q.hint) + '</span>' +
      '</button>';
  }).join('');
  if (el.actual) {
    el.actual.textContent = act.text
      ? '实际：' + act.text + (downgraded ? ' · 源站限制' : '')
      : '还没有在播的歌曲';
    el.actual.classList.toggle('bad', downgraded);
  }
}

function setOpen(v) {
  if (!cache()) return;
  opened = !!v;
  el.menu.hidden = !opened;
  paint();
}

/* 选档位：交给播放器去换流（它会保住播放位置），这里只负责收起面板与刷新显示。
 * 失败/降级的文案由播放器统一写到播放条下方，避免两个地方各说一套。 */
async function pick(id) {
  const want = normQuality(id);
  setOpen(false);
  const pl = window.YRMusicPlayer;
  if (!pl || typeof pl.setQuality !== 'function') { M.saveQuality(want); paint(); return; }
  /* 🔴 **不因为「已知够不到」就拦住请求。**
   * 上一版在这里直接 return 只给一句说明，结果这一档永远切不了 ——
   * 而平台权益是会变的（2026-10-17 同一天里同一首曲目就从「只给 45 秒」变成「整首」）。
   * 「源站最高」徽标只做**提示**：告诉用户可能拿不到，但路必须留着，
   * 点了真的去请求，成功就能升上去，失败则由播放器给出具体原因。 */
  const r = await pl.setQuality(want);
  /* 点到了一个「本来就在这一档」的选项时也要有反馈：不提示的话，用户会以为点了没反应
   * （这正是「切换不了」这个印象的另一半来源 —— 偏好与实际一致时确实没有可见变化）。 */
  if (r && r.ok && !r.note && r.actual === want && typeof pl.note === 'function') {
    pl.note('当前已经是' + M.qualityOf(want).label + (r.br ? ' · ' + Math.round(r.br / 1000) + 'kbps' : ''), false);
  }
  paint();
}

function bind() {
  if (!cache()) return;
  el.pill.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setOpen(!opened);
  });
  el.menu.addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-q]');
    if (t) { ev.stopPropagation(); pick(t.dataset.q); return; }
    if (!ev.target.closest('#m-q-menu')) return;
    ev.stopPropagation(); // 点在面板空白处不要把面板关掉
  });
  document.addEventListener('click', (ev) => {
    if (!opened) return;
    if (el.menu.contains(ev.target) || el.pill.contains(ev.target)) return;
    setOpen(false);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && opened) setOpen(false);
  });
  /* 播放器收起 / 换歌 / 开始播放都会广播一次：面板不在时也要把胶囊刷新，
   * 否则「播了无损曲但其实被降级」这件事要等用户再点开面板才看得到。 */
  document.addEventListener('yr-music-changed', () => {
    if (opened && !state.current) setOpen(false);
    paint();
  });
  paint();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();

Object.defineProperty(window, 'YRQuality', {
  configurable: true, enumerable: true,
  get: () => ({ paint, setOpen, isOpen: () => opened, actualInfo, pick }),
});
})();
