// Local (per-browser) UI preferences, persisted in localStorage.

const KEY = 'ruuvi.prefs';

export const THEMES = [
  { id: 'midnight', name: 'Midnight', swatch: ['#0b0f17', '#151c2b', '#6ea8ff'] },
  { id: 'graphite', name: 'Graphite', swatch: ['#111214', '#1c1d21', '#f2a93b'] },
  { id: 'fjord', name: 'Fjord', swatch: ['#242933', '#2e3440', '#88c0d0'] },
  { id: 'ember', name: 'Ember', swatch: ['#00222b', '#073642', '#e8793a'] },
  { id: 'oled', name: 'OLED', swatch: ['#000000', '#0c0c0c', '#2dd4bf'] },
  { id: 'light', name: 'Light', swatch: ['#f3f5f9', '#ffffff', '#2563eb'] },
];

export const ACCENTS = ['#6ea8ff', '#2dd4bf', '#34d399', '#a3e635', '#f2a93b', '#e8793a', '#f472b6', '#a78bfa'];

const DEFAULTS = {
  theme: 'midnight',
  accent: null,            // null = theme default
  tempUnit: 'C',           // C | F
  pressureUnit: 'hPa',     // hPa | inHg | mmHg
  density: 'comfortable',  // comfortable | compact
  showHidden: false,
  sparklines: true,
  smoothing: 'light',      // off | light | medium | strong — chart line smoothing
  range: '24h',            // last used range in the detail view
  compareField: 'temperature',
  compareRange: '24h',
};

let saved = load();
// Preview overrides from the URL (?theme=light&density=compact) — applied but never persisted.
const overrides = {};
try {
  const q = new URLSearchParams(location.search);
  if (THEMES.some((t) => t.id === q.get('theme'))) overrides.theme = q.get('theme');
  if (q.get('density')) overrides.density = q.get('density');
} catch { /* ignore */ }
const listeners = new Set();

function load() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { s = {}; }
  const p = { ...DEFAULTS, ...s };
  if (!THEMES.some((t) => t.id === p.theme)) p.theme = DEFAULTS.theme;
  return p;
}

export function get(key) { return key in overrides ? overrides[key] : saved[key]; }
export function all() { return { ...saved, ...overrides }; }

export function set(patch) {
  for (const k of Object.keys(patch)) delete overrides[k];
  saved = { ...saved, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* private mode etc. */ }
  apply();
  const cur = all();
  for (const fn of listeners) fn(patch, cur);
}

export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function inkFor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.6 ? '#0b0f17' : '#ffffff';
}

export function apply() {
  const prefs = all();
  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.dataset.density = prefs.density === 'compact' ? 'compact' : 'comfortable';
  if (prefs.accent && /^#[0-9a-fA-F]{6}$/.test(prefs.accent)) {
    root.style.setProperty('--accent', prefs.accent);
    root.style.setProperty('--accent-ink', inkFor(prefs.accent));
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-ink');
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', cssVar('--bg') || '#0b0f17');
}

/** Read a resolved CSS custom property from :root. */
export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
