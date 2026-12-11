// セリフ記法の解析
//   /  または改行 … 行（縦書きなら列）の区切り
//   {語}         … 大きく。語ごとまとめて表示される
//   {{語}}       … さらに大きく
//   \ の直後の文字はそのまま（\/ \{ など）

export function parseMarkup(src) {
  const lines = [[]];
  let level = 0;
  let buf = '';
  const push = () => {
    if (buf) {
      lines[lines.length - 1].push({ text: buf, level });
      buf = '';
    }
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length) { buf += src[++i]; continue; }
    if (c === '\r') continue;
    if (c === '\n' || c === '/') { push(); lines.push([]); continue; }
    if (c === '{') {
      push();
      if (src[i + 1] === '{') { level = 2; i++; } else { level = 1; }
      continue;
    }
    if (c === '}') {
      push();
      if (src[i + 1] === '}') i++;
      level = 0;
      continue;
    }
    buf += c;
  }
  push();
  return lines.filter(l => l.length > 0);
}

export function plainText(src) {
  return parseMarkup(src).map(l => l.map(s => s.text).join('')).join('');
}

export function hasEmphasis(src) {
  return parseMarkup(src).some(l => l.some(s => s.level > 0));
}
