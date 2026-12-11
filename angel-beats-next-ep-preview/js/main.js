import { buildTimeline, blockRectAt, placeBlocks } from './timeline.js';
import { STAGE_W, STAGE_H } from './layout.js';
import { Renderer, makeMeasure, fontSpec } from './renderer.js';
import { AudioStore, renderMix, bgmWindow, SAMPLE_RATE } from './audio.js';
import { exportMp4, exportRealtime, canUseWebCodecs } from './export.js';

const DEFAULT_SETTINGS = {
  seriesLabel: '[Series Title]', openText: '次回予告', openDur: 1.45, openAudio: null,
  episodeLabel: '[EPISODE.01]', subtitle: 'First Step', endDur: 3.2, endAudio: null,
  bgm: null, bgmVolume: 0.6, voiceVolume: 1, duck: 1, bgmOffset: 0, bgmLength: 30, bgmFadeDur: 1.8, bgmFadeOffset: -2.0, bgmLoop: false,
  zoomSpeed: 0.33, keep: 3, charTime: 0.11, seed: 1, font: 'noto',
  bg: '#ebebeb', fg: '#111111', showCut: true, lastStatic: true,
  res: '1080', fps: '30',
};

const SAMPLE_LINES = [
  '{{決行}}',
  '今夜、/{屋上}/で待ってる。',
  '{走れ！}',
  'まさか…/本気で/言ってるのか？',
  'うわぁぁぁぁぁっ！',
  '最後まで/{やり遂げる}/そう決めたんだ。',
  'ねえ、/{約束}/覚えてる？',
  'だから、/もう一度だけ/{信じてみる}',
  'それでも私は、ここにいるよ。',
];

// 動画の長さの上限（秒）
export const MAX_DURATION = 30;

const newLine = (text = '') => ({
  id: Math.random().toString(36).slice(2, 10),
  text, size: 'auto', dir: 'auto', track: 'auto', align: 'auto', cut: '', gap: 0, dur: '', audio: null, pos: null,
});

const defaultProject = () => ({ version: 1, settings: { ...DEFAULT_SETTINGS }, lines: SAMPLE_LINES.map(t => newLine(t)) });

// ---------- 状態 ----------
let prj = loadLocal() || defaultProject();
const store = new AudioStore();
const renderer = new Renderer();
let measure = null, measureKey = '';
let tl = null;
// mix は tlVersion のタイムラインから作った音声。編集のたびに tlVersion が進む
let mix = null, mixVersion = -1, mixPromise = null, tlVersion = 0;
let curT = 0;
let playing = null; // {ctx, src, t0, raf}
let activeLine = null;

const $ = s => document.querySelector(s);
const stage = $('#stage');
const sctx = stage.getContext('2d');
const seek = $('#seek');
const linesEl = $('#lines');

// ---------- 保存 ----------
// 古い保存データの変換（「最後のセリフの何秒前」→「開始からのずれ」）
function migrateSettings(raw = {}) {
  const s = { ...raw };
  if (s.bgmFadeOffset === undefined && s.bgmFadeLead !== undefined && s.bgmFadeLead !== '') s.bgmFadeOffset = -Number(s.bgmFadeLead);
  delete s.bgmFadeLead;
  delete s.bgmGap;
  return s;
}
function loadLocal() {
  try {
    const raw = localStorage.getItem('jikai-yokoku-project');
    if (!raw) return null;
    const p = JSON.parse(raw);
    p.settings = { ...DEFAULT_SETTINGS, ...migrateSettings(p.settings), openAudio: null, endAudio: null, bgm: null };
    p.lines = (p.lines || []).map(l => ({ ...newLine(), ...l, audio: null }));
    return p;
  } catch (e) { return null; }
}
let saveTimer = 0;
function saveNow() {
  clearTimeout(saveTimer);
  try { localStorage.setItem('jikai-yokoku-project', JSON.stringify(prj)); } catch (e) { /* 保存できない環境 */ }
}
function saveLocal() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}
window.addEventListener('pagehide', saveNow);

// BGMはブラウザ内（IndexedDB）に記憶して、次回も自動で読み込む
const idb = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('jikai-yokoku', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('audio');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('audio', mode);
      const req = fn(tx.objectStore('audio'));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    });
  },
  put(key, val) { return this.run('readwrite', st => st.put(val, key)).catch(() => {}); },
  get(key) { return this.run('readonly', st => st.get(key)).catch(() => null); },
  del(key) { return this.run('readwrite', st => st.delete(key)).catch(() => {}); },
};
function rememberBgm(id) {
  const a = store.get(id);
  if (a) idb.put('bgm', { name: a.name, type: a.type, bytes: a.bytes });
  else idb.del('bgm');
}
async function restoreBgm() {
  if (prj.settings.bgm && store.get(prj.settings.bgm)) return;
  const saved = await idb.get('bgm');
  if (!saved || !saved.bytes) return;
  try {
    prj.settings.bgm = await store.addBytes(saved.name, saved.type, saved.bytes);
    bindSettingSlots();
    rebuild();
  } catch (e) { /* 読めなければ無視 */ }
}

// ---------- フォント ----------
function allText() {
  const s = prj.settings;
  return [s.openText, s.subtitle, s.seriesLabel, s.episodeLabel, '[c 0123456789]', ...prj.lines.map(l => l.text)].join('');
}
async function ensureFonts() {
  const spec = fontSpec(prj.settings);
  const text = allText() || 'あ';
  const loads = [
    document.fonts.load(`${spec.weight} 64px ${spec.jpFamily}`, text),
    document.fonts.load(`${spec.weight - 100} 64px ${spec.jpFamily}`, text),
    document.fonts.load(`${spec.weight + 100} 64px ${spec.jpFamily}`, text),
    document.fonts.load(`400 64px ${spec.latinFamily}`, text),
    document.fonts.load(`${spec.latinWeight} 64px ${spec.latinFamily}`, text),
  ];
  try { await Promise.all(loads); } catch (e) { /* フォールバックで続行 */ }
  measureKey = '';
}
let fontTimer = 0;
function ensureFontsSoon() {
  clearTimeout(fontTimer);
  fontTimer = setTimeout(async () => { await ensureFonts(); rebuild(); }, 350);
}

// ---------- 再構築 ----------
function rebuild() {
  const key = prj.settings.font + '|' + document.fonts.size;
  if (!measure || key !== measureKey) { measure = makeMeasure(prj.settings); measureKey = key; }
  tl = buildTimeline(prj, id => store.duration(id), measure);
  renderer.invalidate();
  tlVersion++;
  if (playing) resyncSoon();
  curT = Math.min(curT, tl.duration);
  updateTimeUI();
  draw();
  updateLineMeta();
  updateLimits();
  saveLocal();
}

function updateLimits() {
  const over = tl.duration > MAX_DURATION + 1e-6;
  $('#timeLabel').classList.toggle('over', over);
  $('#btnExport').disabled = over || exporting;
  $('#limitInfo').textContent = over
    ? `動画が上限の${MAX_DURATION}秒を超えています（${fmt(tl.duration)}秒）。セリフを減らすか、表示秒数・間隔・カードの秒数を短くしてください。`
    : `動画の長さ ${fmt(tl.duration)}秒（上限 ${MAX_DURATION}秒）`;
  $('#limitInfo').classList.toggle('warn', over);
  const bgm = store.get(prj.settings.bgm);
  const info = $('#bgmInfo');
  if (!bgm) { info.textContent = 'BGM未設定'; return; }
  const w = bgmWindow(prj.settings, tl, bgm.buffer.duration);
  const end = Math.min(w.offset + w.length, bgm.buffer.duration);
  const last = tl.blocks[tl.blocks.length - 1];
  const head = `曲の ${fmt(w.offset)}〜${fmt(end)}秒を使用。動画の ${fmt(w.fadeStart)}秒からフェードアウトを始め、${fmt(w.fadeEnd)}秒で無音になります。`
    + (tl.bgmFade.shifted ? '（指定の位置だと動画の終わりまでに消えきらないため、前倒ししています）' : '');
  if (!last) { info.textContent = head; return; }
  info.textContent = head + (w.fadeEnd > last.start + 0.005
    ? `最後のセリフ（${fmt(last.start)}秒〜）の間もBGMが流れます。`
    : `最後のセリフ（${fmt(last.start)}秒〜）の時点では止まっています。`);
}
let rebuildTimer = 0;
function rebuildSoon() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuild, 60); }

function draw() {
  renderer.draw(sctx, curT, tl, prj.settings, { highlight: playing ? -1 : (dragState ? dragState.b.index : -1) });
}

function fmt(t) { return t.toFixed(2); }
function updateTimeUI() {
  if (!tl) return;
  seek.value = String(Math.round((curT / Math.max(0.01, tl.duration)) * 1000));
  $('#timeLabel').textContent = `${fmt(curT)} / ${fmt(tl.duration)}`;
}

// ---------- 再生 ----------
// いまのタイムラインに合った音声を返す（作成中に編集されたら作り直す）
async function getMix() {
  for (;;) {
    if (mixVersion === tlVersion) return mix;
    const v = tlVersion;
    if (!mixPromise || mixPromise.v !== v) {
      const pr = renderMix(prj, tl, store);
      pr.v = v;
      mixPromise = pr;
    }
    const m = await mixPromise;
    if (v === tlVersion) { mix = m; mixVersion = v; mixPromise = null; return m; }
  }
}

// 再生中に編集されたら、音声を新しいタイムラインで鳴らし直す
let resyncTimer = 0;
function resyncSoon() {
  clearTimeout(resyncTimer);
  resyncTimer = setTimeout(() => {
    if (!playing) return;
    stop();
    play();
  }, 150);
}

// 再生開始の準備中に止められたり、二重に開始されたりしないための番号
let playToken = 0, starting = false;
async function play() {
  if (playing || starting) return;
  starting = true;
  const token = ++playToken;
  if (curT >= tl.duration - 0.02) curT = 0;
  const AC = window.AudioContext || window.webkitAudioContext;
  const actx = new AC({ sampleRate: SAMPLE_RATE });
  const m = await getMix();
  await actx.resume();
  if (token !== playToken) { actx.close(); return; }
  starting = false;
  let src = null;
  const start = actx.currentTime + 0.05;
  if (m) {
    src = actx.createBufferSource();
    src.buffer = m;
    src.connect(actx.destination);
    src.start(start, curT);
  }
  playing = { actx, src, t0: start - curT };
  $('#btnPlay').textContent = '❚❚';
  const loop = () => {
    if (!playing) return;
    curT = Math.max(0, playing.actx.currentTime - playing.t0);
    if (curT >= tl.duration) { curT = tl.duration; stop(); updateTimeUI(); draw(); return; }
    draw();
    updateTimeUI();
    playing.raf = requestAnimationFrame(loop);
  };
  loop();
}
function stop() {
  playToken++;
  starting = false;
  if (!playing) return;
  cancelAnimationFrame(playing.raf);
  try { playing.src && playing.src.stop(); } catch (e) { /* */ }
  playing.actx.close();
  playing = null;
  $('#btnPlay').textContent = '▶';
  draw();
}
$('#btnPlay').addEventListener('click', () => (playing ? stop() : play()));
seek.addEventListener('input', () => {
  const wasPlaying = !!playing;
  stop();
  curT = (seek.value / 1000) * tl.duration;
  updateTimeUI();
  draw();
  if (wasPlaying) play();
});
// Spaceキーで再生／一時停止。文字を入力している欄にいるときだけは効かない
const NON_TEXT_INPUTS = ['range', 'checkbox', 'radio', 'button', 'color', 'file', 'submit', 'reset'];
function isTyping(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && !NON_TEXT_INPUTS.includes(el.type);
}
document.addEventListener('keydown', e => {
  if (e.code !== 'Space' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (isTyping(document.activeElement)) return;
  e.preventDefault(); // ボタンやチェックボックスが同時に押されないように
  if (e.repeat) return;
  playing ? stop() : play();
});
// 選択欄は選び終えたらフォーカスを外し、続けてSpaceで再生できるようにする
document.addEventListener('change', e => {
  if (e.target.tagName === 'SELECT') e.target.blur();
});
document.addEventListener('keyup', e => {
  if (e.code === 'Space' && !isTyping(document.activeElement)) e.preventDefault();
});

// ---------- プレビュー上のドラッグ ----------
let dragState = null;
function stagePoint(e) {
  const r = stage.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * STAGE_W, y: ((e.clientY - r.top) / r.height) * STAGE_H };
}
function hitBlock(p) {
  if (!tl || curT < tl.open.end || curT >= tl.endCard.start) return null;
  for (let i = tl.blocks.length - 1; i >= 0; i--) {
    const b = tl.blocks[i];
    if (curT < b.start || curT >= b.fadeEnd) continue;
    const r = blockRectAt(tl, b, curT);
    if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return b;
  }
  return null;
}
stage.addEventListener('pointerdown', e => {
  if (playing) return;
  const p = stagePoint(e);
  const b = hitBlock(p);
  if (!b) return;
  stage.setPointerCapture(e.pointerId);
  dragState = { b, p0: p, ax: b.ax, ay: b.ay, r: blockRectAt(tl, b, curT).r, lineId: b.line.id };
  stage.classList.add('dragging');
  focusLine(b.line.id);
  draw();
});
stage.addEventListener('pointermove', e => {
  const p = stagePoint(e);
  if (!dragState) {
    stage.classList.toggle('can-drag', !playing && !!hitBlock(p));
    return;
  }
  const d = dragState;
  const ax = d.ax + (p.x - d.p0.x) / d.r;
  const ay = d.ay + (p.y - d.p0.y) / d.r;
  const line = prj.lines.find(l => l.id === d.lineId);
  line.pos = { x: ax / STAGE_W, y: ay / STAGE_H };
  placeBlocks(tl, prj.settings.seed);
  renderer.invalidate();
  d.b = tl.blocks.find(b => b.line.id === d.lineId);
  draw();
});
const endDrag = () => {
  if (!dragState) return;
  dragState = null;
  stage.classList.remove('dragging');
  rebuild();
};
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);

// ---------- 全体設定 ----------
// スライダー横の数値表示
function formatOut(k, value) {
  const v = Number(value);
  if (k === 'bgmFadeOffset') {
    if (Math.abs(v) < 0.05) return '開始と同時';
    return v < 0 ? `${(-v).toFixed(2)}秒前` : `${v.toFixed(2)}秒後`;
  }
  return v.toFixed(2);
}
function bindSettings() {
  document.querySelectorAll('[data-setting]').forEach(el => {
    const k = el.dataset.setting;
    const v = prj.settings[k];
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
    const out = document.querySelector(`[data-out="${k}"]`);
    if (out) out.textContent = formatOut(k, el.value);
  });
}
document.querySelectorAll('[data-setting]').forEach(el => {
  const k = el.dataset.setting;
  const handler = () => {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.type === 'number' || el.type === 'range') v = el.value === '' ? '' : Number(el.value);
    prj.settings[k] = v;
    const out = document.querySelector(`[data-out="${k}"]`);
    if (out) out.textContent = formatOut(k, el.value);
    if (k === 'font' || k === 'openText' || k === 'subtitle') ensureFontsSoon();
    if (k === 'res' || k === 'fps') { saveLocal(); return; }
    rebuildSoon();
  };
  el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'color' ? 'change' : 'input', handler);
});
$('#btnShuffle').addEventListener('click', () => {
  prj.settings.seed = (Number(prj.settings.seed) || 0) + 1;
  bindSettings();
  rebuild();
});
$('#fileFont').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const face = new FontFace('PreviewUserFont', await f.arrayBuffer());
    await face.load();
    document.fonts.add(face);
    prj.settings.font = 'user';
    bindSettings();
    measureKey = '';
    rebuild();
    setStatus(`フォント「${f.name}」を読み込みました（保存ファイルには含まれません）`);
  } catch (err) {
    setStatus('フォントを読み込めませんでした: ' + err.message);
  }
});

// ---------- 音声スロット ----------
function audioSlot(container, getId, setId) {
  let body = container.querySelector('.slot-body');
  if (!body) {
    body = document.createElement('div');
    body.className = 'slot-body';
    container.appendChild(body);
  }
  const render = () => {
    body.innerHTML = '';
    const id = getId();
    const a = store.get(id);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,.wav,.mp3,.m4a,.ogg';
    input.hidden = true;
    input.addEventListener('change', async () => {
      const f = input.files[0];
      if (!f) return;
      try {
        const nid = await store.addFile(f);
        setId(nid);
        render();
        rebuild();
      } catch (err) {
        setStatus(`「${f.name}」を読み込めませんでした（wav / mp3 などを指定してください）`);
      }
    });
    const pickBtn = document.createElement('button');
    pickBtn.className = 'ghost small';
    pickBtn.textContent = a ? '差し替え' : 'ファイルを選択';
    pickBtn.addEventListener('click', () => input.click());
    body.append(input);
    if (a) {
      const name = document.createElement('span');
      name.className = 'slot-name';
      name.title = a.name;
      name.textContent = `${a.name}（${a.buffer.duration.toFixed(2)}秒）`;
      const playBtn = document.createElement('button');
      playBtn.className = 'ghost small';
      playBtn.textContent = '試聴';
      playBtn.addEventListener('click', () => previewSound(a.buffer));
      const del = document.createElement('button');
      del.className = 'ghost small danger';
      del.textContent = '外す';
      del.addEventListener('click', () => { setId(null); render(); rebuild(); });
      body.append(name, playBtn, pickBtn, del);
    } else {
      body.append(pickBtn);
    }
  };
  render();
  return render;
}
let soundCtx = null, soundSrc = null;
function previewSound(buffer) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!soundCtx) soundCtx = new AC();
  try { soundSrc && soundSrc.stop(); } catch (e) { /* */ }
  soundSrc = soundCtx.createBufferSource();
  soundSrc.buffer = buffer;
  soundSrc.connect(soundCtx.destination);
  soundCtx.resume();
  soundSrc.start();
}
const settingSlots = [];
function bindSettingSlots() {
  settingSlots.length = 0;
  document.querySelectorAll('[data-audio-setting]').forEach(el => {
    const k = el.dataset.audioSetting;
    settingSlots.push(audioSlot(el, () => prj.settings[k], id => {
      prj.settings[k] = id;
      if (k === 'bgm') rememberBgm(id);
    }));
  });
}

// ---------- セリフ一覧 ----------
function renderLines() {
  linesEl.innerHTML = '';
  const tpl = $('#tplLine');
  prj.lines.forEach((line, i) => {
    const li = tpl.content.firstElementChild.cloneNode(true);
    li.dataset.id = line.id;
    li.querySelector('.num').textContent = String(i + 1).padStart(2, '0');
    const bind = (sel, key, evt = 'input', conv = v => v) => {
      const el = li.querySelector(sel);
      el.value = line[key] ?? '';
      el.addEventListener(evt, () => {
        line[key] = conv(el.value);
        if (key === 'text') ensureFontsSoon();
        rebuildSoon();
      });
    };
    bind('.f-text', 'text');
    bind('.f-size', 'size', 'change');
    bind('.f-dir', 'dir', 'change');
    bind('.f-track', 'track', 'change');
    bind('.f-align', 'align', 'change');
    bind('.f-cut', 'cut');
    bind('.f-gap', 'gap', 'input', v => (v === '' ? 0 : Number(v)));
    bind('.f-dur', 'dur', 'input', v => (v === '' ? '' : Number(v)));
    audioSlot(li.querySelector('.line-audio'), () => line.audio, id => { line.audio = id; });
    li.querySelector('.a-auto').addEventListener('click', () => { line.pos = null; rebuild(); });
    li.querySelector('.a-jump').addEventListener('click', () => {
      const b = tl.blocks.find(b => b.line.id === line.id);
      if (!b) return;
      stop();
      curT = Math.max(0, b.start - 0.3);
      updateTimeUI();
      draw();
      play();
    });
    li.querySelector('.a-up').addEventListener('click', () => moveLine(i, -1));
    li.querySelector('.a-down').addEventListener('click', () => moveLine(i, 1));
    li.querySelector('.a-dup').addEventListener('click', () => {
      const copy = { ...line, id: newLine().id, pos: null };
      prj.lines.splice(i + 1, 0, copy);
      renderLines(); rebuild();
    });
    li.querySelector('.a-del').addEventListener('click', () => {
      prj.lines.splice(i, 1);
      renderLines(); rebuild();
    });
    li.addEventListener('focusin', () => setActive(line.id));
    linesEl.appendChild(li);
  });
  $('#lineCount').textContent = `${prj.lines.length}件`;
}
function moveLine(i, d) {
  const j = i + d;
  if (j < 0 || j >= prj.lines.length) return;
  const [l] = prj.lines.splice(i, 1);
  prj.lines.splice(j, 0, l);
  renderLines();
  rebuild();
}
function setActive(id) {
  activeLine = id;
  linesEl.querySelectorAll('.line').forEach(li => li.classList.toggle('active', li.dataset.id === id));
}
function focusLine(id) {
  setActive(id);
  const li = linesEl.querySelector(`[data-id="${id}"]`);
  if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function updateLineMeta() {
  if (!tl) return;
  linesEl.querySelectorAll('.line').forEach(li => {
    const line = prj.lines.find(l => l.id === li.dataset.id);
    const b = tl.blocks.find(b => b.line.id === li.dataset.id);
    const info = li.querySelector('.pos-info');
    const auto = li.querySelector('.a-auto');
    auto.hidden = !line || !line.pos;
    if (!b) { info.textContent = '（空のため表示されません）'; return; }
    const st = b.style;
    const sizeName = { S: '小', M: '中', L: '大', XL: '特大' }[st.size];
    const dirName = st.dir === 'v' ? '縦' : '横';
    info.textContent = `${fmt(b.start)}秒〜 ${sizeName}・${dirName}・[c ${b.cut}]${line.pos ? '・位置手動' : ''}`;
  });
}
$('#btnAdd').addEventListener('click', () => {
  prj.lines.push(newLine(''));
  renderLines();
  rebuild();
  const last = linesEl.lastElementChild;
  if (last) { last.scrollIntoView({ block: 'center' }); last.querySelector('.f-text').focus(); }
});

// ---------- 書き出し ----------
let cancelExport = false;
function setStatus(msg) { $('#exportStatus').textContent = msg; }
$('#btnCancel').addEventListener('click', () => { cancelExport = true; });
let exporting = false;
$('#btnExport').addEventListener('click', async () => {
  if (tl.duration > MAX_DURATION + 1e-6) { updateLimits(); return; }
  stop();
  exporting = true;
  const btn = $('#btnExport');
  btn.disabled = true;
  cancelExport = false;
  const prog = document.querySelector('.progress');
  prog.hidden = false;
  const bar = prog.querySelector('.bar');
  const onProgress = p => bar.style.setProperty('--p', `${(p * 100).toFixed(1)}%`);
  onProgress(0);
  try {
    setStatus('フォントと音声を準備しています…');
    await ensureFonts();
    rebuild();
    const m = await getMix();
    const res = Number(prj.settings.res) === 720 ? [1280, 720] : [1920, 1080];
    const fps = Number(prj.settings.fps) || 30;
    const exportRenderer = new Renderer();
    const args = {
      width: res[0], height: res[1], fps, duration: tl.duration, mix: m, onProgress,
      drawFrame: (ctx, t) => exportRenderer.draw(ctx, t, tl, prj.settings),
      isCancelled: () => cancelExport,
    };
    let blob, ext;
    let fellBack = false;
    if (canUseWebCodecs()) {
      try {
        setStatus('MP4に書き出しています…');
        blob = await exportMp4(args);
        ext = 'mp4';
      } catch (err) {
        if (err.message === 'cancelled') throw err;
        console.warn(err);
        fellBack = true;
      }
    } else fellBack = true;
    if (!blob) {
      setStatus(`${fellBack && canUseWebCodecs() ? '高速書き出しに失敗したため、' : ''}実時間で録画しています（${fmt(tl.duration)}秒かかります）…`);
      blob = await exportRealtime(args);
      ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const name = (prj.settings.subtitle || 'preview').replace(/[\\/:*?"<>|]+/g, '').trim() || 'preview';
    a.href = url;
    a.download = `次回予告_${name}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setStatus(`書き出し完了：${a.download}（${(blob.size / 1048576).toFixed(1)}MB）`);
  } catch (err) {
    setStatus(err.message === 'cancelled' ? '書き出しを中止しました' : '書き出しに失敗しました: ' + err.message);
  } finally {
    exporting = false;
    prog.hidden = true;
    updateLimits();
  }
});

// ---------- プロジェクト保存・読み込み ----------
function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}
$('#btnSave').addEventListener('click', () => {
  const withAudio = $('#saveAudio').checked;
  const data = JSON.parse(JSON.stringify(prj));
  const ids = new Set([prj.settings.openAudio, prj.settings.endAudio, prj.settings.bgm, ...prj.lines.map(l => l.audio)].filter(Boolean));
  if (withAudio) {
    data.audio = {};
    for (const id of ids) {
      const a = store.get(id);
      if (a) data.audio[id] = { name: a.name, type: a.type, data: toB64(a.bytes) };
    }
  }
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `次回予告_${(prj.settings.subtitle || 'project').replace(/[\\/:*?"<>|]+/g, '')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});
$('#btnLoad').addEventListener('click', () => $('#fileProject').click());
$('#fileProject').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const audio = data.audio || {};
    for (const [id, a] of Object.entries(audio)) {
      try { await store.addBytes(a.name, a.type, fromB64(a.data), id); } catch (err) { /* 壊れた音声は無視 */ }
    }
    const keep = id => (id && store.get(id) ? id : null);
    prj = {
      version: 1,
      settings: { ...DEFAULT_SETTINGS, ...migrateSettings(data.settings) },
      lines: (data.lines || []).map(l => ({ ...newLine(), ...l, audio: keep(l.audio) })),
    };
    prj.settings.openAudio = keep(prj.settings.openAudio);
    prj.settings.endAudio = keep(prj.settings.endAudio);
    prj.settings.bgm = keep(prj.settings.bgm);
    if (prj.settings.bgm) rememberBgm(prj.settings.bgm);
    initUI();
    await ensureFonts();
    rebuild();
    setStatus(`「${f.name}」を読み込みました`);
  } catch (err) {
    setStatus('プロジェクトを読み込めませんでした: ' + err.message);
  }
});
$('#btnNew').addEventListener('click', () => {
  if (!confirmNew()) return;
  prj = { version: 1, settings: { ...DEFAULT_SETTINGS }, lines: [newLine('')] };
  initUI();
  rebuild();
  restoreBgm();
});
function confirmNew() {
  // ブラウザのダイアログは使わず、ボタンの2度押しで確定
  const btn = $('#btnNew');
  if (btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = '新規'; return true; }
  btn.dataset.armed = '1';
  btn.textContent = 'もう一度押すと全消去';
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = '新規'; }, 2500);
  return false;
}

// ---------- 起動 ----------
function initUI() {
  bindSettings();
  bindSettingSlots();
  renderLines();
}
initUI();
rebuild();
ensureFonts().then(rebuild);
restoreBgm();

// テスト・デバッグ用
window.__app = {
  get prj() { return prj; },
  set prj(p) { prj = p; initUI(); rebuild(); },
  get tl() { return tl; },
  store, renderer, rebuild, ensureFonts, MAX_DURATION,
  get playingBuffer() { return playing && playing.src ? playing.src.buffer : null; },
  frame(t, w = 1920, h = 1080) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    new Renderer().draw(c.getContext('2d'), t, tl, prj.settings);
    return c.toDataURL('image/jpeg', 0.9);
  },
  newLine,
};
