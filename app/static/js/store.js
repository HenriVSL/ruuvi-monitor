// Shared app state + live updates (SSE with polling fallback).
import { api } from './api.js';

const state = {
  sensors: null,     // null = not loaded yet
  status: null,      // /api/status payload
  settings: { alerts: {} },
  conn: 'connecting', // connecting | live | polling | offline
};

const listeners = new Map(); // event -> Set<fn>

export function on(ev, fn) {
  if (!listeners.has(ev)) listeners.set(ev, new Set());
  listeners.get(ev).add(fn);
  return () => listeners.get(ev).delete(fn);
}
function emit(ev, data) { for (const fn of listeners.get(ev) || []) { try { fn(data); } catch (e) { console.error(e); } } }

export const getSensors = () => state.sensors;
export const getSensor = (mac) => state.sensors?.find((s) => s.mac === mac) || null;
export const getStatus = () => state.status;
export const getSettings = () => state.settings;
export const getConn = () => state.conn;

export function canEdit() {
  const a = state.status?.auth;
  if (a && typeof a.can_edit === 'boolean') return a.can_edit;
  return !a || !a.enabled || !!a.logged_in;
}

export function setSensors(list) {
  if (!Array.isArray(list)) return;
  state.sensors = list;
  emit('sensors', list);
}

/** Replace one sensor (e.g. after PATCH) without waiting for the stream. */
export function upsertSensor(s) {
  if (!state.sensors) return;
  const i = state.sensors.findIndex((x) => x.mac === s.mac);
  if (i >= 0) state.sensors[i] = { ...state.sensors[i], ...s };
  else state.sensors.push(s);
  emit('sensors', state.sensors);
}

export function removeSensor(mac) {
  if (!state.sensors) return;
  state.sensors = state.sensors.filter((s) => s.mac !== mac);
  emit('sensors', state.sensors);
}

export function setStatus(st) {
  state.status = st;
  emit('status', st);
}

function setCollector(c) {
  state.status = { ...(state.status || {}), collector: c };
  emit('status', state.status);
}

function setConn(c) {
  if (state.conn === c) return;
  state.conn = c;
  emit('conn', c);
}

export async function loadSettings() {
  try {
    const s = await api.settings();
    state.settings = s && typeof s === 'object' ? s : {};
  } catch { /* keep defaults */ }
  if (!state.settings.alerts || typeof state.settings.alerts !== 'object') state.settings.alerts = {};
  emit('settings', state.settings);
  return state.settings;
}

export async function saveSettings(next) {
  const saved = await api.putSettings(next);
  state.settings = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : next;
  if (!state.settings.alerts) state.settings.alerts = {};
  emit('settings', state.settings);
}

export async function refreshStatus() {
  try { setStatus(await api.status()); } catch (e) { if (e.status === 0) setConn('offline'); }
  return state.status;
}

/* ---------------------------------------------------------------- live stream */

let es = null;
let pollTimer = null;
let sseRetryTimer = null;
let statusTimer = null;
let sseFailures = 0;

export function startLive() {
  stopLive();
  openSSE();
  // Status is cheap; refresh it periodically even with SSE (heartbeat staleness).
  statusTimer = setInterval(refreshStatus, 15000);
}

export function stopLive() {
  if (es) { es.close(); es = null; }
  clearInterval(pollTimer); pollTimer = null;
  clearTimeout(sseRetryTimer); sseRetryTimer = null;
  clearInterval(statusTimer); statusTimer = null;
}

function openSSE() {
  if (!('EventSource' in window)) { startPolling(); return; }
  try {
    es = new EventSource('/api/stream', { withCredentials: true });
  } catch {
    startPolling();
    return;
  }
  let opened = false;
  es.addEventListener('open', () => {
    opened = true;
    sseFailures = 0;
    stopPolling();
    setConn('live');
  });
  es.addEventListener('sensors', (e) => {
    try { setSensors(JSON.parse(e.data)); } catch (err) { console.warn('bad sensors event', err); }
  });
  es.addEventListener('status', (e) => {
    try {
      const d = JSON.parse(e.data);
      // Accept either the full /api/status payload or just the collector object.
      if (d && d.collector) setStatus({ ...(state.status || {}), ...d });
      else if (d) setCollector(d);
    } catch (err) { console.warn('bad status event', err); }
  });
  es.addEventListener('error', () => {
    if (!es) return;
    // EventSource retries by itself while CONNECTING; give up after repeated failures.
    if (es.readyState === EventSource.CLOSED || !opened || ++sseFailures > 3) {
      es.close(); es = null;
      startPolling();
      // Try SSE again later.
      clearTimeout(sseRetryTimer);
      sseRetryTimer = setTimeout(openSSE, 60000);
    } else {
      setConn('connecting');
    }
  });
}

function startPolling() {
  if (pollTimer) return;
  setConn('polling');
  const tick = async () => {
    try {
      setSensors(await api.sensors());
      if (state.conn !== 'live') setConn('polling');
    } catch (e) {
      if (e.status === 0) setConn('offline');
    }
  };
  tick();
  pollTimer = setInterval(tick, 5000);
}

function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

/* ---------------------------------------------------------------- alerts */

/**
 * Returns a list of {field, kind:'min'|'max', limit, value} for thresholds the
 * sensor currently violates. Thresholds are stored in °C / % / hPa.
 */
export function alertsFor(sensor) {
  const cfg = state.settings?.alerts?.[sensor.mac];
  if (!cfg || typeof cfg !== 'object') return [];
  const out = [];
  for (const [field, lim] of Object.entries(cfg)) {
    if (!lim || typeof lim !== 'object') continue;
    const v = sensor[field];
    if (v == null) continue;
    if (lim.min != null && Number.isFinite(+lim.min) && v < +lim.min) out.push({ field, kind: 'min', limit: +lim.min, value: v });
    if (lim.max != null && Number.isFinite(+lim.max) && v > +lim.max) out.push({ field, kind: 'max', limit: +lim.max, value: v });
  }
  return out;
}

/* ---------------------------------------------------------------- colours */

/** Stable colour per sensor: user choice, else hashed into the theme series palette. */
const isHex = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);

/**
 * Stable colour per sensor: the user's choice, else the next free palette colour.
 * Auto colours are handed out in order of first_seen (then MAC), so they don't
 * shuffle when sensors are renamed/reordered, and colours already picked by
 * users are skipped while free ones remain.
 */
export function sensorColor(sensor, palette) {
  if (isHex(sensor?.color)) return sensor.color;
  const list = (state.sensors || []).slice();
  if (!list.some((s) => s.mac === sensor?.mac) && sensor) list.push(sensor);
  const taken = new Set(list.filter((s) => isHex(s.color)).map((s) => s.color.toLowerCase()));
  const free = palette.filter((c) => !taken.has(c.toLowerCase()));
  const pool = free.length ? free : palette;
  const auto = list.filter((s) => !isHex(s.color))
    .sort((a, b) => (a.first_seen || 0) - (b.first_seen || 0) || (a.mac < b.mac ? -1 : 1));
  const i = Math.max(0, auto.findIndex((s) => s.mac === sensor?.mac));
  return pool[i % pool.length];
}

export const displayName = (s) => (s?.name && s.name.trim()) || s?.mac || 'Sensor';
export const LOW_BATTERY_V = 2.5;
