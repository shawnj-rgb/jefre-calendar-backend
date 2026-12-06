'use strict';
/*
 * JefreCalendar backend v2 (phase 1: persistence + lockdown)
 *  - data lives in DATA_DIR (a Render persistent disk, e.g. /var/data)
 *  - atomic writes (tmp file + rename), daily dated backups, last 14 kept
 *  - every /api route needs  Authorization: Bearer <FAMILY_API_TOKEN>
 *  - CORS limited to the Netlify site
 *  - secret iCal URLs are kept in private.json on the disk and never returned;
 *    the display reads calendars through GET /api/ical/:id
 *  - stale-overwrite guard: POST /api/data must carry baseRev == current rev
 * Phase 2: two-way Google Calendar sync through a service account (lib/sync.js).
 *  - Google events are mirrored server-side and merged into GET /api/data / GET /api/events
 *  - event writes go POST/PATCH/DELETE /api/events through an outbox with retry
 *  - any calendar whose API access is not working yet falls back to its iCal feed
 */
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const compression = require('compression');
const { createAuth } = require('./lib/gauth');
const { createGapi } = require('./lib/gapi');
const { SyncManager, HttpError } = require('./lib/sync');

const ICAL_PREFIX = 'https://calendar.google.com/calendar/ical/';
const DEFAULT_ORIGINS = ['https://dashing-figolla-20d03a.netlify.app'];
const KEEP_BACKUPS = 14;
const ICAL_TTL_MS = 5 * 60 * 1000;

const DEFAULT_DATA = () => ({
  members: [
    { id: 'mom', name: 'Mom', color: '#ec4899', emoji: '👩', points: 0, isParent: true },
    { id: 'dad', name: 'Dad', color: '#3b82f6', emoji: '👨', points: 0, isParent: true },
    { id: 'alex', name: 'Alex', color: '#22c55e', emoji: '👦', points: 0, isParent: false },
    { id: 'harper', name: 'Harper', color: '#f59e0b', emoji: '👦', points: 0, isParent: false }
  ],
  events: [],
  googleCals: [],
  rewards: [],
  behavior: {},
  completedDates: {}
});

function todayET(now = new Date()) {
  // YYYY-MM-DD in America/New_York
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
}

function atomicWrite(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function isMountPoint(dir) {
  try {
    const a = fs.statSync(dir);
    const b = fs.statSync(path.join(dir, '..'));
    return a.dev !== b.dev;
  } catch (e) {
    return false;
  }
}

// a calendar that can be synced two-way through the service account (not an imported/holiday feed)
function isTwoWayId(cid) {
  return typeof cid === 'string' && /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(cid) && cid.length <= 254 &&
    !/@import\.calendar\.google\.com$/.test(cid) && !/#holiday@|@holiday\.calendar\.google\.com$/.test(cid);
}

function tokenOk(provided, expected) {
  if (!expected || !provided) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function createApp(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  const token = opts.token !== undefined ? opts.token : process.env.FAMILY_API_TOKEN;
  const origins = opts.origins || (process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_ORIGINS);
  const fetchImpl = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  const now = opts.now || (() => new Date());

  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true, mode: 0o700 });
  const DATA_FILE = path.join(dataDir, 'data.json');
  const PRIVATE_FILE = path.join(dataDir, 'private.json');
  const BACKUP_DIR = path.join(dataDir, 'backups');

  // ---- store ----------------------------------------------------------
  let store = null;    // { rev, updatedAt, data }
  let priv = { ical: {} };

  function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  }

  function load() {
    let s = readJson(DATA_FILE);
    if (!s) {
      // one-time import of the legacy ./data.json (pre-disk layout) if present
      const legacy = readJson(path.join(__dirname, 'data.json'));
      if (legacy && Array.isArray(legacy.members)) {
        s = { rev: 1, updatedAt: now().toISOString(), data: legacy };
      }
    }
    if (!s || !s.data) s = { rev: 0, updatedAt: null, data: DEFAULT_DATA() };
    store = s;
    stripExt(store.data);
    const p = readJson(PRIVATE_FILE);
    priv = p && p.ical ? p : { ical: {} };
    if (!priv.cals) priv.cals = {};
    // legacy data may still carry urls in googleCals: move them to the private store
    let dirty = migrateUrls(store.data);
    // v2: two-way calendars are addressed by calendar id; their secret iCal links are dropped.
    // Only read-only feeds (e.g. an imported soccer calendar) keep an iCal link.
    if (priv.v !== 2) {
      for (const [id, url] of Object.entries(priv.ical)) {
        const cid = calIdFromUrl(url);
        if (isTwoWayId(cid)) { priv.cals[id] = cid; delete priv.ical[id]; }
      }
      priv.v = 2;
      dirty = true;
    }
    if (dirty && (store.rev > 0 || Object.keys(priv.ical).length || Object.keys(priv.cals).length)) persist();
  }

  // Google-sourced events never live in the app blob; they come from the sync mirror
  function isExt(e) {
    return !!(e && (e.ext || e.googleCalId || (e.id && String(e.id).startsWith('g_'))));
  }
  function stripExt(data) {
    if (Array.isArray(data.events)) data.events = data.events.filter(e => !isExt(e));
  }

  function calIdFromUrl(url) {
    const m = /\/ical\/([^/]+)\//.exec(String(url || ''));
    try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
  }

  function migrateUrls(data) {
    let changed = false;
    if (!Array.isArray(data.googleCals)) data.googleCals = [];
    data.googleCals = data.googleCals.map(c => {
      if (c && typeof c.url === 'string' && c.url) {
        if (c.url.startsWith(ICAL_PREFIX)) priv.ical[c.id] = c.url;
        changed = true;
      }
      return { id: c.id, name: c.name };
    });
    return changed;
  }

  function persist() {
    atomicWrite(DATA_FILE, JSON.stringify(store, null, 2));
    atomicWrite(PRIVATE_FILE, JSON.stringify(priv, null, 2));
    ensureDailyBackup();
  }

  function ensureDailyBackup() {
    const day = todayET(now());
    const bFile = path.join(BACKUP_DIR, `data-${day}.json`);
    // always refresh today's backup with the latest state (so it reflects the end of the day)
    atomicWrite(bFile, JSON.stringify(store, null, 2));
    atomicWrite(path.join(BACKUP_DIR, `private-${day}.json`), JSON.stringify(priv, null, 2));
    try {
      const g = path.join(dataDir, 'gcal.json');
      if (fs.existsSync(g)) fs.copyFileSync(g, path.join(BACKUP_DIR, `gcal-${day}.json`));
    } catch (e) { /* best effort */ }
    for (const prefix of ['data-', 'private-', 'gcal-']) {
      const files = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith(prefix) && f.endsWith('.json')).sort();
      while (files.length > KEEP_BACKUPS) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    }
  }

  function publicData() {
    const d = store.data;
    return {
      ...d,
      googleCals: (d.googleCals || []).map(c => ({ id: c.id, name: c.name, url: '', hasUrl: !!priv.ical[c.id], calendarId: priv.cals[c.id] || '', twoWay: !!priv.cals[c.id] })),
      rev: store.rev,
      updatedAt: store.updatedAt
    };
  }

  load();
  if (store.rev > 0) ensureDailyBackup();

  // ---- google sync manager --------------------------------------------
  function calDefs() {
    const out = [];
    for (const c of (store.data.googleCals || [])) {
      const id = String(c.id);
      if (priv.cals[id]) out.push({ entryId: id, name: c.name || '', calendarId: priv.cals[id], kind: 'api' });
      else if (priv.ical[id]) out.push({ entryId: id, name: c.name || '', calendarId: calIdFromUrl(priv.ical[id]), kind: 'feed' });
    }
    return out;
  }

  const icalCache = new Map(); // id -> { at, text, pending }
  async function getIcalText(id) {
    const url = priv.ical[id];
    if (!url) throw new HttpError(404, 'unknown calendar');
    if (!fetchImpl) throw new HttpError(500, 'fetch unavailable');
    const hit = icalCache.get(id);
    if (hit && hit.text && now().getTime() - hit.at < ICAL_TTL_MS) return { text: hit.text };
    let p = hit && hit.pending;
    if (!p) {
      p = (async () => {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 25000);
        try {
          const r = await fetchImpl(url, { headers: { 'User-Agent': 'JefreCalendar/2.0' }, signal: ctl.signal, redirect: 'follow' });
          if (!r.ok) throw new Error('upstream ' + r.status);
          const text = await r.text();
          if (!text.includes('BEGIN:VCALENDAR')) throw new Error('not a calendar');
          icalCache.set(id, { at: now().getTime(), text });
          return text;
        } finally {
          clearTimeout(t);
          const cur = icalCache.get(id);
          if (cur && cur.pending) delete cur.pending;
        }
      })();
      icalCache.set(id, { ...(hit || {}), pending: p });
    }
    try {
      return { text: await p };
    } catch (e) {
      const stale = icalCache.get(id);
      if (stale && stale.text) return { text: stale.text, stale: true };
      console.error('ical fetch failed for', id, e.message);   // never log the URL
      throw e;
    }
  }

  let gapi = opts.gapi || null;
  if (!gapi && opts.sync !== false) {
    const auth = createAuth({ keyJson: opts.googleKey !== undefined ? opts.googleKey : process.env.GOOGLE_SA_KEY, fetchImpl });
    if (auth) gapi = createGapi({ auth, fetchImpl, sleep: opts.sleep });
  }
  const sync = new SyncManager({
    dir: dataDir, gapi, getDefs: calDefs, getMembers: () => store.data.members || [],
    getIcs: async id => (await getIcalText(id)).text,
    now: () => now().getTime(), atomicWrite, pollMs: opts.pollMs, flushMs: opts.flushMs,
    log: m => console.error(m)
  });

  // ---- app ------------------------------------------------------------
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(compression());
  app.use(cors({
    origin(origin, cb) {
      // no Origin header = not a browser (curl, health checks); the token still applies
      if (!origin || origins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600
  }));

  app.get('/healthz', (req, res) => {
    res.json({ ok: true, persistent: isMountPoint(dataDir), rev: store.rev });
  });

  app.get('/', (req, res) => res.send('Jefre Calendar Backend is running'));

  // browsers from other origins are refused outright on /api
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !origins.includes(origin)) return res.status(403).json({ error: 'origin not allowed' });
    next();
  });

  app.use('/api', (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    if (!token) return res.status(503).json({ error: 'server token not configured' });
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m || !tokenOk(m[1], token)) return res.status(401).json({ error: 'unauthorized' });
    next();
  });

  app.use(express.json({ limit: '10mb' }));

  const stampOf = () => `${sync.version}.${Math.floor(now().getTime() / 300000)}`;

  app.get('/api/data', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let ext = [];
    try { ext = await sync.getEvents(); } catch (e) { console.error('events merge failed', e.message); }
    const d = publicData();
    d.events = [...d.events, ...ext];
    d.stamp = stampOf();
    res.json(d);
  });

  // Google-sourced events only (the display refreshes just these about once a minute)
  app.get('/api/events', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const stamp = stampOf();
    if (req.query.since && String(req.query.since) === stamp) return res.json({ stamp, changed: false });
    try { res.json({ stamp, changed: true, events: await sync.getEvents() }); }
    catch (e) { res.status(500).json({ error: 'could not read events' }); }
  });

  app.post('/api/data', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'Invalid data' });
    if (!Array.isArray(body.members) || body.members.length === 0) return res.status(400).json({ error: 'members required' });
    if (!Array.isArray(body.events)) return res.status(400).json({ error: 'events required' });

    const baseRev = body.baseRev;
    if (!Number.isInteger(baseRev)) return res.status(400).json({ error: 'baseRev required' });
    if (baseRev !== store.rev) {
      return res.status(409).json({ error: 'stale', rev: store.rev, updatedAt: store.updatedAt });
    }

    // merge calendars: incoming urls go to the private store, entries without a url keep theirs
    const incoming = Array.isArray(body.googleCals) ? body.googleCals : [];
    const nextPriv = { v: 2, ical: {}, cals: {} };
    const nextCals = [];
    for (const c of incoming) {
      if (!c || c.id === undefined || c.id === null) continue;
      const id = String(c.id);
      const calId = typeof c.calendarId === 'string' ? c.calendarId.trim().toLowerCase() : '';
      if (calId) {
        if (!isTwoWayId(calId)) return res.status(400).json({ error: 'Calendar id must be an email address or a Google calendar id' });
        nextPriv.cals[id] = calId;
      } else if (typeof c.url === 'string' && c.url) {
        // pasted iCal links are read-only feeds
        if (!c.url.startsWith(ICAL_PREFIX)) return res.status(400).json({ error: 'iCal URL must be a Google Calendar iCal address' });
        nextPriv.ical[id] = c.url;
      } else if (priv.cals[id]) {
        nextPriv.cals[id] = priv.cals[id];
      } else if (priv.ical[id]) {
        nextPriv.ical[id] = priv.ical[id];
      }
      nextCals.push({ id, name: c.name });
    }

    const data = {
      members: body.members,
      events: body.events.filter(e => !isExt(e)),
      googleCals: nextCals,
      rewards: Array.isArray(body.rewards) ? body.rewards : [],
      behavior: body.behavior && typeof body.behavior === 'object' ? body.behavior : {},
      completedDates: body.completedDates && typeof body.completedDates === 'object' ? body.completedDates : {}
    };
    // keep any other top-level keys the app may add later
    for (const k of Object.keys(body)) {
      if (!(k in data) && k !== 'baseRev' && k !== 'rev' && k !== 'updatedAt') data[k] = body[k];
    }
    const next = { rev: store.rev + 1, updatedAt: now().toISOString(), data };
    const prevStore = store, prevPriv = priv;
    store = next; priv = nextPriv;
    try {
      persist();
    } catch (e) {
      store = prevStore; priv = prevPriv;
      console.error('persist failed', e.message);
      return res.status(500).json({ error: 'could not save' });
    }
    sync.touch();
    res.json({ success: true, rev: store.rev, updatedAt: store.updatedAt });
  });

  // ---- server-side iCal (kept for compatibility; the sync manager uses the same cache) ----
  app.get('/api/ical/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!priv.ical[id]) return res.status(404).json({ error: 'unknown calendar' });
    try {
      const r = await getIcalText(id);
      res.set('Content-Type', 'text/calendar; charset=utf-8');
      if (r.stale) res.set('X-Stale', '1');
      res.send(r.text);
    } catch (e) {
      if (e instanceof HttpError && e.status === 500) return res.status(500).json({ error: 'fetch unavailable' });
      res.status(502).json({ error: 'calendar fetch failed' });
    }
  });

  // ---- two-way event writes --------------------------------------------
  const wrap = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
      if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
      console.error('event write error', e && e.message);
      res.status(500).json({ error: 'server error' });
    }
  };
  app.post('/api/events', wrap(async (req, res) => {
    const b = req.body || {};
    if (b.type && b.type !== 'event') throw new HttpError(400, 'only events go to Google Calendar');
    const r = await sync.create(b);
    res.status(r.queued ? 202 : 201).json(r);
  }));
  app.patch('/api/events/:id', wrap(async (req, res) => {
    const r = await sync.update(req.params.id, req.body || {});
    res.status(r.queued ? 202 : 200).json(r);
  }));
  app.delete('/api/events/:id', wrap(async (req, res) => {
    const r = await sync.remove(req.params.id, req.query.scope === 'series' ? 'series' : 'this');
    res.status(r.queued ? 202 : 200).json(r);
  }));
  app.get('/api/sync/status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(sync.status()); });
  app.post('/api/sync/now', wrap(async (req, res) => { res.json(await sync.syncNow()); }));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad json' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'too large' });
    console.error('error', err && err.message);
    res.status(500).json({ error: 'server error' });
  });

  app.locals.dataDir = dataDir;
  app.locals.getStore = () => store;
  app.locals.sync = sync;
  return app;
}

module.exports = { createApp, todayET, atomicWrite, DEFAULT_DATA };

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const app = createApp();
  app.locals.sync.start();
  if (!process.env.FAMILY_API_TOKEN) console.warn('WARNING: FAMILY_API_TOKEN not set; all /api routes will answer 503');
  if (!isMountPoint(app.locals.dataDir)) console.warn('WARNING: DATA_DIR is not a mounted disk; data will not survive deploys');
  app.listen(PORT, () => console.log(`Server running on port ${PORT} (data: ${app.locals.dataDir})`));
}
