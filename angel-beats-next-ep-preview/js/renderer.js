// 時刻tの1コマを描く
import { STAGE_W, STAGE_H, isLatin } from './layout.js';
import { blockScale, FADE_DUR } from './timeline.js';

export const FONTS = {
  noto: { jp: '"Noto Serif JP"', weight: 600 },
  shippori: { jp: '"Shippori Mincho"', weight: 600 },
  user: { jp: '"PreviewUserFont"', weight: 400 },
};
const JP_FALLBACK = '"Noto Serif CJK JP", "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", serif';
const LATIN_FAMILY = '"EB Garamond", "Garamond", "Times New Roman", serif';

export function fontSpec(settings) {
  const f = FONTS[settings.font] || FONTS.noto;
  const jpFamily = `${f.jp}, ${JP_FALLBACK}`;
  const latinFamily = settings.font === 'user' ? `${f.jp}, ${LATIN_FAMILY}` : LATIN_FAMILY;
  return { jpFamily, latinFamily, weight: f.weight, latinWeight: 500 };
}

// 大きい文字ほど太く（元映像は大きな語が太い明朝）
export function jpWeight(spec, size) {
  if (spec.weight < 500) return spec.weight;
  return size >= 150 ? spec.weight + 100 : spec.weight;
}

function glyphFont(spec, size, latin) {
  return latin
    ? `${spec.latinWeight} ${size}px ${spec.latinFamily}`
    : `${jpWeight(spec, size)} ${size}px ${spec.jpFamily}`;
}

export function makeMeasure(settings) {
  const c = document.createElement('canvas').getContext('2d');
  const spec = fontSpec(settings);
  const cache = new Map();
  return (ch, size, latin) => {
    const key = (latin ? 'L' : 'J') + ch;
    let w = cache.get(key);
    if (w === undefined) {
      c.font = glyphFont(spec, 100, latin);
      w = c.measureText(ch).width / 100;
      cache.set(key, w);
    }
    return w * size;
  };
}

const smooth = p => p * p * (3 - 2 * p);

export class Renderer {
  constructor() { this.cache = new Map(); this.tlRef = null; }

  invalidate() { this.cache.clear(); }

  draw(ctx, t, tl, settings, opts = {}) {
    if (this.tlRef !== tl) { this.cache.clear(); this.tlRef = tl; }
    const cw = ctx.canvas.width, ch = ctx.canvas.height;
    const S = cw / STAGE_W;
    const spec = fontSpec(settings);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.fillStyle = settings.bg || '#ebebeb';
    ctx.fillRect(0, 0, cw, ch);
    if (!tl) return;

    if (t < tl.open.end) {
      this.drawOpen(ctx, S, settings, spec);
    } else if (t >= tl.endCard.start) {
      this.drawEnd(ctx, S, settings, spec);
    } else {
      for (const b of tl.blocks) {
        if (t < b.start || t >= b.fadeEnd) continue;
        this.drawBlock(ctx, S, t, tl, b, settings, spec, opts);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
  }

  drawGlyphs(ctx, b, spec, settings, upToTime) {
    const fg = settings.fg || '#111111';
    ctx.fillStyle = fg;
    for (const g of b.layout.glyphs) {
      if (upToTime !== undefined && b.unitTimes[g.unit] > upToTime) continue;
      ctx.font = glyphFont(spec, g.size, g.latin);
      if (g.mode === 'h') {
        ctx.textAlign = 'left';
        ctx.textBaseline = 'ideographic';
        ctx.fillText(g.ch, g.x, g.yb);
      } else if (g.rot) {
        ctx.save();
        ctx.translate(g.cx, g.yb - g.cellH / 2);
        ctx.rotate(Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(g.ch, 0, 0);
        ctx.restore();
      } else {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'ideographic';
        ctx.fillText(g.ch, g.cx + g.dx * g.size, g.yb + g.dy * g.size);
      }
    }
    if (settings.showCut !== false) {
      const L = b.layout.label;
      ctx.fillStyle = settings.labelColor || '#3a3a3a';
      ctx.font = `500 ${L.size}px ${spec.latinFamily}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(`[c ${b.cut}]`, L.x, L.yb - L.size * 0.08);
    }
  }

  // フェード用に、全文字表示済みのブロックを画像化しておく
  blockImage(b, S, spec, settings) {
    const key = b.index + ':' + S;
    let img = this.cache.get(key);
    if (img) return img;
    const pad = 60;
    const box = b.layout.box;
    const c = document.createElement('canvas');
    c.width = Math.ceil((box.w + pad * 2) * S);
    c.height = Math.ceil((box.h + pad * 2) * S);
    const x = c.getContext('2d');
    x.setTransform(S, 0, 0, S, (pad - box.x) * S, (pad - box.y) * S);
    this.drawGlyphs(x, b, spec, settings);
    img = { canvas: c, ox: box.x - pad, oy: box.y - pad };
    this.cache.set(key, img);
    return img;
  }

  drawBlock(ctx, S, t, tl, b, settings, spec, opts) {
    const r = blockScale(tl, b, t);
    const cx = STAGE_W / 2, cy = STAGE_H / 2;
    const px = cx + (b.ax - cx) * r;
    const py = cy + (b.ay - cy) * r;
    const fading = t >= b.fadeStart;
    if (!fading) {
      ctx.setTransform(S * r, 0, 0, S * r, px * S, py * S);
      ctx.globalAlpha = 1;
      ctx.filter = 'none';
      this.drawGlyphs(ctx, b, spec, settings, t);
    } else {
      const p = smooth(Math.min(1, (t - b.fadeStart) / FADE_DUR));
      const img = this.blockImage(b, S, spec, settings);
      ctx.setTransform(r, 0, 0, r, px * S, py * S);
      ctx.globalAlpha = Math.max(0, 1 - p);
      const blur = p * 16 * S * r;
      ctx.filter = blur > 0.3 ? `blur(${blur.toFixed(2)}px)` : 'none';
      ctx.drawImage(img.canvas, img.ox * S, img.oy * S);
      ctx.filter = 'none';
      ctx.globalAlpha = 1;
    }
    if (opts.highlight === b.index) {
      ctx.setTransform(S, 0, 0, S, 0, 0);
      const box = b.layout.box;
      ctx.strokeStyle = 'rgba(220,40,40,0.8)';
      ctx.lineWidth = 3;
      ctx.setLineDash([12, 8]);
      ctx.strokeRect(px + box.x * r, py + box.y * r, box.w * r, box.h * r);
      ctx.setLineDash([]);
    }
  }

  // 冒頭「次回予告」カード
  drawOpen(ctx, S, settings, spec) {
    const text = settings.openText || '';
    const size = 168;
    const track = 0.29;
    const chars = [...text];
    ctx.setTransform(S, 0, 0, S, 0, 0);
    ctx.font = `${spec.weight - 100} ${size}px ${spec.jpFamily}`;
    const widths = chars.map(c => {
      const w = ctx.measureText(c).width;
      return isLatin(c) ? w : Math.max(w, size);
    });
    const total = widths.reduce((s, w) => s + w, 0) + size * track * Math.max(0, chars.length - 1);
    let k = 1;
    if (total > STAGE_W * 0.86) k = (STAGE_W * 0.86) / total;
    ctx.setTransform(S * k, 0, 0, S * k, (STAGE_W / 2) * S * (1 - k), (STAGE_H / 2) * S * (1 - k));
    const left = (STAGE_W - total) / 2;
    const yb = STAGE_H / 2 - 13 + size / 2;
    ctx.fillStyle = settings.fg || '#111111';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'ideographic';
    let x = left;
    chars.forEach((c, i) => {
      ctx.fillText(c, x, yb);
      x += widths[i] + size * track;
    });
    if (settings.seriesLabel) {
      ctx.fillStyle = settings.labelColor || '#3a3a3a';
      ctx.font = `500 30px ${spec.latinFamily}`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(settings.seriesLabel, left + 2, yb - size - 5);
    }
  }

  // 末尾サブタイトルカード
  drawEnd(ctx, S, settings, spec) {
    const title = settings.subtitle || '';
    const latinTitle = [...title].every(c => isLatin(c) || c === '!' || c === '?' || c === '-');
    let size = latinTitle ? 214 : 150;
    const track = latinTitle ? 0.15 : 0.22;
    ctx.setTransform(S, 0, 0, S, 0, 0);
    const font = sz => latinTitle ? `400 ${sz}px ${spec.latinFamily}` : `${spec.weight - 100} ${sz}px ${spec.jpFamily}`;
    ctx.font = font(size);
    const chars = [...title];
    const measureAll = () => chars.map(c => ctx.measureText(c).width);
    let widths = measureAll();
    let total = widths.reduce((s, w) => s + w, 0) + size * track * Math.max(0, chars.length - 1);
    if (total > STAGE_W * 0.82) {
      const k = (STAGE_W * 0.82) / total;
      size *= k;
      ctx.font = font(size);
      widths = measureAll();
      total = widths.reduce((s, w) => s + w, 0) + size * track * Math.max(0, chars.length - 1);
    }
    const left = (STAGE_W - total) / 2;
    const yb = STAGE_H / 2 + size * (latinTitle ? 0.31 : 0.4);
    ctx.fillStyle = settings.fg || '#111111';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    let x = left;
    chars.forEach((c, i) => {
      ctx.fillText(c, x, yb);
      x += widths[i] + size * track;
    });
    if (settings.episodeLabel) {
      ctx.fillStyle = settings.labelColor || '#3a3a3a';
      ctx.font = `500 42px ${spec.latinFamily}`;
      ctx.textAlign = 'center';
      ctx.fillText(settings.episodeLabel, STAGE_W / 2, yb - size * (latinTitle ? 0.94 : 1.0) - 6);
    }
  }
}
