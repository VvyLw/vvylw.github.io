// セリフ → 開始・終了・フェード時刻、カメラのズーム、自動配置
import { resolveStyle, layoutBlock, rng, STAGE_W, STAGE_H } from './layout.js';

export const FADE_DUR = 0.6;
// BGMのフェードアウト：長さ（既定1.8秒）と開始位置（最後のセリフの開始からのずれ。マイナスで前、プラスで後。既定 -2.0秒）
export const BGM_FADE_DUR = 1.8;
export const BGM_OFFSET_DEFAULT = -2.0;
export function bgmFadeOffsetOf(s) {
  const v = s.bgmFadeOffset;
  return v === '' || v === null || v === undefined || !isFinite(+v) ? BGM_OFFSET_DEFAULT : +v;
}
export function bgmFadeDurOf(s) {
  const v = +s.bgmFadeDur;
  return v > 0 ? Math.min(8, Math.max(0.2, v)) : BGM_FADE_DUR;
}
const ZOOM_SETTLE = 0.15;

export function zoomAt(tl, t) {
  const z = tl.zoom;
  if (!z || t <= z.start) return 1;
  let u;
  if (t <= z.stop) u = t - z.start;
  else u = (z.stop - z.start) + ZOOM_SETTLE * (1 - Math.exp(-(t - z.stop) / ZOOM_SETTLE));
  return Math.exp(-z.k * u);
}

// ブロックの時刻tにおける画面上の倍率
export function blockScale(tl, b, t) {
  return zoomAt(tl, t) / zoomAt(tl, b.start);
}

export function blockRectAt(tl, b, t) {
  const r = blockScale(tl, b, t);
  const cx = STAGE_W / 2, cy = STAGE_H / 2;
  const x0 = b.ax + b.layout.box.x, y0 = b.ay + b.layout.box.y;
  return {
    x: cx + (x0 - cx) * r,
    y: cy + (y0 - cy) * r,
    w: b.layout.box.w * r,
    h: b.layout.box.h * r,
    r,
  };
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function offscreen(a) {
  const inside = overlap(a, { x: 0, y: 0, w: STAGE_W, h: STAGE_H });
  return a.w * a.h - inside;
}

export function cutNumber(line, index, seed) {
  if (line.cut !== undefined && line.cut !== null && String(line.cut).trim() !== '') return String(line.cut).trim();
  const r = rng(seed * 31 + index * 977 + 13);
  return String(1 + Math.floor(r() * 340));
}

export function buildTimeline(prj, audioDur, measure) {
  const s = prj.settings;
  const dur = id => (id && audioDur(id)) || 0;

  const openAudio = dur(s.openAudio);
  const open = { start: 0, end: Math.max(+s.openDur || 0, openAudio ? openAudio + 0.15 : 0) };

  const lines = prj.lines.filter(l => (l.text || '').trim() !== '');
  const blocks = lines.map((line, i) => {
    const isLast = !!s.lastStatic && i === lines.length - 1;
    const style = resolveStyle(line, prj.lines.indexOf(line), s.seed, isLast);
    const layout = layoutBlock(style, measure);
    return { line, style, layout, index: i, cut: cutNumber(line, prj.lines.indexOf(line), s.seed) };
  });

  const computeTiming = (b, start) => {
    const ad = dur(b.line.audio);
    b.start = start;
    let revealDur;
    if (ad) {
      b.dur = ad;
      revealDur = Math.max(0.05, ad * 0.85);
    } else {
      revealDur = b.layout.totalWeight * (+s.charTime || 0.11);
      b.dur = (+b.line.dur > 0) ? +b.line.dur : revealDur + 0.35;
      revealDur = Math.min(revealDur, b.dur * 0.9);
    }
    b.end = b.start + b.dur;
    b.revealEnd = b.start + revealDur;
    // 各表示単位の出現時刻
    let acc = 0;
    b.unitTimes = b.layout.weights.map(wt => {
      const t = b.start + revealDur * (acc / b.layout.totalWeight);
      acc += wt;
      return t;
    });
    b.audioDur = ad;
  };

  // 開始・終了（全セリフを順に並べる）
  let prev = null;
  for (const b of blocks) {
    const gap = +b.line.gap || 0;
    computeTiming(b, prev ? Math.max(prev.start + 0.1, prev.end + gap) : Math.max(open.end, open.end + 0.05 + gap));
    prev = b;
  }

  const n = blocks.length;
  const lastStatic = !!s.lastStatic && n >= 1;
  const keep = Math.max(1, +s.keep || 2);
  const last = blocks[n - 1];
  const nonLast = lastStatic ? n - 1 : n;

  // フェード。最後のセリフが出るときに、前のセリフは消えかけている
  for (let i = 0; i < n; i++) {
    const b = blocks[i];
    if (lastStatic && i === n - 1) { b.fadeStart = Infinity; b.fadeEnd = Infinity; continue; }
    let cand;
    if (i + keep < nonLast) cand = blocks[i + keep].start;
    else if (lastStatic) cand = last.start - FADE_DUR * 0.5;
    else cand = b.end + 0.8;
    let fs = Math.min(Math.max(cand, b.revealEnd + 0.35), b.revealEnd + 2.6);
    if (lastStatic && last) fs = Math.max(Math.min(fs, last.start - FADE_DUR * 0.5), b.revealEnd + 0.15);
    b.fadeStart = fs;
    b.fadeEnd = fs + FADE_DUR;
  }

  // 末尾カード
  const endAudio = dur(s.endAudio);
  let endStart;
  if (!n) endStart = open.end;
  else if (lastStatic) endStart = Math.max(last.end + 0.9, last.revealEnd + 0.8);
  else endStart = Math.max(...blocks.map(b => b.fadeEnd)) + 0.1;
  const endCard = { start: endStart, end: endStart + Math.max(+s.endDur || 0, endAudio ? endAudio + 1.2 : 0, 0.5) };

  // フェード開始は最後のセリフ（なければ末尾カード）の開始が基準。前にも後にも置ける
  // 後に置くと、最後のセリフの間もBGMが流れる。動画の終わりを越える分は切れる
  const anchor = last ? last.start : endCard.start;
  const fadeDur = bgmFadeDurOf(s);
  let fadeStart = Math.max(0, anchor + bgmFadeOffsetOf(s));
  let shifted = false;
  if (fadeStart + fadeDur > endCard.end) {
    // 動画の終わりまでに消え終わるよう前倒しする
    fadeStart = Math.max(0, endCard.end - fadeDur);
    shifted = true;
  }
  const bgmFade = { start: fadeStart, end: Math.min(endCard.end, fadeStart + fadeDur), shifted };

  const tl = {
    open, blocks, endCard, bgmFade,
    duration: endCard.end,
    zoom: n ? { start: blocks[0].start, stop: lastStatic ? last.start : endCard.start, k: +s.zoomSpeed || 0 } : null,
  };

  placeBlocks(tl, s.seed);
  return tl;
}

export function placeBlocks(tl, seed) {
  const { blocks } = tl;
  blocks.forEach((b, i) => {
    const box = b.layout.box;
    if (b.line.pos) {
      b.ax = b.line.pos.x * STAGE_W;
      b.ay = b.line.pos.y * STAGE_H;
      b.manual = true;
      return;
    }
    b.manual = false;
    const isLast = i === blocks.length - 1 && b.fadeStart === Infinity;
    const r = rng((seed * 2654435761) ^ (i * 40503) ^ 0x9e37);
    const t = b.start;
    const life = Math.min(isFinite(b.fadeStart) ? b.fadeStart : b.end + 1, b.start + 2.2);
    const samples = [t, t + (life - t) * 0.35, t + (life - t) * 0.7, life].filter((v, k, a) => k === 0 || v > a[k - 1] + 0.05);
    const others = blocks.slice(0, i).filter(o => o.fadeEnd > t);
    const xmin = -0.02 * STAGE_W - box.x, xmax = STAGE_W * 1.02 - box.w - box.x;
    const ymin = 0.03 * STAGE_H - box.y, ymax = STAGE_H * 0.99 - box.h - box.y;
    let best = null;
    const N = isLast ? 1 : 96;
    for (let k = 0; k < N; k++) {
      let ax, ay;
      if (isLast) {
        // 最後のセリフは単独で表示されるので中央寄りの左
        ax = Math.max(xmin, Math.min(xmax, STAGE_W * 0.08));
        ay = (STAGE_H - box.h) / 2 - box.y;
      } else {
        ax = xmax > xmin ? xmin + r() * (xmax - xmin) : (STAGE_W - box.w) / 2 - box.x;
        ay = ymax > ymin ? ymin + r() * (ymax - ymin) : (STAGE_H - box.h) / 2 - box.y;
      }
      const cand = { x: ax + box.x, y: ay + box.y, w: box.w, h: box.h };
      let score = offscreen(cand) * 0.6;
      const probe = { ax, ay, start: t, layout: b.layout };
      samples.forEach((tau, si) => {
        const cr = si === 0 ? cand : blockRectAt(tl, probe, tau);
        const sw = si === 0 ? 1 : 0.7;
        for (const o of others) {
          if (o.fadeEnd <= tau) continue;
          const wgt = o.fadeStart <= tau ? 0.2 : 1;
          score += overlap(cr, blockRectAt(tl, o, tau)) * wgt * sw;
        }
      });
      // 直前のセリフと近すぎない位置を少し優先
      const p = blocks[i - 1];
      if (p) {
        const pr = blockRectAt(tl, p, t);
        const d = Math.hypot((pr.x + pr.w / 2) - (cand.x + cand.w / 2), (pr.y + pr.h / 2) - (cand.y + cand.h / 2));
        score -= d * 8;
      }
      if (!best || score < best.score) best = { ax, ay, score };
    }
    b.ax = best.ax;
    b.ay = best.ay;
  });
}
