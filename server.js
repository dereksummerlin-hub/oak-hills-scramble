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
const MAX_PHONES = 8;

fs.mkdirSync(DATA_DIR, { recursive: true });
function readPin() {
  if (process.env.HOST_PIN) return String(process.env.HOST_PIN).trim();
  try { return fs.readFileSync(PIN_FILE, 'utf8').trim(); } catch { return ''; }
}
const PIN = readPin();

// ---------- data ----------
let state = { name: '', rev: 0, teams: [] };
try {
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (raw && Array.isArray(raw.teams)) {
    state.name = typeof raw.name === 'string' ? raw.name : '';
    state.rev = Number(raw.rev) || 0;
    state.teams = raw.teams.filter(t => t && typeof t.id === 'string').map(t => ({
      id: t.id, name: String(t.name || 'Team').slice(0, 30),
      phones: Array.isArray(t.phones) ? t.phones.filter(p => /^\d{10}$/.test(p)) : [],
      scores: Array.from({ length: 18 }, (_, i) => validStrokes(t.scores && t.scores[i]) ? t.scores[i] : null),
      created: Number(t.created) || Date.now(),
    }));
  }
} catch (e) { if (e.code !== 'ENOENT') console.error('Could not read saved scores, starting empty:', e.message); }

let saving = false, dirty = false;
function save() {
  dirty = true;
  if (saving) return;
  saving = true; dirty = false;
  const tmp = FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(state), err => {
    const done = e => { saving = false; if (e) console.error('Save failed:', e.message); if (dirty) save(); };
    if (err) return done(err);
    fs.rename(tmp, FILE, done);
  });
}
function publicState() {
  return { name: state.name, rev: state.rev, teams: state.teams.map(t => ({ id: t.id, name: t.name, scores: t.scores, members: t.phones.length })) };
}
function changed() { state.rev++; save(); broadcast(); }

// ---------- live updates ----------
const clients = new Set();
function broadcast() {
  const msg = 'data: ' + JSON.stringify(publicState()) + '\n\n';
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000).unref();

// ---------- helpers ----------
function validStrokes(v) { return Number.isInteger(v) && v >= 1 && v <= 12; }
function cleanPhone(v) {
  let d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}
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
  team.scores[hole - 1] = strokes; changed();
}
function hostTeams() { return state.teams.map(t => ({ id: t.id, name: t.name, phones: t.phones })); }

// ---------- actions ----------
const actions = {
  '/api/me'(b) {
    const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'Enter a 10-digit cell number.');
    const t = teamOfPhone(p); return { teamId: t ? t.id : null };
  },
  '/api/team'(b) {
    const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'Enter a 10-digit cell number.');
    const mine = teamOfPhone(p); if (mine) return { teamId: mine.id };
    const name = cleanName(b.name); if (!name) throw new Oops(400, 'Give your team a name.');
    if (nameTaken(name)) throw new Oops(409, 'That name is taken. Join it from the list, or pick another name.');
    if (state.teams.length >= MAX_TEAMS) throw new Oops(409, 'The board is full. Ask the host for help.');
    const t = { id: newId(), name, phones: [p], scores: Array(18).fill(null), created: Date.now() };
    state.teams.push(t); changed(); return { teamId: t.id };
  },
  '/api/team/join'(b) {
    const p = cleanPhone(b.phone); if (!p) throw new Oops(400, 'Enter a 10-digit cell number.');
    const mine = teamOfPhone(p); if (mine) return { teamId: mine.id };
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    if (t.phones.length >= MAX_PHONES) throw new Oops(409, 'That team already has ' + MAX_PHONES + ' phones on it. Ask the host for help.');
    t.phones.push(p); changed(); return { teamId: t.id };
  },
  '/api/score'(b) {
    const p = cleanPhone(b.phone); const t = p && teamOfPhone(p);
    if (!t) throw new Oops(403, 'This number is not on a team. Join your team again.');
    setScore(t, b.hole, b.strokes === null ? null : b.strokes); return { ok: true };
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
    state.teams.push({ id: newId(), name, phones, scores: Array(18).fill(null), created: Date.now() }); changed();
    return { ok: true, teams: hostTeams() };
  },
  '/api/host/remove'(b, req) {
    requireHost(req);
    const i = state.teams.findIndex(t => t.id === b.teamId); if (i >= 0) { state.teams.splice(i, 1); changed(); }
    return { ok: true, teams: hostTeams() };
  },
  '/api/host/score'(b, req) {
    requireHost(req);
    const t = teamById(String(b.teamId || '')); if (!t) throw new Oops(404, 'That team is no longer on the board.');
    setScore(t, b.hole, b.strokes === null ? null : b.strokes); return { ok: true };
  },
  '/api/host/clear'(b, req) { requireHost(req); for (const t of state.teams) t.scores = Array(18).fill(null); changed(); return { ok: true }; },
};

// ---------- http ----------
const SECURITY = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
function send(res, status, body, headers) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': buf.length }, SECURITY, headers || {}));
  res.end(buf);
}
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url === '/' || url === '/index.html') return send(res, 200, req.method === 'HEAD' ? '' : PAGE, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    if (FILES[url]) return send(res, 200, req.method === 'HEAD' ? '' : FILES[url].body, { 'content-type': FILES[url].type, 'cache-control': 'public, max-age=3600' });
    if (url === '/api/health') return send(res, 200, { ok: true });
    if (url === '/api/state') return send(res, 200, publicState());
    if (url === '/api/events') {
      if (clients.size >= 1000) return send(res, 503, { error: 'Too many people connected. The board will refresh on its own.' });
      res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }, SECURITY));
      res.write('retry: 3000\n\ndata: ' + JSON.stringify(publicState()) + '\n\n');
      clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    return send(res, 404, { error: 'Not found.' });
  }
  if (req.method !== 'POST' || !actions[url]) return send(res, 404, { error: 'Not found.' });
  if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: 'Send JSON.' });
  if (limited(hits, ipOf(req), 600, 60000)) return send(res, 429, { error: 'Slow down a moment, then try again.' });
  let size = 0; const parts = [];
  req.on('data', c => { size += c.length; if (size > 4096) { send(res, 413, { error: 'Too much data.' }); req.destroy(); } else parts.push(c); });
  req.on('end', () => {
    if (res.writableEnded) return;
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
function stop() { try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch {} process.exit(0); }
process.on('SIGTERM', stop); process.on('SIGINT', stop);
