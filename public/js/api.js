const TOKEN_KEY = 'cc_token';
/** 单次请求超时：网络半开时不能让页面永远停在 loading */
const REQUEST_TIMEOUT = 20000;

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

  // 组合「调用方取消」与「超时」两个信号（不支持 AbortSignal.any 的老浏览器退回只传调用方信号）
  let sig = signal;
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT);
    sig = signal && AbortSignal.any ? AbortSignal.any([signal, timeoutSignal]) : signal || timeoutSignal;
  }

  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers,
      signal: sig,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    const err = new Error(
      e.name === 'TimeoutError'
        ? '请求超时了，请检查网络后重试'
        : navigator.onLine
          ? '暂时连不上服务器，请稍后重试'
          : '现在没有网络，内容还保留着，联网后再试吧'
    );
    err.code = 'NETWORK_ERROR';
    throw err;
  }

  // 服务端滑动续期：把新令牌悄悄换掉，用户不会在第七天被踢下线
  const fresh = res.headers.get('X-Refresh-Token');
  if (fresh) setToken(fresh);

  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    if (res.status === 401 && state.token) {
      const gone = state.token;
      setToken('');
      state.user = null;
      // 只有「本来有令牌」才广播掉线；登录接口自己会处理错误
      if (gone && !path.startsWith('/auth/login')) window.dispatchEvent(new CustomEvent('cc:unauthorized'));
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
