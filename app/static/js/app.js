// Ruuvi Monitor frontend entry point: boot, auth, routing, live indicator.
import { h, icon, toast, clear } from './dom.js';
import { api, onAuthRequired } from './api.js';
import * as store from './store.js';
import * as prefs from './prefs.js';
import * as drawer from './settings.js';
import { showLoginPage, showLoginModal } from './login.js';
import * as dashboard from './views/dashboard.js';
import * as sensorView from './views/sensor.js';
import * as compare from './views/compare.js';

const main = document.getElementById('main');
const liveEl = document.getElementById('live');
const authBtn = document.getElementById('auth-btn');
const settingsBtn = document.getElementById('settings-btn');

let unmount = null;
let started = false;
let loginShown = false;

/* ---------------------------------------------------------------- router */

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/';
  let m;
  if ((m = /^\/sensor\/([^/?]+)/.exec(hash))) return { name: 'sensor', params: { mac: decodeURIComponent(m[1]) } };
  if (hash.startsWith('/compare')) return { name: 'compare', params: {} };
  return { name: 'dashboard', params: {} };
}

function route() {
  if (!started) return;
  const r = parseRoute();
  if (unmount) { try { unmount(); } catch (e) { console.error(e); } unmount = null; }
  for (const a of document.querySelectorAll('[data-nav]')) {
    const on = a.dataset.nav === r.name;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const view = { dashboard, sensor: sensorView, compare }[r.name];
  unmount = view.mount(main, r.params);
  main.classList.remove('view-enter');
  void main.offsetWidth;
  main.classList.add('view-enter');
  window.scrollTo(0, 0);
  if (r.name === 'dashboard') document.title = 'Ruuvi Monitor';
  if (r.name === 'compare') document.title = 'Compare · Ruuvi Monitor';
}

/* ---------------------------------------------------------------- live indicator */

function paintLive() {
  const st = store.getStatus()?.collector;
  const conn = store.getConn();
  let tone = 'muted', text = 'Connecting…', title = '';
  if (conn === 'offline') { tone = 'danger'; text = 'Server offline'; title = 'Cannot reach the web service'; }
  else if (st?.state === 'no_adapter') { tone = 'danger'; text = 'No adapter'; title = st.message || 'No Bluetooth adapter found'; }
  else if (st?.state === 'error') { tone = 'danger'; text = 'Collector error'; title = st.message || ''; }
  else if (st?.stale) { tone = 'warn'; text = 'Collector stale'; title = 'No collector heartbeat for over 30 s'; }
  else if (st?.state === 'scanning') {
    tone = 'ok';
    text = conn === 'polling' ? 'Live · polling' : conn === 'connecting' ? 'Reconnecting…' : 'Live';
    title = `Scanning${st.adapter ? ' on ' + st.adapter : ''} (${st.backend || 'hci'})`;
  } else if (st == null && conn !== 'connecting') { tone = 'muted'; text = 'Status unknown'; }
  liveEl.dataset.tone = tone;
  liveEl.querySelector('.live-text').textContent = text;
  liveEl.title = title;
}

function paintAuth() {
  const a = store.getStatus()?.auth;
  if (a?.enabled && a.readonly_public && !a.logged_in) {
    authBtn.hidden = false;
    authBtn.replaceChildren(icon('lock'), h('span', { text: 'Sign in' }));
  } else {
    authBtn.hidden = true;
  }
}

/* ---------------------------------------------------------------- auth */

async function afterLogin() {
  loginShown = false;
  await store.refreshStatus();
  paintAuth();
  if (!started) await start();
  else { await store.loadSettings(); route(); toast('Signed in', 'ok'); }
}

function requireLogin() {
  const a = store.getStatus()?.auth;
  if (a?.readonly_public && started) {
    if (!document.getElementById('modal').open) showLoginModal(afterLogin);
    return;
  }
  if (loginShown) return;
  loginShown = true;
  store.stopLive();
  if (unmount) { unmount(); unmount = null; }
  started = false;
  showLoginPage(main, afterLogin);
}

async function logout() {
  try { await api.logout(); } catch { /* ignore */ }
  drawer.close();
  location.reload();
}

/* ---------------------------------------------------------------- boot */

async function start() {
  started = true;
  document.body.classList.remove('is-login');
  store.loadSettings();
  route();
  try { store.setSensors(await api.sensors()); } catch (e) { if (e.status === 401) return; }
  store.startLive();
}

async function boot() {
  prefs.apply();
  settingsBtn.append(icon('gear'));
  settingsBtn.addEventListener('click', drawer.open);
  authBtn.addEventListener('click', () => showLoginModal(afterLogin));
  drawer.initDrawer();
  document.addEventListener('ruuvi:logout', logout);
  document.addEventListener('ruuvi:login', () => showLoginModal(afterLogin));
  document.addEventListener('keydown', (e) => {
    if (e.key === ',' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); drawer.open(); }
  });

  store.on('status', () => { paintLive(); paintAuth(); });
  store.on('conn', paintLive);
  onAuthRequired(requireLogin);
  window.addEventListener('hashchange', route);
  paintLive();

  const st = await store.refreshStatus();
  paintLive();
  paintAuth();
  if (st?.auth?.enabled && !st.auth.logged_in && !st.auth.readonly_public) {
    requireLogin();
    return;
  }
  await start();
}

boot().catch((e) => {
  console.error(e);
  clear(main).append(h('div.empty.empty-small', icon('alert', 'empty-icon'), h('h2.empty-title', { text: 'Something went wrong' }), h('p.empty-text', { text: String(e.message || e) })));
});
