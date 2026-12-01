const TOKEN_KEY = 'cc_token';

function readToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

export const state = {
  token: readToken(),
  user: null,
  site: null,
  online: navigator.onLine,
};

export function setToken(t) {
  state.token = t || '';
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers,
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    const err = new Error(navigator.onLine ? '暂时连不上服务器，请稍后重试' : '现在没有网络，内容还保留着，联网后再试吧');
    err.code = 'NETWORK_ERROR';
    throw err;
  }
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    if (res.status === 401 && state.token && !path.startsWith('/auth/login')) {
      setToken('');
      state.user = null;
    }
    const err = new Error((data && data.error) || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let mePromise = null;
export async function loadMe({ force = false } = {}) {
  if (!state.token) {
    state.user = null;
    return null;
  }
  if (mePromise && !force) return mePromise;
  mePromise = (async () => {
    try {
      state.user = await api('/auth/me');
    } catch (e) {
      if (e.code === 'NETWORK_ERROR' || e.name === 'AbortError') throw e;
      state.user = null;
    } finally {
      mePromise = null;
    }
    return state.user;
  })();
  return mePromise;
}

let sitePromise = null;
export async function loadSite({ force = false } = {}) {
  if (state.site && !force) return state.site;
  if (sitePromise && !force) return sitePromise;
  sitePromise = (async () => {
    try {
      state.site = await api('/site');
      return state.site;
    } finally {
      sitePromise = null;
    }
  })();
  return sitePromise;
}

export function logout() {
  setToken('');
  state.user = null;
}

window.addEventListener('online', () => { state.online = true; });
window.addEventListener('offline', () => { state.online = false; });
