// Login form (full page when viewing requires auth, modal in read-only public mode).
import { h, icon, clear } from './dom.js';
import { api } from './api.js';

function form(onSuccess) {
  const pw = h('input.input.input-lg', { type: 'password', id: 'login-pw', name: 'password', autocomplete: 'current-password', required: true, placeholder: 'Password' });
  const err = h('p.login-error', { role: 'alert' });
  const btn = h('button.btn.btn-primary.btn-block.btn-lg', { type: 'submit' }, h('span', { text: 'Sign in' }));
  const f = h('form.login-form',
    h('label.sr-only', { for: 'login-pw', text: 'Password' }),
    pw, err, btn);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    f.classList.remove('shake');
    try {
      await api.login(pw.value);
      pw.value = '';
      onSuccess();
    } catch (ex) {
      err.textContent = ex.status === 401 || ex.status === 403 ? 'Incorrect password.' : ex.message;
      void f.offsetWidth;
      f.classList.add('shake');
      pw.select();
    } finally { btn.disabled = false; }
  });
  return { el: f, focus: () => pw.focus() };
}

export function showLoginPage(main, onSuccess) {
  document.body.classList.add('is-login');
  const f = form(() => { document.body.classList.remove('is-login'); onSuccess(); });
  clear(main).append(h('section.login',
    h('div.login-card',
      h('img.login-mark', { src: 'favicon.svg', alt: '', width: 56, height: 56 }),
      h('h1.login-title', { text: 'Ruuvi Monitor' }),
      h('p.login-sub', { text: 'Sign in to view your sensors.' }),
      f.el)));
  f.focus();
}

export function showLoginModal(onSuccess) {
  const dlg = document.getElementById('modal');
  clear(dlg);
  const f = form(() => { dlg.close(); onSuccess(); });
  dlg.append(h('div.modal-body.modal-login',
    h('div.modal-head', h('h2.modal-title', icon('lock'), h('span', { text: 'Sign in to edit' })),
      h('button.icon-btn', { type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, icon('close'))),
    h('p.modal-text', { text: 'Viewing is public; changes require the admin password.' }),
    f.el));
  dlg.showModal();
  f.focus();
}
