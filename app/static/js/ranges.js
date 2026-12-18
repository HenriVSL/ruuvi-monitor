// Time range picker shared by the detail and compare views.
import { h } from './dom.js';

export const RANGES = [
  { id: '1h', label: '1H', secs: 3600 },
  { id: '6h', label: '6H', secs: 6 * 3600 },
  { id: '24h', label: '24H', secs: 86400 },
  { id: '7d', label: '7D', secs: 7 * 86400 },
  { id: '30d', label: '30D', secs: 30 * 86400 },
  { id: '1y', label: '1Y', secs: 365 * 86400 },
];

function toLocalInput(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * rangePicker({ value, onChange }) → { el, get() → {id, from, to}, set(id) }
 * onChange receives {id, from, to}. For presets, from/to are computed at call time.
 */
export function rangePicker({ value = '24h', onChange }) {
  let current = RANGES.some((r) => r.id === value) ? value : '24h';
  let custom = null;
  const now = () => Math.floor(Date.now() / 1000);

  const fromIn = h('input.input.input-sm', { type: 'datetime-local', 'aria-label': 'From' });
  const toIn = h('input.input.input-sm', { type: 'datetime-local', 'aria-label': 'To' });
  const apply = h('button.btn.btn-primary.btn-sm', { type: 'submit', text: 'Apply' });
  const customForm = h('form.range-custom', { hidden: true }, fromIn, h('span.range-sep', { text: '→' }), toIn, apply);
  customForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = Math.floor(new Date(fromIn.value).getTime() / 1000);
    const t = Math.floor(new Date(toIn.value).getTime() / 1000);
    if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f) { toIn.setCustomValidity('End must be after start'); toIn.reportValidity(); return; }
    toIn.setCustomValidity('');
    custom = { from: f, to: t };
    onChange?.(get());
  });

  const buttons = [...RANGES, { id: 'custom', label: 'Custom' }].map((r) =>
    h('button.seg-btn', {
      type: 'button',
      role: 'radio',
      'aria-checked': String(r.id === current),
      text: r.label,
      dataset: { id: r.id },
      onclick: () => select(r.id),
    }));
  const seg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Time range' }, buttons);
  seg.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = buttons.findIndex((b) => b.dataset.id === current);
    const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[j].focus();
    select(buttons[j].dataset.id);
  });
  const el = h('div.range', seg, customForm);

  function paint() {
    buttons.forEach((b) => {
      const on = b.dataset.id === current;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    customForm.hidden = current !== 'custom';
  }

  function select(id) {
    if (id === 'custom') {
      const g = get();
      fromIn.value = toLocalInput(g.from);
      toIn.value = toLocalInput(g.to);
      current = 'custom';
      paint();
      fromIn.focus();
      return;
    }
    current = id;
    custom = null;
    paint();
    onChange?.(get());
  }

  function get() {
    if (current === 'custom' && custom) return { id: 'custom', ...custom };
    const r = RANGES.find((x) => x.id === current) || RANGES[2];
    const t = now();
    return { id: r.id, from: t - r.secs, to: t };
  }

  paint();
  return { el, get, set: select };
}
