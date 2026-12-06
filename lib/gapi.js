'use strict';
// Minimal Google Calendar v3 client (events only). All writes use sendUpdates=none: no invites or emails, ever.
const BASE = 'https://www.googleapis.com/calendar/v3';

class GApiError extends Error {
  constructor(status, reason, message) { super(message || reason || String(status)); this.status = status; this.reason = reason; }
}

function createGapi({ auth, fetchImpl, base = BASE, sleep = ms => new Promise(r => setTimeout(r, ms)), timeoutMs = 20000 }) {
  async function request(method, path, { query, body, headers } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) qs.set(k, String(v));
    const url = base + path + (qs.toString() ? '?' + qs.toString() : '');
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try {
        const token = await auth.getToken();
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          res = await fetchImpl(url, {
            method, signal: ctl.signal,
            headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
            body: body ? JSON.stringify(body) : undefined
          });
        } finally { clearTimeout(t); }
      } catch (e) {
        lastErr = new GApiError(0, 'network', e.message);
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 204) return { status: 204, json: null };
      let json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (res.ok) return { status: res.status, json };
      const reason = (json && json.error && ((json.error.errors && json.error.errors[0] && json.error.errors[0].reason) || json.error.status)) || String(res.status);
      const msg = json && json.error && json.error.message;
      if (res.status === 401 && attempt === 0) { auth.invalidate(); continue; }
      const rate = res.status === 429 || (res.status === 403 && /rateLimit|quotaExceeded/i.test(reason));
      if (rate || res.status >= 500) {
        lastErr = new GApiError(res.status, reason, msg);
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new GApiError(res.status, reason, msg);
    }
    throw lastErr || new GApiError(0, 'unknown');
  }

  const cal = id => '/calendars/' + encodeURIComponent(id) + '/events';
  return {
    email: auth.email,
    list: (calId, query) => request('GET', cal(calId), { query }),
    get: (calId, evId) => request('GET', cal(calId) + '/' + encodeURIComponent(evId)),
    insert: (calId, body) => request('POST', cal(calId), { query: { sendUpdates: 'none' }, body }),
    patch: (calId, evId, body, etag) => request('PATCH', cal(calId) + '/' + encodeURIComponent(evId), { query: { sendUpdates: 'none' }, body, headers: etag ? { 'If-Match': etag } : undefined }),
    del: (calId, evId) => request('DELETE', cal(calId) + '/' + encodeURIComponent(evId), { query: { sendUpdates: 'none' } })
  };
}

module.exports = { createGapi, GApiError };
