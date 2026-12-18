// Thin fetch wrapper for the Ruuvi Monitor HTTP API (see SPEC.md).

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const authListeners = new Set();
/** Called with the failing request when the server answers 401. */
export function onAuthRequired(fn) { authListeners.add(fn); }

async function request(method, path, body, { quiet401 = false } = {}) {
  const init = {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new ApiError(0, 'Network error — is the server reachable?');
  }
  if (res.status === 401) {
    if (!quiet401) for (const fn of authListeners) fn(path);
    throw new ApiError(401, 'Sign in required');
  }
  const ct = res.headers.get('content-type') || '';
  let data = null;
  if (res.status !== 204) {
    data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text().catch(() => '');
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    if (data && typeof data === 'object') {
      const d = data.detail ?? data.error ?? data.message;
      if (typeof d === 'string') msg = d;
      else if (Array.isArray(d) && d[0]?.msg) msg = d[0].msg;
    }
    if (res.status === 429) msg = 'Too many attempts — please wait a few minutes and try again.';
    if (res.status === 403) msg = (typeof data?.detail === 'string' && data.detail) || 'Not allowed';
    throw new ApiError(res.status, msg, data);
  }
  return data;
}

const enc = encodeURIComponent;
const qs = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '')
  .map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');

export const api = {
  status: () => request('GET', '/api/status', undefined, { quiet401: true }),
  sensors: () => request('GET', '/api/sensors'),
  patchSensor: (mac, patch) => request('PATCH', `/api/sensors/${enc(mac)}`, patch),
  deleteSensor: (mac) => request('DELETE', `/api/sensors/${enc(mac)}`),
  history: (mac, { from, to, fields, resolution = 'auto' }) =>
    request('GET', `/api/sensors/${enc(mac)}/history?` + qs({ from, to, fields: fields.join(','), resolution })),
  multiHistory: ({ from, to, field, resolution = 'auto' }) =>
    request('GET', '/api/history?' + qs({ from, to, field, resolution })),
  exportUrl: (mac, from, to) => `/api/sensors/${enc(mac)}/export.csv?` + qs({ from, to }),
  settings: () => request('GET', '/api/settings'),
  putSettings: (obj) => request('PUT', '/api/settings', obj),
  login: (password) => request('POST', '/api/login', { password }, { quiet401: true }),
  logout: () => request('POST', '/api/logout', {}),
};
