// uPlot wrapper: theme-aware (reads CSS custom properties), responsive, with a
// floating tooltip. Charts are rebuilt automatically when the theme/accent changes.
import { h, s } from './dom.js';
import * as prefs from './prefs.js';
import { fmtNumber, fmtShort } from './units.js';

const live = new Set();

export function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  const series = [];
  for (let i = 1; i <= 8; i++) series.push(v('--series-' + i) || '#6ea8ff');
  return {
    bg: v('--bg'),
    surface: v('--surface'),
    text: v('--text'),
    muted: v('--text-muted'),
    faint: v('--text-faint'),
    grid: v('--chart-grid'),
    axis: v('--chart-axis'),
    accent: v('--accent'),
    danger: v('--danger'),
    warn: v('--warn'),
    font: cs.getPropertyValue('--font-sans').trim() || 'system-ui, sans-serif',
    series,
  };
}

/** '#rrggbb' + alpha -> 'rgba(...)'. Passes non-hex colours through. */
export function alpha(color, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// Theme / accent / units changes → rebuild every live chart.
prefs.onChange((patch) => {
  if ('theme' in patch || 'accent' in patch) {
    // Wait a frame so the new custom properties are computed.
    requestAnimationFrame(() => { for (const c of live) c.rebuild(); });
  }
});

/**
 * createChart(container, cfg)
 * cfg = {
 *   height, data: [ts[], ...series[]],
 *   series: [{ label, color, scale='y', digits=1, unit='', width=2, fill=true, band:false, show=true }],
 *   bands: [[upperIdx, lowerIdx]]   (1-based series indices, as in uPlot)
 *   axes:  [{ scale:'y', unit:'', digits, side:'left'|'right' }]
 *   scales: { y: {range?}, ... }
 *   xRange: [from, to]  (unix s) — pins the time axis to the requested range, so
 *                        sparse data (e.g. a fresh sensor) isn't auto-ranged oddly.
 *                        Drag-zoom still works; double-click returns to xRange.
 * }
 */
export function createChart(container, cfg) {
  const host = h('div.chart-host');
  const tip = h('div.chart-tip', { role: 'presentation' });
  container.append(host);

  let u = null;
  let current = cfg;
  let lastWidth = 0;
  let zoomed = false; // true while the user has drag-zoomed into the x axis

  function build() {
    const UPlot = window.uPlot;
    if (!UPlot) { host.textContent = 'Chart library failed to load.'; return; }
    const t = themeColors();
    const font = `12px ${t.font}`;
    const width = Math.max(200, container.clientWidth || 600);
    lastWidth = width;

    const axisBase = {
      stroke: t.axis,
      font,
      grid: { stroke: t.grid, width: 1 },
      ticks: { show: false },
      gap: 6,
    };

    const axes = [
      { ...axisBase, grid: { show: false }, space: 70 },
      ...(current.axes || [{ scale: 'y' }]).map((a) => ({
        ...axisBase,
        scale: a.scale || 'y',
        side: a.side === 'right' ? 1 : 3,
        grid: a.side === 'right' ? { show: false } : axisBase.grid,
        size: a.size || 52,
        space: 32,
        values: (_u, splits) => splits.map((v) => (v == null ? '' : fmtNumber(v, a.digits ?? 1) + (a.unit ? ' ' + a.unit : ''))),
      })),
    ];

    const hasBands = (current.bands || []).length > 0;
    const series = [
      {},
      ...current.series.map((sr) => {
        const color = sr.color || t.accent;
        if (sr.band) {
          return { label: sr.label, scale: sr.scale || 'y', stroke: alpha(color, 0.0), width: 0, points: { show: false }, show: sr.show !== false };
        }
        const one = current.series.filter((x) => !x.band).length === 1;
        return {
          label: sr.label,
          scale: sr.scale || 'y',
          stroke: color,
          width: sr.width ?? (one ? 2 : 1.75),
          show: sr.show !== false,
          spanGaps: !!sr.spanGaps,
          pxAlign: 0,
          dash: sr.dash,
          fill: sr.fill === false || hasBands || !one ? undefined : (uu) => {
            const top = uu.bbox.top;
            const g = uu.ctx.createLinearGradient(0, top, 0, top + uu.bbox.height);
            g.addColorStop(0, alpha(color, 0.22));
            g.addColorStop(1, alpha(color, 0));
            return g;
          },
        };
      }),
    ];

    const bands = (current.bands || []).map(([hi, lo]) => ({
      series: [hi, lo],
      fill: alpha(current.series[hi - 1]?.color || t.accent, 0.16),
    }));

    const opts = {
      width,
      height: current.height || 220,
      padding: [12, 18, 0, 0],
      legend: { show: false },
      cursor: {
        points: {
          size: 9,
          width: 2,
          fill: t.surface,
          stroke: (uu, i) => uu.series[i].stroke?.() || t.accent,
        },
        drag: { x: true, y: false, setScale: true },
        focus: { prox: 24 },
      },
      focus: { alpha: 0.35 },
      select: { show: true },
      scales: {
        x: {
          time: true,
          range: (_u, mn, mx) => (current.xRange && !zoomed ? current.xRange : [mn, mx]),
        },
        ...(current.scales || {}),
      },
      axes,
      series,
      bands,
      plugins: [tooltipPlugin(tip, current)],
      hooks: {
        setSelect: [(uu) => { if (uu.select.width > 0) zoomed = true; }],
      },
    };

    if (u) u.destroy();
    host.textContent = '';
    u = new UPlot(opts, current.data, host);
    u.over.append(tip);
    // uPlot's own dblclick resets to the data extent; snap back to xRange instead.
    u.over.addEventListener('dblclick', () => {
      zoomed = false;
      if (current.xRange) u.setScale('x', { min: current.xRange[0], max: current.xRange[1] });
    });
  }

  const ro = new ResizeObserver(() => {
    const w = container.clientWidth;
    if (u && w && Math.abs(w - lastWidth) > 1) {
      lastWidth = w;
      u.setSize({ width: w, height: current.height || 220 });
    }
  });
  ro.observe(container);

  const handle = {
    get u() { return u; },
    setData(data, xRange) {
      current = { ...current, data, ...(xRange ? { xRange } : {}) };
      zoomed = false;
      if (u) u.setData(data); else build();
    },
    update(cfg2) { current = { ...current, ...cfg2 }; build(); },
    rebuild: build,
    setSeriesShown(i, show) { if (u) u.setSeries(i, { show }); current.series[i - 1].show = show; },
    destroy() { ro.disconnect(); if (u) u.destroy(); u = null; live.delete(handle); host.remove(); },
  };
  live.add(handle);
  build();
  return handle;
}

function tooltipPlugin(tip, cfg) {
  return {
    hooks: {
      setCursor: (u) => {
        const { left, top, idx } = u.cursor;
        if (idx == null || left < 0) { tip.classList.remove('show'); return; }
        const ts = u.data[0][idx];
        const rows = [];
        cfg.series.forEach((sr, i) => {
          if (sr.band || !u.series[i + 1].show) return;
          const v = u.data[i + 1][idx];
          let extra = null;
          if (sr.minIdx && sr.maxIdx) {
            const lo = u.data[sr.minIdx][idx];
            const hi = u.data[sr.maxIdx][idx];
            if (lo != null && hi != null) extra = `${fmtNumber(lo, sr.digits ?? 1)} – ${fmtNumber(hi, sr.digits ?? 1)}`;
          }
          rows.push(h('div.tip-row',
            h('span.tip-dot', { style: { background: u.series[i + 1].stroke() } }),
            h('span.tip-label', { text: sr.label }),
            h('span.tip-val', { text: v == null ? '–' : fmtNumber(v, sr.digits ?? 1) + (sr.unit ? ' ' + sr.unit : '') }),
            extra ? h('span.tip-range', { text: extra }) : null,
          ));
        });
        if (!rows.length) { tip.classList.remove('show'); return; }
        tip.replaceChildren(h('div.tip-time', { text: fmtShort(ts) }), ...rows);
        tip.classList.add('show');
        const ow = u.over.clientWidth;
        const tw = tip.offsetWidth;
        const th = tip.offsetHeight;
        let x = left + 14;
        if (x + tw > ow) x = left - tw - 14;
        let y = Math.max(0, Math.min(top - th / 2, u.over.clientHeight - th));
        if (!Number.isFinite(y)) y = 0;
        tip.style.transform = `translate(${Math.max(0, x)}px, ${y}px)`;
      },
    },
  };
}

/* ---------------------------------------------------------------- sparkline */

/**
 * Lightweight SVG sparkline (no uPlot instance per card).
 * Returns { el, set(ts[], vals[], color) }.
 */
/* ---------- smoothing / axis helpers ---------- */

// Smoothing levels → centred moving-average window, in samples of the series' own
// resolution (raw: ~1 sample/min, so light ≈ 5 min; hourly: light ≈ 5 h).
export const SMOOTHING = { off: 0, light: 5, medium: 15, strong: 45 };

/**
 * Centred, time-aware moving average. Only neighbours within ±(window/2 × typical step)
 * seconds are averaged, so data gaps aren't bridged. Nulls stay null (gaps stay gaps).
 */
export function smooth(ts, vals, level) {
  const w = SMOOTHING[level] || 0;
  if (w < 2 || !vals || vals.length < 3) return vals;
  const steps = [];
  for (let i = 1; i < ts.length && steps.length < 500; i++) if (vals[i] != null && vals[i - 1] != null) steps.push(ts[i] - ts[i - 1]);
  if (!steps.length) return vals;
  steps.sort((a, b) => a - b);
  const half = (steps[steps.length >> 1] * w) / 2;
  const out = new Array(vals.length).fill(null);
  // Two-pointer sliding window over [t - half, t + half].
  let lo = 0, hi = 0, sum = 0, n = 0;
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] == null) continue;
    const t = ts[i];
    while (hi < vals.length && ts[hi] <= t + half) { if (vals[hi] != null) { sum += vals[hi]; n++; } hi++; }
    while (ts[lo] < t - half) { if (vals[lo] != null) { sum -= vals[lo]; n--; } lo++; }
    out[i] = n ? sum / n : vals[i];
  }
  return out;
}

/** uPlot y-range function that never shows less than `span` units of axis (noise ≠ drama). */
export function minSpanRange(span, clamp = [-Infinity, Infinity]) {
  return (_u, mn, mx) => {
    if (mn == null || mx == null || !Number.isFinite(mn) || !Number.isFinite(mx)) return [mn, mx];
    const pad = (mx - mn) * 0.08;
    let lo = mn - pad, hi = mx + pad;
    if (hi - lo < span) { const c = (mn + mx) / 2; lo = c - span / 2; hi = c + span / 2; }
    lo = Math.max(clamp[0], lo); hi = Math.min(clamp[1], hi);
    return [lo, hi];
  };
}

export function sparkline() {
  const W = 200, H = 44;
  const gid = 'sg' + Math.random().toString(36).slice(2, 9);
  const area = s('path', { class: 'spark-area', fill: `url(#${gid})` });
  const line = s('path', { class: 'spark-line', fill: 'none', 'vector-effect': 'non-scaling-stroke' });
  const svg = s('svg', { class: 'spark-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    s('defs', s('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 },
      s('stop', { offset: '0%', 'stop-color': 'currentColor', 'stop-opacity': '0.28' }),
      s('stop', { offset: '100%', 'stop-color': 'currentColor', 'stop-opacity': '0' }))),
    area, line);
  const dot = h('span.spark-dot');
  const el = h('div.spark', svg, dot);

  function set(ts, vals, color, minSpan = 0) {
    if (color) el.style.color = color;
    const pts = [];
    for (let i = 0; i < ts.length; i++) if (vals[i] != null && Number.isFinite(vals[i])) pts.push([ts[i], vals[i]]);
    if (pts.length < 2) { el.classList.add('empty'); line.setAttribute('d', ''); area.setAttribute('d', ''); return null; }
    el.classList.remove('empty');
    // Downsample to ~100 points by bucket averaging.
    const N = 100;
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    const span = Math.max(1, t1 - t0);
    const buckets = new Array(N).fill(null).map(() => [0, 0]);
    for (const [t, v] of pts) {
      const b = Math.min(N - 1, Math.floor(((t - t0) / span) * N));
      buckets[b][0] += v; buckets[b][1]++;
    }
    const ds = [];
    buckets.forEach(([sum, n], i) => { if (n) ds.push([i / (N - 1), sum / n]); });
    let min = Infinity, max = -Infinity;
    for (const [, v] of ds) { if (v < min) min = v; if (v > max) max = v; }
    let pad = (max - min) * 0.12 || 0.5;
    if (max - min + 2 * pad < minSpan) pad = (minSpan - (max - min)) / 2;
    const lo = min - pad, hi = max + pad;
    const X = (f) => (f * W).toFixed(2);
    const Y = (v) => (H - ((v - lo) / (hi - lo)) * H).toFixed(2);
    const d = ds.map(([f, v], i) => (i ? 'L' : 'M') + X(f) + ' ' + Y(v)).join(' ');
    line.setAttribute('d', d);
    area.setAttribute('d', d + ` L${X(ds[ds.length - 1][0])} ${H} L${X(ds[0][0])} ${H} Z`);
    const [lf, lv] = ds[ds.length - 1];
    dot.style.left = (lf * 100) + '%';
    dot.style.top = ((H - ((lv - lo) / (hi - lo)) * H) / H * 100) + '%';
    let rmin = Infinity, rmax = -Infinity;
    for (const [, v] of pts) { if (v < rmin) rmin = v; if (v > rmax) rmax = v; }
    return { min: rmin, max: rmax };
  }
  return { el, set };
}
