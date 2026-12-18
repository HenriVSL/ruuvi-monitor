// Tiny DOM helpers. Everything is built with createElement/textContent,
// so strings from the API (sensor names!) are never parsed as HTML.

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * h('div.card.is-x', {attrs}, ...children)
 * attrs: class, text, on{Event}, dataset {}, aria-*, any attribute. `style` is NOT
 * accepted as a string (CSP) — pass an object and it's applied via CSSOM.
 */
export function h(sel, attrs, ...children) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) {
    if (attrs != null) children.unshift(attrs);
    attrs = {};
  }
  const [tag, ...classes] = sel.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  applyAttrs(el, attrs);
  append(el, children);
  return el;
}

export function s(sel, attrs, ...children) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) {
    if (attrs != null) children.unshift(attrs);
    attrs = {};
  }
  const [tag, ...classes] = sel.split('.');
  const el = document.createElementNS(SVG_NS, tag);
  if (classes.length) el.setAttribute('class', classes.join(' '));
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function applyAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = !!v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function $(sel, root = document) { return root.querySelector(sel); }
export function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }

/* ---------------------------------------------------------------- icons */

// 24x24 stroke icons (hand-drawn, MIT-compatible: original to this project).
const ICONS = {
  thermo: 'M14 14.76V5a2 2 0 1 0-4 0v9.76a4 4 0 1 0 4 0z',
  drop: 'M12 3.2c3.3 4 6 7.3 6 10.6a6 6 0 0 1-12 0c0-3.3 2.7-6.6 6-10.6z',
  gauge: 'M12 20a8 8 0 1 1 8-8 M12 12l4-3 M4.9 17.1l1.4-1.4 M19.1 17.1l-1.4-1.4',
  battery: 'M3 8h15a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z M22 11v2',
  signal: 'M5 18v-2 M10 18v-6 M15 18V9 M20 18V5',
  gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  back: 'M15 18l-6-6 6-6',
  chevron: 'M9 18l6-6-6-6',
  close: 'M18 6L6 18 M6 6l12 12',
  edit: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  trash: 'M3 6h18 M8 6V4h8v2 M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6 M10 11v6 M14 11v6',
  eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  eyeoff: 'M17.9 17.9A10.1 10.1 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.1-5.9 M9.9 4.2A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.2 3.2 M14.1 14.1a3 3 0 1 1-4.2-4.2 M1 1l22 22',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9 M13.7 21a2 2 0 0 1-3.4 0',
  alert: 'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z M12 9v4 M12 17h.01',
  bt: 'M7 7l10 10-5 5V2l5 5L7 17',
  dew: 'M12 3.2c3.3 4 6 7.3 6 10.6a6 6 0 0 1-12 0c0-3.3 2.7-6.6 6-10.6z M9 14a3 3 0 0 0 3 3',
  wind: 'M3 8h11a3 3 0 1 0-3-3 M3 12h16a3 3 0 1 1-3 3 M3 16h7',
  lock: 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  compare: 'M3 17l6-6 4 4 8-8 M14 7h7v7',
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z',
  move: 'M5 9l-3 3 3 3 M9 5l3-3 3 3 M15 19l-3 3-3-3 M19 9l3 3-3 3 M2 12h20 M12 2v20',
  check: 'M20 6L9 17l-5-5',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 6v6l4 2',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 16v-4 M12 8h.01',
  reset: 'M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5',
};

export function icon(name, cls = '') {
  const d = ICONS[name] || ICONS.info;
  return s('svg', { class: 'icon ' + cls, viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true', focusable: 'false' },
    s('path', { d }));
}

/* ---------------------------------------------------------------- misc */

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Short toast message. kind: 'ok' | 'error' | 'info' */
export function toast(msg, kind = 'info') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const t = h('div.toast.toast-' + kind, { role: kind === 'error' ? 'alert' : 'status' },
    icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : 'info'), h('span', { text: msg }));
  host.append(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => {
    t.classList.remove('in');
    t.addEventListener('transitionend', () => t.remove(), { once: true });
    setTimeout(() => t.remove(), 600);
  }, kind === 'error' ? 6000 : 3200);
}

/**
 * Modal dialog built on <dialog>. Resolves true on confirm, false otherwise.
 */
export function confirmDialog({ title, body, confirmText = 'Confirm', danger = false, requireText = null }) {
  const dlg = document.getElementById('modal');
  clear(dlg);
  return new Promise((resolve) => {
    let input = null;
    const ok = h('button.btn' + (danger ? '.btn-danger' : '.btn-primary'), { type: 'submit', text: confirmText });
    const cancel = h('button.btn.btn-ghost', { type: 'button', text: 'Cancel', onclick: () => dlg.close('cancel') });
    const form = h('form.modal-body', { method: 'dialog' },
      h('h2.modal-title', { text: title }),
      typeof body === 'string' ? h('p.modal-text', { text: body }) : body,
    );
    if (requireText) {
      input = h('input.input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Type ' + requireText + ' to confirm', placeholder: requireText });
      ok.disabled = true;
      input.addEventListener('input', () => { ok.disabled = input.value.trim() !== requireText; });
      form.append(h('label.modal-confirm', h('span', 'Type ', h('code', { text: requireText }), ' to confirm'), input));
    }
    form.append(h('div.modal-actions', cancel, ok));
    form.addEventListener('submit', (e) => { e.preventDefault(); dlg.close('ok'); });
    dlg.append(form);
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    (input || cancel).focus();
  });
}
