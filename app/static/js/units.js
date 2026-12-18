// Unit conversion and formatting. The API always speaks °C, %RH, hPa, V, dBm.
import * as prefs from './prefs.js';

const HPA_TO = { hPa: 1, inHg: 0.0295299830714, mmHg: 0.750061683 };
const P_DIGITS = { hPa: 1, inHg: 2, mmHg: 1 };

export const toTemp = (c) => (c == null ? null : prefs.get('tempUnit') === 'F' ? c * 9 / 5 + 32 : c);
export const fromTemp = (v) => (v == null ? null : prefs.get('tempUnit') === 'F' ? (v - 32) * 5 / 9 : v);
/** Temperature *difference* (for deltas): no offset. */
export const toTempDelta = (c) => (c == null ? null : prefs.get('tempUnit') === 'F' ? c * 9 / 5 : c);
export const tempUnit = () => (prefs.get('tempUnit') === 'F' ? '°F' : '°C');

export const toPressure = (hpa) => (hpa == null ? null : hpa * (HPA_TO[prefs.get('pressureUnit')] || 1));
export const fromPressure = (v) => (v == null ? null : v / (HPA_TO[prefs.get('pressureUnit')] || 1));
export const pressureUnit = () => (HPA_TO[prefs.get('pressureUnit')] ? prefs.get('pressureUnit') : 'hPa');

/**
 * Field catalogue. `conv` converts an API value to display units, `inv` back.
 */
export const FIELDS = {
  temperature: { label: 'Temperature', short: 'Temp', icon: 'thermo', unit: tempUnit, conv: toTemp, inv: fromTemp, digits: () => 1 },
  humidity: { label: 'Humidity', short: 'Humidity', icon: 'drop', unit: () => '%', conv: (v) => v, inv: (v) => v, digits: () => 1 },
  pressure: { label: 'Pressure', short: 'Pressure', icon: 'gauge', unit: pressureUnit, conv: toPressure, inv: fromPressure, digits: () => P_DIGITS[pressureUnit()] },
  battery: { label: 'Battery', short: 'Battery', icon: 'battery', unit: () => 'V', conv: (v) => v, inv: (v) => v, digits: () => 2 },
  rssi: { label: 'Signal', short: 'RSSI', icon: 'signal', unit: () => 'dBm', conv: (v) => v, inv: (v) => v, digits: () => 0 },
  dew_point: { label: 'Dew point', short: 'Dew pt', icon: 'dew', unit: tempUnit, conv: toTemp, inv: fromTemp, digits: () => 1 },
  abs_humidity: { label: 'Abs. humidity', short: 'Abs hum', icon: 'drop', unit: () => 'g/m³', conv: (v) => v, inv: (v) => v, digits: () => 1 },
  co2: { label: 'CO₂', short: 'CO₂', icon: 'wind', unit: () => 'ppm', conv: (v) => v, inv: (v) => v, digits: () => 0 },
  pm25: { label: 'PM2.5', short: 'PM2.5', icon: 'wind', unit: () => 'µg/m³', conv: (v) => v, inv: (v) => v, digits: () => 1 },
  voc: { label: 'VOC index', short: 'VOC', icon: 'wind', unit: () => '', conv: (v) => v, inv: (v) => v, digits: () => 0 },
  nox: { label: 'NOx index', short: 'NOx', icon: 'wind', unit: () => '', conv: (v) => v, inv: (v) => v, digits: () => 0 },
  luminosity: { label: 'Light', short: 'Light', icon: 'info', unit: () => 'lx', conv: (v) => v, inv: (v) => v, digits: () => 0 },
};

export const AQ_FIELDS = ['co2', 'pm25', 'voc', 'nox', 'luminosity'];

/** Converted numeric value for display (or null). */
// Smallest y-axis span (base units: °C, %, hPa, V, dBm) so sensor noise isn't blown up
// to full chart height.
const MIN_SPAN = { temperature: 1, humidity: 4, pressure: 1, battery: 0.1, rssi: 10, dew_point: 1, abs_humidity: 1 };
export function minSpan(field) {
  const s = MIN_SPAN[field];
  if (!s) return 0;
  const a = conv(field, 0), b = conv(field, s);
  return a == null || b == null ? s : Math.abs(b - a);
}

export function conv(field, v) {
  const f = FIELDS[field];
  if (v == null || !Number.isFinite(v)) return null;
  return f ? f.conv(v) : v;
}

/** "21.4" — number only, converted, localised minus sign. */
export function num(field, v, digits) {
  const x = conv(field, v);
  if (x == null) return '–';
  const d = digits ?? FIELDS[field]?.digits() ?? 1;
  return fmtNumber(x, d);
}

export function fmtNumber(x, d = 1) {
  if (x == null || !Number.isFinite(x)) return '–';
  const s = x.toFixed(d);
  // avoid "-0.0"
  const z = Number(s) === 0 ? (0).toFixed(d) : s;
  return z.replace('-', '−');
}

/** "21.4 °C" */
export function fmt(field, v, digits) {
  const n = num(field, v, digits);
  if (n === '–') return n;
  const u = FIELDS[field]?.unit() || '';
  return u ? (u === '%' ? n + ' %' : n + ' ' + u) : n;
}

export function unit(field) { return FIELDS[field]?.unit() || ''; }

/* ---------------------------------------------------------------- time */

export function ago(ts, now = Date.now() / 1000) {
  if (!ts) return 'never';
  const d = Math.max(0, Math.round(now - ts));
  if (d < 5) return 'just now';
  if (d < 60) return d + ' s ago';
  if (d < 3600) return Math.floor(d / 60) + ' min ago';
  if (d < 86400) return Math.floor(d / 3600) + ' h ago';
  return Math.floor(d / 86400) + ' d ago';
}

const dtf = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const tf = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dtfShort = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export const fmtDateTime = (ts) => (ts ? dtf.format(new Date(ts * 1000)) : '–');
export const fmtTime = (ts) => tf.format(new Date(ts * 1000));
export const fmtShort = (ts) => dtfShort.format(new Date(ts * 1000));
