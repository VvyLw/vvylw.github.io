// 音声の読み込みとミックス
export const SAMPLE_RATE = 48000;

let decodeCtx = null;
function getDecodeCtx() {
  if (!decodeCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    decodeCtx = new AC({ sampleRate: SAMPLE_RATE });
  }
  return decodeCtx;
}

// store: Map<id, {name, type, bytes:ArrayBuffer, buffer:AudioBuffer}>
export class AudioStore {
  constructor() { this.map = new Map(); this.seq = 0; }

  async addBytes(name, type, bytes, id) {
    const copy = bytes.slice(0);
    const buffer = await new Promise((res, rej) => {
      const p = getDecodeCtx().decodeAudioData(copy, res, rej);
      if (p && p.then) p.then(res, rej);
    });
    id = id || `a${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    this.map.set(id, { name, type, bytes, buffer });
    return id;
  }

  async addFile(file) {
    const bytes = await file.arrayBuffer();
    return this.addBytes(file.name, file.type, bytes);
  }

  get(id) { return id ? this.map.get(id) : undefined; }
  duration(id) { const a = this.get(id); return a ? a.buffer.duration : 0; }
  remove(id) { this.map.delete(id); }
}

// 全音声を1本にミックス（音声が一つもなければ null）
export async function renderMix(prj, tl, store) {
  const s = prj.settings;
  const items = [];
  if (s.openAudio && store.get(s.openAudio)) items.push({ id: s.openAudio, at: 0.05 });
  for (const b of tl.blocks) if (b.line.audio && store.get(b.line.audio)) items.push({ id: b.line.audio, at: b.start });
  if (s.endAudio && store.get(s.endAudio)) items.push({ id: s.endAudio, at: tl.endCard.start + 0.05 });
  const bgm = s.bgm && store.get(s.bgm);
  if (!items.length && !bgm) return null;

  const len = Math.max(1, Math.ceil(tl.duration * SAMPLE_RATE));
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(2, len, SAMPLE_RATE);

  const voiceBus = ctx.createGain();
  voiceBus.gain.value = +s.voiceVolume || 1;
  voiceBus.connect(ctx.destination);
  for (const it of items) {
    const src = ctx.createBufferSource();
    src.buffer = store.get(it.id).buffer;
    src.connect(voiceBus);
    src.start(Math.max(0, it.at));
  }

  if (bgm) {
    const w = bgmWindow(s, tl, bgm.buffer.duration);
    const src = ctx.createBufferSource();
    src.buffer = bgm.buffer;
    if (s.bgmLoop) {
      src.loop = true;
      src.loopStart = w.offset;
      src.loopEnd = Math.min(bgm.buffer.duration, w.offset + w.length);
    }
    const duck = ctx.createGain();
    const fade = ctx.createGain();
    const vol = isNaN(+s.bgmVolume) ? 0.6 : +s.bgmVolume;
    fade.gain.setValueAtTime(vol, 0);
    fade.gain.setValueAtTime(vol, w.fadeStart);
    fade.gain.linearRampToValueAtTime(0, w.fadeEnd);
    const dk = s.duck === undefined ? 1 : +s.duck;
    duck.gain.setValueAtTime(1, 0);
    if (dk < 0.999) {
      // セリフ音声が鳴っている間だけBGMを下げる
      const spans = items.map(it => [it.at, it.at + store.get(it.id).buffer.duration]).sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const sp of spans) {
        const m = merged[merged.length - 1];
        if (m && sp[0] <= m[1] + 0.3) m[1] = Math.max(m[1], sp[1]);
        else merged.push([...sp]);
      }
      for (const [a, z] of merged) {
        if (a >= w.fadeEnd) break;
        duck.gain.setValueAtTime(1, Math.max(0, a - 0.12));
        duck.gain.linearRampToValueAtTime(dk, a);
        duck.gain.setValueAtTime(dk, z);
        duck.gain.linearRampToValueAtTime(1, z + 0.25);
      }
    }
    src.connect(duck).connect(fade).connect(ctx.destination);
    if (w.fadeEnd > 0) {
      src.start(0, w.offset);
      src.stop(w.fadeEnd + 0.02);
    }
  }
  return ctx.startRendering();
}

// BGMの使い方：使用範囲（開始位置＋長さ）と、最後のセリフ開始までに消し終えるフェード
export function bgmWindow(s, tl, bufferDuration) {
  const offset = Math.max(0, +s.bgmOffset || 0);
  const length = +s.bgmLength > 0 ? +s.bgmLength : Infinity;
  const available = s.bgmLoop ? Infinity : Math.max(0, Math.min(length, bufferDuration - offset));
  const last = tl.blocks[tl.blocks.length - 1];
  const gap = Math.max(0, +s.bgmGap || 0);
  // 最後のセリフ（なければ末尾カード）の開始時点で無音になっている
  const stopAt = Math.max(0, (last ? last.start : tl.endCard.start) - gap);
  const fadeEnd = Math.min(stopAt, available);
  const fadeDur = Math.max(0.05, +s.bgmFadeDur || 1.8);
  const fadeStart = Math.max(0, fadeEnd - fadeDur);
  return { offset, length, fadeStart, fadeEnd };
}
