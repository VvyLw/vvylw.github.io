// 1ブロック（1セリフ）分の文字配置。座標は 1920x1080 基準。
import { parseMarkup } from './parse.js';

export const STAGE_W = 1920;
export const STAGE_H = 1080;

export const SIZE_PX = { S: 84, M: 140, L: 220, XL: 330 };
export const TRACK_EM = { tight: 0.06, normal: 0.3, wide: 0.75, extra: 1.3 };
const EMPH_MUL = [1, 2.5, 3.6];
export const LABEL_PX = 28;
const LABEL_GAP = 6;

const ROTATE_V = new Set([...'ー－—―‐-…‥〜～()（）「」『』[]［］【】〈〉《》<>＜＞=＝→←｜|:：']);
const SMALL_KANA = new Set([...'ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ']);
const PUNCT_V = new Set([...'、。，．,.']);
const NO_BREAK_BEFORE = new Set([...'、。，．,.」』）)…‥ー！？!?ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ〜～']);
const LATIN_RE = /^[A-Za-z0-9'".,:;&@#$%*+\/\\_^`~\s]$/;

export function isLatin(ch) { return LATIN_RE.test(ch); }

// 疑似乱数（シード固定）
export function rng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(r, arr) { return arr[Math.floor(r() * arr.length) % arr.length]; }

// 「自動」の設定を具体値に解決する
export function resolveStyle(line, index, seed, isLast = false) {
  const r = rng((seed * 7919) ^ (index * 104729) ^ 0x5bd1e995);
  const parsed = parseMarkup(line.text || '');
  const plain = parsed.map(l => l.map(s => s.text).join('')).join('');
  const n = [...plain.replace(/\s/g, '')].length;
  const emph = parsed.some(l => l.some(s => s.level > 0));

  let size = line.size;
  if (!size || size === 'auto') {
    if (isLast) size = n <= 6 ? 'L' : 'M';
    else if (emph) size = n > 8 ? 'S' : 'M';
    else if (n <= 3) size = 'XL';
    else if (n <= 6) size = 'L';
    else if (n <= 12) size = 'M';
    else size = 'S';
  }
  let dir = line.dir;
  if (!dir || dir === 'auto') {
    dir = (!isLast && n <= 12 && r() < 0.28) ? 'v' : 'h';
  } else r();
  let track = line.track;
  if (!track || track === 'auto') {
    if (isLast) track = pick(r, ['tight', 'normal', 'tight']);
    // 広い字間は短い語句だけ（元映像の傾向）
    else if (size === 'S') track = pick(r, n <= 8 ? ['wide', 'extra', 'normal', 'wide'] : n <= 14 ? ['wide', 'normal', 'normal'] : ['normal', 'tight']);
    else if (size === 'M') track = pick(r, ['normal', 'tight', 'wide', 'normal']);
    else track = pick(r, ['tight', 'tight', 'normal']);
  } else r();
  let align = line.align;
  if (!align || align === 'auto') align = 'left';
  return { parsed, size, dir, track, align };
}

// measure(ch, px, latin) => 文字幅(px)
export function layoutBlock(style, measure, opts = {}) {
  const base = SIZE_PX[style.size] || SIZE_PX.M;
  const tr = TRACK_EM[style.track] ?? TRACK_EM.normal;
  const vertical = style.dir === 'v';
  const maxW = opts.maxW ?? STAGE_W * 0.86;
  const maxH = opts.maxH ?? STAGE_H * 0.8;

  // 文字トークン化
  let unit = 0;
  const weights = [];
  const srcLines = style.parsed.map(segs => {
    const toks = [];
    for (const seg of segs) {
      const size = Math.min(480, base * EMPH_MUL[seg.level]);
      const track = seg.level > 0 ? Math.min(tr, 0.2) : tr;
      const chars = [...seg.text];
      if (seg.level > 0) {
        const u = unit++;
        weights[u] = chars.length;
        for (const ch of chars) toks.push({ ch, size, track, unit: u });
      } else {
        for (const ch of chars) {
          if (/\s/.test(ch)) { toks.push({ ch, size, track, unit: -1, space: true }); continue; }
          const u = unit++;
          weights[u] = 1;
          toks.push({ ch, size, track, unit: u });
        }
      }
    }
    return toks;
  });

  const glyphs = [];
  let w = 0, h = 0, firstAnchor = { x: 0, y: 0 };

  if (!vertical) {
    // 横組み：自動折り返し
    const rows = [];
    for (const toks of srcLines) {
      let row = [], x = 0, prevUnit = -2;
      for (const t of toks) {
        const sameWord = t.unit >= 0 && t.unit === prevUnit;
        prevUnit = t.unit;
        const latin = isLatin(t.ch);
        const mw = measure(t.ch, t.size, latin);
        const full = !latin && mw > t.size * 0.7;
        const cw = full ? t.size : mw;
        const adv = cw + t.size * t.track * (latin ? 0.25 : 1);
        if (row.length && !sameWord && x + cw > maxW && !NO_BREAK_BEFORE.has(t.ch)) {
          rows.push(row); row = []; x = 0;
        }
        row.push({ ...t, latin, cw, adv, x });
        x += adv;
      }
      if (row.length) rows.push(row);
    }
    let y = 0;
    const rowInfo = rows.map(row => {
      const last = row[row.length - 1];
      const width = last.x + last.cw;
      const lh = Math.max(...row.map(g => g.size));
      return { row, width, lh };
    });
    w = Math.max(...rowInfo.map(r => r.width), 1);
    rowInfo.forEach((ri, idx) => {
      const off = style.align === 'right' ? w - ri.width : style.align === 'center' ? (w - ri.width) / 2 : 0;
      const yb = y + ri.lh;
      for (const g of ri.row) {
        if (g.space) continue;
        glyphs.push({ ch: g.ch, size: g.size, unit: g.unit, latin: g.latin, x: off + g.x, yb, cw: g.cw, mode: 'h' });
      }
      if (idx === 0) firstAnchor = { x: off, y: 0 };
      y = yb + ri.lh * 0.2 + 6;
    });
    h = rowInfo.length ? y - (rowInfo[rowInfo.length - 1].lh * 0.2 + 6) : 0;
  } else {
    // 縦組み：列は右から左
    const cols = [];
    for (const toks of srcLines) {
      let col = [], y = 0, prevUnit = -2;
      for (const t of toks) {
        const sameWord = t.unit >= 0 && t.unit === prevUnit;
        prevUnit = t.unit;
        const latin = isLatin(t.ch);
        const mw = measure(t.ch, t.size, latin);
        const rot = ROTATE_V.has(t.ch);
        const full = rot || (!latin && mw > t.size * 0.7);
        const ch = full ? t.size : Math.max(mw, t.size * 0.62);
        const adv = ch + t.size * t.track * (latin ? 0.25 : 1);
        if (col.length && !sameWord && y + ch > maxH && !NO_BREAK_BEFORE.has(t.ch)) {
          cols.push(col); col = []; y = 0;
        }
        col.push({ ...t, latin, rot, cellH: ch, adv, y });
        y += adv;
      }
      if (col.length) cols.push(col);
    }
    const colInfo = cols.map(col => {
      const last = col[col.length - 1];
      return { col, height: last.y + last.cellH, cw: Math.max(...col.map(g => g.size)) };
    });
    const gaps = colInfo.map(c => c.cw * 0.28 + 6);
    w = colInfo.reduce((s, c) => s + c.cw, 0) + gaps.slice(0, -1).reduce((s, g) => s + g, 0);
    h = Math.max(...colInfo.map(c => c.height), 1);
    let xr = w;
    colInfo.forEach((ci, idx) => {
      const cx = xr - ci.cw / 2;
      const off = style.align === 'right' ? h - ci.height : style.align === 'center' ? (h - ci.height) / 2 : 0;
      for (const g of ci.col) {
        if (g.space) continue;
        let dx = 0, dy = 0;
        if (SMALL_KANA.has(g.ch)) { dx = 0.1; dy = -0.1; }
        if (PUNCT_V.has(g.ch)) { dx = 0.55; dy = -0.55; }
        glyphs.push({ ch: g.ch, size: g.size, unit: g.unit, latin: g.latin, cx, yb: off + g.y + g.cellH, cellH: g.cellH, rot: g.rot, dx, dy, mode: 'v' });
      }
      if (idx === 0) firstAnchor = { x: xr - ci.cw, y: off };
      xr -= ci.cw + gaps[idx];
    });
  }

  // 画面に収まらない場合は縮小
  let fit = 1;
  if (w > STAGE_W * 0.94) fit = Math.min(fit, (STAGE_W * 0.94) / w);
  if (h > STAGE_H * 0.86) fit = Math.min(fit, (STAGE_H * 0.86) / h);
  if (fit < 1) {
    for (const g of glyphs) {
      g.size *= fit;
      if (g.mode === 'h') { g.x *= fit; g.yb *= fit; g.cw *= fit; }
      else { g.cx *= fit; g.yb *= fit; g.cellH *= fit; }
    }
    w *= fit; h *= fit; firstAnchor = { x: firstAnchor.x * fit, y: firstAnchor.y * fit };
  }

  // カット番号はブロック内の最大文字サイズに応じて大きくなる（元映像の計測値）
  const maxGlyph = Math.max(...glyphs.map(g => g.size), 1);
  const labelSize = Math.max(27, Math.min(54, 22 + 0.07 * maxGlyph));
  const label = { x: firstAnchor.x, yb: firstAnchor.y - LABEL_GAP, size: labelSize };
  return {
    glyphs, w, h, label,
    units: unit,
    weights,
    totalWeight: weights.reduce((s, v) => s + v, 0) || 1,
    // 配置判定用（ラベル込み）
    box: { x: Math.min(0, label.x), y: label.yb - labelSize, w, h: h - (label.yb - labelSize) },
  };
}
