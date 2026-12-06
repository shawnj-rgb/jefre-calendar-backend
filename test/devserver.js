'use strict';
// Local integration server: real backend code + fake Google. Used by the browser tests. Not deployed.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { createApp } = require('../server');
const { FakeGoogle } = require('./fakegoogle');
const PORT = Number(process.argv[2] || 18793), ADMIN = PORT + 1;
const SH = 'shawnj@naturescurrent.com', KR = 'kristy@gmail.com', SOC = 'abc@import.calendar.google.com';
const g = new FakeGoogle(); g.addCal(SH, true); g.addCal(KR, false);
const day = n => { const d = new Date(Date.now() + n * 86400000); return d.toISOString().slice(0, 10); };
const utc = (n, h) => `${day(n).replace(/-/g, '')}T${String(h).padStart(2, '0')}0000Z`;
const ics = ev => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + ev.map(e => `BEGIN:VEVENT\r\nUID:${e[0]}\r\nSUMMARY:${e[1]}\r\nDTSTART${e[2]}\r\nEND:VEVENT\r\n`).join('') + 'END:VCALENDAR\r\n' + ' '.repeat(120);
const feeds = {
  shawnj: ics([['s1', 'Old iCal Dentist', ':' + utc(2, 15)]]),
  kristy: ics([['k1', 'Alex orthodontist', ':' + utc(3, 14)], ['k2', 'Kristy book club', ';VALUE=DATE:' + day(4).replace(/-/g, '')]]),
  abc: ics([['so1', 'Soccer vs Tigers', ':' + utc(5, 15)]])
};
const fetchImpl = async (u, init) => {
  if (u.startsWith('https://calendar.google.com/calendar/ical/')) {
    const k = u.includes('shawnj') ? 'shawnj' : u.includes('kristy') ? 'kristy' : 'abc';
    return { ok: true, status: 200, text: async () => feeds[k] };
  }
  return g.fetch(u, init);
};
const sg = (id, summary, start, end, x = {}) => ({ id, summary, start, end, iCalUID: id + '@google.com', organizer: { self: true }, ...x });
g.seed(SH, sg('gm1', 'Budget review', { dateTime: day(1) + 'T14:00:00-05:00' }, { dateTime: day(1) + 'T15:00:00-05:00' }, { location: 'HQ Room 2', description: 'Bring the numbers', attendees: [{ self: true, responseStatus: 'accepted' }, { email: 'x@y.z', responseStatus: 'accepted' }] }));
g.seed(SH, sg('gm2', 'Dentist (mine)', { dateTime: day(2) + 'T10:00:00-05:00' }, { dateTime: day(2) + 'T11:00:00-05:00' }, { location: 'Main St' }));
g.seed(SH, sg('gm3', 'Conference', { date: day(3) }, { date: day(6) }));
g.seed(SH, sg('gm4', '<img src=x onerror="window.__xss=1"> bad title', { dateTime: day(1) + 'T09:00:00-05:00' }, { dateTime: day(1) + 'T09:30:00-05:00' }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jcdev-'));
const bk = JSON.parse(fs.readFileSync('/workspace/jefre-calendar/backend-before-phase2.json', 'utf8'));
const blob = { members: bk.members, events: bk.events.filter(e => !(e.googleCalId || e.source || String(e.id).startsWith('g_'))), googleCals: [{ id: '10', name: 'Shawn' }, { id: '20', name: 'Kristy' }, { id: '30', name: 'Shawn' }], rewards: bk.rewards, behavior: bk.behavior, completedDates: bk.completedDates };
const u = id => `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/private-FAKESECRET/basic.ics`;
fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ rev: 3, updatedAt: new Date().toISOString(), data: blob }));
fs.writeFileSync(path.join(dir, 'private.json'), JSON.stringify(process.env.DEV_V1 ? { ical: { 10: u(SH), 20: u(KR), 30: u(SOC) } } : { v: 2, cals: { 10: SH, 20: KR }, ical: { 30: u(SOC) } }));
const app = createApp({ dataDir: dir, token: 'TESTTOKEN', origins: ['*'], fetch: fetchImpl, googleKey: g.keyJson, sleep: async () => {}, pollMs: 2000, flushMs: 1000 });
app.locals.sync.start();
http.createServer(app).listen(PORT, () => console.log('dev backend on', PORT));
const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b ? JSON.parse(b) : {})); });
http.createServer(async (req, res) => {
  const b = await read(req); let out = { ok: true };
  if (req.url === '/share-kristy') { g.cals[KR].shared = true; g.seed(KR, sg('kg1', 'Harper dentist (Kristy cal)', { date: day(7) }, { date: day(8) })); }
  else if (req.url === '/seed') g.seed(b.cal === 'kr' ? KR : SH, b.ev);
  else if (req.url === '/patch') g.externalPatch(b.cal === 'kr' ? KR : SH, b.id, b.patch);
  else if (req.url === '/fail') g.failNext(new RegExp(b.match), b.status, b.times || 1, b.reason);
  else if (req.url === '/del') g.externalDelete(b.cal === 'kr' ? KR : SH, b.id);
  else if (req.url === '/events') out = { sh: [...g.cals[SH].events.values()], kr: [...g.cals[KR].events.values()], posts: g.calls.filter(c => c.method !== 'GET').map(c => ({ m: c.method, path: c.path, q: c.q, body: c.body })) };
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
}).listen(ADMIN);
