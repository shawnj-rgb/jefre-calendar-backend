'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');
const { FakeGoogle } = require('./fakegoogle');
const { createAuth } = require('../lib/gauth');
const C = require('../lib/convert');
const { etParts, fmt12 } = require('../lib/tz');

const TOKEN = 'test-token-0123456789';
const SH = 'shawnj@naturescurrent.com', KR = 'kristy@gmail.com', SOC = 'abc123@import.calendar.google.com';
const url = id => `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/private-SECRETSECRET/basic.ics`;
const ics = lines => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + lines.map(l => `BEGIN:VEVENT\r\nUID:${l.uid}\r\nSUMMARY:${l.title}\r\nDTSTART${l.dt}\r\nEND:VEVENT\r\n`).join('') + 'END:VCALENDAR\r\n' + ' '.repeat(100);
const members = [
  { id: 'mom', name: 'Kristy', points: 0 }, { id: 'dad', name: 'Shawn', points: 0 },
  { id: 'alex', name: 'Alex', points: 2 }, { id: 'harper', name: 'Harper', points: 0 }
];

async function setup({ shared = { [SH]: true, [KR]: false }, icsBy = {} } = {}) {
  const g = new FakeGoogle();
  g.addCal(SH, shared[SH]); g.addCal(KR, shared[KR]);
  const clock = { t: new Date('2026-12-06T20:00:00Z') };
  const icsFor = { 10: ics([{ uid: 'sh1', title: 'Dentist', dt: ':20261210T150000Z' }]), 20: ics([{ uid: 'kr1', title: 'Alex soccer', dt: ';VALUE=DATE:20261211' }]), 30: ics([{ uid: 'soc1', title: 'Game vs Tigers', dt: ':20261212T150000Z' }]), ...icsBy };
  const fetchImpl = async (u, init) => {
    if (u.startsWith('https://calendar.google.com/calendar/ical/')) {
      const key = u.includes('shawnj') ? 10 : u.includes('kristy') ? 20 : 30;
      if (icsFor[key] === null) return { ok: false, status: 500, text: async () => '' };
      return { ok: true, status: 200, text: async () => icsFor[key] };
    }
    return g.fetch(u, init);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-'));
  const mk = () => createApp({ dataDir: dir, token: TOKEN, now: () => clock.t, fetch: fetchImpl, googleKey: g.keyJson, sleep: async () => {} });
  let app = mk();
  const server = http.createServer(app).listen(0);
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const txt = await r.text(); let json; try { json = JSON.parse(txt); } catch (e) {}
    return { status: r.status, json, txt };
  };
  const r0 = await call('POST', '/api/data', { baseRev: 0, members, events: [{ id: 'c1', title: 'Make bed', type: 'chore', assignee: 'alex' }], googleCals: [{ id: '10', name: 'Shawn', calendarId: SH }, { id: '20', name: 'Kristy', calendarId: KR }, { id: '30', name: 'Shawn', url: url(SOC) }], rewards: [], behavior: {}, completedDates: {} });
  assert.equal(r0.status, 200);
  const sync = () => app.locals.sync;
  return { g, clock, call, sync, dir, close: () => { server.close(); }, app: () => app, fetchImpl, base };
}
const T = (s, id) => s.sync().getEvents().then(l => l.filter(e => !id || e.googleCalId === id));
const sg = (id, summary, start, end, extra = {}) => ({ id, summary, start, end, iCalUID: id + '@google.com', ...extra });
const dt = (s) => ({ dateTime: s });

test('auth: JWT exchange, token cached, refreshed after expiry', async () => {
  const g = new FakeGoogle(); let t = 1_000_000;
  const a = createAuth({ keyJson: g.keyJson, fetchImpl: g.fetch, now: () => t });
  assert.equal(a.email, 'sync@test.iam.gserviceaccount.com');
  const t1 = await a.getToken(); assert.equal(await a.getToken(), t1); assert.equal(g.tokenCalls, 1);
  t += 3600_000; const t2 = await a.getToken(); assert.notEqual(t2, t1); assert.equal(g.tokenCalls, 2);
  assert.equal(createAuth({ keyJson: 'garbage', fetchImpl: g.fetch }), null);
  assert.equal(createAuth({ keyJson: undefined, fetchImpl: g.fetch }), null);
});

test('time helpers: DST, all-day, 12-hour display', () => {
  assert.deepEqual(etParts(new Date('2026-12-10T00:50:00Z')), { date: '2026-12-09', hm: '19:50' });
  assert.deepEqual(etParts(new Date('2026-07-10T00:50:00Z')), { date: '2026-07-09', hm: '20:50' });
  assert.equal(fmt12('00:05'), '12:05 AM'); assert.equal(fmt12('12:00'), '12:00 PM'); assert.equal(fmt12('17:30'), '5:30 PM');
});

test('pending calendar uses iCal fallback; shared calendar goes live and replaces its fallback', async () => {
  const s = await setup();
  await s.sync().pollOnce(true);
  let st = s.sync().status();
  const byId = Object.fromEntries(st.calendars.map(c => [c.id, c]));
  assert.equal(byId[10].mode, 'live'); assert.equal(byId[20].mode, 'waiting'); assert.equal(byId[30].mode, 'ical-feed');
  assert.match(byId[20].error, /No access yet/);
  s.g.seed(SH, sg('e1', 'Budget review', dt('2026-12-10T14:00:00-05:00'), dt('2026-12-10T15:00:00-05:00'), { location: 'HQ', description: 'Bring numbers' }));
  await s.sync().pollOnce(true);
  const ev = await T(s);
  const sh = ev.filter(e => e.googleCalId === '10'); assert.equal(sh.length, 1);   // Dentist iCal fallback gone: live has only e1
  assert.equal(sh[0].title, 'Budget review'); assert.equal(sh[0].time, '2:00 PM'); assert.equal(sh[0].endTime, '15:00');
  assert.equal(sh[0].location, 'HQ'); assert.equal(sh[0].description, 'Bring numbers'); assert.equal(sh[0].assignee, 'dad'); assert.equal(sh[0].via, 'api');
  const kr = ev.filter(e => e.googleCalId === '20'); assert.equal(kr.length, 0, 'no secret link any more: nothing until shared');
  const soc = ev.filter(e => e.googleCalId === '30'); assert.equal(soc[0].time, '10:00 AM'); assert.equal(soc[0].readOnly, true);
  s.close();
});

test('Kristy shares later: next probe activates her calendar', async () => {
  const s = await setup();
  await s.sync().pollOnce(true);
  s.g.cals[KR].shared = true; s.g.seed(KR, sg('k1', 'Harper recital', { date: '2026-12-13' }, { date: '2026-12-14' }));
  await s.sync().pollOnce(false);                       // before nextProbe: still pending
  assert.equal(s.sync().status().calendars.find(c => c.id === '20').mode, 'waiting');
  s.clock.t = new Date(s.clock.t.getTime() + 61000);
  await s.sync().pollOnce(false);
  assert.equal(s.sync().status().calendars.find(c => c.id === '20').mode, 'live');
  const kr = await T(s, '20'); assert.deepEqual(kr.map(e => [e.title, e.date, e.allDay, e.assignee]), [['Harper recital', '2026-12-13', true, 'harper']]);
  s.close();
});

test('incremental sync via syncToken: add, change, delete; 410 forces full resync', async () => {
  const s = await setup();
  s.g.seed(SH, sg('a', 'A', dt('2026-12-08T14:00:00Z'), dt('2026-12-08T15:00:00Z')));
  await s.sync().pollOnce(true);
  s.g.calls.length = 0;
  s.g.seed(SH, sg('b', 'B', dt('2026-12-09T14:00:00Z'), dt('2026-12-09T15:00:00Z')));
  s.g.externalPatch(SH, 'a', { summary: 'A2' });
  await s.sync().pollOnce(true);
  const inc = s.g.calls.filter(c => c.method === 'GET' && c.path.includes(encodeURIComponent(SH)) || c.path.includes(SH));
  assert.ok(s.g.calls[0].q.syncToken && !s.g.calls[0].q.timeMin, 'incremental uses the syncToken only');
  assert.deepEqual((await T(s, '10')).map(e => e.title).sort(), ['A2', 'B']);
  s.g.externalDelete(SH, 'a');
  await s.sync().pollOnce(true);
  assert.deepEqual((await T(s, '10')).map(e => e.title), ['B']);
  s.g.cals[SH].expireTokens = true; s.g.seed(SH, sg('c', 'C', dt('2026-12-11T14:00:00Z'), dt('2026-12-11T15:00:00Z'))); s.g.calls.length = 0;
  await s.sync().pollOnce(true);
  assert.ok(s.g.calls.some(c => c.q.timeMin), 'full resync after 410');
  assert.deepEqual((await T(s, '10')).map(e => e.title).sort(), ['B', 'C']);
  s.close();
});

test('filters: declined, cancelled, workingLocation; dedupe across calendars by iCalUID', async () => {
  const s = await setup({ shared: { [SH]: true, [KR]: true } });
  s.g.seed(SH, sg('d1', 'Declined', dt('2026-12-08T14:00:00Z'), dt('2026-12-08T15:00:00Z'), { attendees: [{ self: true, responseStatus: 'declined' }, { email: 'x@y.z' }] }));
  s.g.seed(SH, sg('w1', 'Home', { date: '2026-12-08' }, { date: '2026-12-09' }, { eventType: 'workingLocation' }));
  s.g.seed(SH, { ...sg('m1', 'Team sync', dt('2026-12-09T14:00:00Z'), dt('2026-12-09T15:00:00Z'), { attendees: [{ self: true, responseStatus: 'accepted' }, { email: 'p@q.r', responseStatus: 'accepted' }] }), iCalUID: 'same@x' });
  s.g.seed(KR, { ...sg('m2', 'Team sync', dt('2026-12-09T14:00:00Z'), dt('2026-12-09T15:00:00Z')), iCalUID: 'same@x' });
  await s.sync().pollOnce(true);
  const ev = await T(s);
  assert.deepEqual(ev.map(e => e.title).filter(t => !/Game vs/.test(t)), ['Team sync']);
  assert.equal(ev.find(e => e.title === 'Team sync').readOnly, true);   // has guests
  assert.match(ev.find(e => e.title === 'Team sync').lockReason, /guests/);
  s.close();
});

test('create on display: inserts with deterministic id, private props, sendUpdates=none, no attendees', async () => {
  const s = await setup();
  await s.sync().pollOnce(true);
  const r = await s.call('POST', '/api/events', { title: 'Dinner with Pat', date: '2026-12-12', startTime: '18:30', endTime: '20:00', assignee: 'dad', location: 'Bistro' });
  assert.equal(r.status, 201); assert.equal(r.json.queued, false);
  const ins = s.g.calls.find(c => c.method === 'POST');
  assert.equal(ins.q.sendUpdates, 'none'); assert.match(ins.body.id, /^jc[0-9a-v]{20}$/);
  assert.deepEqual(ins.body.start, { dateTime: '2026-12-12T18:30:00', timeZone: 'America/New_York' });
  assert.equal(ins.body.extendedProperties.private.jcAssignee, 'dad'); assert.equal(ins.body.attendees, undefined);
  assert.equal(ins.path.includes(SH), true);
  assert.equal(r.json.event.title, 'Dinner with Pat'); assert.equal(r.json.event.time, '6:30 PM'); assert.equal(r.json.event.readOnly, false);
  const d = await s.call('GET', '/api/data');
  assert.ok(d.json.events.some(e => e.id === r.json.event.id && !e.pending));
  assert.ok(d.json.events.some(e => e.id === 'c1'), 'chores untouched');
  // all-day, recurring
  const r2 = await s.call('POST', '/api/events', { title: 'Trash day', date: '2026-12-14', assignee: 'dad', recurrence: 'weekly' });
  assert.equal(r2.status, 201);
  const b2 = s.g.calls.filter(c => c.method === 'POST')[1].body;
  assert.deepEqual(b2.start, { date: '2026-12-14' }); assert.deepEqual(b2.end, { date: '2026-12-15' }); assert.deepEqual(b2.recurrence, ['RRULE:FREQ=WEEKLY']);
  s.close();
});

test('validation: bad date/time/title/assignee/type rejected; nothing sent to Google', async () => {
  const s = await setup(); await s.sync().pollOnce(true); s.g.calls.length = 0;
  for (const b of [{ title: '', date: '2026-12-12' }, { title: 'x', date: '12/12/2026' }, { title: 'x', date: '2026-12-12', startTime: '25:00' }, { title: 'x', date: '2026-12-12', assignee: 'nobody' }, { title: 'x', date: '2026-12-12', type: 'chore' }, { title: 'x', date: '2026-12-12', endTime: '10:00' }]) {
    assert.equal((await s.call('POST', '/api/events', b)).status, 400, JSON.stringify(b));
  }
  assert.equal(s.g.calls.filter(c => c.method !== 'GET').length, 0);
  s.close();
});

test('kid/family events go to Kristy with the name in the title; queued until her share works, then delivered', async () => {
  const s = await setup();                              // Kristy NOT shared
  await s.sync().pollOnce(true);
  const r = await s.call('POST', '/api/events', { title: 'Piano lesson', date: '2026-12-15', startTime: '16:00', assignee: 'harper' });
  assert.equal(r.status, 202); assert.equal(r.json.queued, true); assert.equal(r.json.event.pending, true); assert.equal(r.json.event.title, 'Harper: Piano lesson');
  const fam = await s.call('POST', '/api/events', { title: 'Family movie night', date: '2026-12-16', assignee: '' });
  assert.equal(fam.json.event.title, 'Family movie night');
  assert.equal(s.g.calls.filter(c => c.method === 'POST').length, 0, 'nothing leaked to Shawn calendar');
  assert.equal(s.sync().status().outbox.pending, 2);
  const d = await s.call('GET', '/api/data');
  assert.ok(d.json.events.some(e => e.title === 'Harper: Piano lesson' && e.pending && e.assignee === 'harper'));
  // already named in title: no double prefix
  const r3 = await s.call('POST', '/api/events', { title: "Harper's checkup", date: '2026-12-17', assignee: 'harper' });
  assert.equal(r3.json.event.title, "Harper's checkup");
  // Kristy shares
  s.g.cals[KR].shared = true; s.clock.t = new Date(s.clock.t.getTime() + 61000);
  await s.sync().pollOnce(false);
  assert.equal(s.sync().status().outbox.pending, 0);
  const posts = s.g.calls.filter(c => c.method === 'POST'); assert.equal(posts.length, 3);
  assert.ok(posts.every(p => p.path.includes(KR)));
  const kr = await T(s, '20'); assert.ok(kr.every(e => !e.pending)); assert.equal(kr.length, 3);
  s.close();
});

test('mom assignee goes to Kristy calendar without a name prefix', async () => {
  const s = await setup({ shared: { [SH]: true, [KR]: true } });
  await s.sync().pollOnce(true);
  const r = await s.call('POST', '/api/events', { title: 'Yoga', date: '2026-12-15', startTime: '09:00', assignee: 'mom' });
  assert.equal(r.json.event.title, 'Yoga'); assert.ok(s.g.calls.find(c => c.method === 'POST').path.includes(KR));
  s.close();
});

test('edit: patch only changed fields with If-Match; google changed meanwhile (412) -> refetch and reapply', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  const id = (await s.call('POST', '/api/events', { title: 'Lunch', date: '2026-12-12', startTime: '12:00', assignee: 'dad' })).json.event.id;
  s.g.calls.length = 0;
  const r = await s.call('PATCH', '/api/events/' + encodeURIComponent(id), { title: 'Lunch with Pat', startTime: '12:30' });
  assert.equal(r.status, 200); assert.equal(r.json.event.title, 'Lunch with Pat'); assert.equal(r.json.event.time, '12:30 PM');
  const p = s.g.calls.find(c => c.method === 'PATCH');
  assert.equal(p.q.sendUpdates, 'none'); assert.ok(p.headers['If-Match']); assert.equal(p.body.summary, 'Lunch with Pat'); assert.equal(p.body.location, undefined);
  // Google changes location behind our back -> our stale etag gives 412
  const gid = id.split('_').pop();
  s.g.externalPatch(SH, gid, { location: 'Cafe' });
  s.g.calls.length = 0;
  const r2 = await s.call('PATCH', '/api/events/' + encodeURIComponent(id), { title: 'Lunch 2' });
  assert.equal(r2.status, 200);
  assert.deepEqual(s.g.calls.filter(c => c.method !== 'GET' || c.path.includes(gid)).map(c => c.method), ['PATCH', 'GET', 'PATCH']);
  assert.equal(r2.json.event.title, 'Lunch 2'); assert.equal(r2.json.event.location, 'Cafe', 'Google-side change kept');
  s.close();
});

test('edit all-day -> timed clears the date fields; clear location', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.seed(SH, sg('own1', 'Block', { date: '2026-12-12' }, { date: '2026-12-13' }, { location: 'X', organizer: { self: true } }));
  await s.sync().pollOnce(true);
  const id = 'g_a_10_own1';
  const r = await s.call('PATCH', '/api/events/' + id, { startTime: '10:00', endTime: '11:00', location: '' });
  assert.equal(r.status, 200, r.txt); assert.equal(r.json.event.allDay, false); assert.equal(r.json.event.time, '10:00 AM'); assert.equal(r.json.event.location, undefined);
  const stored = s.g.cals[SH].events.get('own1'); assert.equal(stored.start.date, undefined); assert.equal(stored.start.dateTime, '2026-12-12T10:00:00');
  s.close();
});

test('edit keeps multi-day span; an unchanged form save sends nothing; only changed fields are patched', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.seed(SH, sg('multi', 'Conference', { date: '2026-12-09' }, { date: '2026-12-12' }));
  s.g.seed(SH, sg('multit', 'Overnight', dt('2026-12-09T22:00:00-05:00'), dt('2026-12-10T06:00:00-05:00')));
  await s.sync().pollOnce(true); s.g.calls.length = 0;
  const same = await s.call('PATCH', '/api/events/g_a_10_multi', { title: 'Conference', date: '2026-12-09', startTime: '', endTime: '', location: '', assignee: 'dad' });
  assert.equal(same.status, 200); assert.equal(s.g.calls.filter(c => c.method !== 'GET').length, 0, 'no-op save sends nothing');
  const mv = await s.call('PATCH', '/api/events/g_a_10_multi', { title: 'Conference', date: '2026-12-10', startTime: '', endTime: '', location: '', assignee: 'dad' });
  assert.equal(mv.status, 200);
  const e = s.g.cals[SH].events.get('multi'); assert.deepEqual([e.start.date, e.end.date], ['2026-12-10', '2026-12-13']);
  assert.equal(e.extendedProperties, undefined, 'assignee untouched when unchanged');
  const t2 = await s.call('PATCH', '/api/events/g_a_10_multit', { title: 'Overnight', date: '2026-12-09', startTime: '21:00', endTime: '06:00' });
  assert.equal(t2.status, 200);
  const o = s.g.cals[SH].events.get('multit'); assert.deepEqual([o.start.dateTime, o.end.dateTime], ['2026-12-09T21:00:00', '2026-12-10T06:00:00']);
  s.close();
});

test('delete: removes in Google; 404/410 treated as done; series scope deletes master', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  const id = (await s.call('POST', '/api/events', { title: 'Temp', date: '2026-12-12', assignee: 'dad' })).json.event.id;
  const r = await s.call('DELETE', '/api/events/' + encodeURIComponent(id));
  assert.equal(r.status, 200); assert.equal(s.g.cals[SH].events.get(id.split('_').pop()).status, 'cancelled');
  assert.ok(!(await T(s)).some(e => e.id === id));
  // already gone in Google
  s.g.seed(SH, sg('gone', 'Gone', dt('2026-12-12T14:00:00Z'), dt('2026-12-12T15:00:00Z'), { organizer: { self: true } })); await s.sync().pollOnce(true);
  s.g.externalDelete(SH, 'gone');
  assert.equal((await s.call('DELETE', '/api/events/g_a_10_gone')).status, 200);
  // series
  s.g.seed(SH, sg('ser', 'Series', dt('2026-12-14T14:00:00Z'), dt('2026-12-14T15:00:00Z'), { organizer: { self: true } }));
  s.g.seed(SH, sg('ser_20261214', 'Series', dt('2026-12-14T14:00:00Z'), dt('2026-12-14T15:00:00Z'), { recurringEventId: 'ser', organizer: { self: true } }));
  s.g.seed(SH, sg('ser_20261221', 'Series', dt('2026-12-21T14:00:00Z'), dt('2026-12-21T15:00:00Z'), { recurringEventId: 'ser', organizer: { self: true } }));
  await s.sync().pollOnce(true);
  assert.equal((await T(s)).filter(e => e.title === 'Series').length, 3);
  assert.equal((await s.call('DELETE', '/api/events/g_a_10_ser_20261214')).status, 200);
  assert.equal((await T(s)).filter(e => e.title === 'Series').length, 2 - 0, 'this-occurrence delete leaves the other (and master row)');
  assert.equal((await s.call('DELETE', '/api/events/g_a_10_ser_20261221?scope=series')).status, 200);
  assert.equal((await T(s)).filter(e => e.title === 'Series').length, 0);
  s.close();
});

test('read-only: soccer/iCal events, guest events and unknown ids cannot be changed', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.seed(SH, sg('guests', 'With guests', dt('2026-12-12T14:00:00Z'), dt('2026-12-12T15:00:00Z'), { attendees: [{ self: true }, { email: 'a@b.c' }] }));
  s.g.seed(SH, sg('theirs', 'Theirs', dt('2026-12-12T16:00:00Z'), dt('2026-12-12T17:00:00Z'), { organizer: { self: false } }));
  await s.sync().pollOnce(true); s.g.calls.length = 0;
  assert.equal((await s.call('PATCH', '/api/events/g_a_10_guests', { title: 'x' })).status, 403);
  assert.equal((await s.call('DELETE', '/api/events/g_a_10_guests')).status, 403);
  assert.equal((await s.call('PATCH', '/api/events/g_a_10_theirs', { title: 'x' })).status, 403);
  const soc = (await T(s, '30'))[0];
  assert.equal((await s.call('DELETE', '/api/events/' + encodeURIComponent(soc.id))).status, 403);
  assert.equal((await s.call('PATCH', '/api/events/g_a_10_nope', { title: 'x' })).status, 404);
  assert.equal((await s.call('PATCH', '/api/events/c1', { title: 'x' })).status, 404);
  assert.equal(s.g.calls.filter(c => c.method !== 'GET').length, 0);
  s.close();
});

test('transient Google errors: write is queued, retried with backoff, then delivered; insert retry is idempotent (409)', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.failNext(/POST/, 503, 8);
  const r = await s.call('POST', '/api/events', { title: 'Retry me', date: '2026-12-12', assignee: 'dad' });
  assert.equal(r.status, 202); assert.equal(r.json.queued, true);
  assert.ok(r.json.event.pending);
  s.clock.t = new Date(s.clock.t.getTime() + 1000); await s.sync().flush();       // before nextAt: nothing
  assert.equal(s.sync().status().outbox.pending, 1);
  s.g.failures = [];
  s.clock.t = new Date(s.clock.t.getTime() + 20000); await s.sync().flush();
  assert.equal(s.sync().status().outbox.pending, 0);
  assert.equal([...s.g.cals[SH].events.values()].filter(e => e.summary === 'Retry me').length, 1);
  // network drop after Google stored it: retry gets 409, adopts, no duplicate
  s.g.failNext(/POST/, 'net', 5);
  const r2 = await s.call('POST', '/api/events', { title: 'Dup?', date: '2026-12-13', assignee: 'dad' });
  assert.equal(r2.status, 202);
  const gid = r2.json.event.gid; s.g.failures = [];
  s.g.seed(SH, { id: gid, summary: 'Dup?', start: { date: '2026-12-13' }, end: { date: '2026-12-14' } });   // it had actually landed
  s.clock.t = new Date(s.clock.t.getTime() + 20000); await s.sync().flush();
  assert.equal(s.sync().status().outbox.pending, 0);
  assert.equal([...s.g.cals[SH].events.values()].filter(e => e.summary === 'Dup?').length, 1);
  s.close();
});

test('permanent rejection goes to the dead list; 24h-old transient ops give up', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.failNext(/POST/, 400, 1, 'invalid');
  const r = await s.call('POST', '/api/events', { title: 'Bad', date: '2026-12-12', assignee: 'dad' });
  assert.equal(r.status, 502);
  const st = s.sync().status(); assert.equal(st.outbox.pending, 0); assert.equal(st.outbox.dead.length, 1); assert.match(st.outbox.dead[0].error, /rejected/);
  s.g.failNext(/POST/, 500, 100);
  await s.call('POST', '/api/events', { title: 'Old', date: '2026-12-12', assignee: 'dad' });
  s.clock.t = new Date(s.clock.t.getTime() + 25 * 3600 * 1000);
  await s.sync().pollOnce(true); await s.sync().flush();
  assert.equal(s.sync().status().outbox.pending, 0); assert.equal(s.sync().status().outbox.dead.length, 2);
  s.close();
});

test('losing access marks calendar pending, falls back to iCal, and the queue waits', async () => {
  const s = await setup(); await s.sync().pollOnce(true);
  s.g.cals[SH].shared = false;
  await s.sync().pollOnce(true);
  assert.equal(s.sync().status().calendars.find(c => c.id === '10').mode, 'waiting');
  assert.ok((await T(s, '10')).every(e => e.via === 'api'), 'last known copy still shown');
  const r = await s.call('POST', '/api/events', { title: 'Later', date: '2026-12-12', assignee: 'dad' });
  assert.equal(r.status, 202);
  s.g.cals[SH].shared = true; s.clock.t = new Date(s.clock.t.getTime() + 70000);
  await s.sync().pollOnce(false);
  assert.equal(s.sync().status().outbox.pending, 0);
  s.close();
});

test('stale mirror (no successful poll for 15 min) falls back to iCal; GET /api/data never stores Google events in the blob', async () => {
  const s = await setup(); s.g.seed(SH, sg('z', 'Zed', dt('2026-12-08T14:00:00Z'), dt('2026-12-08T15:00:00Z')));
  await s.sync().pollOnce(true);
  assert.equal((await T(s, '10'))[0].via, 'api');
  s.clock.t = new Date(s.clock.t.getTime() + 16 * 60000);
  const st10 = await T(s, '10');
  assert.equal(st10.length, 1); assert.equal(st10[0].via, 'api', 'stale: last known Google copy keeps showing');
  assert.equal(s.sync().status().calendars.find(c => c.id === '10').mode, 'live-stale');
  const d = (await s.call('GET', '/api/data')).json;
  const back = await s.call('POST', '/api/data', { baseRev: d.rev, members, events: d.events, googleCals: d.googleCals, rewards: [], behavior: {}, completedDates: {} });
  assert.equal(back.status, 200);
  const stored = JSON.parse(fs.readFileSync(path.join(s.dir, 'data.json'), 'utf8'));
  assert.deepEqual(stored.data.events.map(e => e.id), ['c1'], 'only app-owned events persisted');
  assert.equal(fs.readFileSync(path.join(s.dir, 'data.json'), 'utf8').includes('SECRETSECRET'), false);
  s.close();
});

test('state persists across restart (mirror + outbox), /api/sync/status and /api/events stamp', async () => {
  const s = await setup(); s.g.seed(SH, sg('p', 'Persist', dt('2026-12-08T14:00:00Z'), dt('2026-12-08T15:00:00Z')));
  await s.sync().pollOnce(true);
  await s.call('POST', '/api/events', { title: 'Queued kid', date: '2026-12-15', assignee: 'alex' });
  const a = (await s.call('GET', '/api/events')).json; assert.equal(a.changed, true);
  const b = (await s.call('GET', '/api/events?since=' + encodeURIComponent(a.stamp))).json; assert.equal(b.changed, false);
  const gc = JSON.parse(fs.readFileSync(path.join(s.dir, 'gcal.json'), 'utf8'));
  assert.equal(gc.outbox.length, 1); assert.ok(gc.calendars['10'].syncToken);
  assert.equal(JSON.stringify(gc).includes('SECRETSECRET'), false);
  const app2 = createApp({ dataDir: s.dir, token: TOKEN, now: () => s.clock.t, fetch: s.fetchImpl, googleKey: s.g.keyJson, sleep: async () => {} });
  assert.equal(app2.locals.sync.status().outbox.pending, 1);
  assert.equal(app2.locals.sync.status().calendars.find(c => c.id === '10').mode, 'live');
  const st = (await s.call('GET', '/api/sync/status')).json; assert.equal(st.serviceAccount, 'sync@test.iam.gserviceaccount.com');
  assert.equal(JSON.stringify(st).includes('BEGIN PRIVATE KEY'), false);
  const now = (await s.call('POST', '/api/sync/now')).json; assert.ok(now.calendars);
  s.close();
});

test('no Google key configured: everything still works from iCal (display never loses events)', async () => {
  const s = await setup();
  const app = createApp({ dataDir: s.dir, token: TOKEN, now: () => s.clock.t, fetch: s.fetchImpl, googleKey: '' });
  const ev = await app.locals.sync.getEvents();
  assert.equal(ev.length, 1); assert.ok(ev.every(e => e.via === 'ical'), 'feed still works');
  const st = app.locals.sync.status(); assert.equal(st.apiEnabled, false);
  s.close();
});

test('iCal fallback parity: UTC to Eastern, date-only, owner default, title name override, window', () => {
  const text = ics([
    { uid: 'u1', title: 'Late game', dt: ':20261210T013000Z' }, { uid: 'u2', title: 'Birthday', dt: ';VALUE=DATE:20261220' },
    { uid: 'u3', title: "Harper's recital", dt: ':20261215T230000Z' }, { uid: 'old', title: 'Past', dt: ':20250101T120000Z' }, { uid: 'far', title: 'Far', dt: ':20280101T120000Z' }
  ]);
  const ev = C.parseICal(text, { entryId: '20', name: 'Kristy', kind: 'api', ownerId: 'mom' }, members, '2026-12-06');
  assert.deepEqual(ev.map(e => [e.title, e.date, e.time, e.assignee]), [['Late game', '2026-12-09', '8:30 PM', 'mom'], ['Birthday', '2026-12-20', '', 'mom'], ["Harper's recital", '2026-12-15', '6:00 PM', 'harper']]);
});
