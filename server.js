'use strict';
// Oak Hills Scramble: one small Node server, no packages to install.
// Serves the page, keeps the scores in one JSON file, and pushes every change to open phones (server-sent events).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3100;
const BIND = process.env.BIND || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'scores.json');
const PIN_FILE = path.join(DATA_DIR, 'host-pin');
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
// The few picture files the page uses, read once at start.
const FILES = {};
for (const [url, file, type] of [['/logo.svg', 'logo.svg', 'image/svg+xml'], ['/icon-180.png', 'icon-180.png', 'image/png'], ['/apple-touch-icon.png', 'icon-180.png', 'image/png']]) {
  try { FILES[url] = { body: fs.readFileSync(path.join(__dirname, 'public', file)), type }; } catch {}
}
const MAX_TEAMS = 80;
const MAX_PHONES = 4; // a four-man team: up to four players signed in with their own cell numbers
const MAX_CHIRPS = 60;
const MAX_COMMENTS = 250;
const MAX_ALERTS = 40;     // heating-up / choking alerts kept for everyone's phone
const PAR = [4, 4, 3, 4, 3, 4, 4, 5, 4, 5, 4, 5, 3, 4, 3, 4, 4, 4];
const CHIRP_DIR = path.join(DATA_DIR, 'chirps');

fs.mkdirSync(DATA_DIR, { recursive: true });
try { for (const f of fs.readdirSync(CHIRP_DIR)) fs.unlinkSync(path.join(CHIRP_DIR, f)); } catch {}
function readPin() {
  if (process.env.HOST_PIN) return String(process.env.HOST_PIN).trim();
  try { return fs.readFileSync(PIN_FILE, 'utf8').trim(); } catch { return ''; }
}
const PIN = readPin();

// ---------- data ----------
// Two boards share this server: the real tournament, and a demo sandbox with made-up teams that anyone can play with.
// `state` always points at the board the current request is for (see use()).
let state = null;
function blank() { return { name: '', rev: 0, teams: [], fee: { amount: 0, per: 'player', venmo: '' }, playoff: { a: null, b: null, winner: null }, chirps: [], comments: [], alerts: [], contests: { ctp: 13, ld: 8, putt: 10 }, cart: { name: '', phone: '', venmo: '', price: 0 } }; }
function load(file) {
  state = blank();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && Array.isArray(raw.teams)) {
      state.name = typeof raw.name === 'string' ? raw.name : '';
      state.rev = Number(raw.rev) || 0;
      state.fee = cleanFee(raw.fee || {});
      state.cart = cleanCart(raw.cart || {});
    if (raw.contests) state.contests = cleanContests(raw.contests);
      if (raw.playoff) state.playoff = { a: raw.playoff.a || null, b: raw.playoff.b || null, winner: raw.playoff.winner || null };
      state.teams = raw.teams.filter(t => t && typeof t.id === 'string').map(t => ({
        id: t.id, name: String(t.name || 'Team').slice(0, 30),
        phones: Array.isArray(t.phones) ? t.phones.filter(p => /^\d{10}$/.test(p)) : [],
        scores: Array.from({ length: 18 }, (_, i) => validStrokes(t.scores && t.scores[i]) ? t.scores[i] : null),
        players: cleanPlayers(t.players), paid: t.paid === true, votes: cleanVotes(t), venmo: cleanVenmo(t.venmo),
        created: Number(t.created) || Date.now(),
      }));
      if (Array.isArray(raw.comments)) state.comments = raw.comments.filter(c => c && typeof c.id === 'string' && state.teams.some(t => t.id === c.team) && Number.isInteger(c.hole) && c.hole >= 1 && c.hole <= 18)
        .map(c => ({ id: c.id, team: c.team, hole: c.hole, from: typeof c.from === 'string' ? c.from : null, by: cleanName(c.by) || 'Someone', text: cleanText(c.text), at: Number(c.at) || 0 })).filter(c => c.text).slice(-MAX_COMMENTS);
      // chirps are read after the teams, so ones naming a team that no longer exists can be dropped
      if (Array.isArray(raw.alerts)) state.alerts = raw.alerts.filter(a => a && typeof a.id === 'string' && (a.kind === 'hot' || a.kind === 'cold') && Array.isArray(a.holes) && a.holes.length && a.holes.every(h => Number.isInteger(h) && h >= 1 && h <= 18) && state.teams.some(t => t.id === a.team))
        .map(a => ({ id: a.id, team: a.team, kind: a.kind, holes: a.holes.slice(0, 18), at: Number(a.at) || 0 })).slice(-MAX_ALERTS);
      if (Array.isArray(raw.chirps)) state.chirps = raw.chirps.map(c => ({ id: c.id, from: c.from, to: c.to, hole: Number(c.hole) || 0, at: Number(c.at) || 0, done: c.done === true, doneAt: c.doneAt || null })).filter(c => c && /^[0-9a-f]{16}$/.test(c.id) && state.teams.some(t => t.id === c.from) && state.teams.some(t => t.id === c.to)).slice(-MAX_CHIRPS);
    }
  } catch (e) { if (e.code !== 'ENOENT') console.error('Could not read ' + file + ', starting empty:', e.message); }
  return state;
}

// The playoff is automatic: once every team that has started has posted all 18 holes, the top two are the finalists.
// Ties are broken by matching scorecards: back nine, then last six, last three, then the 18th hole.
function cardKey(t) { const s = t.scores, sum = (a, b) => s.slice(a, b).reduce((x, y) => x + y, 0); return [sum(0, 18), sum(9, 18), sum(12, 18), sum(15, 18), s[17]]; }
function cmpKey(x, y) { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; }
function tidyPlayoff() {
  const po = state.playoff;
  const started = state.teams.filter(t => t.scores.some(v => v)), done = started.filter(t => t.scores.every(v => v));
  po.playing = started.length - done.length; po.finished = done.length;
  po.final = done.length >= 2 && po.playing === 0;
  po.tiebreak = false; po.deadHeat = false;
  if (!po.final) { po.a = null; po.b = null; return; }   // picks and champion are kept in case a score is only being corrected
  const order = done.map(t => ({ t, k: cardKey(t) })).sort((x, y) => cmpKey(x.k, y.k) || x.t.created - y.t.created);
  po.a = order[0].t.id; po.b = order[1].t.id;
  if (order[2] && order[2].k[0] === order[1].k[0]) { po.tiebreak = true; po.deadHeat = cmpKey(order[1].k, order[2].k) === 0; }
  if (po.winner !== po.a && po.winner !== po.b) po.winner = null;
  for (const t of state.teams) for (const p of Object.keys(t.votes)) if ((t.votes[p] !== po.a && t.votes[p] !== po.b) || !t.phones.includes(p)) delete t.votes[p];
}
const DEMO_FILE = path.join(DATA_DIR, 'demo.json');
// The demo starts as a finished six-team tournament so the leaderboard, playoff and chirps all have something to show.
const DEMO_SEED = 4; // raise this to replace everyone's saved demo board with the new starting state below
function seedDemo() {
  // a card with a birdie on each listed hole (a hole listed twice is an eagle) and a bogey on each negative one
  const card = list => { const sc = PAR.slice(); for (const h of list) { if (h > 0) sc[h - 1] -= 1; else sc[-h - 1] += 1; } return sc; };
  // n strokes under par (or over, when negative), spread over different holes for each team
  const spread = (i, n) => Array.from({ length: Math.abs(n) }, (_, j) => (n < 0 ? -1 : 1) * (((i * 5 + j * 7) % 18) + 1));
  const T = [
    ["Fleetwood's Dad", ['Pete', 'Marcus', 'Ollie', 'Whit'], [1, 2, 4, 6, 8, 8, 10, 12, 14, 16, 17]],
    ['Dan Lane', ['Dan', 'Rory', 'Jake', 'Sully'], [1, 3, 4, 7, 8, 10, 10, 12, 13, 16, 18]],
    ['Turkey Boys', ['Pooter Bear', 'Big Ky', 'Cammo', 'Baby D'], [2, 6, 8, 10, 12, 14, 16, 18]],
    ['The Mulligans', ['Ed', 'Vince', 'Ray', 'Hal'], 9],
    ['Bogey Boys', ['Nick', 'Sal', 'Gus', 'Lou'], 7],
    ['Grip It & Sip It', ['Al', 'Bo', 'Cy', 'Dex'], 6],
    ['Shanks for Nothing', ['Walt', 'Ike', 'Moe', 'Ned'], 6],
    ['Tee Party', ['Gil', 'Hank', 'Joe', 'Kip'], 5],
    ['Birdie Juice', ['Abe', 'Cal', 'Don', 'Eli'], 4],
    ['Weapons of Grass Destruction', ['Finn', 'Gabe', 'Hugh', 'Ira'], 4],
    ['The Sand Baggers', ['Jay', 'Ken', 'Len', 'Max'], 3],
    ['Par Tee Animals', ['Nate', 'Otis', 'Paul', 'Quin'], 2],
    ['Three Putt Club', ['Rex', 'Stan', 'Ted', 'Uri'], 2],
    ['Lost Ball Posse', ['Vic', 'Wes', 'Xan', 'Yuri'], 1],
    ['Cart Path Only', ['Zeke', 'Art', 'Ben', 'Cole'], 0],
    ['Whiff Kings', ['Dale', 'Earl', 'Fred', 'Glen'], -1],
    ['Putt Pirates', ['Herb', 'Ivan', 'Jack', 'Kurt'], -3],
    ['Dimpled Balls', ['Lars', 'Mick', 'Noel', 'Owen'], -5],
  ];
  const st = blank();
  st.seed = DEMO_SEED;
  st.teams = T.map((t, i) => ({ id: 'demo' + (i + 1), name: t[0], phones: [0, 1, 2, 3].map(m => '2035550' + (m + 1) + String(i + 1).padStart(2, '0')), players: t[1],
    scores: card(Array.isArray(t[2]) ? t[2] : spread(i, t[2])), paid: i % 4 !== 3, votes: {}, venmo: '', created: i + 1 }));
  st.cart = { name: 'Jess', phone: '2035550199', venmo: '', price: 20 };
  st.fee = { amount: 100, per: 'player', venmo: '' };
  // 72 players vote: 50 for Fleetwood's Dad and 22 for Dan Lane. Four whole teams are all in on Fleetwood's Dad;
  // every other team is split, so nobody is all in on Dan Lane.
  const allIn = new Set(['demo1', 'demo3', 'demo4', 'demo6']);
  const forDan = { demo2: 3, demo5: 2, demo7: 2, demo8: 2, demo9: 2, demo10: 2, demo11: 2 }; // players on each split team voting Dan Lane; the rest have 1
  st.teams.forEach(t => { const n = allIn.has(t.id) ? 0 : forDan[t.id] || 1; t.phones.forEach((p, m) => { t.votes[p] = m < n ? 'demo2' : 'demo1'; }); });
  st.comments = [
    { id: 'democ1', team: 'demo1', hole: 8, from: 'demo2', by: 'Dan Lane', text: 'Two eagles on 8? Who is keeping this card?', at: Date.now() - 40 * 60000 },
    { id: 'democ2', team: 'demo1', hole: 8, from: 'demo1', by: "Fleetwood's Dad", text: 'Count them and weep.', at: Date.now() - 38 * 60000 },
    { id: 'democ3', team: 'demo3', hole: 18, from: 'demo4', by: 'The Mulligans', text: 'Birdie to finish. Respect.', at: Date.now() - 12 * 60000 },
  ];
  st.chirps = [{ id: '00000000000000d1', from: 'demo1', to: 'demo3', hole: 17, at: Date.now() - 9 * 60000, done: false, doneAt: null }];
  return st;
}
// The saved demo is kept between restarts unless its starting state has been changed since (DEMO_SEED).
function demoStart() {
  if (!fs.existsSync(DEMO_FILE)) return seedDemo();
  let seed = 0, rev = 0; try { const old = JSON.parse(fs.readFileSync(DEMO_FILE, 'utf8')); seed = Number(old.seed) || 0; rev = Number(old.rev) || 0; } catch {}
  if (seed !== DEMO_SEED) { const fresh = seedDemo(); fresh.rev = rev + 1; return fresh; } // carry the counter on so open phones accept the new board
  const st = load(DEMO_FILE); st.seed = DEMO_SEED; return st;
}
const boards = {
  main: { state: load(FILE), file: FILE, clients: new Set(), saving: false, dirty: false, demo: false },
  demo: { state: demoStart(), file: DEMO_FILE, clients: new Set(), saving: false, dirty: false, demo: true },
};
let cur = boards.main;
function use(name) { cur = name === 'demo' ? boards.demo : boards.main; state = cur.state; }
use('demo'); tidyPlayoff(); use('main'); tidyPlayoff();
function save(b = cur) {
  b.dirty = true;
  if (b.saving) return;
  b.saving = true; b.dirty = false;
  const tmp = b.file + '.tmp';
  fs.writeFile(tmp, JSON.stringify(b.state), err => {
    const done = e => { b.saving = false; if (e) console.error('Save failed:', e.message); if (b.dirty) save(b); };
    if (err) return done(err);
    fs.rename(tmp, b.file, done);
  });
}
function publicState() {
  return { name: state.name, rev: state.rev, fee: state.fee, playoff: state.playoff, alerts: state.alerts, teams: state.teams.map(t => { const v = voteSummary(t); return { id: t.id, name: t.name, scores: t.scores, members: t.phones.length, players: t.players, venmo: t.venmo || '', pv: v.pv, full: v.full }; }), chirps: state.chirps, cart: state.cart, comments: state.comments, contests: state.contests };
}
function changed() { tidyPlayoff(); state.rev++; save(); broadcast(); }

// ---------- live updates ----------
function broadcast() {
  const msg = 'data: ' + JSON.stringify(publicState()) + '\n\n';
  for (const res of cur.clients) res.write(msg);
}
setInterval(() => { for (const b of Object.values(boards)) for (const res of b.clients) res.write(': ping\n\n'); }, 25000).unref();

// ---------- helpers ----------
function validStrokes(v) { return Number.isInteger(v) && v >= 1 && v <= 12; }
function cleanPhone(v) {
  let d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}
// Up to four player names per team, in order; blanks are dropped.
function cleanPlayers(v) { return (Array.isArray(v) ? v : []).map(cleanName).filter(Boolean).slice(0, 4); }
function cleanVenmo(v) { const u = String(v == null ? '' : v).trim().replace(/^@/, ''); return /^[A-Za-z0-9_-]{5,30}$/.test(u) ? u : ''; }
function dropChirps(keep) {
  state.chirps = state.chirps.filter(keep);
}
// The cart or beer person: gets the Fireball orders, and players pay her by Venmo.
function cleanCart(c) {
  const price = Math.round(Number(c.price) * 100) / 100;
  return { name: cleanName(c.name), phone: cleanPhone(c.phone) || '', venmo: cleanVenmo(c.venmo), price: price > 0 && price <= 1000 ? price : 0 };
}
function isCart(phone) { return !!phone && !!state.cart.phone && phone === state.cart.phone; }
// Turkeys: runs of three birdies (or better) in a row, like three strikes in bowling. 18 runs on into 1 for shotgun starts.
// Each turkey earns the team one chirp; six in a row is two turkeys.
function turkeys(t) {
  const b = t.scores.map((v, i) => !!v && v < PAR[i]);
  if (b.every(Boolean)) return 6;
  const start = b.indexOf(false); let n = 0, run = 0;
  for (let k = 1; k <= 18; k++) { if (b[(start + k) % 18]) run++; else { n += Math.floor(run / 3); run = 0; } }
  return n;
}
// The hole a team is on: the first open hole that follows a posted one (works for shotgun starts too).
function holeOf(t) {
  if (!t.scores.some(v => v)) return 1;
  for (let h = 1; h <= 18; h++) if (!t.scores[h - 1] && t.scores[(h + 16) % 18]) return h;
  return 0; // finished
}
// Change a team's name (when one is given): it must be non-empty and not already taken. Its comments follow the new name.
function rename(t, raw) {
  if (raw == null) return;
  const name = cleanName(raw);
  if (!name) throw new Oops(400, 'A team needs a name.');
  if (name === t.name) return;
  if (nameTaken(name, t.id)) throw new Oops(409, 'Another team already has that name.');
  t.name = name;
  for (const c of state.comments) if (c.from === t.id) c.by = name;
}
// Skills contest holes: closest to the pin, longest drive and the putting contest. 0 means that contest is not on a hole.
function cleanContests(c) {
  const hole = v => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 18 ? n : 0; };
  return { ctp: hole(c.ctp), ld: hole(c.ld), putt: hole(c.putt) };
}
// Playoff votes: one per signed-in player, kept as phone -> the finalist's team id.
function cleanVotes(t) {
  const out = {}, phones = Array.isArray(t.phones) ? t.phones : [];
  if (t.votes && typeof t.votes === 'object') { for (const p of phones) if (typeof t.votes[p] === 'string') out[p] = t.votes[p]; }
  else if (typeof t.pick === 'string') { for (const p of phones) out[p] = t.pick; }
  return out;
}
// How one team's players voted: how many for each finalist, and which finalist (if any) the whole team got behind.
// A team is "all in" when it has at least two players signed in and every one of them voted the same way.
function voteSummary(t) {
  const pv = {}; for (const p of t.phones) { const v = t.votes[p]; if (v) pv[v] = (pv[v] || 0) + 1; }
  const ids = Object.keys(pv);
  return { pv, full: t.phones.length >= 2 && ids.length === 1 && pv[ids[0]] === t.phones.length ? ids[0] : null };
}
function cleanFee(f) {
  const amount = Math.round(Number(f.amount) * 100) / 100;
  const venmo = String(f.venmo == null ? '' : f.venmo).trim().replace(/^@/, '');
  return { amount: amount > 0 && amount <= 10000 ? amount : 0, per: f.per === 'team' ? 'team' : 'player', venmo: /^[A-Za-z0-9_-]{5,30}$/.test(venmo) ? venmo : '' };
}
function cleanText(v) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200); }
function cleanName(v) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30); }
function teamOfPhone(p) { return state.teams.find(t => t.phones.includes(p)) || null; }
function teamById(id) { return state.teams.find(t => t.id === id) || null; }
function nameTaken(n, exceptId) { const k = n.toLowerCase(); return state.teams.some(t => t.id !== exceptId && t.name.toLowerCase() === k); }
function newId() { return crypto.randomBytes(6).toString('hex'); }
class Oops extends Error { constructor(status, message) { super(message); this.status = status; } }

function ipOf(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return xf.length ? xf[xf.length - 1] : (req.socket.remoteAddress || '');
}
const hits = new Map(), pinFails = new Map();
function limited(map, key, max, windowMs) {
  const now = Date.now(); let e = map.get(key);
  if (!e || e.reset < now) { e = { n: 0, reset: now + windowMs }; map.set(key, e); }
  e.n++; return e.n > max;
}
setInterval(() => { const now = Date.now(); for (const m of [hits, pinFails]) for (const [k, e] of m) if (e.reset < now) m.delete(k); }, 60000).unref();

function requireHost(req) {
  if (!PIN) throw new Oops(403, 'Host sign-in is not set up on this server.');
  const ip = ipOf(req), e = pinFails.get(ip);
  if (e && e.reset > Date.now() && e.n >= 8) throw new Oops(429, 'Too many wrong PINs. Wait ten minutes and try again.');
  const given = Buffer.from(String(req.headers['x-host-pin'] || '')), want = Buffer.from(PIN);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    limited(pinFails, ip, 8, 600000);
    throw new Oops(401, 'That PIN is not right.');
  }
}
function setScore(team, hole, strokes) {
  if (!Number.isInteger(hole) || hole < 1 || hole > 18) throw new Oops(400, 'Pick a hole from 1 to 18.');
  if (strokes !== null && !validStrokes(strokes)) throw new Oops(400, 'A score must be between 1 and 12.');
  if (team.scores[hole - 1] === strokes) return;
  team.scores[hole - 1] = strokes;
  if (strokes === null) tidyAlerts(team); else heatCheck(team, hole);
  changed();
}
// ---------- heating up / choking ----------
// A team is heating up with two or more holes under par in a row, and choking with two or more over par in a row
// or any double bogey or worse. "In a row" wraps from 18 to 1, the same as turkeys, so shotgun starts work.
function side(team, h) { const v = team.scores[h - 1]; return !v ? 0 : v < PAR[h - 1] ? -1 : v > PAR[h - 1] ? 1 : 0; }
function runAt(team, h) {
  const s = side(team, h); if (!s) return null;
  const holes = [h];
  for (let p = h === 1 ? 18 : h - 1; holes.length < 18 && side(team, p) === s; p = p === 1 ? 18 : p - 1) holes.unshift(p);
  for (let n = h === 18 ? 1 : h + 1; holes.length < 18 && side(team, n) === s; n = n === 18 ? 1 : n + 1) holes.push(n);
  return { kind: s < 0 ? 'hot' : 'cold', holes };
}
// A corrected score can make an alert untrue: drop any that no longer hold.
function tidyAlerts(team) {
  state.alerts = state.alerts.filter(a => a.team !== team.id || a.holes.every(h => side(team, h) === (a.kind === 'hot' ? -1 : 1)));
}
function heatCheck(team, hole) {
  tidyAlerts(team);
  const r = runAt(team, hole); if (!r) return;
  const double = r.kind === 'cold' && team.scores[hole - 1] - PAR[hole - 1] >= 2;
  if (r.holes.length < 2 && !double) return;
  const same = a => a.team === team.id && a.kind === r.kind && a.holes.join() === r.holes.join();
  if (state.alerts.some(same)) return; // the same streak is only announced once
  state.alerts.push({ id: newId(), team: team.id, kind: r.kind, holes: r.holes, at: Date.now() });
  if (state.alerts.length > MAX_ALERTS) state.alerts = state.alerts.slice(-MAX_ALERTS);
}
// What only the host is sent: each team's cell numbers and whether its entry fee is paid.
function hostTeams() { return state.teams.map(t => ({ id: t.id, name: t.name, phones: t.phones, paid: t.paid === true })); }

// ---------- actions ----------
const actions = {
  '/api/demo/reset'(b, req) {
    if (!cur.demo) throw new Oops(404, 'Not found.');
    requireHost(req);
    const rev = state.rev; cur.state = state = seedDemo(); state.rev = rev; changed(); return { ok: true };
  },
  '/api/me'(b) {
    const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'Enter a 10-digit cell number.');
    const t = teamOfPhone(p); return { teamId: t ? t.id : null, cart: isCart(p), vote: t ? t.votes[p] || null : null };
  },
  '/api/team'() { throw new Oops(403, 'Teams are set up by the host. Pick your team from the list.'); },
  '/api/team/join'(b) {
    const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'Enter a 10-digit cell number.');
    const mine = teamOfPhone(p); if (mine) return { teamId: mine.id };
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    if (isCart(p)) throw new Oops(409, 'This number is the cart. Open the Cart tab for your orders.');
    if (t.phones.length >= MAX_PHONES) throw new Oops(409, 'That team already has four players signed in. Ask the host for help.');
    t.phones.push(p);
    const who = cleanName(b.player);
    if (who && t.players.length < 4 && !t.players.some(n => n.toLowerCase() === who.toLowerCase())) t.players.push(who);
    changed(); return { teamId: t.id };
  },
  '/api/score'(b) {
    const p = cleanPhone(b.phone); const t = p && teamOfPhone(p);
    if (!t) throw new Oops(403, 'This number is not on a team. Join your team again.');
    setScore(t, b.hole, b.strokes === null ? null : b.strokes); return { ok: true };
  },
  '/api/team/leave'(b) {
    const p = cleanPhone(b.phone), t = p && teamOfPhone(p);
    if (t) { t.phones = t.phones.filter(x => x !== p); delete t.votes[p]; changed(); }
    return { ok: true };
  },
  '/api/pick'(b) {
    const p = cleanPhone(b.phone); const t = p && teamOfPhone(p);
    if (!t) throw new Oops(403, 'Join a team first, then make your pick.');
    const po = state.playoff;
    if (!po.final) throw new Oops(409, 'Picks open once every team has finished 18 holes.');
    if (po.winner) throw new Oops(409, 'The champion has been declared, so picks are closed.');
    if (b.teamId !== po.a && b.teamId !== po.b) throw new Oops(400, 'Pick one of the two finalists.');
    t.votes[p] = b.teamId; changed(); return { ok: true, vote: b.teamId };
  },
  '/api/host/winner'(b, req) {
    requireHost(req);
    const po = state.playoff, w = b.teamId ? String(b.teamId) : null;
    if (!po.final) throw new Oops(409, 'The final two are not set yet.');
    if (w && w !== po.a && w !== po.b) throw new Oops(400, 'The champion has to be one of the two finalists.');
    po.winner = w; changed(); return { ok: true };
  },
  '/api/team/players'(b) {
    const p = cleanPhone(b.phone); const t = p && teamOfPhone(p);
    if (!t) throw new Oops(403, 'This number is not on a team. Join your team again.');
    if (b.venmo != null) {
      const raw = String(b.venmo).trim();
      if (raw && !cleanVenmo(raw)) throw new Oops(400, 'That Venmo username does not look right. Use the name after the @.');
      t.venmo = cleanVenmo(raw);
    }
    rename(t, b.name);
    t.players = cleanPlayers(b.players); changed(); return { ok: true };
  },
  // A chirp: after a birdie or better, a team calls out another team and can send Fireball money by Venmo.
  // Comments: anyone on a team can comment on any team's hole; everyone can read the thread.
  '/api/comment'(b, req) {
    const p = cleanPhone(b.phone), me = p && teamOfPhone(p);
    let by, from = null;
    if (me) { by = me.name; from = me.id; }
    else if (!req.headers['x-host-pin']) throw new Oops(403, 'Join a team to leave a comment.');
    else { requireHost(req); by = 'Host'; }
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    const hole = b.hole; if (!Number.isInteger(hole) || hole < 1 || hole > 18) throw new Oops(400, 'Pick a hole from 1 to 18.');
    const text = cleanText(b.text); if (!text) throw new Oops(400, 'Write something first.');
    const last = state.comments[state.comments.length - 1];
    if (last && last.from === from && last.team === t.id && last.hole === hole && last.text === text) return { ok: true, id: last.id }; // a double tap
    const c = { id: crypto.randomBytes(6).toString('hex'), team: t.id, hole, from, by, text, at: Date.now() };
    state.comments.push(c); if (state.comments.length > MAX_COMMENTS) state.comments = state.comments.slice(-MAX_COMMENTS);
    changed(); return { ok: true, id: c.id };
  },
  '/api/host/comment/remove'(b, req) { requireHost(req); state.comments = state.comments.filter(c => c.id !== b.id); changed(); return { ok: true }; },
  '/api/chirp'(b) {
    const p = cleanPhone(b.phone); const t = p && teamOfPhone(p);
    if (!t) throw new Oops(403, 'Join a team first.');
    const to = teamById(String(b.to || '')); if (!to || to.id === t.id) throw new Oops(400, 'Pick another team to chirp.');
    const MAX_TEAM_CHIRPS = 2; // per team, all day
    const earned = Math.min(MAX_TEAM_CHIRPS, turkeys(t)), used = state.chirps.filter(c => c.from === t.id).length;
    if (used >= MAX_TEAM_CHIRPS) throw new Oops(409, 'Your team has used both of its chirps.');
    if (used >= earned) throw new Oops(409, earned ? 'You have used the chirp you earned. Another turkey earns your second.' : 'A chirp is earned with three birdies in a row.');
    const c = { id: crypto.randomBytes(8).toString('hex'), from: t.id, to: to.id, hole: holeOf(to), at: Date.now(), done: false };
    state.chirps.push(c);
    if (state.chirps.length > MAX_CHIRPS) { const old = new Set(state.chirps.slice(0, state.chirps.length - MAX_CHIRPS).map(x => x.id)); dropChirps(x => !old.has(x.id)); }
    changed(); return { ok: true, id: c.id, hole: c.hole };
  },
  // The cart person (signed in with her cell number) or the host marks an order delivered.
  '/api/cart/done'(b, req) {
    if (!isCart(cleanPhone(b.phone))) requireHost(req);
    const c = state.chirps.find(x => x.id === b.id); if (!c) throw new Oops(404, 'That order is no longer on the list.');
    c.done = b.done !== false; c.doneAt = c.done ? Date.now() : null; changed(); return { ok: true };
  },
  '/api/host/contests'(b, req) { requireHost(req); state.contests = cleanContests(b); changed(); return { ok: true }; },
  '/api/host/cart'(b, req) {
    requireHost(req);
    if (b.phone && !cleanPhone(b.phone)) throw new Oops(400, 'Her cell number needs 10 digits.');
    if (b.venmo && !cleanVenmo(b.venmo)) throw new Oops(400, 'That Venmo username does not look right. Use the name after the @.');
    if (b.price !== '' && b.price != null && !(Number(b.price) >= 0 && Number(b.price) <= 1000)) throw new Oops(400, 'Enter the price as a dollar amount, like 20.');
    const ph = cleanPhone(b.phone);
    if (ph && teamOfPhone(ph)) throw new Oops(409, 'That cell number is already on a team. The cart needs its own number.');
    state.cart = cleanCart(b); changed(); return { ok: true };
  },
  '/api/host/chirp/remove'(b, req) { requireHost(req); dropChirps(c => c.id !== b.id); changed(); return { ok: true }; },
  '/api/host/chirps/clear'(b, req) { requireHost(req); dropChirps(() => false); changed(); return { ok: true }; },
  '/api/host/players'(b, req) {
    requireHost(req);
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    rename(t, b.name);
    t.players = cleanPlayers(b.players); changed(); return { ok: true };
  },
  '/api/host/paid'(b, req) {
    requireHost(req);
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    t.paid = b.paid === true; changed(); return { ok: true, teams: hostTeams() };
  },
  '/api/host/fee'(b, req) {
    requireHost(req);
    const raw = String(b.venmo == null ? '' : b.venmo).trim().replace(/^@/, '');
    if (raw && !/^[A-Za-z0-9_-]{5,30}$/.test(raw)) throw new Oops(400, 'That Venmo username does not look right. Use the name after the @, 5 to 30 letters, numbers, dashes or underscores.');
    if (b.amount !== '' && b.amount != null && !(Number(b.amount) >= 0 && Number(b.amount) <= 10000)) throw new Oops(400, 'Enter the fee as a dollar amount, like 100.');
    state.fee = cleanFee({ amount: b.amount, per: b.per, venmo: raw }); changed(); return { ok: true };
  },
  '/api/host/check'(b, req) { requireHost(req); return { ok: true, teams: hostTeams() }; },
  '/api/host/name'(b, req) { requireHost(req); state.name = String(b.name == null ? '' : b.name).replace(/\s+/g, ' ').trim().slice(0, 40); changed(); return { ok: true }; },
  '/api/host/team'(b, req) {
    requireHost(req);
    const name = cleanName(b.name); if (!name) throw new Oops(400, 'Enter a team name.');
    if (nameTaken(name)) throw new Oops(409, 'A team with that name is already on the board.');
    if (state.teams.length >= MAX_TEAMS) throw new Oops(409, 'The board is full.');
    let phones = [];
    if (b.phone) { const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'That cell number needs 10 digits, or leave it blank.'); if (teamOfPhone(p)) throw new Oops(409, 'That cell number is already on another team.'); phones = [p]; }
    state.teams.push({ id: newId(), name, phones, scores: Array(18).fill(null), created: Date.now(), players: cleanPlayers(b.players), paid: false, votes: {}, venmo: '' }); changed();
    return { ok: true, teams: hostTeams() };
  },
  '/api/host/remove'(b, req) {
    requireHost(req);
    const i = state.teams.findIndex(t => t.id === b.teamId); if (i >= 0) { state.teams.splice(i, 1); dropChirps(c => c.from !== b.teamId && c.to !== b.teamId); state.comments = state.comments.filter(c => c.team !== b.teamId); state.alerts = state.alerts.filter(a => a.team !== b.teamId); changed(); }
    return { ok: true, teams: hostTeams() };
  },
  '/api/host/score'(b, req) {
    requireHost(req);
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    setScore(t, b.hole, b.strokes === null ? null : b.strokes); return { ok: true };
  },
  '/api/host/clear'(b, req) { requireHost(req); for (const t of state.teams) t.scores = Array(18).fill(null); state.comments = []; state.alerts = []; changed(); return { ok: true }; },
};

// ---------- http ----------
const SECURITY = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
function send(res, status, body, headers) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': buf.length }, SECURITY, headers || {}));
  res.end(buf);
}
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const board = req.headers['x-board'] === 'demo' || /(^|[?&])b=demo(&|$)/.test(req.url || '') ? 'demo' : 'main';
  use(board);
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url === '/' || url === '/index.html') return send(res, 200, req.method === 'HEAD' ? '' : PAGE, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    if (FILES[url]) return send(res, 200, req.method === 'HEAD' ? '' : FILES[url].body, { 'content-type': FILES[url].type, 'cache-control': 'public, max-age=3600' });
    if (url === '/api/health') return send(res, 200, { ok: true });
    if (url === '/api/state') return send(res, 200, publicState());
    if (url === '/api/events') {
      if (cur.clients.size >= 1000) return send(res, 503, { error: 'Too many people connected. The board will refresh on its own.' });
      res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }, SECURITY));
      res.write('retry: 3000\n\ndata: ' + JSON.stringify(publicState()) + '\n\n');
      const mine = cur.clients; mine.add(res); req.on('close', () => mine.delete(res)); return;
    }
    return send(res, 404, { error: 'Not found.' });
  }
  if (req.method !== 'POST' || !actions[url]) return send(res, 404, { error: 'Not found.' });
  if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: 'Send JSON.' });
  if (limited(hits, ipOf(req), 600, 60000)) return send(res, 429, { error: 'Slow down a moment, then try again.' });
  let size = 0; const parts = [], cap = 4096;
  req.on('data', c => { size += c.length; if (size > cap) { send(res, 413, { error: 'Too much data.' }); req.destroy(); } else parts.push(c); });
  req.on('end', () => {
    if (res.writableEnded) return;
    use(board); // other requests may have run since this one started
    try {
      let body = {};
      if (size) { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Oops(400, 'Send a JSON object.');
      send(res, 200, actions[url](body, req));
    } catch (e) {
      if (e instanceof Oops) return send(res, e.status, { error: e.message });
      if (e instanceof SyntaxError) return send(res, 400, { error: 'That request could not be read.' });
      console.error(e); send(res, 500, { error: 'Something went wrong on the server.' });
    }
  });
});
server.listen(PORT, BIND, () => console.log('Oak Hills Scramble listening on ' + BIND + ':' + PORT + (PIN ? '' : ' (no host PIN set)')));
function stop() { for (const b of Object.values(boards)) { try { fs.writeFileSync(b.file, JSON.stringify(b.state)); } catch {} } process.exit(0); }
process.on('SIGTERM', stop); process.on('SIGINT', stop);
