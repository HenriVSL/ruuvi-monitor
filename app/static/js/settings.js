// Settings drawer (appearance, units, dashboard options, system status).
import { h, icon, clear } from './dom.js';
import * as prefs from './prefs.js';
import * as store from './store.js';
import { THEMES, ACCENTS } from './prefs.js';

let lastFocus = null;
let statusBox = null;

export function initDrawer() {
  const drawer = document.getElementById('drawer');
  const scrim = document.getElementById('drawer-scrim');
  scrim.addEventListener('click', close);
  drawer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') trapTab(e, drawer);
  });
  store.on('status', () => { if (!drawer.hidden) renderStatus(); });
  store.on('conn', () => { if (!drawer.hidden) renderStatus(); });
}

export function open() {
  const drawer = document.getElementById('drawer');
  const scrim = document.getElementById('drawer-scrim');
  lastFocus = document.activeElement;
  render();
  drawer.hidden = false;
  scrim.hidden = false;
  document.body.classList.add('drawer-open');
  requestAnimationFrame(() => {
    drawer.classList.add('open');
    scrim.classList.add('open');
    drawer.querySelector('.drawer-close')?.focus();
  });
}

export function close() {
  const drawer = document.getElementById('drawer');
  const scrim = document.getElementById('drawer-scrim');
  if (drawer.hidden) return;
  drawer.classList.remove('open');
  scrim.classList.remove('open');
  document.body.classList.remove('drawer-open');
  const done = () => { drawer.hidden = true; scrim.hidden = true; };
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) done(); else setTimeout(done, 260);
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}

function trapTab(e, root) {
  const f = [...root.querySelectorAll('button, [href], input, select, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && el.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

function render() {
  const drawer = document.getElementById('drawer');
  const p = prefs.all();

  // Themes -----------------------------------------------------------------
  const themeGrid = h('div.theme-grid', { role: 'radiogroup', 'aria-label': 'Theme' },
    THEMES.map((t) => {
      const prev = h('span.theme-prev', { 'aria-hidden': 'true' },
        h('span.tp-bg'), h('span.tp-card'), h('span.tp-line'), h('span.tp-accent'));
      prev.querySelector('.tp-bg').style.background = t.swatch[0];
      prev.querySelector('.tp-card').style.background = t.swatch[1];
      prev.querySelector('.tp-line').style.background = t.id === 'light' ? '#c7cede' : 'rgba(255,255,255,.22)';
      prev.querySelector('.tp-accent').style.background = t.swatch[2];
      const b = h('button.theme-opt' + (p.theme === t.id ? '.on' : ''), {
        type: 'button', role: 'radio', 'aria-checked': String(p.theme === t.id),
        onclick: () => { prefs.set({ theme: t.id }); render(); drawer.querySelector(`[data-theme-id="${t.id}"]`)?.focus(); },
        dataset: { themeId: t.id },
      }, prev, h('span.theme-name', { text: t.name }), p.theme === t.id ? icon('check', 'theme-check') : null);
      return b;
    }));

  // Accent -------------------------------------------------------------------
  const accentIn = h('input.color-input', { type: 'color', value: p.accent || prefs.cssVar('--accent') || '#6ea8ff', 'aria-label': 'Custom accent colour' });
  accentIn.addEventListener('input', () => { prefs.set({ accent: accentIn.value }); paintAccent(); });
  const accentRow = h('div.swatches', { role: 'radiogroup', 'aria-label': 'Accent colour' });
  function paintAccent() {
    const cur = prefs.get('accent');
    accentRow.replaceChildren(
      h('button.swatch.swatch-auto' + (cur ? '' : '.on'), { type: 'button', role: 'radio', 'aria-checked': String(!cur), title: 'Theme default', text: 'Auto', onclick: () => { prefs.set({ accent: null }); paintAccent(); } }),
      ...ACCENTS.map((c) => {
        const b = h('button.swatch' + (cur && cur.toLowerCase() === c ? '.on' : ''), { type: 'button', role: 'radio', 'aria-checked': String(cur === c), 'aria-label': 'Accent ' + c, onclick: () => { prefs.set({ accent: c }); accentIn.value = c; paintAccent(); } });
        b.style.background = c;
        return b;
      }),
      h('label.swatch.swatch-custom' + (cur && !ACCENTS.includes(cur.toLowerCase()) ? '.on' : ''), { title: 'Custom colour' }, accentIn),
    );
  }
  paintAccent();

  const seg = (label, key, opts) => h('div.field',
    h('span.field-label', { text: label }),
    h('div.seg.seg-full', { role: 'radiogroup', 'aria-label': label },
      opts.map(([val, text]) => h('button.seg-btn', {
        type: 'button', role: 'radio', 'aria-checked': String(prefs.get(key) === val), text,
        onclick: (e) => {
          prefs.set({ [key]: val });
          for (const b of e.currentTarget.parentNode.children) b.setAttribute('aria-checked', String(b === e.currentTarget));
        },
      }))));

  const toggle = (label, help, key) => {
    const id = 'pref-' + key;
    const inp = h('input', { type: 'checkbox', id, checked: !!prefs.get(key), onchange: (e) => prefs.set({ [key]: e.target.checked }) });
    return h('label.switch-row', { for: id },
      h('span', h('span.field-label', { text: label }), help ? h('span.field-help', { text: help }) : null),
      h('span.switch', inp, h('span.switch-ui')));
  };

  statusBox = h('dl.details.details-compact');
  renderStatus();

  const auth = store.getStatus()?.auth;
  const authBlock = auth?.enabled
    ? h('div.drawer-auth', auth.logged_in
      ? h('button.btn.btn-ghost.btn-block', { type: 'button', onclick: () => document.dispatchEvent(new CustomEvent('ruuvi:logout')) }, icon('logout'), h('span', { text: 'Sign out' }))
      : h('button.btn.btn-primary.btn-block', { type: 'button', onclick: () => { close(); document.dispatchEvent(new CustomEvent('ruuvi:login')); } }, icon('lock'), h('span', { text: 'Sign in to edit' })))
    : null;

  clear(drawer).append(
    h('div.drawer-head',
      h('h2.drawer-title', { id: 'drawer-title', text: 'Settings' }),
      h('button.icon-btn.drawer-close', { type: 'button', 'aria-label': 'Close settings', onclick: close }, icon('close'))),
    h('div.drawer-body',
      section('Theme', themeGrid),
      section('Accent colour', accentRow),
      section('Units',
        seg('Temperature', 'tempUnit', [['C', '°C'], ['F', '°F']]),
        seg('Pressure', 'pressureUnit', [['hPa', 'hPa'], ['inHg', 'inHg'], ['mmHg', 'mmHg']])),
      section('Dashboard',
        seg('Density', 'density', [['comfortable', 'Comfortable'], ['compact', 'Compact']]),
        toggle('Show hidden sensors', 'Display sensors you have hidden, dimmed.', 'showHidden'),
        toggle('Sparklines', '24-hour temperature trend on each card.', 'sparklines')),
      section('Charts',
        seg('Smoothing', 'smoothing', [['off', 'Off'], ['light', 'Light'], ['medium', 'Medium'], ['strong', 'Strong']]),
        h('p.field-help', { text: 'Moving average on chart lines. Min / avg / max figures always use the raw readings.' })),
      section('System', statusBox, authBlock),
      h('p.drawer-foot', { text: 'Appearance and unit settings are stored in this browser. Alert limits are stored on the server.' }),
    ),
  );
}

function renderStatus() {
  if (!statusBox) return;
  const st = store.getStatus();
  const c = st?.collector || {};
  const conn = store.getConn();
  const row = (k, v) => [h('dt', { text: k }), h('dd', { text: v == null || v === '' ? '–' : String(v) })];
  const stateText = { scanning: 'Scanning', no_adapter: 'No adapter', error: 'Error' }[c.state] || c.state || 'Unknown';
  statusBox.replaceChildren(...[
    row('Collector', stateText + (c.stale ? ' (stale)' : '')),
    row('Backend', c.backend),
    row('Adapter', c.adapter),
    c.message ? row('Message', c.message) : [],
    row('Packets received', c.packets_total != null ? Number(c.packets_total).toLocaleString() : null),
    row('Live updates', { live: 'Streaming (SSE)', polling: 'Polling every 5 s', connecting: 'Connecting…', offline: 'Offline' }[conn]),
    row('Version', st?.version),
  ].flat());
}

function section(title, ...children) {
  return h('section.drawer-section', h('h3.drawer-section-title', { text: title }), ...children);
}
