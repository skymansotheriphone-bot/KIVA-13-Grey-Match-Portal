#!/usr/bin/env node
// KIVA 13 Grey — AES weekly sync
//   schedule: the Wednesday (or Thursday retry) before each tournament -> Day 1 rows,
//             work assignments, and the Sunday "possible paths" preview.
//   rankings: AES 2026-2027 U13 girls ranking -> homeRank + homeRecord in volleyball-live/current.
// Run:   node scripts/kiva-aes-sync.mjs            (uses MODE env: both|schedule|rankings)
// Env:   KIVA_FIREBASE_EMAIL, KIVA_FIREBASE_PASSWORD  (GitHub repo secrets)

const RTDB = 'https://volleyball-live-d3f7a-default-rtdb.firebaseio.com';
const IDENTITY = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=';
// public web api key (ships in the portal's HTML; identifies the project, grants nothing)
const WEB_API_KEY = 'AIzaSyDrHPPekhMb2MxaCxs5_0UyOln1x-35c2w';

const TEAM_NAME = 'KIVA 13 Grey';
const MODE = process.env.MODE || 'both';
const DRY = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');

// season events: [month, days, name, loc] — same order as the portal's seasonEvents
const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const SEASON = [
  ['JAN','2–3'], ['JAN','16–17'], ['JAN','23–24'], ['JAN','30–31'], ['FEB','13–14'], ['FEB','20–21'],
  ['MAR','6–7'], ['MAR','13–14'], ['APR','17–18'], ['APR','24–25'], ['MAY','8–9'], ['MAY','22–23'], ['JUN','5–6'],
];

const UA = { 'User-Agent': 'kiva-aes-sync/1.0', 'Accept': 'application/json' };
const log = (...a) => console.log(...a);

// ---------- small http helpers ----------
// AES sometimes answers a request with its website HTML (a 200 page) instead of JSON when a
// tournament's backend is briefly down. Treat that as "not available yet" rather than an error.
class NotReady extends Error {}

async function getJSON(url, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      const ct = r.headers.get('content-type') || '';
      if (!ct.includes('json')) throw new NotReady(`AES returned a web page instead of data (${url})`);
      return await r.json();
    } catch (e) {
      if (e instanceof NotReady || i === tries) throw e;
      await new Promise(r => setTimeout(r, 1500 * i));
    }
  }
}
async function putJSON(url, body) {
  const r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`PUT ${r.status} ${url} :: ${(await r.text()).slice(0, 300)}`);
}
async function patchJSON(url, body) {
  const r = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`PATCH ${r.status} ${url} :: ${(await r.text()).slice(0, 300)}`);
}

// ---------- dates (all in US Eastern) ----------
function easternNow(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}
function easternYmd(now = new Date()) { const e = easternNow(now); return `${e.y}-${String(e.m).padStart(2,'0')}-${String(e.d).padStart(2,'0')}`; }
// Season day -> UTC date string the portal uses (Date.UTC(year, monthIndex, day))
function seasonStart(i) { const [mo, days] = SEASON[i]; const day = +String(days).split('–')[0]; const y = 2027; return Date.UTC(y, MONTHS.indexOf(mo), day); }
function ymdFromUtc(ms) { const d = new Date(ms); return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`; }
function addDays(ymd, n) { const [y,m,d] = ymd.split('-').map(Number); return ymdFromUtc(Date.UTC(y, m-1, d + n)); }
function weekday(ymd) { const [y,m,d] = ymd.split('-').map(Number); return new Date(Date.UTC(y,m-1,d)).getUTCDay(); } // 0=Sun
// "the Wednesday before" tournament i: the Wednesday strictly before the Saturday start (Sat-3)
function wednesdayBefore(i) { return addDays(ymdFromUtc(seasonStart(i)), -3); }

// ---------- Firebase auth (REST) ----------
let ID_TOKEN = null;
async function signIn() {
  if (ID_TOKEN) return ID_TOKEN;
  const email = process.env.KIVA_FIREBASE_EMAIL, password = process.env.KIVA_FIREBASE_PASSWORD;
  if (!email || !password) throw new Error('KIVA_FIREBASE_EMAIL / KIVA_FIREBASE_PASSWORD are not set');
  const r = await fetch(IDENTITY + WEB_API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: true }) });
  if (!r.ok) throw new Error(`Firebase sign-in failed: ${r.status} ${(await r.text()).slice(0,200)}`);
  const j = await r.json(); ID_TOKEN = j.idToken; return ID_TOKEN;
}
const dbUrl = (path) => `${RTDB}/${path}.json`;
async function dbGet(path) { const r = await fetch(dbUrl(path)); if (!r.ok) throw new Error(`GET ${r.status} ${path}`); return r.json(); }
async function dbPatch(path, body) { const t = await signIn(); await patchJSON(`${dbUrl(path)}?auth=${t}`, body); }
async function dbPut(path, body) { const t = await signIn(); await putJSON(`${dbUrl(path)}?auth=${t}`, body); }

// ---------- AES ----------
function eventIdFromLink(link) {
  if (!link) return null;
  // landing link:  https://www.advancedeventsystems.com/events/47560
  let m = link.match(/advancedeventsystems\.com\/events?\/(\d+)/); if (m) return { eventId: m[1] };
  // results link:  https://results.advancedeventsystems.com/event/PTAwMDAwNDU4MjI5MA/…  (scheduler key, not the numeric id)
  m = link.match(/results\.advancedeventsystems\.com\/event\/([^/?#]+)/); if (m) return { schedulerKey: m[1] };
  return null;
}
async function resolveEvent(link) {
  const ref = eventIdFromLink(link); if (!ref) return null;
  if (ref.eventId) {
    const e = await getJSON(`https://www.advancedeventsystems.com/api/landing/events/${ref.eventId}`);
    return { eventId: e.eventId, key: e.eventSchedulerKey, posted: !!e.isSchedulerPosted, name: e.name, start: e.startDate };
  }
  // results link: scheduler key in the URL; look the event up via the results API
  const e = await getJSON(`https://results.advancedeventsystems.com/api/event/${ref.schedulerKey}`);
  return { eventId: e.EventId, key: ref.schedulerKey, posted: true, name: e.Name, start: e.StartDate };
}
async function findTeam(key) {
  const s = await getJSON(`https://results.advancedeventsystems.com/api/event/${key}/search/KIVA`);
  const t = (s.Teams || []).find(x => String(x.TeamName).trim().toLowerCase() === TEAM_NAME.toLowerCase());
  return t ? { teamId: t.TeamId, divisionId: t.DivisionId } : null;
}

// AES times come as "2027-01-02T12:30:00" (venue local, Eastern for our events) -> "12:30"
const hhmm = (dt) => { const m = String(dt || '').match(/T(\d{2}):(\d{2})/); return m ? `${m[1]}:${m[2]}` : null; };

async function syncScheduleFor(i, link) {
  const ev = await resolveEvent(link);
  if (!ev) { log(`[t${i}] no usable AES link`); return 0; }
  if (!ev.posted || !ev.key) { log(`[t${i}] not posted yet (${ev.name})`); return 0; }

  let team = null;
  try { team = await findTeam(ev.key); } catch (e) { if (e instanceof NotReady) { log(`[t${i}] AES data not answering right now (${ev.name}) — will retry next run`); return 0; } throw e; }
  if (!team) { log(`[t${i}] ${TEAM_NAME} not found in event ${ev.name}`); return 0; }

  const base = `https://results.advancedeventsystems.com/api/event/${ev.key}/division/${team.divisionId}/team/${team.teamId}/schedule`;
  let cur, work, fut;
  try {
    [cur, work, fut] = await Promise.all([
      getJSON(`${base}/current`),
      getJSON(`${base}/work`),
      getJSON(`${base}/future`),
    ]);
  } catch (e) {
    if (e instanceof NotReady) { log(`[t${i}] AES data not answering right now (${ev.name}) — will retry next run`); return 0; }
    throw e;
  }
  const all = (await dbGet('match-center/tournaments')) || {};
  const existing = Object.entries(all)
    .filter(([k, v]) => k !== '_aesLinks' && k !== '_ticketLinks' && k !== '_infoLinks' && k !== '_bracketPreviews' && v && Number(v.tournament) === i);

  const sameRow = (r) => existing.some(([, e]) =>
    Number(e.day) === r.day && e.kind === r.kind &&
    String(e.time || '') === String(r.time || '') &&
    String(e.opponent || '').trim().toLowerCase() === String(r.opponent || '').trim().toLowerCase() &&
    (r.kind !== 'match' || String(e.court || '') === String(r.court || ''))
  );

  const add = {};
  const push = (row) => { if (!sameRow(row)) { const k = `-aes${i}${Date.now().toString(36)}${Object.keys(add).length}`; add[k] = row; } };

  // Day 1 pool matches (Saturday = day 1)
  for (const p of cur || []) {
    for (const m of (p.Matches || [])) {
      const time = hhmm(m.ScheduledStartDateTime); if (!time) continue;
      const isHome = Number(m.FirstTeamId) === team.teamId;
      const opponent = String(isHome ? m.SecondTeamName : m.FirstTeamName).trim();
      push({ tournament: i, day: 1, kind: 'match', opponent, time, court: (m.Court && m.Court.Name) || '' });
    }
  }
  // our work assignment(s)
  for (const w of work || []) {
    const time = hhmm(w.Match && w.Match.ScheduledStartDateTime); if (!time) continue;
    push({ tournament: i, day: 1, kind: 'work', opponent: '', assignment: 'Work assignment', time, court: (w.Match && w.Match.Court && w.Match.Court.Name) || '' });
  }

  // Sunday preview: one row per possible pool finish (labeled "1st", "2nd", …)
  if (Array.isArray(fut) && fut.length) {
    const ORD = ['1st','2nd','3rd','4th','5th','6th'];
    const rows = fut.map((f, n) => {
      const play = (f.NextPlay && f.NextPlay.FullName) || '';
      const nm = f.NextMatch || {}, wk = f.WorkMatch || {};
      const divShort = play.replace(/\s+/g, ' ').trim();                       // "13s Gold"
      const round = /Gold|Silver|Bronze/i.test(divShort) ? (n < 2 ? 'quarterfinal' : 'semifinal') : '';
      return {
        place: ORD[n] || `${n + 1}th`,
        what: `${divShort}${round ? ' · ' + round : ''}`,
        time: hhmm(nm.ScheduledStartDateTime) || '',
        court: (nm.Court && nm.Court.Name) || '',
        work: hhmm(wk.ScheduledStartDateTime) || '',
      };
    });
    const prev = (all._bracketPreviews && all._bracketPreviews[i]) || {};
    const preview = {
      title: prev.title || 'Sunday — times depend on Saturday',
      intro: prev.intro || "We'll know our Sunday court and time after Saturday's pool play. It depends on where we finish:",
      note: prev.note || 'All four start at 12:30 PM.',
      rows,
    };
    if (JSON.stringify({ ...prev, rows: undefined }) !== JSON.stringify({ ...preview, rows: undefined }) || JSON.stringify(prev.rows) !== JSON.stringify(rows)) {
      if (DRY) log(`[t${i}] would write _bracketPreviews/${i}:`, JSON.stringify(preview));
      else await dbPut(`match-center/tournaments/_bracketPreviews/${i}`, preview);
    }
  }

  const n = Object.keys(add).length;
  if (!n) { log(`[t${i}] nothing new (${ev.name})`); return 0; }
  if (DRY) log(`[t${i}] would add ${n} rows:`, JSON.stringify(add, null, 1));
  else { await dbPatch('match-center/tournaments', add); log(`[t${i}] added ${n} rows (${ev.name})`); }
  return n;
}

// ---------- rankings ----------
async function syncRankings() {
  const j = await getJSON('https://www.advancedeventsystems.com/api/ranking/130002/100213/2026/national/aes');
  const list = j.value || [];
  const me = list.find(t => String(t.team || '').toLowerCase() === TEAM_NAME.toLowerCase() || String(t.teamCode || '').toLowerCase() === 'g13akiva5pr');
  if (!me) { log(`[rankings] ${TEAM_NAME} not in the 2026-2027 list yet — skipping`); return 0; }
  const rank = me.national && me.national.current && me.national.current.rank;
  const wins = me.national && me.national.current && me.national.current.wins;
  const losses = me.national && me.national.current && me.national.current.losses;
  if (!rank || wins == null || losses == null) { log('[rankings] incomplete record — skipping'); return 0; }

  const cur = (await dbGet('volleyball-live/current')) || {};
  const nextRank = `#${rank}`, nextRecord = `${wins}-${losses}`;
  if (cur.homeRank === nextRank && cur.homeRecord === nextRecord) { log(`[rankings] unchanged (${nextRank} ${nextRecord})`); return 0; }
  if (DRY) { log(`[rankings] would set homeRank=${nextRank} homeRecord=${nextRecord}`); return 0; }
  await dbPatch('volleyball-live/current', { homeRank: nextRank, homeRecord: nextRecord });
  log(`[rankings] set homeRank=${nextRank} homeRecord=${nextRecord}`);
  return 1;
}

// ---------- main ----------
(async () => {
  log(`MODE=${MODE} DRY=${DRY} today(ET)=${easternYmd()}`);
  const today = easternYmd();
  const wd = weekday(today);
  const isWednesday = wd === 3, isThursday = wd === 4;
  const isScheduledEvent = (process.env.EVENT_NAME || '') === 'schedule';

  let didSomething = false;

  const wantSchedule = MODE === 'both' || MODE === 'schedule';
  const wantRankings = MODE === 'both' || MODE === 'rankings';

  if (wantSchedule) {
    const links = (await dbGet('match-center/tournaments/_aesLinks')) || [];
    // which tournament(s) is "Wednesday before" today (or Thursday retry)?
    const due = [];
    for (let i = 0; i < SEASON.length; i++) {
      const wed = wednesdayBefore(i);
      if (today === wed) due.push(i);
      else if (today === addDays(wed, 1)) due.push(i);           // Thursday retry
    }
    if (!due.length && isScheduledEvent) {
      log('no tournament is due today — nothing to do');
    } else if (!due.length && !isScheduledEvent) {
      log('no tournament is due today — (manual run: nothing to schedule)');
    }
    for (const i of due) {
      if (!links[i]) { log(`[t${i}] no AES link stored — skipping`); continue; }
      const n = await syncScheduleFor(i, links[i]);
      if (n > 0) didSomething = true;
    }
  }

  if (wantRankings) {
    const n = await syncRankings();
    if (n > 0) didSomething = true;
  }
  log(didSomething ? 'done' : 'nothing to do');
})().catch(e => { console.error('ERROR:', e && e.stack || e); process.exit(1); });
