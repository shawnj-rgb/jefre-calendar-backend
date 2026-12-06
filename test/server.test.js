'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');

const TOKEN = 'test-token-0123456789';
const ORIGIN = 'https://dashing-figolla-20d03a.netlify.app';
const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Test\r\nDTSTART:20261210T005000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' + 'x'.repeat(100);
const SECRET_URL = 'https://calendar.google.com/calendar/ical/abc%40example.com/private-SECRETSECRET/basic.ics';

function mkdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'jcb-')); }
async function start(opts = {}) {
  let fetchCalls = 0;
  const clock = { t: new Date('2026-12-06T20:00:00Z') };
  const app = createApp({
    dataDir: opts.dataDir || mkdir(), token: opts.token === undefined ? TOKEN : opts.token,
    now: () => clock.t,
    fetch: opts.fetch || (async (url) => { fetchCalls++; return { ok: true, status: 200, text: async () => ICS }; })
  });
  const server = http.createServer(app).listen(0);
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, { body, token = TOKEN, origin } = {}) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (origin) headers.Origin = origin;
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let json; try { json = JSON.parse(txt); } catch (e) {}
    return { status: r.status, json, txt, headers: r.headers };
  };
  return { app, server, call, clock, fetchCalls: () => fetchCalls, close: () => server.close() };
}
const blob = (extra = {}) => ({
  members: [{ id: 'alex', name: 'Alex', points: 2 }, { id: 'dad', name: 'Shawn', points: 0 }],
  events: [{ id: '1', title: 'Make bed', type: 'chore', assignee: 'alex' }],
  googleCals: [{ id: '10', name: 'Shawn', url: SECRET_URL }],
  rewards: [], behavior: {}, completedDates: {}, ...extra
});

test('healthz is open; api needs token', async () => {
  const s = await start();
  assert.equal((await s.call('GET', '/healthz', { token: null })).status, 200);
  assert.equal((await s.call('GET', '/api/data', { token: null })).status, 401);
  assert.equal((await s.call('GET', '/api/data', { token: 'wrong' })).status, 401);
  assert.equal((await s.call('POST', '/api/data', { token: null, body: blob({ baseRev: 0 }) })).status, 401);
  assert.equal((await s.call('GET', '/api/ical/10', { token: null })).status, 401);
  assert.equal((await s.call('GET', '/api/data')).status, 200);
  s.close();
});

test('no token configured fails closed (503)', async () => {
  const s = await start({ token: '' });
  assert.equal((await s.call('GET', '/api/data')).status, 503);
  s.close();
});

test('CORS locked to the netlify site', async () => {
  const s = await start();
  const ok = await s.call('GET', '/api/data', { origin: ORIGIN });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
  const bad = await s.call('GET', '/api/data', { origin: 'https://evil.example' });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(s.server.address() && `http://127.0.0.1:${s.server.address().port}/api/data`, { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/i);
  s.close();
});

test('POST/GET roundtrip; iCal urls never returned; rev guard', async () => {
  const s = await start();
  const g0 = await s.call('GET', '/api/data');
  assert.equal(g0.json.rev, 0);
  const p = await s.call('POST', '/api/data', { body: blob({ baseRev: 0 }) });
  assert.equal(p.status, 200); assert.equal(p.json.rev, 1);
  const g = await s.call('GET', '/api/data');
  assert.equal(g.json.rev, 1);
  assert.ok(!g.txt.includes('SECRETSECRET') && !g.txt.includes('calendar.google.com'));
  assert.deepEqual(g.json.googleCals, [{ id: '10', name: 'Shawn', url: '', hasUrl: true, calendarId: '', twoWay: false }]);
  assert.equal(g.json.members[0].points, 2);
  // stale overwrite rejected, data unchanged
  const stale = await s.call('POST', '/api/data', { body: blob({ baseRev: 0, members: [{ id: 'x', name: 'X' }] }) });
  assert.equal(stale.status, 409);
  assert.equal((await s.call('GET', '/api/data')).json.members[0].id, 'alex');
  // missing baseRev rejected
  assert.equal((await s.call('POST', '/api/data', { body: blob() })).status, 400);
  // current rev accepted, urls kept when client sends none
  const p2 = await s.call('POST', '/api/data', { body: blob({ baseRev: 1, googleCals: [{ id: '10', name: 'Shawn', url: '' }] }) });
  assert.equal(p2.status, 200);
  assert.equal((await s.call('GET', '/api/ical/10')).status, 200);
  // removing the calendar drops its private url
  await s.call('POST', '/api/data', { body: blob({ baseRev: 2, googleCals: [] }) });
  assert.equal((await s.call('GET', '/api/ical/10')).status, 404);
  s.close();
});

test('rejects empty members, bad json, non-google ical urls', async () => {
  const s = await start();
  assert.equal((await s.call('POST', '/api/data', { body: blob({ baseRev: 0, members: [] }) })).status, 400);
  assert.equal((await s.call('POST', '/api/data', { body: { baseRev: 0 } })).status, 400);
  assert.equal((await s.call('POST', '/api/data', { body: blob({ baseRev: 0, googleCals: [{ id: '1', name: 'x', url: 'http://169.254.169.254/latest' }] }) })).status, 400);
  const r = await fetch(`http://127.0.0.1:${s.server.address().port}/api/data`, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(r.status, 400);
  s.close();
});

test('iCal route: serves, caches 5 min, unknown id 404, upstream error -> 502 (stale served if cached)', async () => {
  let fail = false, calls = 0;
  const s = await start({ fetch: async () => { calls++; if (fail) return { ok: false, status: 500, text: async () => '' }; return { ok: true, status: 200, text: async () => ICS }; } });
  await s.call('POST', '/api/data', { body: blob({ baseRev: 0 }) });
  const a = await s.call('GET', '/api/ical/10');
  assert.equal(a.status, 200); assert.ok(a.txt.includes('BEGIN:VCALENDAR')); assert.match(a.headers.get('content-type'), /text\/calendar/);
  await s.call('GET', '/api/ical/10');
  assert.equal(calls, 1);
  assert.equal((await s.call('GET', '/api/ical/nope')).status, 404);
  s.clock.t = new Date(s.clock.t.getTime() + 6 * 60 * 1000);
  fail = true;
  const st = await s.call('GET', '/api/ical/10');
  assert.equal(st.status, 200); assert.equal(st.headers.get('x-stale'), '1');
  s.close();
  const s2 = await start({ fetch: async () => ({ ok: false, status: 500, text: async () => '' }) });
  await s2.call('POST', '/api/data', { body: blob({ baseRev: 0 }) });
  const e = await s2.call('GET', '/api/ical/10');
  assert.equal(e.status, 502); assert.ok(!e.txt.includes('SECRET'));
  s2.close();
});

test('persistence: data survives a restart (new app on the same dir); no tmp files left', async () => {
  const dir = mkdir();
  const s = await start({ dataDir: dir });
  await s.call('POST', '/api/data', { body: blob({ baseRev: 0 }) });
  s.close();
  const s2 = await start({ dataDir: dir });
  const g = await s2.call('GET', '/api/data');
  assert.equal(g.json.rev, 1); assert.equal(g.json.members[0].points, 2);
  assert.equal((await s2.call('GET', '/api/ical/10')).status, 200);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  assert.equal((fs.statSync(path.join(dir, 'private.json')).mode & 0o777), 0o600);
  s2.close();
});

test('daily dated backups, last 14 kept', async () => {
  const dir = mkdir();
  const s = await start({ dataDir: dir });
  let rev = 0;
  for (let i = 0; i < 20; i++) {
    s.clock.t = new Date(Date.UTC(2026, 10, 10 + i, 17, 0, 0)); // Nov 10.. Nov 29, noon ET
    const r = await s.call('POST', '/api/data', { body: blob({ baseRev: rev, members: [{ id: 'a', name: 'A', points: i }] }) });
    assert.equal(r.status, 200); rev = r.json.rev;
  }
  const files = fs.readdirSync(path.join(dir, 'backups')).filter(f => f.startsWith('data-')).sort();
  assert.equal(files.length, 14);
  assert.equal(files[0], 'data-2026-11-16.json'); assert.equal(files[13], 'data-2026-11-29.json');
  const last = JSON.parse(fs.readFileSync(path.join(dir, 'backups', files[13]), 'utf8'));
  assert.equal(last.data.members[0].points, 19);
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(f => f.startsWith('private-')).length, 14);
  s.close();
});

test('legacy payload with urls in googleCals is migrated out of the public blob', async () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ rev: 5, updatedAt: 'x', data: { members: [{ id: 'a', name: 'A' }], events: [], googleCals: [{ id: '3', name: 'K', url: SECRET_URL }], rewards: [], behavior: {}, completedDates: {} } }));
  const s = await start({ dataDir: dir });
  const g = await s.call('GET', '/api/data');
  assert.ok(!g.txt.includes('SECRET'));
  // a personal calendar link becomes a two-way calendar id; the secret link is dropped
  assert.equal((await s.call('GET', '/api/ical/3')).status, 404);
  assert.ok(!fs.readFileSync(path.join(dir, 'data.json'), 'utf8').includes('SECRET'));
  const pv = JSON.parse(fs.readFileSync(path.join(dir, 'private.json'), 'utf8'));
  assert.deepEqual(pv.cals, { 3: 'abc@example.com' }); assert.deepEqual(pv.ical, {});
  s.close();
});

test('v2 migration: personal links -> calendar ids (links deleted everywhere on disk), feed links kept; POST rules', async () => {
  const dir = mkdir();
  const FEED = 'https://calendar.google.com/calendar/ical/xyz%40import.calendar.google.com/private-FEEDSECRET/basic.ics';
  const K = 'https://calendar.google.com/calendar/ical/kris%40gmail.com/private-KSECRET/basic.ics';
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ rev: 7, updatedAt: 'x', data: { members: [{ id: 'a', name: 'A' }], events: [], googleCals: [{ id: '10', name: 'Shawn' }, { id: '20', name: 'Kristy' }, { id: '30', name: 'Soccer' }], rewards: [], behavior: {}, completedDates: {} } }));
  fs.writeFileSync(path.join(dir, 'private.json'), JSON.stringify({ ical: { 10: SECRET_URL, 20: K, 30: FEED } }));
  fs.mkdirSync(path.join(dir, 'backups'));
  fs.writeFileSync(path.join(dir, 'backups', 'private-2026-12-06.json'), JSON.stringify({ ical: { 10: SECRET_URL, 20: K, 30: FEED } }));
  const s = await start({ dataDir: dir });
  const pv = JSON.parse(fs.readFileSync(path.join(dir, 'private.json'), 'utf8'));
  assert.deepEqual(pv.cals, { 10: 'abc@example.com', 20: 'kris@gmail.com' });
  assert.deepEqual(Object.keys(pv.ical), ['30']); assert.equal(pv.v, 2);
  for (const f of fs.readdirSync(path.join(dir, 'backups'))) {
    const txt = fs.readFileSync(path.join(dir, 'backups', f), 'utf8');
    assert.ok(!txt.includes('SECRETSECRET') && !txt.includes('KSECRET'), f);
  }
  const g = await s.call('GET', '/api/data');
  assert.deepEqual(g.json.googleCals.map(c => [c.id, c.twoWay, c.calendarId, c.hasUrl]), [['10', true, 'abc@example.com', false], ['20', true, 'kris@gmail.com', false], ['30', false, '', true]]);
  assert.ok(!g.txt.includes('FEEDSECRET'));
  assert.deepEqual(s.app.locals.sync.status().calendars.map(c => [c.id, c.kind]), [['10', 'api'], ['20', 'api'], ['30', 'feed']]);
  assert.equal((await s.call('GET', '/api/ical/30')).status, 200);
  // an old page that posts calendars without ids keeps them; a new calendar can be added by id
  const p = await s.call('POST', '/api/data', { body: { baseRev: 7, members: [{ id: 'a', name: 'A' }], events: [], googleCals: [{ id: '10', name: 'Shawn', url: '' }, { id: '20', name: 'Kristy' }, { id: '30', name: 'Soccer' }, { id: '40', name: 'Work', calendarId: ' Team@Example.com ' }] } });
  assert.equal(p.status, 200);
  const pv2 = JSON.parse(fs.readFileSync(path.join(dir, 'private.json'), 'utf8'));
  assert.deepEqual(pv2.cals, { 10: 'abc@example.com', 20: 'kris@gmail.com', 40: 'team@example.com' }); assert.ok(pv2.ical['30']);
  for (const bad of ['not an email', 'x@import.calendar.google.com', 'a@b']) {
    const r = await s.call('POST', '/api/data', { body: { baseRev: 8, members: [{ id: 'a', name: 'A' }], events: [], googleCals: [{ id: '50', name: 'X', calendarId: bad }] } });
    assert.equal(r.status, 400, bad);
  }
  // restart: no re-migration, nothing lost
  const s2 = await start({ dataDir: dir });
  assert.equal(s2.app.locals.sync.status().calendars.length, 4);
  s.close(); s2.close();
});
