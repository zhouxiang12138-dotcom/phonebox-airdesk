// SPDX-License-Identifier: GPL-3.0-or-later
// Ported from AirDesk (https://github.com/1105355879zzy/AirDesk, GPL-3.0):
// FluidAmbient.tsx, CoverStage.tsx, MusicLyricsView.tsx, ClockView.tsx
// Adapted as a native PhoneBox widget on 2026-12-07.

import {
  API,
  D,
  api,
  emit,
  h,
  haptic,
  media,
  mediaPosMs,
  phoneAudio,
  phoneMediaArt,
  phoneMediaControl,
  phoneMute,
  phoneVolume,
  setArtColor,
  setMediaState,
  store,
  wxLines,
} from '../main.js';
import { W } from '../registry.js';
import { invalidateDeckState } from './controls.js';

// ---------------------------------------------------------------- AirDesk Fluid Lyrics
// Native source port of AirDesk's first playback lyrics screen:
//   FluidAmbient + CoverStage (400-particle wind dispersal) + GestureCover + Poetic Bilingual SyncedLyrics.

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAYS_LONG = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const FALLBACK_PALETTE = [
  [44, 52, 104],
  [38, 54, 72],
  [96, 64, 70],
];

const GRID = 20;          // 20x20 (~400 square shards + 12% 2x2 flecks)
const SNAP = 224;         // pre-baked center-cropped snapshot
const STRIDE = 14;        // Float32Array fields per shard
const INHALE = 180;       // ms inhale contraction before wavefront
const WAVE_END = 700;     // ms end of BL->TR wavefront detach
const PAD_TOP = 124;
const PAD_RIGHT = 34;
const EMPTY_DEBOUNCE = 400;
const MOSAIC = 24;
const RADIUS = 30;
const EASE = 'cubic-bezier(0.22,1,0.36,1)';

const INTERLUDE_MS = 4500;
const PRELIGHT_MS = 300;
const INK_DRY_MS = 600;
const COVER_TAP_MS = 260;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgIcon(paths, { fill = 'none', stroke = 'currentColor', strokeWidth = 1.8 } = {}) {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('fill', fill);
  el.setAttribute('stroke', stroke);
  el.setAttribute('stroke-width', String(strokeWidth));
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('aria-hidden', 'true');
  for (const d of Array.isArray(paths) ? paths : [paths]) {
    if (d.startsWith('<')) {
      el.insertAdjacentHTML('beforeend', d);
    } else {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      el.appendChild(p);
    }
  }
  return el;
}

const ICONS = {
  sliders: () => svgIcon(['M21 4h-7', 'M10 4H3', 'M21 12h-9', 'M8 12H3', 'M21 20h-5', 'M12 20H3', 'M14 2v4', 'M8 10v4', 'M16 18v4']),
  minus: () => svgIcon('M5 12h14', { strokeWidth: 2 }),
  plus: () => svgIcon(['M12 5v14', 'M5 12h14'], { strokeWidth: 2 }),
  languages: () => svgIcon(['M5 8l6 6', 'M4 14l6-6 2-3', 'M2 5h12', 'M7 2h1', 'M22 22l-5-10-5 10', 'M14 18h6']),
  rhythm: () => svgIcon(['M2 10v3', 'M6 6v11', 'M10 3v18', 'M14 8v7', 'M18 5v13', 'M22 10v3']),
  prev: () => svgIcon(['M19 20L9 12l10-8v16z', 'M5 19V5'], { fill: 'currentColor', strokeWidth: 1.4 }),
  next: () => svgIcon(['M5 4l10 8-10 8V4z', 'M19 5v14'], { fill: 'currentColor', strokeWidth: 1.4 }),
  play: () => svgIcon('M7 4.5v15l12.5-7.5L7 4.5z', { fill: 'currentColor', stroke: 'none' }),
  pause: () => svgIcon(['<rect x="6" y="4" width="4" height="16" rx="1"/>', '<rect x="14" y="4" width="4" height="16" rx="1"/>'], { fill: 'currentColor', stroke: 'none' }),
  volMute: () => svgIcon(['M11 5L6 9H2v6h4l5 4V5z', 'M22 9l-6 6', 'M16 9l6 6']),
  volLow: () => svgIcon(['M11 5L6 9H2v6h4l5 4V5z', 'M15.54 8.46a5 5 0 0 1 0 7.07']),
  volHigh: () => svgIcon(['M11 5L6 9H2v6h4l5 4V5z', 'M15.54 8.46a5 5 0 0 1 0 7.07', 'M19.07 4.93a10 10 0 0 1 0 14.14']),
  speaker: () => svgIcon(['<rect x="4" y="2" width="16" height="20" rx="2"/>', '<circle cx="12" cy="14" r="4"/>', '<line x1="12" y1="6" x2="12.01" y2="6"/>']),
  headphones: () => svgIcon('M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3'),
  monitor: () => svgIcon(['<rect x="2" y="3" width="20" height="14" rx="2"/>', 'M8 21h8', 'M12 17v4']),
  check: () => svgIcon('M20 6L9 17l-5-5', { strokeWidth: 2.2 }),
  heart: (filled = false) => svgIcon('M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z', { fill: filled ? 'currentColor' : 'none', strokeWidth: 1.8 }),
  lock: () => svgIcon(['<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>', 'M7 11V7a5 5 0 0 1 10 0v4'], { strokeWidth: 2.2 }),
  music: () => svgIcon(['M9 18V5l12-2v13', '<circle cx="6" cy="18" r="3"/>', '<circle cx="18" cy="16" r="3"/>'], { strokeWidth: 1.8 }),
  queue: () => svgIcon(['M4 6h11', 'M4 11h11', 'M4 16h7', 'M20 7v9', '<circle cx="18" cy="18" r="2.2"/>'], { strokeWidth: 1.8 }),
  refresh: () => svgIcon(['M21 12a9 9 0 1 1-3.2-6.9', 'M21 4v5h-5'], { strokeWidth: 1.8 }),
};

/* ── Helpers ──────────────────────────────────────────────── */

const smooth = (q) => (q <= 0 ? 0 : q >= 1 ? 1 : q * q * (3 - 2 * q));
const dprCap = () => Math.min(1.5, window.devicePixelRatio || 1);
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const rgba = (c, a) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

function fmtMs(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function formatOffsetLabel(ms) {
  if (Math.abs(ms) < 50) return '0.0s';
  const sec = ms / 1000;
  const sign = sec > 0 ? '+' : '';
  return `${sign}${sec.toFixed(Math.abs(sec * 2 - Math.round(sec * 2)) < 0.01 ? 1 : 2)}s`;
}

function friendlySourceName(raw) {
  const s = String(raw || '').trim();
  const l = s.toLowerCase();
  if (!s || l === 'auto') return '自动跟随';
  if (l.includes('cloudmusic') || l.includes('netease')) return '网易云音乐';
  if (l.includes('qqmusic') || l === 'qq music') return 'QQ 音乐';
  if (l.includes('kugou')) return '酷狗音乐';
  if (l.includes('kuwo')) return '酷我音乐';
  if (l.includes('spotify')) return 'Spotify';
  if (l.includes('apple')) return 'Apple Music';
  if (l.includes('edge')) return 'Edge';
  if (l.includes('chrome')) return 'Chrome';
  if (l.includes('firefox')) return 'Firefox';
  return s.replace(/\.exe$/i, '').slice(0, 16);
}

function rgbToHsl([r, g, b]) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let hVal;
  if (max === rn) hVal = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) hVal = (bn - rn) / d + 2;
  else hVal = (rn - gn) / d + 4;
  return [hVal / 6, s, l];
}

function hslToRgb(hVal, s, l) {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue = (p, q, t0) => {
    let t = t0;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue(p, q, hVal + 1 / 3) * 255),
    Math.round(hue(p, q, hVal) * 255),
    Math.round(hue(p, q, hVal - 1 / 3) * 255),
  ];
}

function muteNocturnal(c) {
  const [hVal, s, l] = rgbToHsl(c);
  return hslToRgb(hVal, Math.min(0.55, s * 0.78 + 0.06), Math.min(0.4, Math.max(0.2, l * 0.62)));
}

function hueDistance(a, b) {
  const d = Math.abs(a - b);
  return Math.min(d, 1 - d);
}

function extractFluidPalette(img) {
  try {
    const size = 32;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let bk = buckets.get(key);
      if (bk) { bk.r += r; bk.g += g; bk.b += b; bk.n++; }
      else buckets.set(key, { r, g, b, n: 1 });
    }
    if (!buckets.size) return null;
    const ranked = [...buckets.values()].map((bk) => {
      const c = [bk.r / bk.n, bk.g / bk.n, bk.b / bk.n];
      const [hVal, s, l] = rgbToHsl(c);
      const lightPenalty = l < 0.08 || l > 0.92 ? 0.25 : 1;
      return { c, h: hVal, s, score: bk.n * (0.35 + s) * lightPenalty };
    }).sort((a, b) => b.score - a.score);

    const picked = [];
    for (const cand of ranked) {
      if (picked.length >= 3) break;
      const distinct = picked.every((p) => hueDistance(p.h, cand.h) > 0.07 || Math.abs(p.s - cand.s) > 0.3);
      if (distinct) picked.push(cand);
    }
    while (picked.length < 3) {
      const base = picked[0] ?? ranked[0];
      const [hVal, s, l] = rgbToHsl(base.c);
      const shift = picked.length === 1 ? 0.08 : -0.1;
      const nh = (hVal + shift + 1) % 1;
      picked.push({ c: hslToRgb(nh, s * 0.9, l * 0.9), h: nh, s });
    }
    return [muteNocturnal(picked[0].c), muteNocturnal(picked[1].c), muteNocturnal(picked[2].c)];
  } catch {
    return null;
  }
}

function sampleCoverShadow(img) {
  try {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 6;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, 6, 6);
    const d = ctx.getImageData(0, 0, 6, 6).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (lum > 40) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    }
    return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : null;
  } catch {
    return null;
  }
}

function roundRectPath(ctx, w, r) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(0, 0, w, w, r);
    return;
  }
  const rad = Math.min(r, w / 2);
  ctx.moveTo(rad, 0);
  ctx.arcTo(w, 0, w, w, rad);
  ctx.arcTo(w, w, 0, w, rad);
  ctx.arcTo(0, w, 0, 0, rad);
  ctx.arcTo(0, 0, w, 0, rad);
  ctx.closePath();
}

function bakeSnapshot(img, size) {
  const iw = img.naturalWidth, ih = img.naturalHeight, side = Math.min(iw, ih);
  if (!side || size <= 0) return null;
  const c = document.createElement('canvas');
  c.width = c.height = SNAP;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  roundRectPath(ctx, SNAP, (RADIUS * SNAP) / size);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (iw - side) / 2, (ih - side) / 2, side, side, 0, 0, SNAP, SNAP);
  return c;
}

/* ── Bilingual LRC Parser (ported from AirDesk lyrics_provider.py) ── */

const STAMP_RE = /^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/im;
const META_RE = /^\[[a-z][\w-]*:.*\]$/i;

function extractLrc(raw) {
  const timed = new Map();
  const plain = [];
  if (!raw) return { timed, plain };
  const cleaned = String(raw).replace(/^\ufeff/, '').replace(/\r/g, '');
  const offMatch = cleaned.match(OFFSET_RE);
  const shift = offMatch ? Number(offMatch[1]) || 0 : 0;
  for (let row of cleaned.split('\n')) {
    row = row.trim();
    if (!row) continue;
    const stamps = [];
    let m;
    while ((m = STAMP_RE.exec(row))) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const frac = Number((m[3] || '').padEnd(3, '0')) || 0;
      stamps.push(Math.max(0, (min * 60 + sec) * 1000 + frac + shift));
      row = row.slice(m[0].length).trimStart();
    }
    if (!row || META_RE.test(row)) continue;
    if (!stamps.length) {
      plain.push(row);
      continue;
    }
    for (const ms of stamps) {
      let arr = timed.get(ms);
      if (!arr) { arr = []; timed.set(ms, arr); }
      if (!arr.includes(row)) arr.push(row);
    }
  }
  return { timed, plain };
}

export function parseBilingualLrc(syncedRaw, translationRaw = '') {
  const { timed, plain } = extractLrc(syncedRaw);
  if (!timed.size) {
    return { synced: false, lines: plain.map((text) => ({ timeMs: 0, text, translation: null })) };
  }
  const { timed: transMap } = extractLrc(translationRaw);
  const transTimes = [...transMap.keys()].sort((a, b) => a - b);

  const findTranslation = (ms) => {
    const exact = transMap.get(ms);
    if (exact?.length) return exact;
    if (!transTimes.length) return [];
    // Tolerate small ±60ms timestamp drift between NetEase lrc and tlyric
    let lo = 0, hi = transTimes.length - 1, best = -1, bestDiff = 61;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const diff = Math.abs(transTimes[mid] - ms);
      if (diff < bestDiff) { bestDiff = diff; best = transTimes[mid]; }
      if (transTimes[mid] < ms) lo = mid + 1;
      else hi = mid - 1;
    }
    return best >= 0 ? (transMap.get(best) || []) : [];
  };

  const lines = [...timed.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ms, texts]) => {
      const primary = texts[0] || '';
      const extras = [...texts.slice(1), ...findTranslation(ms)].filter((s) => s && s !== primary);
      const uniqueExtras = [...new Set(extras)];
      return { timeMs: ms, text: primary, translation: uniqueExtras.length ? uniqueExtras.join(' / ') : null };
    });
  return { synced: true, lines };
}

function findActiveIndex(lines, pos) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= pos) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function breathT(gapMs) {
  return smooth((gapMs - 1600) / (7000 - 1600));
}

function restT(gapMs) {
  return smooth((gapMs - INTERLUDE_MS) / (12000 - INTERLUDE_MS));
}

function deviceKind(name) {
  const l = String(name || '').toLowerCase();
  if (/headphone|headset|earphone|airpods|buds|耳机|耳麦|wh-|wf-|sony/i.test(l)) return 'headphones';
  if (/hdmi|displayport|monitor|tv|显示器|nvidia|amd high/i.test(l)) return 'display';
  return 'speaker';
}

/* ── Widget Definition ────────────────────────────────────── */

W['airdesk-lyrics'] = {
  bare: true,
  needs: ['state', 'fast', 'media', 'weather'],
  create(box, { o, page, w }) {
    const wq = 'widget=' + encodeURIComponent(`${page.id}/${w.id}`);
    const storageKey = `airdesk-lyrics:${page.id}/${w.id}`;
    const savedPrefs = store.get(storageKey, {}) || {};

    const defaultOffset = Math.max(-5000, Math.min(5000, Number(o.offset ?? 350) || 0));
    let lyricOffsetMs = typeof savedPrefs.offset === 'number' ? savedPrefs.offset : defaultOffset;
    let showTranslation = typeof savedPrefs.bilingual === 'boolean' ? savedPrefs.bilingual : (o.bilingual !== false);
    let lyricRhythm = typeof savedPrefs.rhythm === 'boolean' ? savedPrefs.rhythm : (o.rhythm !== false);
    let viewMode = (savedPrefs.viewMode === 'auto' || savedPrefs.viewMode === 'music' || savedPrefs.viewMode === 'clock') ? savedPrefs.viewMode : 'auto';
    const standbySec = Math.max(0, Math.min(300, Number(o.standbySec ?? 20)));
    const particlesOn = o.particles !== false;
    const ecoMode = o.eco === true;
    const showClock = o.clock !== false;
    const volumeAllowed = o.volume !== false;
    const lookupAllowed = o.lookup !== false;

    const savePrefs = () => store.set(storageKey, { offset: lyricOffsetMs, bilingual: showTranslation, rhythm: lyricRhythm, viewMode });

    box.classList.toggle('is-eco', ecoMode);
    box.classList.toggle('has-rhythm', lyricRhythm);

    /* ── 1. Fluid Ambient DOM (2-layer smooth crossfade) ──── */
    const makeBlobLayer = () => {
      const layer = h('div', 'adl-blobs-layer');
      const a = h('div', 'adl-blob adl-blob-a');
      const b = h('div', 'adl-blob adl-blob-b');
      const c = h('div', 'adl-blob adl-blob-c');
      layer.append(a, b, c);
      return { layer, a, b, c };
    };
    const ambient = h('div', 'adl-ambient');
    ambient.setAttribute('aria-hidden', 'true');
    const ecoBg = h('div', 'adl-eco-bg');
    const blobLayers = ecoMode ? null : [makeBlobLayer(), makeBlobLayer()];
    let activeBlobIdx = 0;

    const paintPalette = (pal) => {
      const p = pal || FALLBACK_PALETTE;
      if (ecoMode) {
        ecoBg.style.background = `radial-gradient(ellipse at 18% 8%, ${rgba(p[0], 0.46)}, transparent 62%), radial-gradient(ellipse at 85% 28%, ${rgba(p[1], 0.36)}, transparent 60%), radial-gradient(ellipse at 50% 108%, ${rgba(p[2], 0.32)}, transparent 55%), #07080b`;
        return;
      }
      const nextIdx = 1 - activeBlobIdx;
      const next = blobLayers[nextIdx];
      const prev = blobLayers[activeBlobIdx];
      next.a.style.background = `radial-gradient(circle at 50% 50%, ${rgba(p[0], 0.85)} 0%, ${rgba(p[0], 0)} 66%)`;
      next.b.style.background = `radial-gradient(circle at 50% 50%, ${rgba(p[1], 0.75)} 0%, ${rgba(p[1], 0)} 66%)`;
      next.c.style.background = `radial-gradient(circle at 50% 50%, ${rgba(p[2], 0.62)} 0%, ${rgba(p[2], 0)} 66%)`;
      next.layer.style.opacity = '1';
      prev.layer.style.opacity = '0';
      activeBlobIdx = nextIdx;
    };

    if (ecoMode) {
      ambient.append(ecoBg);
    } else {
      blobLayers[0].layer.style.opacity = '1';
      blobLayers[1].layer.style.opacity = '0';
      ambient.append(blobLayers[0].layer, blobLayers[1].layer, h('div', 'adl-darken'), h('div', 'adl-vignette'), h('div', 'adl-grain'));
    }
    paintPalette(FALLBACK_PALETTE);

    /* ── 2. Corner Clock & StandBy Big Clock ──────────────── */
    const clockEl = h('div', 'adl-clock');
    const clockH = h('span', null, '--');
    const clockM = h('span', null, '--');
    const clockDate = h('span', 'adl-clock-date', '');
    clockEl.append(h('div', 'adl-clock-time', clockH, h('span', 'adl-clock-colon', ':'), clockM), clockDate);
    clockEl.hidden = !showClock;

    const sbH = h('span', 'adl-silver', '--');
    const sbM = h('span', 'adl-silver', '--');
    const sbDate = h('span', null, '');
    const sbWx = h('span', 'adl-standby-wx');
    sbWx.hidden = true;
    const sbThumb = h('img', 'adl-standby-thumb');
    sbThumb.alt = '';
    sbThumb.draggable = false;
    const sbEq = h('span', 'adl-eq', h('i'), h('i'), h('i'));
    const sbTrack = h('span', 'adl-standby-pill-track', '');
    const sbPillBtn = h('button', 'adl-standby-pill adl-glass', sbThumb, sbEq,
      h('span', 'adl-standby-pill-text', h('span', 'adl-standby-pill-cap', '正在播放'), sbTrack));
    sbPillBtn.type = 'button';
    const sbPillWrap = h('div', 'adl-standby-pill-wrap', sbPillBtn);
    sbPillWrap.hidden = true;
    const sbBackBtn = h('button', 'adl-standby-switch adl-glass');
    sbBackBtn.type = 'button';
    sbBackBtn.title = '切换回歌词界面';
    sbBackBtn.append(ICONS.music());
    const standbyEl = h('div', 'adl-standby',
      sbBackBtn,
      h('div', 'adl-standby-inner',
        h('div', 'adl-standby-time', sbH, h('span', 'adl-silver adl-standby-colon', ':'), sbM),
        h('div', 'adl-standby-meta', sbDate, sbWx),
        sbPillWrap));

    let inStandby = false;
    let pausedSince = 0;
    let lastCoverPalette = null;

    const updateStandbyWeather = () => {
      const wx = wxLines();
      if (!wx) { sbWx.hidden = true; return; }
      const cond = String(wx.desc || '').split('·')[0].trim();
      sbWx.textContent = `· ${wx.icon} ${wx.temp} ${cond}`;
      sbWx.hidden = false;
    };

    const applyStandbyState = (want) => {
      if (want === inStandby) return;
      inStandby = want;
      box.classList.toggle('is-standby', inStandby);
      if (inStandby) {
        paintPalette(FALLBACK_PALETTE);
        updateStandbyWeather();
      } else if (lastCoverPalette) {
        paintPalette(lastCoverPalette);
      }
    };

    const evalStandby = () => {
      const playing = !!media?.playing;
      if (viewMode === 'clock') { applyStandbyState(true); return; }
      if (viewMode === 'music' || standbySec <= 0) { applyStandbyState(false); return; }
      if (playing) {
        pausedSince = 0;
        applyStandbyState(false);
        return;
      }
      if (!pausedSince) pausedSince = Date.now();
      if (Date.now() - pausedSince >= standbySec * 1000) applyStandbyState(true);
    };

    const tickClock = () => {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      if (showClock) {
        clockH.textContent = hh;
        clockM.textContent = mm;
        clockDate.textContent = `${now.getMonth() + 1}/${now.getDate()} ${WEEKDAYS[now.getDay()]}`;
      }
      sbH.textContent = hh;
      sbM.textContent = mm;
      sbDate.textContent = `${now.getMonth() + 1}月${now.getDate()}日 · ${WEEKDAYS_LONG[now.getDay()]}`;
      evalStandby();
    };
    tickClock();
    const clockTimer = setInterval(tickClock, 1000);

    /* ── 3. Top-Right Lyric & Rhythm Tools Popover ────────── */
    const backdrop = h('div', 'adl-popover-backdrop');
    backdrop.hidden = true;

    const toolsWrap = h('div', 'adl-tools-wrap');
    const toolsBtn = h('button', 'adl-tools-btn adl-glass');
    toolsBtn.type = 'button';
    toolsBtn.setAttribute('aria-label', '歌词与律动设置');
    toolsBtn.append(ICONS.sliders());

    const toolsMenu = h('div', 'adl-tools-menu adl-obsidian');
    toolsMenu.hidden = true;
    const offsetMinus = h('button', 'adl-offset-step'); offsetMinus.type = 'button'; offsetMinus.append(ICONS.minus());
    const offsetVal = h('button', 'adl-offset-val', formatOffsetLabel(lyricOffsetMs)); offsetVal.type = 'button'; offsetVal.title = '点击重置偏移';
    const offsetPlus = h('button', 'adl-offset-step'); offsetPlus.type = 'button'; offsetPlus.append(ICONS.plus());
    const offsetRow = h('div', 'adl-offset-row', h('span', null, '时间微调'), h('div', 'adl-offset-btns', offsetMinus, offsetVal, offsetPlus));

    const transPill = h('span', 'adl-state-pill' + (showTranslation ? ' on' : ''), showTranslation ? '开' : '关');
    const transBtn = h('button', 'adl-menu-item', h('span', 'adl-menu-item-l', ICONS.languages(), h('span', null, '双语译文')), transPill);
    transBtn.type = 'button';

    const rhythmPill = h('span', 'adl-state-pill' + (lyricRhythm ? ' on' : ''), lyricRhythm ? '开' : '关');
    const rhythmBtn = h('button', 'adl-menu-item', h('span', 'adl-menu-item-l', ICONS.rhythm(), h('span', null, '月光微律动')), rhythmPill);
    rhythmBtn.type = 'button';

    const modeBtns = [
      ['auto', '自动'],
      ['music', '歌词'],
      ['clock', '大时钟'],
    ].map(([id, label]) => {
      const b = h('button', 'adl-mode-btn' + (viewMode === id ? ' on' : ''), label);
      b.type = 'button';
      b.dataset.mode = id;
      b.addEventListener('click', () => {
        haptic();
        viewMode = id;
        pausedSince = 0;
        modeBtns.forEach((x) => x.classList.toggle('on', x.dataset.mode === viewMode));
        savePrefs();
        evalStandby();
        closePopovers();
      });
      return b;
    });
    const modeRow = h('div', 'adl-mode-row', ...modeBtns);

    toolsMenu.append(h('div', 'adl-menu-cap', '歌词与视图'), offsetRow, h('div', 'adl-menu-list', transBtn, rhythmBtn), modeRow);
    toolsWrap.append(toolsBtn, toolsMenu);

    /* ── 3b. Playlist Sheet — the desktop player's queue, one tap to switch ── */
    const queueWrap = h('div', 'adl-queue-wrap');
    const queueBtn = h('button', 'adl-tools-btn adl-glass');
    queueBtn.type = 'button';
    queueBtn.setAttribute('aria-label', '播放队列 / 歌单');
    queueBtn.title = '播放队列 / 歌单';
    queueBtn.append(ICONS.queue());
    const queuePop = h('div', 'adl-queue-pop adl-obsidian');
    queuePop.hidden = true;
    queueWrap.append(queueBtn, queuePop);
    let queueOpen = false;
    let queueItems = [];
    let queueCurrentId = '';
    let queueAt = 0;
    let queueBusy = false;

    const openMusicFromStandby = () => {
      haptic();
      viewMode = 'music';
      pausedSince = 0;
      modeBtns.forEach((x) => x.classList.toggle('on', x.dataset.mode === viewMode));
      savePrefs();
      applyStandbyState(false);
    };
    sbPillBtn.addEventListener('click', openMusicFromStandby);
    sbBackBtn.addEventListener('click', openMusicFromStandby);

    /* ── 4. Left Column: CoverStage + Meta + Scrubber + Controls ── */
    const gestureCover = h('div', 'adl-gesture-cover');
    const gestureShift = h('div', 'adl-gesture-shift');
    const stageEl = h('div', 'adl-stage');
    const haloImg = h('img', 'adl-halo'); haloImg.alt = ''; haloImg.draggable = false;
    const coverFrame = h('div', 'adl-cover-frame');
    const coverEmpty = h('div', 'adl-cover-empty', '♪');
    const coverImg = h('img', 'adl-cover-img'); coverImg.alt = '专辑封面'; coverImg.draggable = false;
    const mosaicCanvas = h('canvas', 'adl-mosaic'); mosaicCanvas.width = MOSAIC; mosaicCanvas.height = MOSAIC;
    const dispCanvas = h('canvas', 'adl-disp-canvas');
    const feedbackWrap = h('div', 'adl-cover-feedback-wrap');

    coverFrame.append(coverEmpty, coverImg, mosaicCanvas, h('div', 'adl-cover-grain'));
    stageEl.append(haloImg, coverFrame, dispCanvas);
    gestureShift.append(stageEl, feedbackWrap);
    gestureCover.append(gestureShift);

    const titleEl = h('div', 'adl-title', '未在播放');
    const artistEl = h('span', 'adl-artist', '等待电脑播放音乐');
    const eqEl = h('span', 'adl-eq', h('i'), h('i'), h('i'), h('i'));
    const sourceLockIcon = ICONS.lock();
    sourceLockIcon.style.display = 'none';
    const sourceLabelEl = h('span', null, '自动跟随');
    const sourceBtn = h('button', 'adl-source-btn', sourceLockIcon, sourceLabelEl);
    sourceBtn.type = 'button';
    sourceBtn.title = '点击选择或锁定默认媒体源';
    const sourceMenu = h('div', 'adl-source-menu adl-obsidian');
    sourceMenu.hidden = true;
    const sourceWrap = h('div', 'adl-source-wrap', sourceBtn, sourceMenu);
    const likeToastEl = h('div', 'adl-like-toast adl-obsidian');
    likeToastEl.hidden = true;
    const metaEl = h('div', 'adl-meta', h('div', 'adl-meta-text', titleEl, h('div', 'adl-artist-row', artistEl, eqEl)), sourceWrap);

    const scrubberEl = h('div', 'adl-scrubber');
    const barHit = h('div', 'adl-bar-hit');
    const barTrack = h('div', 'adl-bar-track');
    const barFill = h('div', 'adl-bar-fill');
    barTrack.append(barFill);
    barHit.append(barTrack);
    const posTimeEl = h('span', null, '0:00');
    const remTimeEl = h('span', null, '-0:00');
    scrubberEl.append(barHit, h('div', 'adl-times', posTimeEl, remTimeEl));

    const heartBtn = h('button', 'adl-btn heart');
    heartBtn.type = 'button';
    heartBtn.setAttribute('aria-label', '收藏到我喜欢的音乐');
    heartBtn.title = '收藏到我喜欢的音乐 (Ctrl+Alt+L)';
    heartBtn.append(ICONS.heart(false));
    heartBtn.hidden = true;
    const leftSide = h('div', 'adl-ctrl-side left', heartBtn);

    const prevBtn = h('button', 'adl-btn'); prevBtn.type = 'button'; prevBtn.setAttribute('aria-label', '上一首'); prevBtn.append(ICONS.prev());
    const playBtn = h('button', 'adl-btn play'); playBtn.type = 'button'; playBtn.setAttribute('aria-label', '播放或暂停'); playBtn.append(ICONS.play());
    const nextBtn = h('button', 'adl-btn'); nextBtn.type = 'button'; nextBtn.setAttribute('aria-label', '下一首'); nextBtn.append(ICONS.next());

    const volSide = h('div', 'adl-ctrl-side right');
    const volToggleBtn = h('button', 'adl-btn subtle'); volToggleBtn.type = 'button'; volToggleBtn.setAttribute('aria-label', '音量与输出设备'); volToggleBtn.append(ICONS.volHigh());
    const volPop = h('div', 'adl-vol-pop adl-obsidian'); volPop.hidden = true;
    const volMuteBtn = h('button', 'adl-vol-icon-btn'); volMuteBtn.type = 'button'; volMuteBtn.setAttribute('aria-label', '静音'); volMuteBtn.append(ICONS.volHigh());
    const volRange = h('input', 'adl-range'); volRange.type = 'range'; volRange.min = '0'; volRange.max = '100'; volRange.step = '1'; volRange.value = '50';
    const volValEl = h('span', 'adl-vol-val', '50');
    const outputToggleBtn = h('button', 'adl-vol-icon-btn'); outputToggleBtn.type = 'button'; outputToggleBtn.title = '切换音频输出设备'; outputToggleBtn.append(ICONS.speaker()); outputToggleBtn.hidden = true;
    const outputsMenu = h('div', 'adl-outputs-menu adl-obsidian'); outputsMenu.hidden = true;
    volPop.append(volMuteBtn, volRange, volValEl, outputToggleBtn, outputsMenu);
    if (volumeAllowed) volSide.append(volToggleBtn, volPop);

    const controlsEl = h('div', 'adl-controls', leftSide, h('div', 'adl-ctrl-center', prevBtn, playBtn, nextBtn), volSide);
    const coverCol = h('div', 'adl-cover-col', likeToastEl, h('div', 'adl-cover-wrap', gestureCover), metaEl, scrubberEl, controlsEl);
    const leftCol = h('div', 'adl-left', coverCol);

    /* ── 5. Right Column: Synced / Plain / Empty Lyrics ───── */
    const rightCol = h('div', 'adl-right');
    const lyricsMask = h('div', 'adl-lyrics-mask');
    const lyricsStage = h('div', 'adl-lyrics-stage');
    lyricsMask.append(lyricsStage);
    const plainScroll = h('div', 'adl-plain-scroll');
    const emptyState = h('div', 'adl-empty-state');
    const emptyTitle = h('div', 'adl-empty-title', '未在播放');
    const emptyArtist = h('div', 'adl-empty-artist', '');
    const emptySub = h('div', 'adl-empty-sub');
    emptyState.append(emptyTitle, emptyArtist, emptySub);
    rightCol.append(lyricsMask, plainScroll, emptyState);

    const gridEl = h('div', 'adl-grid', leftCol, rightCol);
    const shell = h('div', 'adl-shell', clockEl, queueWrap, toolsWrap, backdrop, gridEl);
    box.append(ambient, shell, standbyEl);

    /* ── 6. CoverStage 400-Particle Dispersal Engine ──────── */
    let curImg = null;
    let curArtSrc = '';
    let curArtKey = '';
    let dispState = null;
    let lastSwapAt = 0;
    let emptyArtTimer = 0;
    let slumberTimer = 0;
    let artLoadGen = 0;
    let shadowRgb = null;

    const applyShadow = (playing) => {
      const tint = shadowRgb ? `${shadowRgb[0]},${shadowRgb[1]},${shadowRgb[2]}` : '0,0,0';
      coverFrame.style.boxShadow = playing
        ? `0 24px 56px -26px rgba(${tint}, 0.44)`
        : `0 14px 36px -24px rgba(${tint}, 0.24)`;
    };

    const startDispersal = (img) => {
      if (!particlesOn || ecoMode || reducedMotion()) return false;
      const ctx = dispCanvas.getContext('2d');
      const size = stageEl.clientWidth;
      if (!ctx || size <= 0) return false;
      const snap = bakeSnapshot(img, size);
      if (!snap) return false;
      const dpr = dprCap();
      dispCanvas.width = Math.round((size + PAD_RIGHT) * dpr);
      dispCanvas.height = Math.round((size + PAD_TOP) * dpr);
      const cell = size / GRID, sc = SNAP / GRID;
      const maxRight = size + PAD_RIGHT - 1;
      const buf = new Float32Array(GRID * GRID * 4 * STRIDE);
      let n = 0, end = 0;
      const pushShard = (sx, sy, ss, x, y, ds, diag, fleck) => {
        const idx = n++ * STRIDE;
        const noise = Math.sin(x * 0.071 + y * 0.113) * 0.5 + Math.sin(x * 0.023 - y * 0.041) * 0.3 + (Math.random() - 0.5) * 0.4;
        const delay = INHALE + (WAVE_END - INHALE) * Math.max(0, Math.min(1, diag * 0.84 + noise * 0.12 + 0.04));
        const dur = (fleck ? 760 : 800) + Math.random() * 150;
        const sway = 6 + Math.random() * 6;
        const sizeVar = fleck ? 0.7 + Math.random() * 0.4 : 0.75 + Math.random() * 0.5;
        const reach = ds * sizeVar * 0.75 + sway * 0.71 + 2;
        const driftX = Math.max(0, Math.min(55 + Math.random() * 60, maxRight - x - reach));
        const driftY = Math.max(-(60 + Math.random() * 45), -(y + PAD_TOP - reach - 10));
        buf[idx] = sx; buf[idx + 1] = sy; buf[idx + 2] = ss;
        buf[idx + 3] = x; buf[idx + 4] = y; buf[idx + 5] = ds;
        buf[idx + 6] = delay; buf[idx + 7] = dur;
        buf[idx + 8] = driftX; buf[idx + 9] = driftY;
        buf[idx + 10] = sway; buf[idx + 11] = Math.random() * 6.2832;
        buf[idx + 12] = (Math.random() * 2 - 1) * 0.244;
        buf[idx + 13] = sizeVar;
        end = Math.max(end, delay + dur);
      };
      for (let r = 0; r < GRID; r++) {
        for (let c = 0; c < GRID; c++) {
          const diag = (c + (GRID - 1 - r)) / (2 * (GRID - 1));
          if (Math.random() < 0.12) {
            for (let q = 0; q < 4; q++) {
              const fx = q & 1, fy = q >> 1;
              pushShard(c * sc + fx * sc / 2, r * sc + fy * sc / 2, sc / 2,
                c * cell + (fx + 0.5) * cell / 2, r * cell + (fy + 0.5) * cell / 2, cell / 2, diag, true);
            }
          } else {
            pushShard(c * sc, r * sc, sc, (c + 0.5) * cell, (r + 0.5) * cell, cell, diag, false);
          }
        }
      }
      const st = { raf: 0, t: 0, last: performance.now(), speed: 1, end };
      dispState = st;
      dispCanvas.classList.add('active');
      const half = size / 2;
      const frame = (now) => {
        st.t += Math.min(48, now - st.last) * st.speed;
        st.last = now;
        const t = st.t;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, dispCanvas.width, dispCanvas.height);
        if (t >= st.end) {
          dispState = null;
          dispCanvas.classList.remove('active');
          return;
        }
        const K = 1 - 0.015 * smooth(t / INHALE);
        const oy = PAD_TOP * dpr;
        if (t < INHALE) {
          ctx.setTransform(dpr * K, 0, 0, dpr * K, half * (1 - K) * dpr, oy + half * (1 - K) * dpr);
          ctx.drawImage(snap, 0, 0, SNAP, SNAP, 0, 0, size, size);
          const sheen = 0.09 * Math.sin(Math.PI * t / INHALE);
          const g = ctx.createLinearGradient(0, size, size, 0);
          g.addColorStop(0, 'rgba(255,255,255,0)');
          g.addColorStop(0.5, `rgba(255,255,255,${sheen.toFixed(3)})`);
          g.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.globalCompositeOperation = 'source-atop';
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, size, size);
          ctx.globalCompositeOperation = 'source-over';
        } else {
          for (let i = 0; i < n; i++) {
            const idx = i * STRIDE;
            const p = (t - buf[idx + 6]) / buf[idx + 7];
            if (p >= 1) continue;
            const bx = half + (buf[idx + 3] - half) * K;
            const by = half + (buf[idx + 4] - half) * K;
            if (p <= 0) {
              const s = buf[idx + 5] * K + 0.6;
              ctx.setTransform(dpr, 0, 0, dpr, bx * dpr, oy + by * dpr);
              ctx.globalAlpha = 1;
              ctx.drawImage(snap, buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 2], -s / 2, -s / 2, s, s);
              continue;
            }
            const e = p * p;
            const env = Math.sin(Math.PI * p) * Math.sin(buf[idx + 11] + p * 5.0) * buf[idx + 10] * 0.71;
            const x = bx + buf[idx + 8] * e + env;
            const y = by + buf[idx + 9] * e - 8 * p + env;
            const s = buf[idx + 5] * K * (1 + (buf[idx + 13] - 1) * smooth(p * 3)) * (1 - 0.3 * e);
            const a = buf[idx + 12] * (0.3 + 0.7 * e);
            const cs = Math.cos(a) * dpr, sn = Math.sin(a) * dpr;
            ctx.setTransform(cs, sn, -sn, cs, x * dpr, oy + y * dpr);
            ctx.globalAlpha = p < 0.55 ? 1 : 1 - smooth((p - 0.55) / 0.45);
            ctx.drawImage(snap, buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 2], -s / 2, -s / 2, s, s);
          }
          ctx.globalAlpha = 1;
        }
        st.raf = requestAnimationFrame(frame);
      };
      frame(st.last);
      return true;
    };

    const commitArt = (nextKey, nextSrc, img) => {
      const now = performance.now();
      const quick = now - lastSwapAt < 300;
      const sameTrackUpgrade = Boolean(curArtKey && curArtKey === nextKey);
      lastSwapAt = now;
      const old = curImg;
      curImg = img;
      curArtKey = nextKey;
      curArtSrc = nextSrc;

      let entryMode = 'emerge';
      if (sameTrackUpgrade) {
        // Same song upgrading from SMTC thumbnail to HD NetEase cover: crisp crossfade, no second dispersal
        entryMode = 'fade';
      } else if (dispState) {
        dispState.speed = 1.8;
        entryMode = quick ? 'fade' : 'wind';
      } else if (old && !quick && box.offsetParent !== null && startDispersal(old)) {
        entryMode = 'wind';
      } else {
        entryMode = old ? 'fade' : 'emerge';
      }

      if (img && nextSrc) {
        shadowRgb = sampleCoverShadow(img);
        const pal = extractFluidPalette(img);
        lastCoverPalette = pal || FALLBACK_PALETTE;
        if (!inStandby) paintPalette(lastCoverPalette);
        const tintStr = shadowRgb ? `${shadowRgb[0]},${shadowRgb[1]},${shadowRgb[2]}` : '255,244,224';
        box.style.setProperty('--ad-glow-tint', tintStr);
        setArtColor(shadowRgb ? `${shadowRgb[0]}, ${shadowRgb[1]}, ${shadowRgb[2]}` : null);

        coverImg.src = nextSrc;
        coverImg.classList.add('on');
        coverImg.classList.remove('pending');
        coverEmpty.hidden = true;
        haloImg.src = nextSrc;
        haloImg.classList.add('has-art');

        if (typeof coverImg.animate === 'function' && !reducedMotion()) {
          if (entryMode === 'fade') {
            coverImg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
          } else if (entryMode === 'wind') {
            coverImg.animate(
              [{ transform: 'scale(0.985)', filter: 'blur(7px)', opacity: 0 }, { transform: 'scale(1)', filter: 'blur(0px)', opacity: 1 }],
              { duration: 1000, delay: 320, easing: EASE, fill: 'backwards' }
            );
          } else {
            coverImg.animate(
              [{ transform: 'scale(1.025)', filter: 'blur(6px)', opacity: 0.4 }, { transform: 'scale(1)', filter: 'blur(0px)', opacity: 1 }],
              { duration: 800, easing: EASE }
            );
          }
        }
        const mCtx = mosaicCanvas.getContext('2d');
        if (mCtx) {
          const side = Math.min(img.naturalWidth, img.naturalHeight);
          mCtx.imageSmoothingEnabled = false;
          mCtx.clearRect(0, 0, MOSAIC, MOSAIC);
          mCtx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, MOSAIC, MOSAIC);
        }
      } else {
        shadowRgb = null;
        lastCoverPalette = null;
        paintPalette(FALLBACK_PALETTE);
        box.style.removeProperty('--ad-glow-tint');
        setArtColor(null);
        coverImg.classList.remove('on', 'pending');
        coverImg.removeAttribute('src');
        coverEmpty.hidden = false;
        haloImg.classList.remove('has-art');
        mosaicCanvas.classList.remove('slumber');
      }
      applyShadow(!!media?.playing);
    };

    const setArtSource = (key, src) => {
      clearTimeout(emptyArtTimer);
      if (!src) {
        if (curImg) emptyArtTimer = setTimeout(() => commitArt('', '', null), EMPTY_DEBOUNCE);
        return;
      }
      if (curArtSrc === src) {
        curArtKey = key;
        coverImg.classList.remove('pending');
        return;
      }
      if (curImg) coverImg.classList.add('pending');
      const gen = ++artLoadGen;
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
      const done = () => {
        if (gen !== artLoadGen) return;
        commitArt(key, src, img.naturalWidth ? img : null);
      };
      (typeof img.decode === 'function' ? img.decode() : Promise.reject()).then(done, () => {
        if (img.complete) done();
        else { img.onload = done; img.onerror = done; }
      });
    };

    const syncSlumber = (playing) => {
      clearTimeout(slumberTimer);
      if (playing || !curImg) {
        mosaicCanvas.classList.remove('slumber');
        return;
      }
      slumberTimer = setTimeout(() => {
        if (!media?.playing && curImg) mosaicCanvas.classList.add('slumber');
      }, 3000);
    };

    /* ── 7. Cover Gesture (Tap Play/Pause, Double-Tap Heart, Swipe Prev/Next) ─ */
    let coverFeedbackTimer = 0;
    let likeToastTimer = 0;
    let likeBusy = false;
    let pendingTap = null;

    const showCoverFeedback = (kind) => {
      clearTimeout(coverFeedbackTimer);
      const pill = h('div', 'adl-cover-feedback adl-glass' + (kind === 'heart' ? ' heart' : ''));
      if (kind === 'play') pill.append(ICONS.play());
      else if (kind === 'pause') pill.append(ICONS.pause());
      else if (kind === 'heart') pill.append(ICONS.heart(true));
      else pill.textContent = kind;
      feedbackWrap.replaceChildren(pill);
      coverFeedbackTimer = setTimeout(() => feedbackWrap.replaceChildren(), 850);
    };

    const showLikeToast = (msg) => {
      clearTimeout(likeToastTimer);
      likeToastEl.textContent = msg;
      likeToastEl.hidden = false;
      likeToastTimer = setTimeout(() => { likeToastEl.hidden = true; }, 2600);
    };

    const triggerLikeToggle = async () => {
      if (likeBusy || !media?.canLike) return;
      likeBusy = true;
      haptic();
      const wasLiked = !!media.isLiked;
      heartBtn.classList.remove('pop');
      void heartBtn.offsetWidth;
      heartBtn.classList.add('pop');
      try {
        const res = await api('/media/like', 'POST', 3000);
        if (res && typeof res === 'object' && 'media' in res && res.media) setMediaState(res.media);
        if (res?.status === 'hotkey_not_registered') {
          showLikeToast('请在网易云 设置 → 快捷键 启用「全局快捷键」');
        } else if (res?.status === 'access_denied') {
          showLikeToast('权限不足，请在普通桌面权限下运行 PhoneBox');
        } else if (res?.ok || res?.status === 'sent') {
          showLikeToast(wasLiked ? '已取消红心' : '已收藏到我喜欢的音乐');
        } else {
          showLikeToast('红心触发失败，请确认网易云正在播放');
        }
      } catch (_) {
        showLikeToast('红心操作超时，请重试');
      } finally {
        setTimeout(() => { likeBusy = false; }, 500);
      }
    };

    heartBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void triggerLikeToggle();
    });

    const clearPendingTap = () => {
      if (pendingTap) { clearTimeout(pendingTap.timer); pendingTap = null; }
    };

    const sendMediaAction = async (action, ms) => {
      haptic();
      if (action === 'playpause' && media) {
        media.posMs = mediaPosMs(media);
        media.playing = !media.playing;
        media.at = performance.now();
        syncPlayState();
      }
      if (media?.phone) {
        phoneMediaControl(action, ms);
        return;
      }
      try {
        const qs = ms != null ? `?ms=${Math.round(ms)}` : '';
        const res = await api(`/media/${action}${qs}`, 'POST');
        if (res && typeof res === 'object' && 'media' in res) setMediaState(res.media);
        invalidateDeckState();
        emit('tick');
      } catch (_) {}
    };

    let coverPress = null;
    const resetCoverDrag = () => {
      coverPress = null;
      gestureCover.classList.remove('dragging');
      gestureShift.style.transform = '';
    };
    gestureCover.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      if (e.clientX < 24 || e.clientX > window.innerWidth - 24) return;
      e.stopPropagation();
      gestureCover.setPointerCapture?.(e.pointerId);
      coverPress = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      gestureCover.classList.add('dragging');
    });
    gestureCover.addEventListener('pointermove', (e) => {
      if (!coverPress || coverPress.id !== e.pointerId) return;
      const dx = e.clientX - coverPress.x, dy = e.clientY - coverPress.y;
      if (Math.hypot(dx, dy) >= 12) coverPress.moved = true;
      if (Math.abs(dx) > Math.abs(dy)) {
        e.stopPropagation();
        const clamped = Math.max(-28, Math.min(28, dx));
        gestureShift.style.transform = `translateX(${clamped}px)`;
      } else {
        gestureShift.style.transform = '';
      }
    });
    gestureCover.addEventListener('pointerup', (e) => {
      if (!coverPress || coverPress.id !== e.pointerId) return;
      const start = coverPress;
      resetCoverDrag();
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        e.stopPropagation();
        clearPendingTap();
        const next = dx < 0;
        showCoverFeedback(next ? '下一首' : '上一首');
        sendMediaAction(next ? 'next' : 'prev');
      } else if (!start.moved && Math.hypot(dx, dy) < 12) {
        const now = performance.now();
        if (media?.canLike && pendingTap && now - pendingTap.time <= COVER_TAP_MS) {
          clearPendingTap();
          showCoverFeedback('heart');
          void triggerLikeToggle();
        } else if (media?.canLike) {
          clearPendingTap();
          pendingTap = {
            time: now,
            timer: setTimeout(() => {
              pendingTap = null;
              const willPlay = !media?.playing;
              showCoverFeedback(willPlay ? 'play' : 'pause');
              sendMediaAction('playpause');
            }, COVER_TAP_MS),
          };
        } else {
          const willPlay = !media?.playing;
          showCoverFeedback(willPlay ? 'play' : 'pause');
          sendMediaAction('playpause');
        }
      }
    });
    gestureCover.addEventListener('pointercancel', resetCoverDrag);

    /* ── 8. Transport, Source Lock Menu & Scrubber Controls ─ */
    prevBtn.addEventListener('click', () => sendMediaAction('prev'));
    playBtn.addEventListener('click', () => sendMediaAction('playpause'));
    nextBtn.addEventListener('click', () => sendMediaAction('next'));

    const buildSourceMenu = () => {
      const preferred = media?.preferredSource || 'auto';
      const set = new Set(['NetEase Music']);
      for (const s of media?.availableSources || []) if (s) set.add(s);
      if (media?.app) set.add(media.app);
      if (preferred !== 'auto') set.add(preferred);
      const opts = ['auto', ...set];

      sourceMenu.replaceChildren(h('div', 'adl-menu-cap', '默认媒体源'));
      for (const src of opts) {
        const active = preferred.toLowerCase() === src.toLowerCase();
        const btn = h('button', 'adl-source-item' + (active ? ' active' : ''),
          h('span', null, friendlySourceName(src)),
          active ? ICONS.check() : '');
        btn.type = 'button';
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          haptic();
          closePopovers();
          try {
            const res = await api('/media/source?source=' + encodeURIComponent(src), 'POST');
            if (res && typeof res === 'object' && 'media' in res && res.media) setMediaState(res.media);
            invalidateDeckState();
            emit('tick');
          } catch (_) {}
        });
        sourceMenu.append(btn);
      }
    };

    sourceBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (media?.phone) return;
      const willOpen = sourceMenu.hidden;
      closePopovers();
      if (willOpen) {
        buildSourceMenu();
        sourceMenu.hidden = false;
        backdrop.hidden = false;
      }
    });

    let scrub = null;
    const canSeek = () => !!(media && media.durMs > 0 && media.canSeek);
    const msFromClientX = (clientX) => {
      const r = barTrack.getBoundingClientRect();
      return Math.round(Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * (media?.durMs || 0));
    };
    const paintProgress = (posMs, durMs) => {
      const d = Math.max(0, durMs || 0);
      const p = Math.max(0, Math.min(d || posMs, posMs || 0));
      barFill.style.width = d > 0 ? `${(p / d) * 100}%` : '0%';
      posTimeEl.textContent = fmtMs(p);
      remTimeEl.textContent = `-${fmtMs(Math.max(0, d - p))}`;
    };
    barHit.addEventListener('pointerdown', (e) => {
      if (!canSeek()) return;
      e.stopPropagation();
      barHit.setPointerCapture?.(e.pointerId);
      scrub = { id: e.pointerId, ms: msFromClientX(e.clientX) };
      scrubberEl.classList.add('scrubbing');
      paintProgress(scrub.ms, media.durMs);
    });
    barHit.addEventListener('pointermove', (e) => {
      if (!scrub || scrub.id !== e.pointerId) return;
      e.stopPropagation();
      scrub.ms = msFromClientX(e.clientX);
      paintProgress(scrub.ms, media?.durMs || 0);
    });
    const finishScrub = (commit) => {
      if (!scrub) return;
      const target = scrub.ms;
      scrub = null;
      scrubberEl.classList.remove('scrubbing');
      if (!commit || !canSeek()) return;
      media.posMs = target;
      media.at = performance.now();
      media.hold = performance.now() + 2500;
      sendMediaAction('seek', target);
      followLyrics(true);
    };
    barHit.addEventListener('pointerup', (e) => { if (scrub?.id === e.pointerId) finishScrub(true); });
    barHit.addEventListener('pointercancel', () => finishScrub(false));

    /* ── 9. Volume + Audio Output Device Switcher Popover ─── */
    let volOpen = false, outputsOpen = false, volDragging = false, volCloseTimer = 0, volSendTimer = 0, lastVolSent = 0;

    const getAudioState = () => {
      if (media?.phone) return phoneAudio();
      return D.state?.mediaAudio || D.state?.audio || null;
    };
    const setVolIcon = (btn, v, muted) => {
      btn.replaceChildren((muted || v === 0) ? ICONS.volMute() : v < 50 ? ICONS.volLow() : ICONS.volHigh());
    };
    const syncVolumeUi = () => {
      if (!volumeAllowed) return;
      const a = getAudioState();
      const muted = !!a?.muted;
      const v = a ? Math.round(Number(a.volume) || 0) : 50;
      if (!volDragging) {
        const shown = muted ? 0 : v;
        volRange.value = String(shown);
        volRange.style.setProperty('--fill', `${shown}%`);
        volValEl.textContent = muted ? '—' : String(v);
        setVolIcon(volToggleBtn, shown, muted);
        setVolIcon(volMuteBtn, shown, muted);
      }
    };

    const closePopovers = () => {
      clearTimeout(volCloseTimer);
      toolsMenu.hidden = true;
      toolsBtn.classList.remove('open');
      sourceMenu.hidden = true;
      volPop.hidden = true;
      volToggleBtn.classList.remove('open');
      outputsMenu.hidden = true;
      outputToggleBtn.classList.remove('open');
      queuePop.hidden = true;
      queueBtn.classList.remove('open');
      queueOpen = false;
      volOpen = false;
      outputsOpen = false;
      backdrop.hidden = true;
    };
    const armVolClose = (ms = 4500) => {
      clearTimeout(volCloseTimer);
      if (!volDragging) volCloseTimer = setTimeout(closePopovers, ms);
    };

    /* ── 9b. Playlist sheet: the desktop player's queue ───── */
    const fmtTrackTime = (ms) => {
      const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };

    /** A NetEase cover URL, HTTPS and asked for as a 120 px thumb: the full-size one is 500 KB and wakes the radio. */
    const thumbUrl = (url) => {
      const s = String(url || '').trim();
      if (!s) return '';
      const https = s.replace(/^http:\/\//i, 'https://');
      return /[?&]param=/i.test(https) ? https : `${https}${https.includes('?') ? '&' : '?'}param=120y120`;
    };

    const markQueueFailed = (row) => {
      row.classList.add('is-failed');
      const artistEl = row.querySelector('.adl-queue-artist');
      if (artistEl) artistEl.textContent = '这台播放器没接住直达点歌 · 用下面的下一首';
    };

    const renderQueue = () => {
      const head = h('div', 'adl-queue-head',
        h('span', 'adl-queue-cap', queueItems.length ? `播放队列 · ${queueItems.length} 首` : '播放队列'),
        h('button', 'adl-queue-refresh', ICONS.refresh()));
      head.lastChild.type = 'button';
      head.lastChild.title = '重新读取队列';
      head.lastChild.addEventListener('click', (e) => { e.stopPropagation(); haptic(); loadQueue(true); });

      if (!queueItems.length) {
        queuePop.replaceChildren(head, h('div', 'adl-queue-empty',
          '没读到播放队列。让电脑上的网易云在播放，再点右上角刷新。'));
        return;
      }

      const curTitle = String(media?.title || '').trim();
      const curArtist = String(media?.artist || '').trim();
      const listEl = h('div', 'adl-queue-list');
      queueItems.forEach((it, i) => {
        const id = String(it.id || '');
        const current = (queueCurrentId && id === queueCurrentId)
          || (!queueCurrentId && curTitle && it.title === curTitle && (!curArtist || (it.artist || '').includes(curArtist)));
        const art = thumbUrl(it.cover);
        const row = h('button', 'adl-queue-item' + (current ? ' is-current' : ''));
        row.type = 'button';
        row.dataset.id = id;
        row.dataset.title = it.title || '';
        row.append(
          h('span', 'adl-queue-idx', current ? '♪' : String(i + 1).padStart(2, '0')),
          art ? h('img', 'adl-queue-art') : h('span', 'adl-queue-art'),
          h('span', 'adl-queue-meta',
            h('span', 'adl-queue-title', it.title || '未知曲目'),
            h('span', 'adl-queue-artist', [it.artist, it.album].filter(Boolean).join(' · ') || '未知艺人')),
          h('span', 'adl-queue-dur', fmtTrackTime(it.durationMs)));
        if (art) {
          const img = row.querySelector('.adl-queue-art');
          img.src = art;
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
        }
        row.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!id || row.classList.contains('is-sending')) return;
          haptic();
          row.classList.add('is-sending');
          const targetTitle = it.title || '';
          const before = String(media?.title || '');
          try {
            await api(`/media/song/${encodeURIComponent(id)}`, 'POST', 8000);
          } catch (_) {
            row.classList.remove('is-sending');
            markQueueFailed(row);
            return;
          }
          row.classList.remove('is-sending');
          // the shell hands the URL over either way; only the player's own title says whether it really switched
          setTimeout(() => {
            if (targetTitle && String(media?.title || '') === targetTitle) {
              queueCurrentId = id;
              const rows = listEl.querySelectorAll('.adl-queue-item');
              rows.forEach((el, k) => {
                el.classList.toggle('is-current', el.dataset.id === id);
                const idxEl = el.querySelector('.adl-queue-idx');
                if (idxEl) idxEl.textContent = el.dataset.id === id ? '♪' : String(k + 1).padStart(2, '0');
              });
            } else if (targetTitle && before !== targetTitle) {
              markQueueFailed(row);
            }
            emit('tick');
          }, 1600);
        });
        listEl.append(row);
      });

      const transport = (icon, label, action) => {
        const b = h('button', 'adl-queue-act', icon);
        b.type = 'button';
        b.title = label;
        b.setAttribute('aria-label', label);
        b.addEventListener('click', (e) => { e.stopPropagation(); haptic(); sendMediaAction(action); });
        return b;
      };
      const controls = h('div', 'adl-queue-ctrl',
        transport(ICONS.prev(), '上一首', 'prev'),
        transport(ICONS.play(), '播放 / 暂停', 'playpause'),
        transport(ICONS.next(), '下一首', 'next'));

      queuePop.replaceChildren(head, listEl, controls);
      const active = listEl.querySelector('.adl-queue-item.is-current');
      if (active) requestAnimationFrame(() => { listEl.scrollTop = Math.max(0, active.offsetTop - listEl.clientHeight / 2 + active.offsetHeight / 2); });
    };

    const loadQueue = async (force = false) => {
      if (queueBusy || (!force && queueItems.length && Date.now() - queueAt < 15_000)) return;
      queueBusy = true;
      queuePop.classList.add('is-loading');
      try {
        const d = await api('/playlist', 'GET', 9000);
        queueItems = Array.isArray(d?.items) ? d.items : [];
        queueCurrentId = String(d?.current || '');
        queueAt = Date.now();
      } catch (_) {
        queueItems = [];
        queueCurrentId = '';
      }
      queueBusy = false;
      queuePop.classList.remove('is-loading');
      if (queueOpen) renderQueue();
    };

    queueBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (queueOpen) { closePopovers(); return; }
      closePopovers();
      haptic();
      queueOpen = true;
      queuePop.hidden = false;
      queueBtn.classList.add('open');
      backdrop.hidden = false;
      renderQueue();
      loadQueue(!queueItems.length);
    });

    const loadAudioOutputs = async () => {
      if (media?.phone) { outputToggleBtn.hidden = true; return; }
      try {
        const st = await api('/controls/state', 'GET', 3500);
        const devices = (st?.audio?.devices || []).filter((d) => String(d.direction || 'output').toLowerCase() !== 'input');
        if (devices.length < 2) { outputToggleBtn.hidden = true; return; }
        outputToggleBtn.hidden = false;
        const active = devices.find((d) => d.isDefault) || devices[0];
        const kind = deviceKind(active?.name);
        outputToggleBtn.replaceChildren(kind === 'headphones' ? ICONS.headphones() : kind === 'display' ? ICONS.monitor() : ICONS.speaker());

        outputsMenu.replaceChildren(h('div', 'adl-menu-cap', '输出设备'));
        for (const dev of devices) {
          const dk = deviceKind(dev.name);
          const item = h('button', 'adl-output-item',
            dk === 'headphones' ? ICONS.headphones() : dk === 'display' ? ICONS.monitor() : ICONS.speaker(),
            h('span', 'adl-output-name', dev.name),
            dev.isDefault ? h('span', 'adl-output-check', ICONS.check()) : '');
          item.type = 'button';
          item.title = dev.name;
          item.addEventListener('click', async () => {
            haptic();
            try {
              await api(`/controls/command/default?id=${encodeURIComponent(dev.id)}&op=all`, 'POST', 3500);
              invalidateDeckState();
            } catch (_) {}
            outputsMenu.hidden = true;
            outputsOpen = false;
            outputToggleBtn.classList.remove('open');
            armVolClose(3500);
            setTimeout(loadAudioOutputs, 350);
          });
          outputsMenu.append(item);
        }
      } catch (_) {
        outputToggleBtn.hidden = true;
      }
    };

    const sendVolume = (level) => {
      if (media?.phone) { phoneVolume(level); return; }
      const path = (D.state?.mediaAudio ? '/media/volume' : '/volume') + '?level=' + level;
      api(path, 'POST').catch(() => {});
    };

    if (volumeAllowed) {
      volToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (volOpen) { closePopovers(); return; }
        closePopovers();
        volOpen = true;
        volPop.hidden = false;
        volToggleBtn.classList.add('open');
        backdrop.hidden = false;
        syncVolumeUi();
        loadAudioOutputs();
        armVolClose(5000);
      });
      volMuteBtn.addEventListener('click', async () => {
        haptic();
        if (media?.phone) { phoneMute(); setTimeout(() => emit('state'), 150); armVolClose(); return; }
        try {
          const path = D.state?.mediaAudio ? '/media/volume?op=mute' : '/volume?op=mute';
          const a = await api(path, 'POST');
          if (a && typeof a === 'object') {
            if (a.perApp) D.state.mediaAudio = a;
            else D.state.audio = a;
            emit('state');
          }
        } catch (_) {}
        armVolClose();
      });
      volRange.addEventListener('pointerdown', (e) => { e.stopPropagation(); volDragging = true; clearTimeout(volCloseTimer); });
      volRange.addEventListener('input', (e) => {
        e.stopPropagation();
        const val = Math.max(0, Math.min(100, Math.round(Number(volRange.value) || 0)));
        volRange.style.setProperty('--fill', `${val}%`);
        volValEl.textContent = String(val);
        setVolIcon(volToggleBtn, val, val === 0);
        setVolIcon(volMuteBtn, val, val === 0);
        const now = performance.now();
        const wait = 40 - (now - lastVolSent);
        if (wait <= 0) {
          clearTimeout(volSendTimer);
          lastVolSent = now;
          sendVolume(val);
        } else if (!volSendTimer) {
          volSendTimer = setTimeout(() => {
            volSendTimer = 0;
            lastVolSent = performance.now();
            sendVolume(Math.max(0, Math.min(100, Math.round(Number(volRange.value) || 0))));
          }, wait);
        }
      });
      const endVolDrag = () => {
        if (!volDragging) return;
        volDragging = false;
        clearTimeout(volSendTimer);
        volSendTimer = 0;
        sendVolume(Math.max(0, Math.min(100, Math.round(Number(volRange.value) || 0))));
        armVolClose(outputsOpen ? 8000 : 4000);
      };
      volRange.addEventListener('pointerup', endVolDrag);
      volRange.addEventListener('pointercancel', endVolDrag);
      volRange.addEventListener('change', endVolDrag);

      outputToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        outputsOpen = !outputsOpen;
        outputsMenu.hidden = !outputsOpen;
        outputToggleBtn.classList.toggle('open', outputsOpen);
        armVolClose(8000);
      });
    }

    toolsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = toolsMenu.hidden;
      closePopovers();
      if (open) {
        toolsMenu.hidden = false;
        toolsBtn.classList.add('open');
        backdrop.hidden = false;
      }
    });
    backdrop.addEventListener('click', closePopovers);

    const applyOffset = (next) => {
      lyricOffsetMs = Math.max(-5000, Math.min(5000, Math.round(next)));
      offsetVal.textContent = formatOffsetLabel(lyricOffsetMs);
      savePrefs();
      followLyrics(true);
    };
    offsetMinus.addEventListener('click', () => applyOffset(lyricOffsetMs - 500));
    offsetPlus.addEventListener('click', () => applyOffset(lyricOffsetMs + 500));
    offsetVal.addEventListener('click', () => applyOffset(defaultOffset));

    transBtn.addEventListener('click', () => {
      showTranslation = !showTranslation;
      transPill.textContent = showTranslation ? '开' : '关';
      transPill.classList.toggle('on', showTranslation);
      savePrefs();
      renderLyricsDom();
    });

    rhythmBtn.addEventListener('click', () => {
      lyricRhythm = !lyricRhythm;
      rhythmPill.textContent = lyricRhythm ? '开' : '关';
      rhythmPill.classList.toggle('on', lyricRhythm);
      box.classList.toggle('has-rhythm', lyricRhythm);
      savePrefs();
    });

    /* ── 10. Poetic Bilingual Synced Lyrics Engine ────────── */
    let trackId = '';
    let lyricsResult = null;
    let lyricsStatus = 'none'; // none | loading | synced | plain | not_found | off | error
    let lines = [];
    let lineEls = [];
    let activeIdx = -2;
    let prelitIdx = -2;
    let scrollOffset = 0;
    let requestGen = 0;
    let retryAt = 0;
    let loadingTimer = 0;
    let showCalmLoading = false;
    let rafId = 0;

    const trackKeyOf = (m) => (m?.title && !m.phone ? [m.app, m.title, m.artist, m.album, m.durMs].join('\n') : '');

    const measureAndScroll = (jump = false) => {
      if (lyricsStatus !== 'synced' || !lineEls.length) return;
      const idx = Math.max(0, activeIdx);
      const el = lineEls[idx];
      if (!el || !lyricsMask.clientHeight) return;
      const anchor = lyricsMask.clientHeight * 0.38;
      const padBottom = parseFloat(getComputedStyle(el).paddingBottom) || 0;
      scrollOffset = anchor - (el.offsetTop + (el.offsetHeight - padBottom) / 2);

      const pos = media ? mediaPosMs(media) + lyricOffsetMs : 0;
      for (let i = 0; i < lineEls.length; i++) {
        const row = lineEls[i];
        const dist = activeIdx < 0 ? i + 1 : Math.abs(i - activeIdx);
        const isActive = i === activeIdx;
        const justDone = activeIdx >= 0 && i === activeIdx - 1;
        const untilStart = lines[i].timeMs - pos;
        const prelit = i === activeIdx + 1 && untilStart > 0 && untilStart <= PRELIGHT_MS;
        const baseOpacity = isActive ? 1 : dist === 1 ? 0.36 : Math.max(0.12, 0.28 - (dist - 1) * 0.055);
        const opacity = prelit ? Math.min(1, baseOpacity + 0.18) : baseOpacity;
        const releaseMs = justDone ? INK_DRY_MS : prelit ? PRELIGHT_MS : 560;
        const delay = jump ? 0 : Math.min(dist, 6) * 32;

        row.classList.toggle('is-active', isActive);
        row.style.opacity = String(opacity);
        row.style.transition = jump
          ? 'none'
          : `transform 680ms ${EASE} ${delay}ms, opacity ${releaseMs}ms ${EASE} ${delay}ms`;
        row.style.transform = `translate3d(0, ${scrollOffset}px, 0)`;
        const textEl = row.firstChild;
        if (textEl) textEl.style.transitionDuration = `${justDone ? INK_DRY_MS : 560}ms`;
      }
    };

    const followLyrics = (jump = false) => {
      if (lyricsStatus !== 'synced' || !lines.length || !media) return;
      const pos = mediaPosMs(media) + lyricOffsetMs;
      const nextActive = findActiveIndex(lines, pos);
      const nextLine = lines[nextActive + 1];
      const nextPrelit = nextLine && (nextLine.timeMs - pos > 0) && (nextLine.timeMs - pos <= PRELIGHT_MS) ? nextActive + 1 : -1;
      if (nextActive === activeIdx && nextPrelit === prelitIdx && !jump) return;
      activeIdx = nextActive;
      prelitIdx = nextPrelit;
      measureAndScroll(jump);
    };

    const renderEmpty = (title, artist, subText, withDot = false) => {
      lyricsMask.hidden = true;
      plainScroll.hidden = true;
      emptyState.hidden = false;
      emptyTitle.textContent = title || '未在播放';
      emptyArtist.textContent = artist || '';
      emptyArtist.hidden = !artist;
      emptySub.replaceChildren();
      if (withDot) emptySub.append(h('span', 'adl-breathe-dot'));
      if (subText) emptySub.append(h('span', null, subText));
      emptySub.hidden = !subText;
    };

    const renderLyricsDom = () => {
      lineEls = [];
      activeIdx = -2;
      prelitIdx = -2;
      const hasTrans = lines.some((l) => Boolean(l.translation));
      transBtn.hidden = !hasTrans;
      offsetRow.hidden = lyricsStatus !== 'synced';
      rhythmBtn.hidden = lyricsStatus !== 'synced';
      toolsWrap.hidden = false;

      if (!media || !media.title) {
        renderEmpty('未在播放', '打开音乐播放器即可自动呈现流体歌词', '');
        return;
      }
      if (lyricsStatus === 'loading') {
        if (showCalmLoading) renderEmpty(media.title, media.artist, '静候歌词同步', true);
        else renderEmpty(media.title, media.artist, '');
        return;
      }
      if (lyricsStatus === 'off') {
        renderEmpty(media.title, media.artist, '请在设置中开启歌词查询');
        return;
      }
      if (lyricsStatus === 'synced' && lines.length > 0 && Number(media.durMs) > 0) {
        emptyState.hidden = true;
        plainScroll.hidden = true;
        lyricsMask.hidden = false;
        const seekOn = canSeek();
        const frag = document.createDocumentFragment();
        lines.forEach((line, i) => {
          const next = lines[i + 1];
          const gap = next ? Math.max(0, next.timeMs - line.timeMs) : 0;
          const breath = next ? breathT(gap) : 0.5;
          const interlude = Boolean(next) && gap > INTERLUDE_MS;
          const row = h('div', 'adl-lyric-line' + (interlude ? ' is-interlude' : '') + (seekOn ? ' seekable' : ''));
          row.style.setProperty('--breath', breath.toFixed(3));
          row.style.setProperty('--rest', interlude ? restT(gap).toFixed(3) : '0');
          row.append(h('div', 'adl-lyric-text', line.text || '♪'));
          if (showTranslation && line.translation) {
            row.append(h('div', 'adl-lyric-trans', line.translation));
          }
          row.addEventListener('click', () => {
            if (!canSeek()) return;
            const target = Math.max(0, Math.min(media.durMs, line.timeMs - lyricOffsetMs));
            media.posMs = target;
            media.at = performance.now();
            media.hold = performance.now() + 2500;
            sendMediaAction('seek', target);
            followLyrics(true);
          });
          lineEls.push(row);
          frag.appendChild(row);
        });
        lyricsStage.replaceChildren(frag);
        followLyrics(true);
        return;
      }
      if ((lyricsStatus === 'plain' || lyricsStatus === 'synced') && lines.length > 0) {
        emptyState.hidden = true;
        lyricsMask.hidden = true;
        plainScroll.hidden = false;
        const frag = document.createDocumentFragment();
        for (const l of lines) {
          const row = h('div', 'adl-plain-row', h('div', 'adl-plain-main', l.text));
          if (showTranslation && l.translation) row.append(h('div', 'adl-plain-sub', l.translation));
          frag.appendChild(row);
        }
        plainScroll.replaceChildren(frag);
        plainScroll.scrollTop = 0;
        return;
      }
      renderEmpty(
        media.title,
        media.artist,
        lyricsStatus === 'not_found' ? '未找到歌词 · 静享旋律'
          : lyricsStatus === 'error' ? '歌词暂不可用 · 稍后自动重试'
          : '纯音乐 · 暂无歌词'
      );
    };

    const fetchLyricsFor = async (key) => {
      const gen = ++requestGen;
      clearTimeout(loadingTimer);
      showCalmLoading = false;
      if (!lookupAllowed) {
        lyricsStatus = 'off';
        lyricsResult = null;
        lines = [];
        renderLyricsDom();
        return;
      }
      lyricsStatus = 'loading';
      lyricsResult = null;
      lines = [];
      renderLyricsDom();
      loadingTimer = setTimeout(() => {
        if (gen === requestGen && lyricsStatus === 'loading') {
          showCalmLoading = true;
          renderLyricsDom();
        }
      }, 500);

      let answer;
      try { answer = await api(`/lyrics?${wq}`, 'GET', 20_000); }
      catch (_) { answer = { status: 'error' }; }
      if (gen !== requestGen || key !== trackId) return;
      clearTimeout(loadingTimer);

      lyricsResult = answer && typeof answer === 'object' ? answer : { status: 'error' };
      const st = lyricsResult.status;
      if (st === 'off') {
        lyricsStatus = 'off'; lines = [];
      } else if (st === 'idle') {
        lyricsStatus = 'none'; lines = [];
      } else if (st === 'notfound') {
        lyricsStatus = 'not_found'; lines = [];
      } else if (st !== 'ok') {
        lyricsStatus = 'error'; lines = []; retryAt = Date.now() + 25_000;
      } else if (lyricsResult.instrumental && !lyricsResult.synced) {
        lyricsStatus = 'none'; lines = [];
      } else if (lyricsResult.synced) {
        const parsed = parseBilingualLrc(lyricsResult.synced, lyricsResult.translation || '');
        lines = parsed.lines;
        lyricsStatus = parsed.synced ? 'synced' : (lines.length ? 'plain' : 'not_found');
      } else if (lyricsResult.plain) {
        const parsed = parseBilingualLrc(lyricsResult.plain, '');
        lines = parsed.lines;
        lyricsStatus = lines.length ? 'plain' : 'not_found';
      } else {
        lyricsStatus = 'not_found'; lines = [];
      }
      renderLyricsDom();
    };

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => measureAndScroll(true))
      : null;
    ro?.observe(lyricsMask);

    /* ── 11. 60fps Live Position & Play State Sync ────────── */
    const syncPlayState = () => {
      const playing = !!media?.playing;
      box.classList.toggle('is-playing', playing);
      playBtn.replaceChildren(playing ? ICONS.pause() : ICONS.play());
      applyShadow(playing);
      syncSlumber(playing);
      if (playing && !rafId) startRaf();
    };

    const rafTick = () => {
      rafId = 0;
      if (!media || !media.playing || box.offsetParent === null) return;
      if (!scrub && media.durMs > 0) paintProgress(mediaPosMs(media), media.durMs);
      followLyrics(false);
      rafId = requestAnimationFrame(rafTick);
    };
    const startRaf = () => {
      if (!rafId && media?.playing) rafId = requestAnimationFrame(rafTick);
    };

    renderLyricsDom();

    return {
      update(kind) {
        if (kind === 'weather') { updateStandbyWeather(); return; }
        syncVolumeUi();
        const m = media;
        syncPlayState();
        evalStandby();
        updateStandbyWeather();

        if (!m) {
          titleEl.textContent = '未在播放';
          artistEl.textContent = '等待电脑播放音乐';
          sourceLabelEl.textContent = '自动跟随';
          sourceLockIcon.style.display = 'none';
          sourceBtn.classList.remove('locked');
          heartBtn.hidden = true;
          sbPillWrap.hidden = true;
          queueWrap.hidden = false;
          paintProgress(0, 0);
          setArtSource('', '');
          if (trackId !== '') {
            trackId = '';
            lyricsStatus = 'none';
            lyricsResult = null;
            lines = [];
            renderLyricsDom();
          }
          return;
        }

        sbPillWrap.hidden = !m.playing;
        // the queue lives on the computer's player: a phone playing its own media has none to show
        queueWrap.hidden = !!m.phone;
        if (m.playing) {
          sbTrack.textContent = m.artist ? `${m.title || '未知曲目'} · ${m.artist}` : (m.title || '未知曲目');
          const sbArt = (m.artId && m.phone ? phoneMediaArt(m.artId) : '') || (m.artId && !m.phone ? `${API}/art?id=${m.artId}` : '');
          if (sbArt) { sbThumb.src = sbArt; sbThumb.hidden = false; } else { sbThumb.hidden = true; }
        }

        titleEl.textContent = m.title || '未知曲目';
        artistEl.textContent = m.artist || m.album || '未知艺人';
        const preferred = m.preferredSource || 'auto';
        const isLocked = !m.phone && preferred.toLowerCase() !== 'auto';
        sourceLockIcon.style.display = isLocked ? '' : 'none';
        sourceBtn.classList.toggle('locked', isLocked);
        sourceLabelEl.textContent = friendlySourceName(m.app || preferred);

        heartBtn.hidden = !m.canLike;
        if (m.canLike) {
          const liked = !!m.isLiked;
          heartBtn.classList.toggle('liked', liked);
          heartBtn.setAttribute('aria-label', liked ? '取消红心收藏' : '收藏到我喜欢的音乐');
          heartBtn.replaceChildren(ICONS.heart(liked));
        }

        if (!scrub) paintProgress(mediaPosMs(m), m.durMs);

        // Key by track identity (without artId) so upgrading the same track's thumbnail -> HD cover crossfades cleanly
        const artKey = `${m.title}|${m.artist}|${m.durMs}`;
        const phoneArt = m.artId && m.phone ? phoneMediaArt(m.artId) : '';
        const artSrc = phoneArt || (m.artId && !m.phone ? `${API}/art?id=${m.artId}` : '');
        setArtSource(artKey, artSrc);

        const nextTrack = trackKeyOf(m);
        if (nextTrack !== trackId) {
          trackId = nextTrack;
          // a new track can mean a new queue (NetEase started something else): follow it while the sheet is open
          if (queueOpen) { queueAt = 0; if (!queueBusy) loadQueue(true); }
          if (nextTrack) fetchLyricsFor(nextTrack);
          else { lyricsStatus = 'none'; lyricsResult = null; lines = []; renderLyricsDom(); }
          return;
        }
        if (nextTrack && lyricsStatus === 'error' && Date.now() > retryAt) {
          fetchLyricsFor(nextTrack);
          return;
        }
        if (kind === 'fast' || kind === 'state') {
          followLyrics(false);
          startRaf();
        }
      },
      destroy() {
        clearInterval(clockTimer);
        clearTimeout(emptyArtTimer);
        clearTimeout(slumberTimer);
        clearTimeout(coverFeedbackTimer);
        clearTimeout(likeToastTimer);
        clearPendingTap();
        clearTimeout(volCloseTimer);
        clearTimeout(volSendTimer);
        clearTimeout(loadingTimer);
        if (rafId) cancelAnimationFrame(rafId);
        if (dispState) cancelAnimationFrame(dispState.raf);
        ro?.disconnect();
      },
    };
  },
};
