// 動画の書き出し：WebCodecs + mp4-muxer（MP4）／非対応ならMediaRecorderで実時間録画
import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer.mjs';
import { SAMPLE_RATE } from './audio.js';

export function canUseWebCodecs() {
  return typeof window.VideoEncoder === 'function' && typeof window.VideoFrame === 'function';
}

async function pickVideoConfig(w, h, fps) {
  const codecs = fps > 30
    ? ['avc1.64002a', 'avc1.640033', 'avc1.4d002a', 'avc1.42e02a']
    : ['avc1.640028', 'avc1.640033', 'avc1.4d0028', 'avc1.42e028', 'avc1.42e01f'];
  const bitrate = w >= 1920 ? 12_000_000 : 7_000_000;
  for (const codec of codecs) {
    for (const hw of ['no-preference', 'prefer-software']) {
      const cfg = { codec, width: w, height: h, bitrate, framerate: fps, hardwareAcceleration: hw, avc: { format: 'avc' } };
      try {
        const r = await VideoEncoder.isConfigSupported(cfg);
        if (r.supported) return cfg;
      } catch (e) { /* 次を試す */ }
    }
  }
  return null;
}

async function pickAudioConfig() {
  if (typeof window.AudioEncoder !== 'function') return null;
  const cands = [
    { muxCodec: 'aac', cfg: { codec: 'mp4a.40.2', sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate: 192000 } },
    { muxCodec: 'opus', cfg: { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate: 160000 } },
  ];
  for (const c of cands) {
    try {
      const r = await AudioEncoder.isConfigSupported(c.cfg);
      if (r.supported) return c;
    } catch (e) { /* 次を試す */ }
  }
  return null;
}

const tick = () => new Promise(r => setTimeout(r, 0));

export async function exportMp4({ width, height, fps, duration, drawFrame, mix, onProgress, isCancelled }) {
  const vcfg = await pickVideoConfig(width, height, fps);
  if (!vcfg) throw new Error('このブラウザではH.264の書き出しに対応していません');
  const acfg = mix ? await pickAudioConfig() : null;
  if (mix && !acfg) throw new Error('このブラウザでは音声の書き出しに対応していません');

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: fps },
    audio: acfg ? { codec: acfg.muxCodec, sampleRate: SAMPLE_RATE, numberOfChannels: 2 } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let failure = null;
  const venc = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: e => { failure = e; },
  });
  venc.configure(vcfg);

  // 音声
  if (acfg) {
    const aenc = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: e => { failure = e; },
    });
    aenc.configure(acfg.cfg);
    const total = mix.length;
    const ch0 = mix.getChannelData(0);
    const ch1 = mix.numberOfChannels > 1 ? mix.getChannelData(1) : ch0;
    const block = 4800;
    for (let off = 0; off < total; off += block) {
      const n = Math.min(block, total - off);
      const data = new Float32Array(n * 2);
      data.set(ch0.subarray(off, off + n), 0);
      data.set(ch1.subarray(off, off + n), n);
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: SAMPLE_RATE, numberOfFrames: n, numberOfChannels: 2,
        timestamp: Math.round((off / SAMPLE_RATE) * 1e6), data,
      });
      aenc.encode(ad);
      ad.close();
    }
    await aenc.flush();
    aenc.close();
  }

  // 映像
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  const frames = Math.max(1, Math.round(duration * fps));
  const frameDur = Math.round(1e6 / fps);
  for (let i = 0; i < frames; i++) {
    if (failure) throw failure;
    if (isCancelled && isCancelled()) { venc.close(); throw new Error('cancelled'); }
    drawFrame(ctx, i / fps);
    const vf = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: frameDur });
    venc.encode(vf, { keyFrame: i % (fps * 2) === 0 });
    vf.close();
    while (venc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 2));
    if (i % 5 === 0) { onProgress && onProgress(i / frames); await tick(); }
  }
  await venc.flush();
  venc.close();
  if (failure) throw failure;
  muxer.finalize();
  onProgress && onProgress(1);
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

// フォールバック：実時間で録画（WebMまたはMP4）
export async function exportRealtime({ width, height, fps, duration, drawFrame, mix, onProgress, isCancelled }) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  drawFrame(ctx, 0);
  const stream = canvas.captureStream(fps);
  const AC = window.AudioContext || window.webkitAudioContext;
  const actx = new AC({ sampleRate: SAMPLE_RATE });
  let src = null;
  if (mix) {
    const dest = actx.createMediaStreamDestination();
    src = actx.createBufferSource();
    src.buffer = mix;
    src.connect(dest);
    dest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
  }
  const types = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mimeType = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw new Error('このブラウザでは動画の書き出しに対応していません');
  const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 10_000_000 });
  const chunks = [];
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise(r => { rec.onstop = r; });
  await actx.resume();
  rec.start(250);
  const t0 = actx.currentTime + 0.05;
  if (src) src.start(t0);
  await new Promise(resolve => {
    const loop = () => {
      const t = actx.currentTime - t0;
      if ((isCancelled && isCancelled()) || t >= duration) { resolve(); return; }
      drawFrame(ctx, Math.max(0, t));
      onProgress && onProgress(Math.max(0, t) / duration);
      requestAnimationFrame(loop);
    };
    loop();
  });
  drawFrame(ctx, duration - 0.001);
  await new Promise(r => setTimeout(r, 200));
  rec.stop();
  await done;
  if (src) try { src.stop(); } catch (e) { /* */ }
  actx.close();
  if (isCancelled && isCancelled()) throw new Error('cancelled');
  onProgress && onProgress(1);
  return new Blob(chunks, { type: mimeType.split(';')[0] });
}
