'use strict';
const fs = require('fs');
const path = require('path');
const C = require('./convert');
const { fmt12, etParts, addDays } = require('./tz');

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; Object.assign(this, extra || {}); }
}

const BACKOFF = [15, 30, 60, 120, 300, 600].map(s => s * 1000);
const DAY = 86400000;
const FIELDS = 'nextPageToken,nextSyncToken,items(id,etag,status,summary,description,location,start,end,iCalUID,recurringEventId,eventType,guestsCanModify,extendedProperties/private,organizer/self,attendees(self,responseStatus))';

function parseAppId(id) {
  const m = /^g_([ai])_(\d+)_(.+)$/.exec(String(id || ''));
  return m ? { via: m[1] === 'a' ? 'api' : 'ical', entryId: m[2], gid: m[3] } : null;
}

class SyncManager {
  constructor(o) {
    this.dir = o.dir;
    this.gapi = o.gapi || null;
    this.getDefs = o.getDefs;          // () => [{entryId,name,calendarId,kind:'api'|'feed'}]
    this.getMembers = o.getMembers;    // () => members[]
    this.getIcs = o.getIcs;            // (entryId) => Promise<string>
    this.now = o.now || (() => Date.now());
    this.atomicWrite = o.atomicWrite;
    this.pollMs = o.pollMs || 60000;
    this.flushMs = o.flushMs || 15000;
    this.log = o.log || (() => {});
    this.file = path.join(this.dir, 'gcal.json');
    this.state = { v: 1, calendars: {}, outbox: [], dead: [] };
    this.version = Date.now();
    this._lock = Promise.resolve();
    this._timers = [];
    this._load();
  }

  _load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (s && s.calendars) this.state = { v: 1, calendars: s.calendars || {}, outbox: s.outbox || [], dead: s.dead || [] };
    } catch (e) { /* first run */ }
  }
  _save() {
    try { this.atomicWrite(this.file, JSON.stringify(this.state)); } catch (e) { this.log('gcal save failed: ' + e.message); }
  }
  _changed() { this.version++; this._save(); }
  touch() { this.version++; }

  _exclusive(fn) {
    const run = this._lock.then(() => fn());
    this._lock = run.catch(() => {});
    return run;
  }

  cs(def) {
    const c = this.state.calendars[def.entryId] || (this.state.calendars[def.entryId] = { status: 'pending', events: {}, failures: 0, probeFails: 0, nextProbe: 0 });
    c.calendarId = def.calendarId;
    return c;
  }

  // ---------- polling ----------
  async pollOnce(force) {
    await this._pollAll(force);
    if (this.state.outbox.length) await this.flush();
  }

  async _pollAll(force) {
    const defs = this.getDefs().filter(d => d.kind === 'api');
    for (const def of defs) {
      await this._exclusive(() => this._pollCal(def, force));
    }
  }

  async _pollCal(def, force) {
    const cs = this.cs(def);
    if (!this.gapi) { cs.status = 'pending'; cs.lastError = 'Google access key is not configured'; return; }
    if (cs.status !== 'active' && !force && this.now() < (cs.nextProbe || 0)) return;
    const wasActive = cs.status === 'active';
    try {
      const changed = await this._sync(def, cs);
      cs.status = 'active'; cs.failures = 0; cs.probeFails = 0; cs.lastOk = this.now(); cs.lastError = '';
      if (changed || !wasActive) this._changed();
    } catch (e) {
      this._syncError(cs, e, wasActive);
      this._changed();
    }
  }

  _syncError(cs, e, wasActive) {
    const noAccess = (e.status === 403 || e.status === 404) && !/rateLimit|quota/i.test(e.reason || '');
    if (noAccess) {
      cs.status = 'pending'; cs.syncToken = null; cs.fullAt = 0;
      cs.lastError = 'No access yet: calendar is not shared with the sync account';
      cs.probeFails = (cs.probeFails || 0) + 1;
      cs.nextProbe = this.now() + (cs.probeFails < 30 ? 60000 : 300000);
      return;
    }
    cs.failures = (cs.failures || 0) + 1;
    cs.lastError = String(e.message || e).slice(0, 200);
    if (!wasActive) { cs.status = 'pending'; cs.nextProbe = this.now() + 60000; }
  }

  async _listAll(calId, q) {
    const items = []; let pageToken, token;
    do {
      const r = await this.gapi.list(calId, { ...q, pageToken, maxResults: 2500, fields: FIELDS });
      items.push(...(r.json.items || []));
      pageToken = r.json.nextPageToken; token = r.json.nextSyncToken || token;
    } while (pageToken);
    return { items, token };
  }

  async _sync(def, cs) {
    const now = this.now();
    const needFull = !cs.syncToken || !cs.fullAt || now - cs.fullAt > DAY;
    if (!needFull) {
      try {
        const { items, token } = await this._listAll(def.calendarId, { syncToken: cs.syncToken, singleEvents: true, showDeleted: true });
        let changed = false;
        for (const g of items) {
          if (g.status === 'cancelled' || !C.accept(g)) { if (cs.events[g.id]) { delete cs.events[g.id]; changed = true; } continue; }
          cs.events[g.id] = C.trim(g); changed = true;
        }
        if (token) cs.syncToken = token;
        return changed;
      } catch (e) {
        if (e.status !== 410) throw e;
        cs.syncToken = null;
      }
    }
    const timeMin = new Date(now - 30 * DAY).toISOString();
    const timeMax = new Date(now + 400 * DAY).toISOString();
    const { items, token } = await this._listAll(def.calendarId, { singleEvents: true, timeMin, timeMax });
    const ev = {};
    for (const g of items) if (C.accept(g)) ev[g.id] = C.trim(g);
    cs.events = ev; cs.syncToken = token; cs.fullAt = now;
    return true;
  }

  // ---------- view ----------
  _calFor(def, members) {
    return { entryId: def.entryId, name: def.name, kind: def.kind, ownerId: C.ownerOf(def.name, members) };
  }

  _isLive(def, cs) {
    return def.kind === 'api' && cs && cs.status === 'active' && cs.lastOk && this.now() - cs.lastOk < 15 * 60000;
  }

  _fromMirror(def, cs, members, cal, seen) {
    const out = [];
    const floor = addDays(etParts(new Date(this.now())).date, -30);
    for (const g of Object.values(cs.events || {})) {
      const a = C.googleToApp(g, cal, members);
      if (!a || (a.endDate || a.date) < floor) continue;
      const key = (g.iCalUID || g.id) + '|' + a.date + '|' + a.startTime;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(a);
    }
    return out;
  }

  async getEvents() {
    const members = this.getMembers();
    const today = etParts(new Date(this.now())).date;
    const seen = new Set(), seenIcs = new Set();
    let out = [];
    for (const def of this.getDefs()) {
      const cs = this.state.calendars[def.entryId];
      const cal = this._calFor(def, members);
      if (this._isLive(def, cs)) { out.push(...this._fromMirror(def, cs, members, cal, seen)); continue; }
      let list;
      try {
        list = C.parseICal(await this.getIcs(def.entryId), cal, members, today);
      } catch (e) {
        list = cs && cs.events && Object.keys(cs.events).length ? this._fromMirror(def, cs, members, cal, seen) : [];
        out.push(...list); continue;
      }
      for (const a of list) {
        const k = a.title.trim().toLowerCase().replace(/\s+/g, ' ') + '|' + a.date;
        if (seenIcs.has(k)) continue;
        seenIcs.add(k); out.push(a);
      }
    }
    return this._overlay(out, members);
  }

  _overlay(list, members) {
    const defs = this.getDefs();
    for (const op of this.state.outbox) {
      if (op.done) continue;
      if (op.op === 'insert') {
        if (list.some(e => e.gid === op.gid && e.googleCalId === op.calEntryId)) continue;
        const def = defs.find(d => d.entryId === op.calEntryId);
        if (def) list.push(this._pendingApp(def, op, members));
      } else if (op.op === 'patch') {
        const e = list.find(x => x.gid === op.gid && x.googleCalId === op.calEntryId);
        if (e) this._applyFields(e, op.fields, true);
      } else if (op.op === 'delete') {
        list = list.filter(e => !(e.googleCalId === op.calEntryId && (e.gid === op.gid || e.seriesId === op.gid)));
      }
    }
    return list;
  }

  _applyFields(e, f, pending) {
    if (f.title !== undefined) e.title = f.title;
    if (f.date !== undefined) e.date = f.date;
    if (f.startTime !== undefined) { e.startTime = f.startTime || ''; e.time = f.startTime ? fmt12(f.startTime) : ''; e.allDay = !f.startTime; }
    if (f.endTime !== undefined) e.endTime = f.endTime || '';
    if (f.location !== undefined) { if (f.location) e.location = f.location; else delete e.location; }
    if (f.assignee !== undefined) e.assignee = f.assignee;
    if (pending) e.pending = true;
    return e;
  }

  _pendingApp(def, op, members) {
    const f = op.fields;
    const cal = this._calFor(def, members);
    const e = {
      id: `g_a_${def.entryId}_${op.gid}`, gid: op.gid, title: f.title, date: f.date, time: f.startTime ? fmt12(f.startTime) : '',
      startTime: f.startTime || '', endTime: f.endTime || '', allDay: !f.startTime, type: 'event', assignee: f.assignee || '',
      completed: false, googleCalId: def.entryId, source: cal.name, ext: true, via: 'api', readOnly: false, recurring: !!f.recurrence, seriesId: '', pending: true
    };
    if (f.location) e.location = f.location;
    if (f.recurrence) e.recurrenceLabel = f.recurrence;
    return e;
  }

  // ---------- writes ----------
  _targetDef(assignee, members) {
    const defs = this.getDefs().filter(d => d.kind === 'api');
    if (assignee) {
      const d = defs.find(x => C.ownerOf(x.name, members) === assignee);
      if (d) return d;
    }
    return defs.find(d => /kristy/i.test(d.name)) || defs[0] || null;
  }

  _validate(f, partial) {
    const bad = m => { throw new HttpError(400, m); };
    if (!partial || f.title !== undefined) {
      const t = String(f.title || '').trim();
      if (!t || t.length > 300) bad('title is required (max 300 characters)');
      f.title = t;
    }
    if (!partial || f.date !== undefined) if (!C.DATE_RE.test(String(f.date || ''))) bad('date must be YYYY-MM-DD');
    for (const k of ['startTime', 'endTime']) {
      if (f[k] !== undefined && f[k] !== '' && f[k] !== null && !C.TIME_RE.test(String(f[k]))) bad(k + ' must be HH:MM');
      if (f[k] === null) f[k] = '';
    }
    if (f.endTime && !f.startTime && !partial) bad('endTime needs a startTime');
    if (f.location !== undefined) f.location = String(f.location || '').slice(0, 300);
    if (f.recurrence && !C.RRULES[f.recurrence]) bad('unknown recurrence');
  }

  async create(input) {
    const members = this.getMembers();
    const f = {
      title: input.title, date: input.date, startTime: input.startTime || '', endTime: input.endTime || '',
      location: input.location || '', assignee: String(input.assignee || ''), recurrence: input.recurrence && input.recurrence !== 'none' ? input.recurrence : ''
    };
    this._validate(f, false);
    if (f.assignee && !members.some(m => m.id === f.assignee)) throw new HttpError(400, 'unknown assignee');
    const def = this._targetDef(f.assignee, members);
    if (!def) throw new HttpError(503, 'No Google calendar is set up for new events');
    const owner = C.ownerOf(def.name, members);
    if (f.assignee && f.assignee !== owner) {
      const m = members.find(x => x.id === f.assignee);
      if (m && C.matchMemberFromText(f.title, [m]) !== m.id) f.title = `${m.name}: ${f.title}`;
    }
    const gid = C.newGid();
    const op = { opId: gid, op: 'insert', calEntryId: def.entryId, gid, fields: f, body: C.insertBody({ gid, ...f }), createdAt: this.now(), attempts: 0, nextAt: 0 };
    this.state.outbox.push(op);
    this._changed();
    await this._exclusive(() => this._runOp(op));
    return this._resultFor(op, def, members);
  }

  _find(appId) {
    const p = parseAppId(appId);
    if (!p) throw new HttpError(404, 'unknown event');
    if (p.via !== 'api') throw new HttpError(403, 'This event comes from a read-only feed');
    const def = this.getDefs().find(d => d.entryId === p.entryId && d.kind === 'api');
    if (!def) throw new HttpError(404, 'unknown calendar');
    const cs = this.cs(def);
    const g = cs.events[p.gid];
    const pend = this.state.outbox.find(o => !o.done && o.op === 'insert' && o.gid === p.gid && o.calEntryId === def.entryId);
    if (!g && !pend) throw new HttpError(404, 'event not found (it may have been removed in Google Calendar)');
    return { p, def, cs, g, pend };
  }

  async update(appId, input) {
    const members = this.getMembers();
    const { p, def, cs, g, pend } = this._find(appId);
    const f = {};
    for (const k of ['title', 'date', 'startTime', 'endTime', 'location', 'assignee']) if (input[k] !== undefined) f[k] = input[k];
    this._validate(f, true);
    if (f.assignee && !members.some(m => m.id === f.assignee)) throw new HttpError(400, 'unknown assignee');
    if (pend && !g) {
      // not delivered yet: just change the queued insert
      Object.assign(pend.fields, f);
      pend.body = C.insertBody({ gid: pend.gid, ...pend.fields });
      this._changed();
      await this._exclusive(() => this._runOp(pend));
      return this._resultFor(pend, def, members);
    }
    const ro = C.readOnlyReason(g, 'api');
    if (ro) throw new HttpError(403, ro);
    const cur = C.googleToApp(g, this._calFor(def, members), members);
    const body = {};
    // the display form always sends every field: only send what actually changed
    if (f.title !== undefined && f.title === cur.title) delete f.title;
    if (f.location !== undefined && (f.location || '') === (cur.location || '')) delete f.location;
    if (f.assignee !== undefined && f.assignee === cur.assignee) delete f.assignee;
    if (f.title !== undefined) body.summary = f.title;
    if (f.location !== undefined) body.location = f.location || null;
    if (f.assignee !== undefined) body.extendedProperties = { private: { jcAssignee: f.assignee } };
    const timeTouched = (f.date !== undefined && f.date !== cur.date) || (f.startTime !== undefined && f.startTime !== cur.startTime) || (f.endTime !== undefined && f.endTime !== cur.endTime);
    for (const k of ['date', 'startTime', 'endTime']) if (!timeTouched) delete f[k];
    if (timeTouched) {
      const date = f.date !== undefined ? f.date : cur.date;
      const st = f.startTime !== undefined ? f.startTime : cur.startTime;
      const et = f.endTime !== undefined ? f.endTime : (f.startTime !== undefined ? '' : cur.endTime);
      const span = cur.endDate ? Math.round((Date.parse(cur.endDate) - Date.parse(cur.date)) / 86400000) : 0;
      const w = C.when(date, st, et, span);
      const nul = { date: null, dateTime: null, timeZone: null };
      body.start = { ...nul, ...w.start }; body.end = { ...nul, ...w.end };
      f.date = date; f.startTime = st; f.endTime = et;
    }
    if (!Object.keys(body).length) return { event: cur, queued: false };
    const op = { opId: C.newGid(), op: 'patch', calEntryId: def.entryId, gid: p.gid, body, fields: f, createdAt: this.now(), attempts: 0, nextAt: 0 };
    this.state.outbox.push(op);
    this._changed();
    await this._exclusive(() => this._runOp(op));
    return this._resultFor(op, def, members);
  }

  async remove(appId, scope) {
    const members = this.getMembers();
    const { p, def, cs, g, pend } = this._find(appId);
    if (pend && !g) {
      this.state.outbox = this.state.outbox.filter(o => o !== pend);
      this._changed();
      return { deleted: true, queued: false };
    }
    const ro = C.readOnlyReason(g, 'api');
    if (ro) throw new HttpError(403, ro);
    const gid = scope === 'series' && g.recurringEventId ? g.recurringEventId : p.gid;
    const op = { opId: C.newGid(), op: 'delete', calEntryId: def.entryId, gid, fields: {}, createdAt: this.now(), attempts: 0, nextAt: 0 };
    this.state.outbox.push(op);
    this._changed();
    await this._exclusive(() => this._runOp(op));
    if (op.dead) throw new HttpError(502, 'Google Calendar rejected this change');
    return { deleted: true, queued: !op.done };
  }

  _resultFor(op, def, members) {
    if (op.dead) throw new HttpError(502, 'Google Calendar rejected this change');
    const cs = this.cs(def);
    const g = cs.events[op.gid];
    let event;
    if (g && op.done) event = C.googleToApp(g, this._calFor(def, members), members);
    else if (op.op === 'insert') event = this._pendingApp(def, op, members);
    else if (g) event = this._applyFields(C.googleToApp(g, this._calFor(def, members), members), op.fields, true);
    return { event, queued: !op.done, error: op.done ? undefined : op.lastError };
  }

  // ---------- outbox ----------
  async flush() {
    const ops = this.state.outbox.filter(o => !o.done);
    for (const op of ops) {
      if (op.nextAt && op.nextAt > this.now()) continue;
      await this._exclusive(() => this._runOp(op));
    }
  }

  _upsert(def, cs, g) {
    if (C.accept(g)) cs.events[g.id] = C.trim(g); else delete cs.events[g.id];
  }

  _complete(op) {
    op.done = true;
    this.state.outbox = this.state.outbox.filter(o => o !== op);
    this._changed();
  }

  _dead(op, why) {
    op.done = true; op.dead = true;
    this.state.outbox = this.state.outbox.filter(o => o !== op);
    this.state.dead.unshift({ op: op.op, calEntryId: op.calEntryId, title: (op.fields && op.fields.title) || '', error: String(why).slice(0, 200), at: this.now() });
    this.state.dead = this.state.dead.slice(0, 50);
    this._changed();
  }

  async _runOp(op) {
    if (op.done || !this.state.outbox.includes(op)) return;
    const def = this.getDefs().find(d => d.entryId === op.calEntryId && d.kind === 'api');
    const age = this.now() - op.createdAt;
    if (!def) return this._dead(op, 'calendar no longer configured');
    const cs = this.cs(def);
    if (!this.gapi || cs.status !== 'active') {
      op.lastError = 'Waiting for the calendar to be shared with the sync account';
      if (age > 14 * DAY) return this._dead(op, 'expired while waiting for calendar access');
      this._save();
      return;
    }
    op.attempts++;
    const id = def.calendarId;
    try {
      if (op.op === 'insert') {
        let r;
        try { r = await this.gapi.insert(id, op.body); }
        catch (e) { if (e.status === 409) r = await this.gapi.get(id, op.gid); else throw e; }
        this._upsert(def, cs, r.json);
      } else if (op.op === 'patch') {
        const cur = cs.events[op.gid];
        let r;
        try { r = await this.gapi.patch(id, op.gid, op.body, cur && cur.etag); }
        catch (e) {
          if (e.status !== 412) throw e;
          const fresh = await this.gapi.get(id, op.gid);        // Google changed it meanwhile: refetch, then reapply our edit on top
          if (fresh.json.status === 'cancelled') { delete cs.events[op.gid]; return this._complete(op); }
          this._upsert(def, cs, fresh.json);
          r = await this.gapi.patch(id, op.gid, op.body, fresh.json.etag);
        }
        this._upsert(def, cs, r.json);
      } else if (op.op === 'delete') {
        try { await this.gapi.del(id, op.gid); }
        catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
        delete cs.events[op.gid];
        for (const k of Object.keys(cs.events)) if (cs.events[k].recurringEventId === op.gid) delete cs.events[k];
      }
      this._complete(op);
    } catch (e) {
      op.lastError = String(e.message || e).slice(0, 200);
      if ((e.status === 404 || e.status === 410) && op.op === 'patch') { delete cs.events[op.gid]; return this._complete(op); }
      if (e.status === 403 || e.status === 404) {
        if (!/rateLimit|quota/i.test(e.reason || '')) { this._syncError(cs, e, true); op.lastError = 'Lost access to the calendar'; this._changed(); return; }
      }
      if (e.status === 0 || e.status === 429 || e.status >= 500 || e.status === 412 || e.reason === 'auth' || /rateLimit|quota/i.test(e.reason || '')) {
        if (age > DAY) return this._dead(op, 'gave up after 24h: ' + op.lastError);
        op.nextAt = this.now() + BACKOFF[Math.min(op.attempts - 1, BACKOFF.length - 1)];
        this._changed();
        return;
      }
      this._dead(op, `Google rejected it (${e.status} ${e.reason || ''})`);
    }
  }

  // ---------- status / lifecycle ----------
  status() {
    const members = this.getMembers();
    return {
      version: this.version,
      apiEnabled: !!this.gapi,
      serviceAccount: this.gapi ? this.gapi.email : null,
      calendars: this.getDefs().map(d => {
        const cs = this.state.calendars[d.entryId] || {};
        const mode = d.kind === 'feed' ? 'ical-feed' : this._isLive(d, cs) ? 'live' : cs.status === 'active' ? 'live-stale' : 'ical-fallback';
        return { id: d.entryId, name: d.name, kind: d.kind, mode, lastOk: cs.lastOk || null, error: d.kind === 'api' && mode !== 'live' ? (cs.lastError || '') : '', events: Object.keys(cs.events || {}).length };
      }),
      outbox: {
        pending: this.state.outbox.length,
        items: this.state.outbox.slice(0, 20).map(o => ({ op: o.op, title: (o.fields && o.fields.title) || '', calendar: o.calEntryId, attempts: o.attempts, error: o.lastError || '' })),
        dead: this.state.dead.slice(0, 10)
      }
    };
  }

  async syncNow() {
    await this.pollOnce(true);
    await this.flush();
    return this.status();
  }

  start() {
    const guard = fn => () => fn().catch(e => this.log('sync error: ' + e.message));
    this._timers.push(setInterval(guard(() => this.pollOnce(false)), this.pollMs));
    this._timers.push(setInterval(guard(() => this.flush()), this.flushMs));
    guard(() => this.pollOnce(false))();
    for (const t of this._timers) if (t.unref) t.unref();
  }
  stop() { this._timers.forEach(clearInterval); this._timers = []; }
}

module.exports = { SyncManager, HttpError, parseAppId };
