// Night Bites - TikTok LIVE bridge
// Roblox cannot talk to TikTok directly, so this small server sits in the middle:
//   TikTok LIVE  -->  this server (keeps the last events)  <--  Roblox polls it over HTTPS
//
// Endpoints (all need header  X-Api-Key: <BRIDGE_API_KEY>):
//   POST /connect     { username }               start listening to @username's live
//   GET  /events      ?username=..&since=N       new events after cursor N  -> { ok, live, cursor, events }
//   POST /disconnect  { username }               stop listening
//   GET  /health                                 no key needed, for hosting checks
//
// Event shapes sent to Roblox (see TikTokEventHandlers):
//   { type: "join"|"chat"|"like"|"gift"|"follow"|"share", user, nickname, text, likeCount, totalLikeCount, giftName, giftCount, diamonds, avatarB64 }
// avatarB64 = base64 of 32x32 RGBA pixels (4096 bytes) - the format ViewerWalkers expects.
const http = require('http');
const { TikTokLiveConnection, WebcastEvent } = require('tiktok-live-connector');
const sharp = require('sharp');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BRIDGE_API_KEY || '';
const MAX_EVENTS = 300;          // events kept per live
const IDLE_CLOSE_MS = 2 * 60e3;  // close a connection nobody polls for 2 minutes
const RETRY_MS = 15e3;           // reconnect delay if the live is offline / drops
if (!API_KEY) {
  console.error('Set BRIDGE_API_KEY first (same secret as TikTokConfig.ApiKey in the game).');
  process.exit(1);
}

// sessions[username] = { conn, events: [{id, ...}], nextId, live, lastPoll, stopped, retryTimer, photoCache, diagnostics }
const sessions = new Map();

function noteDiagnostic(s, type) {
  const d = s.diagnostics;
  d.eventCounts[type] = (d.eventCounts[type] || 0) + 1;
  d.eventsTotal++;
  d.lastEventAt = new Date().toISOString();
  d.lastEventType = type;
  const now = Date.now();
  if (!d.lastLogAt[type] || now - d.lastLogAt[type] > 10000) {
    d.lastLogAt[type] = now;
    console.log(`[@${s.username}] diagnostic ${type} count=${d.eventCounts[type]}`);
  }
}
function noteBusinessEvent(s, type, d) {
  noteDiagnostic(s, `business:${type}`);
  const identity = d && (d.user || d);
  if (!identity || !(identity.uniqueId || d.uniqueId)) {
    s.diagnostics.missingIdentity++;
    if (s.diagnostics.missingIdentity <= 3) {
      console.log(`[@${s.username}] ${type} event missing uniqueId; topKeys=${Object.keys(d || {}).slice(0, 20).join(',')}; userKeys=${Object.keys((d && d.user) || {}).slice(0, 20).join(',')}`);
    }
  }
}

function push(s, ev) {
  ev.id = s.nextId++;
  s.events.push(ev);
  if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
}
// profile picture -> 32x32 RGBA -> base64 (null if anything fails; the game then shows a letter circle)
async function photoB64(s, url) {
  if (!url) return null;
  if (s.photoCache.has(url)) return s.photoCache.get(url);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const input = Buffer.from(await res.arrayBuffer());
    const raw = await sharp(input)
      .resize(32, 32, { fit: 'cover' })
      .ensureAlpha()
      .raw()
      .toBuffer();
    if (raw.length !== 32 * 32 * 4) return null;
    const b64 = raw.toString('base64');
    if (s.photoCache.size > 500) s.photoCache.clear();
    s.photoCache.set(url, b64);
    return b64;
  } catch {
    return null;
  }
}
function avatarUrl(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sources = [payload, payload.user, payload.userDetails, payload.user_details]
    .filter((x) => x && typeof x === 'object');

  for (const user of sources) {
    const candidates = [
      user.profilePictureUrl,
      user.profilePictureUrls,
      user.userDetails && user.userDetails.profilePictureUrls,
      user.avatarThumb,
      user.avatarMedium,
      user.avatarLarge,
      user.profilePicture,
      user.avatarUrl,
    ];
    for (const value of candidates) {
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) return value;
      if (!value || typeof value !== 'object') continue;
      if (Array.isArray(value)) {
        const found = value.find((item) => typeof item === 'string' && /^https?:\/\//i.test(item));
        if (found) return found;
      }
      for (const list of [value.urlList, value.urls, value.url, value.uriList]) {
        if (Array.isArray(list)) {
          const found = list.find((item) => typeof item === 'string' && /^https?:\/\//i.test(item));
          if (found) return found;
        }
        if (typeof list === 'string' && /^https?:\/\//i.test(list)) return list;
      }
    }
  }
  return null;
}

function who(d) {
  // Modern connector payloads use user.displayId; older payloads use user.uniqueId.
  const u = (d && d.user) || d || {};
  const user = u.displayId || u.uniqueId || d?.displayId || d?.uniqueId || '';
  const nickname = u.nickname || d?.nickname || user || '';
  return {
    user: String(user),
    nickname: String(nickname),
  };
}
function startConnection(s) {
  if (s.stopped) return;
  const conn = new TikTokLiveConnection(s.username, {});
  s.conn = conn;
  // Connector diagnostics: log metadata/counts only; never log chat text or avatar payloads.
  for (const eventName of ['websocketConnected', 'websocketData', 'rawData', 'decodedData']) {
    conn.on(eventName, (data) => {
      if (eventName === 'websocketConnected') s.diagnostics.wsConnectedAt = new Date().toISOString();
      noteDiagnostic(s, `control:${eventName}`);
    });
  }
  conn.on('connected', () => {
    s.diagnostics.connectedAt = new Date().toISOString();
    noteDiagnostic(s, 'control:connected');
  });
  conn.on('disconnected', () => noteDiagnostic(s, 'control:disconnected'));
  conn.on('error', () => noteDiagnostic(s, 'control:error'));
  conn.on(WebcastEvent.MEMBER, async (d) => {
    noteBusinessEvent(s, 'join', d);
    const { user, nickname } = who(d);
    if (!user) return;
    push(s, { type: 'join', user, nickname, avatarB64: await photoB64(s, avatarUrl(d)) });
  });
  conn.on(WebcastEvent.CHAT, async (d) => {
    noteBusinessEvent(s, 'chat', d);
    const { user, nickname } = who(d);
    if (!user) return;
    push(s, {
      type: 'chat', user, nickname,
      // Modern protobuf payloads use content; older payloads use comment.
      text: String(d.content ?? d.comment ?? ''),
      avatarB64: await photoB64(s, avatarUrl(d)),
    });
  });
  conn.on(WebcastEvent.LIKE, async (d) => {
    noteBusinessEvent(s, 'like', d);
    const { user, nickname } = who(d);
    if (!user) return;
    push(s, {
      type: 'like', user, nickname,
      likeCount: Number(d.likeCount ?? d.count ?? 1),
      totalLikeCount: Number(d.totalLikeCount ?? d.total ?? 0),
      avatarB64: await photoB64(s, avatarUrl(d)),
    });
  });
  conn.on(WebcastEvent.GIFT, (d) => {
    noteBusinessEvent(s, 'gift', d);
    // gifts with a streak send many messages: only report when the streak ends (or it is not a streak gift)
    const giftType = d.giftDetails && d.giftDetails.giftType;
    if (giftType === 1 && d.repeatEnd === false) return;
    const { user, nickname } = who(d);
    const count = d.repeatCount || 1;
    const each = (d.giftDetails && d.giftDetails.diamondCount) || d.diamondCount || 0;
    push(s, {
      type: 'gift', user, nickname,
      giftName: String((d.giftDetails && d.giftDetails.giftName) || d.giftName || 'Gift'),
      giftCount: count, diamonds: each * count,
    });
  });
  conn.on(WebcastEvent.FOLLOW, (d) => {
    noteBusinessEvent(s, 'follow', d);
    const { user, nickname } = who(d);
    push(s, { type: 'follow', user, nickname });
  });
  conn.on(WebcastEvent.SHARE, (d) => {
    noteBusinessEvent(s, 'share', d);
    const { user, nickname } = who(d);
    push(s, { type: 'share', user, nickname });
  });
  conn.on(WebcastEvent.STREAM_END, () => { noteDiagnostic(s, 'control:stream_end'); s.live = false; });
  conn.on(WebcastEvent.DISCONNECTED, () => { noteDiagnostic(s, 'control:disconnected'); s.live = false; scheduleRetry(s); });
  conn.on(WebcastEvent.ERROR, (e) => { noteDiagnostic(s, 'control:webcast_error'); console.error(`[@${s.username}] error:`, e && e.message ? e.message : e); });
  conn.connect()
    .then(() => { s.live = true; console.log(`[@${s.username}] connected`); })
    .catch((e) => {
      s.live = false;
      console.log(`[@${s.username}] cannot connect (${e && e.message ? e.message : e}) - will retry`);
      scheduleRetry(s);
    });
}

function scheduleRetry(s) {
  if (s.stopped || s.retryTimer) return;
  s.retryTimer = setTimeout(() => {
    s.retryTimer = null;
    try { s.conn && s.conn.disconnect(); } catch {}
    startConnection(s);
  }, RETRY_MS);
}
function stopSession(username) {
  const s = sessions.get(username);
  if (!s) return;
  s.stopped = true;
  clearTimeout(s.retryTimer);
  try { s.conn && s.conn.disconnect(); } catch {}
  sessions.delete(username);
  console.log(`[@${username}] stopped`);
}
function openSession(username) {
  let s = sessions.get(username);
  if (s) { s.lastPoll = Date.now(); return s; }
  s = { username, conn: null, events: [], nextId: 1, live: false, lastPoll: Date.now(), stopped: false, retryTimer: null, photoCache: new Map(), diagnostics: { wsConnectedAt: null, connectedAt: null, lastEventAt: null, lastEventType: null, eventsTotal: 0, eventCounts: {}, lastLogAt: {}, missingIdentity: 0 } };
  sessions.set(username, s);
  startConnection(s);
  return s;
}
// free connections nobody is polling any more (game closed, host left)
setInterval(() => {
  for (const [u, s] of sessions) if (Date.now() - s.lastPoll > IDLE_CLOSE_MS) stopSession(u);
}, 30e3);

// ---------------- HTTP ----------------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 10_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

const okName = (n) => typeof n === 'string' && /^[\w.]{2,24}$/.test(n);
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') return send(res, 200, { ok: true });
  if (req.headers['x-api-key'] !== API_KEY) return send(res, 401, { ok: false, error: 'wrong api key' });
  try {
    if (req.method === 'POST' && url.pathname === '/connect') {
      const { username } = await readJson(req);
      const name = String(username || '').replace(/^@/, '').toLowerCase();
      if (!okName(name)) return send(res, 400, { ok: false, error: 'bad username' });
      const s = openSession(name);
      return send(res, 200, { ok: true, live: s.live });
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const name = String(url.searchParams.get('username') || '').toLowerCase();
      const s = sessions.get(name);
      if (!s) return send(res, 404, { ok: false, error: 'not connected - call /connect first' });
      s.lastPoll = Date.now();
      const since = Number(url.searchParams.get('since')) || 0;
      const events = s.events.filter((e) => e.id > since);
      const cursor = events.length ? events[events.length - 1].id : since;
      return send(res, 200, { ok: true, live: s.live, cursor, events, diagnostics: { wsConnectedAt: s.diagnostics.wsConnectedAt, connectedAt: s.diagnostics.connectedAt, lastEventAt: s.diagnostics.lastEventAt, lastEventType: s.diagnostics.lastEventType, eventsTotal: s.diagnostics.eventsTotal, eventCounts: s.diagnostics.eventCounts, missingIdentity: s.diagnostics.missingIdentity } });
    }
    if (req.method === 'POST' && url.pathname === '/disconnect') {
      const { username } = await readJson(req);
      stopSession(String(username || '').toLowerCase());
      return send(res, 200, { ok: true });
    }
    send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { ok: false, error: 'server error' });
  }
}).listen(PORT, () => console.log(`Night Bites bridge listening on :${PORT}`));
