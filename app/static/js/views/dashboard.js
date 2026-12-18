// Dashboard: responsive grid of live sensor cards.
import { h, icon, clear, prefersReducedMotion } from '../dom.js';
import * as store from '../store.js';
import * as prefs from '../prefs.js';
import * as U from '../units.js';
import { api } from '../api.js';
import { sparkline, themeColors } from '../charts.js';

const SPARK_TTL = 5 * 60 * 1000;
const sparkCache = new Map(); // mac -> { at, ts, vals }

export function mount(main) {
  const cards = new Map(); // mac -> card component
  const grid = h('div.grid', { role: 'list' });
  const banner = h('div.banner-slot');
  const subtitle = h('p.page-sub');
  const header = h('div.page-head',
    h('div', h('h1.page-title', { text: 'Sensors' }), subtitle),
  );
  const body = h('div.view-body');
  const root = h('section.view.view-dashboard', header, banner, body);
  clear(main).append(root);

  let palette = themeColors().series;
  let sparkTimer = null;
  let tickTimer = null;

  function visible(list) {
    const showHidden = prefs.get('showHidden');
    return list.filter((s) => showHidden || !s.hidden);
  }

  function render() {
    const list = store.getSensors();
    renderBanner();
    if (list == null) {
      if (!body.querySelector('.grid.skeleton')) {
        clear(body).append(h('div.grid.skeleton', { 'aria-busy': 'true', 'aria-label': 'Loading sensors' },
          [0, 1, 2].map(() => h('div.card.card-skeleton', h('div.sk.sk-title'), h('div.sk.sk-big'), h('div.sk.sk-row'), h('div.sk.sk-spark')))));
      }
      subtitle.textContent = 'Loading…';
      return;
    }
    const vis = visible(list);
    const online = list.filter((s) => s.online).length;
    subtitle.textContent = list.length
      ? `${list.length} sensor${list.length === 1 ? '' : 's'} · ${online} online` + (list.length !== vis.length ? ` · ${list.length - vis.length} hidden` : '')
      : 'Waiting for the first RuuviTag broadcast';

    if (!vis.length) {
      cards.clear();
      clear(body).append(list.length ? allHiddenState() : emptyState());
      return;
    }
    if (grid.parentNode !== body) clear(body).append(grid);

    const seen = new Set();
    vis.forEach((s, i) => {
      seen.add(s.mac);
      let c = cards.get(s.mac);
      if (!c) { c = card(s, palette); cards.set(s.mac, c); }
      c.update(s);
      if (grid.children[i] !== c.el) grid.insertBefore(c.el, grid.children[i] || null);
    });
    for (const [mac, c] of cards) if (!seen.has(mac)) { c.el.remove(); cards.delete(mac); }
    loadSparks(false);
  }

  function renderBanner() {
    clear(banner);
    const st = store.getStatus()?.collector;
    const conn = store.getConn();
    if (conn === 'offline') {
      banner.append(bannerEl('danger', 'Connection lost', 'Cannot reach the Ruuvi Monitor server. Retrying…'));
    } else if (st && st.state === 'no_adapter' && (store.getSensors() || []).length) {
      banner.append(bannerEl('warn', 'No Bluetooth adapter', (st.message || 'The collector cannot find a Bluetooth adapter.') + ' Showing last known values.'));
    } else if (st && st.state === 'error' && (store.getSensors() || []).length) {
      banner.append(bannerEl('danger', 'Collector error', st.message || 'The collector reported an error.'));
    } else if (st && st.stale && (store.getSensors() || []).length) {
      banner.append(bannerEl('warn', 'Collector not responding', 'No heartbeat from the collector in the last 30 seconds. Is the collector container running?'));
    }
  }

  async function loadSparks(force) {
    if (!prefs.get('sparklines')) return;
    const now = Date.now();
    const todo = [...cards.entries()].filter(([mac]) => force || !sparkCache.has(mac) || now - sparkCache.get(mac).at > SPARK_TTL);
    // Apply cached data immediately.
    for (const [mac, c] of cards) if (sparkCache.has(mac)) c.drawSpark(sparkCache.get(mac));
    if (!todo.length) return;
    const to = Math.floor(now / 1000);
    const from = to - 86400;
    const queue = todo.slice();
    const worker = async () => {
      while (queue.length) {
        const [mac, c] = queue.shift();
        sparkCache.set(mac, { ...(sparkCache.get(mac) || { ts: [], vals: [] }), at: Date.now() }); // de-dupe in-flight
        try {
          const r = await api.history(mac, { from, to, fields: ['temperature'], resolution: 'auto' });
          const entry = { at: Date.now(), ts: r.ts || [], vals: r.temperature || [] };
          sparkCache.set(mac, entry);
          c.drawSpark(entry);
        } catch { /* sparkline just stays empty */ }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  }

  const offs = [
    store.on('sensors', render),
    store.on('status', renderBanner),
    store.on('conn', renderBanner),
    store.on('settings', () => { for (const c of cards.values()) c.refreshAlerts(); }),
    prefs.onChange((patch) => {
      if ('theme' in patch || 'accent' in patch) {
        requestAnimationFrame(() => { palette = themeColors().series; for (const c of cards.values()) c.recolor(palette); });
      }
      if ('tempUnit' in patch || 'pressureUnit' in patch) for (const c of cards.values()) c.rerender();
      if ('showHidden' in patch) render();
      if ('sparklines' in patch) { for (const c of cards.values()) c.rerender(); loadSparks(false); }
    }),
  ];

  render();
  sparkTimer = setInterval(() => loadSparks(false), 60 * 1000);
  tickTimer = setInterval(() => { for (const c of cards.values()) c.tick(); }, 1000);

  return () => {
    offs.forEach((f) => f());
    clearInterval(sparkTimer);
    clearInterval(tickTimer);
  };
}

function bannerEl(kind, title, text) {
  return h('div.banner.banner-' + kind, { role: 'status' },
    icon(kind === 'danger' ? 'alert' : 'bt'),
    h('div', h('strong', { text: title }), h('span', { text: ' ' + text })));
}

/* ---------------------------------------------------------------- card */

function card(initial, palette) {
  let sensor = initial;
  const dot = h('span.card-dot', { 'aria-hidden': 'true' });
  const name = h('h2.card-name');
  const sub = h('div.card-sub');
  const bars = signalBars();
  const tempVal = h('span.temp-val');
  const tempUnit = h('span.temp-unit');
  const flags = h('div.card-flags');
  const hum = metric('Humidity', 'RH');
  const pres = metric('Pressure', 'Press.');
  const batt = metric('Battery', 'Batt.');
  const spark = sparkline();
  const sparkCap = h('div.spark-cap');
  const sparkWrap = h('div.card-spark', spark.el, sparkCap);
  const seen = h('span.card-seen');
  const rssi = h('span.card-rssi');
  let lastSpark = null;

  const el = h('a.card', { href: '#/sensor/' + encodeURIComponent(initial.mac), role: 'listitem' },
    h('div.card-head', dot, h('div.card-titles', name, sub), bars.el),
    h('div.card-temp', h('div.temp', tempVal, tempUnit), flags),
    h('div.card-metrics', hum.el, pres.el, batt.el),
    sparkWrap,
    h('div.card-foot', h('span.card-seen-wrap', icon('clock'), seen), rssi),
  );

  function rerender() {
    const s = sensor;
    name.textContent = store.displayName(s);
    sub.textContent = s.name ? s.mac : (s.data_format != null ? 'RuuviTag · format ' + s.data_format : 'RuuviTag');
    el.setAttribute('aria-label', `${store.displayName(s)}: ${U.fmt('temperature', s.temperature)}, humidity ${U.fmt('humidity', s.humidity)}${s.online ? '' : ', offline'}`);
    animateNumber(tempVal, U.conv('temperature', s.temperature), 1);
    tempUnit.textContent = U.unit('temperature');
    hum.set(U.num('humidity', s.humidity), s.humidity == null ? '' : '%');
    pres.set(U.num('pressure', s.pressure), s.pressure == null ? '' : U.unit('pressure'));
    batt.set(U.num('battery', s.battery), s.battery == null ? '' : 'V');
    const low = s.battery != null && s.battery < store.LOW_BATTERY_V;
    batt.el.classList.toggle('is-warn', low);
    bars.set(s.rssi, s.online);
    rssi.textContent = s.rssi != null ? `${s.rssi} dBm` : '';
    el.classList.toggle('is-offline', !s.online);
    el.classList.toggle('is-hidden-sensor', !!s.hidden);
    sparkWrap.hidden = !prefs.get('sparklines');
    refreshAlerts();
    tick();
    if (lastSpark) drawSpark(lastSpark);
  }

  function refreshAlerts() {
    const s = sensor;
    clear(flags);
    const alerts = store.alertsFor(s);
    el.classList.toggle('is-alert', alerts.length > 0);
    for (const a of alerts.slice(0, 2)) {
      const f = U.FIELDS[a.field];
      flags.append(h('span.pill.pill-danger', { title: `${f?.label || a.field} ${a.kind === 'max' ? 'above' : 'below'} ${U.fmt(a.field, a.limit)}` },
        icon('bell'), h('span', { text: `${a.kind === 'max' ? '>' : '<'} ${U.fmt(a.field, a.limit)}` })));
    }
    if (!s.online) flags.append(h('span.pill.pill-muted', { text: 'Offline' }));
    if (s.battery != null && s.battery < store.LOW_BATTERY_V) flags.append(h('span.pill.pill-warn', icon('battery'), h('span', { text: 'Low battery' })));
    if (s.hidden) flags.append(h('span.pill.pill-muted', icon('eyeoff'), h('span', { text: 'Hidden' })));
  }

  function tick() {
    seen.textContent = sensor.online ? 'Updated ' + U.ago(sensor.last_seen) : 'Last seen ' + U.ago(sensor.last_seen);
  }

  function recolor(pal) {
    palette = pal;
    const c = store.sensorColor(sensor, palette);
    dot.style.background = c;
    el.style.setProperty('--sensor', c);
    if (lastSpark) drawSpark(lastSpark);
  }

  function drawSpark(entry) {
    lastSpark = entry;
    const vals = entry.vals.map((v) => U.conv('temperature', v));
    const r = spark.set(entry.ts, vals, store.sensorColor(sensor, palette), U.minSpan('temperature'));
    if (r) {
      sparkCap.replaceChildren(h('span', { text: '24 h' }),
        h('span.spark-range', { text: `${U.fmtNumber(r.min, 1)} – ${U.fmtNumber(r.max, 1)} ${U.unit('temperature')}` }));
    } else {
      sparkCap.replaceChildren(h('span', { text: '24 h' }), h('span.spark-range', { text: 'collecting history…' }));
    }
  }

  recolor(palette);
  return {
    el,
    update(s) {
      const prevColor = sensor.color;
      sensor = s;
      rerender();
      if (prevColor !== s.color) recolor(palette);
    },
    rerender,
    refreshAlerts,
    tick,
    recolor,
    drawSpark,
  };
}

function metric(label, short) {
  const val = h('span.metric-val');
  const unit = h('span.metric-unit');
  const el = h('div.metric', h('div.metric-label', h('span.lbl-full', { text: label }), h('span.lbl-short', { text: short })), h('div.metric-value', val, unit));
  return {
    el,
    set(v, u) {
      if (val.textContent !== v) {
        val.textContent = v;
        flash(val);
      }
      unit.textContent = u;
    },
  };
}

function signalBars() {
  const bars = [0, 1, 2, 3].map(() => h('span'));
  const el = h('span.signal', { role: 'img' }, bars);
  return {
    el,
    set(rssi, online) {
      // Typical BLE RSSI: > -60 excellent, -60..-75 good, -75..-88 fair, below weak.
      const lvl = !online || rssi == null ? 0 : rssi > -60 ? 4 : rssi > -75 ? 3 : rssi > -88 ? 2 : 1;
      bars.forEach((b, i) => b.classList.toggle('on', i < lvl));
      el.dataset.level = String(lvl);
      el.setAttribute('aria-label', rssi == null ? 'No signal' : `Signal ${rssi} dBm`);
      el.title = rssi == null ? 'No signal' : `${rssi} dBm`;
    },
  };
}

/* ---------------------------------------------------------------- animation */

function animateNumber(el, to, digits) {
  const from = el._v;
  el._v = to;
  if (to == null) { el.textContent = '–'; return; }
  if (from == null || from === to || prefersReducedMotion() || document.hidden) {
    el.textContent = U.fmtNumber(to, digits);
    return;
  }
  if (U.fmtNumber(from, digits) === U.fmtNumber(to, digits)) { el.textContent = U.fmtNumber(to, digits); return; }
  const t0 = performance.now();
  const dur = 700;
  cancelAnimationFrame(el._raf);
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = U.fmtNumber(from + (to - from) * e, digits);
    if (k < 1) el._raf = requestAnimationFrame(step);
  };
  el._raf = requestAnimationFrame(step);
}

function flash(el) {
  if (prefersReducedMotion() || !el.isConnected) return;
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

/* ---------------------------------------------------------------- empty states */

function emptyState() {
  const st = store.getStatus()?.collector;
  const conn = store.getConn();
  let statusLine;
  let tone = 'muted';
  if (conn === 'offline') { statusLine = 'Cannot reach the server.'; tone = 'danger'; }
  else if (!st) statusLine = 'Collector status unknown.';
  else if (st.state === 'no_adapter') { statusLine = st.message || 'No Bluetooth adapter found.'; tone = 'warn'; }
  else if (st.state === 'error') { statusLine = st.message || 'Collector error.'; tone = 'danger'; }
  else if (st.stale) { statusLine = 'The collector has not reported in over 30 seconds.'; tone = 'warn'; }
  else { statusLine = `Scanning${st.adapter ? ' on ' + st.adapter : ''} with the ${st.backend || 'hci'} backend — ${st.packets_total ?? 0} packets so far.`; tone = 'ok'; }

  return h('div.empty',
    h('div.empty-art', { 'aria-hidden': 'true' }, h('span.ring'), h('span.ring.r2'), h('span.ring.r3'), icon('bt', 'empty-icon')),
    h('h2.empty-title', { text: 'No sensors yet' }),
    h('p.empty-text', { text: 'RuuviTags appear here automatically as soon as the collector hears their first broadcast. Tags advertise about once a second, so this usually takes only a moment.' }),
    h('div.status-line.tone-' + tone, h('span.status-dot'), h('span', { text: statusLine })),
    h('ul.empty-tips',
      h('li', h('strong', { text: 'Adapter: ' }), 'a Bluetooth LE adapter must be visible to the host (', h('code', { text: 'hciconfig' }), ' / ', h('code', { text: 'btmgmt info' }), ').'),
      h('li', h('strong', { text: 'Range: ' }), 'keep tags within ~10 m of the adapter for the first scan.'),
      h('li', h('strong', { text: 'Just trying it out? ' }), 'set ', h('code', { text: 'RUUVI_SCANNER=mock' }), ' in ', h('code', { text: '.env' }), ' to run with simulated tags.'),
    ),
  );
}

function allHiddenState() {
  return h('div.empty.empty-small',
    icon('eyeoff', 'empty-icon'),
    h('h2.empty-title', { text: 'All sensors are hidden' }),
    h('p.empty-text', { text: 'Turn on “Show hidden sensors” in settings to see them again.' }),
    h('button.btn.btn-primary', { type: 'button', onclick: () => prefs.set({ showHidden: true }) }, icon('eye'), h('span', { text: 'Show hidden sensors' })),
  );
}
