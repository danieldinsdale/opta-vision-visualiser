// ═════════════════════════════════════════════════════════════════════════════
//  Opta Vision Visualiser - animation component (single script, no build step)
//
//  Sections, in file order (search for the banner text):
//    Data & state ........ DATA, VOD video state, State, Coordinate helpers
//    Drawing ............. Pitch rendering, Entity rendering, Possession highlight,
//                          Motion tails, Events rendering, Event labels, Main render
//    Info panels ......... Phase-of-play window, Runs panel, Pressure panel,
//                          Defensive Compactness, Player hover tooltip
//    Overlays ............ Run highlights, Pressure arrows, Phase overlay,
//                          Overload overlay, Run Info, Pressure Info
//    Controls ............ Meta display + time input, Playback, Source toggles, Wiring
//    3D .................. 3D renderer (Three.js, loaded on first use)
//    Tables .............. Events, Runs and Phases tables (one open at a time)
//    Export & layout ..... Video export, Auto-fit of the host iframe
// ═════════════════════════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────────────────────
//  DATA and third-party scripts
// ─────────────────────────────────────────────────────────────────────────────
// The payload is handed over by the page that hosts this one (window.parent.OPTA_PAYLOAD, same
// origin); see web/main.js.
const D = (() => {
  try { if (window.parent !== window) return window.parent.OPTA_PAYLOAD; } catch (e) { /* cross-origin */ }
  return undefined;
})();
if (!D) throw new Error('No match data: open the visualiser page (index.html) and load a match.');

// Optional third-party scripts (3D, HLS video): vendored copies in web/vendor, set by
// vendor-config.js, so no request ever leaves the page.
const VENDOR = window.OPTA_VENDOR;

// Brand typeface: Roboto (declared in fonts/fonts.css). Canvas text uses this stack.
const FONT_SANS = '"Roboto", Calibri, "Segoe UI", Arial, sans-serif';

// ─────────────────────────────────────────────────────────────────────────────
//  VOD video state
// ─────────────────────────────────────────────────────────────────────────────
const videoWrap    = document.getElementById('video-wrap');
const rightColEl   = document.getElementById('right-col');
const offsetRow    = document.getElementById('video-offset-row');
const offsetSlider = document.getElementById('video-offset-slider');
const offsetVal    = document.getElementById('video-offset-val');
const videoOverlay = document.getElementById('video-overlay');
const hasVod = Object.keys(D.vodUrls).length > 0;

// vodPlayers[periodStr] = { el: <video element> }
// Each period has its own pre-loaded <video> element — no source-swapping needed.
const vodPlayers = {};
let vodActivePeriod = null;
let videoOffset = 0;  // frame offset — positive means video runs ahead of tracker

function loadHlsJs(callback) {
  if (window.Hls) { callback(); return; }
  const s = document.createElement('script');
  s.src = VENDOR.hls;
  s.onload = callback;
  document.head.appendChild(s);
}

function initAllVideos() {
  // Map period "1" to vod-video-1, all others to vod-video-2
  const elMap = { '1': document.getElementById('vod-video-1') };
  const el2 = document.getElementById('vod-video-2');
  Object.keys(D.vodUrls).forEach(p => { if (p !== '1') elMap[p] = el2; });

  function setupPlayer(periodStr, url, videoEl) {
    vodPlayers[periodStr] = { el: videoEl, url, hls: null };
    function doAttach() {
      if (window.Hls && Hls.isSupported() && url.includes('.m3u8')) {
        const hls = new Hls();
        hls.loadSource(url);
        hls.attachMedia(videoEl);
        vodPlayers[periodStr].hls = hls;
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) reloadPlayer(periodStr);
        });
      } else {
        videoEl.src = url;
        videoEl.load();
      }
    }
    if (url.includes('.m3u8') && !window.Hls) {
      loadHlsJs(doAttach);
    } else {
      doAttach();
    }
  }

  Object.entries(D.vodUrls).forEach(([p, url]) => {
    if (elMap[p]) setupPlayer(p, url, elMap[p]);
  });
}

function reloadPlayer(periodStr) {
  const player = vodPlayers[periodStr];
  if (!player) return;
  const { el, url } = player;
  const periodStart = D.periodStartTimes[periodStr] || 0;
  const targetTime = Math.max(0, D.meta.time[currentFi] - periodStart + videoOffset / 25.0);

  // Tear down existing HLS instance if present
  if (player.hls) { player.hls.destroy(); player.hls = null; }

  function doReattach() {
    if (window.Hls && Hls.isSupported() && url.includes('.m3u8')) {
      const hls = new Hls();
      hls.loadSource(url);
      hls.attachMedia(el);
      player.hls = hls;
      hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) reloadPlayer(periodStr); });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        el.currentTime = targetTime;
        if (isPlaying) { el.playbackRate = speed; el.play().catch(() => {}); }
      });
    } else {
      el.src = url;
      el.load();
      el.addEventListener('loadedmetadata', () => {
        el.currentTime = targetTime;
        if (isPlaying) { el.playbackRate = speed; el.play().catch(() => {}); }
      }, { once: true });
    }
  }
  if (url.includes('.m3u8') && !window.Hls) { loadHlsJs(doReattach); } else { doReattach(); }
}

// Seek a player to targetTime, deferring until media metadata is available.
// Stores the latest requested position so rapid scrubs across a period boundary
// always land at the correct final frame, not an earlier intermediate one.
function _seekWhenReady(player, targetTime) {
  player._seekTarget = targetTime;
  if (player.el.readyState >= HTMLMediaElement.HAVE_METADATA) {
    player.el.currentTime = targetTime;
    if (isPlaying) { player.el.playbackRate = speed; player.el.play().catch(() => {}); }
    else player.el.pause();
  } else if (!player._seekPending) {
    player._seekPending = true;
    const apply = () => {
      player._seekPending = false;
      player.el.currentTime = player._seekTarget;
      if (isPlaying) { player.el.playbackRate = speed; player.el.play().catch(() => {}); }
      else player.el.pause();
    };
    if (player.hls) {
      player.hls.once(Hls.Events.MANIFEST_PARSED, apply);
    } else {
      player.el.addEventListener('loadedmetadata', apply, { once: true });
    }
  }
}

function syncVideo(fi) {
  if (!hasVod) return;
  const period = D.meta.period[fi];
  const periodStr = String(period);
  const player = vodPlayers[periodStr];
  if (!player) return;

  // Subtract the period's start time so targetTime is always relative to the
  // beginning of the period — matching the VOD clip fetched with time_in=0.
  const periodStart = D.periodStartTimes[periodStr] || 0;
  const targetTime = Math.max(0, D.meta.time[fi] - periodStart + videoOffset / 25.0);

  // Show the correct video element, hide the others
  if (vodActivePeriod !== periodStr) {
    Object.entries(vodPlayers).forEach(([p, pl]) => {
      pl.el.style.display = p === periodStr ? 'block' : 'none';
    });
    vodActivePeriod = periodStr;
    // Defer the seek if the manifest/metadata hasn't loaded yet for this period
    _seekWhenReady(player, targetTime);
    return;
  }

  if (isPlaying) {
    // During playback let the video run freely — only correct large drift to avoid
    // seek-induced stuttering from constant keyframe decodes.
    if (Math.abs(player.el.currentTime - targetTime) > 0.5) {
      player.el.currentTime = targetTime;
    }
  } else {
    // Paused or scrubbing: seek precisely to the current frame.
    player.el.currentTime = targetTime;
  }

  videoOverlay.textContent = 'P' + period + '  offset: ' + (videoOffset >= 0 ? '+' : '') + videoOffset + 'f';
}

if (hasVod) {
  videoWrap.classList.add('active');
  offsetRow.classList.add('active');
  initAllVideos();
  const firstPeriod = String(D.meta.period[0] || 1);
  vodActivePeriod = firstPeriod;
  // All videos except the first period start hidden
  // (their display:none inline style is set in HTML; first period's el is visible)
}

// Offset slider wiring
offsetSlider.addEventListener('input', () => {
  videoOffset = parseInt(offsetSlider.value, 10);
  offsetVal.textContent = (videoOffset >= 0 ? '+' : '') + videoOffset + ' frames';
  syncVideo(currentFi);
});
document.getElementById('btn-offset-reset').addEventListener('click', () => {
  videoOffset = 0;
  offsetSlider.value = 0;
  offsetVal.textContent = '0 frames';
  syncVideo(currentFi);
});
document.getElementById('btn-video-reload').addEventListener('click', () => {
  if (vodActivePeriod) reloadPlayer(vodActivePeriod);
});

// ─────────────────────────────────────────────────────────────────────────────
//  State
// ─────────────────────────────────────────────────────────────────────────────
const canvas  = document.getElementById('pc');
let ctx        = canvas.getContext('2d');   // swapped briefly to the static-pitch layer while it is (re)drawn
const slider  = document.getElementById('frame-slider');
const btnPlay = document.getElementById('btn-play');
const metaDiv = document.getElementById('meta-display');
const inpPeriod = document.getElementById('inp-period');
const inpMin    = document.getElementById('inp-min');
const inpSec    = document.getElementById('inp-sec');

let currentFi  = 0;
let isPlaying  = false;
let timerId    = null;
let speed      = 1.0;
let updatingTimeInputs = false;  // prevent infinite loops

// Hover tooltip state
const tooltipEl   = document.getElementById('hover-tooltip');
let hoveredEntity = null;
// Device pixel ratio of the 2D canvas. All 2D drawing code works in CSS pixels; the canvas has DPR times as
// many real pixels and the context is scaled by DPR in render(), so lines, text and shading stay sharp on
// high-density screens. Exports are produced at CSS-pixel size (the same size as before).
let DPR = 1;
let _lastMouseX   = 0;
let _lastMouseY   = 0;

// Which sources are visible (all on by default)
const visibleSources = new Set(D.sources.map(s => s.id));

// Whether the event marker is visible
let showEvents = true;


// Whether the 3D renderer is active (defaults to 2D)
let is3D = false;

// Motion tails state
let showTails  = false;
let tailLength = 50;
let overlayTextSize = 1.0;

// In-view mode — cycles through 3 states:
//   0 = all players at full alpha (default)
//   1 = hide out-of-view players entirely
//   2 = show out-of-view players at reduced alpha
let inViewMode = 0;

// Pre-compute broadcast-visible Sets for O(1) per-frame lookup
for (const entity of D.entities) {
  entity._bvSet = entity.bv ? new Set(entity.bv) : null;
}

// Pre-compute start frame index (_sf) for each run using binary search on meta.time.
// Groups frame indices by period first so the search only scans the relevant slice.
if (D.runs) {
  const _periodFiArr = {};
  for (let i = 0; i < D.meta.period.length; i++) {
    const p = String(D.meta.period[i]);
    (_periodFiArr[p] = _periodFiArr[p] || []).push(i);
  }
  for (const [period, rs] of Object.entries(D.runs)) {
    const fiArr = _periodFiArr[period] || [];
    for (const run of rs) {
      // Binary search: first fi where D.meta.time[fi] >= run.s
      let lo = 0, hi = fiArr.length - 1, found = fiArr[0] || 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (D.meta.time[fiArr[mid]] >= run.s) { found = fiArr[mid]; hi = mid - 1; }
        else lo = mid + 1;
      }
      run._sf = found;
    }
  }
}

// Source index map (for radius offset)
const srcIndexMap = {};
D.sources.forEach((s, i) => { srcIndexMap[s.id] = i; });

// Transform state (updated on resize)
let T = {};

// ─────────────────────────────────────────────────────────────────────────────
//  Coordinate helpers
// ─────────────────────────────────────────────────────────────────────────────
const MARGIN_PLAIN = 2.3;     // metres around the pitch inside the picture (the goal nets are 2 m deep, so the grass must reach past them)
const MARGIN_BOARDS = 8.0;    // with boards and crowd: grass run-off, a small gap, the 2.4 m board band, then a strip of stand with the crowd
let showBoards = false;                                              // the Effects button: boards, crowd and light; off = the plain pitch
try { localStorage.removeItem('opta-fx2'); } catch (e) { /* storage unavailable */ }   // effects always start off; clear the old saved choice
const showFx = true;
let MARGIN = showBoards ? MARGIN_BOARDS : MARGIN_PLAIN;
const GRASS_RUNOFF = 2.2;     // grass beyond the touchlines/goal lines (metres): beyond the net depth so the whole net sits on grass; stays below MARGIN so a thin dark rim remains
const BAR_COLOUR = '#14061f'; // header (scoreboard) and footer (match title) bars: the page colour, so the scoreboard floats on the page
const GOAL_W = 7.32, GOAL_NET_D = 2.0, NET_CELL = 0.3;   // goal mouth width, net depth behind the line (metres); NET_CELL is the 3D net's mesh size

// The picture is a header bar (scoreboard), the pitch with its margin, and a footer bar (match title).
// The bars have fixed pixel heights so the scoreboard stays readable at any size; the pitch scales to fit.
function setupTransform(W, H) {
  const L = D.pitch.L, Wp = D.pitch.W;
  const dataW = L + 2 * MARGIN;
  const dataH = Wp + 2 * MARGIN;
  const head = Math.round(Math.min(68, Math.max(66, H * 0.1)));
  const foot = _isExporting() ? 28 : 0;   // the match-title footer exists only in exports; on screen the picture ends at the pitch
  const sc = Math.min(W / dataW, (H - head - foot) / dataH);
  const ox = (W - dataW * sc) / 2;
  const top = Math.min((H - (head + dataH * sc + foot)) / 2, 8);   // top edge of the header bar: centred, but never more than 8 px from the top (no empty gap above the scoreboard)
  const oy = top + head;                                       // top edge of the pitch area (margin included)
  T = { sc, ox, oy, L, Wp, head, foot, top, barW: dataW * sc };
}

// Bounding box of the pitch area (including margin) in canvas pixels.
// Width/height are rounded to even numbers — required by VP9/H.264 encoders.
function pitchRect() {
  const w = Math.floor((T.L  + 2 * MARGIN) * T.sc / 2) * 2;
  const h = Math.floor((T.head + (T.Wp + 2 * MARGIN) * T.sc + T.foot) / 2) * 2;   // header + pitch + footer
  return { x: Math.round(T.ox), y: Math.round(T.top), w, h };
}

function tc(x, y) {
  return [T.ox + (x + T.L / 2 + MARGIN) * T.sc,
          T.oy + (T.Wp / 2 + MARGIN - y) * T.sc];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Pitch rendering
// ─────────────────────────────────────────────────────────────────────────────
// Pitch grass pattern, shared by the 2D canvas and the 3D scene: 10 vertical stripes.
// (PITCH_ROWS = 1 gives stripes; a larger value would make a chequerboard.)
const PITCH_COLS = 10, PITCH_ROWS = 1;
const PITCH_TILE_CSS = ['#22663a', '#1f6035'];
const PITCH_TILE_HEX = [0x22663a, 0x1f6035];

// Grass texture: a seamless greyscale tile (mean 0.86, fine detail only), repeated across the pitch and
// multiplied over the stripes. One tile is as wide as one stripe, so tiles line up with stripe edges. Because it
// darkens by its mean, the stripe colours are brightened by 1/mean first, so the average colour stays
// the two stripe greens. Until the image has loaded (or if it fails) the plain colours are used.
const TEX_MEAN = 0.86;
const TEX_URL = '../assets/grass-texture.jpg';
const TEX_IMG = new Image();
TEX_IMG.onload = () => { if (typeof currentFi !== 'undefined') render(currentFi); };
TEX_IMG.src = TEX_URL;
const texReady = () => TEX_IMG.complete && TEX_IMG.naturalWidth > 0;
const brightenHex = (hex) => {
  const c = [16, 8, 0].map((sh) => Math.min(255, Math.round(((hex >> sh) & 255) / TEX_MEAN)));
  return (c[0] << 16) | (c[1] << 8) | c[2];
};
const tileHex = (k) => (texReady() ? brightenHex(PITCH_TILE_HEX[k]) : PITCH_TILE_HEX[k]);
const texTileM = (L) => L / PITCH_COLS;            // tile size on the pitch, metres (square)
// Pattern for ctx: tile edges start at world (x0, y0) given in canvas pixels; k = canvas px per metre.
function texPattern(g, L, x0, y0, k) {
  const pat = g.createPattern(TEX_IMG, 'repeat');
  pat.setTransform(new DOMMatrix().translate(x0, y0).scale(texTileM(L) * k / TEX_IMG.naturalWidth));
  return pat;
}
const tileCss = (k) => '#' + tileHex(k).toString(16).padStart(6, '0');

// ── Advertising boards ────────────────────────────────────────────────────────
// LED perimeter boards round the pitch, drawn on the canvas so saved clips have them too. Shown "folded out": the top boards read
// upright, the bottom ones are inverted, and the end boards turn 90 degrees, so every board's logo faces the pitch. Each board runs a
// slide show keyed to the match clock (it stops when paused) and the boards are offset from one another.
const AD_BAND_IN = GRASS_RUNOFF + 0.2, AD_GAP_M = 0.25, AD_SECS = 6, AD_FADE = 0.12;
const AD_LOGOS = {};
for (const [k, f] of Object.entries({
  vw: 'opta-vision-logo-white.svg', vb: 'boards/opta-vision-dark.svg', sw: 'boards/stats-perform-white.svg',
  sb: 'boards/stats-perform-dark.svg', aw: 'boards/opta-ai-white.svg', jw: 'boards/opta-joe-white.png',
})) { const im = new Image(); im.onload = () => { if (typeof currentFi !== 'undefined') render(currentFi); }; im.src = '../assets/' + f; AD_LOGOS[k] = im; }
const AD_SLIDES = [
  { bg: ['#14061f', '#3F1568'], logo: 'vw', glow: '#6a2fb0' },
  { bg: ['#3F1568', '#9e07ae'], logo: 'sw', glow: '#9e07ae' },
  { bg: ['#14061f', '#14061f'], logo: 'aw', glow: '#3F1568', accent: true },
  { bg: ['#ffffff', '#ffffff'], logo: 'sb', glow: '#b9aed6' },
  { bg: ['#FAA51A', '#F06424'], logo: 'vb', glow: '#F06424' },
  { bg: ['#14061f', '#14061f'], logo: 'jw', glow: '#3F1568' },
  { bg: ['#ffffff', '#ffffff'], logo: 'vb', glow: '#b9aed6' },
  { bg: ['#2a1048', '#14061f'], logo: 'sw', glow: '#3F1568' },
];
let _adGrid = null, _adGridDpr = 0;
function _adGridPattern() {                                          // the LED pixel grid: a dark line down and along each 3 px cell
  if (_adGrid && _adGridDpr === DPR) return _adGrid;
  const s = Math.max(2, Math.round(3 * DPR)), c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d'); g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(s - Math.max(1, Math.round(DPR)), 0, Math.max(1, Math.round(DPR)), s); g.fillRect(0, s - Math.max(1, Math.round(DPR)), s, Math.max(1, Math.round(DPR)));
  _adGridDpr = DPR; _adGrid = ctx.createPattern(c, 'repeat');
  _adGrid.setTransform(new DOMMatrix().scale(1 / DPR));
  return _adGrid;
}
function _adSlide(s, x, y, w, h, alpha) {
  if (alpha <= 0) return;
  ctx.save(); ctx.globalAlpha = alpha;
  const g = ctx.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, s.bg[0]); g.addColorStop(1, s.bg[1]);
  ctx.fillStyle = g; ctx.fillRect(x, y, w, h);
  if (s.accent) { const a = ctx.createLinearGradient(x, 0, x + w, 0); ['#9e07ae', '#e5202f', '#f06424', '#faa51a'].forEach((c, i) => a.addColorStop(i / 3, c)); ctx.fillStyle = a; ctx.fillRect(x, y + h * 0.93, w, h * 0.07); }
  if (showFx && T.sc >= 6) { ctx.fillStyle = _adGridPattern(); ctx.fillRect(x, y, w, h); }     // LED grid sits under the logo so the logo stays crisp
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  const im = AD_LOGOS[s.logo];
  if (im.complete && im.naturalWidth) {
    let lh = h * 0.72, lw = lh * im.naturalWidth / im.naturalHeight;
    if (lw > w * 0.86) { lw = w * 0.86; lh = lw * im.naturalHeight / im.naturalWidth; }
    ctx.drawImage(im, -lw / 2, -lh / 2, lw, lh);
  }
  ctx.restore();
}
// Light spill from each board: a fan that widens with distance and fades out (fixed look, not user-adjustable).
const AD_SPREAD_DEG = 20, AD_REACH_M = 2.0, AD_BRIGHT = 0.54, AD_BOARD_H = 2.4, AD_SEAM_M = 3;
function _adBoard(cx, cy, w, h, rot, off, t) {
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(rot);
  const sc = T.sc, k0 = Math.floor(t / AD_SECS + off), n = AD_SLIDES.length, cur = AD_SLIDES[((k0 % n) + n) % n].glow;
  // footing shadow on the stand side of the board (local -y, away from the pitch)
  const fh = 0.7 * sc, fg = ctx.createLinearGradient(0, -h / 2, 0, -h / 2 - fh); fg.addColorStop(0, 'rgba(0,0,0,0.6)'); fg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = fg; ctx.fillRect(-w / 2, -h / 2 - fh, w, fh);
  // angled light on the grass, pitch side (local +y): fan polygon plus a soft ellipse at each end so neighbouring boards blend
  const reach = showFx ? AD_REACH_M * sc : 0, ang = AD_SPREAD_DEG * Math.PI / 180, k = Math.tan(ang) * reach;
  if (showFx) {
  ctx.save(); ctx.globalCompositeOperation = 'screen';
  const sp = ctx.createLinearGradient(0, h / 2, 0, h / 2 + reach);
  sp.addColorStop(0, cur + Math.round(AD_BRIGHT * 255).toString(16).padStart(2, '0')); sp.addColorStop(1, cur + '00');
  ctx.fillStyle = sp; ctx.beginPath(); ctx.moveTo(-w / 2, h / 2); ctx.lineTo(w / 2, h / 2); ctx.lineTo(w / 2 + k, h / 2 + reach); ctx.lineTo(-w / 2 - k, h / 2 + reach); ctx.closePath(); ctx.fill();
  for (const sg of [-1, 1]) {
    const ex = sg * (w / 2 + k * 0.45), ey = h / 2 + reach * 0.45, rx = reach * 0.5 + k * 0.4, ry = reach * 0.62;
    ctx.save(); ctx.translate(sg * w / 2, h / 2); ctx.rotate(sg * ang * 0.6); ctx.translate(-sg * w / 2, -h / 2);
    ctx.translate(ex, ey); ctx.scale(rx, ry);
    const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1); rg.addColorStop(0, cur + Math.round(AD_BRIGHT * 0.7 * 255).toString(16).padStart(2, '0')); rg.addColorStop(1, cur + '00');
    ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }
  ctx.restore();
  }
  // bezel with a highlight on its top edge
  const bez = ctx.createLinearGradient(0, -h / 2, 0, h / 2); bez.addColorStop(0, '#4a4a58'); bez.addColorStop(0.35, '#1a1a22'); bez.addColorStop(1, '#0a0a0f');
  ctx.fillStyle = bez; ctx.beginPath(); ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(3, h * 0.08)); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.fillRect(-w / 2 + 1, -h / 2, w - 2, Math.max(0.6, h * 0.02));
  const p = Math.max(1.5, h * 0.09), x = -w / 2 + p, y = -h / 2 + p, iw = w - 2 * p, ih = h - 2 * p;
  ctx.save(); ctx.beginPath(); ctx.rect(x, y, iw, ih); ctx.clip();
  const ph = t / AD_SECS + off, k1 = Math.floor(ph), f = ph - k1;
  _adSlide(AD_SLIDES[((k1 % n) + n) % n], x, y, iw, ih, 1);
  if (f > 1 - AD_FADE) _adSlide(AD_SLIDES[(((k1 + 1) % n) + n) % n], x, y, iw, ih, (f - (1 - AD_FADE)) / AD_FADE);
  const seam = AD_SEAM_M * sc;                                          // module joins every 3 m
  ctx.fillStyle = 'rgba(0,0,0,0.4)';
  for (let sx = x + seam; sx < x + iw - 1; sx += seam) ctx.fillRect(sx, y, Math.max(1, DPR > 1 ? 1 : 1), ih);
  const gl = ctx.createLinearGradient(x, y, x + iw * 0.5, y + ih); gl.addColorStop(0, 'rgba(255,255,255,0.2)'); gl.addColorStop(0.45, 'rgba(255,255,255,0)');
  if (showFx) { ctx.fillStyle = gl; ctx.fillRect(x, y, iw, ih); }
  ctx.restore();
  ctx.restore();
}
function drawBoards(fi) {
  if (!showBoards) return;
  const L = T.L, Wp = T.Wp, sc = T.sc, bm = AD_BOARD_H, t = fi / BASE_FPS;
  drawCrowdSmoke(fi);
  const side = (n, span, place) => { const w = (span - AD_GAP_M * (n - 1)) / n; for (let i = 0; i < n; i++) place(-span / 2 + w / 2 + i * (w + AD_GAP_M), w, i); };
  const edge = AD_BAND_IN + bm / 2;
  side(6, L, (x, w, i) => {
    const [tx, ty] = tc(x, Wp / 2 + edge), [bx, by] = tc(x, -(Wp / 2 + edge));
    _adBoard(tx, ty, w * sc, bm * sc, 0, i, t);                 // top: upright
    _adBoard(bx, by, w * sc, bm * sc, Math.PI, i + 3, t);       // bottom: inverted, facing the pitch
  });
  side(3, Wp, (y, w, i) => {
    const [lx, ly] = tc(-(L / 2 + edge), y), [rx, ry] = tc(L / 2 + edge, y);
    _adBoard(lx, ly, w * sc, bm * sc, -Math.PI / 2, i + 1, t);
    _adBoard(rx, ry, w * sc, bm * sc, Math.PI / 2, i + 4, t);
  });
  drawCrowdLights(fi);                                          // flares and phone lights on top of the boards
}

// ── Crowd ─────────────────────────────────────────────────────────────────────
// A strip of stand behind the boards on all four sides, mostly home colours, with one away block behind the right-hand goal.
// Items: phone lights that twinkle and flash, and smoke and flares in the away end.
// The fixed parts are drawn into the cached pitch layer; the twinkling, flares and smoke are drawn live in drawCrowdLive.
const BARRIER_M = 0.9;                                              // behind the boards: a low wall (0.35 m) and a clear walkway
const CROWD_IN = AD_BAND_IN + AD_BOARD_H + BARRIER_M;
function _rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function _rgb(c) { if (/^rgb/i.test(c || '')) { const n = String(c).match(/\d+/g); if (n && n.length >= 3) return [+n[0], +n[1], +n[2]]; } const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); const v = m ? parseInt(m[1], 16) : 0x888888; return [v >> 16 & 255, v >> 8 & 255, v & 255]; }
function _mix(c, o, k) { const a = _rgb(c), b = _rgb(o); return 'rgb(' + a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(',') + ')'; }
// A kit colour that is black or navy vanishes against the dark stand, so the crowd (and the flares) use a lifted version of it.
// Only dark colours change; anything bright enough is returned as it is.
function _liftDark(c) {
  const [r, g, b] = _rgb(c), l = (r * 299 + g * 587 + b * 114) / 1000;
  if (l >= 60) return c;
  const k = l < 30 ? 0.5 : 0.38;
  return '#' + [r, g, b].map(v => Math.round(v + (255 - v) * k).toString(16).padStart(2, '0')).join('');
}
function _lighten(c, k) { return _rgb(c).map(v => Math.round(v + (255 - v) * k)); }
let _crowd = null, _crowdKey = '';
function _crowdModel() {
  const L = T.L, Wp = T.Wp, key = [L, Wp, MARGIN].join('|');
  if (_crowd && _crowdKey === key) return _crowd;
  const r = _rng(20260511), M = { dots: [], phones: [], flares: [], smoke: [] };
  const x0 = L / 2 + CROWD_IN, x1 = L / 2 + MARGIN, y0 = Wp / 2 + CROWD_IN, y1 = Wp / 2 + MARGIN;
  // regions: [xmin,xmax,ymin,ymax, rotation so local +y faces the pitch, away?]
  const regs = [
    [-x1, x1, y0, y1, 0, false], [-x1, x1, -y1, -y0, Math.PI, false],
    [-x1, -x0, -y0, y0, -Math.PI / 2, false], [x0, x1, -y0, y0, Math.PI / 2, true],
  ];
  const dens = 1.0;
  for (const [xa, xb, ya, yb, rot, away] of regs) {
    const nBlock = Math.round((xb - xa) * (yb - ya) * dens);
    for (let i = 0; i < nBlock; i++) {
      const x = xa + r() * (xb - xa), y = ya + r() * (yb - ya);
      const d = rot === 0 ? y - y0 : rot === Math.PI ? -y - y0 : rot < 0 ? -x - x0 : x - x0;   // depth from the boards (0) to the back (MARGIN-CROWD_IN)
      const u = Math.min(1, d / (MARGIN - CROWD_IN)), q = r();
      const kind = away ? (q < 0.86 ? 0 : q < 0.94 ? 1 : 2) : (q < 0.82 ? 0 : q < 0.94 ? 1 : 2);
      M.dots.push({ x, y, rr: 0.24 + r() * 0.14, kind, n: r(), u });
      if (r() < 0.1) M.phones.push({ x, y, ph: r() * 6.28, sp: 1.5 + r() * 2.5, id: M.phones.length });
    }
    if (away) {
      for (let i = 0; i < 14; i++) M.flares.push({ x: xa + r() * (xb - xa), y: ya + r() * (yb - ya), ph: r() * 6.28, hot: r() < 0.5 });
      for (let i = 0; i < 7; i++) M.smoke.push({ x: xa + 0.5 + r() * (xb - xa), y: ya + r() * (yb - ya), rad: 2.2 + r() * 2.2, ph: r() * 6.28, dx: (r() - 0.5) * 0.6 });
    }
  }
  M.rect = { x0, x1, y0, y1 }; _crowd = M; _crowdKey = key; return M;
}
function drawCrowdStatic() {
  if (!showBoards) return;
  const M = _crowdModel(), sc = T.sc, L = T.L, Wp = T.Wp, { x0, x1, y0, y1 } = M.rect;
  const home = _liftDark(D.colors['1'] || '#4682b4'), away = _liftDark(D.colors['2'] || '#cd5c5c');
  // dark stand behind the dots, in the same four regions
  const [ax, ay] = tc(-x1, y1), [bx, by] = tc(x1, -y1), [cx, cy] = tc(-x0, y0), [dx, dy] = tc(x0, -y0);
  ctx.fillStyle = '#0c0514'; ctx.fillRect(ax, ay, bx - ax, by - ay);
  ctx.fillStyle = '#14061f'; ctx.fillRect(ax, ay, bx - ax, cy - ay); ctx.fillRect(ax, dy, bx - ax, by - dy); ctx.fillRect(ax, cy, cx - ax, dy - cy); ctx.fillRect(dx, cy, bx - dx, dy - cy);
  const neutral = ['#d8d8e0', '#2b2b36', '#8a8a99', '#f2f2f2'];
  const rad = (m) => Math.max(0.9, m * sc);
  for (const d of M.dots) {
    const isAway = d.x > x0 && Math.abs(d.y) < y0, team = isAway ? away : home, second = teamColour2(isAway ? 2 : 1) && _liftDark(teamColour2(isAway ? 2 : 1));   // kit colours; the second kit colour when one is set
    let col = d.kind === 0 ? team : d.kind === 1 ? (second || _mix(team, '#ffffff', 0.4)) : neutral[Math.floor(d.n * neutral.length)];
    col = _mix(col, '#000000', 0.2 * (1 - d.u));   // darker toward the boards, lit toward the back
    const [px, py] = tc(d.x, d.y);
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px, py, rad(d.rr), 0, 6.2832); ctx.fill();
  }
  // faint tier lines
  ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 1;
  for (const o of [1.0, 2.0]) {
    const yy = [y0 + o, -(y0 + o)], xx = [x0 + o, -(x0 + o)];
    ctx.beginPath();
    for (const y of yy) { const [p, q] = tc(-x1, y), [p2] = tc(x1, y); ctx.moveTo(p, q); ctx.lineTo(p2, q); }
    for (const x of xx) { const [p, q] = tc(x, y0), [, q2] = tc(x, -y0); ctx.moveTo(p, q); ctx.lineTo(p, q2); }
    ctx.stroke();
  }
  drawBarrier();
}
// A low concrete wall all the way round behind the boards (static, so cached with the crowd).
function drawBarrier() {
  const L = T.L, Wp = T.Wp, sc = T.sc, vb = AD_BAND_IN + AD_BOARD_H, vw = vb + 0.05, wt = 0.35;
  const ring = (v0, v1, fill) => {                                   // the band between two rectangles v0 and v1 metres out from the pitch edge
    const [ox0, oy0] = tc(-(L / 2 + v1), Wp / 2 + v1), [ox1, oy1] = tc(L / 2 + v1, -(Wp / 2 + v1));
    const [ix0, iy0] = tc(-(L / 2 + v0), Wp / 2 + v0), [ix1, iy1] = tc(L / 2 + v0, -(Wp / 2 + v0));
    ctx.beginPath(); ctx.rect(ox0, oy0, ox1 - ox0, oy1 - oy0); ctx.rect(ix0, iy0, ix1 - ix0, iy1 - iy0);
    ctx.fillStyle = fill; ctx.fill('evenodd');
  };
  ring(vb, vw, 'rgba(0,0,0,0.55)');                                  // shadow where the wall meets the boards
  ring(vw, vw + wt, '#8d8a99');                                      // wall
  ring(vw + wt - 0.12, vw + wt, '#d4d0de');                          // capping edge
  ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.beginPath();   // expansion joints every 3 m
  for (let x = -Math.floor(L / 6) * 3; x <= L / 2; x += 3) for (const sg of [1, -1]) { const [a, b] = tc(x, sg * (Wp / 2 + vw)), [, d] = tc(x, sg * (Wp / 2 + vw + wt)); ctx.moveTo(a, b); ctx.lineTo(a, d); }
  for (let y = -Math.floor(Wp / 6) * 3; y <= Wp / 2; y += 3) for (const sg of [1, -1]) { const [a, b] = tc(sg * (L / 2 + vw), y), [c2] = tc(sg * (L / 2 + vw + wt), y); ctx.moveTo(a, b); ctx.lineTo(c2, b); }
  ctx.stroke();
}
function drawCrowdSmoke(fi) {                                       // behind the boards
  if (!showBoards) return;
  const M = _crowdModel(), sc = T.sc, t = fi / BASE_FPS, { x0, x1, y0 } = M.rect;
  const away = _liftDark(D.colors['2'] || '#cd5c5c');
  // smoke and flares in the away end, clipped to the stand behind the boards
  const [ca, cb] = tc(T.L / 2 + AD_BAND_IN, y0), [cc, cd] = tc(x1, -y0);
  ctx.save(); ctx.beginPath(); ctx.rect(ca, cb, cc - ca, cd - cb); ctx.clip();
  const [sr, sg, sb] = _lighten(away, 0.35);                          // smoke takes the away kit colour
  for (const s of M.smoke) {
    const [px, py] = tc(s.x + Math.sin(t * 0.15 + s.ph) * s.dx, s.y + Math.cos(t * 0.11 + s.ph) * 0.5), r = s.rad * sc, a = 0.2 + 0.08 * Math.sin(t * 0.4 + s.ph);
    const g = ctx.createRadialGradient(px, py, 0, px, py, r); g.addColorStop(0, 'rgba(' + sr + ',' + sg + ',' + sb + ',' + a + ')'); g.addColorStop(1, 'rgba(' + sr + ',' + sg + ',' + sb + ',0)');
    ctx.fillStyle = g; ctx.fillRect(px - r, py - r, 2 * r, 2 * r);
  }
  ctx.restore();
}
function drawCrowdLights(fi) {                                      // drawn over the boards so no glow is cut off
  if (!showBoards) return;
  const M = _crowdModel(), sc = T.sc, t = fi / BASE_FPS;
  const awayL = _liftDark(D.colors['2'] || '#cd5c5c'), fCol = _rgb(awayL), fMid = _lighten(awayL, 0.25), fHot = _lighten(awayL, 0.8);   // flares burn in the away team's primary colour
  const rgb = (c, a) => 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
  ctx.save(); ctx.globalCompositeOperation = 'screen';
  for (const f of M.flares) {
    const [px, py] = tc(f.x, f.y), fl = 0.75 + 0.25 * Math.sin(t * 9 + f.ph) * Math.sin(t * 3.7 + f.ph * 2), r = (1.3 + (f.hot ? 0.6 : 0)) * sc * fl;
    const g = ctx.createRadialGradient(px, py, 0, px, py, r); g.addColorStop(0, f.hot ? rgb(fHot, 0.95) : rgb(fMid, 0.9)); g.addColorStop(0.3, rgb(fCol, 0.45)); g.addColorStop(1, rgb(fCol, 0));
    ctx.fillStyle = g; ctx.fillRect(px - r, py - r, 2 * r, 2 * r);
  }
  // phone lights: a steady glow that twinkles, with the odd camera flash
  const tf = Math.floor(t * 4);
  for (const p of M.phones) {
    const [px, py] = tc(p.x, p.y), tw = 0.6 + 0.4 * Math.sin(t * p.sp + p.ph), h = ((p.id * 2654435761 + tf * 40503) >>> 0) % 2000 < 4;   // ~0.2% a quarter-second
    const r = Math.max(1.4, 0.26 * sc);
    ctx.fillStyle = 'rgba(160,210,255,' + (0.22 * tw + 0.08) + ')'; ctx.beginPath(); ctx.arc(px, py, r * 2.4, 0, 6.2832); ctx.fill();    // halo
    ctx.fillStyle = 'rgba(235,246,255,' + (0.6 * tw + 0.4) + ')'; ctx.fillRect(px - r, py - r, 2 * r, 1.6 * r);
    if (h) { const R = 1.6 * sc, g = ctx.createRadialGradient(px, py, 0, px, py, R); g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(1, 'rgba(255,255,255,0)'); ctx.fillStyle = g; ctx.fillRect(px - R, py - R, 2 * R, 2 * R); }
  }
  ctx.restore();
}

// The pitch (grass, logo, texture, lines, nets) never changes between frames, so it is drawn once to an offscreen
// layer and blitted. The layer is redrawn only when its key changes: size, transform, kit/grass colours, export layout, logo/texture loading.
let _pitchLayer = null, _pitchKey = '';
function drawPitch(W, H) {
  const key = [canvas.width, canvas.height, DPR, T.ox, T.oy, T.sc, T.top, T.head, T.foot, T.barW, T.L, T.Wp,
    _isExporting() ? 1 : 0, logoReady() ? 1 : 0, texReady() ? 1 : 0, tileCss(0), tileCss(1), BAR_COLOUR, showBoards ? 1 : 0, MARGIN, D.colors['1'], D.colors['2'], teamColour2(1), teamColour2(2)].join('|');
  if (!_pitchLayer) _pitchLayer = document.createElement('canvas');
  if (key !== _pitchKey || _pitchLayer.width !== canvas.width || _pitchLayer.height !== canvas.height) {
    _pitchLayer.width = canvas.width; _pitchLayer.height = canvas.height;
    const main = ctx;
    ctx = _pitchLayer.getContext('2d');
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    try { drawPitchNow(W, H); } finally { ctx = main; }
    _pitchKey = key;
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(_pitchLayer, 0, 0);
  ctx.restore();
}
function drawPitchNow(W, H) {
  const L = T.L, Wp = T.Wp, sc = T.sc;

  if (_isExporting()) {                                         // header and footer bars (saved clips only; on screen the page background shows through)
    ctx.fillStyle = BAR_COLOUR;
    ctx.fillRect(Math.floor(T.ox), Math.floor(T.top), Math.ceil(T.barW), T.head);
    ctx.fillRect(Math.floor(T.ox), Math.floor(T.oy + (T.Wp + 2 * MARGIN) * T.sc), Math.ceil(T.barW), T.foot ? T.foot + 1 : 0);
  }

  drawCrowdStatic();                                            // stand and crowd behind the boards (cached with the pitch)

  // Vertical grass stripes: subtle two-tone, pixel-snapped so no seams show between stripes
  const cw = L / PITCH_COLS, rh = Wp / PITCH_ROWS;
  const [px1, py1] = tc(-L / 2, Wp / 2);
  const [px2, py2] = tc(L / 2, -Wp / 2);
  const RUN = Math.min(GRASS_RUNOFF, MARGIN - 0.1);
  const [gx1, gy1] = tc(-L / 2 - RUN, Wp / 2 + RUN);         // grass area: the pitch plus a run-off all round
  const [gx2, gy2] = tc(L / 2 + RUN, -Wp / 2 - RUN);
  ctx.fillStyle = tileCss(0);
  ctx.fillRect(Math.floor(gx1), Math.floor(gy1), Math.ceil(gx2) - Math.floor(gx1), Math.ceil(gy2) - Math.floor(gy1));
  ctx.fillStyle = tileCss(1);
  for (let i = 0; i < PITCH_COLS; i++) {
    for (let j = 0; j < PITCH_ROWS; j++) {
      if ((i + j) % 2 === 0) continue;
      const [cx1, cy1] = tc(-L / 2 + i * cw - (i === 0 ? RUN : 0), Wp / 2 - j * rh + (j === 0 ? RUN : 0));
      const [cx2, cy2] = tc(-L / 2 + (i + 1) * cw + (i === PITCH_COLS - 1 ? RUN : 0), Wp / 2 - (j + 1) * rh - (j === PITCH_ROWS - 1 ? RUN : 0));
      const x1 = Math.floor(cx1), y1 = Math.floor(cy1);
      ctx.fillRect(x1, y1, Math.ceil(cx2) - x1, Math.ceil(cy2) - y1);
    }
  }

  // Opta logo: on the grass, below every line
  if (logoReady()) {
    const [lcx, lcy] = tc(0, 0);
    const m = logoMetres(L);
    const w = Math.round(m.w * sc), h = Math.round(m.h * sc);
    ctx.drawImage(logoCanvas(Math.round(w * DPR), Math.round(h * DPR), L), Math.round(lcx - w / 2), Math.round(lcy - h / 2), w, h);
  }

  // Grass texture over stripes and logo, below every line
  if (texReady()) {
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = texPattern(ctx, L, px1, py1, sc);
    ctx.fillRect(Math.floor(gx1), Math.floor(gy1), Math.ceil(gx2) - Math.floor(gx1), Math.ceil(gy2) - Math.floor(gy1));
    ctx.restore();
  }

  ctx.strokeStyle = 'rgba(255,255,255,0.82)';
  ctx.fillStyle   = 'rgba(255,255,255,0.82)';
  ctx.lineWidth   = Math.max(1.2, sc * 0.12);
  ctx.setLineDash([]);

  const sRect = (x1, yb, x2, yt) => {
    const [ax, ay] = tc(x1, yt);
    const [bx, by] = tc(x2, yb);
    ctx.strokeRect(ax, ay, bx - ax, by - ay);
  };

  sRect(-L/2, -Wp/2, L/2, Wp/2);

  ctx.beginPath();
  const [lx, ly] = tc(0, -Wp/2);
  const [rx, ry] = tc(0,  Wp/2);
  ctx.moveTo(lx, ly); ctx.lineTo(rx, ry); ctx.stroke();

  const [ccx, ccy] = tc(0, 0);
  ctx.beginPath(); ctx.arc(ccx, ccy, 9.15 * sc, 0, 2 * Math.PI); ctx.stroke();
  ctx.beginPath(); ctx.arc(ccx, ccy, 0.5 * sc, 0, 2 * Math.PI); ctx.fill();

  sRect(-L/2, -20.15, -L/2 + 16.5, 20.15);
  sRect( L/2, -20.15,  L/2 - 16.5, 20.15);
  sRect(-L/2, -9.15, -L/2 + 5.5, 9.15);
  sRect( L/2, -9.15,  L/2 - 5.5, 9.15);

  const dot = (x, y) => {
    const [dx, dy] = tc(x, y);
    ctx.beginPath(); ctx.arc(dx, dy, 0.5 * sc, 0, 2 * Math.PI); ctx.fill();
  };
  dot(-L/2 + 11, 0); dot(L/2 - 11, 0);

  const arc = (x, y, r, th1, th2) => {
    const [ax, ay] = tc(x, y);
    ctx.beginPath();
    ctx.arc(ax, ay, r * sc, -th1 * Math.PI / 180, -th2 * Math.PI / 180, true);
    ctx.stroke();
  };
  // The D is the 9.15 m circle round the penalty spot (11 m out), cut where it meets the box edge (16.5 m out): cos(a) = 5.5 / 9.15
  const dA = Math.acos(5.5 / 9.15) * 180 / Math.PI;
  arc(-L/2 + 11, 0, 9.15, 360 - dA, dA);
  arc( L/2 - 11, 0, 9.15, 180 - dA, 180 + dA);
  arc(-L/2, -Wp/2, 1, 0, 90);
  arc( L/2, -Wp/2, 1, 90, 180);
  arc( L/2,  Wp/2, 1, 180, 270);
  arc(-L/2,  Wp/2, 1, 270, 360);

  // Goal nets seen from above: a taut mesh between the posts and the rear frame, held by guy lines and pegs.
  const drawNet = (gx) => {
    const sign = gx < 0 ? -1 : 1, hw = GOAL_W / 2, D = GOAL_NET_D;
    const P = (m, lat) => tc(gx + sign * m, lat);                 // m metres behind the goal line, lat = pitch y
    const [x1, y1] = P(0, hw), [x2, y2] = P(D, -hw);
    const rx = Math.min(x1, x2), ry = Math.min(y1, y2), rw = Math.abs(x2 - x1), rh = Math.abs(y2 - y1);
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.18)';                           // shade under the net, so the mesh reads against the grass
    ctx.fillRect(rx, ry, rw, rh);
    ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = Math.max(0.7, sc * 0.028);
    ctx.beginPath();
    for (let i = 1; i < 14; i++) {                                // strands across the goal, pulled slightly in at mid-depth
      const lat = -hw + GOAL_W * i / 14, [sx, sy] = P(0, lat), [ex, ey] = P(D, lat), [cx, cy] = P(D / 2, lat * 0.94);
      ctx.moveTo(sx, sy); ctx.quadraticCurveTo(cx, cy, ex, ey);
    }
    for (let j = 1; j < 10; j++) {                                // strands front to back
      const [sx, sy] = P(D * j / 10, -hw), [ex, ey] = P(D * j / 10, hw);
      ctx.moveTo(sx, sy); ctx.lineTo(ex, ey);
    }
    ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.lineWidth = Math.max(1.3, sc * 0.09);
    ctx.strokeRect(rx, ry, rw, rh);                               // top frame
    const [fx1, fy1] = P(0, -hw), [fx2, fy2] = P(0, hw);
    ctx.lineWidth = Math.max(2, sc * 0.16);
    ctx.beginPath(); ctx.moveTo(fx1, fy1); ctx.lineTo(fx2, fy2); ctx.stroke();   // goal-line bar
    ctx.fillStyle = '#ffffff';
    for (const lat of [-hw, hw]) {                                // posts
      const [cx, cy] = P(0, lat);
      ctx.beginPath(); ctx.arc(cx, cy, Math.max(2, 0.17 * sc), 0, 2 * Math.PI); ctx.fill();
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';                    // guy lines from the rear corners to ground pegs
    ctx.lineWidth = Math.max(0.8, sc * 0.03);
    for (const side of [-1, 1]) {
      const [cx, cy] = P(D, side * hw), [px, py] = P(D + 1.1, side * (hw + 0.5));
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(px, py); ctx.stroke();
      ctx.fillStyle = '#c9ccd3';
      ctx.beginPath(); ctx.arc(px, py, Math.max(1.6, sc * 0.09), 0, 2 * Math.PI); ctx.fill();
    }
  };
  drawNet(-L / 2); drawNet(L / 2);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Entity rendering — sources get visually distinct styles
// ─────────────────────────────────────────────────────────────────────────────

function bsearch(arr, fi) {
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] === fi) return mid;
    if (arr[mid] < fi) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

// Cached number sprites for the player labels (see the label code in drawPlayers): keyed by text, size and colours.
const _lblCache = new Map();
function _labelSprite(label, fontSize, fillCol, strokeCol, lw) {
  const fs = Math.round(fontSize * 4) / 4, key = label + '|' + fs + '|' + fillCol + '|' + strokeCol + '|' + DPR;
  let e = _lblCache.get(key);
  if (e) return e;
  const font = '700 ' + fs + 'px ' + FONT_SANS, pad = Math.ceil(lw / 2) + 2;
  const m = document.createElement('canvas').getContext('2d'); m.font = font;
  const w = Math.ceil(m.measureText(label).width) + 2 * pad, h = Math.ceil(fs * 1.3) + 2 * pad;
  const c = document.createElement('canvas'); c.width = Math.ceil(w * DPR); c.height = Math.ceil(h * DPR);
  const g = c.getContext('2d'); g.scale(DPR, DPR);
  g.font = font; g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.lineJoin = 'round';
  const x = w / 2, y = pad + fs;
  if (strokeCol) { g.strokeStyle = strokeCol; g.lineWidth = lw; g.strokeText(label, x, y); }
  g.fillStyle = fillCol; g.fillText(label, x, y);
  e = { c, w, h, ox: x, oy: y };
  if (_lblCache.size > 400) _lblCache.clear();
  _lblCache.set(key, e);
  return e;
}

function getPos(entity, srcId, fi) {
  const src = entity.s[srcId];
  if (!src) return null;
  const idx = bsearch(src.fi, fi);
  return idx >= 0 ? [src.x[idx], src.y[idx]] : null;
}

function getZ(entity, srcId, fi) {
  const src = entity.s[srcId];
  if (!src || !src.z) return 0;
  const idx = bsearch(src.fi, fi);
  return idx >= 0 ? src.z[idx] : 0;
}

// ── Football: a 3D ball drawn from above, with a rotation worked out from the tracked motion ──────────
// The ball is a truncated icosahedron (12 black pentagons, seams between the white hexagons) rotated by a
// quaternion and projected onto the screen. Orientation is integrated once per ball source from the
// positions: while the ball is on the ground it rolls without slipping (spin axis perpendicular to the
// direction of travel, rate = ground speed / drawn radius, see BALL_SPIN_SCALE); in the air it keeps the spin it left the ground with
// (slowly fading), and on landing it blends back into rolling over a few frames.
const BALL_GROUND_Z = 0.22;                 // below this height the ball counts as on the ground
const BALL_MAX_STEP = 1.4;                  // rad per frame cap: faster spin would just strobe on screen
const BALL_SPRITE_SCALE = 0.85;             // drawn size relative to the tracked-ball marker radius
// The ball is drawn about 5x larger than a real one (0.7 m marker radius), so spinning it at the real
// rate (speed / 0.11 m) looks far too fast. The spin is instead what a no-slip roll of the *drawn* ball
// would be: speed / drawn radius. BALL_SPIN_SCALE tunes it: 1 = rolls without visibly slipping, 0.5 = half
// that rate, 2 = twice.
const BALL_SPIN_SCALE = 1;
const BALL_SPIN_R_M = 0.7 * BALL_SPRITE_SCALE;   // drawn ball radius in metres (the ball marker radius is 0.7 m)
const BALL_GEOM = (() => {
  const phi = (1 + Math.sqrt(5)) / 2, norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
  const raw = [];
  for (const a of [-1, 1]) for (const b of [-phi, phi]) raw.push([0, a, b], [a, b, 0], [b, 0, a]);   // 12 icosahedron vertices
  const near = (u, v) => Math.abs(Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) - 2) < 1e-6;      // edge length is 2
  const lerp = (u, v, t) => norm([u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t, u[2] + (v[2] - u[2]) * t]);
  const pentagons = raw.map((c) => {
    const nb = raw.filter((v) => near(c, v));                    // the 5 neighbours; truncating 1/3 along each edge gives the pentagon corners
    const cn = norm(c);
    const t1 = norm([cn[1] * nb[0][2] - cn[2] * nb[0][1], cn[2] * nb[0][0] - cn[0] * nb[0][2], cn[0] * nb[0][1] - cn[1] * nb[0][0]]);
    const t2 = [cn[1] * t1[2] - cn[2] * t1[1], cn[2] * t1[0] - cn[0] * t1[2], cn[0] * t1[1] - cn[1] * t1[0]];
    const corners = nb.map((v) => lerp(c, v, 1 / 3));
    corners.sort((p, q) => Math.atan2(p[0] * t2[0] + p[1] * t2[1] + p[2] * t2[2], p[0] * t1[0] + p[1] * t1[1] + p[2] * t1[2])
                         - Math.atan2(q[0] * t2[0] + q[1] * t2[1] + q[2] * t2[2], q[0] * t1[0] + q[1] * t1[1] + q[2] * t1[2]));
    return corners;
  });
  const seams = [];                                              // middle third of every icosahedron edge = a hexagon/hexagon seam
  for (let i = 0; i < raw.length; i++) for (let j = i + 1; j < raw.length; j++) {
    if (!near(raw[i], raw[j])) continue;
    seams.push([lerp(raw[i], raw[j], 1 / 3), lerp(raw[i], raw[j], 0.5), lerp(raw[i], raw[j], 2 / 3)]);
  }
  return { pentagons, seams };
})();

const quatMul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const quatRotate = (q, v) => {                                   // q * v * q^-1
  const [x, y, z, w] = q, [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
};

const ballSpinCache = {};
/** Orientation quaternions, 4 floats per frame, for one tracked-ball source (computed once, then cached). */
function ballOrientations(entity, srcId) {
  const key = entity.g + ':' + entity.j + ':' + srcId;
  if (ballSpinCache[key]) return ballSpinCache[key];
  const N = TOTAL_FRAMES, DT = 0.04;                             // 25 Hz tracking
  const src = entity.s[srcId];
  const px = new Float32Array(N).fill(NaN), py = new Float32Array(N).fill(NaN), pz = new Float32Array(N);
  if (src) for (let k = 0; k < src.fi.length; k++) { const f = src.fi[k]; if (f >= 0 && f < N) { px[f] = src.x[k]; py[f] = src.y[k]; pz[f] = src.z ? src.z[k] : 0; } }
  const out = new Float32Array(4 * N);
  let q = [0.2, 0.1, 0.05, 0.97], wx = 0, wy = 0, wz = 0;        // arbitrary starting orientation, not spinning
  const lastOk = (arr, i) => !Number.isNaN(arr[i]);
  for (let i = 0; i < N; i++) {
    const i0 = Math.max(0, i - 2), i1 = Math.min(N - 1, i + 2);  // velocity over +-2 frames, to smooth tracking noise
    let vx = 0, vy = 0;
    if (lastOk(px, i0) && lastOk(px, i1) && i1 > i0) { vx = (px[i1] - px[i0]) / ((i1 - i0) * DT); vy = (py[i1] - py[i0]) / ((i1 - i0) * DT); }
    if (!lastOk(px, i)) { wx *= 0.9; wy *= 0.9; wz *= 0.9; }     // no data: the spin just dies away
    else if (pz[i] < BALL_GROUND_Z) {                            // on the ground: roll towards the rolling spin over ~3 frames
      const tx = -vy * BALL_SPIN_SCALE / BALL_SPIN_R_M, ty = vx * BALL_SPIN_SCALE / BALL_SPIN_R_M;   // up x velocity / radius
      wx += (tx - wx) * 0.4; wy += (ty - wy) * 0.4; wz *= 0.6;
    } else { wx *= 0.996; wy *= 0.996; wz *= 0.996; }            // in the air: keep spinning
    let mag = Math.hypot(wx, wy, wz) * DT;
    if (mag > BALL_MAX_STEP) { const k = BALL_MAX_STEP / mag; wx *= k; wy *= k; wz *= k; mag = BALL_MAX_STEP; }
    if (mag > 1e-5) {
      const s = Math.sin(mag / 2) / (mag / DT);                  // axis = w/|w|, so axis*sin(a/2) = w * sin(a/2) / |w|
      q = quatMul([wx * s, wy * s, wz * s, Math.cos(mag / 2)], q);
      const l = Math.hypot(q[0], q[1], q[2], q[3]); q = [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
    }
    out[4 * i] = q[0]; out[4 * i + 1] = q[1]; out[4 * i + 2] = q[2]; out[4 * i + 3] = q[3];
  }
  return (ballSpinCache[key] = out);
}

/** Draw the ball at (cx, cy), radius r px, with orientation quaternion q. Screen: x right, y up (pitch), z towards the viewer. */
function drawBall(cx, cy, r, q) {
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.clip();
  ctx.fillStyle = '#f4f4f2'; ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
  const proj = (v) => { const w = quatRotate(q, v); return [cx + r * w[0], cy - r * w[1], w[2]]; };
  if (r >= 9) {                                                  // seams only when big enough to see
    ctx.strokeStyle = 'rgba(40,40,40,0.55)'; ctx.lineWidth = Math.max(0.6, r * 0.04); ctx.lineCap = 'round';
    for (const seam of BALL_GEOM.seams) {
      const pts = seam.map(proj);
      if (pts.every(p => p[2] <= 0.02)) continue;
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.lineTo(pts[1][0], pts[1][1]); ctx.lineTo(pts[2][0], pts[2][1]); ctx.stroke();
    }
  }
  ctx.fillStyle = '#1b1b1d';
  for (const poly of BALL_GEOM.pentagons) {
    const pts = poly.map(proj);
    if (pts.every(p => p[2] <= -0.05)) continue;                 // wholly on the far side
    ctx.beginPath();
    pts.forEach((p, i) => {                                      // corners behind the limb are pushed onto it
      let x = p[0], y = p[1];
      if (p[2] < 0) { const dx = x - cx, dy = y - cy, l = Math.hypot(dx, dy) || 1; x = cx + dx / l * r; y = cy + dy / l * r; }
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath(); ctx.fill();
  }
  const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.1, cx, cy, r);   // dome shading
  g.addColorStop(0, 'rgba(255,255,255,0.22)'); g.addColorStop(0.55, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(0,0,0,0.32)');
  ctx.fillStyle = g; ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.lineWidth = Math.max(1, r * 0.06); ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.stroke();
}
// Opta logo across the middle of the pitch (2D canvas and 3D scene), tone-on-tone with the grass:
// wherever the logo lies over one stripe colour it is drawn in the other stripe colour, nothing more.
// It stays clear of both penalty areas (a few metres of grass between each box and the logo's ends).
const LOGO_URL = '../assets/opta-ai-logo_white.png';      // the same logo as the sidebar; only its shape is used
const LOGO_BOX_GAP = 3.5;                          // metres between a penalty area (16.5 m deep) and the logo
const LOGO_IMG = new Image();
LOGO_IMG.onload = () => { if (typeof currentFi !== 'undefined') render(currentFi); };
LOGO_IMG.src = LOGO_URL;
const logoReady = () => LOGO_IMG.complete && LOGO_IMG.naturalWidth > 0;
const logoMetres = (L) => {                        // logo size on the pitch: as long as fits between the boxes and within whole stripes
  const clearOfBoxes = L - 2 * (16.5 + LOGO_BOX_GAP);
  const insideStripes = (PITCH_COLS - 4) * L / PITCH_COLS - 1;   // ends 1 m inside a stripe edge, so no end sits on a colour change
  const w = Math.max(10, Math.min(clearOfBoxes, insideStripes));
  return { w, h: w * LOGO_IMG.naturalHeight / LOGO_IMG.naturalWidth };
};
let logoCache = null;                              // {key, canvas}: the recoloured logo at the current size
function logoCanvas(wPx, hPx, L, bake) {          // bake {Wp}: also multiply the grass texture in (for 3D, where the logo is its own mesh)
  const key = wPx + 'x' + hPx + ':' + L + ':' + texReady() + ':' + (bake ? bake.Wp : '');
  if (logoCache && logoCache.key === key) return logoCache.canvas;
  const c = document.createElement('canvas');
  c.width = wPx; c.height = hPx;
  const g = c.getContext('2d');
  g.drawImage(LOGO_IMG, 0, 0, wPx, hPx);
  g.globalCompositeOperation = 'source-in';        // whole canvas: keep only the logo's shape, filled with tile 1's green
  g.fillStyle = tileCss(1); g.fillRect(0, 0, wPx, hPx);
  g.globalCompositeOperation = 'source-atop';      // stripes of tile 1 (odd) get tile 0's green; touches only logo pixels
  g.fillStyle = tileCss(0);
  const cw = L / PITCH_COLS, logoW = logoMetres(L).w;
  for (let i = 1; i < PITCH_COLS; i += 2) {        // stripe i spans world x in [-L/2 + i*cw, -L/2 + (i+1)*cw]
    const x0 = Math.floor((-L / 2 + i * cw + logoW / 2) / logoW * wPx);
    const x1 = Math.ceil((-L / 2 + (i + 1) * cw + logoW / 2) / logoW * wPx);
    if (x1 > 0 && x0 < wPx) g.fillRect(Math.max(0, x0), 0, Math.min(wPx, x1) - Math.max(0, x0), hPx);
  }
  if (bake && texReady()) {
    const m = logoMetres(L), k = wPx / m.w;
    g.globalCompositeOperation = 'multiply';       // the tiled texture that lies under the logo (tiles start at the pitch's top-left corner)...
    g.fillStyle = texPattern(g, L, (m.w / 2 - L / 2) * k, (m.h / 2 - bake.Wp / 2) * k, k);
    g.fillRect(0, 0, wPx, hPx);
    g.globalCompositeOperation = 'destination-in'; // ...then cut back to the logo's shape
    g.drawImage(LOGO_IMG, 0, 0, wPx, hPx);
  }
  logoCache = { key, canvas: c };
  return c;
}

// True for light colours (relative luminance above 0.4), where a white outline would disappear.
// Second colour per team (null = single-colour team). Players are drawn half and half when it is set.
const teamColour2 = (g) => (D.colors2 && D.colors2[g]) || null;

// Gives a filled disc a slight 3D look: light from the upper left across the whole disc (lighter
// top-left half, darker bottom-right half) plus a gentle darkening all round the rim. Drawn over any fill,
// so it works for single- and two-colour kits alike.
function shadeDisc(cx, cy, r) {
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
  const g = ctx.createLinearGradient(cx - r * 0.75, cy - r * 0.75, cx + r * 0.75, cy + r * 0.75);
  g.addColorStop(0, 'rgba(255,255,255,0.18)'); g.addColorStop(0.5, 'rgba(255,255,255,0)');
  g.addColorStop(0.5, 'rgba(0,0,0,0)');        g.addColorStop(1, 'rgba(0,0,0,0.24)');
  ctx.fillStyle = g; ctx.fill();
  const rg = ctx.createRadialGradient(cx, cy, r * 0.55, cx, cy, r);
  rg.addColorStop(0, 'rgba(0,0,0,0)'); rg.addColorStop(1, 'rgba(0,0,0,0.20)');
  ctx.fillStyle = rg; ctx.fill();
  ctx.restore();
}

function isLightColour(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return false;
  const [r, g, b] = [0, 2, 4].map(i => {
    const v = parseInt(m[1].substr(i, 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4;
}

// pass: 'players' (everyone except the ball) or 'ball'. The ball is drawn in a
// second pass after the possession highlight so it always sits on top of it.
function drawEntities(fi, pass) {
  const sc = T.sc;
  const nSrc = D.sources.length;

  for (const entity of D.entities) {
    const isBall    = entity.g === 4;
    if ((pass === 'ball') !== isBall) continue;
    const teamColor = D.colors[entity.g] || '#888';
    const baseR     = isBall ? 0.7 : 1.4;

    // Draw sources in reverse order so the first (primary) source renders on top
    for (let si = nSrc - 1; si >= 0; si--) {
      const src = D.sources[si];
      if (!visibleSources.has(src.id)) continue;

      const pos = getPos(entity, src.id, fi);
      if (!pos) continue;

      // Check if this specific player is detected/visible in this source at this frame
      const detectedList = src.detected && src.detected[fi];
      const inView = isBall || (detectedList && detectedList.includes(`${entity.g}:${entity.j}`));
      // Mode 1: skip out-of-view players entirely
      if (inViewMode === 1 && !inView) continue;
      // Mode 2: out-of-view players rendered at 20% of their normal alpha
      const alphaScale = (inViewMode === 2 && !inView) ? 0.2 : 1.0;

      const [cx, cy] = tc(pos[0], pos[1]);

      // ── Radius offset — secondary sources slightly larger so they "ring" around primary
      const rOffset = isBall ? 0 : si * 0.18;
      let r = (baseR + rOffset) * sc;

      // ── Height scaling for ball: z=0 → ×1, z≥20 → ×5, linear
      // Apply to any ball source that has Z coordinates (any source that provides it)
      if (isBall) {
        const z = getZ(entity, src.id, fi);
        if (z > 0) {
          r *= 1 + 4 * Math.min(Math.max(z, 0), 20) / 20;
        }
      }

      // Apply appearance overrides from interactive controls
      const style = window._sourceStyles ? window._sourceStyles[src.id] : null;
      const alpha = style ? style.alpha : src.alpha;
      const fill = style ? style.fill : src.fill;
      const dash = style ? style.dash : src.dash;
      const suffix = style ? style.suffix : src.suffix;

      ctx.globalAlpha = alpha * alphaScale;

      const effectiveFill = fill;

      // ── Dash pattern per source
      if (dash) {
        ctx.setLineDash([Math.max(4, sc * 0.35), Math.max(3, sc * 0.25)]);
      } else {
        ctx.setLineDash([]);
      }

      // ── Stroke width — outline-only sources get thicker stroke for visibility
      ctx.lineWidth = effectiveFill ? Math.max(1, sc * 0.08) : Math.max(2, sc * 0.16);

      // ── Ball: rotating football (secondary sources also get their dashed/outline ring) ──
      if (isBall) {
        const sr = r * BALL_SPRITE_SCALE;   // ball size relative to the tracked-ball marker radius
        const quats = ballOrientations(entity, src.id);
        // Ground shadow: the light is up-left, so the shadow sits down-right of the ball and moves further away,
        // spreads and fades as the ball rises. Its size stays that of the ball on the ground.
        const zb = Math.max(0, getZ(entity, src.id, fi));
        const sr0 = baseR * sc * BALL_SPRITE_SCALE;                    // ball radius on the ground (px)
        const shx = cx + sr0 * 0.1 + zb * 0.22 * sc, shy = cy + sr0 * 0.18 + zb * 0.35 * sc;
        const shR = sr0 * (1.25 + Math.min(zb, 25) * 0.05), shA = Math.max(0.14, 0.42 - zb * 0.012);
        const sg = ctx.createRadialGradient(shx, shy, 0, shx, shy, shR);
        sg.addColorStop(0, 'rgba(0,0,0,' + shA + ')'); sg.addColorStop(0.55, 'rgba(0,0,0,' + shA * 0.7 + ')'); sg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.save();
        ctx.fillStyle = sg;
        ctx.beginPath(); ctx.arc(shx, shy, shR, 0, 2 * Math.PI); ctx.fill();
        ctx.restore();
        drawBall(cx, cy, sr, [quats[4 * fi], quats[4 * fi + 1], quats[4 * fi + 2], quats[4 * fi + 3]]);
        if (si > 0) {
          ctx.beginPath();
          ctx.arc(cx, cy, sr, 0, 2 * Math.PI);
          ctx.strokeStyle = teamColor;
          ctx.stroke();
        }
        continue;
      }

      // ── Circle (two-colour teams: left half colour 1, right half colour 2) ──
      const color2 = isBall ? null : teamColour2(entity.g);
      const light1 = isLightColour(teamColor), light2 = color2 ? isLightColour(color2) : light1;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);

      if (effectiveFill) {
        ctx.fillStyle   = teamColor;
        // dark outline when every colour is light, white otherwise (a mixed kit keeps the light outline)
        ctx.strokeStyle = (light1 && light2) ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.45)';
        if (!isBall) {                                           // soft contact shadow under the disc (up-left light)
          ctx.save();
          ctx.shadowColor = 'rgba(0,0,0,0.38)'; ctx.shadowBlur = r * 0.4;
          ctx.shadowOffsetX = r * 0.12; ctx.shadowOffsetY = r * 0.22;
        }
        ctx.fill();
        if (!isBall) ctx.restore();
        if (color2) {
          ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, Math.PI / 2); ctx.closePath();
          ctx.fillStyle = color2; ctx.fill();
        }
        if (!isBall) shadeDisc(cx, cy, r);
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.stroke();
      } else if (color2) {
        ctx.beginPath(); ctx.arc(cx, cy, r, Math.PI / 2, Math.PI * 1.5);
        ctx.strokeStyle = teamColor; ctx.stroke();
        ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, Math.PI / 2);
        ctx.strokeStyle = color2; ctx.stroke();
      } else {
        ctx.strokeStyle = teamColor;
        ctx.stroke();
      }

      // ── Label ──
      if (!isBall) {
        const label    = src.prefix + entity.j + suffix;
        const fontSize = Math.max(7, baseR * sc * 1.1);
        const labelY   = fill ? cy : cy - r - fontSize * 0.6;
        // Digits sit on the baseline and are about 0.72 em tall. The 'middle' baseline is the em box's middle, which
        // puts the digits' visual centre about 0.1 em too high, so centre them from the alphabetic baseline instead.
        const textY    = labelY + fontSize * 0.36;
        // Canvas text snaps to whole device pixels while the disc is anti-aliased at fractional positions, so a
        // number drawn with fillText visibly steps against its disc. Draw it from a cached sprite instead:
        // drawImage honours fractional positions, so the number glides with the disc.
        let lblFill, lblStroke = null, lblLw = 0;
        if (fill && light1 !== light2) { lblFill = '#ffffff'; lblStroke = 'rgba(0,0,0,0.85)'; lblLw = Math.max(2, fontSize * 0.28); }   // two-tone kit: white with a dark outline
        else if (fill) lblFill = light1 ? '#000000' : '#ffffff';                                                                          // inside a filled player
        else { lblFill = teamColor; lblStroke = 'rgba(0,0,0,0.85)'; lblLw = Math.max(2, fontSize * 0.28); }                                 // outline-only player: beside the ring
        const spr = _labelSprite(label, fontSize, lblFill, lblStroke, lblLw);
        ctx.drawImage(spr.c, cx - spr.ox, textY - spr.oy, spr.w, spr.h);
      }
    }
  }

  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Possession highlight
// ─────────────────────────────────────────────────────────────────────────────

// Surname for the possession capsule: the last word, or from a lowercase particle ("van Dijk", "de Jong").
// Names that are only a shirt number ("#7") are kept as they are.
const NAME_PARTICLES = new Set(['van', 'von', 'de', 'der', 'den', 'da', 'das', 'do', 'dos', 'di', 'del', 'della', 'le', 'la', 'el', 'al', 'bin', 'ter', 'ten']);
function surnameOf(name) {
  const w = String(name).trim().split(/\s+/);
  if (w.length < 2 || name.startsWith('#')) return String(name);
  for (let i = 1; i < w.length; i++) if (NAME_PARTICLES.has(w[i].toLowerCase())) return w.slice(i).join(' ');
  return w[w.length - 1];
}

// Possession marker: a dark capsule that grows out of the player on the ball and carries their surname.
// It is drawn before the players (pass 'ring') so the player disc sits on top of its left end.
// pass 'label' is no longer used and does nothing.
function drawPossessionHighlight(fi, pass) {
  if (pass !== 'ring') return;
  const sc = T.sc;
  const R = 1.4 * sc;                                  // player disc radius
  let pos = null, poss = null;
  for (let si = 0; si < D.sources.length; si++) {      // first visible source with a possession and a position
    const src = D.sources[si];
    if (!visibleSources.has(src.id) || !src.possession || !src.possession[fi]) continue;
    const p = src.possession[fi];
    const entity = D.entities.find(e => e.g === p.g && e.j === p.j);
    if (!entity) continue;
    const detectedList = src.detected && src.detected[fi];
    const inView = detectedList && detectedList.includes(`${entity.g}:${entity.j}`);
    if (inViewMode === 1 && !inView) continue;       // mode 1 hides players that are out of view
    const q = getPos(entity, src.id, fi);
    if (!q) continue;
    pos = q; poss = p;
    break;
  }
  if (!pos) return;

  const name = surnameOf((D.lineup && D.lineup[poss.g + ':' + poss.j]) || ('#' + poss.j));
  const [cx, cy] = tc(pos[0], pos[1]);
  const fontSize = Math.max(10, R * 0.86);
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.font = '700 ' + fontSize + 'px ' + FONT_SANS;
  const w = ctx.measureText(name).width + R * 0.6;
  ctx.fillStyle = 'rgba(0,0,0,0.78)';
  ctx.beginPath();
  ctx.roundRect(cx - R, cy - R, 2 * R + w, 2 * R, R);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, cx + R + R * 0.3, cy + 0.5);
  ctx.restore();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Phase-of-play info window
// ─────────────────────────────────────────────────────────────────────────────

const phasesPanelEl  = document.getElementById('phases-panel');
const phaseTitleEl   = document.getElementById('phase-title');
const phaseTeamVal   = document.getElementById('phase-team-val');
const phaseInitVal   = document.getElementById('phase-init-val');
const phaseFirstVal  = document.getElementById('phase-first-val');
const phasePassesVal = document.getElementById('phase-passes-val');
const phaseGoalVal   = document.getElementById('phase-goal-val');
const phaseShotsVal  = document.getElementById('phase-shots-val');
const phaseQualList  = document.getElementById('phase-qual-list');
let showPhases = false;

const runsPanelEl     = document.getElementById('runs-panel');
const runsListEl      = document.getElementById('runs-list');
let showRuns = false;

const pressurePanelEl = document.getElementById('pressure-panel');
const pressureListEl  = document.getElementById('pressure-list');
const dcPanelEl       = document.getElementById('dc-panel');
const dcLabelVal      = document.getElementById('dc-label-val');
const dcAdcVal        = document.getElementById('dc-adc-val');

const _hasPhases    = D.phases    && Object.keys(D.phases).length    > 0;
const _hasRuns      = D.runs      && Object.keys(D.runs).length      > 0;
let   showPressures      = false;   // Tabular info: pressures table
let   showPressureHighlights = false; // Visual only: pressure highlights on the pitch
const _hasPressures      = D.pressures && D.pressures.length > 0;
let   showDefCompactness  = false;
const shapesPanelEl = document.getElementById('shapes-panel');
const _hasShapes = !!(D.shapes && (D.shapes[1] || D.shapes[2]));   // optional remoteshape feed
let   showShapes = false;
let   showPhaseOverlay    = false;
let   showOverloadOverlay = false;
let   showRunInfo         = false;
let   showPressureInfo    = false;

// ── Table dock: the Events / Phases / Runs tables sit beside the pitch (inside the right column) or below it.
// The choice is remembered. With video the tables always go below, because the video sits beside the animation.
const bottomPanelsEl = document.getElementById('bottom-panels');
const _hasTables  = (D.events && D.events.length > 0) || _hasPhases || _hasRuns;
const dockBarEl   = document.getElementById('dock-bar');
let   dockSide    = false;
let   dockPref    = 'side';
try { if (localStorage.getItem('opta-dock') === 'below') dockPref = 'below'; } catch (e) { /* storage unavailable */ }
const DOCK_W_MIN = 360, DOCK_W_MAX = 900;

const NARROW = window.matchMedia('(max-width: 900px)');      // phones / small tablets: one column, tables always below the pitch
function _applyDock() {
  dockSide = _hasTables && !hasVod && dockPref === 'side' && !NARROW.matches;
  const home = document.getElementById('gif-panel');
  if (dockSide) rightColEl.appendChild(bottomPanelsEl);
  else home.parentNode.insertBefore(bottomPanelsEl, home);
  document.body.classList.toggle('dock-side', dockSide);
  dockBarEl.hidden = !_hasTables;
  document.getElementById('dock-resize').hidden = !dockSide;
  document.getElementById('dock-side').classList.toggle('on', dockSide);
  document.getElementById('dock-below').classList.toggle('on', !dockSide);
  document.getElementById('dock-side').disabled = hasVod;
  document.getElementById('dock-note').textContent = hasVod ? 'Below while video is on' : '';
  _setRightCol();
  window.dispatchEvent(new Event('resize'));          // the pitch canvas re-fits its column
}
NARROW.addEventListener('change', () => { _applyDock(); resizeCanvas(); });
for (const [id, pref] of [['dock-side', 'side'], ['dock-below', 'below']]) {
  document.getElementById(id).addEventListener('click', () => {
    dockPref = pref;
    try { localStorage.setItem('opta-dock', pref); } catch (e) { /* storage unavailable */ }
    _applyDock();
  });
}
(function () {                                           // drag the left edge of the dock to widen it
  const grip = document.getElementById('dock-resize');
  grip.addEventListener('pointerdown', ev => {
    ev.preventDefault(); grip.setPointerCapture(ev.pointerId);
    const move = e => {
      const w = Math.min(DOCK_W_MAX, Math.max(DOCK_W_MIN, window.innerWidth - e.clientX));
      rightColEl.style.flexBasis = w + 'px';
      window.dispatchEvent(new Event('resize'));
    };
    const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up);
  });
})();

function _setRightCol() {
  const needRight = hasVod || dockSide || (showPhases && _hasPhases) || (showRuns && _hasRuns) ||
                    (showPressures && _hasPressures) || (showDefCompactness && _hasPhases) || (showShapes && _hasShapes);
  rightColEl.classList.toggle('active', needRight);
  phasesPanelEl.classList.toggle('active',   showPhases        && _hasPhases);
  runsPanelEl.classList.toggle('active',     showRuns          && _hasRuns);
  pressurePanelEl.classList.toggle('active', showPressures     && _hasPressures);
  dcPanelEl.classList.toggle('active',       showDefCompactness && _hasPhases);
  shapesPanelEl.classList.toggle('active',   showShapes         && _hasShapes);
}

function _hidePhasePanel() {
  phasesPanelEl.classList.remove('active');
  const others = hasVod || dockSide || (showRuns && _hasRuns) || (showPressures && _hasPressures) || (showDefCompactness && _hasPhases) || (showShapes && _hasShapes);
  if (!others) rightColEl.classList.remove('active');
}

function _boolLabel(v) {
  if (v === 'True')  return 'Yes';
  if (v === 'False') return 'No';
  return v || '—';
}

function formatRunLabel(s) {
  if (!s) return '—';
  return s.split('_').map(w => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');
}

function formatRunType(s) {
  if (!s) return '—';
  return s.replace(/([A-Z])/g, ' $1').trim().replace(/^./, c => c.toUpperCase());
}

// ── Info window helpers: team-colour jersey discs, Yes/No badges ──
// Per-frame panels call these: the DOM is touched only when the content actually changed (a panel that rebuilt its HTML every frame
// restarted hover states, selections and layout 25 times a second).
function _setHtml(el, html) { if (el._h !== html) { el._h = html; el.innerHTML = html; } }
function _setText(el, txt) { txt = String(txt); if (el._t !== txt) { el._t = txt; el.textContent = txt; } }
function _esc(s) { return String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }
function _teamCol(g) { return (D.colors && D.colors[g]) || '#888888'; }
// Jersey disc as drawn on the pitch: two-colour teams split left/right, the same soft 3D shading, the same outline
// rule (dark when both colours are light, light otherwise) and the same number colour rule (black on light kits,
// white on dark ones, white with a dark outline when the two colours are one light and one dark).
function _disc(g, j) {
  const c1 = _teamCol(g), c2 = teamColour2(g);
  const l1 = isLightColour(c1), l2 = c2 ? isLightColour(c2) : l1;
  const base = c2 ? 'linear-gradient(90deg,' + c1 + ' 50%,' + c2 + ' 50%)' : 'linear-gradient(' + c1 + ',' + c1 + ')';
  const shade = 'radial-gradient(circle,rgba(0,0,0,0) 55%,rgba(0,0,0,.2) 100%),' +
                'linear-gradient(135deg,rgba(255,255,255,.18) 0%,rgba(255,255,255,0) 50%,rgba(0,0,0,0) 50%,rgba(0,0,0,.24) 100%),';
  const border = (l1 && l2) ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.45)';
  let ink, extra = '';
  if (l1 !== l2) { ink = '#ffffff'; extra = ';text-shadow:0 0 1.5px #000,0 0 1.5px #000,0 0 1.5px #000,0 0 1px #000'; }
  else ink = l1 ? '#000000' : '#ffffff';
  const label = j !== null && j !== undefined && j !== '' ? _esc(j) : '';
  return '<span class="dsc" style="background:' + shade + base + ';background-origin:border-box;background-clip:border-box;border-color:' + border + ';color:' + ink + extra + '">' + label + '</span>';
}
function _teamName(g) { return g === 1 ? (D.lineup && D.lineup['teamname_1'] || 'Home') : g === 2 ? (D.lineup && D.lineup['teamname_2'] || 'Away') : ''; }
function _jerseyByName(g, name) {
  if (!D.lineup || !name) return null;
  for (let j = 1; j <= 99; j++) if (D.lineup[g + ':' + j] === name) return j;
  return null;
}
function _playerCell(g, j, name) {
  if (!name) return '';
  return '<span class="pl">' + _disc(g, j) + _esc(name) + '</span>';
}
function _yesNo(v) { return v === 'True' ? '<span class="yes">Yes</span>' : v === 'False' ? '<span class="no">No</span>' : ''; }
// Edge colours for a team's rows (as on the score ticker: both kit colours when the team has two). A colour that is too
// dark to read on the dark panel is shown as a light grey instead.
function _edgeOf(hex) {
  const h = String(hex || '#888888').replace('#', '');
  const v = h.length === 3 ? h.split('').map(c => parseInt(c + c, 16)) : [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
  return (0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]) < 35 ? "#8a93a6" : "#" + h;
}
function _edgeBg(g) {
  const c1 = _edgeOf(_teamCol(g)), c2 = teamColour2(g) ? _edgeOf(teamColour2(g)) : c1;
  return 'background-image:linear-gradient(to bottom,' + c1 + ' 50%,' + c2 + ' 50%);background-size:4px 100%;background-repeat:no-repeat;background-position:left top';
}
function _teamDot(g) { return ''; }   // team column is plain text (the jersey disc carries the team colour)
function _edge(g) { return _edgeBg(g); }

function _clearPhasePanel() {
  _setText(phaseTitleEl, '—');
  _setHtml(phaseTeamVal, '');
  _setHtml(phaseInitVal, '');
  _setHtml(phaseFirstVal, '');
  _setText(phasePassesVal, '');
  _setHtml(phaseGoalVal, '');
  _setHtml(phaseShotsVal, '');
  _setHtml(phaseQualList, '');
}

function updatePhaseOverlay(fi) {
  if (!showPhases || !_hasPhases) return;
  const period = String(D.meta.period[fi]);
  const t = D.meta.time[fi];
  const ps = D.phases[period];

  // No data for this period or no active phase → show empty state, panel stays open
  if (!ps || ps.length === 0) { _clearPhasePanel(); return; }

  // Binary search: find last phase whose start <= t
  let lo = 0, hi = ps.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (ps[mid].s <= t) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (idx < 0 || ps[idx].e < t) { _clearPhasePanel(); return; }

  const ph = ps[idx];

  const pg = ph.possG;
  _setText(phaseTitleEl, ph.l);
  _setHtml(phaseTeamVal, pg ? '<span class="pl">' + _disc(pg, '').replace('class="dsc"', 'class="dsc dot"') + _esc(_teamName(pg)) + '</span>' : '');
  _setHtml(phaseInitVal, _playerCell(pg, ph.initJ, ph.init));
  _setHtml(phaseFirstVal, _playerCell(pg, _jerseyByName(pg, ph.first), ph.first));
  _setText(phasePassesVal, ph.passes || '');
  _setHtml(phaseGoalVal, _yesNo(ph.goal));
  _setHtml(phaseShotsVal, _yesNo(ph.shots));

  const badges = [];
  const fp = ph.fp || [];
  for (let i = 0; i < fp.length; i++) if (fp[i].s <= t && fp[i].e >= t) { badges.push('Fast Passing'); break; }
  const dp = ph.dp || [];
  for (let i = 0; i < dp.length; i++) if (dp[i].s <= t && dp[i].e >= t) { badges.push('Direct Passing'); break; }
  const ol = ph.ol || [];
  for (let i = 0; i < ol.length; i++) {
    if (ol[i].s <= t && ol[i].e >= t) { badges.push((ol[i].att || '?') + ' vs ' + (ol[i].def || '?') + (ol[i].t ? ' ' + ol[i].t : '') + ' Overload'); break; }
  }
  _setHtml(phaseQualList, badges.map(x => '<span class="phase-badge">' + _esc(x) + '</span>').join(''));
}

// ─────────────────────────────────────────────────────────────────────────────
//  Runs panel
// ─────────────────────────────────────────────────────────────────────────────

function updateRunsPanel(fi) {
  if (!showRuns || !_hasRuns) return;
  const period = String(D.meta.period[fi]);
  const t = D.meta.time[fi];
  const rs = (D.runs && D.runs[period]) || [];
  const active = rs.filter(r => r.s <= t && r.e >= t);

  const cnt = document.getElementById('runs-count');
  _setText(cnt, active.length ? active.length + ' active' : 'none now');
  cnt.parentNode.classList.toggle('idle', !active.length);
  if (active.length === 0) {
    _setHtml(runsListEl, '<table class="mt"><thead><tr><th>Player</th><th>Label</th><th>Type</th></tr></thead><tbody><tr class="empt-row"><td colspan="3">No active runs at this moment</td></tr></tbody></table>');
    return;
  }
  _setHtml(runsListEl, '<table class="mt"><thead><tr><th>Player</th><th>Label</th><th>Type</th></tr></thead><tbody>' +
    active.map(r => '<tr><td style="' + _edge(r.g) + '">' + (_playerCell(r.g, r.j, r.player) || '') + '</td><td>' + _esc(formatRunLabel(r.label)) +
                    '</td><td>' + _esc(formatRunType(r.type)) + '</td></tr>').join('') + '</tbody></table>');
}

// Phases toggle button
const btnPhases = document.getElementById('btn-phases');
if (_hasPhases) {
  btnPhases.style.display = '';
  btnPhases.classList.add('btn-secondary');
  btnPhases.classList.remove('btn-primary');
  btnPhases.addEventListener('click', () => {
    showPhases = !showPhases;
    btnPhases.classList.toggle('btn-primary',   showPhases);
    btnPhases.classList.toggle('btn-secondary', !showPhases);
    _setRightCol();
    if (showPhases) render(currentFi);
  });
}

// Runs toggle button
const btnRuns = document.getElementById('btn-runs');
if (_hasRuns) {
  btnRuns.style.display = '';
  btnRuns.classList.add('btn-secondary');
  btnRuns.classList.remove('btn-primary');
  btnRuns.addEventListener('click', () => {
    showRuns = !showRuns;
    btnRuns.classList.toggle('btn-primary',   showRuns);
    btnRuns.classList.toggle('btn-secondary', !showRuns);
    _setRightCol();
    if (showRuns) render(currentFi);
  });
}

// Run highlights toggle button
const btnRunHighlights = document.getElementById('btn-run-highlights');
if (_hasRuns) {
  btnRunHighlights.style.display = '';
  btnRunHighlights.classList.add('btn-secondary');
  btnRunHighlights.classList.remove('btn-primary');
  btnRunHighlights.addEventListener('click', () => {
    showRunHighlights = !showRunHighlights;
    btnRunHighlights.classList.toggle('btn-primary',   showRunHighlights);
    btnRunHighlights.classList.toggle('btn-secondary', !showRunHighlights);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Player hover tooltip
// ─────────────────────────────────────────────────────────────────────────────

function findHoveredEntity(cx, cy) {
  if (!T.sc) return null;
  const hitR = (1.4 + 0.5) * T.sc;
  let closest = null, closestDist = hitR;
  for (const entity of D.entities) {
    if (entity.g === 4) continue;
    const inView = entity._bvSet && entity._bvSet.has(currentFi);
    if (inViewMode === 1 && !inView) continue;
    for (const src of D.sources) {
      if (!visibleSources.has(src.id)) continue;
      const pos = getPos(entity, src.id, currentFi);
      if (!pos) break;
      const [ex, ey] = tc(pos[0], pos[1]);
      const d = Math.sqrt((cx - ex) ** 2 + (cy - ey) ** 2);
      if (d < closestDist) { closestDist = d; closest = entity; }
      break;
    }
  }
  return closest;
}

// ── Hover card counts: passes, shots and goals this player has had so far, straight from the events feed ──
const _SHOT_TYPES = new Set(['shot_off_target', 'shot_post', 'shot_saved', 'shot_blocked', 'goal']);
const _evIndex = {};
function _playerCounts(g, j, fi) {
  const key = g + ':' + j;
  if (!_evIndex[key]) _evIndex[key] = (D.events || []).filter(e => e.g === g && e.jn === j && e.ti !== null && e.ti !== undefined);
  let passes = 0, shots = 0, goals = 0;
  for (const e of _evIndex[key]) {                              // events are sorted by frame
    if (e.fi > fi) break;
    if (e.t === 'pass') passes++;
    if (e.t === 'goal' && (e.quals || []).some(q => q.id === 28)) continue;   // own goal (qualifier 28): neither a shot nor a goal for this player
    if (_SHOT_TYPES.has(e.t)) shots++;
    if (e.t === 'goal') goals++;
  }
  return { passes, shots, goals };
}

function renderTooltip(entity, cx, cy) {
  if (!entity) {
    tooltipEl.classList.remove('visible');
    hoveredEntity = null;
    return;
  }
  hoveredEntity = entity;

  const name = (D.lineup && D.lineup[entity.g + ':' + entity.j]) || ('#' + entity.j);
  const period = String(D.meta.period[currentFi]);
  const t = D.meta.time[currentFi];
  const run = ((D.runs && D.runs[period]) || [])
    .find(r => r.g === entity.g && r.j === entity.j && r.s <= t && r.e >= t);

  let html = '<div class="tt-head">' + _disc(entity.g, entity.j) + '<div><div class="tt-name">' + _esc(name) + '</div><div class="tt-team">' + _esc(_teamName(entity.g)) + (_shapeRoleFor(entity.g, entity.j, currentFi) ? ' \u00B7 ' + _esc(_shapeRoleFor(entity.g, entity.j, currentFi)) : '') + '</div></div></div>';
  const ct = _playerCounts(entity.g, entity.j, currentFi);
  html += [['Passes', ct.passes], ['Shots', ct.shots], ['Goals', ct.goals]]
    .map(([l, n]) => '<div class="tt-row"><span class="tt-lbl">' + l + ':</span><span class="tt-val">' + n + '</span></div>').join('');
  if (run) {
    html += '<div class="tt-sep"></div>';
    if (run.label) html += '<div class="tt-row"><span class="tt-lbl">Label:</span><span class="tt-val">' + formatRunLabel(run.label) + '</span></div>';
    if (run.type)  html += '<div class="tt-row"><span class="tt-lbl">Type:</span><span class="tt-val">'  + formatRunType(run.type)   + '</span></div>';
  }
  html += _pressureTooltipExtra(entity.g, entity.j);
  tooltipEl.innerHTML = html;

  const W = canvas.width / DPR, H = canvas.height / DPR;
  const ttW = tooltipEl.offsetWidth || 160, ttH = tooltipEl.offsetHeight || 38;
  let tx = cx + 14, ty = cy - ttH - 10;
  if (tx + ttW > W) tx = cx - ttW - 14;
  if (ty < 0) ty = cy + 14;
  tooltipEl.style.left = tx + 'px';
  tooltipEl.style.top  = ty + 'px';
  tooltipEl.classList.add('visible');
}

canvas.addEventListener('mousemove', (e) => {
  const rect = canvas.getBoundingClientRect();
  _lastMouseX = (e.clientX - rect.left) * (canvas.width  / DPR / rect.width);     // CSS pixels
  _lastMouseY = (e.clientY - rect.top)  * (canvas.height / DPR / rect.height);
  renderTooltip(findHoveredEntity(_lastMouseX, _lastMouseY), _lastMouseX, _lastMouseY);
});

canvas.addEventListener('mouseleave', () => {
  tooltipEl.classList.remove('visible');
  hoveredEntity = null;
});

// ─────────────────────────────────────────────────────────────────────────────
//  Run highlights — glowing aura drawn under player circles
// ─────────────────────────────────────────────────────────────────────────────

let showRunHighlights = false;

function drawRunHighlights(fi) {
  if (!showRunHighlights || !_hasRuns) return;
  const period = String(D.meta.period[fi]);
  const t = D.meta.time[fi];
  const rs = (D.runs && D.runs[period]) || [];

  const sc = T.sc;
  const baseR = 1.4;
  // Glow ring sits just outside the player circle
  const ringR = (baseR + 0.55) * sc;

  ctx.save();
  ctx.setLineDash([]);

  for (const run of rs) {
    if (run.s > t || run.e < t || !run.g) continue;
    const entity = D.entities.find(e => e.g === run.g && e.j === run.j);
    if (!entity) continue;

    // Use the first visible source that has a position
    let pos = null;
    for (const src of D.sources) {
      if (!visibleSources.has(src.id)) continue;
      pos = getPos(entity, src.id, fi);
      if (pos) break;
    }
    if (!pos) continue;

    const [cx, cy] = tc(pos[0], pos[1]);
    const glowColor = D.colors[String(run.g)] || '#ffffff';

    ctx.globalAlpha = 0.9;
    ctx.shadowBlur    = Math.max(10, sc * 0.9);
    ctx.shadowColor   = glowColor;
    ctx.strokeStyle   = glowColor;
    ctx.lineWidth     = Math.max(1.5, sc * 0.13);
    ctx.beginPath();
    ctx.arc(cx, cy, ringR, 0, 2 * Math.PI);
    ctx.stroke();
  }

  ctx.restore();
  // Reset shadow so it doesn't bleed into subsequent draw calls
  ctx.shadowBlur  = 0;
  ctx.shadowColor = 'transparent';
  ctx.globalAlpha = 1;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Pressure arrows
// ─────────────────────────────────────────────────────────────────────────────

function _pressureEntityPos(g, j, fallbackX, fallbackY) {
  // Live tracked position, falling back to the static MA35 snapshot
  if (g && j) {
    const ent = D.entities.find(e => e.g === g && e.j === j);
    if (ent) {
      for (const src of D.sources) {
        if (!visibleSources.has(src.id)) continue;
        const pos = getPos(ent, src.id, currentFi);
        if (pos) return tc(pos[0], pos[1]);
        break;
      }
    }
  }
  return tc(fallbackX, fallbackY);
}

function drawPressureArrow(x1, y1, x2, y2, color, alpha, sc) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < sc * 0.5) return;
  const angle = Math.atan2(dy, dx);
  const headLen = Math.max(18, sc * 1.2);   // much larger head
  const headAng = Math.PI / 5;
  const stopR   = (1.4 + 0.8) * sc;
  const ratio   = Math.max(0, (len - stopR) / len);
  const ex = x1 + dx * ratio, ey = y1 + dy * ratio;

  ctx.save();
  ctx.globalAlpha = alpha * 0.92;
  ctx.strokeStyle = color;
  ctx.fillStyle   = color;
  ctx.lineWidth   = Math.max(3, sc * 0.32);   // thicker shaft
  ctx.setLineDash([Math.max(5, sc * 0.35), Math.max(3, sc * 0.2)]);
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(ex, ey); ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex - headLen * Math.cos(angle - headAng),
             ey - headLen * Math.sin(angle - headAng));
  ctx.lineTo(ex - headLen * Math.cos(angle + headAng),
             ey - headLen * Math.sin(angle + headAng));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawPressures(fi) {
  if (!showPressureHighlights || !_hasPressures) return;   // pitch highlights have their own Visual-only button; the table is the Tabular-info one
  const period = D.meta.period[fi];
  const t = D.meta.time[fi];
  const sc = T.sc;

  for (const pr of D.pressures) {
    if (pr.p !== period) continue;
    const dt = t - pr.t;
    if (dt < -1.0 || dt > 1.0) continue;
    const alpha = 1.0 - Math.abs(dt);

    // Live receiver position (tracked data) with static fallback
    const [rx, ry] = _pressureEntityPos(pr.rg, pr.rj, pr.rx, pr.ry);

    // Receiver highlight — white glow ring
    ctx.save();
    ctx.globalAlpha  = alpha * 0.9;
    ctx.strokeStyle  = '#ffffff';
    ctx.lineWidth    = Math.max(2.5, sc * 0.2);
    ctx.shadowBlur   = Math.max(10, sc * 0.7);
    ctx.shadowColor  = '#ffffff';
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(rx, ry, (1.4 + 0.8) * sc, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.restore();
    ctx.shadowBlur = 0; ctx.shadowColor = 'transparent';

    // Arrow from each pressor's live position to receiver's live position
    for (const prs of pr.prs) {
      const [px, py] = _pressureEntityPos(prs.g, prs.j, prs.x, prs.y);
      const color = D.colors[String(prs.g)] || '#ff8800';
      drawPressureArrow(px, py, rx, ry, color, alpha, sc);
    }
  }
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

// ── Pressure panel ───────────────────────────────────────────────────────────

function updatePressurePanel(fi) {
  if (!showPressures || !_hasPressures) return;
  const period = D.meta.period[fi];
  const t = D.meta.time[fi];
  const active = D.pressures.filter(pr => pr.p === period && Math.abs(t - pr.t) <= 1.0);
  const cnt = document.getElementById('pressure-count');
  _setText(cnt, active.length ? active.length + ' active' : 'none now');
  cnt.parentNode.classList.toggle('idle', !active.length);
  if (active.length === 0) {
    _setHtml(pressureListEl, '<table class="mt"><thead><tr><th>Under pressure</th><th>Pressuring</th><th>Intensity</th></tr></thead><tbody><tr class="empt-row"><td colspan="3">No pressure at this moment</td></tr></tbody></table>');
    return;
  }
  _setHtml(pressureListEl, '<table class="mt"><thead><tr><th>Under pressure</th><th>Pressuring</th><th>Intensity</th></tr></thead><tbody>' +
    active.map(pr => {
      const recvName = (D.lineup && D.lineup[pr.rg + ':' + pr.rj]) || ('#' + pr.rj);
      const pressors = pr.prs.map(p => _playerCell(p.g, p.j, (D.lineup && D.lineup[p.g + ':' + p.j]) || ('#' + p.j))).join(' ');
      const intensity = pr.pr ? pr.pr.charAt(0).toUpperCase() + pr.pr.slice(1) : '';
      return '<tr><td style="' + _edge(pr.rg) + '">' + _playerCell(pr.rg, pr.rj, recvName) + '</td><td style="white-space:normal">' + pressors +
             '</td><td>' + (intensity ? '<span class="yes">' + _esc(intensity) + '</span>' : '') + '</td></tr>';
    }).join('') + '</tbody></table>');
}

// ── Pressure-aware tooltip helper ────────────────────────────────────────────

function _pressureTooltipExtra(g, j) {
  if (!showPressureHighlights || !_hasPressures) return '';
  const period = D.meta.period[currentFi];
  const t = D.meta.time[currentFi];
  let extra = '';
  for (const pr of D.pressures) {
    if (pr.p !== period || Math.abs(t - pr.t) > 1.0) continue;
    const intensity = pr.pr ? pr.pr.charAt(0).toUpperCase() + pr.pr.slice(1) : '';
    if (pr.rg === g && pr.rj === j) {
      // This player is receiving pressure
      const names = pr.prs.map(p => (D.lineup && D.lineup[p.g + ':' + p.j]) || ('#' + p.j)).join(', ');
      extra += '<div class="tt-sep"></div>';
      extra += '<div class="tt-row"><span class="tt-lbl">Pressure:</span><span class="tt-val">' + intensity + '</span></div>';
      extra += '<div class="tt-row"><span class="tt-lbl">From:</span><span class="tt-val">' + names + '</span></div>';
    } else {
      for (const prs of pr.prs) {
        if (prs.g === g && prs.j === j) {
          // This player is a pressor
          const recv = (D.lineup && D.lineup[pr.rg + ':' + pr.rj]) || ('#' + pr.rj);
          extra += '<div class="tt-sep"></div>';
          extra += '<div class="tt-row"><span class="tt-lbl">Pressing:</span><span class="tt-val">' + recv + '</span></div>';
          extra += '<div class="tt-row"><span class="tt-lbl">Intensity:</span><span class="tt-val">' + intensity + '</span></div>';
          break;
        }
      }
    }
  }
  return extra;
}

// Pressures toggle button (defaults off)
const btnPressures = document.getElementById('btn-pressures');
if (_hasPressures) {
  btnPressures.style.display = '';
  btnPressures.addEventListener('click', () => {
    showPressures = !showPressures;
    btnPressures.classList.toggle('btn-primary',   showPressures);
    btnPressures.classList.toggle('btn-secondary', !showPressures);
    _setRightCol();
    render(currentFi);
  });
}

// Pressure highlights on the pitch (Visual only, defaults off)
const btnPressureHighlights = document.getElementById('btn-pressure-highlights');
if (_hasPressures) {
  btnPressureHighlights.style.display = '';
  btnPressureHighlights.addEventListener('click', () => {
    showPressureHighlights = !showPressureHighlights;
    btnPressureHighlights.classList.toggle('btn-primary',   showPressureHighlights);
    btnPressureHighlights.classList.toggle('btn-secondary', !showPressureHighlights);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Defensive Compactness — convex hull + panel
// ─────────────────────────────────────────────────────────────────────────────

function convexHull(pts) {
  if (pts.length < 3) return pts;
  pts = pts.slice().sort((a, b) => a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]);
  const cross = (O, A, B) => (A[0]-O[0])*(B[1]-O[1]) - (A[1]-O[1])*(B[0]-O[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length-2], lower[lower.length-1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length-1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length-2], upper[upper.length-1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function _findActivePhase(fi) {
  if (!_hasPhases) return null;
  const period = String(D.meta.period[fi]);
  const t = D.meta.time[fi];
  const ps = D.phases[period];
  if (!ps) return null;
  let lo = 0, hi = ps.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (ps[mid].s <= t) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return (idx >= 0 && ps[idx].e >= t) ? ps[idx] : null;
}

function drawDefCompactness(fi) {
  if (!showDefCompactness || !_hasPhases) return;
  const ph = _findActivePhase(fi);
  if (!ph || !ph.defG) return;

  const defG = ph.defG;
  const canvasPositions = [];
  for (const entity of D.entities) {
    if (entity.g !== defG || entity.gk) continue;
    const inView = entity._bvSet && entity._bvSet.has(fi);
    if (inViewMode === 1 && !inView) continue;
    for (const src of D.sources) {
      if (!visibleSources.has(src.id)) continue;
      const pos = getPos(entity, src.id, fi);
      if (pos) { canvasPositions.push(tc(pos[0], pos[1])); break; }
    }
  }
  if (canvasPositions.length < 3) return;

  const hull = convexHull(canvasPositions);
  if (hull.length < 3) return;

  const teamColor = D.colors[String(defG)] || '#888';
  ctx.beginPath();
  ctx.moveTo(hull[0][0], hull[0][1]);
  for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i][0], hull[i][1]);
  ctx.closePath();

  ctx.globalAlpha = 0.10;
  ctx.fillStyle = teamColor;
  ctx.fill();

  ctx.globalAlpha = 0.38;
  ctx.strokeStyle = teamColor;
  ctx.lineWidth = Math.max(1.5, T.sc * 0.1);
  ctx.setLineDash([Math.max(4, T.sc * 0.25), Math.max(2, T.sc * 0.15)]);
  ctx.stroke();

  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

// Largest average coverage in the match: the compactness bar shows the current coverage relative to it.
const _dcMax = (() => {
  let m = 0;
  for (const per of Object.values(D.phases || {})) for (const ph of per) for (const d of (ph.dc || [])) { const v = parseFloat(d.adc); if (v > m) m = v; }
  return m;
})();

function updateDCPanel(fi) {
  if (!showDefCompactness || !_hasPhases) return;
  const ph = _findActivePhase(fi);
  const bar = document.getElementById('dc-bar'), team = document.getElementById('dc-team');
  const reset = () => { _setText(dcLabelVal, '\u2014'); _setText(dcAdcVal, '\u2014'); bar.style.width = '0'; _setHtml(team, ''); };
  if (!ph) { reset(); return; }

  const t = D.meta.time[fi];
  const dc = ph.dc || [];
  let dcLabel = '\u2014', dcAdc = '\u2014', adcNum = 0;
  for (let i = 0; i < dc.length; i++) {
    if (dc[i].s <= t && dc[i].e >= t) {
      dcLabel = dc[i].v || '\u2014';
      adcNum  = dc[i].adc ? parseFloat(dc[i].adc) : 0;
      dcAdc   = adcNum ? Math.round(adcNum).toLocaleString() : '\u2014';
      break;
    }
  }
  const dg = ph.possG ? (ph.possG === 1 ? 2 : 1) : 0;                  // the defending team is the one not in possession
  _setText(dcLabelVal, dcLabel);
  _setText(dcAdcVal, dcAdc);
  bar.style.width = (_dcMax > 0 && adcNum ? Math.min(100, adcNum / _dcMax * 100) : 0) + '%';
  bar.style.background = dg ? 'linear-gradient(90deg, rgba(255,255,255,.25), ' + _teamCol(dg) + ')' : '';
  _setHtml(team, dg ? '<span class="pl">' + _disc(dg, '').replace('class="dsc"', 'class="dsc dot"') + _esc(_teamName(dg)) + '</span>' : '');
}

// Def Compactness toggle button
const btnDefCompactness = document.getElementById('btn-def-compactness');
if (_hasPhases) {
  btnDefCompactness.style.display = '';
  btnDefCompactness.addEventListener('click', () => {
    showDefCompactness = !showDefCompactness;
    btnDefCompactness.classList.toggle('btn-primary',   showDefCompactness);
    btnDefCompactness.classList.toggle('btn-secondary', !showDefCompactness);
    _setRightCol();
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Shapes (optional remoteshape feed): the "Shape analysis" window in the sidebar
//  Segments of a team's in / out of possession shape, each with its roles at their average position and the
//  feed's own statistics. Nothing is calculated here.
// ─────────────────────────────────────────────────────────────────────────────

const _SH_PALETTE = ['#e6c8ef', '#9fb4ff', '#ffd7bf', '#c6dcff', '#f7c7b0', '#d9c8ff', '#ffe3a8'];
const _shFormationCol = f => { let h = 0; for (const ch of String(f)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return _SH_PALETTE[h % _SH_PALETTE.length]; };
const _SH_STATS = {
  ip:  [['goals', 'Goals'], ['attempts', 'Attempts'], ['xG', 'xG'], ['openPlayCross', 'Open play crosses'], ['touches', 'Touches'], ['passes', 'Passes'],
        ['lbp', 'Line-breaking passes'], ['midfieldLbp', 'Midfield line-breaking passes'], ['defensiveLbp', 'Defensive line-breaking passes'], ['xT', 'xT']],
  oop: [['goals', 'Goals conceded'], ['attempts', 'Attempts conceded'], ['xG', 'xG conceded'], ['openPlayCross', 'Open play crosses conceded'], ['touches', 'Touches conceded'],
        ['passes', 'Passes conceded'], ['lbp', 'Line-breaking passes conceded'], ['midfieldLbp', 'Midfield line-breaking conceded'], ['defensiveLbp', 'Defensive line-breaking conceded'], ['xT', 'xT conceded']],
};
let shapesTeam = 0, shapesPhase = 'ip', shapesPinned = null, _shapesKey = '';
const _shEl = id => document.getElementById(id);

/** Index of the segment of ``side`` that contains this period time, or -1 (the feed has gaps). */
function _shapeSegAt(g, side, p, t) {
  const list = (D.shapes && D.shapes[g] && D.shapes[g][side]) || [];
  return list.findIndex(s => s.p === p && s.s <= t && t < s.e);
}
/** Team in possession at this frame (0 when unknown). */
function _possessionTeam(fi) {
  for (const src of D.sources) {
    if (!visibleSources.has(src.id) || !src.possession || !src.possession[fi]) continue;
    return src.possession[fi].g || 0;
  }
  return 0;
}
/** A player's role label now, for the hover card: the shape of the phase his team is in, else the other one. */
function _shapeRoleFor(g, j, fi) {
  if (!_hasShapes || !D.shapes[g]) return '';
  const p = D.meta.period[fi], t = D.meta.time[fi], poss = _possessionTeam(fi);
  const order = poss && poss !== g ? ['oop', 'ip'] : ['ip', 'oop'];
  for (const side of order) {
    const i = _shapeSegAt(g, side, p, t);
    if (i < 0) continue;
    const r = D.shapes[g][side][i].r.find(x => x.j === j);
    if (r && r.r) return r.r;
  }
  return '';
}

function _shapePitchSVG(g, seg) {
  const W = 105, H = 68, m = 3, c1 = _teamCol(g), c2 = teamColour2(g);
  const l1 = isLightColour(c1), l2 = c2 ? isLightColour(c2) : l1;
  const ink = l1 !== l2 ? '#ffffff' : (l1 ? '#000000' : '#ffffff');
  const outline = (l1 && l2) ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.55)';
  const ln = 'stroke="rgba(255,255,255,.75)" stroke-width=".35" fill="none"';
  let s = '<svg viewBox="' + (-m) + ' ' + (-m) + ' ' + (W + 2 * m) + ' ' + (H + 2 * m) + '" role="img" aria-label="Average role positions">' +
    '<defs><linearGradient id="shk"><stop offset="50%" stop-color="' + c1 + '"/><stop offset="50%" stop-color="' + (c2 || c1) + '"/></linearGradient>' +
    '<radialGradient id="shs"><stop offset="55%" stop-color="rgba(0,0,0,0)"/><stop offset="100%" stop-color="rgba(0,0,0,.22)"/></radialGradient></defs>' +
    '<rect x="' + (-m) + '" y="' + (-m) + '" width="' + (W + 2 * m) + '" height="' + (H + 2 * m) + '" fill="#22633a"/>';
  for (let i = 0; i < 10; i += 2) s += '<rect x="' + (i * W / 10) + '" y="0" width="' + (W / 10) + '" height="' + H + '" fill="rgba(255,255,255,.035)"/>';
  s += '<rect width="' + W + '" height="' + H + '" ' + ln + '/><line x1="' + W / 2 + '" y1="0" x2="' + W / 2 + '" y2="' + H + '" ' + ln + '/><circle cx="' + W / 2 + '" cy="' + H / 2 + '" r="9.15" ' + ln + '/><circle cx="' + W / 2 + '" cy="' + H / 2 + '" r=".5" fill="rgba(255,255,255,.75)"/>' +
    '<circle cx="11" cy="' + H / 2 + '" r=".5" fill="rgba(255,255,255,.75)"/><circle cx="' + (W - 11) + '" cy="' + H / 2 + '" r=".5" fill="rgba(255,255,255,.75)"/>' +
    '<path d="M16.5 ' + (H / 2 - 7.3126) + ' A9.15 9.15 0 0 1 16.5 ' + (H / 2 + 7.3126) + '" ' + ln + '/><path d="M' + (W - 16.5) + ' ' + (H / 2 - 7.3126) + ' A9.15 9.15 0 0 0 ' + (W - 16.5) + ' ' + (H / 2 + 7.3126) + '" ' + ln + '/>' +
    '<path d="M0 1 A1 1 0 0 0 1 0 M' + (W - 1) + ' 0 A1 1 0 0 0 ' + W + ' 1 M0 ' + (H - 1) + ' A1 1 0 0 1 1 ' + H + ' M' + (W - 1) + ' ' + H + ' A1 1 0 0 1 ' + W + ' ' + (H - 1) + '" ' + ln + '/>' +
    '<rect y="' + (H / 2 - 20.16) + '" width="16.5" height="40.32" ' + ln + '/><rect x="' + (W - 16.5) + '" y="' + (H / 2 - 20.16) + '" width="16.5" height="40.32" ' + ln + '/>' +
    '<rect y="' + (H / 2 - 9.16) + '" width="5.5" height="18.32" ' + ln + '/><rect x="' + (W - 5.5) + '" y="' + (H / 2 - 9.16) + '" width="5.5" height="18.32" ' + ln + '/>' +
    '<text x="' + W / 2 + '" y="' + (H + 2.3) + '" font-size="2" fill="rgba(255,255,255,.7)" text-anchor="middle" font-family="DM Mono, monospace" letter-spacing=".35">ATTACKING DIRECTION ▸▸▸</text>';
  for (const r of seg.r) {   // x: 0 own goal .. 100 opposition goal; y: 100 is the attacking team's left (top of the picture)
    const X = r.x / 100 * W, Y = (100 - r.y) / 100 * H;
    s += '<g class="sh-p"><circle cx="' + X + '" cy="' + Y + '" r="3.4" fill="url(#shk)" stroke="' + outline + '" stroke-width=".35"/><circle cx="' + X + '" cy="' + Y + '" r="3.4" fill="url(#shs)"/>' +
      '<text x="' + X + '" y="' + (Y + 1.35) + '" font-size="3.8" font-weight="700" text-anchor="middle" fill="' + ink + '"' +
      (l1 !== l2 ? ' stroke="rgba(0,0,0,.85)" stroke-width=".7" paint-order="stroke"' : '') + ' font-family="Roboto, Arial, sans-serif">' + _esc(r.j) + '</text>' +
      '<g class="sh-role"><rect x="' + (X - 5.5) + '" y="' + (Y + 3.9) + '" width="11" height="3.6" rx="1.8" fill="rgba(20,6,31,.9)"/><text x="' + X + '" y="' + (Y + 6.5) + '" font-size="2.5" text-anchor="middle" fill="#fff" font-family="DM Mono, monospace">' + _esc(r.r) + '</text></g></g>';
  }
  return s + '</svg>';
}

function _shapeTimeline(g, side, selIdx) {
  const list = D.shapes[g][side];
  const len = {};
  for (const gg of [1, 2]) for (const sd of ['ip', 'oop']) for (const s of ((D.shapes[gg] || {})[sd] || [])) len[s.p] = Math.max(len[s.p] || 0, s.e);
  const l1 = len[1] || 2700, l2 = len[2] || 2700, tot = l1 + l2;
  const abs = (p, t) => (p === 1 ? t : l1 + t);
  let h = '', prev = 0;
  list.forEach((s, i) => {
    const a = abs(s.p, s.s), e = abs(s.p, s.e);
    if (a > prev + 1) h += '<div class="gap" style="flex:' + (a - prev) + '"></div>';
    h += '<button type="button" class="' + (i === selIdx ? 'sel' : '') + '" data-i="' + i + '" style="flex:' + (e - a) + ';background:' + _shFormationCol(s.f) + '" title="' + _esc(s.l) + ' · P' + s.p + ' ' + _clock(s.p, s.s) + '–' + _clock(s.p, s.e) + '">' + ((e - a) / tot > .07 ? _esc(s.f) : '') + '</button>';
    prev = Math.max(prev, e);
  });
  if (prev < tot) h += '<div class="gap" style="flex:' + (tot - prev) + '"></div>';
  h += '<span class="now" id="shapes-now-mark"></span>';
  const tick = (sec, label) => '<span style="left:' + sec / tot * 100 + '%">' + label + '</span>';
  const axis = tick(0, "0'") + tick(900, "15'") + tick(1800, "30'") + tick(2700, "45'") + tick(l1 + 900, "60'") + tick(l1 + 1800, "75'") + tick(l1 + 2700, "90'");
  return { html: h, axis, tot, abs };
}
const _PERIOD_OFFSET = { 1: 0, 2: 2700, 3: 5400, 4: 6300 };   // match clock: period 2 starts at 45:00
const _clock = (p, s) => _mmss(s + (_PERIOD_OFFSET[p] || 0));
const _mmss = s => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(Math.floor(s % 60)).padStart(2, '0');

function updateShapesPanel(fi) {
  if (!showShapes || !_hasShapes) return;
  const p = D.meta.period[fi], t = D.meta.time[fi];
  if (!shapesTeam) shapesTeam = _possessionTeam(fi) || (D.shapes[1] ? 1 : 2);
  const g = shapesTeam, side = shapesPhase;
  const list = (D.shapes[g] && D.shapes[g][side]) || [];
  const liveIdx = _shapeSegAt(g, side, p, t);
  const idx = shapesPinned !== null && shapesPinned < list.length ? shapesPinned : liveIdx;
  _shEl('shapes-now').textContent = 'P' + p + ' ' + _clock(p, t);
  const key = [g, side, idx, shapesPinned, _teamCol(g), teamColour2(g) || '', list.length].join('|');
  if (key !== _shapesKey) {
    _shapesKey = key;
    for (const b of _shEl('shapes-phase').children) b.classList.toggle('on', b.dataset.p === side);
    for (const b of _shEl('shapes-team').children) {
      const bg = Number(b.dataset.g);
      b.classList.toggle('on', bg === g);
      b.hidden = !D.shapes[bg];
      b.innerHTML = _disc(bg, '').replace('class="dsc"', 'class="dsc dot"') + _esc(_teamName(bg));
    }
    const seg = idx >= 0 ? list[idx] : null;
    _shEl('shapes-chip').innerHTML = seg ? _esc(seg.l || seg.f) + (seg.l && seg.f ? '<small>' + _esc(seg.f) + '</small>' : '') : '<span class="none">No shape for this moment</span>';
    _shEl('shapes-range').textContent = seg ? 'P' + seg.p + ' ' + _clock(seg.p, seg.s) + '–' + _clock(seg.p, seg.e) : '';
    _shEl('shapes-pitch').innerHTML = seg ? _shapePitchSVG(g, seg) : '<div class="empt">The feed has no ' + (side === 'ip' ? 'in' : 'out of') + ' possession shape for ' + _esc(_teamName(g)) + ' at this moment. Pick a segment below.</div>';
    const tl = _shapeTimeline(g, side, idx);
    _shEl('shapes-tl').innerHTML = tl.html; _shEl('shapes-axis').innerHTML = tl.axis;
    _shEl('shapes-follow').hidden = shapesPinned === null;
    _shEl('shapes-stat-h').textContent = side === 'ip' ? 'In possession statistics' : 'Out of possession statistics';
    const rows = seg ? _SH_STATS[side].filter(([k]) => seg.o[k] !== undefined).map(([k, lbl]) => {
      let v = seg.o[k];
      if (k === 'passes' && side === 'ip' && seg.o.successfulPasses !== undefined) v = seg.o.successfulPasses + ' / ' + v;
      else if (k === 'xG' || k === 'xT') v = Number(v).toFixed(2);
      return '<tr><td>' + lbl + (k === 'passes' && side === 'ip' && seg.o.successfulPasses !== undefined ? ' (successful / total)' : '') + '</td><td>' + _esc(v) + '</td></tr>';
    }) : [];
    _shEl('shapes-stats').innerHTML = rows.join('') || '<tr><td colspan="2" class="empt-row">No statistics for this segment</td></tr>';
  }
  const tot = [1, 2].reduce((a, gg) => a, 0);   // timeline width is rebuilt with the key; the marker follows playback
  const mark = _shEl('shapes-now-mark');
  if (mark) {
    const len = {};
    for (const gg of [1, 2]) for (const sd of ['ip', 'oop']) for (const s of ((D.shapes[gg] || {})[sd] || [])) len[s.p] = Math.max(len[s.p] || 0, s.e);
    const l1 = len[1] || 2700, l2 = len[2] || 2700;
    mark.style.left = ((p === 1 ? t : l1 + t) / (l1 + l2) * 100) + '%';
  }
}
(function () {
  if (!_hasShapes) return;
  const btn = document.getElementById('btn-shapes');
  btn.style.display = '';
  btn.addEventListener('click', () => {
    showShapes = !showShapes;
    btn.classList.toggle('btn-primary',   showShapes);
    btn.classList.toggle('btn-secondary', !showShapes);
    _shapesKey = '';
    _setRightCol();
    render(currentFi);
  });
  _shEl('shapes-phase').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-p]'); if (!b) return;
    shapesPhase = b.dataset.p; shapesPinned = null; _shapesKey = ''; render(currentFi);
  });
  _shEl('shapes-team').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-g]'); if (!b) return;
    shapesTeam = Number(b.dataset.g); shapesPinned = null; _shapesKey = ''; render(currentFi);
  });
  _shEl('shapes-tl').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-i]'); if (!b) return;
    const list = D.shapes[shapesTeam][shapesPhase], i = Number(b.dataset.i), s = list[i];
    shapesPinned = i; _shapesKey = '';
    render(currentFi);
  });
  _shEl('shapes-follow').addEventListener('click', () => { shapesPinned = null; _shapesKey = ''; render(currentFi); });
})();

// ─────────────────────────────────────────────────────────────────────────────
//  Phase overlay — label + attack-direction arrow on the pitch
// ─────────────────────────────────────────────────────────────────────────────

function _getAttackDir(possG, fi) {
  // Determine attack direction from the possessing team's goalkeeper x-position.
  // A goalkeeper on the left side (x < 0) means that team's goal is on the left,
  // so they attack towards the right (+x), and vice-versa.
  for (const entity of D.entities) {
    if (entity.g !== possG || !entity.gk) continue;
    for (const src of D.sources) {
      if (!visibleSources.has(src.id)) continue;
      const pos = getPos(entity, src.id, fi);
      if (pos) return pos[0] < 0 ? 'right' : 'left';
      break;
    }
  }
  // Fallback: assume home team (tg=1) attacks right in P1, left in P2
  return (possG === 1) === (D.meta.period[fi] === 1) ? 'right' : 'left';
}

function drawPhaseOverlay(fi) {
  if (!showPhaseOverlay || !_hasPhases) return;
  const ph = _findActivePhase(fi);
  if (!ph || !ph.possG) return;

  const possG     = ph.possG;
  const teamColor = D.colors[String(possG)] || '#ffffff';
  const sc        = T.sc;
  const attackDir = _getAttackDir(possG, fi);
  // Same light/dark rule as the players: black outline on a light team colour, white on a dark one
  const outline   = isLightColour(teamColor) ? 'rgba(0,0,0,0.9)' : 'rgba(255,255,255,0.9)';

  // Position text 10m above the bottom touchline, centered horizontally
  const [, innerBottomY] = tc(0, -(D.pitch.W / 2) + 10);
  const fontSize  = Math.max(54, sc * 4.8) * 0.6;   // 40% smaller than the original size
  const textY     = innerBottomY;
  const textX     = canvas.width / DPR / 2;
  const arrowY    = textY + fontSize + Math.max(10, sc * 0.4);

  // Everything is drawn opaque on a scratch layer and composited once at 65 %. Drawing the outline and
  // fill separately at partial opacity would let the outline show through the inside of the letters.
  const dpr = DPR || 1;
  const w = canvas.width / dpr, h = canvas.height / dpr;
  if (!_phaseLayer) _phaseLayer = document.createElement('canvas');
  if (_phaseLayer.width !== canvas.width || _phaseLayer.height !== canvas.height) {
    _phaseLayer.width = canvas.width; _phaseLayer.height = canvas.height;
  }
  const g = _phaseLayer.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, _phaseLayer.width, _phaseLayer.height);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);

  // ── Phase label: outline underneath, team colour on top ───────────────────
  const label = ph.l.toUpperCase();
  g.font          = '700 ' + fontSize + 'px ' + FONT_SANS;
  g.letterSpacing = '0.06em';
  g.textAlign     = 'center';
  g.textBaseline  = 'middle';
  g.lineJoin      = 'round';
  g.strokeStyle   = outline;
  g.lineWidth     = Math.max(3, fontSize * 0.12);
  g.strokeText(label, textX, textY);
  g.fillStyle     = teamColor;
  g.fillText(label, textX, textY);
  g.letterSpacing = '0px';

  // ── Attack direction: stream of chevrons travelling in the attack direction ─
  // The offset comes from the frame index, so it moves while playing and holds still when paused.
  const dir      = attackDir === 'right' ? 1 : -1;
  const halfW    = Math.max(40, sc * 3.2);
  const chevH    = Math.max(7, sc * 0.55);          // half-height of a chevron
  const spacing  = chevH * 3.4;
  const count    = Math.max(4, Math.round((2 * halfW) / spacing));
  const span     = count * spacing;
  const shift    = (fi * chevH * 0.18) % spacing;   // 0 .. spacing

  // One chevron is drawn opaque on a small scratch canvas, then faded onto the layer.
  const pad  = Math.max(4.5, sc * 0.32);
  const cw   = Math.ceil(chevH * 2 + pad * 2), chh = Math.ceil(chevH * 2 + pad * 2);
  if (!_chevTile) _chevTile = document.createElement('canvas');
  _chevTile.width = Math.ceil(cw * dpr); _chevTile.height = Math.ceil(chh * dpr);
  const t = _chevTile.getContext('2d');
  t.setTransform(dpr, 0, 0, dpr, 0, 0);
  t.lineJoin = 'round'; t.lineCap = 'round';
  const cx0 = cw / 2 - dir * chevH * 0.1, cy0 = chh / 2;
  t.beginPath();
  t.moveTo(cx0 - dir * chevH * 0.6, cy0 - chevH);
  t.lineTo(cx0 + dir * chevH * 0.4, cy0);
  t.lineTo(cx0 - dir * chevH * 0.6, cy0 + chevH);
  t.lineWidth = Math.max(4.5, sc * 0.32); t.strokeStyle = outline;  t.stroke();
  t.lineWidth = Math.max(2.5, sc * 0.18); t.strokeStyle = teamColor; t.stroke();

  for (let k = 0; k < count; k++) {
    // u runs 0 (tail) → 1 (head) and wraps, so chevrons loop along the lane
    const u = (((k * spacing + shift) % span) + span) % span / span;
    const x = textX + dir * (-span / 2 + u * span);
    // Fade in at the tail, brighten toward the head, fade out at the very end
    g.globalAlpha = Math.min(1, u / 0.12) * Math.min(1, (1 - u) / 0.1) * (0.2 + 0.8 * u);
    g.drawImage(_chevTile, x - cx0, arrowY - cy0, cw, chh);
  }
  g.globalAlpha = 1;

  ctx.save();
  ctx.globalAlpha = 0.65;
  ctx.drawImage(_phaseLayer, 0, 0, w, h);
  ctx.restore();
}

var _phaseLayer = null;   // scratch layers for the phase overlay (see drawPhaseOverlay)
var _chevTile   = null;

// Phase Overlay toggle button
const btnPhaseOverlay = document.getElementById('btn-phase-overlay');
if (_hasPhases) {
  btnPhaseOverlay.style.display = '';
  btnPhaseOverlay.addEventListener('click', () => {
    showPhaseOverlay = !showPhaseOverlay;
    btnPhaseOverlay.classList.toggle('btn-primary',   showPhaseOverlay);
    btnPhaseOverlay.classList.toggle('btn-secondary', !showPhaseOverlay);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Overload overlay — glow ring on ball + label during active overload
// ─────────────────────────────────────────────────────────────────────────────

function drawOverloadOverlay(fi) {
  if (!showOverloadOverlay || !_hasPhases) return;
  const ph = _findActivePhase(fi);
  if (!ph) return;

  const t = D.meta.time[fi];
  const ol = ph.ol || [];
  let activeOl = null;
  for (let i = 0; i < ol.length; i++) {
    if (ol[i].s <= t && ol[i].e >= t) { activeOl = ol[i]; break; }
  }
  if (!activeOl) return;

  // Find ball position via first visible source
  const ballEntity = D.entities.find(e => e.g === 4);
  if (!ballEntity) return;
  let ballPos = null;
  for (const src of D.sources) {
    if (!visibleSources.has(src.id)) continue;
    ballPos = getPos(ballEntity, src.id, fi);
    if (ballPos) break;
  }
  if (!ballPos) return;

  const [bx, by] = tc(ballPos[0], ballPos[1]);
  const sc = T.sc;
  const ballColor = D.colors['4'] || '#ffffff';

  // ── Glow ring around ball ──
  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha  = 0.88;
  ctx.strokeStyle  = ballColor;
  ctx.lineWidth    = Math.max(2, sc * 0.18);
  ctx.shadowBlur   = Math.max(12, sc * 0.9);
  ctx.shadowColor  = ballColor;
  ctx.beginPath();
  ctx.arc(bx, by, (0.7 + 0.7) * sc, 0, 2 * Math.PI);
  ctx.stroke();
  ctx.restore();
  ctx.shadowBlur = 0; ctx.shadowColor = 'transparent';

  // ── Label: "X vs Y Z Overload" ──
  const text = (activeOl.att || '?') + ' vs ' + (activeOl.def || '?') +
               (activeOl.t ? ' ' + activeOl.t : '') + ' Overload';
  const fontSize = Math.max(11, sc * 0.9);
  const ty = by - (0.7 + 0.7) * sc - Math.max(5, sc * 0.25);

  ctx.save();
  ctx.font          = '700 ' + fontSize + 'px ' + FONT_SANS;
  ctx.letterSpacing = '0.03em';
  ctx.textAlign     = 'center';
  ctx.textBaseline  = 'bottom';
  ctx.lineJoin      = 'round';
  ctx.strokeStyle   = 'rgba(0,0,0,0.85)';
  ctx.lineWidth     = Math.max(2, fontSize * 0.14);
  ctx.strokeText(text, bx, ty);
  ctx.fillStyle     = ballColor;
  ctx.fillText(text, bx, ty);
  ctx.letterSpacing = '0px';
  ctx.restore();
}

// Overload Overlay toggle button
const btnOverloadOverlay = document.getElementById('btn-overload-overlay');
if (_hasPhases) {
  btnOverloadOverlay.style.display = '';
  btnOverloadOverlay.addEventListener('click', () => {
    showOverloadOverlay = !showOverloadOverlay;
    btnOverloadOverlay.classList.toggle('btn-primary',   showOverloadOverlay);
    btnOverloadOverlay.classList.toggle('btn-secondary', !showOverloadOverlay);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Run Info overlay — display label and type below player
// ─────────────────────────────────────────────────────────────────────────────

function drawRunInfo(fi) {
  if (!showRunInfo || !_hasRuns) return;
  const period = String(D.meta.period[fi]);
  const t = D.meta.time[fi];
  const rs = (D.runs && D.runs[period]) || [];

  const sc = T.sc;
  const fontSize = Math.max(9, sc * 0.7 * overlayTextSize);
  const offsetY = (1.4 + 0.5) * sc;

  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha = 0.95;
  ctx.font = '400 ' + fontSize + 'px ' + FONT_SANS;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  for (const run of rs) {
    if (run.s > t || run.e < t || !run.g || !run.j) continue;
    const entity = D.entities.find(e => e.g === run.g && e.j === run.j);
    if (!entity) continue;

    let pos = null;
    for (const src of D.sources) {
      if (!visibleSources.has(src.id)) continue;
      pos = getPos(entity, src.id, fi);
      if (pos) break;
    }
    if (!pos) continue;

    const [cx, cy] = tc(pos[0], pos[1]);
    const teamColor = D.colors[String(run.g)] || '#ffffff';

    // Draw Label only
    if (run.label) {
      const label = formatRunLabel(run.label);
      ctx.strokeStyle = 'rgba(0,0,0,0.5)';
      ctx.lineWidth = Math.max(2, fontSize * 0.2);
      ctx.strokeText(label, cx, cy + offsetY);
      ctx.fillStyle = teamColor;
      ctx.fillText(label, cx, cy + offsetY);
    }
  }

  ctx.restore();
}

// Run Info toggle button
const btnRunInfo = document.getElementById('btn-run-info');
if (_hasRuns) {
  btnRunInfo.style.display = '';
  btnRunInfo.addEventListener('click', () => {
    showRunInfo = !showRunInfo;
    btnRunInfo.classList.toggle('btn-primary',   showRunInfo);
    btnRunInfo.classList.toggle('btn-secondary', !showRunInfo);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Pressure Info overlay — display pressure details below player
// ─────────────────────────────────────────────────────────────────────────────

function drawPressureInfo(fi) {
  if (!showPressureInfo || !_hasPressures) return;
  const period = D.meta.period[fi];
  const t = D.meta.time[fi];

  const sc = T.sc;
  const fontSize = Math.max(9, sc * 0.7 * overlayTextSize);
  const offsetY = (1.4 + 0.5) * sc;
  const pressureOffsetY = offsetY + fontSize + 2;  // Below Run Info
  const pressingOffsetY = pressureOffsetY + fontSize + 2;  // Below Pressure

  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha = 0.95;
  ctx.font = '400 ' + fontSize + 'px ' + FONT_SANS;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  // Process all pressures for this frame
  for (const pr of D.pressures) {
    if (pr.p !== period || Math.abs(t - pr.t) > 1.0) continue;

    // Check receiver (being pressed) — positioned below Run Info
    if (pr.rg && pr.rj) {
      const entity = D.entities.find(e => e.g === pr.rg && e.j === pr.rj);
      if (entity) {
        let pos = null;
        for (const src of D.sources) {
          if (!visibleSources.has(src.id)) continue;
          pos = getPos(entity, src.id, fi);
          if (pos) break;
        }
        if (pos) {
          const [cx, cy] = tc(pos[0], pos[1]);
          const intensity = pr.pr ? pr.pr.charAt(0).toUpperCase() + pr.pr.slice(1) : 'Moderate';
          const text = 'Pressure: ' + intensity;
          const teamColor = D.colors[String(pr.rg)] || '#ffffff';
          ctx.strokeStyle = 'rgba(0,0,0,0.5)';
          ctx.lineWidth = Math.max(2, fontSize * 0.2);
          ctx.fillStyle = teamColor;
          ctx.strokeText(text, cx, cy + pressureOffsetY);
          ctx.fillText(text, cx, cy + pressureOffsetY);
        }
      }
    }

    // Check pressors (applying pressure) — positioned even lower
    for (const prs of pr.prs) {
      if (prs.g && prs.j) {
        const entity = D.entities.find(e => e.g === prs.g && e.j === prs.j);
        if (entity) {
          let pos = null;
          for (const src of D.sources) {
            if (!visibleSources.has(src.id)) continue;
            pos = getPos(entity, src.id, fi);
            if (pos) break;
          }
          if (pos) {
            const [cx, cy] = tc(pos[0], pos[1]);
            const text = 'Pressing';
            const teamColor = D.colors[String(prs.g)] || '#ffffff';
            ctx.strokeStyle = 'rgba(0,0,0,0.5)';
            ctx.lineWidth = Math.max(2, fontSize * 0.2);
            ctx.fillStyle = teamColor;
            ctx.strokeText(text, cx, cy + pressingOffsetY);
            ctx.fillText(text, cx, cy + pressingOffsetY);
          }
        }
      }
    }
  }

  ctx.restore();
}

// Pressure Info toggle button
const btnPressureInfo = document.getElementById('btn-pressure-info');
if (_hasPressures) {
  btnPressureInfo.style.display = '';
  btnPressureInfo.addEventListener('click', () => {
    showPressureInfo = !showPressureInfo;
    btnPressureInfo.classList.toggle('btn-primary',   showPressureInfo);
    btnPressureInfo.classList.toggle('btn-secondary', !showPressureInfo);
    render(currentFi);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Event labels — helpers for drawing an event name beneath the player who makes the action
// ─────────────────────────────────────────────────────────────────────────────

// Position of the player who made `evt` (first visible source that has them at
// frame `fi`), or null when the event has no player or they are not on the pitch.
function actorPosFor(evt, fi) {
  if (!evt || evt.jn === null || evt.g === null) return null;
  const entity = D.entities.find(e => e.g === evt.g && e.j === evt.jn);
  if (!entity) return null;
  for (const src of D.sources) {
    if (!visibleSources.has(src.id)) continue;
    const pos = getPos(entity, src.id, fi);
    if (pos) return pos;
  }
  return null;
}

// Event icons: simple line drawings on a ±5 unit grid, drawn centred at (0,0) after the caller
// scales to the icon size. Event types without an entry fall back to a plain dot.
const EVENT_ICON_FAMILY = {
  pass: 'arrow', offside_pass: 'flag', blocked_pass: 'blocked', cross_not_claimed: 'cross',
  free_kick: 'freekick', corner: 'flag', shot_off_target: 'miss', shot_post: 'post',
  shot_saved: 'target', goal: 'goal', chance_missed: 'chance', take_on: 'takeon', good_skill: 'star',
  tackle: 'x', attempted_tackle: 'xdash', interception: 'intercept', clearance: 'up',
  ball_recovery: 'recover', aerial_duel: 'aerial', challenge: 'challenge', fifty_fifty: 'fifty',
  save: 'glove', claim: 'glove', keeper_pick_up: 'glove', punch: 'glove', smother: 'glove',
  keeper_sweeper: 'glove', turnover: 'swap', dispossessed: 'down', error: 'bang',
  ball_touch: 'touch', control: 'control', out_of_bounds: 'out', card: 'card',
  sub_on: 'up', sub_off: 'down', offside_provoked: 'flag', caught_offside: 'flag', foul_throw_in: 'throw',
};

const _pitchCtx = ctx;
// `otherCtx` is an optional other 2D context (used to render the same icons for the events table).
function drawEventIcon(kind, x, y, size, ink, cardFill, otherCtx) {
  const ctx = otherCtx || _pitchCtx;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 5, size / 5);
  ctx.strokeStyle = ink; ctx.fillStyle = ink;
  ctx.lineWidth = 1.7; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const L = (...p) => { ctx.beginPath(); ctx.moveTo(p[0], p[1]); for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]); ctx.stroke(); };
  const C = (cx, cy, r, f) => { ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); f ? ctx.fill() : ctx.stroke(); };
  const arrow = (x1, y1, x2, y2) => {
    L(x1, y1, x2, y2);
    const a = Math.atan2(y2 - y1, x2 - x1);
    L(x2 - 2.2 * Math.cos(a - 0.6), y2 - 2.2 * Math.sin(a - 0.6), x2, y2, x2 - 2.2 * Math.cos(a + 0.6), y2 - 2.2 * Math.sin(a + 0.6));
  };
  const flag = () => { L(-2, 4, -2, -4); ctx.beginPath(); ctx.moveTo(-2, -4); ctx.lineTo(3.5, -2); ctx.lineTo(-2, 0); ctx.closePath(); ctx.fill(); };
  const target = () => { C(0, 0, 4); C(0, 0, 1.6, true); };
  // Goalkeeper glove (used for every goalkeeper event): palm, four fingers, angled thumb and a cuff band.
  const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill(); };
  const glove = () => {
    rr(-2.9, -1, 5.8, 4.3, 1.3);
    for (const [fx, top] of [[-2.1, -4], [-0.7, -5], [0.7, -5], [2.1, -4.1]]) rr(fx - 0.66, top, 1.32, -1 - top + 1.4, 0.66);
    ctx.save(); ctx.translate(-2.6, 1.4); ctx.rotate(-0.75); rr(-0.7, -3, 1.4, 3.4, 0.7); ctx.restore();
    rr(-2.7, 3.8, 5.4, 1.4, 0.5);
  };
  switch (kind) {
    case 'arrow': arrow(-4, 0, 4, 0); break;
    case 'flag': flag(); break;
    case 'blocked': arrow(-4.5, 0, 1.5, 0); L(3.5, -3.5, 3.5, 3.5); break;
    case 'cross': arrow(-4, 3, 3, -3); C(-3.5, -3, 1, true); break;
    case 'freekick': C(-1, 1, 2.5); arrow(1, -1, 4.5, -4.5); break;
    case 'miss': target(); L(-4.5, -4.5, 4.5, 4.5); break;
    case 'post': L(-4, -4, -4, 4); L(4, -4, 4, 4); L(-4, -4, 4, -4); C(0, 1, 1.8, true); break;
    case 'target': target(); break;
    case 'goal': C(0, 0, 4); C(0, 0, 1.5, true); L(0, -4, 0, -6.2); break;
    case 'chance': target(); L(-4, 4, 4, -4); break;
    case 'takeon': ctx.beginPath(); ctx.arc(0, 1, 3.4, Math.PI * 1.1, Math.PI * 2.1); ctx.stroke(); L(3.4, 1.4, 3.4, -1.8); L(3.4, -1.8, 1, -0.4); break;
    case 'star': ctx.beginPath(); for (let i = 0; i < 10; i++) { const r = i % 2 ? 1.7 : 4.6, a = -Math.PI / 2 + i * Math.PI / 5; ctx[i ? 'lineTo' : 'moveTo'](r * Math.cos(a), r * Math.sin(a)); } ctx.closePath(); ctx.fill(); break;
    case 'x': L(-3.5, -3.5, 3.5, 3.5); L(3.5, -3.5, -3.5, 3.5); break;
    case 'xdash': ctx.setLineDash([2, 2.2]); L(-3.5, -3.5, 3.5, 3.5); L(3.5, -3.5, -3.5, 3.5); break;
    case 'intercept': L(0, -4, 0, 4); arrow(-4.5, 2, -0.5, 2); L(0.5, -2, 4.5, -2); break;
    case 'up': arrow(0, 4, 0, -4); break;
    case 'down': arrow(0, -4, 0, 4); break;
    case 'recover': ctx.beginPath(); ctx.arc(0, 0, 3.6, -Math.PI * 0.2, Math.PI * 1.5); ctx.stroke(); L(2.2, -3.4, 3.6, -1.1); L(3.6, -1.1, 0.9, -0.9); break;
    case 'aerial': L(-3, 1, 0, -2); L(0, -2, 3, 1); L(-3, 4, 0, 1); L(0, 1, 3, 4); break;
    case 'challenge': arrow(-4.5, 0, -1, 0); arrow(4.5, 0, 1, 0); break;
    case 'fifty': arrow(-1, 0, -4.5, 0); arrow(1, 0, 4.5, 0); L(0, -3, 0, 3); break;
    case 'glove': glove(); break;
    case 'swap': arrow(-4, -1.5, 4, -1.5); arrow(4, 1.8, -4, 1.8); break;
    case 'bang': L(0, -4.5, 0, 1); C(0, 4, 0.4, true); break;
    case 'touch': C(0, 0, 2, true); C(0, 0, 4.2); break;
    case 'control': C(0, 0, 3.8); L(-4.8, 0, -2.4, 0); L(4.8, 0, 2.4, 0); L(0, -4.8, 0, -2.4); L(0, 4.8, 0, 2.4); break;
    case 'out': L(-4, -4, -4, 4); arrow(-1.5, 0, 4.5, 0); break;
    case 'card': ctx.beginPath(); ctx.roundRect(-2.8, -4, 5.6, 8, 0.9); ctx.fillStyle = cardFill || '#ffd23a'; ctx.fill(); break;
    case 'throw': arrow(-1, 4, -1, -3); L(-3.5, -3, 2.5, -3); break;
    default: C(0, 0, 2.5, true);
  }
  ctx.restore();
}

// Events table icons: the same icons as the pitch labels, rendered once per kind to a small image.
const _evIconCache = {};
function eventIconURL(ev) {
  const kind = EVENT_ICON_FAMILY[ev.t] || 'dot';
  const fill = ev.t === 'card' ? cardColourFor(ev) : null;
  const key = kind + '|' + (fill || '');
  if (!_evIconCache[key]) {
    const S = 20, k = 2, cv = document.createElement('canvas');
    cv.width = cv.height = S * k;
    const c = cv.getContext('2d');
    c.scale(k, k);
    drawEventIcon(kind, S / 2, S / 2, 7.5, '#ffffff', fill, c);
    _evIconCache[key] = cv.toDataURL('image/png');
  }
  return _evIconCache[key];
}

// Card colour from the event's qualifiers (31 yellow, 32 second yellow, 33 red); yellow if unknown.
function cardColourFor(evt) {
  const ids = (evt.quals || []).map(q => q.id);
  return ids.includes(33) ? '#e53935' : '#ffd23a';
}

// Pill: dark capsule with a team-colour icon disc and the event name.
// (cx, topY) is the top-centre of the pill.
function drawEventLabel(evt, cx, topY, fontSize) {
  const text = String(evt.t).replace(/_/g, ' ');
  const team = D.colors[evt.g] || '#888888';
  const ink  = isLightColour(team) ? '#111111' : '#ffffff';
  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.font = '700 ' + fontSize + 'px ' + FONT_SANS;
  const tw = ctx.measureText(text).width;
  const h  = fontSize + 9;
  const w  = tw + fontSize * 2.6;
  const x  = cx - w / 2;
  ctx.fillStyle = 'rgba(0,0,0,0.78)';
  ctx.beginPath(); ctx.roundRect(x, topY, w, h, h / 2); ctx.fill();
  ctx.fillStyle = team;
  ctx.beginPath(); ctx.arc(x + h / 2, topY + h / 2, h / 2 - 2.5, 0, 7); ctx.fill();
  const kind = EVENT_ICON_FAMILY[evt.t];
  drawEventIcon(kind || 'dot', x + h / 2, topY + h / 2, 4.4, ink, evt.t === 'card' ? cardColourFor(evt) : null);
  ctx.fillStyle    = '#fff';
  ctx.textAlign    = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + h + 3, topY + h / 2 + 0.5);
  ctx.restore();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Motion tails rendering
// ─────────────────────────────────────────────────────────────────────────────

function drawTails(fi) {
  if (tailLength < 1) return;
  const sc = T.sc;
  const globalStartFi = Math.max(0, fi - tailLength);
  const globalSteps   = fi - globalStartFi;
  if (globalSteps === 0) return;

  // Build map of run entities: key → pre-computed run start frame index (_sf)
  const runPeriod = String(D.meta.period[fi]);
  const runTime   = D.meta.time[fi];
  const runEntityKeys    = new Set();
  const runEntityStartFi = new Map();
  if (showRunHighlights && _hasRuns) {
    for (const run of ((D.runs && D.runs[runPeriod]) || [])) {
      if (run.s <= runTime && run.e >= runTime && run.g) {
        const key = run.g + ':' + run.j;
        runEntityKeys.add(key);
        if (run._sf !== undefined) runEntityStartFi.set(key, run._sf);
      }
    }
  }

  for (const entity of D.entities) {
    const isBall = entity.g === 4;
    const inView = isBall || (entity._bvSet && entity._bvSet.has(fi));
    if (inViewMode === 1 && !inView) continue;

    const eKey = entity.g + ':' + entity.j;
    const isRunEntity = runEntityKeys.has(eKey);

    // When global tails are off, only draw tails for run entities
    if (!showTails && !isRunEntity) continue;

    const alphaScale = (inViewMode === 2 && !inView) ? 0.2 : 1.0;
    const teamColor  = D.colors[entity.g] || '#888';
    const baseR      = 0.7;

    // Clamp run entities' trail to their run start frame
    let startFi = (isRunEntity && runEntityStartFi.has(eKey))
      ? Math.max(globalStartFi, runEntityStartFi.get(eKey))
      : globalStartFi;
    if (isBall) startFi = Math.max(startFi, fi - 40);                // the ball's comet stays short
    while (startFi < fi && D.meta.period[startFi] !== D.meta.period[fi]) startFi++;   // never join the end of one half to the start of the next
    const steps = fi - startFi;
    if (steps <= 0) continue;

    for (let si = D.sources.length - 1; si >= 0; si--) {
      const src = D.sources[si];
      if (!visibleSources.has(src.id)) continue;

      // Apply appearance overrides from interactive controls
      const style = window._sourceStyles ? window._sourceStyles[src.id] : null;
      const srcAlpha = style ? style.alpha : src.alpha;
      const srcFill = style ? style.fill : src.fill;

      // One tapered ribbon per player: thin and faint at the old end, wide and solid at the player. Segments are drawn in a few groups
      // (each with its own width and alpha) rather than one dot per frame, so it stays smooth and cheap even for long tails.
      const maxW = (isBall ? 0.3 : baseR) * sc, minW = Math.max(1.5, 0.18 * sc);
      const outline = !srcFill && !isBall;                           // outline sources draw a thinner ribbon
      const groups = Math.min(steps, 120), per = steps / groups;
      ctx.lineCap = 'butt'; ctx.lineJoin = 'round'; ctx.strokeStyle = isBall ? '#ffffff' : teamColor;
      ctx.setLineDash([]);
      for (let gi = 0; gi < groups; gi++) {
        const k0 = startFi + Math.floor(gi * per), k1 = startFi + Math.floor((gi + 1) * per);       // frames k0..k1 (k1 joins the next group)
        const t = (gi + 1) / groups;
        ctx.globalAlpha = (0.5 + 0.5 * t) * 0.85 * srcAlpha * alphaScale;
        ctx.lineWidth = (minW + (maxW - minW) * t) * (outline ? 0.5 : 1);
        ctx.beginPath();
        let pen = false;
        for (let f = k0; f <= Math.min(k1, fi); f++) {
          const pos = getPos(entity, src.id, f);
          if (!pos) { pen = false; continue; }
          const [cx, cy] = tc(pos[0], pos[1]);
          if (pen) ctx.lineTo(cx, cy); else { ctx.moveTo(cx, cy); pen = true; }
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
  }

  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Events rendering
// ─────────────────────────────────────────────────────────────────────────────

function lastEventBefore(fi) {
  let lo = 0, hi = D.events.length - 1, result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (D.events[mid].fi <= fi) { result = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return result >= 0 ? D.events[result] : null;
}

// How long (seconds of match time) an event marker/label stays on screen.
const EVENT_DISPLAY_SECONDS = 2.0;

// Seconds since `evt` happened at frame `fi`; Infinity if it belongs to another period.
function eventAge(evt, fi) {
  if (D.meta.period[fi] !== evt.p) return Infinity;
  return D.meta.time[fi] - D.meta.time[evt.fi];
}

function drawEvent(fi) {
  const evt = lastEventBefore(fi);
  if (!evt || eventAge(evt, fi) > EVENT_DISPLAY_SECONDS) return;

  const [cx, cy] = tc(evt.x, evt.y);
  const color    = D.colors[evt.g] || '#fff';
  const s        = Math.max(6, T.sc * 0.35);

  // Attached to a player on the pitch: label beneath that player, no marker.
  const pos = actorPosFor(evt, fi);
  if (pos) {
    const [px, py] = tc(pos[0], pos[1]);
    drawEventLabel(evt, px, py + 1.4 * T.sc + 4, 11);
    return;
  }

  // No player: keep the x marker at the event coordinates, label above it.
  ctx.strokeStyle = color;
  ctx.lineWidth   = 2.5;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(cx - s, cy - s); ctx.lineTo(cx + s, cy + s);
  ctx.moveTo(cx + s, cy - s); ctx.lineTo(cx - s, cy + s);
  ctx.stroke();
  drawEventLabel(evt, cx, cy - s - 20, 11);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Meta display + time input sync
// ─────────────────────────────────────────────────────────────────────────────

function updateMeta(fi) {
  const period  = D.meta.period[fi];
  const timeSec = D.meta.time[fi];
  const impliedFrame = D.meta.impliedFrame ? D.meta.impliedFrame[fi] : 0;
  const periodOffset = D.meta.periodFrameOffsets ? (D.meta.periodFrameOffsets[period] || 0) : 0;
  // Convert from 100Hz to 25Hz space: divide by 4
  const frameIn25Hz = Math.floor(impliedFrame / 4);
  const displayFrame = frameIn25Hz + periodOffset;
  const mm = String(Math.floor(timeSec / 60) + (period - 1) * 45).padStart(2, '0');
  const ss = String(Math.floor(timeSec % 60)).padStart(2, '0');
  const ms = Math.round(timeSec * 1000);
  metaDiv.innerHTML = 'P' + period + ' &nbsp;|&nbsp; ' + mm + ':' + ss + ' &nbsp;|&nbsp; MS:' + ms + ' | FC:' + displayFrame;

  // Sync time inputs (without triggering their change handlers)
  updatingTimeInputs = true;
  inpPeriod.value = period;
  inpMin.value    = Math.floor(timeSec / 60) + (period - 1) * 45;
  inpSec.value    = Math.floor(timeSec % 60);
  updatingTimeInputs = false;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Live scoreboard (2D canvas, so it is part of video exports)
// ─────────────────────────────────────────────────────────────────────────────
// Score at any moment = goal events up to the current frame. Own goals (qualifier 28) are credited to the
// opposing side; if that disagrees with the final score in matchstats while the other reading agrees, the
// other reading is used (the feed's team attribution for own goals is not assumed). Without an events
// feed there is nothing to count, so the score shows dashes rather than a misleading 0 - 0.
const scoreboardGoals = (() => {
  const goals = D.events.filter(e => e.t === 'goal' && (e.ti === 0 || e.ti === 1))
    .map(e => ({ fi: e.fi, ti: e.ti, own: (e.quals || []).some(q => q.id === 28),
                 name: e.jn !== null && e.jn !== undefined ? (D.lineup[e.g + ':' + e.jn] || '#' + e.jn) : '' }));
  const final = [parseInt(D.lineup['match_home_score'], 10), parseInt(D.lineup['match_away_score'], 10)];
  const tally = (ownToOpponent) => goals.reduce((t, g) => { t[g.own && ownToOpponent ? 1 - g.ti : g.ti]++; return t; }, [0, 0]);
  const matches = (t) => t[0] === final[0] && t[1] === final[1];
  const ownToOpponent = !(goals.some(g => g.own) && !matches(tally(true)) && matches(tally(false)));
  return goals.map(g => ({
    fi: g.fi, scorer: g.own && ownToOpponent ? 1 - g.ti : g.ti, own: g.own, name: g.name,
    minute: Math.floor(D.meta.time[g.fi] / 60) + (D.meta.period[g.fi] - 1) * 45,   // same minute as the clock shows at that moment
  }));
})();
const scoreAt = (fi) => { const s = [0, 0]; for (const g of scoreboardGoals) { if (g.fi > fi) break; s[g.scorer]++; } return s; };
const teamCode = (n) => {
  const code = D.lineup['teamcode_' + n];
  if (code) return String(code).toUpperCase().slice(0, 4);
  const name = D.lineup['teamname_' + n] || (n === 1 ? 'Home' : 'Away');
  return name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();
};

const BOARD_LOGO = new Image();                                   // colour brand logo for the scoreboard tab
BOARD_LOGO.onload = () => { if (typeof currentFi !== 'undefined') render(currentFi); };
BOARD_LOGO.src = '../assets/opta-logo.png';

// The logo is much larger than its slot, and a single big downscale looks jagged. Halve it step by step
// (smoothing on) down to the exact pixel size once, cache that, and draw it unscaled at whole pixels.
let boardLogoCache = null;
function boardLogoAt(w, h) {                       // w, h in CSS pixels; built at DPR times that for sharpness
  w = Math.round(w * DPR); h = Math.round(h * DPR);
  const key = w + 'x' + h;
  if (boardLogoCache && boardLogoCache.key === key) return boardLogoCache.canvas;
  let src = BOARD_LOGO, sw = BOARD_LOGO.naturalWidth, sh = BOARD_LOGO.naturalHeight;
  while (sw / 2 > w && sh / 2 > h) {
    const c = document.createElement('canvas');
    c.width = Math.round(sw / 2); c.height = Math.round(sh / 2);
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, c.width, c.height);
    src = c; sw = c.width; sh = c.height;
  }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const g = out.getContext('2d');
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, w, h);
  boardLogoCache = { key, canvas: out };
  return out;
}

// Scoreboard notices: goals, cards and substitutions drop from under the scoreboard in the acting team's
// colour, stay for a few seconds, then lift away. State depends only on the frame number, so it also shows
// correctly when scrubbing or replaying. Newest notice sits lowest; at most NOTICE_MAX are shown at once.
const NOTICE_IN = 12, NOTICE_OUT = 12;                      // frames at 25 Hz: 0.5 s each
const NOTICE_HOLD = { goal: 150, card: 125, sub: 125, added: 150 };   // 6 s for goals and added time, 5 s for cards and substitutions
const NOTICE_MAX = 3;
const SUB_PAIR_FRAMES = 25 * 30;                            // sub off / sub on events this close (30 s) are one substitution
const matchMinuteAt = (fi) => Math.floor(D.meta.time[fi] / 60) + (D.meta.period[fi] - 1) * 45;
const eventPlayerName = (e) => e.jn !== null && e.jn !== undefined ? (D.lineup[e.g + ':' + e.jn] || '#' + e.jn) : '';

// Cards: qualifier 33 = red, 32 = second yellow, otherwise yellow.
const scoreboardCards = D.events.filter(e => e.t === 'card' && (e.ti === 0 || e.ti === 1)).map(e => {
  const ids = (e.quals || []).map(q => q.id);
  return { fi: e.fi, kind: 'card', team: e.ti, card: ids.includes(33) ? 'red' : ids.includes(32) ? 'second' : 'yellow',
           name: eventPlayerName(e), minute: matchMinuteAt(e.fi) };
});
const scoreboardDismissals = [0, 1].map(ti => scoreboardCards.filter(c => c.team === ti && c.card !== 'yellow').map(c => c.fi));

// Substitutions: each sub_off is paired, in feed order, with the nearest unused sub_on of the same team.
const scoreboardSubs = (() => {
  const offs = D.events.filter(e => e.t === 'sub_off' && (e.ti === 0 || e.ti === 1));
  const ons = D.events.filter(e => e.t === 'sub_on' && (e.ti === 0 || e.ti === 1));
  const used = new Set(), out = [];
  for (const off of offs) {
    let best = -1;
    ons.forEach((on, i) => {
      if (used.has(i) || on.ti !== off.ti) return;
      const d = Math.abs(on.fi - off.fi);
      if (d <= SUB_PAIR_FRAMES && (best < 0 || d < Math.abs(ons[best].fi - off.fi))) best = i;
    });
    if (best >= 0) used.add(best);
    const on = best >= 0 ? ons[best] : null, fi = on ? Math.min(on.fi, off.fi) : off.fi;
    out.push({ fi, kind: 'sub', team: off.ti, on: on ? eventPlayerName(on) : '', off: eventPlayerName(off), minute: matchMinuteAt(fi) });
  }
  ons.forEach((on, i) => { if (!used.has(i)) out.push({ fi: on.fi, kind: 'sub', team: on.ti, on: eventPlayerName(on), off: '', minute: matchMinuteAt(on.fi) }); });
  return out;
})();

// Added time: the injury-time announcement carries the minutes in qualifier 277. No team, so brand colours.
const scoreboardAddedTime = D.events.filter(e => e.t === 'injury_time_announcement').map(e => {
  const q = (e.quals || []).find(x => x.id === 277), minutes = parseInt(q && q.value, 10);
  return Number.isFinite(minutes) && minutes > 0 ? { fi: e.fi, kind: 'added', team: null, minutes } : null;
}).filter(Boolean);

const scoreboardNotices = [
  ...scoreboardGoals.map(g => ({ fi: g.fi, kind: 'goal', team: g.scorer, own: g.own, name: g.name, minute: g.minute })),
  ...scoreboardCards, ...scoreboardSubs, ...scoreboardAddedTime,
].sort((x, y) => x.fi - y.fi);

// Added time as a small tab on the right of the ticker: it slides out once the banner has closed and stays until the period ends.
function addedTabAt(fi) {
  let last = null;
  for (const n of scoreboardAddedTime) { if (n.fi > fi) break; last = n; }
  if (!last || D.meta.period[last.fi] !== D.meta.period[fi]) return null;
  const closed = last.fi + NOTICE_IN + NOTICE_HOLD.added + NOTICE_OUT;
  if (fi < closed) return null;
  const x = Math.min(1, (fi - closed) / 12);
  return { minutes: last.minutes, t: 1 - Math.pow(1 - x, 3) };
}

function noticesAt(fi) {
  const ease = (x) => 1 - Math.pow(1 - x, 3), live = [];
  for (const n of scoreboardNotices) {
    if (n.fi > fi) break;
    const hold = NOTICE_HOLD[n.kind], age = fi - n.fi;
    if (age >= NOTICE_IN + hold + NOTICE_OUT) continue;
    const t = age < NOTICE_IN ? ease(age / NOTICE_IN)
            : age < NOTICE_IN + hold ? 1
            : 1 - ease((age - NOTICE_IN - hold) / NOTICE_OUT);
    live.push({ n, t });
  }
  return live.slice(-NOTICE_MAX);
}
const dismissalsAt = (team, fi) => { let c = 0; for (const f of scoreboardDismissals[team]) { if (f > fi) break; c++; } return c; };

// True when any source has a tracked ball coordinate at this frame (the data has no ball-status field,
// so a frame without ball coordinates is treated as the ball being out of play).
const _ballEntity = D.entities.find(e => e.g === 4);
function ballTracked(fi) {
  if (!_ballEntity) return false;
  for (const src of D.sources) if (getPos(_ballEntity, src.id, fi)) return true;
  return false;
}

// Match title in the footer bar under the pitch: teams | competition | venue | date (whatever is known).
// Drawn on the canvas so it is part of image and video exports. The font shrinks to fit narrow pictures.
// First frame after `fi` where the ball has tracked coordinates in any source (-1 if none).
function nextBallFrame(fi) {
  if (!_ballEntity) return -1;
  let best = -1;
  for (const src of D.sources) {
    const ball = _ballEntity.s[src.id];
    if (!ball || !ball.fi.length) continue;
    let lo = 0, hi = ball.fi.length;                      // first index with fi > current
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (ball.fi[mid] <= fi) lo = mid + 1; else hi = mid; }
    if (lo < ball.fi.length && (best < 0 || ball.fi[lo] < best)) best = ball.fi[lo];
  }
  return best;
}

// The "Skip to next in play" pill in the play bar. It is always there (so the bar never changes size) and has three states:
//   live: the ball is tracked, green "In play"; out: the ball is out and there is a later in-play frame, orange "Next in play" (clickable);
//   end: the ball is out and nothing follows (end of a half or match), pink "Ball out". Hidden only when the data has no ball at all.
const skipBtn = document.getElementById('btn-skip-out');
const _SKIP_UI = {
  live: { txt: 'In play', title: 'The ball is in play' },
  out:  { txt: 'Next in play', title: 'Skip to next in play (N)' },
  end:  { txt: 'Ball out', title: 'The ball is out of play and nothing follows' },
};
let _skipPopTimer = 0;
function updateSkipButton(fi) {
  if (!_ballEntity) { skipBtn.hidden = true; return; }
  const st = ballTracked(fi) ? 'live' : (nextBallFrame(fi) >= 0 ? 'out' : 'end');
  if (skipBtn.dataset.state === st && !skipBtn.hidden) return;        // change the DOM only when the state changes
  skipBtn.hidden = false; skipBtn.dataset.state = st;
  clearTimeout(_skipPopTimer); skipBtn.classList.remove('pop');
  if (st === 'out') { skipBtn.classList.add('pop'); _skipPopTimer = setTimeout(() => skipBtn.classList.remove('pop'), 4000); }   // callout in the narrow bar (CSS shows it only there)
  skipBtn.querySelector('.sk-txt').textContent = _SKIP_UI[st].txt;
  skipBtn.title = _SKIP_UI[st].title;
  skipBtn.setAttribute('aria-disabled', st === 'out' ? 'false' : 'true');
}
// Skipping lands a little before play resumes, so the viewer sees the restart (throw-in, kick-off...) happen.
const SKIP_LEAD_SECONDS = 1;
function skipTargetFrame(fi) {
  const next = nextBallFrame(fi);
  if (next < 0) return -1;
  const tNext = D.meta.time[next], period = D.meta.period[next];
  let target = next;
  while (target - 1 > fi && D.meta.period[target - 1] === period && D.meta.time[target - 1] >= tNext - SKIP_LEAD_SECONDS) target--;
  return target;                                          // never earlier than the frame after the current one
}
function skipToNextPlay() {
  if (skipBtn.dataset.state !== 'out') return;                         // only while the ball is out and play resumes later
  const target = skipTargetFrame(currentFi);
  if (target >= 0) render(target);
}
skipBtn.addEventListener('click', skipToNextPlay);

// True while a video is being made (the export buttons are disabled then).
function _isExporting() {
  const v = document.getElementById('btn-gen-vid');
  return !!(v && v.disabled);
}

// The match title is in the page header on screen; the footer bar is drawn only while a video is being made.
function drawMatchFooter() {
  if (!_isExporting()) return;
  const L = D.lineup || {};
  const home = L['teamname_1'] || '', away = L['teamname_2'] || '';
  const parts = [(home || away) ? (home + ' vs ' + away).trim() : '', L['match_comp'] || '', L['match_venue'] || '', L['match_date'] || ''].filter(Boolean);
  if (!parts.length) return;
  const text = parts.join('   |   ');
  const yMid = T.oy + (T.Wp + 2 * MARGIN) * T.sc + T.foot / 2;
  let size = 13;
  ctx.save();
  ctx.font = '500 ' + size + 'px ' + FONT_SANS;
  while (size > 9 && ctx.measureText(text).width > T.barW - 24) { size -= 0.5; ctx.font = '500 ' + size + 'px ' + FONT_SANS; }
  ctx.fillStyle = '#c9c9cf'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, T.ox + T.barW / 2, yMid);
  ctx.restore();
}

function drawScoreboard(fi) {
  const mm = String(Math.floor(D.meta.time[fi] / 60) + (D.meta.period[fi] - 1) * 45).padStart(2, '0');
  const ss = String(Math.floor(D.meta.time[fi] % 60)).padStart(2, '0');
  const known = D.events.length > 0;
  const sc2 = scoreAt(fi);

  const h = Math.round(Math.min(T.head * 0.78, T.barW * 0.96 / 11.4));   // board height inside the header bar (and never wider than the picture)
  const widths = [2.5 * h, 2.3 * h, 2.2 * h, 2.3 * h];            // clock | home | score | away
  const tabW = 1.15 * h;                                         // white tab with the brand logo, before the clock
  const total = tabW + widths.reduce((a, b) => a + b, 0);
  const xTab = T.ox + T.barW / 2 - total / 2;
  const x0 = xTab + tabW;                                        // the clock and everything after it start here
  const y0 = T.top + (T.head - h) / 2;
  const NAVY = '#3F1568', PANEL = '#f3f3f6', INK = '#16161d';

  const rr = (x, y, w, hh, r, fill) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + hh, r); ctx.arcTo(x + w, y + hh, x, y + hh, r);
    ctx.arcTo(x, y + hh, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
  };
  const text = (str, cx, cy, size, colour) => {
    ctx.font = '700 ' + size + 'px ' + FONT_SANS;
    ctx.fillStyle = colour; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(str, cx, cy);
  };

  // added-time tab: drawn first so the plate covers its left end and it looks attached to the right edge
  const tab = addedTabAt(fi);
  if (tab) {
    const vis = h * 0.95 * tab.t, xe = xTab + total;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = h * 0.3; ctx.shadowOffsetY = h * 0.08;
    rr(xe - h * 0.4, y0, h * 0.4 + vis, h, h * 0.18, NAVY);
    ctx.restore();
    ctx.save(); ctx.globalAlpha = Math.max(0, (tab.t - 0.5) * 2);
    text('+' + tab.minutes, xe + vis / 2 + h * 0.02, y0 + h / 2, h * 0.5, '#FAA51A');
    ctx.restore();
  }

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = h * 0.3; ctx.shadowOffsetY = h * 0.08;
  rr(xTab, y0, total, h, h * 0.18, PANEL);                        // one white plate behind everything
  ctx.restore();
  ctx.save();
  { const r = h * 0.18;                                           // clip to the plate's rounded outline so the logo tab and score panels share its corners
    ctx.beginPath();
    ctx.moveTo(xTab + r, y0); ctx.arcTo(xTab + total, y0, xTab + total, y0 + h, r); ctx.arcTo(xTab + total, y0 + h, xTab, y0 + h, r);
    ctx.arcTo(xTab, y0 + h, xTab, y0, r); ctx.arcTo(xTab, y0, xTab + total, y0, r); ctx.closePath(); ctx.clip(); }

  // brand logo tab (far left)
  ctx.fillStyle = '#ffffff'; ctx.fillRect(xTab, y0, tabW, h);
  if (BOARD_LOGO.complete && BOARD_LOGO.naturalWidth > 0) {
    const lh = h * 0.68, lw = lh * BOARD_LOGO.naturalWidth / BOARD_LOGO.naturalHeight;
    ctx.drawImage(boardLogoAt(lw, lh), Math.round(xTab + (tabW - lw) / 2), Math.round(y0 + (h - lh) / 2), Math.round(lw), Math.round(lh));
  }

  // clock

  ctx.fillStyle = NAVY; ctx.fillRect(x0, y0, widths[0], h);
  text(mm + ':' + ss, x0 + widths[0] / 2, y0 + h * (_ballEntity ? 0.36 : 0.5), h * 0.5, '#ffffff');

  // ball status strip under the clock: in play while the ball has tracked coordinates in this frame
  const inPlay = ballTracked(fi);
  if (_ballEntity) {                                              // no ball in the data: no status to show
    ctx.fillStyle = 'rgba(0,0,0,0.28)'; ctx.fillRect(x0, y0 + h * 0.64, widths[0], h * 0.36);
    const label = inPlay ? 'IN PLAY' : 'BALL OUT', col = inPlay ? '#7dffa8' : '#ff9a9e';
    const fsz = h * 0.16, dr = h * 0.05, gap = h * 0.09, yy = y0 + h * 0.82;
    ctx.font = '700 ' + fsz + 'px ' + FONT_SANS; ctx.textBaseline = 'middle'; ctx.letterSpacing = '0.1em';
    const tw = ctx.measureText(label).width, full = tw + dr * 2 + gap;
    let lx = x0 + widths[0] / 2 - full / 2;
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(lx + dr, yy, dr, 0, 2 * Math.PI); ctx.fill();
    lx += dr * 2 + gap;
    ctx.textAlign = 'left'; ctx.fillText(label, lx, yy);
    ctx.letterSpacing = '0px';
  }

  // team code panels with the team colour underneath
  const codePanel = (n, x, w) => {
    text(teamCode(n), x + w / 2, y0 + h * 0.45, h * 0.56, INK);
    const c2 = teamColour2(n);
    ctx.fillStyle = D.colors[String(n)] || '#888888';
    ctx.fillRect(x, y0 + h * 0.84, c2 ? w / 2 : w, h * 0.16);      // two-colour team: half the bar each
    if (c2) { ctx.fillStyle = c2; ctx.fillRect(x + w / 2, y0 + h * 0.84, w / 2, h * 0.16); }
  };
  codePanel(1, x0 + widths[0], widths[1]);
  const xAway = x0 + widths[0] + widths[1] + widths[2];
  codePanel(2, xAway, widths[3]);

  // score pill
  const xs = x0 + widths[0] + widths[1];
  ctx.fillStyle = NAVY; ctx.fillRect(xs, y0, widths[2], h);
  const cy = y0 + h / 2, third = widths[2] / 3;
  text(known ? String(sc2[0]) : '–', xs + third * 0.62, cy, h * 0.56, '#ffffff');
  text(known ? String(sc2[1]) : '–', xs + widths[2] - third * 0.62, cy, h * 0.56, '#ffffff');
  ctx.fillStyle = '#FAA51A';                                      // brand orange
  ctx.beginPath(); ctx.arc(xs + widths[2] / 2, cy, Math.max(2, h * 0.07), 0, 2 * Math.PI); ctx.fill();
  ctx.restore();

  // red-card markers on the top edge of the team panel: one small red card per sending off (red or second yellow)
  [[0, x0 + widths[0], widths[1]], [1, xAway, widths[3]]].forEach(([ti, px, pw]) => {
    const n = dismissalsAt(ti, fi);
    if (!n) return;
    const mw = h * 0.17, mh = h * 0.24, gap = h * 0.04, mtot = n * mw + (n - 1) * gap;
    const my = Math.max(T.top + 1, y0 - h * 0.12);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 3; ctx.shadowOffsetY = 1;
    for (let i = 0; i < n; i++) {
      const mx = px + pw / 2 - mtot / 2 + i * (mw + gap);
      rr(mx - 1.2, my - 1.2, mw + 2.4, mh + 2.4, mw * 0.28, PANEL);
      rr(mx, my, mw, mh, mw * 0.22, '#e53935');
    }
    ctx.restore();
  });

  drawNotices(fi, xTab, total, y0, h, rr);
}

// Notice banners under the board (goal, card, substitution), stacked with the newest lowest.
function drawNotices(fi, xTab, total, y0, h, rr) {
  const live = noticesAt(fi);
  if (!live.length) return;
  const bw = total * 0.78, bh = h * 0.75, bx = xTab + (total - bw) / 2, gap = 4, below = y0 + h;
  const card = (cx, cy, cw, ch, colour, outline) => {
    if (outline) rr(cx - 1.5, cy - 1.5, cw + 3, ch + 3, cw * 0.3, '#ffffff');
    rr(cx, cy, cw, ch, cw * 0.22, colour);
  };
  live.forEach(({ n, t }, i) => {
    if (t <= 0.06) return;
    const team = n.team === null ? 0 : n.team + 1;
    const c1 = team ? (D.colors[String(team)] || '#888888') : '#3F1568', c2 = team ? teamColour2(team) : '#FAA51A';   // team-less notices: brand navy + orange
    const slotY = below + 3 + i * (bh + gap);
    const by = i === 0 ? slotY - (1 - t) * (bh + 3) : slotY - (1 - t) * bh * 0.5;
    ctx.save();
    if (i === 0) { ctx.beginPath(); ctx.rect(bx - 6, below, bw + 12, bh + 14); ctx.clip(); }   // emerges from under the board
    else ctx.globalAlpha = t;
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
    rr(bx, by, bw, bh, bh * 0.22, c1);
    ctx.shadowColor = 'transparent';
    if (c2) { ctx.save(); ctx.beginPath(); ctx.rect(bx, by + bh - bh * 0.12, bw, bh * 0.12); ctx.clip(); rr(bx, by, bw, bh, bh * 0.22, c2); ctx.restore(); }
    const light = isLightColour(c1), ink = light ? '#16161d' : '#ffffff', cy = by + bh / 2;
    ctx.fillStyle = ink; ctx.textBaseline = 'middle';

    if (n.kind === 'goal') {
      ctx.font = '700 ' + (bh * 0.5) + 'px ' + FONT_SANS; ctx.textAlign = 'left';
      ctx.fillText(n.own ? 'OWN GOAL' : 'GOAL', bx + bh * 0.5, cy);
      ctx.textAlign = 'center';
      ctx.fillText((n.name ? n.name + '  ' : '') + n.minute + "'", bx + bw * 0.64, cy);
    } else if (n.kind === 'added') {
      ctx.font = '700 ' + (bh * 0.5) + 'px ' + FONT_SANS; ctx.textAlign = 'left';
      ctx.fillText('ADDED TIME', bx + bh * 0.5, cy);
      ctx.textAlign = 'right';
      ctx.fillText('' + n.minutes + (n.minutes === 1 ? ' MIN' : ' MINS'), bx + bw - bh * 0.5, cy);
    } else if (n.kind === 'card') {
      const label = n.card === 'red' ? 'RED CARD' : n.card === 'second' ? 'SECOND YELLOW' : 'YELLOW CARD';
      const right = (n.name ? n.name + '  ' : '') + n.minute + "'";
      const cw = bh * 0.3, ch = bh * 0.46, ix = bx + bh * 0.4, iw = n.card === 'second' ? cw * 1.7 : cw;
      if (n.card === 'second') { card(ix, cy - ch / 2 + 1, cw, ch, '#ffd23a', false); card(ix + cw * 0.7, cy - ch / 2 - 1, cw, ch, '#e53935', false); }
      else card(ix, cy - ch / 2, cw, ch, n.card === 'red' ? '#e53935' : '#ffd23a', n.card === 'red');
      ctx.fillStyle = ink;                                          // card() changed the fill
      const lx = ix + iw + bh * 0.3, avail = bx + bw - bh * 0.5 - lx;
      let size = bh * 0.5; ctx.font = '700 ' + size + 'px ' + FONT_SANS;
      const need = ctx.measureText(label).width + ctx.measureText(right).width + bh * 0.4;
      if (need > avail) { size *= avail / need; ctx.font = '700 ' + size + 'px ' + FONT_SANS; }
      ctx.textAlign = 'left'; ctx.fillText(label, lx, cy);
      ctx.textAlign = 'right'; ctx.fillText(right, bx + bw - bh * 0.5, cy);
    } else {                                                        // substitution: SUB badge, player on, player off, minute
      const GREEN = '#0a9b3c', RED = '#d11f1f';                       // drawn on white chips so they read on any team colour
      const right = n.minute + "'", pad = bh * 0.4;
      let size = bh * 0.44;
      const measure = () => {
        ctx.font = '700 ' + size + 'px ' + FONT_SANS;
        const badge = ctx.measureText('SUB').width + size * 0.9, tri = size * 1.15;
        const on = n.on ? tri + ctx.measureText(n.on).width : 0, off = n.off ? tri + ctx.measureText(n.off).width : 0;
        return { badge, tri, on, off, total: badge + (n.on ? size * 0.7 + on : 0) + (n.off ? size * 0.7 + off : 0) + size * 0.7 + ctx.measureText(right).width };
      };
      let m = measure();
      const avail = bw - pad * 2;
      if (m.total > avail) { size *= avail / m.total; m = measure(); }
      let x = bx + pad;
      rr(x, cy - size * 0.62, m.badge, size * 1.24, size * 0.3, light ? 'rgba(0,0,0,0.15)' : 'rgba(0,0,0,0.28)');
      ctx.fillStyle = ink; ctx.textAlign = 'center'; ctx.font = '700 ' + (size * 0.8) + 'px ' + FONT_SANS;
      ctx.fillText('SUB', x + m.badge / 2, cy + 0.5);
      x += m.badge + size * 0.7;
      ctx.font = '700 ' + size + 'px ' + FONT_SANS;
      const tri = (tx, up) => {
        const chip = size * 0.95, w = size * 0.5, hh = size * 0.42, cx = tx + chip / 2;
        rr(tx, cy - chip / 2, chip, chip, chip * 0.28, 'rgba(255,255,255,0.92)');
        ctx.fillStyle = up ? GREEN : RED; ctx.beginPath();
        if (up) { ctx.moveTo(cx - w / 2, cy + hh / 2); ctx.lineTo(cx + w / 2, cy + hh / 2); ctx.lineTo(cx, cy - hh / 2); }
        else { ctx.moveTo(cx - w / 2, cy - hh / 2); ctx.lineTo(cx + w / 2, cy - hh / 2); ctx.lineTo(cx, cy + hh / 2); }
        ctx.closePath(); ctx.fill();
      };
      ctx.textAlign = 'left';
      if (n.on) { tri(x, true); ctx.fillStyle = ink; ctx.fillText(n.on, x + m.tri, cy); x += m.on + size * 0.7; }
      if (n.off) { tri(x, false); ctx.fillStyle = ink; ctx.fillText(n.off, x + m.tri, cy); }
      ctx.fillStyle = ink; ctx.textAlign = 'right'; ctx.fillText(right, bx + bw - pad, cy);
    }
    ctx.restore();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Time input → frame lookup
// ─────────────────────────────────────────────────────────────────────────────

function findFrameByTime(period, matchMinute, second) {
  // Convert match minute back to period-relative seconds
  const periodRelMin = matchMinute - (period - 1) * 45;
  const targetSec = periodRelMin * 60 + second;

  let bestFi = 0, bestDist = Infinity;
  for (let fi = 0; fi < D.meta.period.length; fi++) {
    if (D.meta.period[fi] !== period) continue;
    const dist = Math.abs(D.meta.time[fi] - targetSec);
    if (dist < bestDist) { bestDist = dist; bestFi = fi; }
    if (dist < 0.5) break;  // close enough
  }
  return bestFi;
}

function onTimeInputChange() {
  if (updatingTimeInputs) return;
  const period = parseInt(inpPeriod.value, 10) || 1;
  const minute = parseInt(inpMin.value, 10) || 0;
  const second = parseInt(inpSec.value, 10) || 0;
  const fi = findFrameByTime(period, minute, second);
  stopPlayback();
  render(fi);
}

// ─────────────────────────────────────────────────────────────────────────────
//  3D renderer — lazy-loaded Three.js (r134 UMD) on first toggle
// ─────────────────────────────────────────────────────────────────────────────

let _three      = null;   // THREE namespace once loaded
let scene3D     = null;
let camera3D    = null;
let renderer3D  = null;
let controls3D  = null;
let raf3D       = null;
const playerMeshes3D = {};  // "g:j" → THREE.Mesh
const ballMeshes3D   = {};  // srcId  → THREE.Mesh (one sphere per source with ball data)

const _PLAYER_H = 1.85;
const _PLAYER_R = 0.3;    // cylinder visual radius
const _BALL_R   = 0.11;

// pitch (x right, y up) → Three.js world (x right, y=height, z toward viewer → -pitch_y)
function _p2w(px, py, h) { return [px, h || 0, -(py || 0)]; }

function _loadThree(cb) {
  if (_three) { cb(); return; }
  const btn = document.getElementById('btn-3d');
  if (btn) { btn.textContent = '3D ⟳'; btn.disabled = true; }
  const done = () => {
    if (btn) { btn.textContent = '3D'; btn.disabled = false; }
    cb();
  };
  const fail = (what) => {
    if (btn) { btn.textContent = '3D ✕'; btn.disabled = false; }
    console.error('Failed to load ' + what + '.');
  };
  const s1 = document.createElement('script');
  // r128: last Three.js release where examples/js/controls/OrbitControls.js
  // extends the global THREE namespace (UMD-compatible, no ES-module syntax)
  s1.src = VENDOR.three;
  s1.onerror = () => fail('Three.js');
  s1.onload  = () => {
    const s2 = document.createElement('script');
    s2.src = VENDOR.orbit;
    s2.onerror = () => fail('OrbitControls');
    s2.onload  = () => { _three = window.THREE; done(); };
    document.head.appendChild(s2);
  };
  document.head.appendChild(s1);
}

function _build3DPitchLines() {
  const THREE = _three;
  const L = D.pitch.L, W = D.pitch.W;
  const pts = [];
  const RAD = Math.PI / 180;

  const seg = (x1, y1, x2, y2) => {
    pts.push(x1, 0.02, -y1, x2, 0.02, -y2);
  };
  const circPts = (cx, cy, r, n) => {
    for (let i = 0; i < n; i++) {
      const a1 = (i / n) * 2 * Math.PI, a2 = ((i + 1) / n) * 2 * Math.PI;
      pts.push(cx + r * Math.cos(a1), 0.02, -(cy + r * Math.sin(a1)));
      pts.push(cx + r * Math.cos(a2), 0.02, -(cy + r * Math.sin(a2)));
    }
  };
  const arcPts = (cx, cy, r, a1, a2, n) => {
    const step = (a2 - a1) / n;
    for (let i = 0; i < n; i++) {
      const t1 = a1 + i * step, t2 = a1 + (i + 1) * step;
      pts.push(cx + r * Math.cos(t1), 0.02, -(cy + r * Math.sin(t1)));
      pts.push(cx + r * Math.cos(t2), 0.02, -(cy + r * Math.sin(t2)));
    }
  };

  // Pitch boundary
  seg(-L/2, -W/2,  L/2, -W/2);
  seg( L/2, -W/2,  L/2,  W/2);
  seg( L/2,  W/2, -L/2,  W/2);
  seg(-L/2,  W/2, -L/2, -W/2);
  // Halfway line
  seg(0, -W/2, 0, W/2);
  // Centre circle + spot
  circPts(0, 0, 9.15, 48);
  circPts(0, 0, 0.15, 8);
  // Penalty areas
  seg(-L/2, -20.15, -L/2+16.5, -20.15);  seg(-L/2+16.5, -20.15, -L/2+16.5, 20.15);  seg(-L/2+16.5, 20.15, -L/2, 20.15);
  seg( L/2, -20.15,  L/2-16.5, -20.15);  seg( L/2-16.5, -20.15,  L/2-16.5, 20.15);  seg( L/2-16.5, 20.15,  L/2, 20.15);
  // Goal areas
  seg(-L/2, -9.15, -L/2+5.5, -9.15);  seg(-L/2+5.5, -9.15, -L/2+5.5, 9.15);  seg(-L/2+5.5, 9.15, -L/2, 9.15);
  seg( L/2, -9.15,  L/2-5.5, -9.15);  seg( L/2-5.5, -9.15,  L/2-5.5, 9.15);  seg( L/2-5.5, 9.15,  L/2, 9.15);
  // Penalty spots
  circPts(-L/2+11, 0, 0.15, 8);
  circPts( L/2-11, 0, 0.15, 8);
  // Penalty D arcs: the 9.15 m circle round the spot, ending exactly on the box edge (cos(a) = 5.5 / 9.15)
  const dA = Math.acos(5.5 / 9.15);
  arcPts(-L/2+11, 0, 9.15, -dA,          dA,          20);
  arcPts( L/2-11, 0, 9.15, Math.PI - dA, Math.PI + dA, 20);
  // Corner arcs (r = 1 m)
  arcPts(-L/2, -W/2, 1,    0*RAD,  90*RAD, 8);
  arcPts( L/2, -W/2, 1,   90*RAD, 180*RAD, 8);
  arcPts( L/2,  W/2, 1,  180*RAD, 270*RAD, 8);
  arcPts(-L/2,  W/2, 1,  270*RAD, 360*RAD, 8);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(pts), 3));
  return new THREE.LineSegments(
    geo, new THREE.LineBasicMaterial({ color: 0xffffff, opacity: 0.85, transparent: true }));
}

function _addGoals3D() {
  const THREE   = _three;
  const POST_R  = 0.0635;          // 5 in diameter → 2.5 in radius = 0.0635 m
  const POST_H  = 2.4384;          // 8 ft = 2.4384 m
  const GOAL_W  = 7.3152;          // 24 ft = 7.3152 m (centre-to-centre of posts)
  const gx      = D.pitch.L / 2;   // goal line x (pitch coords → Three.js x)

  const postGeo = new THREE.CylinderGeometry(POST_R, POST_R, POST_H, 10);
  const barGeo  = new THREE.CylinderGeometry(POST_R, POST_R, GOAL_W, 10);
  const mat     = new THREE.MeshPhongMaterial({ color: 0xffffff, shininess: 80 });
  const rearPostGeo = new THREE.CylinderGeometry(POST_R * 0.6, POST_R * 0.6, POST_H, 8);
  const sideBarGeo  = new THREE.CylinderGeometry(POST_R * 0.6, POST_R * 0.6, GOAL_NET_D, 8);
  // One mesh cell: a pair of diagonals. Tiled (one tile = NET_CELL metres) it becomes a diamond net.
  const nc = document.createElement('canvas'); nc.width = nc.height = 64;
  const ng = nc.getContext('2d');
  ng.strokeStyle = 'rgba(255,255,255,0.75)'; ng.lineWidth = 2.5;
  ng.beginPath(); ng.moveTo(0, 0); ng.lineTo(64, 64); ng.moveTo(0, 64); ng.lineTo(64, 0); ng.stroke();
  const netTex = new THREE.CanvasTexture(nc);
  netTex.wrapS = netTex.wrapT = THREE.RepeatWrapping;

  // Build one goal at the given x position (positive or negative)
  const addGoal = (goalX) => {
    // Left and right vertical posts (in Three.js: z = ±GOAL_W/2, pitch y = ∓GOAL_W/2)
    [-1, 1].forEach(side => {
      const post = new THREE.Mesh(postGeo, mat);
      post.position.set(goalX, POST_H / 2, side * GOAL_W / 2);
      scene3D.add(post);
    });

    // Crossbar — CylinderGeometry axis is Y by default; rotate 90° around X to lay along Z
    const bar = new THREE.Mesh(barGeo, mat);
    bar.rotation.x = Math.PI / 2;
    bar.position.set(goalX, POST_H, 0);
    scene3D.add(bar);

    // Net: rear posts and top bars as a thin white frame, diamond mesh on the top, back and both sides
    const sign = goalX < 0 ? -1 : 1, D = GOAL_NET_D, rearX = goalX + sign * D;
    [-1, 1].forEach(side => {
      const rp = new THREE.Mesh(rearPostGeo, mat);
      rp.position.set(rearX, POST_H / 2, side * GOAL_W / 2);
      scene3D.add(rp);
      const sb = new THREE.Mesh(sideBarGeo, mat);                          // top side bar, goal post to rear post
      sb.rotation.z = Math.PI / 2;
      sb.position.set(goalX + sign * D / 2, POST_H, side * GOAL_W / 2);
      scene3D.add(sb);
    });
    const rb = new THREE.Mesh(barGeo, mat);                                // top rear bar
    rb.rotation.x = Math.PI / 2;
    rb.position.set(rearX, POST_H, 0);
    scene3D.add(rb);
    const panel = (w, h, repeatW, repeatH, rx, ry, x, y, z) => {
      const t = netTex.clone(); t.needsUpdate = true;
      t.repeat.set(repeatW / NET_CELL, repeatH / NET_CELL);
      const pm = new THREE.Mesh(new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ map: t, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
      pm.rotation.set(rx, ry, 0);
      pm.position.set(x, y, z);
      scene3D.add(pm);
    };
    panel(D, GOAL_W, D, GOAL_W, -Math.PI / 2, 0, goalX + sign * D / 2, POST_H, 0);               // top
    panel(GOAL_W, POST_H, GOAL_W, POST_H, 0, Math.PI / 2, rearX, POST_H / 2, 0);                 // back
    panel(D, POST_H, D, POST_H, 0, 0, goalX + sign * D / 2, POST_H / 2, -GOAL_W / 2);            // sides
    panel(D, POST_H, D, POST_H, 0, 0, goalX + sign * D / 2, POST_H / 2, GOAL_W / 2);
  };

  addGoal(-gx);
  addGoal( gx);
}

function _init3DScene() {
  const THREE = _three;
  const wrap  = document.getElementById('pitch-wrap');
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const L = D.pitch.L, Wp = D.pitch.W;

  scene3D = new THREE.Scene();
  scene3D.background = new THREE.Color(0x111111);

  camera3D = new THREE.PerspectiveCamera(45, W / H, 0.1, 500);
  camera3D.position.set(0, 30, 0);
  camera3D.up.set(0, 0, -1);
  camera3D.lookAt(0, 0, 0);

  renderer3D = new THREE.WebGLRenderer({ antialias: true });
  renderer3D.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer3D.setSize(W, H);
  renderer3D.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:2';
  wrap.appendChild(renderer3D.domElement);

  // Lighting: soft ambient + directional key light
  scene3D.add(new THREE.AmbientLight(0xffffff, 0.55));
  const dl = new THREE.DirectionalLight(0xffffff, 0.80);
  dl.position.set(20, 60, -30);
  scene3D.add(dl);

  // Pitch surface — alternating flat stripes (PlaneGeometry rotated -90° about X)
  const tw = L / PITCH_COLS, th = Wp / PITCH_ROWS;
  const stripes3D = [];
  for (let i = 0; i < PITCH_COLS; i++) {
    for (let j = 0; j < PITCH_ROWS; j++) {
      // The outer stripes also cover the run-off beyond the touchlines and goal lines.
      const extL = i === 0 ? GRASS_RUNOFF : 0, extR = i === PITCH_COLS - 1 ? GRASS_RUNOFF : 0;
      const extT = j === 0 ? GRASS_RUNOFF : 0, extB = j === PITCH_ROWS - 1 ? GRASS_RUNOFF : 0;
      const geo = new THREE.PlaneGeometry(tw + extL + extR, th + extT + extB);
      const mat = new THREE.MeshLambertMaterial({ color: PITCH_TILE_HEX[(i + j) % 2] });
      stripes3D.push({ mat, i, j });
      const m   = new THREE.Mesh(geo, mat);
      const cx = -L/2 + (i + 0.5) * tw + (extR - extL) / 2;
      const pitchYc = Wp/2 - (j + 0.5) * th + (extT - extB) / 2;           // pitch y of the plane centre (z = -y)
      m.rotation.x = -Math.PI / 2;
      m.position.set(cx, 0, -pitchYc);
      // UVs follow the stripe's own tile grid (u: one tile per stripe width; v: 0..1 over the stripe height),
      // so the texture lines up with the 2D pitch and simply continues into the run-off.
      const pos = geo.attributes.position, uv = geo.attributes.uv;
      for (let k = 0; k < uv.count; k++) {
        uv.setXY(k, (cx + pos.getX(k) - (-L/2 + i * tw)) / tw, (pitchYc + pos.getY(k) - (Wp/2 - (j + 1) * th)) / th);
      }
      scene3D.add(m);
    }
  }
  // Grass texture on the stripes: each stripe shows its own slice of the one texture image
  const imgLoaded = (img) => new Promise((resolve) => {
    if (img.complete) resolve(); else { img.addEventListener('load', resolve, { once: true }); img.addEventListener('error', resolve, { once: true }); }
  });
  const addLogo3D = () => {                                     // flat on the grass, under the lines; lit like the stripes
    const m = logoMetres(L);
    const wPx = 2048, hPx = Math.round(wPx * m.h / m.w);
    const tex = new THREE.CanvasTexture(logoCanvas(wPx, hPx, L, { Wp }));
    tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(m.w, m.h),
      new THREE.MeshLambertMaterial({ map: tex, transparent: true, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    mesh.renderOrder = -1;                                       // drawn before the pitch lines, which stay on top
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(0, 0.01, 0);
    scene3D.add(mesh);
  };
  Promise.all([imgLoaded(LOGO_IMG), imgLoaded(TEX_IMG)]).then(() => {   // build both once the images are known
    if (texReady()) {
      const tex = new THREE.Texture(TEX_IMG);          // one texture shared by all stripes: one tile across each stripe, repeating down the pitch
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      const rows = Wp / texTileM(L);
      tex.repeat.set(1, rows);
      tex.offset.set(0, 1 - rows);                       // a tile edge sits exactly on the top touchline
      tex.anisotropy = 4;
      tex.needsUpdate = true;
      for (const { mat, i, j } of stripes3D) {
        mat.map = tex;
        mat.color.setHex(brightenHex(PITCH_TILE_HEX[(i + j) % 2]));
        mat.needsUpdate = true;
      }
    }
    if (logoReady()) addLogo3D();
  });
  scene3D.add(_build3DPitchLines());
  _addGoals3D();

  // Camera orbit controls
  controls3D = new THREE.OrbitControls(camera3D, renderer3D.domElement);
  controls3D.target.set(0, 0, 0);
  controls3D.enableDamping = true;
  controls3D.dampingFactor = 0.08;
  controls3D.minDistance   = 2;
  controls3D.maxDistance   = 200;
  controls3D.update();

  // One mesh per entity — created once, positions updated every frame
  for (const entity of D.entities) {
    const isBall = entity.g === 4;
    const col    = new THREE.Color(D.colors[entity.g] || '#888888');
    if (isBall) {
      // One mesh per source that carries ball data — visual style mirrors 2D fill/dash rules:
      //   fill:true  → solid MeshPhongMaterial
      //   fill:false → wireframe MeshBasicMaterial (dashed outline in 2D → wireframe in 3D)
      for (const src of D.sources) {
        if (!entity.s[src.id]) continue;  // this source has no data for the ball entity
        let mat;
        const m = new THREE.Mesh(new THREE.SphereGeometry(_BALL_R, 16, 12), null);
        mat = src.fill
          ? new THREE.MeshPhongMaterial({ color: col, shininess: 60 })
          : new THREE.MeshBasicMaterial({ color: col, wireframe: true });
        m.material = mat;
        m.visible = false;
        scene3D.add(m);
        ballMeshes3D[src.id] = m;
      }
    } else {
      const m = new THREE.Mesh(
        new THREE.CylinderGeometry(_PLAYER_R, _PLAYER_R, _PLAYER_H, 12),
        new THREE.MeshLambertMaterial({ color: col })
      );
      m.visible = false;
      scene3D.add(m);
      playerMeshes3D[entity.g + ':' + entity.j] = m;
    }
  }
}

function _update3DFrame(fi) {
  if (!scene3D) return;

  for (const entity of D.entities) {
    const isBall = entity.g === 4;

    if (isBall) {
      // Apply the same per-source visibility rules as drawEntities() in 2D:
      //   • skip if source is toggled off
      for (const src of D.sources) {
        const m = ballMeshes3D[src.id];
        if (!m) continue;
        if (!visibleSources.has(src.id))               { m.visible = false; continue; }
        const pos = getPos(entity, src.id, fi);
        if (pos) {
          const z = getZ(entity, src.id, fi) || 0;
          m.position.set(pos[0], _BALL_R + z, -pos[1]);
          m.visible = true;
        } else {
          m.visible = false;
        }
      }
    } else {
      // Players — use the first visible source (same as 2D primary)
      const primarySrc = D.sources.find(s => visibleSources.has(s.id));
      const m = playerMeshes3D[entity.g + ':' + entity.j];
      if (!m) continue;
      const pos = primarySrc ? getPos(entity, primarySrc.id, fi) : null;
      if (pos) {
        m.position.set(pos[0], _PLAYER_H / 2, -pos[1]);
        m.visible = true;
      } else {
        m.visible = false;
      }
    }
  }
}

function _sync3DColors() {
  if (!scene3D || !_three) return;
  const THREE = _three;
  const ballCol = new THREE.Color(D.colors['4'] || '#ffffff');
  for (const m of Object.values(ballMeshes3D)) {
    m.material.color.set(ballCol);
    if (m.userData.fillMat) m.userData.fillMat.color.set(ballCol);
    if (m.userData.wireMat) m.userData.wireMat.color.set(ballCol);
  }
  for (const entity of D.entities) {
    if (entity.g === 4) continue;
    const col = new THREE.Color(D.colors[entity.g] || '#888888');
    const m = playerMeshes3D[entity.g + ':' + entity.j];
    if (m) m.material.color.set(col);
  }
}

function _start3DLoop() {
  if (raf3D) return;
  (function loop() {
    raf3D = requestAnimationFrame(loop);
    controls3D.update();
    _update3DFrame(currentFi);
    renderer3D.render(scene3D, camera3D);
  })();
}

function _stop3DLoop() {
  if (raf3D) { cancelAnimationFrame(raf3D); raf3D = null; }
}

// Pan the camera and orbit target together along the ground plane so the
// orbit centre follows — arrow keys call this to shift the view left/right/fwd/back.
function _pan3D(rightSteps, fwdSteps) {
  if (!camera3D || !controls3D || !_three) return;
  const THREE = _three;
  const STEP  = 3.0;  // metres per key press

  // Project the camera look-direction onto the ground plane (XZ) so vertical
  // tilt doesn't cause the view to drift up or down when panning.
  const fwd = new THREE.Vector3();
  camera3D.getWorldDirection(fwd);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);  // near-vertical fallback
  fwd.normalize();

  // Right vector is perpendicular to fwd in the ground plane
  const right = new THREE.Vector3(-fwd.z, 0, fwd.x);

  const delta = new THREE.Vector3()
    .addScaledVector(right, rightSteps * STEP)
    .addScaledVector(fwd,   fwdSteps   * STEP);

  camera3D.position.add(delta);
  controls3D.target.add(delta);
  controls3D.update();
}

function enter3D() {
  canvas.style.display = 'none';
  setTitleVisible(true);                         // the 3D view has no header/footer bars, so show the HTML title
  if (!renderer3D) {
    _loadThree(() => { _init3DScene(); _start3DLoop(); });
  } else {
    renderer3D.domElement.style.display = '';
    _start3DLoop();
  }
}

function exit3D() {
  _stop3DLoop();
  setTitleVisible(false);
  if (renderer3D) renderer3D.domElement.style.display = 'none';
  canvas.style.display = '';
  render(currentFi);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Main render
// ─────────────────────────────────────────────────────────────────────────────

function render(fi) {
  // State updates always run (VOD sync, panel content, meta, slider position)
  syncVideo(fi);
  updatePhaseOverlay(fi);
  updateRunsPanel(fi);
  updatePressurePanel(fi);
  updateDCPanel(fi);
  updateShapesPanel(fi);
  updateMeta(fi);
  slider.value = fi;
  slider.style.setProperty('--p', (slider.max > 0 ? fi / slider.max * 100 : 0) + '%');   // played part of the track
  currentFi    = fi;
  updateSkipButton(fi);

  // 3D RAF loop handles visual update; skip 2D canvas drawing
  if (is3D) return;

  const W = canvas.width / DPR, H = canvas.height / DPR;           // logical (CSS pixel) size
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  setupTransform(W, H);
  // On screen the pitch has rounded corners; exports stay square so the file has no transparent corners.
  const roundPitch = !_isExporting();
  if (roundPitch) {
    ctx.save(); ctx.beginPath();
    ctx.roundRect(Math.floor(T.ox), Math.floor(T.oy), Math.ceil(T.barW), (T.Wp + 2 * MARGIN) * T.sc, 16);
    ctx.clip();
  }
  drawPitch(W, H);
  drawBoards(fi);
  if (roundPitch) ctx.restore();
  if (showEvents) drawEvent(fi);
  drawDefCompactness(fi);
  drawPhaseOverlay(fi);
  drawOverloadOverlay(fi);
  if (showTails || showRunHighlights) drawTails(fi);
  drawRunHighlights(fi);
  drawPossessionHighlight(fi, 'ring');   // possession capsule, drawn under the players so the disc sits on its left end
  drawEntities(fi, 'players');
  drawRunInfo(fi);
  drawPressureInfo(fi);
  drawPressures(fi);
  drawEntities(fi, 'ball');   // ball above the possession highlight
  drawScoreboard(fi);
  drawMatchFooter();
  if (hoveredEntity) renderTooltip(hoveredEntity, _lastMouseX, _lastMouseY);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Playback
// ─────────────────────────────────────────────────────────────────────────────
const BASE_FPS     = 25;
const TOTAL_FRAMES = D.frameIds.length;

function scheduleNext() {
  const ms = Math.round(1000 / (BASE_FPS * speed));
  timerId = setTimeout(() => {
    if (!isPlaying) return;
    const next = currentFi + 1;
    if (next >= TOTAL_FRAMES) { stopPlayback(); return; }
    render(next);
    scheduleNext();
  }, ms);
}

function startPlayback() {
  isPlaying = true;
  btnPlay.innerHTML = '&#9646;&#9646;';
  btnPlay.className = 'btn btn-primary';
  if (hasVod && vodActivePeriod && vodPlayers[vodActivePeriod]) {
    const pl = vodPlayers[vodActivePeriod].el;
    pl.playbackRate = speed;
    pl.play().catch(() => {});
  }
  scheduleNext();
}

// Syncs Video export time inputs to the current frame position.
// Called on pause; user edits set _gifTimeUserEdited to suppress auto-sync.
let _gifTimeUserEdited = false;
function _syncGifTimes() {
  if (_gifTimeUserEdited) return;
  const period = D.meta.period[currentFi] || 1;
  const t      = D.meta.time[currentFi]   || 0;
  const matchMin = Math.floor(t / 60) + (period - 1) * 45;
  const sec      = Math.floor(t % 60);
  const endT     = t + 5;
  const endMatchMin = Math.floor(endT / 60) + (period - 1) * 45;
  const endSec      = Math.floor(endT % 60);
  const _s = id => document.getElementById(id);
  if (_s('gif-period'))    _s('gif-period').value    = period;
  if (_s('gif-start-min')) _s('gif-start-min').value = matchMin;
  if (_s('gif-start-sec')) _s('gif-start-sec').value = sec;
  if (_s('gif-end-min'))   _s('gif-end-min').value   = endMatchMin;
  if (_s('gif-end-sec'))   _s('gif-end-sec').value   = Math.min(59, endSec);
}

function stopPlayback() {
  isPlaying = false;
  if (timerId) { clearTimeout(timerId); timerId = null; }
  btnPlay.innerHTML = '&#9654;';
  btnPlay.className = 'btn btn-secondary';
  if (hasVod) Object.values(vodPlayers).forEach(pl => pl.el.pause());
  _syncGifTimes();
}

function togglePlay() {
  if (isPlaying) stopPlayback(); else startPlayback();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Source toggle buttons
// ─────────────────────────────────────────────────────────────────────────────

function buildSourceToggles() {
  const container = document.getElementById('source-toggles');
  for (const src of D.sources) {
    const btn = document.createElement('div');
    btn.className = 'src-btn active';
    btn.style.borderColor = '#FAA51A44';
    btn.style.background  = 'rgba(250,165,26,0.10)';
    btn.dataset.srcId     = src.id;

    const dot = document.createElement('div');
    dot.className = 'src-dot';
    dot.style.background = src.fill ? '#FAA51A' : 'transparent';
    dot.style.border     = src.fill ? 'none' : '2px solid #FAA51A';
    if (src.dash) dot.style.background = 'repeating-linear-gradient(90deg,#FAA51A 0 4px,transparent 4px 7px)';

    const lbl = document.createElement('span');
    lbl.textContent = src.label;

    btn.appendChild(dot);
    btn.appendChild(lbl);
    container.appendChild(btn);

    btn.addEventListener('click', () => {
      if (visibleSources.has(src.id)) {
        visibleSources.delete(src.id);
        btn.className = 'src-btn inactive';
      } else {
        visibleSources.add(src.id);
        btn.className = 'src-btn active';
      }
      render(currentFi);
    });
  }

  // Events toggle — only shown when there is event data
  if (D.events.length > 0) {
    const btn = document.createElement('div');
    btn.className = 'src-btn active';
    btn.style.borderColor = '#ffffff44';
    btn.style.background  = 'rgba(255,255,255,0.08)';

    const dot = document.createElement('span');
    dot.textContent = '✕';
    dot.style.cssText = 'font-size:11px;color:#fff;line-height:1';

    const lbl = document.createElement('span');
    lbl.textContent = 'Events';

    btn.appendChild(dot);
    btn.appendChild(lbl);
    container.appendChild(btn);

    btn.addEventListener('click', () => {
      showEvents = !showEvents;
      btn.className = showEvents ? 'src-btn active' : 'src-btn inactive';
      render(currentFi);
    });
  }
}

function buildAppearanceControls() {
  const container = document.getElementById('appearance-controls');
  // Store source-specific style state (will be applied during render)
  window._sourceStyles = {};

  for (const src of D.sources) {
    window._sourceStyles[src.id] = {
      fill: src.fill,
      dash: src.dash,
      alpha: src.alpha,
      suffix: src.suffix
    };

    const group = document.createElement('div');
    group.className = 'src-style';

    const label = document.createElement('span');
    label.textContent = src.label;
    label.className = 'src-style-name';
    group.appendChild(label);

    // Filled checkbox
    const fillLabel = document.createElement('label');
    fillLabel.className = 'src-style-opt';
    const fillCb = document.createElement('input');
    fillCb.type = 'checkbox';
    fillCb.checked = src.fill;
    fillCb.style.cursor = 'pointer';
    fillCb.addEventListener('change', () => {
      window._sourceStyles[src.id].fill = fillCb.checked;
      render(currentFi);
    });
    fillLabel.appendChild(fillCb);
    fillLabel.appendChild(document.createTextNode('Fill'));
    group.appendChild(fillLabel);

    // Dashed checkbox
    const dashLabel = document.createElement('label');
    dashLabel.className = 'src-style-opt';
    const dashCb = document.createElement('input');
    dashCb.type = 'checkbox';
    dashCb.checked = src.dash;
    dashCb.style.cursor = 'pointer';
    dashCb.addEventListener('change', () => {
      window._sourceStyles[src.id].dash = dashCb.checked;
      render(currentFi);
    });
    dashLabel.appendChild(dashCb);
    dashLabel.appendChild(document.createTextNode('Dash'));
    group.appendChild(dashLabel);

    // Opacity slider
    const opacityLabel = document.createElement('label');
    opacityLabel.className = 'src-style-opt';
    opacityLabel.appendChild(document.createTextNode('α'));
    const opacitySlider = document.createElement('input');
    opacitySlider.type = 'range';
    opacitySlider.min = '0.1';
    opacitySlider.max = '1.0';
    opacitySlider.step = '0.05';
    opacitySlider.value = src.alpha;
    opacitySlider.className = 'src-style-range';
    opacitySlider.addEventListener('change', () => {
      window._sourceStyles[src.id].alpha = parseFloat(opacitySlider.value);
      render(currentFi);
    });
    opacityLabel.appendChild(opacitySlider);
    group.appendChild(opacityLabel);

    // Suffix input
    const suffixLabel = document.createElement('label');
    suffixLabel.className = 'src-style-opt';
    suffixLabel.appendChild(document.createTextNode('Suffix'));
    const suffixInput = document.createElement('input');
    suffixInput.type = 'text';
    suffixInput.value = src.suffix;
    suffixInput.maxLength = '3';
    suffixInput.className = 'src-style-text';
    suffixInput.addEventListener('change', () => {
      window._sourceStyles[src.id].suffix = suffixInput.value;
      render(currentFi);
    });
    suffixLabel.appendChild(suffixInput);
    group.appendChild(suffixLabel);

    container.appendChild(group);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Wiring
// ─────────────────────────────────────────────────────────────────────────────

slider.max   = TOTAL_FRAMES - 1;
slider.value = 0;
slider.style.setProperty('--p', '0%');
slider.addEventListener('input', () => { stopPlayback(); render(parseInt(slider.value, 10)); });

// ── Key events on the play bar: goals, own goals and cards (home above the track, away below) ─────────
// Close together markers merge into one icon with a count; hover lists them, click jumps to the first.
const seekEvEl = document.getElementById('seek-ev');
const seekTipEl = document.createElement('div');
seekTipEl.id = 'seek-tip';
document.body.appendChild(seekTipEl);
const _SEEK_RANK = { goal: 5, og: 4, red: 3, second: 2, yellow: 1 };
const _SEEK_NAME = { goal: 'Goal', og: 'Own goal', red: 'Red card', second: 'Second yellow', yellow: 'Yellow card' };
const _seekItems = (D.events || []).filter(e => (e.t === 'goal' || e.t === 'card') && (e.ti === 0 || e.ti === 1)).map(e => {
  const ids = (e.quals || []).map(q => q.id);
  const kind = e.t === 'goal' ? (ids.includes(28) ? 'og' : 'goal') : ids.includes(33) ? 'red' : ids.includes(32) ? 'second' : 'yellow';
  // Own goals go to the side that benefited (the same reading as the score ticker); everything else sits with the player's team.
  const row = e.t === 'goal' ? ((scoreboardGoals.find(s => s.fi === e.fi && s.own === ids.includes(28)) || { scorer: e.ti }).scorer) : e.ti;
  return { fi: e.fi, row, kind, e };
}).sort((a, b) => a.fi - b.fi);
function _seekIcon(kind) {
  if (kind === 'goal') return '<img alt="" src="../data/ball.svg">';
  if (kind === 'og') return '<img alt="" src="../data/ball-owngoal.svg">';
  if (kind === 'second') return '<span class="sk-card y"></span><span class="sk-card r sk-2nd"></span>';
  return '<span class="sk-card ' + (kind === 'red' ? 'r' : 'y') + '"></span>';
}
function buildSeekMarkers() {
  if (!seekEvEl) return;
  drawSeekMomentum();
  const W = slider.clientWidth, max = Math.max(1, Number(slider.max) || 1), pad = 7, gap = 14;
  let html = '';
  if (W > 0) for (const row of [0, 1]) {
    const items = _seekItems.filter(it => it.row === row);
    const xOf = it => pad + (W - 2 * pad) * it.fi / max;
    for (let i = 0; i < items.length;) {
      let k = i + 1;
      while (k < items.length && xOf(items[k]) - xOf(items[i]) < gap) k++;
      const grp = items.slice(i, k);
      const top = grp.reduce((a, b) => (_SEEK_RANK[b.kind] > _SEEK_RANK[a.kind] ? b : a));
      const ratio = (grp[0].fi + grp[grp.length - 1].fi) / 2 / max;   // position as a share of the slider, so a small resize does not move or rebuild markers
      html += '<button type="button" class="sk ' + (row ? 'sk-a' : 'sk-h') + '" style="left:calc(' + pad + 'px + (100% - ' + 2 * pad + 'px) * ' + ratio.toFixed(5) + ')" data-i="' + _seekItems.indexOf(grp[0]) + '" data-n="' + grp.length + '">' +
        _seekIcon(top.kind) + (grp.length > 1 ? '<em>' + grp.length + '</em>' : '') + '</button>';
      i = k;
    }
  }
  if (html !== seekEvEl._html) { seekEvEl._html = html; seekEvEl.innerHTML = html; }   // never replace markers that did not change: a click straddling a rebuild is lost
}
function _seekTipHtml(first, n) {
  let h = '';
  for (let q = first; q < first + n; q++) {
    const it = _seekItems[q];
    h += '<div class="sk-l"><span class="sk-i">' + _seekIcon(it.kind) + '</span><b>' + _esc(matchMinuteAt(it.fi)) + "' " + _SEEK_NAME[it.kind] + '</b><small>' +
      _esc(eventPlayerName(it.e) || '') + ' · ' + _esc(it.e.ti === 0 ? (D.lineup['teamname_1'] || 'Home') : (D.lineup['teamname_2'] || 'Away')) + '</small></div>';
  }
  return h;
}

// ── Momentum (optional feed): one bar per minute behind the icons - up = home, down = away, height = the feed's Combined value ──
const seekMomEl = document.createElement('canvas');
seekMomEl.id = 'seek-mom';
seekEvEl.parentElement.insertBefore(seekMomEl, seekEvEl.parentElement.firstChild);
const _momentum = Array.isArray(D.momentum) ? D.momentum : [];
let _momStart = null;   // first frame of each (period, minute) and the frame after the last of each period
function _momentumFrames() {
  if (_momStart) return _momStart;
  const start = new Map(), last = {};
  for (let fi = 0; fi < TOTAL_FRAMES; fi++) {
    const p = D.meta.period[fi], k = p + '|' + (Math.floor(D.meta.time[fi] / 60) + 1);
    if (!start.has(k)) start.set(k, fi);
    last[p] = fi + 1;
  }
  return (_momStart = { start, last });
}
let _momHover = null;   // 'period|minute' under the pointer
function drawSeekMomentum() {
  const W = slider.clientWidth, H = 36, dpr = window.devicePixelRatio || 1;
  seekMomEl.style.display = _momentum.length && W > 0 ? '' : 'none';
  if (!_momentum.length || W <= 0) return;
  seekMomEl.width = Math.round(W * dpr); seekMomEl.height = Math.round(H * dpr);
  seekMomEl.style.width = W + 'px'; seekMomEl.style.height = H + 'px';
  const c = seekMomEl.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);
  const { start, last } = _momentumFrames();
  const max = Math.max(1, Number(slider.max) || 1), pad = 7, mid = H / 2, amp = 16;
  const peak = Math.max(1e-9, ..._momentum.map(m => Math.abs(m[2])));
  const x = fi => pad + (W - 2 * pad) * fi / max;
  for (const [p, m, v] of _momentum) {
    const a = start.get(p + '|' + m);
    if (a === undefined) continue;
    if (!v) { if (_momHover === p + '|' + m) { const b0 = start.get(p + '|' + (m + 1)) ?? last[p] ?? a + 1500; c.fillStyle = 'rgba(255,255,255,.14)'; c.fillRect(x(a) - .5, 0, Math.max(1, x(b0) - x(a)), H); } continue; }
    const b = start.get(p + '|' + (m + 1)) ?? last[p] ?? a + 1500;
    const x0 = x(a), w = Math.max(1, x(b) - x0 - 1), h = Math.max(1.5, Math.sqrt(Math.abs(v) / peak) * amp);   // square-root scale so quiet spells still show next to the big swings
    if (_momHover === p + '|' + m) { c.fillStyle = 'rgba(255,255,255,.14)'; c.fillRect(x0 - .5, 0, w + 1, H); }
    c.fillStyle = v > 0 ? 'rgba(161,139,245,.6)' : 'rgba(255,255,255,.36)';
    c.fillRect(x0, v > 0 ? mid - h : mid, w, h);
  }
}


// Hover over the momentum bars: what they are, the minute under the pointer and the feed's value for it
const _momByMinute = new Map(_momentum.map(m => [m[0] + '|' + m[1], m[2]]));
if (_momentum.length) {
  const hideMom = () => { seekTipEl.classList.remove('visible'); if (_momHover) { _momHover = null; drawSeekMomentum(); } };
  slider.addEventListener('mousemove', ev => {
    const r = slider.getBoundingClientRect(), pad = 7, max = Math.max(1, Number(slider.max) || 1);
    const fi = Math.max(0, Math.min(max, Math.round((ev.clientX - r.left - pad) / (r.width - 2 * pad) * max)));
    const p = D.meta.period[fi], m = Math.floor(D.meta.time[fi] / 60) + 1, key = p + '|' + m, v = _momByMinute.get(key);
    if (v === undefined) { hideMom(); return; }
    if (_momHover !== key) { _momHover = key; drawSeekMomentum(); }
    const who = v > 0 ? (D.lineup['teamname_1'] || 'Home') : v < 0 ? (D.lineup['teamname_2'] || 'Away') : null;
    seekTipEl.innerHTML = '<div class="sk-l sk-m"><b>Match momentum · ' + ((p - 1) * 45 + m) + "'</b><small>" +
      (who ? _esc(who) + ' on top (' + (v > 0 ? '+' : '') + v.toFixed(3) + ')' : 'Even (0.000)') + '</small><small>Bars above the line = home, below = away</small></div>';
    seekTipEl.classList.add('visible');
    const w = seekTipEl.offsetWidth, br = slider.getBoundingClientRect();
    seekTipEl.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, ev.clientX - w / 2)) + 'px';
    seekTipEl.style.top = Math.max(4, br.top - seekTipEl.offsetHeight - 8) + 'px';
  });
  slider.addEventListener('mouseleave', hideMom);
}

// Team column left of the bar: kit-colour disc and team code, aligned with the home (top) and away (bottom) icon rows
const seekTeams = document.createElement('div');
seekTeams.id = 'seek-teams';
seekTeams.innerHTML = [1, 2].map(g => '<span class="st ' + (g === 1 ? 'st-h' : 'st-a') + '"><i></i>' + _esc(teamCode(g)) + '</span>').join('');
seekEvEl.parentElement.insertBefore(seekTeams, seekEvEl.parentElement.firstChild);
function paintSeekTeams() {
  [...seekTeams.children].forEach((el, i) => {
    const g = i + 1, c1 = _teamCol(g), c2 = teamColour2(g) || c1;
    el.firstChild.style.background = 'linear-gradient(90deg,' + c1 + ' 50%,' + c2 + ' 50%)';
    el.title = _teamName(g);
  });
}
paintSeekTeams();
document.addEventListener('kitchange', paintSeekTeams);
// Clicking a marker lands one second (BASE_FPS frames) before the moment so the build-up is seen, but never earlier than the start of its period
function _oneSecondBefore(fi) {
  let t = Math.max(0, fi - BASE_FPS);
  const p = D.meta.period[fi];
  while (t < fi && D.meta.period[t] !== p) t++;
  return t;
}
if (seekEvEl) {
  const markerAt = ev => ev.target.closest('button.sk');
  seekEvEl.addEventListener('click', ev => {
    const b = markerAt(ev); if (!b) return;
    stopPlayback(); render(_oneSecondBefore(_seekItems[Number(b.dataset.i)].fi));
  });
  const showTip = b => {
    const r = b.getBoundingClientRect();
    seekTipEl.innerHTML = _seekTipHtml(Number(b.dataset.i), Number(b.dataset.n));
    seekTipEl.classList.add('visible');
    const w = seekTipEl.offsetWidth;
    seekTipEl.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    seekTipEl.style.top = Math.max(4, r.top - seekTipEl.offsetHeight - 8) + 'px';
  };
  seekEvEl.addEventListener('mouseover', ev => { const b = markerAt(ev); if (b) showTip(b); });
  seekEvEl.addEventListener('mouseout', ev => { if (markerAt(ev)) seekTipEl.classList.remove('visible'); });
  seekEvEl.addEventListener('focusin', ev => { const b = markerAt(ev); if (b) showTip(b); });
  seekEvEl.addEventListener('focusout', () => seekTipEl.classList.remove('visible'));
  buildSeekMarkers();
  if (window.ResizeObserver) new ResizeObserver(buildSeekMarkers).observe(slider); else window.addEventListener('resize', buildSeekMarkers);
}

btnPlay.addEventListener('click', togglePlay);

document.getElementById('btn-reset').addEventListener('click', () => { stopPlayback(); render(0); });

document.getElementById('speed-select').addEventListener('change', (e) => {
  speed = parseFloat(e.target.value);
  if (hasVod && vodActivePeriod && vodPlayers[vodActivePeriod]) {
    vodPlayers[vodActivePeriod].el.playbackRate = speed;
  }
});

// Time input handlers
inpPeriod.addEventListener('change', onTimeInputChange);
inpMin.addEventListener('change', onTimeInputChange);
// Seconds roll over: stepping below 0 goes to :59 of the previous minute, above 59 to :00 of the next.
inpSec.addEventListener('change', () => {
  let minute = parseInt(inpMin.value, 10) || 0;
  let second = parseInt(inpSec.value, 10) || 0;
  minute += Math.floor(second / 60);
  second = ((second % 60) + 60) % 60;
  if (minute < 0) { minute = 0; second = 0; }
  inpMin.value = minute;
  inpSec.value = second;
  onTimeInputChange();
});

// Canvas resize
function resizeCanvas() {
  const wrap = document.getElementById('pitch-wrap');
  let W = wrap.clientWidth, H = wrap.clientHeight;
  // 2D: the pane is only as tall as the pitch picture (no empty band below it), so the controls and tables sit directly under/beside it
  const mc = document.getElementById('main-content');
  const narrow = NARROW.matches, pcol = document.getElementById('pitch-col');
  const box = narrow ? pcol : mc;                                   // narrow: the pitch column has the height and the right column flows below it
  if (narrow) mc.style.height = ''; else pcol.style.height = '';
  if (is3D || !D || !D.pitch) {
    if (narrow) { const w3 = Math.round(Math.max(280, W * 0.75)); if (Math.abs(w3 - H) > 2) { box.style.height = w3 + 'px'; H = wrap.clientHeight; } }
    else if (mc.style.height) { mc.style.height = ''; H = wrap.clientHeight; }
  } else {
    const dataW = D.pitch.L + 2 * MARGIN, dataH = D.pitch.W + 2 * MARGIN;
    const head = Math.round(Math.min(68, Math.max(66, H * 0.1)));
    const natural = Math.ceil(head + dataH * (W / dataW) + (_isExporting() ? 28 : 0));
    const maxH = Math.round(Math.min(780, Math.max(600, window.innerHeight * 0.76)));
    const want = Math.min(natural, maxH);
    if (Math.abs(want - H) > 2) { box.style.height = want + 'px'; H = wrap.clientHeight; }
  }
  DPR = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
  canvas.width  = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
  if (is3D && renderer3D) {
    renderer3D.setSize(W, H);
    camera3D.aspect = W / H;
    camera3D.updateProjectionMatrix();
  }
  render(currentFi);
}

const ro = new ResizeObserver(resizeCanvas);
ro.observe(document.getElementById('pitch-wrap'));

buildSourceToggles();
buildAppearanceControls();
(function () {                                                       // Appearance > "Advertising boards": on adds board space round the pitch, off gives it back to the pitch
  const fxb = document.getElementById('btn-fx');
  if (fxb) {
    const sync = () => {
      fxb.classList.toggle('on', showBoards); fxb.setAttribute('aria-pressed', showBoards ? 'true' : 'false');
      fxb.title = 'Stadium effects (' + (showBoards ? 'on' : 'off') + '): board light, LED grid, flares and phone lights. Click to turn ' + (showBoards ? 'off' : 'on') + '.';
      const st = fxb.querySelector('.fx-state'); if (st) st.textContent = showBoards ? 'On' : 'Off';
    };
    sync();
    fxb.addEventListener('click', () => {
      showBoards = !showBoards; MARGIN = showBoards ? MARGIN_BOARDS : MARGIN_PLAIN;
      sync(); _pitchKey = ''; resizeCanvas();
    });
  }
})();

// Setup Overlays collapsible section
const overlaysToggle = document.getElementById('overlays-toggle');
const overlaysLabel = overlaysToggle.nextElementSibling;
const overlaysContent = document.getElementById('overlays-content');

function updateOverlaysDisplay() {
  overlaysToggle.checked = true;           // the overlays bar is always open
  overlaysContent.style.display = 'flex';
  overlaysLabel.querySelector('span').textContent = 'Overlays';
}

updateOverlaysDisplay(); // Initialize

_applyDock();

document.getElementById('btn-3d').addEventListener('click', () => {
  is3D = !is3D;
  const btn = document.getElementById('btn-3d');
  btn.classList.toggle('btn-primary',   is3D);
  btn.classList.toggle('btn-secondary', !is3D);
  if (is3D) enter3D(); else exit3D();
});

// ── Keyboard shortcuts ────────────────────────────────────────────────────────
// Space play/pause · ←/→ one frame (Shift: one second) · [ / ] previous / next key moment · Home/End start/end · ? help.
// Key moments are the goals and cards on the play bar (landing one second before, like clicking them) plus each period's first frame.
function _keyMoments() {
  const set = new Set(_seekItems.map(it => _oneSecondBefore(it.fi)));
  for (let i = 0; i < TOTAL_FRAMES; i++) if (i === 0 || D.meta.period[i] !== D.meta.period[i - 1]) set.add(i);
  return [...set].sort((a, b) => a - b);
}
function _jumpKeyMoment(dir) {
  const km = _keyMoments(), cur = currentFi;
  const target = dir > 0 ? km.find(f => f > cur) : [...km].reverse().find(f => f < cur - 1);   // -1: a jump back from just after a moment goes to the one before it
  if (target === undefined) return;
  stopPlayback(); render(target);
}
const _helpEl = document.createElement('div');
_helpEl.id = 'kbd-help'; _helpEl.hidden = true; _helpEl.setAttribute('role', 'dialog'); _helpEl.setAttribute('aria-label', 'Keyboard shortcuts');
const _kc = (...k) => k.map(x => '<kbd>' + x + '</kbd>').join('');
_helpEl.innerHTML = '<h4>Keyboard shortcuts</h4>' + [
  ['Play / pause', _kc('Space')], ['Step one frame', _kc('\u2190', '\u2192')], ['Step one second', _kc('Shift', '\u2190', '\u2192')],
  ['Previous / next key moment', _kc('[', ']')], ['Skip to next in play (ball out)', _kc('N')], ['Start / end of match', _kc('Home', 'End')], ['Show or hide this list', _kc('?')],
].map(r => '<div class="kr"><span>' + r[0] + '</span><span>' + r[1] + '</span></div>').join('');
document.body.appendChild(_helpEl);
const _kbdBtn = document.getElementById('btn-kbd'), _kbdWrap = document.getElementById('kbd-wrap');
let _kbdPinned = false;                                              // opened by click (or "?"): stays until Esc / click away; hover alone just peeks
function _kbdShow(on, pin) {
  if (on) {
    const r = _kbdBtn.getBoundingClientRect();
    _helpEl.hidden = false;
    _helpEl.style.top = (r.bottom + 6) + 'px';
    _helpEl.style.left = Math.max(8, Math.min(window.innerWidth - _helpEl.offsetWidth - 8, r.right - _helpEl.offsetWidth)) + 'px';
    if (pin) _kbdPinned = true;
  } else { _helpEl.hidden = true; _kbdPinned = false; }
  _kbdBtn.setAttribute('aria-expanded', String(!_helpEl.hidden));
  _kbdBtn.classList.toggle('on', !_helpEl.hidden);
}
_kbdBtn.addEventListener('click', (e) => { e.stopPropagation(); _kbdShow(_helpEl.hidden || !_kbdPinned, true); });
_kbdWrap.addEventListener('mouseenter', () => { if (_helpEl.hidden) _kbdShow(true, false); });
const _kbdLeave = () => { if (!_kbdPinned) setTimeout(() => { if (!_kbdPinned && !_kbdWrap.matches(':hover') && !_helpEl.matches(':hover')) _kbdShow(false); }, 120); };
_kbdWrap.addEventListener('mouseleave', _kbdLeave);
_helpEl.addEventListener('mouseleave', _kbdLeave);
document.addEventListener('click', (e) => { if (!_helpEl.hidden && !_helpEl.contains(e.target)) _kbdShow(false); });
btnPlay.title = 'Play / pause (Space) \u00b7 see Shortcuts in the top bar';
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  const t = e.target, tag = t && t.tagName;
  if (tag === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox' || tag === 'SELECT' || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;   // typing: leave every key alone
  if (e.key === 'Escape') { _kbdShow(false); return; }
  if (document.body.classList.contains('export-open') || document.body.classList.contains('exporting')) return;
  const k = e.key, onSlider = tag === 'INPUT' && t.type === 'range';
  if (k === '?') { _kbdShow(_helpEl.hidden || !_kbdPinned, true); e.preventDefault(); return; }
  if (is3D && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown')) return;   // 3D uses the arrows to pan
  if (k === ' ' || k === 'Spacebar') {
    if (tag === 'BUTTON' || tag === 'A') return;                      // a focused button keeps its own Space action
    togglePlay(); e.preventDefault();
  } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
    if (onSlider && !e.shiftKey) return;                              // the range input already steps one frame itself
    const d = (k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? BASE_FPS : 1);
    stopPlayback(); render(Math.max(0, Math.min(TOTAL_FRAMES - 1, currentFi + d))); e.preventDefault();
  } else if (k === '[' || k === ']') { _jumpKeyMoment(k === ']' ? 1 : -1); e.preventDefault(); }
  else if (k === 'n' || k === 'N') { if (skipBtn.dataset.state === 'out') { skipToNextPlay(); e.preventDefault(); } }
  else if (k === 'Home') { stopPlayback(); render(0); e.preventDefault(); }
  else if (k === 'End') { stopPlayback(); render(TOTAL_FRAMES - 1); e.preventDefault(); }
});

// Arrow-key panning in 3D mode (left/right and forward/back along the ground plane)
document.addEventListener('keydown', (e) => {
  if (!is3D) return;
  if (e.key === 'ArrowLeft')  { _pan3D(-1,  0); e.preventDefault(); }
  if (e.key === 'ArrowRight') { _pan3D( 1,  0); e.preventDefault(); }
  if (e.key === 'ArrowUp')    { _pan3D( 0,  1); e.preventDefault(); }
  if (e.key === 'ArrowDown')  { _pan3D( 0, -1); e.preventDefault(); }
});

// ── Team colour pickers ───────────────────────────────────────────────────────
const colorPick1 = document.getElementById('color-team1');
const colorPick2 = document.getElementById('color-team2');

// Initialise from payload colours
colorPick1.value = D.colors['1'] || '#4682b4';
colorPick2.value = D.colors['2'] || '#cd5c5c';
D.colors['4'] = '#ffffff';                     // the ball is always white (no picker); only the 3D view and the overload label use this colour

// Second colour per team: a checkbox switches it on, a second picker sets it. D.colors2 holds only the active ones.
D.colors2 = D.colors2 || {};
for (const g of [1, 2]) {
  const box = document.getElementById('two-team' + g), pick = document.getElementById('color-team' + g + 'b');
  let remembered = D.colors2[g] || '#ffffff';                    // survives switching the option off and on
  pick.value = remembered;
  box.checked = !!D.colors2[g];
  pick.hidden = !box.checked;
  box.addEventListener('change', () => {
    pick.hidden = !box.checked;
    if (box.checked) D.colors2[g] = remembered; else delete D.colors2[g];
    document.dispatchEvent(new Event('kitchange'));
    render(currentFi);
  });
  pick.addEventListener('input', () => { remembered = pick.value; D.colors2[g] = pick.value; document.dispatchEvent(new Event('kitchange')); render(currentFi); });
}

// The HTML title above the canvas is used in the 3D view only; in 2D the title is drawn in the footer bar.
function setTitleVisible(on) {
  const el = document.getElementById('match-title');
  if (el && el.textContent.trim()) el.style.display = on ? '' : 'none';
}

// ── Match title bar ───────────────────────────────────────────────────────────
(function () {
  const L        = D.lineup || {};
  const homeName = L['teamname_1'] || '';
  const awayName = L['teamname_2'] || '';
  const titleEl  = document.getElementById('match-title');
  if (!titleEl) return;
  if (!homeName && !awayName) { titleEl.style.display = 'none'; document.getElementById('bar-title').hidden = true; return; }

  const comp = L['match_comp'] || '';
  const venue = L['match_venue'] || '';
  const date = L['match_date'] || '';

  // Plain text, one style throughout: the live score and team colours are on the scoreboard
  let html = '<span class="match-neutral">' + homeName + '&nbsp;&nbsp;vs&nbsp;&nbsp;' + awayName + '</span>';
  if (comp) html += '<span class="match-sep"> | </span><span class="match-neutral">' + comp + '</span>';
  if (venue) html += '<span class="match-sep"> | </span><span class="match-neutral">' + venue + '</span>';
  if (date) html += '<span class="match-sep"> | </span><span class="match-neutral">' + date + '</span>';

  titleEl.innerHTML = html;
  titleEl.style.display = 'none';
  document.getElementById('bar-name').textContent = homeName + ' vs ' + awayName;     // page header title
  document.getElementById('bar-sub').textContent = [comp, venue, date].filter(Boolean).join('  ·  ');
})();

colorPick1.addEventListener('input', () => { D.colors['1'] = colorPick1.value; _sync3DColors(); document.dispatchEvent(new Event('kitchange')); render(currentFi); });
colorPick2.addEventListener('input', () => { D.colors['2'] = colorPick2.value; _sync3DColors(); document.dispatchEvent(new Event('kitchange')); render(currentFi); });

// ── Tails toggle ─────────────────────────────────────────────────────────────
const btnTails    = document.getElementById('btn-tails');
const tailLenWrap = document.getElementById('tail-length-wrap');
const tailLenInp  = document.getElementById('tail-length');

btnTails.addEventListener('click', () => {
  showTails = !showTails;
  tailLenWrap.style.display = showTails ? 'flex' : 'none';
  btnTails.classList.toggle('btn-primary',   showTails);
  btnTails.classList.toggle('btn-secondary', !showTails);
  render(currentFi);
});

tailLenInp.addEventListener('change', () => {
  tailLength = Math.max(1, Math.min(500, parseInt(tailLenInp.value, 10) || 50));
  tailLenInp.value = tailLength;
  render(currentFi);
});

// ── Overlay text size control ────────────────────────────────────────────────
const overlayTextSizeSlider = document.getElementById('overlay-text-size-slider');
const overlayTextSizeVal = document.getElementById('overlay-text-size-val');

overlayTextSizeSlider.addEventListener('input', () => {
  overlayTextSize = parseFloat(overlayTextSizeSlider.value);
  overlayTextSizeVal.textContent = overlayTextSize.toFixed(1) + 'x';
  render(currentFi);
});

// ── In-view toggle (3-state cycle) ───────────────────────────────────────────
const btnInview = document.getElementById('btn-inview');   // segmented control: All | In view | Dim others

function _applyInViewStyle() {
  btnInview.querySelectorAll('button').forEach(s => {
    const on = Number(s.dataset.mode) === inViewMode;
    s.classList.toggle('on', on);
    s.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

const hasBvData = D.entities.some(e => e._bvSet !== null);
if (!hasBvData) {
  btnInview.style.display = 'none';
} else {
  btnInview.addEventListener('click', ev => {
    const s = ev.target.closest('button[data-mode]');
    if (!s) return;
    inViewMode = Number(s.dataset.mode);
    _applyInViewStyle();
    render(currentFi);
  });
}

// ── Events panel ─────────────────────────────────────────────────────────────
// ── Mutual-exclusion helper for the two bottom panels ────────────────────────
function _closeAllBottomPanels() {
  // Only hide body + filters — never the wrap, which contains the toggle button
  [
    { name: 'phases', body: 'phases-body',     filters: 'phases-filters' },
    { name: 'events', body: 'events-body',     filters: 'events-filters' },
    { name: 'runs',   body: 'runs-body-table', filters: 'runs-filters-row' },
  ].forEach(({name, body, filters}) => {
    const b = document.getElementById(body);
    const f = document.getElementById(filters);
    if (b) b.style.display = 'none';
    if (f) f.style.display = 'none';
    const btn = document.getElementById('btn-' + name + '-toggle');
    if (btn) btn.className = 'btn btn-secondary';
  });
}

// ── Runs table panel ─────────────────────────────────────────────────────────
(function () {
  if (!D.runs || Object.keys(D.runs).length === 0) return;

  const wrap       = document.getElementById('runs-wrap');
  const body       = document.getElementById('runs-body-table');
  const filters    = document.getElementById('runs-filters-row');
  const btnToggle  = document.getElementById('btn-runs-toggle');
  const countBadge = document.getElementById('runs-table-count');
  const tbody      = document.getElementById('runs-tbody');
  let activeRow    = null;

  const allRuns = [];
  for (const [period, rs] of Object.entries(D.runs)) {
    for (const r of rs) allRuns.push({ period: parseInt(period), ...r });
  }
  allRuns.sort((a, b) => a.period !== b.period ? a.period - b.period : a.s - b.s);

  wrap.style.display = 'block';
  countBadge.textContent = '(' + allRuns.length + ')';

  const periods  = [...new Set(allRuns.map(r => r.period))].sort((a,b) => a-b);
  const labels   = [...new Set(allRuns.map(r => r.label).filter(Boolean))].sort();
  const types    = [...new Set(allRuns.map(r => r.type).filter(Boolean))].sort();
  const teams    = [...new Set(allRuns.filter(r => r.g).map(r => r.g))].sort((a,b) => a-b);
  const players  = [...new Set(allRuns.map(r => r.player).filter(Boolean))].sort();

  const ruFltPeriod = document.getElementById('ru-flt-period');
  const ruFltLabel  = document.getElementById('ru-flt-label');
  const ruFltType   = document.getElementById('ru-flt-type');
  const ruFltTeam   = document.getElementById('ru-flt-team');
  const ruFltPlayer = document.getElementById('ru-flt-player');
  const ruFltDlb    = document.getElementById('ru-flt-dlb');
  const ruFltMlb    = document.getElementById('ru-flt-mlb');

  periods.forEach(p  => { const o = document.createElement('option'); o.value = p; o.textContent = 'Period ' + p; ruFltPeriod.appendChild(o); });
  labels.forEach(l   => { const o = document.createElement('option'); o.value = l; o.textContent = formatRunLabel(l); ruFltLabel.appendChild(o); });
  types.forEach(t    => { const o = document.createElement('option'); o.value = t; o.textContent = formatRunType(t);  ruFltType.appendChild(o); });
  teams.forEach(g    => {
    const o = document.createElement('option'); o.value = g;
    o.textContent = g === 1 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                             : (D.lineup && D.lineup['teamname_2'] || 'Away');
    ruFltTeam.appendChild(o);
  });
  players.forEach(n  => { const o = document.createElement('option'); o.value = n; o.textContent = n; ruFltPlayer.appendChild(o); });

  [ruFltPeriod, ruFltLabel, ruFltType, ruFltTeam, ruFltPlayer, ruFltDlb, ruFltMlb].forEach(s => s.addEventListener('change', renderTable));
  document.addEventListener('kitchange', () => { if (tbody.children.length) renderTable(); });   // team colours changed

  function _lineBrokenStr(v) { return v === 1 ? 'Yes' : 'No'; }  // absent = No

  function renderTable() {
    const fp  = ruFltPeriod.value;
    const fl  = ruFltLabel.value;
    const ft  = ruFltType.value;
    const fg  = ruFltTeam.value;
    const fpl = ruFltPlayer.value;
    const fdl = ruFltDlb.value;
    const fml = ruFltMlb.value;

    const filtered = allRuns.filter(r => {
      if (fp  && r.period !== parseInt(fp, 10)) return false;
      if (fl  && r.label  !== fl)              return false;
      if (ft  && r.type   !== ft)              return false;
      if (fg  && r.g      !== parseInt(fg, 10)) return false;
      if (fpl && r.player !== fpl)             return false;
      if (fdl !== '' && (fdl === '1' ? r.dlb !== 1 : r.dlb === 1)) return false;
      if (fml !== '' && (fml === '1' ? r.mlb !== 1 : r.mlb === 1)) return false;
      return true;
    });

    activeRow = null;
    tbody.innerHTML = '';
    filtered.forEach(x => tbody.appendChild(buildRow(x)));
  }

  function buildRow(r) {
    {
      const matchMin = String(Math.floor(r.s / 60) + (r.period - 1) * 45).padStart(2, '0');
      const matchSec = String(Math.floor(r.s % 60)).padStart(2, '0');
      const teamStr  = r.g === 1 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                     : r.g === 2 ? (D.lineup && D.lineup['teamname_2'] || 'Away') : '—';
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + (r.runId !== undefined ? r.runId : '—') + '</td>' +
        '<td>P' + r.period + '</td>' +
        '<td>' + matchMin + ':' + matchSec + '</td>' +
        '<td>' + formatRunLabel(r.label) + '</td>' +
        '<td>' + formatRunType(r.type)   + '</td>' +
        '<td><span class="pl">' + _teamDot(r.g) + teamStr + '</span></td>' +
        '<td>' + (r.player || '—') + '</td>' +
        '<td>' + (r.j ? _disc(r.g, r.j) : '—') + '</td>' +
        '<td>' + _lineBrokenStr(r.dlb)  + '</td>' +
        '<td>' + _lineBrokenStr(r.mlb)  + '</td>';
      tr.firstElementChild.style.cssText += ';' + _edgeBg(r.g);
      tr.addEventListener('click', () => {
        stopPlayback();
        const fi = findFrameByTime(r.period, parseInt(matchMin, 10), parseInt(matchSec, 10));
        render(fi);
        if (activeRow) activeRow.classList.remove('run-active');
        tr.classList.add('run-active');
        activeRow = tr;
      });
      return tr;
    }
  }

  btnToggle.addEventListener('click', () => {
    const isOpen = body.style.display === 'block';
    if (!isOpen) {
      _closeAllBottomPanels();
      body.style.display    = 'block';
      filters.style.display = 'flex';
      btnToggle.className   = 'btn btn-primary';
      btnToggle.innerHTML   = 'Runs (' + allRuns.length + ')';
      if (tbody.children.length === 0) renderTable();
    } else {
      body.style.display    = 'none';
      filters.style.display = 'none';
      btnToggle.className   = 'btn btn-secondary';
      btnToggle.innerHTML   = 'Runs (' + allRuns.length + ')';
    }
  });
})();

// ── Phases panel ─────────────────────────────────────────────────────────────
(function () {
  if (!D.phases || Object.keys(D.phases).length === 0) return;

  const wrap       = document.getElementById('phases-wrap');
  const body       = document.getElementById('phases-body');
  const filters    = document.getElementById('phases-filters');
  const btnToggle  = document.getElementById('btn-phases-toggle');
  const countBadge = document.getElementById('phases-count');
  const tbody      = document.getElementById('phases-tbody');
  let panelOpen    = false;
  let activeRow    = null;

  // Flatten period-keyed phases into a single sorted list
  const allPhases = [];
  for (const [period, phases] of Object.entries(D.phases)) {
    for (const ph of phases) {
      allPhases.push({ period: parseInt(period), ...ph });
    }
  }
  allPhases.sort((a, b) => a.period !== b.period ? a.period - b.period : a.s - b.s);

  wrap.style.display = 'block';
  countBadge.textContent = '(' + allPhases.length + ')';

  // Populate filter dropdowns
  const periods   = [...new Set(allPhases.map(p => p.period))].sort((a,b) => a-b);
  const types     = [...new Set(allPhases.map(p => p.l))].sort();
  const teams     = [...new Set(allPhases.filter(p => p.possG).map(p => p.possG))].sort((a,b) => a-b);

  const phFltPeriod = document.getElementById('ph-flt-period');
  const phFltType   = document.getElementById('ph-flt-type');
  const phFltTeam   = document.getElementById('ph-flt-team');
  const phFltInit   = document.getElementById('ph-flt-init');
  const phFltGoal     = document.getElementById('ph-flt-goal');
  const phFltShots    = document.getElementById('ph-flt-shots');
  const phFltOverload = document.getElementById('ph-flt-overload');

  periods.forEach(p => { const o = document.createElement('option'); o.value = p; o.textContent = 'Period ' + p; phFltPeriod.appendChild(o); });
  types.forEach(t   => { const o = document.createElement('option'); o.value = t; o.textContent = t; phFltType.appendChild(o); });
  teams.forEach(g   => {
    const o = document.createElement('option');
    o.value = g;
    o.textContent = g === 1 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                             : (D.lineup && D.lineup['teamname_2'] || 'Away');
    phFltTeam.appendChild(o);
  });
  // Initiating Player dropdown — unique non-empty names, sorted
  const initPlayers = [...new Set(allPhases.map(p => p.init).filter(Boolean))].sort();
  initPlayers.forEach(name => {
    const o = document.createElement('option'); o.value = name; o.textContent = name; phFltInit.appendChild(o);
  });

  [phFltPeriod, phFltType, phFltTeam, phFltInit, phFltGoal, phFltShots, phFltOverload].forEach(s => s.addEventListener('change', renderTable));
  document.addEventListener('kitchange', () => { if (tbody.children.length) renderTable(); });   // team colours changed

  function renderTable() {
    const fp  = phFltPeriod.value;
    const ft  = phFltType.value;
    const fg  = phFltTeam.value;
    const fi  = phFltInit.value;
    const fgl = phFltGoal.value;
    const fsh = phFltShots.value;
    const fol = phFltOverload.value;

    const filtered = allPhases.filter(ph => {
      if (fp  && ph.period !== parseInt(fp, 10)) return false;
      if (ft  && ph.l !== ft) return false;
      if (fg  && ph.possG !== parseInt(fg, 10)) return false;
      if (fi  && ph.init !== fi) return false;
      if (fgl && ph.goal  !== fgl) return false;
      if (fsh && ph.shots !== fsh) return false;
      if (fol) {
        const hasOverload = ph.ol && ph.ol.length > 0;
        if (fol === '1' && !hasOverload) return false;
        if (fol === '0' &&  hasOverload) return false;
      }
      return true;
    });

    activeRow = null;
    tbody.innerHTML = '';
    filtered.forEach(x => tbody.appendChild(buildRow(x)));
  }

  function buildRow(ph) {
    {
      const matchMin = String(Math.floor(ph.s / 60) + (ph.period - 1) * 45).padStart(2, '0');
      const matchSec = String(Math.floor(ph.s % 60)).padStart(2, '0');
      const teamStr  = ph.possG === 1 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                     : ph.possG === 2 ? (D.lineup && D.lineup['teamname_2'] || 'Away') : '—';
      const initStr  = ph.init  || '—';
      const goalStr  = ph.goal  === 'True' ? 'Yes' : ph.goal  === 'False' ? 'No' : '—';
      const shotsStr = ph.shots === 'True' ? 'Yes' : ph.shots === 'False' ? 'No' : '—';

      const tr = document.createElement('tr');
      const jerseyStr  = ph.initJ !== null && ph.initJ !== undefined ? ph.initJ : '—';
      const overloadStr = ph.ol && ph.ol.length > 0 ? 'Yes' : 'No';
      tr.innerHTML = '<td>' + (ph.phId !== undefined ? ph.phId : '—') + '</td><td>P' + ph.period + '</td><td>' + matchMin + ':' + matchSec + '</td><td>' + ph.l + '</td><td><span class="pl">' + _teamDot(ph.possG) + teamStr + '</span></td><td>' + initStr + '</td><td>' + (ph.initJ ? _disc(ph.possG, ph.initJ) : jerseyStr) + '</td><td>' + goalStr + '</td><td>' + shotsStr + '</td><td>' + overloadStr + '</td>';
      tr.firstElementChild.style.cssText += ';' + _edgeBg(ph.possG);
      tr.addEventListener('click', () => {
        stopPlayback();
        const frameIdx = findFrameByTime(ph.period, parseInt(matchMin, 10), parseInt(matchSec, 10));
        render(frameIdx);
        if (activeRow) activeRow.classList.remove('ph-active');
        tr.classList.add('ph-active');
        activeRow = tr;
      });
      return tr;
    }
  }

  btnToggle.addEventListener('click', () => {
    const isOpen = body.style.display === 'block';
    if (!isOpen) {
      _closeAllBottomPanels();
      body.style.display    = 'block';
      filters.style.display = 'flex';
      btnToggle.className   = 'btn btn-primary';
      btnToggle.innerHTML   = 'Phases (' + allPhases.length + ')';
      if (tbody.children.length === 0) renderTable();
    } else {
      body.style.display    = 'none';
      filters.style.display = 'none';
      btnToggle.className   = 'btn btn-secondary';
      btnToggle.innerHTML   = 'Phases (' + allPhases.length + ')';
    }
  });
})();

let _exportClips = null;        // set by the export code below: (clips, format, onStatus) => Promise
// ── Events panel ─────────────────────────────────────────────────────────────
(function () {
  if (!D.events || D.events.length === 0) return;

  const wrap       = document.getElementById('events-wrap');
  const body       = document.getElementById('events-body');
  const filters    = document.getElementById('events-filters');
  const btnToggle  = document.getElementById('btn-events-toggle');
  const countBadge = document.getElementById('events-count');
  const tbody      = document.getElementById('events-tbody');
  let panelOpen    = false;
  let activeRow    = null;
  const selected   = new Set();      // ticked events (D.events objects), kept across filtering
  let shown        = [];

  wrap.style.display = 'block';
  countBadge.textContent = '(' + D.events.length + ')';

  // Populate filter dropdowns
  const periods = [...new Set(D.events.map(e => e.p))].sort((a,b) => a-b);
  const types   = [...new Set(D.events.map(e => e.t))].sort();
  const teams   = [...new Set(D.events.filter(e => e.ti !== null).map(e => e.ti))].sort((a,b) => a-b);
  const players = [...new Set(
    D.events.filter(e => e.jn !== null).map(e => e.g + ':' + e.jn)
  )].sort((a,b) => {
    const [ag, aj] = a.split(':').map(Number);
    const [bg, bj] = b.split(':').map(Number);
    return ag !== bg ? ag - bg : aj - bj;
  });
  const qualifiersMap = {}; // id -> name
  D.events.forEach(e => {
    if (e.quals && Array.isArray(e.quals)) {
      e.quals.forEach(q => {
        if (q.id && q.name) qualifiersMap[q.id] = q.name;
      });
    }
  });
  const qualifiers = Object.entries(qualifiersMap)
    .map(([id, name]) => ({ id: parseInt(id), name: name }))
    .sort((a,b) => a.id - b.id);

  const fltPeriod = document.getElementById('flt-period');
  const fltType   = document.getElementById('flt-type');
  const fltTeam   = document.getElementById('flt-team');
  const fltPlayer = document.getElementById('flt-player');
  const fltQualifier = document.getElementById('flt-qualifier');
  const fltEid = document.getElementById('flt-eid');
  const fltName = document.getElementById('flt-name');

  periods.forEach(p => { const o = document.createElement('option'); o.value = p; o.textContent = 'Period ' + p; fltPeriod.appendChild(o); });
  types.forEach(t   => { const o = document.createElement('option'); o.value = t; o.textContent = t; fltType.appendChild(o); });
  teams.forEach(ti  => {
    const o = document.createElement('option');
    o.value = ti;
    o.textContent = ti === 0 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                              : (D.lineup && D.lineup['teamname_2'] || 'Away');
    fltTeam.appendChild(o);
  });
  players.forEach(pk => {
    const parts = pk.split(':');
    const o = document.createElement('option');
    const team = parts[0] === '1' ? (D.lineup && D.lineup['teamname_1'] || 'Home')
               : parts[0] === '2' ? (D.lineup && D.lineup['teamname_2'] || 'Away') : 'T' + parts[0];
    const name = D.lineup && D.lineup[pk];   // same lookup the table's Player column uses
    o.value = pk; o.textContent = team + ' #' + parts[1] + (name ? ' ' + name : ''); fltPlayer.appendChild(o);
  });
  qualifiers.forEach(q => {
    const o = document.createElement('option');
    o.value = q.id; o.textContent = q.name + ' (' + q.id + ')'; fltQualifier.appendChild(o);
  });

  [fltPeriod, fltType, fltTeam, fltPlayer, fltQualifier].forEach(s => s.addEventListener('change', renderTable));
  fltEid.addEventListener('input', renderTable);                      // search as you type
  fltName.addEventListener('input', renderTable);
  document.addEventListener('kitchange', () => { if (tbody.children.length) renderTable(); });   // team colours changed

  const _normName = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const _nameCache = new Map();
  function _nameOf(e) {
    if (e.jn === null || e.jn === undefined) return '';
    const k = e.g + ':' + e.jn;
    let v = _nameCache.get(k);
    if (v === undefined) { v = _normName(D.lineup && D.lineup[k]); _nameCache.set(k, v); }
    return v;
  }

  // ── Saved filters: name the current filter settings and bring them back later (kept in this browser only) ──
  const FKEY = 'opta-saved-filters';
  const fsSel = document.getElementById('flt-saved'), fsSave = document.getElementById('btn-flt-save'), fsDel = document.getElementById('btn-flt-del'),
        fsClear = document.getElementById('btn-flt-clear'), fsBox = document.getElementById('flt-save-box'), fsName = document.getElementById('flt-save-name'),
        fsOk = document.getElementById('btn-flt-save-ok');
  const readSaved = () => { try { const v = JSON.parse(localStorage.getItem(FKEY) || '[]'); return Array.isArray(v) ? v.filter(x => x && typeof x.name === 'string' && x.f) : []; } catch (e) { return []; } };
  const writeSaved = (arr) => { try { localStorage.setItem(FKEY, JSON.stringify(arr.slice(0, 40))); } catch (e) { /* storage unavailable */ } };
  const currentFilter = () => ({ period: fltPeriod.value, type: fltType.value, team: fltTeam.value, player: fltPlayer.value, qual: fltQualifier.value, eid: fltEid.value.trim(), name: fltName.value.trim() });
  const hasFilter = () => Object.values(currentFilter()).some(Boolean);
  function applyFilter(f) {                      // a saved value that this match does not have (another player, say) is left blank
    const set = (sel, v) => { sel.value = v || ''; if (sel.value !== (v || '')) sel.value = ''; };
    set(fltPeriod, f.period); set(fltType, f.type); set(fltTeam, f.team); set(fltPlayer, f.player); set(fltQualifier, f.qual);
    fltEid.value = f.eid || ''; fltName.value = f.name || '';
    renderTable();
  }
  function fillSaved(selectName) {
    const arr = readSaved();
    fsSel.replaceChildren(new Option('Saved filters' + (arr.length ? ' (' + arr.length + ')' : ''), ''));
    arr.forEach(x => fsSel.appendChild(new Option(x.name, x.name)));
    fsSel.value = selectName && arr.some(x => x.name === selectName) ? selectName : '';
    fsDel.disabled = !fsSel.value; fsSel.hidden = !arr.length; fsDel.hidden = !arr.length;
  }
  fsSel.addEventListener('change', () => {
    const x = readSaved().find(y => y.name === fsSel.value);
    fsDel.disabled = !x; if (x) applyFilter(x.f);
  });
  fsSave.addEventListener('click', () => { fsBox.hidden = !fsBox.hidden; if (!fsBox.hidden) { fsName.value = ''; fsName.focus(); } });
  const doSave = () => {
    const nm = fsName.value.trim().slice(0, 30); if (!nm || !hasFilter()) { fsName.focus(); return; }
    const arr = readSaved().filter(x => x.name !== nm); arr.push({ name: nm, f: currentFilter() }); writeSaved(arr);
    fsBox.hidden = true; fillSaved(nm);
  };
  fsOk.addEventListener('click', doSave);
  fsName.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } else if (e.key === 'Escape') { fsBox.hidden = true; fsSave.focus(); } });
  fsDel.addEventListener('click', () => { if (!fsSel.value) return; writeSaved(readSaved().filter(x => x.name !== fsSel.value)); fillSaved(''); });
  fsClear.addEventListener('click', () => { applyFilter({}); fsSel.value = ''; fsDel.disabled = true; });
  fillSaved('');

  function renderTable() {
    const fp  = fltPeriod.value;
    const ft  = fltType.value;
    const fg  = fltTeam.value;
    const fpl = fltPlayer.value;
    const fq  = fltQualifier.value;
    const fe  = fltEid.value.trim();
    const fn  = _normName(fltName.value);

    const filtered = D.events.filter(e => {
      if (fp  && e.p !== parseInt(fp,  10)) return false;
      if (ft  && e.t !== ft)                return false;
      if (fg  && e.ti !== parseInt(fg,  10)) return false;
      if (fe  && !String(e.eid ?? '').includes(fe)) return false;   // Event ID contains what was typed
      if (fn  && !_nameOf(e).includes(fn)) return false;           // player name contains what was typed (any case or accent)
      if (fpl) {
        const parts = fpl.split(':').map(Number);
        if (e.g !== parts[0] || e.jn !== parts[1]) return false;
      }
      if (fq) {
        const fqId = parseInt(fq, 10);
        if (!e.quals || !e.quals.some(q => q.id === fqId)) return false;
      }
      return true;
    });

    activeRow = null;
    shown = filtered;
    syncSelection();
    tbody.innerHTML = '';
    filtered.forEach(x => tbody.appendChild(buildRow(x)));
  }

  function buildRow(ev) {
    {
      const pStart  = D.periodStartTimes[String(ev.p)] || 0;
      const relSec  = Math.max(0, D.meta.time[ev.fi] - pStart);
      const mm      = String(Math.floor(relSec / 60)).padStart(2, '0');
      const ss      = String(Math.floor(relSec % 60)).padStart(2, '0');
      const teamStr   = ev.ti === 0 ? (D.lineup && D.lineup['teamname_1'] || 'Home')
                      : ev.ti === 1 ? (D.lineup && D.lineup['teamname_2'] || 'Away') : '—';
      const playerStr = ev.jn !== null && ev.jn !== undefined
        ? (D.lineup && D.lineup[ev.g + ':' + ev.jn] || '#' + ev.jn)
        : '—';
      const qualifiersStr = (ev.quals && ev.quals.length > 0) ? ev.quals.map(q => q.name).join(', ') : '—';

      const tr = document.createElement('tr');
      const eventIdStr = ev.eid !== null && ev.eid !== undefined ? ev.eid : '—';
      const evJerseyStr = ev.jn !== null && ev.jn !== undefined ? ev.jn : '—';
      tr.innerHTML = '<td class="ev-sel"><input type="checkbox" aria-label="Select event for clip export"' + (selected.has(ev) ? ' checked' : '') + '></td><td>P' + ev.p + '</td><td>' + mm + ':' + ss + '</td><td class="ev-cell"><img class="ev-ic" alt="" src="' + eventIconURL(ev) + '">' + ev.t + '</td><td>' + eventIdStr + '</td><td>' + (ev.ti !== null && ev.ti !== undefined ? '<span class="pl">' + _teamDot(ev.g) + teamStr + '</span>' : teamStr) + '</td><td>' + playerStr + '</td><td>' + (ev.ti !== null && ev.ti !== undefined && ev.jn !== null && ev.jn !== undefined ? _disc(ev.g, ev.jn) : evJerseyStr) + '</td><td title="' + _esc(qualifiersStr) + '">' + _esc(qualifiersStr) + '</td>';
      if (ev.ti !== null && ev.ti !== undefined) tr.firstElementChild.style.cssText += ';' + _edgeBg(ev.g);
      const cb = tr.querySelector('input');
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => { if (cb.checked) selected.add(ev); else selected.delete(ev); syncSelection(); });
      tr.addEventListener('click', () => {
        stopPlayback();
        render(ev.fi);
        if (activeRow) activeRow.classList.remove('ev-active');
        tr.classList.add('ev-active');
        activeRow = tr;
      });
      return tr;
    }
  }

  // ── Clips from events: tick events, export one clip each (one second before the event) ──
  const selAll = document.getElementById('ev-sel-all'), selN = document.getElementById('ev-clips-n');
  const btnClips = document.getElementById('btn-ev-clips'), clipStatus = document.getElementById('ev-clips-status');
  function syncSelection() {
    selN.textContent = selected.size + ' selected';
    btnClips.disabled = selected.size === 0 || !_exportClips;
    const n = shown.filter(e => selected.has(e)).length;
    selAll.checked = shown.length > 0 && n === shown.length;
    selAll.indeterminate = n > 0 && n < shown.length;
  }
  selAll.addEventListener('change', () => {
    for (const e of shown) { if (selAll.checked) selected.add(e); else selected.delete(e); }
    for (const cb of tbody.querySelectorAll('input[type=checkbox]')) cb.checked = selAll.checked;
    syncSelection();
  });
  btnClips.addEventListener('click', async () => {
    if (!_exportClips || !selected.size || btnClips.disabled) return;
    const len = parseInt(document.getElementById('ev-clip-len').value, 10) || 10;
    const clips = [...selected].sort((a, b) => a.fi - b.fi).map((ev, i) => {
      const startFi = _oneSecondBefore(ev.fi);
      let endFi = Math.min(TOTAL_FRAMES - 1, startFi + len * BASE_FPS);
      while (endFi > startFi && D.meta.period[endFi] !== D.meta.period[startFi]) endFi--;   // never run into the next period
      const rel = Math.max(0, D.meta.time[ev.fi] - (D.periodStartTimes[String(ev.p)] || 0));
      const tm = String(Math.floor(rel / 60)).padStart(2, '0') + 'm' + String(Math.floor(rel % 60)).padStart(2, '0') + 's';
      const nm = String(ev.t).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
      return { startFi, endFi, name: 'clip' + String(i + 1).padStart(2, '0') + '_P' + ev.p + '_' + tm + '_' + nm + (ev.eid != null ? '_' + String(ev.eid).replace(/\D/g, '') : '') };
    }).filter(c => c.endFi > c.startFi);
    if (!clips.length) { clipStatus.textContent = 'Nothing to export.'; return; }
    btnClips.disabled = true;
    try { await _exportClips(clips, m => { clipStatus.textContent = m; }, clipStatus); }
    catch (err) { clipStatus.textContent = 'Export failed: ' + (err && err.message || err); }
    syncSelection();
  });
  syncSelection();

  btnToggle.addEventListener('click', () => {
    const isOpen = body.style.display === 'block';
    if (!isOpen) {
      _closeAllBottomPanels();
      body.style.display    = 'block';
      filters.style.display = 'flex';
      btnToggle.className   = 'btn btn-primary';
      btnToggle.innerHTML   = 'Events (' + D.events.length + ')';
      if (tbody.children.length === 0) renderTable();
    } else {
      body.style.display    = 'none';
      filters.style.display = 'none';
      btnToggle.className   = 'btn btn-secondary';
      btnToggle.innerHTML   = 'Events (' + D.events.length + ')';
    }
  });
})();

// ─────────────────────────────────────────────────────────────────────────────
//  Video Export
// ─────────────────────────────────────────────────────────────────────────────
(function () {
  const statusEl  = document.getElementById('gif-status');
  const barWrap   = document.getElementById('gif-progress-bar-wrap');
  const bar       = document.getElementById('gif-progress-bar');
  const btnVid    = document.getElementById('btn-gen-vid');
  const btnSync   = document.getElementById('btn-gif-sync');

  function setStatus(msg) { if (statusEl) statusEl.textContent = msg; }

  // Hands a finished file to the browser. Some browsers (Firefox in particular) can silently ignore a download
  // that is started from code long after the click that began the export, so a "Save" link is always shown
  // as well; clicking it is a user action and always works. The file URL is kept until the next export.
  let lastUrl = null;
  function offerDownload(blob, filename, message, target) {
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    const url = lastUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);          // automatic attempt
    const out = target || statusEl;
    if (!out) return;
    const link = document.createElement('a');
    link.href = url; link.download = filename; link.textContent = 'Save ' + filename;
    link.style.cssText = 'color:#FAA51A;text-decoration:underline;margin-left:8px';
    out.textContent = message + ' If nothing was saved, click: ';
    out.appendChild(link);
  }
  function setProgress(p) {
    if (!barWrap || !bar) return;
    barWrap.style.display = p > 0 && p < 1 ? 'block' : 'none';
    bar.style.width = Math.round(p * 100) + '%';
  }

  if (!btnVid) return;

  // Mark user-edited when any time field changes; ↺ button resets and resyncs
  ['gif-period','gif-start-min','gif-start-sec','gif-end-min','gif-end-sec'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => { _gifTimeUserEdited = true; });
  });
  if (btnSync) {
    btnSync.addEventListener('click', () => {
      _gifTimeUserEdited = false;
      _syncGifTimes();
    });
  }

  // Helper: read current time inputs
  function readTimes() {
    const period    = parseInt(document.getElementById('gif-period').value,    10) || 1;
    const startMin  = parseInt(document.getElementById('gif-start-min').value,  10) || 0;
    const startSec  = parseInt(document.getElementById('gif-start-sec').value,  10) || 0;
    const endMin    = parseInt(document.getElementById('gif-end-min').value,    10) || 0;
    const endSec    = parseInt(document.getElementById('gif-end-sec').value,    10) || 5;
    const fps       = parseInt(document.getElementById('gif-fps').value,        10) || 10;
    const speedMult = parseFloat(document.getElementById('vid-speed').value)        || 1;
    return { period, startMin, startSec, endMin, endSec, fps, speedMult };
  }

  // ── Video (WebM via MediaRecorder) ─────────────────────────────────────────
  if (btnVid) {
    btnVid.addEventListener('click', () => {
      if (!window.MediaRecorder) { setStatus('MediaRecorder not supported in this browser.'); return; }
      const { period, startMin, startSec, endMin, endSec, fps, speedMult } = readTimes();
      const startFi = findFrameByTime(period, startMin, startSec);
      const endFi   = findFrameByTime(period, endMin,   endSec);
      if (endFi <= startFi) { setStatus('End time must be after start.'); return; }

      const mimeType = ['video/webm;codecs=vp9', 'video/webm', 'video/mp4']
        .find(t => MediaRecorder.isTypeSupported(t)) || 'video/webm';

      // Crop to pitch area — no black letterbox bars in the saved video.
      // captureStream(fps) drives timestamps from the wall clock so the encoder
      // produces a correctly-timed video; requestFrame() hints encourage capture
      // immediately after each render rather than between renders.
      btnVid.disabled = true;   // export mode: footer bar reserved, so size the canvas and lay out before measuring the crop
      resizeCanvas();
      const pr = pitchRect();
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width  = pr.w;
      cropCanvas.height = pr.h;
      const cropCtx  = cropCanvas.getContext('2d');
      const stream   = cropCanvas.captureStream(fps);
      const track    = stream.getVideoTracks()[0];
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks   = [];
      recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = () => {
        const ext  = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
        const blob = new Blob(chunks, { type: mimeType });
        offerDownload(blob, 'animation_P' + period + '_' + startMin + 'm' + startSec + 's_' + speedMult + 'x.' + ext,
          'Done! Video ready (' + mimeType.split(';')[0] + ', ' + speedMult + '×, ' + pr.w + '×' + pr.h + ').');
        setProgress(0);
        btnVid.disabled = false;
        resizeCanvas();
      };

      // speedMult compresses the clip: at 3× a 30s clip becomes a 10s video
      const step  = Math.max(1, Math.round(BASE_FPS / fps * speedMult));
      const delay = Math.round(1000 / fps);
      const frames = [];
      for (let fi = startFi; fi <= endFi; fi += step) frames.push(fi);
      const total = frames.length;

      // Pre-seed the crop canvas with the first frame before recorder.start()
      // so the stream is never empty when recording begins.
      stopPlayback();
      render(frames[0]);
      cropCtx.drawImage(canvas, pr.x * DPR, pr.y * DPR, pr.w * DPR, pr.h * DPR, 0, 0, pr.w, pr.h);
      if (track.requestFrame) track.requestFrame();

      recorder.start();
      btnVid.disabled = true;
      setStatus('Recording frame 1 / ' + total + '…');
      setProgress(0);

      let idx = 0;
      function recNext() {
        if (idx >= frames.length) {
          // Extra delay before stop so the last requestFrame has time to flush
          setTimeout(() => recorder.stop(), delay * 4);
          return;
        }
        stopPlayback();
        render(frames[idx]);
        cropCtx.drawImage(canvas, pr.x * DPR, pr.y * DPR, pr.w * DPR, pr.h * DPR, 0, 0, pr.w, pr.h);
        // Push this canvas state as a video frame — synchronises capture with render
        if (track.requestFrame) track.requestFrame();
        setStatus('Recording frame ' + (idx + 1) + ' / ' + total);
        setProgress((idx + 1) / total);
        idx++;
        setTimeout(recNext, delay);
      }
      recNext();
    });
  }

  // ── Batch export for "Clips from events": one video per clip, bundled in a single .zip ──
  const _crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const _crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = _crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function _zipStore(files) {                                         // files: [{name, data: Uint8Array}] -> Blob (no compression: video is already compressed)
    const enc = new TextEncoder(), parts = [], central = []; let off = 0;
    for (const f of files) {
      const nm = enc.encode(f.name), crc = _crc32(f.data), sz = f.data.length;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, sz, true); lh.setUint32(22, sz, true); lh.setUint16(26, nm.length, true);
      parts.push(lh.buffer, nm, f.data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, sz, true); ch.setUint32(24, sz, true); ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
      central.push(ch.buffer, nm);
      off += 30 + nm.length + sz;
    }
    const csz = central.reduce((a, b) => a + b.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, csz, true); end.setUint32(16, off, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }
  const _tick = () => new Promise(r => setTimeout(r, 0));
  const _u8 = async blob => new Uint8Array(await blob.arrayBuffer());

  _exportClips = async (clips, say, target) => {
    const { fps, speedMult } = readTimes();
    if (!window.MediaRecorder) throw new Error('Video recording is not supported in this browser.');
    const step = Math.max(1, Math.round(BASE_FPS / fps * speedMult)), delay = Math.round(1000 / fps);
    btnVid.disabled = true;     // export layout (header/footer bars), as for a single clip
    stopPlayback(); resizeCanvas();
    const pr = pitchRect();
    const W = pr.w, H = pr.h;
    const tmp = document.createElement('canvas'); tmp.width = W; tmp.height = H;
    const tctx = tmp.getContext('2d');
    const blit = () => { tctx.clearRect(0, 0, W, H); tctx.drawImage(canvas, pr.x * DPR, pr.y * DPR, pr.w * DPR, pr.h * DPR, 0, 0, W, H); };
    const mime = ['video/webm;codecs=vp9', 'video/webm', 'video/mp4'].find(t => MediaRecorder.isTypeSupported(t)) || 'video/webm';
    const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
    const files = [], back = currentFi;
    try {
      for (let c = 0; c < clips.length; c++) {
        const clip = clips[c], frames = [];
        for (let fi = clip.startFi; fi <= clip.endFi; fi += step) frames.push(fi);
        const tag = 'Clip ' + (c + 1) + ' / ' + clips.length + ': ';
        let blob;
        const stream = tmp.captureStream(fps), track = stream.getVideoTracks()[0];
        const rec = new MediaRecorder(stream, { mimeType: mime }), chunks = [];
        rec.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
        const done = new Promise(res => { rec.onstop = res; });
        render(frames[0]); blit(); if (track.requestFrame) track.requestFrame();
        rec.start();
        for (let i = 0; i < frames.length; i++) {
          render(frames[i]); blit(); if (track.requestFrame) track.requestFrame();
          say(tag + 'recording ' + (i + 1) + ' / ' + frames.length);
          await new Promise(r => setTimeout(r, delay));
        }
        await new Promise(r => setTimeout(r, delay * 4));
        rec.stop(); await done;
        blob = new Blob(chunks, { type: mime });
        files.push({ name: clip.name + '.' + ext, data: await _u8(blob), blob });
      }
    } finally {
      btnVid.disabled = false;
      resizeCanvas(); render(back);
    }
    if (files.length === 1) offerDownload(files[0].blob, files[0].name, 'Done! 1 clip exported.', target);
    else offerDownload(_zipStore(files), 'event_clips_' + files.length + '.zip', 'Done! ' + files.length + ' clips in one zip.', target);
  };

  // Initialise inputs to the current playback position on load
  _syncGifTimes();
})();

resizeCanvas();
// Canvas text needs the faces loaded before it can use them: load them, then redraw once.
if (document.fonts && document.fonts.load) {
  Promise.all(['300 16px "Roboto"', '400 16px "Roboto"', '700 16px "Roboto"'].map(f => document.fonts.load(f).catch(() => [])))
    .then(() => render(currentFi));
}

// ── Auto-fit the host iframe to the content ──────────────────────────────────
// Opening overlays / tables grows the page; resize the frame so nothing is cut off.
// Falls back to the fixed height (with internal scrolling) if the frame is not reachable.
(function () {
  const app = document.getElementById('app');
  const frame = window.frameElement;
  if (!app || !frame || !window.ResizeObserver) return;
  const MIN_H = 700;
  let last = 0;
  function fit() {
    const h = Math.max(MIN_H, Math.ceil(app.getBoundingClientRect().height) + 8);
    if (h === last) return;
    last = h;
    try { frame.style.height = h + 'px'; frame.setAttribute('height', h); } catch (e) { /* cross-origin: keep fixed height */ }
  }
  new ResizeObserver(fit).observe(app);
  fit();
})();


// ── Export dialog: the export controls open as a dialog from the "Export clip" button ──
(function () {
  const dlg = document.getElementById('gif-panel'), backdrop = document.getElementById('export-backdrop');
  const openBtn = document.getElementById('btn-export-open'), closeBtn = document.getElementById('btn-export-close');
  const setOpen = on => {
    document.body.classList.toggle('export-open', on);
    backdrop.hidden = !on;
    if (on) closeBtn.focus(); else openBtn.focus();
  };
  openBtn.addEventListener('click', () => setOpen(true));
  closeBtn.addEventListener('click', () => setOpen(false));
  backdrop.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('export-open')) setOpen(false); });
})();


// ── Appearance drop-down (team colours, source styling, overlay text size) ──
(function () {
  const btn = document.getElementById('btn-appearance'), box = document.getElementById('appearance-drop');
  btn.addEventListener('click', () => {
    box.hidden = !box.hidden;
    btn.setAttribute('aria-expanded', String(!box.hidden));
    btn.classList.toggle('open', !box.hidden);
  });
})();


// ── Tabs: Events / Phases / Runs share one dock, one open at a time ──
(function () {
  const bar = document.getElementById('dock-tabs');
  let first = null;
  for (const [wrapId, btnId] of [['events-wrap', 'btn-events-toggle'], ['phases-wrap', 'btn-phases-toggle'], ['runs-wrap', 'btn-runs-toggle']]) {
    const wrap = document.getElementById(wrapId), btn = document.getElementById(btnId);
    if (!wrap || !btn || wrap.style.display !== 'block') continue;
    btn.setAttribute('role', 'tab');
    bar.appendChild(btn);
    if (!first) first = btn;
  }
  if (first) first.click();            // the first table opens by default
})();
