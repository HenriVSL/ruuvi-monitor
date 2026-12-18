// Runs synchronously before first paint so the saved theme is applied without a flash.
// Kept as a classic external script because the CSP forbids inline scripts.
(function () {
  var root = document.documentElement;
  var prefs = {};
  try { prefs = JSON.parse(localStorage.getItem('ruuvi.prefs') || '{}') || {}; } catch (e) { prefs = {}; }
  try {
    // Debug/preview hook: ?theme=light (not persisted).
    var q = new URLSearchParams(location.search);
    if (q.get('theme')) prefs.theme = q.get('theme');
    if (q.get('density')) prefs.density = q.get('density');
  } catch (e) { /* ignore */ }
  var themes = ['midnight', 'graphite', 'fjord', 'ember', 'oled', 'light'];
  if (themes.indexOf(prefs.theme) >= 0) root.setAttribute('data-theme', prefs.theme);
  if (prefs.density === 'compact') root.setAttribute('data-density', 'compact');
  if (typeof prefs.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(prefs.accent)) {
    root.style.setProperty('--accent', prefs.accent);
    var n = parseInt(prefs.accent.slice(1), 16);
    var lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    root.style.setProperty('--accent-ink', lum > 0.6 ? '#0b0f17' : '#ffffff');
  }
})();
