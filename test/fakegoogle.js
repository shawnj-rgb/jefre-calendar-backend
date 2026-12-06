'use strict';
const crypto = require('crypto');

function mergePatch(t, p) {
  for (const [k, v] of Object.entries(p)) {
    if (v === null) delete t[k];
    else if (typeof v === 'object' && !Array.isArray(v)) { t[k] = mergePatch(t[k] && typeof t[k] === 'object' ? t[k] : {}, v); }
    else t[k] = v;
  }
  return t;
}

class FakeGoogle {
  constructor() {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.keyJson = JSON.stringify({
      type: 'service_account', client_email: 'sync@test.iam.gserviceaccount.com', private_key_id: 'kid1',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.test/token'
    });
    this.cals = {}; this.calls = []; this.tokenCalls = 0; this.failures = []; this.tokenLife = 3600;
    this.seq = 0; this.n = 0;
    this.fetch = this.fetch.bind(this);
  }
  addCal(id, shared = true) { this.cals[id] = { shared, events: new Map(), changes: [], expireTokens: false }; return this.cals[id]; }
  _touch(c, ev) { ev.updated = new Date().toISOString(); ev.etag = `"e${++this.n}"`; c.changes.push({ seq: ++this.seq, id: ev.id }); }
  seed(calId, ev) { const c = this.cals[calId]; const e = { status: 'confirmed', ...ev }; this._touch(c, e); c.events.set(e.id, e); return e; }
  externalPatch(calId, id, p) { const c = this.cals[calId]; mergePatch(c.events.get(id), p); this._touch(c, c.events.get(id)); }
  externalDelete(calId, id) { const c = this.cals[calId]; const e = c.events.get(id); e.status = 'cancelled'; this._touch(c, e); }
  failNext(match, status, times = 1, reason) { this.failures.push({ match, status, times, reason }); }
  res(status, json, headers = {}) {
    return { ok: status >= 200 && status < 300, status, headers: { get: k => headers[k] }, json: async () => json, text: async () => JSON.stringify(json) };
  }
  err(status, reason, message) { return this.res(status, { error: { code: status, message: message || reason, errors: [{ reason }] } }); }

  async fetch(url, init = {}) {
    const u = new URL(url); const method = (init.method || 'GET').toUpperCase();
    if (u.host === 'oauth2.test') {
      this.tokenCalls++;
      const a = new URLSearchParams(init.body).get('assertion');
      const [h, c, s] = a.split('.');
      const claim = JSON.parse(Buffer.from(c, 'base64url').toString());
      if (claim.iss !== 'sync@test.iam.gserviceaccount.com' || claim.scope !== 'https://www.googleapis.com/auth/calendar.events' || claim.aud !== 'https://oauth2.test/token') return this.res(400, { error: 'invalid_grant' });
      return this.res(200, { access_token: 'tok' + this.tokenCalls, expires_in: this.tokenLife });
    }
    const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(u.pathname);
    this.calls.push({ method, path: decodeURIComponent(u.pathname), q: Object.fromEntries(u.searchParams), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined });
    if (!m) return this.err(404, 'notFound');
    if (!/^Bearer tok\d+$/.test((init.headers || {}).Authorization || '')) return this.err(401, 'authError');
    for (const f of this.failures) if (f.times > 0 && f.match.test(method + ' ' + u.pathname)) { f.times--; return f.status === 'net' ? Promise.reject(new Error('socket hang up')) : this.err(f.status, f.reason || 'backendError'); }
    const calId = decodeURIComponent(m[1]); const evId = m[2] && decodeURIComponent(m[2]);
    const c = this.cals[calId];
    if (!c || !c.shared) return this.err(404, 'notFound', 'Not Found');
    const body = init.body ? JSON.parse(init.body) : undefined;
    const q = u.searchParams;
    if (!evId && method === 'GET') {
      let items = [], next;
      if (q.get('syncToken')) {
        if (c.expireTokens) { c.expireTokens = false; return this.err(410, 'fullSyncRequired'); }
        const since = Number(q.get('syncToken').replace('st', ''));
        const ids = [...new Set(c.changes.filter(x => x.seq > since).map(x => x.id))];
        items = ids.map(id => c.events.get(id));
      } else {
        items = [...c.events.values()].filter(e => e.status !== 'cancelled');
        if (q.get('timeMin')) items = items.filter(e => new Date((e.start.dateTime || e.start.date + 'T00:00:00Z')) >= new Date(q.get('timeMin')));
        if (q.get('timeMax')) items = items.filter(e => new Date((e.start.dateTime || e.start.date + 'T00:00:00Z')) <= new Date(q.get('timeMax')));
      }
      const pt = Number(q.get('pageToken') || 0); const size = Number(q.get('maxResults') || 250);
      const page = items.slice(pt, pt + size);
      const out = { items: JSON.parse(JSON.stringify(page)) };
      if (pt + size < items.length) out.nextPageToken = String(pt + size); else out.nextSyncToken = 'st' + this.seq;
      return this.res(200, out);
    }
    if (!evId && method === 'POST') {
      if (c.events.has(body.id)) return this.err(409, 'duplicate', 'The requested identifier already exists.');
      const e = { status: 'confirmed', ...JSON.parse(JSON.stringify(body)), organizer: { self: true }, creator: { self: true } };
      this._touch(c, e); c.events.set(e.id, e);
      return this.res(200, JSON.parse(JSON.stringify(e)));
    }
    const e = c.events.get(evId);
    if (method === 'GET') return e ? this.res(200, JSON.parse(JSON.stringify(e))) : this.err(404, 'notFound');
    if (method === 'PATCH') {
      if (!e || e.status === 'cancelled') return this.err(404, 'notFound');
      const im = (init.headers || {})['If-Match'];
      if (im && im !== e.etag) return this.err(412, 'conditionNotMet', 'Precondition Failed');
      if ((body.start && body.start.date && body.start.dateTime) ) return this.err(400, 'invalid', 'bad start');
      mergePatch(e, JSON.parse(JSON.stringify(body)));
      this._touch(c, e);
      return this.res(200, JSON.parse(JSON.stringify(e)));
    }
    if (method === 'DELETE') {
      if (!e) return this.err(404, 'notFound');
      if (e.status === 'cancelled') return this.err(410, 'deleted', 'Resource has been deleted');
      e.status = 'cancelled'; this._touch(c, e);
      for (const x of c.events.values()) if (x.recurringEventId === e.id && x.status !== 'cancelled') { x.status = 'cancelled'; this._touch(c, x); }
      return this.res(204, null);
    }
    return this.err(405, 'bad');
  }
}
module.exports = { FakeGoogle };
