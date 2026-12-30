'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');
const { acceptUpgrade, rejectUpgrade } = require('./ws');

const SERVER_DIR = __dirname;
const ROOT_DIR = path.resolve(SERVER_DIR, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const CONFIG_PATH = path.join(SERVER_DIR, 'config.json');
const DATA_DIR = path.join(SERVER_DIR, 'data');
const MESSAGES_PATH = path.join(DATA_DIR, 'messages.jsonl');

const VERSION = '1.0.0';
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const LONG_POLL_MAX_SEC = 30;
const MUSE_ONLINE_WINDOW_MS = 45 * 1000;
const HEARTBEAT_BROADCAST_INTERVAL_MS = 10 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateToken() {
  return 'ml_' + crypto.randomBytes(24).toString('base64url');
}

function loadOrCreateConfig() {
  let config = null;
  let generated = false;

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      config = JSON.parse(raw);
    } catch (err) {
      console.error(`[config] 读取 ${CONFIG_PATH} 失败: ${err.message}`);
      process.exit(1);
    }
  } else {
    config = {
      host: '0.0.0.0',
      port: 8787,
      token: generateToken(),
      allowOnlyTailscaleAndLoopback: true,
      museOnlineWindowSec: 45,
      defaultConversation: 'main',
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
    generated = true;
  }

  if (!config.token || typeof config.token !== 'string') {
    config.token = generateToken();
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
    generated = true;
  }

  if (process.env.PORT) {
    config.port = Number(process.env.PORT) || config.port || 8787;
  }
  if (process.env.HOST) {
    config.host = process.env.HOST;
  }
  config.port = Number(config.port) || 8787;
  config.host = config.host || '0.0.0.0';
  if (typeof config.allowOnlyTailscaleAndLoopback !== 'boolean') {
    config.allowOnlyTailscaleAndLoopback = true;
  }

  return { config, generated };
}

function normalizeRemoteIp(rawIp) {
  if (!rawIp) return '';
  let ip = String(rawIp).trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

function isAllowedIp(rawIp) {
  const ip = normalizeRemoteIp(rawIp);
  if (!ip) return false;

  // Loopback IPv4 & IPv6
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('127.')) return true;

  // Tailscale CGNAT IPv4 range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const parts = ip.split('.');
  if (parts.length === 4) {
    const nums = parts.map((p) => Number(p));
    if (nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      if (nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127) {
        return true;
      }
      return false;
    }
  }

  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
  if (ip.toLowerCase().startsWith('fd7a:115c:a1e0:')) {
    return true;
  }

  return false;
}

function getTailscaleAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (!addr.internal && isAllowedIp(addr.address)) {
        out.push({ interface: name, family: addr.family, address: addr.address });
      }
    }
  }
  return out;
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractToken(req, urlObj) {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  if (urlObj && urlObj.searchParams.has('token')) {
    return urlObj.searchParams.get('token').trim();
  }
  if (req.headers['x-muse-token']) {
    return String(req.headers['x-muse-token']).trim();
  }
  return '';
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Muse-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Vary', 'Origin');
}

function sendJson(req, res, statusCode, payload) {
  setCorsHeaders(req, res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

// --- Persistent Message Store ---
ensureDir(DATA_DIR);

const messages = [];
let nextId = 1;
let lastMusePulledId = 0;

function loadMessages() {
  if (!fs.existsSync(MESSAGES_PATH)) return;
  const raw = fs.readFileSync(MESSAGES_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg && typeof msg.id === 'number' && typeof msg.text === 'string') {
        messages.push(msg);
        if (msg.id >= nextId) nextId = msg.id + 1;
      }
    } catch (err) {
      console.warn(`[store] 跳过损坏行 #${i + 1}: ${err.message}`);
    }
  }
}

function appendMessage(entry) {
  const msg = {
    id: nextId++,
    role: entry.role,
    sender: entry.sender,
    client: entry.client || 'unknown',
    text: entry.text,
    reply_to: entry.reply_to ?? null,
    model: entry.model ?? null,
    conversation_id: entry.conversation_id || 'main',
    ts: entry.ts || new Date().toISOString(),
  };
  messages.push(msg);
  fs.appendFileSync(MESSAGES_PATH, JSON.stringify(msg) + '\n', 'utf8');
  return msg;
}

loadMessages();

// --- Config ---
const { config, generated } = loadOrCreateConfig();
const onlineWindowMs = (Number(config.museOnlineWindowSec) || 45) * 1000 || MUSE_ONLINE_WINDOW_MS;

// --- Presence & Realtime State ---
const startedAt = Date.now();
const wsClients = new Set();
let wsSeq = 1;
const inboxWaiters = new Set();

const musePresence = {
  lastSeenMs: null,
  lastSeen: null,
  lastIp: null,
  lastEndpoint: null,
  lastClient: 'muse-cloud',
  note: null,
  pollCount: 0,
  replyCount: 0,
};

function getMuseSnapshot() {
  const now = Date.now();
  const idleSec =
    musePresence.lastSeenMs !== null ? Math.max(0, Math.floor((now - musePresence.lastSeenMs) / 1000)) : null;
  const online = musePresence.lastSeenMs !== null && now - musePresence.lastSeenMs <= onlineWindowMs;
  const pendingInbox = messages.filter((m) => m.role === 'user' && m.id > lastMusePulledId).length;
  return {
    online,
    lastSeen: musePresence.lastSeen,
    idleSec,
    lastIp: musePresence.lastIp,
    lastEndpoint: musePresence.lastEndpoint,
    client: musePresence.lastClient,
    note: musePresence.note,
    pollCount: musePresence.pollCount,
    replyCount: musePresence.replyCount,
    lastPulledId: lastMusePulledId,
    pendingInbox,
  };
}

function getPublicStatus() {
  const muse = getMuseSnapshot();
  return {
    ok: true,
    service: 'muse-tailchat-relay',
    version: VERSION,
    time: new Date().toISOString(),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    hostname: os.hostname(),
    port: config.port,
    tailscaleOnly: config.allowOnlyTailscaleAndLoopback,
    authRequired: true,
    messagesCount: messages.length,
    lastId: messages.length ? messages[messages.length - 1].id : 0,
    clients: {
      wsCount: wsClients.size,
      list: Array.from(wsClients).map((c) => ({
        id: c.meta.id,
        client: c.meta.client,
        ip: c.meta.ip,
        connectedAt: c.meta.connectedAt,
      })),
    },
    muse,
  };
}

function broadcast(payload) {
  const raw = JSON.stringify(payload);
  for (const client of wsClients) {
    client.sendText(raw);
  }
}

let lastBroadcastMuseOnline = false;
function touchMuse(req, endpoint, clientName, note) {
  const prevOnline = getMuseSnapshot().online;
  const now = Date.now();
  musePresence.lastSeenMs = now;
  musePresence.lastSeen = new Date(now).toISOString();
  musePresence.lastIp = normalizeRemoteIp(req.socket.remoteAddress);
  musePresence.lastEndpoint = endpoint;
  if (clientName) musePresence.lastClient = String(clientName).slice(0, 64);
  if (note !== undefined && note !== null) musePresence.note = String(note).slice(0, 200);
  if (endpoint === 'inbox') musePresence.pollCount++;
  if (endpoint === 'reply') musePresence.replyCount++;

  const snap = getMuseSnapshot();
  if (prevOnline !== snap.online || endpoint === 'reply' || endpoint === 'heartbeat') {
    lastBroadcastMuseOnline = snap.online;
    broadcast({ type: 'presence', muse: snap });
  }
  return snap;
}

function wakeInboxWaiters() {
  for (const waiter of Array.from(inboxWaiters)) {
    waiter();
  }
}

function getInboxMessagesSince(sinceId) {
  return messages.filter((m) => m.role === 'user' && m.id > sinceId);
}

// --- Static File Server ---
function serveStatic(req, res, pathname) {
  let reqPath = pathname === '/' ? '/index.html' : pathname;
  try {
    reqPath = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(WEB_DIR, '.' + path.sep + safePath);

  if (!fullPath.startsWith(WEB_DIR + path.sep) && fullPath !== WEB_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback only for extension-less paths
      if (!path.extname(safePath)) {
        const indexHtml = path.join(WEB_DIR, 'index.html');
        if (fs.existsSync(indexHtml)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          fs.createReadStream(indexHtml).pipe(res);
          return;
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

// --- HTTP Server ---
const server = http.createServer(async (req, res) => {
  const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
  if (config.allowOnlyTailscaleAndLoopback && !isAllowedIp(remoteIp)) {
    console.warn(`[security] 拒绝非 Tailscale/本机来源 IP: ${remoteIp} ${req.method} ${req.url}`);
    return sendJson(req, res, 403, {
      ok: false,
      error: 'Forbidden: only Tailscale (100.64.0.0/10) and localhost are allowed',
    });
  }

  let urlObj;
  try {
    urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(req, res, 400, { ok: false, error: 'Invalid URL' });
  }

  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    setCorsHeaders(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  // Public minimal health check (no messages, no token)
  if (pathname === '/api/health' && req.method === 'GET') {
    const muse = getMuseSnapshot();
    return sendJson(req, res, 200, {
      ok: true,
      service: 'muse-tailchat-relay',
      version: VERSION,
      time: new Date().toISOString(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      hostname: os.hostname(),
      tailscaleOnly: config.allowOnlyTailscaleAndLoopback,
      authRequired: true,
      messagesCount: messages.length,
      clients: { wsCount: wsClients.size },
      muse: {
        online: muse.online,
        lastSeen: muse.lastSeen,
        idleSec: muse.idleSec,
        pendingInbox: muse.pendingInbox,
      },
    });
  }

  // Protected API routes
  if (pathname.startsWith('/api/')) {
    const providedToken = extractToken(req, urlObj);
    if (!safeTokenEquals(providedToken, config.token)) {
      return sendJson(req, res, 401, {
        ok: false,
        error: 'Unauthorized: invalid or missing Bearer token',
      });
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      return sendJson(req, res, 200, getPublicStatus());
    }

    if (pathname === '/api/history' && req.method === 'GET') {
      const limitRaw = Number(urlObj.searchParams.get('limit') || 100);
      const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 100));
      const before = urlObj.searchParams.has('before') ? Number(urlObj.searchParams.get('before')) : null;
      const since = urlObj.searchParams.has('since') ? Number(urlObj.searchParams.get('since')) : null;

      let filtered = messages;
      if (since !== null && Number.isFinite(since)) {
        filtered = filtered.filter((m) => m.id > since);
      }
      if (before !== null && Number.isFinite(before)) {
        filtered = filtered.filter((m) => m.id < before);
      }

      const hasMore = filtered.length > limit;
      const slice = since !== null ? filtered.slice(0, limit) : filtered.slice(-limit);

      return sendJson(req, res, 200, {
        ok: true,
        messages: slice,
        total: messages.length,
        last_id: messages.length ? messages[messages.length - 1].id : 0,
        has_more: hasMore,
      });
    }

    if (pathname === '/api/messages' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          ok: false,
          error: err.message,
        });
      }

      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        return sendJson(req, res, 400, { ok: false, error: 'text is required' });
      }
      if (text.length > 16000) {
        return sendJson(req, res, 400, { ok: false, error: 'text exceeds 16000 characters' });
      }

      const client = typeof body.client === 'string' && body.client.trim() ? body.client.trim().slice(0, 64) : 'web';
      const conversationId =
        typeof body.conversation_id === 'string' && body.conversation_id.trim()
          ? body.conversation_id.trim().slice(0, 64)
          : 'main';

      const msg = appendMessage({
        role: 'user',
        sender: 'me',
        client,
        text,
        conversation_id: conversationId,
      });

      broadcast({ type: 'message', message: msg });
      broadcast({ type: 'presence', muse: getMuseSnapshot() });
      wakeInboxWaiters();

      return sendJson(req, res, 201, {
        ok: true,
        message: msg,
        last_id: msg.id,
      });
    }

    if (pathname === '/api/inbox' && req.method === 'GET') {
      const sinceRaw = urlObj.searchParams.get('since');
      const sinceId = sinceRaw !== null && sinceRaw !== '' ? Math.max(0, Number(sinceRaw) || 0) : 0;
      const waitRaw = Number(urlObj.searchParams.get('wait') || 0);
      const waitSec = Math.max(0, Math.min(LONG_POLL_MAX_SEC, Number.isFinite(waitRaw) ? waitRaw : 0));
      const clientName = urlObj.searchParams.get('client') || 'muse-cloud';

      const museSnap = touchMuse(req, 'inbox', clientName);
      let items = getInboxMessagesSince(sinceId);

      const respond = () => {
        if (res.writableEnded) return;
        const maxUserId = items.reduce((acc, m) => Math.max(acc, m.id), sinceId);
        if (maxUserId > lastMusePulledId) {
          lastMusePulledId = maxUserId;
          broadcast({ type: 'presence', muse: getMuseSnapshot() });
        } else if (sinceId > lastMusePulledId) {
          lastMusePulledId = sinceId;
        }
        sendJson(req, res, 200, {
          ok: true,
          messages: items,
          since: sinceId,
          last_id: messages.length ? messages[messages.length - 1].id : 0,
          muse_ack_id: lastMusePulledId,
          server_time: new Date().toISOString(),
          muse: getMuseSnapshot(),
        });
      };

      if (items.length > 0 || waitSec <= 0) {
        return respond();
      }

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inboxWaiters.delete(onWake);
        items = getInboxMessagesSince(sinceId);
        respond();
      };
      const onWake = () => {
        items = getInboxMessagesSince(sinceId);
        if (items.length > 0) finish();
      };
      const timer = setTimeout(finish, waitSec * 1000);
      inboxWaiters.add(onWake);
      req.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          inboxWaiters.delete(onWake);
        }
      });
      return;
    }

    if (pathname === '/api/reply' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          ok: false,
          error: err.message,
        });
      }

      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        return sendJson(req, res, 400, { ok: false, error: 'text is required' });
      }
      if (text.length > 32000) {
        return sendJson(req, res, 400, { ok: false, error: 'text exceeds 32000 characters' });
      }

      const replyTo = body.reply_to !== undefined && body.reply_to !== null ? Number(body.reply_to) || body.reply_to : null;
      const client =
        typeof body.client === 'string' && body.client.trim() ? body.client.trim().slice(0, 64) : 'muse-cloud';
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 64) : null;
      const conversationId =
        typeof body.conversation_id === 'string' && body.conversation_id.trim()
          ? body.conversation_id.trim().slice(0, 64)
          : 'main';

      if (typeof replyTo === 'number' && replyTo > lastMusePulledId) {
        lastMusePulledId = replyTo;
      }

      const museSnap = touchMuse(req, 'reply', client);
      const msg = appendMessage({
        role: 'muse',
        sender: 'muse',
        client,
        text,
        reply_to: replyTo,
        model,
        conversation_id: conversationId,
      });

      broadcast({ type: 'message', message: msg });
      broadcast({ type: 'presence', muse: getMuseSnapshot() });

      return sendJson(req, res, 201, {
        ok: true,
        message: msg,
        muse: museSnap,
      });
    }

    if (pathname === '/api/heartbeat' && req.method === 'POST') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        body = {};
      }
      const museSnap = touchMuse(req, 'heartbeat', body.client || 'muse-cloud', body.note);
      return sendJson(req, res, 200, {
        ok: true,
        muse: museSnap,
        server_time: new Date().toISOString(),
      });
    }

    return sendJson(req, res, 404, { ok: false, error: `Unknown API endpoint: ${req.method} ${pathname}` });
  }

  // Static web UI
  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

// --- WebSocket Upgrade ---
server.on('upgrade', (req, socket, head) => {
  const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
  if (config.allowOnlyTailscaleAndLoopback && !isAllowedIp(remoteIp)) {
    return rejectUpgrade(socket, 403, 'Forbidden');
  }

  let urlObj;
  try {
    urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }

  if (urlObj.pathname !== '/ws') {
    return rejectUpgrade(socket, 404, 'Not Found');
  }

  const providedToken = extractToken(req, urlObj);
  if (!safeTokenEquals(providedToken, config.token)) {
    return rejectUpgrade(socket, 401, 'Unauthorized');
  }

  const clientTag = (urlObj.searchParams.get('client') || 'web').slice(0, 64);
  const ws = acceptUpgrade(req, socket, head, {
    id: `ws-${wsSeq++}`,
    client: clientTag,
    ip: remoteIp,
    connectedAt: new Date().toISOString(),
  });
  if (!ws) return;

  wsClients.add(ws);
  ws.sendJson({
    type: 'welcome',
    clientId: ws.meta.id,
    status: getPublicStatus(),
  });
  broadcast({
    type: 'clients',
    wsCount: wsClients.size,
    list: Array.from(wsClients).map((c) => ({
      id: c.meta.id,
      client: c.meta.client,
      ip: c.meta.ip,
      connectedAt: c.meta.connectedAt,
    })),
  });

  ws.on('message', (text) => {
    try {
      const msg = JSON.parse(text);
      if (msg && msg.type === 'ping') {
        ws.sendJson({ type: 'pong', time: new Date().toISOString() });
      }
    } catch {
      // Ignore malformed client frames
    }
  });

  ws.on('close', () => {
    wsClients.delete(ws);
    broadcast({
      type: 'clients',
      wsCount: wsClients.size,
      list: Array.from(wsClients).map((c) => ({
        id: c.meta.id,
        client: c.meta.client,
        ip: c.meta.ip,
        connectedAt: c.meta.connectedAt,
      })),
    });
  });

  ws.on('error', () => {
    wsClients.delete(ws);
  });
});

// Periodic WS keepalive & presence expiration broadcast
const keepaliveTimer = setInterval(() => {
  for (const client of Array.from(wsClients)) {
    if (!client.isAlive) {
      client.close(1001, 'ping timeout');
      wsClients.delete(client);
      continue;
    }
    client.isAlive = false;
    client.ping('hb');
  }

  const muse = getMuseSnapshot();
  if (muse.online !== lastBroadcastMuseOnline) {
    lastBroadcastMuseOnline = muse.online;
    broadcast({ type: 'presence', muse });
  }
}, HEARTBEAT_BROADCAST_INTERVAL_MS);
keepaliveTimer.unref();

server.on('error', (err) => {
  console.error(`[server] 启动失败: ${err.message}`);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const tsAddrs = getTailscaleAddresses();
  console.log('====================================================');
  console.log(`  Muse Tailchat Relay Server v${VERSION}`);
  console.log('====================================================');
  console.log(`  本机访问 : http://localhost:${config.port}`);
  console.log(`  主机名   : http://${os.hostname()}:${config.port}`);
  if (tsAddrs.length > 0) {
    for (const a of tsAddrs) {
      console.log(`  Tailscale: http://${a.address}:${config.port} (${a.interface})`);
    }
  } else {
    console.log('  Tailscale: 未检测到活跃的 100.64.0.0/10 网卡（启动后可自动接受 Tailscale 连接）');
  }
  console.log(`  WebSocket: ws://${os.hostname()}:${config.port}/ws?token=<TOKEN>`);
  console.log(`  访问控制 : ${config.allowOnlyTailscaleAndLoopback ? '仅限 Tailscale (100.64.0.0/10) 与本机 loopback' : '已关闭 IP 限制（不推荐）'}`);
  console.log(`  历史消息 : ${MESSAGES_PATH} (已加载 ${messages.length} 条)`);
  console.log(`  配置文件 : ${CONFIG_PATH}`);
  console.log(`  Bearer Token${generated ? ' (首次运行已自动生成)' : ''}: ${config.token}`);
  console.log('====================================================');
  console.log('  提示: Windows 防火墙请仅允许 100.64.0.0/10 访问 TCP ' + config.port);
});

function shutdown(signal) {
  console.log(`\n[server] 收到 ${signal}，正在关闭...`);
  clearInterval(keepaliveTimer);
  for (const client of wsClients) {
    client.close(1001, 'server shutdown');
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
