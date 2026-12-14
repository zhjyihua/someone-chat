'use strict';
/*
 * SomeoneChat — anonymous random 1-on-1 chat.
 * Single Node service: static hosting + WebSocket matching/relay + report/ban.
 * Messages are relayed in memory only and never written to disk,
 * except the last 20 messages attached to a report for moderation review.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const CROSS_LANG_MS = parseInt(process.env.CROSS_LANG_MS || '20000', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const REPORTS_FILE = path.join(__dirname, 'reports.jsonl');

const LANGS = ['en', 'ja', 'ko', 'zh'];
const MAX_MSG_LEN = 500;
const MAX_PER_IP = 3;
const REPORT_BAN_THRESHOLD = 3;
const REPORT_BAN_MS = 24 * 60 * 60 * 1000;

// ---------- state ----------
const clients = new Set();          // all live client objects
const queues = { en: [], ja: [], ko: [], zh: [] };
const ipConnCount = new Map();      // ip -> live connection count
const ipReportCount = new Map();    // ip -> cumulative report count
const bans = new Map();             // ip -> bannedUntil (ms epoch)

function clientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function isBanned(ip) {
  const until = bans.get(ip);
  if (!until) return false;
  if (Date.now() > until) { bans.delete(ip); return false; }
  return true;
}
function send(c, obj) {
  if (c.ws.readyState === 1) c.ws.send(JSON.stringify(obj));
}
function broadcastOnline() {
  const n = clients.size;
  for (const c of clients) send(c, { type: 'online', count: n });
}

// ---------- contact-info filter ----------
const CONTACT_PATTERNS = [
  /1[3-9]\d{9}/,                                    // CN mobile
  /(?:\+?\d[\s-]?){7,}\d/,                          // long digit runs (phone-like)
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/, // email
  /https?:\/\//i,
  /www\./i,
  /\b[a-zA-Z0-9-]+\.(com|net|org|io|me|cc|cn|jp|kr|info|xyz|top|site|online)\b/i,
  /(微信|wechat|weixin|vx|v信|qq|扣扣|line|lineid|telegram|tg|whatsapp|instagram|ins|抖音号|小红书号)/i,
];
function containsContact(text) {
  return CONTACT_PATTERNS.some((re) => re.test(text));
}

// ---------- matching ----------
function sanitizeProfile(p) {
  p = p && typeof p === 'object' ? p : {};
  const nick = String(p.nickname || '').slice(0, 20);
  const age = String(p.age || '').slice(0, 20);
  const genders = ['', 'female', 'male', 'other', 'na'];
  const gender = genders.includes(p.gender) ? p.gender : '';
  return { nickname: nick, age, gender };
}

function removeFromQueue(c) {
  const q = queues[c.lang];
  if (!q) return;
  const i = q.indexOf(c);
  if (i >= 0) q.splice(i, 1);
}

function tryMatch(c) {
  // same-language first
  const q = queues[c.lang];
  for (let i = 0; i < q.length; i++) {
    const other = q[i];
    if (other === c) continue;
    if (c.blocked.has(other.sessionId) || other.blocked.has(c.sessionId)) continue;
    q.splice(i, 1);
    pairUp(c, other, false);
    return true;
  }
  return false;
}

function pairUp(a, b, crossLang) {
  const room = { a, b, history: [] };
  a.room = room; b.room = room;
  a.state = 'chatting'; b.state = 'chatting';
  send(a, { type: 'matched', partner: b.profile, partnerLang: b.lang, crossLang });
  send(b, { type: 'matched', partner: a.profile, partnerLang: a.lang, crossLang });
}

function enqueue(c) {
  c.state = 'waiting';
  c.joinedAt = Date.now();
  if (!tryMatch(c)) {
    queues[c.lang].push(c);
    send(c, { type: 'waiting' });
  }
}

// cross-language matching for long-waiting users
setInterval(() => {
  const now = Date.now();
  const waiting = [];
  for (const lang of LANGS) for (const c of queues[lang]) waiting.push(c);
  waiting.sort((x, y) => x.joinedAt - y.joinedAt);
  const used = new Set();
  for (const c of waiting) {
    if (used.has(c) || c.state !== 'waiting') continue;
    if (now - c.joinedAt < CROSS_LANG_MS) continue;
    const partner = waiting.find((o) =>
      o !== c && !used.has(o) && o.state === 'waiting' &&
      !c.blocked.has(o.sessionId) && !o.blocked.has(c.sessionId));
    if (!partner) continue;
    removeFromQueue(c); removeFromQueue(partner);
    used.add(c); used.add(partner);
    pairUp(c, partner, c.lang !== partner.lang);
  }
}, 1000);

function endRoom(c, reasonForC, reasonForPartner) {
  const room = c.room;
  if (!room) return;
  const partner = room.a === c ? room.b : room.a;
  room.a.room = null; room.b.room = null;
  c.state = 'idle'; partner.state = 'idle';
  if (reasonForC) send(c, { type: 'ended', reason: reasonForC });
  if (reasonForPartner) send(partner, { type: 'ended', reason: reasonForPartner });
}

// ---------- report / ban ----------
function handleReport(c) {
  const room = c.room;
  if (!room) return;
  const partner = room.a === c ? room.b : room.a;
  const entry = {
    ts: new Date().toISOString(),
    reporterSession: c.sessionId,
    reportedSession: partner.sessionId,
    reporterIp: c.ip,
    reportedIp: partner.ip,
    last20: room.history.slice(-20),
  };
  try { fs.appendFileSync(REPORTS_FILE, JSON.stringify(entry) + '\n'); } catch (e) { /* disk may be ephemeral; keep serving */ }
  const n = (ipReportCount.get(partner.ip) || 0) + 1;
  ipReportCount.set(partner.ip, n);
  if (n >= REPORT_BAN_THRESHOLD) bans.set(partner.ip, Date.now() + REPORT_BAN_MS);
  endRoom(c, 'reported', 'partner_left');
  if (isBanned(partner.ip)) {
    send(partner, { type: 'banned' });
    try { partner.ws.close(4003, 'banned'); } catch (e) {}
  }
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function adminOk(req, url) {
  if (!ADMIN_TOKEN) return false;
  const t = url.searchParams.get('token') || req.headers['x-admin-token'] || '';
  return t === ADMIN_TOKEN;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }

  if (url.pathname === '/admin/reports' && req.method === 'GET') {
    if (!ADMIN_TOKEN) { res.writeHead(404); res.end('admin disabled'); return; }
    if (!adminOk(req, url)) { res.writeHead(401); res.end('unauthorized'); return; }
    let rows = [];
    try {
      rows = fs.readFileSync(REPORTS_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-100).map((l) => JSON.parse(l));
    } catch (e) { rows = []; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ reports: rows, bans: [...bans.entries()].map(([ip, until]) => ({ ip, until: new Date(until).toISOString() })) }, null, 2));
    return;
  }
  if (url.pathname === '/admin/ban' && req.method === 'POST') {
    if (!ADMIN_TOKEN) { res.writeHead(404); res.end('admin disabled'); return; }
    if (!adminOk(req, url)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      try {
        const { ip, hours } = JSON.parse(body || '{}');
        if (!ip) throw new Error('ip required');
        const ms = (parseFloat(hours) || 24) * 3600 * 1000;
        bans.set(String(ip), Date.now() + ms);
        for (const c of clients) if (c.ip === String(ip)) { send(c, { type: 'banned' }); try { c.ws.close(4003, 'banned'); } catch (e) {} }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, ip, until: new Date(Date.now() + ms).toISOString() }));
      } catch (e) { res.writeHead(400); res.end('bad request: ' + e.message); }
    });
    return;
  }

  // static
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  if (isBanned(ip)) { ws.send(JSON.stringify({ type: 'banned' })); ws.close(4003, 'banned'); return; }
  const count = (ipConnCount.get(ip) || 0) + 1;
  if (count > MAX_PER_IP) { ws.send(JSON.stringify({ type: 'too_many' })); ws.close(4004, 'too many connections'); return; }
  ipConnCount.set(ip, count);

  const c = {
    ws, ip,
    sessionId: crypto.randomUUID(),
    lang: 'en', profile: { nickname: '', age: '', gender: '' },
    state: 'idle', room: null, blocked: new Set(),
    msgTimes: [], joinedAt: 0,
  };
  clients.add(c);
  send(c, { type: 'hello', sessionId: c.sessionId });
  broadcastOnline();

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.type !== 'string') return;

    if (m.type === 'join') {
      if (m.adult !== true) { send(c, { type: 'error', code: 'adult_required' }); return; }
      if (isBanned(c.ip)) { send(c, { type: 'banned' }); ws.close(4003, 'banned'); return; }
      c.lang = LANGS.includes(m.lang) ? m.lang : 'en';
      c.profile = sanitizeProfile(m.profile);
      if (c.room) endRoom(c, null, 'partner_left');
      removeFromQueue(c);
      enqueue(c);
      return;
    }
    if (m.type === 'msg') {
      if (!c.room) return;
      const text = String(m.text || '').slice(0, MAX_MSG_LEN);
      if (!text.trim()) return;
      const now = Date.now();
      c.msgTimes = c.msgTimes.filter((t) => now - t < 1000);
      if (c.msgTimes.length >= 2) { send(c, { type: 'warn', code: 'rate_limit' }); return; }
      c.msgTimes.push(now);
      if (containsContact(text)) { send(c, { type: 'warn', code: 'contact_blocked' }); return; }
      const partner = c.room.a === c ? c.room.b : c.room.a;
      c.room.history.push({ from: c.sessionId, text, ts: now });
      if (c.room.history.length > 40) c.room.history.splice(0, c.room.history.length - 40);
      send(partner, { type: 'msg', text, ts: now });
      return;
    }
    if (m.type === 'typing') {
      if (!c.room) return;
      const partner = c.room.a === c ? c.room.b : c.room.a;
      send(partner, { type: 'typing' });
      return;
    }
    if (m.type === 'next') {
      if (c.room) endRoom(c, null, 'partner_left');
      removeFromQueue(c);
      enqueue(c);
      return;
    }
    if (m.type === 'block') {
      if (c.room) {
        const partner = c.room.a === c ? c.room.b : c.room.a;
        c.blocked.add(partner.sessionId);
        endRoom(c, null, 'partner_left');
      }
      removeFromQueue(c);
      enqueue(c);
      return;
    }
    if (m.type === 'leave') {
      if (c.room) endRoom(c, null, 'partner_left');
      removeFromQueue(c);
      c.state = 'idle';
      return;
    }
    if (m.type === 'report') { handleReport(c); return; }
  });

  ws.on('close', () => {
    clients.delete(c);
    ipConnCount.set(ip, Math.max(0, (ipConnCount.get(ip) || 1) - 1));
    if (c.room) endRoom(c, null, 'partner_left');
    removeFromQueue(c);
    broadcastOnline();
  });
  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log(`SomeoneChat listening on http://localhost:${PORT}`);
});
