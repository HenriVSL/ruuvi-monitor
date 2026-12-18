// Sensor detail view: #/sensor/<MAC>
import { h, icon, clear, toast, confirmDialog } from '../dom.js';
import * as store from '../store.js';
import * as prefs from '../prefs.js';
import * as U from '../units.js';
import { api } from '../api.js';
import { createChart, themeColors, smooth, minSpanRange } from '../charts.js';
import { rangePicker } from '../ranges.js';

export function mount(main, { mac }) {
  mac = String(mac || '').toUpperCase();
  const root = h('section.view.view-sensor');
  clear(main).append(root);

  let charts = [];
  let history = null;
  let loading = false;
  let reqId = 0;
  let refreshTimer = null;
  let tickTimer = null;
  let built = false;
  let lastSensorJson = '';

  // --- header
  const dot = h('span.title-dot', { 'aria-hidden': 'true' });
  const title = h('h1.page-title');
  const statusPill = h('span.pill');
  const seen = h('span.detail-seen');
  const macLine = h('span.detail-mac.mono');
  const exportLink = h('a.btn.btn-ghost.btn-sm', { href: '#', download: '' }, icon('download'), h('span', { text: 'Export CSV' }));
  const header = h('div.page-head.detail-head',
    h('div.detail-head-main',
      h('a.back-link', { href: '#/' }, icon('back'), h('span', { text: 'All sensors' })),
      h('div.detail-title-row', dot, title, statusPill),
      h('div.detail-meta', macLine, h('span.sep', { text: '·' }), seen),
    ),
    h('div.page-actions', exportLink),
  );

  // --- live values
  const tiles = h('div.tiles');

  // --- toolbar
  const resInfo = h('span.res-info');
  const picker = rangePicker({
    value: prefs.get('range'),
    onChange: (r) => { if (r.id !== 'custom') prefs.set({ range: r.id }); loadHistory(); },
  });
  const toolbar = h('div.toolbar', picker.el, h('div.toolbar-hint', resInfo, h('span.hint', { text: 'Drag to zoom · double-click to reset' })));

  const chartGrid = h('div.chart-grid');
  const panels = h('div.panels');

  function sensor() { return store.getSensor(mac); }

  function notFound() {
    clear(root).append(h('div.empty.empty-small',
      icon('info', 'empty-icon'),
      h('h2.empty-title', { text: 'Sensor not found' }),
      h('p.empty-text', { text: `No sensor with address ${mac} is known. It may have been deleted.` }),
      h('a.btn.btn-primary', { href: '#/' }, icon('back'), h('span', { text: 'Back to sensors' }))));
  }

  function build() {
    built = true;
    clear(root).append(header, tiles, toolbar, chartGrid, panels);
    renderHeader();
    renderTiles();
    renderPanels();
    loadHistory();
  }

  function onSensors() {
    const list = store.getSensors();
    if (list == null) {
      if (!built) clear(root).append(h('div.detail-skeleton', h('div.sk.sk-title'), h('div.sk.sk-tiles'), h('div.sk.sk-chart'), h('div.sk.sk-chart')));
      return;
    }
    const s = sensor();
    if (!s) { built = false; charts.forEach((c) => c.destroy()); charts = []; notFound(); return; }
    if (!built) { build(); return; }
    renderHeader();
    renderTiles();
    // Only re-render the editable panels when user-visible metadata changed (keeps focus in inputs).
    const meta = JSON.stringify([s.name, s.color, s.hidden, s.data_format, s.tx_power]);
    if (meta !== lastSensorJson) { lastSensorJson = meta; refreshPanelsSoft(); }
    updateDetails();
  }

  /* ---------------------------------------------------------- header + tiles */

  function renderHeader() {
    const s = sensor(); if (!s) return;
    const name = store.displayName(s);
    document.title = `${name} · Ruuvi Monitor`;
    title.textContent = name;
    dot.style.background = store.sensorColor(s, themeColors().series);
    macLine.textContent = s.mac;
    statusPill.className = 'pill ' + (s.online ? 'pill-ok' : 'pill-muted');
    statusPill.textContent = s.online ? 'Online' : 'Offline';
    tickSeen();
    const r = picker.get();
    exportLink.href = api.exportUrl(s.mac, r.from, r.to);
    exportLink.setAttribute('download', `${(s.name || s.mac).replace(/[^\w.-]+/g, '_')}.csv`);
  }

  function tickSeen() {
    const s = sensor(); if (!s) return;
    seen.textContent = (s.online ? 'Updated ' : 'Last seen ') + U.ago(s.last_seen);
  }

  function renderTiles() {
    const s = sensor(); if (!s) return;
    const alerts = store.alertsFor(s);
    const alertFields = new Set(alerts.map((a) => a.field));
    const fields = ['temperature', 'humidity', 'pressure', 'dew_point', 'abs_humidity', 'battery', 'rssi',
      ...U.AQ_FIELDS.filter((f) => s[f] != null)];
    const list = fields.map((f) => {
      const meta = U.FIELDS[f];
      const warn = (f === 'battery' && s.battery != null && s.battery < store.LOW_BATTERY_V);
      return h('div.tile' + (f === 'temperature' ? '.tile-hero' : '') + (alertFields.has(f) ? '.is-alert' : '') + (warn ? '.is-warn' : ''),
        h('div.tile-label', icon(meta.icon), h('span', { text: meta.label })),
        h('div.tile-value', h('span.tile-num', { text: U.num(f, s[f]) }), h('span.tile-unit', { text: s[f] == null ? '' : meta.unit() })),
        alertFields.has(f) ? h('div.tile-note', { text: alerts.filter((a) => a.field === f).map((a) => (a.kind === 'max' ? 'Above ' : 'Below ') + U.fmt(f, a.limit)).join(', ') }) : null,
        warn ? h('div.tile-note', { text: 'Low battery — replace soon' }) : null,
      );
    });
    tiles.replaceChildren(...list);
  }

  /* ---------------------------------------------------------- history + charts */

  async function loadHistory() {
    const s = sensor(); if (!s) return;
    const r = picker.get();
    renderHeader();
    const fields = ['temperature', 'humidity', 'pressure', 'battery', 'rssi', ...U.AQ_FIELDS.filter((f) => s[f] != null)];
    const id = ++reqId;
    loading = true;
    chartGrid.classList.add('is-loading');
    if (!charts.length) chartGrid.replaceChildren(...[0, 1, 2, 3].map(() => h('div.chart-card.chart-skeleton', h('div.sk.sk-row'), h('div.sk.sk-chart'))));
    try {
      const data = await api.history(s.mac, { from: r.from, to: r.to, fields, resolution: 'auto' });
      if (id !== reqId) return;
      history = { ...data, from: r.from, to: r.to, fields };
      drawCharts();
    } catch (e) {
      if (id !== reqId) return;
      charts.forEach((c) => c.destroy()); charts = [];
      chartGrid.replaceChildren(h('div.chart-error', icon('alert'), h('span', { text: 'Could not load history: ' + e.message }),
        h('button.btn.btn-ghost.btn-sm', { type: 'button', text: 'Retry', onclick: loadHistory })));
    } finally {
      if (id === reqId) { loading = false; chartGrid.classList.remove('is-loading'); }
    }
  }

  function drawCharts() {
    const s = sensor(); if (!s || !history) return;
    charts.forEach((c) => c.destroy());
    charts = [];
    const ts = history.ts || [];
    const n = ts.length;
    resInfo.textContent = n
      ? `${history.resolution === 'hour' ? 'Hourly averages' : 'Raw samples'} · ${n.toLocaleString()} points`
      : '';
    const color = store.sensorColor(s, themeColors().series);
    const t = themeColors();
    const cards = [];

    if (!n) {
      chartGrid.replaceChildren(h('div.chart-empty', icon('clock'), h('div',
        h('strong', { text: 'No history in this range yet.' }),
        h('p', { text: 'Samples are stored once a minute per tag — check back shortly, or pick a longer range.' }))));
      return;
    }

    const conv = (f, arr) => (arr || []).map((v) => U.conv(f, v));
    const hasBand = (f) => Array.isArray(history[f + '_min']) && Array.isArray(history[f + '_max']);

    const single = (f, opts = {}) => {
      const meta = U.FIELDS[f];
      const vals = conv(f, history[f]);
      if (!vals.some((v) => v != null)) return null;
      const series = [{ label: meta.label, color: opts.color || color, unit: meta.unit(), digits: meta.digits() }];
      // Draw the smoothed line; stats below still use the raw `vals`.
      const data = [ts, smooth(ts, vals, prefs.get('smoothing'))];
      let bands;
      if (hasBand(f)) {
        data.push(conv(f, history[f + '_max']), conv(f, history[f + '_min']));
        series.push({ label: 'max', band: true, color: opts.color || color }, { label: 'min', band: true, color: opts.color || color });
        series[0].maxIdx = 2; series[0].minIdx = 3;
        bands = [[2, 3]];
      }
      const statSrc = {
        vals,
        mins: hasBand(f) ? data[3] : vals,
        maxs: hasBand(f) ? data[2] : vals,
      };
      return chartCard(f, meta.label, meta.icon, statsOf(statSrc, meta.digits(), meta.unit()), (el) => createChart(el, {
        height: opts.height || 220,
        data, series, bands,
        xRange: [history.from, history.to],
        axes: [{ scale: 'y', unit: '', digits: meta.digits() }],
        scales: opts.scales || { y: { range: minSpanRange(U.minSpan(f)) } },
      }));
    };

    cards.push(single('temperature', { height: 260 }));
    cards.push(single('humidity', { color: t.series[1] === color ? t.series[5] : t.series[1], scales: { y: { range: minSpanRange(U.minSpan('humidity'), [0, 100]) } } }));
    cards.push(single('pressure', { color: t.series[4] === color ? t.series[6] : t.series[4] }));

    // Battery + RSSI, two axes.
    const bv = conv('battery', history.battery);
    const rv = conv('rssi', history.rssi);
    if (bv.some((v) => v != null) || rv.some((v) => v != null)) {
      const bStats = statsOf({ vals: bv, mins: bv, maxs: bv }, 2, 'V');
      cards.push(chartCard('battery', 'Battery & signal', 'battery', bStats, (el) => createChart(el, {
        height: 180,
        data: [ts, smooth(ts, bv, prefs.get('smoothing')), smooth(ts, rv, prefs.get('smoothing'))],
        xRange: [history.from, history.to],
        series: [
          { label: 'Battery', color: t.series[2], unit: 'V', digits: 2, scale: 'v', fill: false },
          { label: 'RSSI', color: t.faint, unit: 'dBm', digits: 0, scale: 'dbm', fill: false, width: 1.25 },
        ],
        axes: [{ scale: 'v', digits: 2, unit: '' }, { scale: 'dbm', digits: 0, side: 'right', unit: '', size: 44 }],
        scales: { v: { range: (u, mn, mx) => [Math.min(mn, 2.2) - 0.05, Math.max(mx, 3.1) + 0.05] }, dbm: { range: minSpanRange(U.minSpan('rssi')) } },
      }), h('div.legend-mini',
        h('span', h('i', { style: { background: t.series[2] } }), 'Battery (V)'),
        h('span', h('i', { style: { background: t.faint } }), 'Signal (dBm)'))));
    }

    for (const f of U.AQ_FIELDS) {
      if (history.fields.includes(f)) cards.push(single(f, { color: t.series[(U.AQ_FIELDS.indexOf(f) + 3) % 8] }));
    }

    const real = cards.filter(Boolean);
    chartGrid.replaceChildren(...real.map((c) => c.el));
    charts = real.map((c) => c.mount());
  }

  function chartCard(key, label, iconName, stats, factory, extra) {
    const body = h('div.chart-body');
    const el = h('article.chart-card' + (key === 'temperature' || key === 'battery' ? '.chart-wide' : ''),
      h('header.chart-head', h('h3.chart-title', icon(iconName), h('span', { text: label })), stats, extra || null),
      body);
    return { el, mount: () => factory(body) };
  }

  function statsOf({ vals, mins, maxs }, digits, unit) {
    let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v != null) { sum += v; cnt++; }
      const a = mins[i], b = maxs[i];
      if (a != null && a < mn) mn = a;
      if (b != null && b > mx) mx = b;
    }
    if (!cnt) return h('div.stats');
    const item = (k, v) => h('div.stat', h('span.stat-k', { text: k }), h('span.stat-v', { text: U.fmtNumber(v, digits) + (unit ? (unit === '%' ? ' %' : ' ' + unit) : '') }));
    return h('div.stats', item('Min', mn), item('Avg', sum / cnt), item('Max', mx));
  }

  /* ---------------------------------------------------------- panels */

  let nameIn, colorIn, hiddenIn, alertInputs, detailsDl;

  function renderPanels() {
    const s = sensor(); if (!s) return;
    lastSensorJson = JSON.stringify([s.name, s.color, s.hidden, s.data_format, s.tx_power]);
    const editable = store.canEdit();

    // Sensor settings ---------------------------------------------------
    nameIn = h('input.input', { type: 'text', maxlength: 64, value: s.name || '', placeholder: s.mac, id: 'f-name', autocomplete: 'off' });
    const palette = themeColors().series;
    colorIn = h('input.color-input', { type: 'color', value: s.color || store.sensorColor(s, palette), id: 'f-color', 'aria-label': 'Custom colour' });
    let colorChoice = s.color || null;
    const swatches = h('div.swatches', { role: 'radiogroup', 'aria-label': 'Chart colour' });
    const paintSwatches = () => {
      swatches.replaceChildren(
        h('button.swatch.swatch-auto' + (colorChoice ? '' : '.on'), { type: 'button', role: 'radio', 'aria-checked': String(!colorChoice), title: 'Automatic', text: 'Auto', onclick: () => { colorChoice = null; paintSwatches(); } }),
        ...palette.map((c) => {
          const b = h('button.swatch' + (colorChoice && colorChoice.toLowerCase() === c.toLowerCase() ? '.on' : ''), { type: 'button', role: 'radio', 'aria-checked': String(colorChoice === c), 'aria-label': 'Colour ' + c, onclick: () => { colorChoice = c; colorIn.value = c; paintSwatches(); } });
          b.style.background = c;
          return b;
        }),
        h('label.swatch.swatch-custom' + (colorChoice && !palette.some((c) => c.toLowerCase() === colorChoice.toLowerCase()) ? '.on' : ''), { title: 'Custom colour' }, colorIn),
      );
    };
    colorIn.addEventListener('input', () => { colorChoice = colorIn.value; paintSwatches(); });
    paintSwatches();
    hiddenIn = h('input', { type: 'checkbox', id: 'f-hidden', checked: !!s.hidden });

    const saveBtn = h('button.btn.btn-primary', { type: 'submit', text: 'Save changes' });
    const settingsForm = h('form.panel-form',
      field('Name', nameIn, 'f-name', 'Shown on the dashboard. Leave empty to use the MAC address.'),
      h('div.field', h('span.field-label', { text: 'Chart colour' }), swatches),
      h('label.switch-row', { for: 'f-hidden' },
        h('span', h('span.field-label', { text: 'Hide from dashboard' }), h('span.field-help', { text: 'Hidden sensors keep logging data.' })),
        h('span.switch', hiddenIn, h('span.switch-ui'))),
      h('div.form-actions', saveBtn));
    settingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const patch = { name: nameIn.value.trim() || null, color: colorChoice, hidden: hiddenIn.checked };
      saveBtn.disabled = true;
      try {
        const updated = await api.patchSensor(mac, patch);
        store.upsertSensor(updated && updated.mac ? updated : { mac, ...patch });
        toast('Sensor saved', 'ok');
        drawCharts();
      } catch (err) {
        toast(err.message, 'error');
      } finally { saveBtn.disabled = false; }
    });

    // Alerts --------------------------------------------------------------
    const cfg = store.getSettings().alerts?.[mac] || {};
    alertInputs = {};
    const alertRows = ['temperature', 'humidity', 'pressure'].map((f) => {
      const meta = U.FIELDS[f];
      const mk = (k) => {
        const v = cfg[f]?.[k];
        const inp = h('input.input.input-num', {
          type: 'number', step: 'any', inputmode: 'decimal',
          value: v == null || v === '' ? '' : U.fmtNumber(meta.conv(+v), meta.digits()).replace('−', '-'),
          placeholder: k === 'min' ? 'Min' : 'Max',
          'aria-label': `${meta.label} ${k === 'min' ? 'minimum' : 'maximum'} (${meta.unit()})`,
        });
        alertInputs[f + '.' + k] = inp;
        return inp;
      };
      return h('div.alert-row',
        h('span.alert-label', icon(meta.icon), h('span', { text: meta.label })),
        mk('min'), h('span.range-sep', { text: '–' }), mk('max'),
        h('span.alert-unit', { text: meta.unit() }));
    });
    const alertSave = h('button.btn.btn-primary', { type: 'submit', text: 'Save alerts' });
    const alertForm = h('form.panel-form',
      h('p.panel-help', { text: 'Cards are highlighted when a value goes outside these limits. Leave a field empty to disable it.' }),
      alertRows,
      h('div.form-actions', alertSave));
    alertForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const next = {};
      for (const f of ['temperature', 'humidity', 'pressure']) {
        const meta = U.FIELDS[f];
        const lim = {};
        for (const k of ['min', 'max']) {
          const raw = alertInputs[f + '.' + k].value.trim();
          if (raw === '') continue;
          const v = Number(raw);
          if (!Number.isFinite(v)) { toast(`${meta.label} ${k} is not a number`, 'error'); return; }
          lim[k] = Math.round(meta.inv(v) * 100) / 100;
        }
        if (lim.min != null && lim.max != null && lim.min > lim.max) { toast(`${meta.label}: min is above max`, 'error'); return; }
        if (Object.keys(lim).length) next[f] = lim;
      }
      const settings = structuredClone(store.getSettings());
      settings.alerts = settings.alerts || {};
      if (Object.keys(next).length) settings.alerts[mac] = next; else delete settings.alerts[mac];
      alertSave.disabled = true;
      try {
        await store.saveSettings(settings);
        toast('Alerts saved', 'ok');
        renderTiles();
      } catch (err) { toast(err.message, 'error'); } finally { alertSave.disabled = false; }
    });

    // Details ---------------------------------------------------------------
    detailsDl = h('dl.details');
    updateDetails();

    // Danger zone -----------------------------------------------------------
    const delBtn = h('button.btn.btn-danger-ghost', { type: 'button' }, icon('trash'), h('span', { text: 'Delete sensor…' }));
    delBtn.addEventListener('click', async () => {
      const s2 = sensor();
      const ok = await confirmDialog({
        title: `Delete ${store.displayName(s2)}?`,
        body: h('p.modal-text', { text: 'This permanently removes the sensor and all of its stored history. If the tag is still broadcasting it will reappear as a new, unnamed sensor.' }),
        confirmText: 'Delete permanently',
        danger: true,
        requireText: 'delete',
      });
      if (!ok) return;
      try {
        await api.deleteSensor(mac);
        store.removeSensor(mac);
        toast('Sensor deleted', 'ok');
        location.hash = '#/';
      } catch (err) { toast(err.message, 'error'); }
    });

    const lockNote = editable ? null : h('div.lock-note', icon('lock'), h('span', { text: 'Sign in to edit this sensor.' }));
    for (const f of [settingsForm, alertForm]) {
      if (!editable) for (const el of f.querySelectorAll('input,button')) el.disabled = true;
    }
    if (!editable) delBtn.disabled = true;

    panels.replaceChildren(
      panel('Sensor', 'edit', lockNote, settingsForm),
      panel('Alerts', 'bell', alertForm),
      panel('Details', 'info', detailsDl),
      panel('Data', 'download',
        h('p.panel-help', { text: 'Download the raw measurements for the selected range as CSV.' }),
        h('div.form-actions.start', h('a.btn.btn-ghost', { href: exportLink.href, download: exportLink.getAttribute('download'), onclick: (e) => { e.currentTarget.href = exportLink.href; } }, icon('download'), h('span', { text: 'Export CSV' }))),
        h('div.danger-zone', h('div', h('strong', { text: 'Delete sensor' }), h('p.panel-help', { text: 'Removes the sensor and all its data.' })), delBtn)),
    );
  }

  function refreshPanelsSoft() {
    // Don't clobber a form the user is typing in.
    if (panels.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) return;
    renderPanels();
  }

  function updateDetails() {
    const s = sensor(); if (!s || !detailsDl) return;
    const row = (k, v, mono) => [h('dt', { text: k }), h('dd' + (mono ? '.mono' : ''), { text: v == null || v === '' ? '–' : String(v) })];
    const g = (v) => (v == null ? null : U.fmtNumber(v, 3) + ' g');
    detailsDl.replaceChildren(...[
      row('MAC address', s.mac, true),
      row('Data format', s.data_format != null ? (s.data_format === 0xE1 || s.data_format === 225 ? 'E1' : String(s.data_format)) : null),
      row('TX power', s.tx_power != null ? s.tx_power + ' dBm' : null),
      row('Signal (RSSI)', s.rssi != null ? s.rssi + ' dBm' : null),
      row('Movement counter', s.movement_counter),
      row('Measurement seq.', s.measurement_seq),
      row('Acceleration X / Y / Z', s.accel_x == null ? null : [g(s.accel_x), g(s.accel_y), g(s.accel_z)].join(' / '), true),
      row('Dew point', U.fmt('dew_point', s.dew_point)),
      row('Absolute humidity', U.fmt('abs_humidity', s.abs_humidity)),
      row('First seen', U.fmtDateTime(s.first_seen)),
      row('Last seen', U.fmtDateTime(s.last_seen)),
    ].flat());
  }

  /* ---------------------------------------------------------- wiring */

  const offs = [
    store.on('sensors', onSensors),
    store.on('settings', () => { if (built) { renderTiles(); refreshPanelsSoft(); } }),
    store.on('status', () => { if (built) refreshPanelsSoft(); }),
    prefs.onChange((patch) => {
      if (!built) return;
      if ('tempUnit' in patch || 'pressureUnit' in patch) { renderTiles(); renderPanels(); updateDetails(); drawCharts(); }
      else if ('smoothing' in patch) drawCharts();
      if ('theme' in patch || 'accent' in patch) requestAnimationFrame(() => { renderHeader(); drawCharts(); renderPanels(); });
    }),
  ];

  onSensors();
  // Keep recent ranges fresh.
  refreshTimer = setInterval(() => {
    const r = picker.get();
    if (r.id !== 'custom' && !loading && document.visibilityState === 'visible' && ['1h', '6h', '24h'].includes(r.id)) loadHistory();
  }, 120000);
  tickTimer = setInterval(tickSeen, 1000);

  return () => {
    offs.forEach((f) => f());
    clearInterval(refreshTimer);
    clearInterval(tickTimer);
    charts.forEach((c) => c.destroy());
    document.title = 'Ruuvi Monitor';
  };
}

function field(label, input, id, help) {
  return h('div.field', h('label.field-label', { for: id, text: label }), input, help ? h('span.field-help', { text: help }) : null);
}

function panel(title, iconName, ...children) {
  return h('section.panel', h('h2.panel-title', icon(iconName), h('span', { text: title })), ...children);
}
