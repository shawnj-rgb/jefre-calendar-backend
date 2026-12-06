'use strict';
const crypto = require('crypto');
const { TZ, etParts, fmt12, addDays, plusHour } = require('./tz');

const B32 = '0123456789abcdefghijklmnopqrstuv'; // Google event ids allow base32hex
function newGid() {
  const b = crypto.randomBytes(20);
  let s = 'jc';
  for (const x of b) s += B32[x & 31];
  return s;
}

const RRULES = {
  daily: 'RRULE:FREQ=DAILY',
  weekdays: 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
  weekends: 'RRULE:FREQ=WEEKLY;BYDAY=SA,SU',
  weekly: 'RRULE:FREQ=WEEKLY',
  monthly: 'RRULE:FREQ=MONTHLY'
};

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Same semantics as the browser's matchMemberFromText (names are matched as whole words, possessive ok).
function matchMemberFromText(text, members) {
  if (!text) return '';
  const lower = String(text).toLowerCase();
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  for (const m of sorted) {
    const name = String(m.name || '').toLowerCase();
    if (!name) continue;
    if (new RegExp(`\\b${esc(name)}(?:'s|\u2019s)?\\b`, 'i').test(lower)) return m.id;
  }
  return '';
}

function ownerOf(calName, members) {
  if (!calName) return '';
  const c = calName.toLowerCase();
  const o = members.find(m => m.name && (m.name.toLowerCase().includes(c) || c.includes(m.name.toLowerCase())));
  return o ? o.id : '';
}

// Keep only what the display needs (also keeps gcal.json small). Attendee emails are not stored.
function trim(g) {
  const out = {
    id: g.id, etag: g.etag, status: g.status, summary: g.summary,
    start: g.start, end: g.end, location: g.location,
    iCalUID: g.iCalUID, recurringEventId: g.recurringEventId, eventType: g.eventType,
    extendedProperties: g.extendedProperties && g.extendedProperties.private ? { private: g.extendedProperties.private } : undefined,
    guestsCanModify: g.guestsCanModify || undefined
  };
  if (g.description) out.description = String(g.description).slice(0, 600);
  if (g.organizer) out.organizer = { self: !!g.organizer.self };
  if (Array.isArray(g.attendees)) out.attendees = g.attendees.map(a => ({ self: !!a.self, responseStatus: a.responseStatus }));
  return out;
}

function accept(g) {
  if (!g || g.status === 'cancelled') return false;
  if (g.eventType === 'workingLocation') return false;
  if (Array.isArray(g.attendees) && g.attendees.some(a => a.self && a.responseStatus === 'declined')) return false;
  return true;
}

function startOf(g) {
  if (g.start && g.start.dateTime) {
    const p = etParts(new Date(g.start.dateTime));
    return { date: p.date, hm: p.hm, allDay: false };
  }
  if (g.start && g.start.date) return { date: g.start.date, hm: '', allDay: true };
  return null;
}

function readOnlyReason(g, kind) {
  if (kind !== 'api') return kind === 'feed' ? 'Read-only calendar' : 'Read-only until the calendar link is live';
  if (g.eventType && g.eventType !== 'default') return 'Special event type';
  if (Array.isArray(g.attendees) && g.attendees.some(a => !a.self)) return 'Has guests (edit in Google Calendar so nobody gets an email)';
  if (g.organizer && g.organizer.self === false && !g.guestsCanModify) return 'Organized by someone else';
  return '';
}

function googleToApp(g, cal, members) {
  const st = startOf(g);
  if (!st) return null;
  const priv = (g.extendedProperties && g.extendedProperties.private) || {};
  const title = g.summary || '(no title)';
  let assignee = '';
  if (Object.prototype.hasOwnProperty.call(priv, 'jcAssignee') && (priv.jcAssignee === '' || members.some(m => m.id === priv.jcAssignee))) {
    assignee = priv.jcAssignee;
  } else {
    assignee = cal.ownerId || '';
    const tm = matchMemberFromText(title, members);
    if (tm && tm !== assignee) assignee = tm;
  }
  let endTime = '', endDate = '';
  if (st.allDay) {
    const last = g.end && g.end.date ? addDays(g.end.date, -1) : st.date;
    if (last > st.date) endDate = last;
  } else if (g.end && g.end.dateTime) {
    const e = etParts(new Date(g.end.dateTime));
    endTime = e.hm;
    if (e.date > st.date) endDate = e.date;
  }
  const ro = readOnlyReason(g, 'api');
  const ev = {
    id: `g_a_${cal.entryId}_${g.id}`,
    gid: g.id,
    title,
    date: st.date,
    time: st.hm ? fmt12(st.hm) : '',
    startTime: st.hm,
    endTime,
    allDay: st.allDay,
    type: 'event',
    assignee,
    completed: false,
    googleCalId: cal.entryId,
    source: cal.name,
    ext: true,
    via: 'api',
    readOnly: !!ro,
    recurring: !!g.recurringEventId,
    seriesId: g.recurringEventId || ''
  };
  if (endDate) ev.endDate = endDate;
  if (g.location) ev.location = g.location;
  if (g.description) ev.description = g.description;
  if (ro) ev.lockReason = ro;
  return ev;
}

// ---- iCal fallback (same behavior as the old in-browser parser) ----
function extractDate(line) {
  const m = line.match(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
    const p = etParts(d);
    return { date: p.date, time: fmt12(p.hm) };
  }
  const dm = line.match(/(\d{8})/);
  if (!dm) return null;
  const s = dm[1];
  return { date: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, time: '' };
}

function parseICal(text, cal, members, todayStr) {
  const events = [];
  const lines = String(text).split(/\r?\n/);
  const [y, mo, d] = todayStr.split('-').map(Number);
  const cut = new Date(Date.UTC(y, mo - 1 + 12, d));
  const cutoff = `${cut.getUTCFullYear()}-${String(cut.getUTCMonth() + 1).padStart(2, '0')}-${String(cut.getUTCDate()).padStart(2, '0')}`;
  let cur = null, n = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    while (i + 1 < lines.length && (lines[i + 1].startsWith(' ') || lines[i + 1].startsWith('\t'))) line += lines[++i].substring(1);
    if (line.startsWith('BEGIN:VEVENT')) cur = {};
    else if (line.startsWith('END:VEVENT') && cur) {
      if (cur.summary && cur.dtstart) {
        const ex = extractDate(cur.dtstart);
        if (ex && ex.date >= todayStr && ex.date <= cutoff) {
          const title = cur.summary.replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/gi, ' ').replace(/\\\\/g, '\\');
          let assignee = cal.ownerId || '';
          const tm = matchMemberFromText(title, members);
          if (tm && tm !== assignee) assignee = tm;
          events.push({
            id: `g_i_${cal.entryId}_${String(cur.uid || 'n' + (n++)).replace(/[^A-Za-z0-9@._-]/g, '_')}`,
            title, date: ex.date, time: ex.time || '', type: 'event', assignee, completed: false,
            googleCalId: cal.entryId, source: cal.name, ext: true, via: 'ical', readOnly: true,
            lockReason: cal.kind === 'feed' ? 'Read-only calendar' : 'Read-only until the calendar link is live'
          });
        }
      }
      cur = null;
    } else if (cur) {
      if (line.startsWith('SUMMARY:')) cur.summary = line.substring(8);
      else if (line.startsWith('DTSTART')) cur.dtstart = line;
      else if (line.startsWith('UID:')) cur.uid = line.substring(4);
    }
  }
  return events;
}

// ---- writes ----
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function when(date, startTime, endTime, spanDays = 0) {
  if (startTime) {
    const endDate = addDays(date, spanDays);
    const end = endTime && (spanDays > 0 || endTime > startTime) ? endTime : plusHour(startTime);
    return {
      start: { dateTime: `${date}T${startTime}:00`, timeZone: TZ },
      end: { dateTime: `${endDate}T${end}:00`, timeZone: TZ }
    };
  }
  return { start: { date }, end: { date: addDays(date, spanDays + 1) } };
}

function insertBody({ gid, title, date, startTime, endTime, location, assignee, recurrence }) {
  const body = {
    id: gid,
    summary: title,
    ...when(date, startTime, endTime),
    reminders: { useDefault: true },
    extendedProperties: { private: { jcId: gid, jcAssignee: assignee || '', jcSrc: 'jefre-calendar', jcV: '1' } }
  };
  if (location) body.location = location;
  if (recurrence && RRULES[recurrence]) body.recurrence = [RRULES[recurrence]];
  return body;
}

module.exports = {
  newGid, RRULES, matchMemberFromText, ownerOf, trim, accept, googleToApp, parseICal, extractDate,
  insertBody, when, DATE_RE, TIME_RE, readOnlyReason
};
