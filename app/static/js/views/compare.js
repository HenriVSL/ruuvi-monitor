// Compare view: one chart overlaying all visible sensors for a chosen field.
import { h, icon, clear } from '../dom.js';
import * as store from '../store.js';
import * as prefs from '../prefs.js';
import * as U from '../units.js';
import { api } from '../api.js';
import { createChart, themeColors, smooth, minSpanRange } from '../charts.js';
import { rangePicker } from '../ranges.js';

const BASE_FIELDS = ['temperature', 'humidity', 'pressure', 'battery', 'rssi'];

export function mount(main) {
  let field = prefs.get('compareField') || 'temperature';
  let chart = null;
  let data = null;
  let reqId = 0;
  const hiddenSeries = new Set();

  const fieldSeg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Measurement' });
  const picker = rangePicker({
    value: prefs.get('compareRange'),
    onChange: (r) => { if (r.id !== 'custom') prefs.set({ compareRange: r.id }); load(); },
  });
  const legend = h('div.compare-legend', { role: 'group', 'aria-label': 'Sensors' });
  const chartBox = h('div.chart-body');
  const resInfo = h('span.res-info');
  const card = h('article.chart-card.chart-compare',
    h('header.chart-head', h('h3.chart-title', icon('compare'), h('span.compare-title')), resInfo),
    chartBox, legend);
  const tableBox = h('div.compare-table-wrap');

  const root = h('section.view.view-compare',
    h('div.page-head', h('div', h('h1.page-title', { text: 'Compare' }), h('p.page-sub', { text: 'Overlay all visible sensors on one chart.' }))),
    h('div.toolbar', h('div.toolbar-group', fieldSeg), picker.el),
    card,
    tableBox);
  clear(main).append(root);

  function availableFields() {
    const list = store.getSensors() || [];
    return [...BASE_FIELDS, ...U.AQ_FIELDS.filter((f) => list.some((s) => s[f] != null))];
  }

  function paintFields() {
    const fields = availableFields();
    if (!fields.includes(field)) field = 'temperature';
    fieldSeg.replaceChildren(...fields.map((f) => h('button.seg-btn', {
      type: 'button', role: 'radio', 'aria-checked': String(f === field), tabindex: f === field ? 0 : -1,
      text: U.FIELDS[f].short === 'Temp' ? 'Temperature' : U.FIELDS[f].short,
      onclick: () => { field = f; prefs.set({ compareField: f }); paintFields(); load(); },
    })));
    card.querySelector('.compare-title').textContent = `${U.FIELDS[field].label} (${U.unit(field) || 'index'})`;
  }

  function visibleSensors() {
    const showHidden = prefs.get('showHidden');
    return (store.getSensors() || []).filter((s) => showHidden || !s.hidden);
  }

  async function load() {
    const r = picker.get();
    const id = ++reqId;
    card.classList.add('is-loading');
    try {
      const d = await api.multiHistory({ from: r.from, to: r.to, field, resolution: 'auto' });
      if (id !== reqId) return;
      data = d;
      draw();
    } catch (e) {
      if (id !== reqId) return;
      if (chart) { chart.destroy(); chart = null; }
      chartBox.replaceChildren(h('div.chart-error', icon('alert'), h('span', { text: 'Could not load history: ' + e.message }),
        h('button.btn.btn-ghost.btn-sm', { type: 'button', text: 'Retry', onclick: load })));
    } finally {
      if (id === reqId) card.classList.remove('is-loading');
    }
  }

  function draw() {
    if (chart) { chart.destroy(); chart = null; }
    chartBox.replaceChildren();
    const sensors = visibleSensors().filter((s) => Array.isArray(data?.series?.[s.mac]));
    const ts = data?.ts || [];
    resInfo.textContent = ts.length ? `${data.resolution === 'hour' ? 'Hourly averages' : 'Raw samples'} · ${sensors.length} sensor${sensors.length === 1 ? '' : 's'}` : '';
    if (!ts.length || !sensors.length) {
      legend.replaceChildren();
      tableBox.replaceChildren();
      chartBox.append(h('div.chart-empty', icon('clock'), h('div', h('strong', { text: 'Nothing to compare yet.' }), h('p', { text: 'No sensor has data for this measurement in the selected range.' }))));
      return;
    }
    const palette = themeColors().series;
    const meta = U.FIELDS[field];
    const series = sensors.map((s) => ({
      label: store.displayName(s), color: store.sensorColor(s, palette), unit: meta.unit(), digits: meta.digits(),
      show: !hiddenSeries.has(s.mac), fill: false, spanGaps: true,
    }));
    const cols = sensors.map((s) => data.series[s.mac].map((v) => U.conv(field, v)));
    chart = createChart(chartBox, {
      height: 380,
      data: [ts, ...cols.map((c) => smooth(ts, c, prefs.get('smoothing')))],
      scales: { y: { range: minSpanRange(U.minSpan(field), field === 'humidity' ? [0, 100] : undefined) } },
      xRange: [data.from, data.to],
      series,
      axes: [{ scale: 'y', digits: meta.digits() }],
    });

    legend.replaceChildren(...sensors.map((s, i) => {
      const b = h('button.legend-chip' + (hiddenSeries.has(s.mac) ? '.off' : ''), { type: 'button', 'aria-pressed': String(!hiddenSeries.has(s.mac)) },
        h('span.legend-swatch', { style: { background: series[i].color } }), h('span', { text: series[i].label }));
      b.addEventListener('click', () => {
        const on = hiddenSeries.has(s.mac);
        if (on) hiddenSeries.delete(s.mac); else hiddenSeries.add(s.mac);
        b.classList.toggle('off', !on);
        b.setAttribute('aria-pressed', String(on));
        chart.setSeriesShown(i + 1, on);
      });
      b.addEventListener('mouseenter', () => chart.u?.setSeries(i + 1, { focus: true }));
      b.addEventListener('mouseleave', () => chart.u?.setSeries(null, { focus: true }));
      return b;
    }));

    // Summary table.
    const rows = sensors.map((s, i) => {
      const vals = cols[i].filter((v) => v != null);
      const mn = vals.length ? Math.min(...vals) : null;
      const mx = vals.length ? Math.max(...vals) : null;
      const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      const d = meta.digits();
      return h('tr',
        h('th', { scope: 'row' }, h('a', { href: '#/sensor/' + encodeURIComponent(s.mac) }, h('span.legend-swatch', { style: { background: series[i].color } }), h('span', { text: series[i].label }))),
        h('td', { text: U.fmtNumber(mn, d) }), h('td', { text: U.fmtNumber(avg, d) }), h('td', { text: U.fmtNumber(mx, d) }),
        h('td', { text: U.num(field, s[field]) }));
    });
    tableBox.replaceChildren(h('table.table',
      h('caption.sr-only', { text: `${meta.label} statistics` }),
      h('thead', h('tr', h('th', { scope: 'col', text: 'Sensor' }), ...['Min', 'Avg', 'Max', 'Now'].map((x) => h('th', { scope: 'col', text: `${x}${meta.unit() ? ' (' + meta.unit() + ')' : ''}` })))),
      h('tbody', rows)));
  }

  let lastKey = '';
  const offs = [
    store.on('sensors', () => {
      // Re-draw only if the set/metadata of visible sensors changed.
      const key = JSON.stringify(visibleSensors().map((s) => [s.mac, s.name, s.color]));
      paintFields();
      if (key !== lastKey) { lastKey = key; if (data) draw(); }
    }),
    prefs.onChange((patch) => {
      if ('tempUnit' in patch || 'pressureUnit' in patch || 'showHidden' in patch) { paintFields(); if (data) draw(); }
      else if ('smoothing' in patch && data) draw();
      if ('theme' in patch || 'accent' in patch) requestAnimationFrame(() => { if (data) draw(); });
    }),
  ];

  paintFields();
  load();
  const timer = setInterval(() => {
    const r = picker.get();
    if (r.id !== 'custom' && ['1h', '6h', '24h'].includes(r.id) && document.visibilityState === 'visible') load();
  }, 120000);

  return () => { offs.forEach((f) => f()); clearInterval(timer); if (chart) chart.destroy(); };
}
