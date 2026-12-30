'use strict';

/**
 * Muse Tailchat Relay Server - 验收测试脚本
 * 覆盖：
 *  1. GET /api/health
 *  2. 鉴权拦截 (401 without token)
 *  3. POST /api/messages 发送消息
 *  4. GET /api/inbox?since=<id> 模拟 Muse 云电脑拉取
 *  5. WebSocket /ws 实时推送 + POST /api/reply 模拟 Muse 回复并校验实时到达
 *  6. 重启 server 后 GET /api/history 校验消息持久化
 */

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER_ENTRY = path.join(__dirname, 'index.js');
const CONFIG_PATH = path.join(__dirname, 'config.json');
const PORT = 18787; // Avoid colliding with user's live 8787 if running
const BASE = `http://127.0.0.1:${PORT}`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await sleep(150);
  }
  throw new Error('Server did not become healthy in time');
}

function startServer() {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  return { child, getLogs: () => logs };
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve();
    }, 1500);
  });
}

function openRawWs(token) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: `/ws?token=${encodeURIComponent(token)}&client=test-ws`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    const events = [];
    req.on('upgrade', (_res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const parseFrames = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x1) {
            try {
              events.push(JSON.parse(payload.toString('utf8')));
            } catch {}
          }
        }
      };
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        parseFrames();
      });
      parseFrames();
      resolve({ socket, events });
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  let srv = startServer();
  try {
    const health = await waitForHealth();
    console.log('[PASS] GET /api/health ->', JSON.stringify(health));

    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const token = cfg.token;
    if (!token) throw new Error('Token missing in config.json');
    console.log('[PASS] config.json auto-created with token length:', token.length);

    // Unauthorized check
    const unauthRes = await fetch(`${BASE}/api/history`);
    if (unauthRes.status !== 401) throw new Error(`Expected 401 without token, got ${unauthRes.status}`);
    console.log('[PASS] Auth guard rejected missing token with HTTP 401');

    // WebSocket realtime check
    const ws = await openRawWs(token);
    await sleep(150);
    const hasWelcome = ws.events.some((e) => e.type === 'welcome');
    if (!hasWelcome) throw new Error('Did not receive WS welcome frame');
    console.log('[PASS] WebSocket /ws connected & received welcome');

    // POST /api/messages
    const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const beforeHistory = await (await fetch(`${BASE}/api/history?limit=10`, { headers: authHeaders })).json();
    const prevLastId = beforeHistory.last_id || 0;

    const sendRes = await fetch(`${BASE}/api/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: '验收测试消息：你好 Muse！', client: 'smoke-test' }),
    });
    const sendData = await sendRes.json();
    if (!sendRes.ok || !sendData.ok) throw new Error('POST /api/messages failed');
    const sentId = sendData.message.id;
    console.log(`[PASS] POST /api/messages -> id=${sentId}`);

    // GET /api/inbox?since=prevLastId
    const inboxData = await (
      await fetch(`${BASE}/api/inbox?since=${prevLastId}&client=muse-cloud-sim`, { headers: authHeaders })
    ).json();
    if (!inboxData.messages.some((m) => m.id === sentId)) {
      throw new Error('GET /api/inbox did not return newly sent message');
    }
    console.log(`[PASS] GET /api/inbox?since=${prevLastId} -> fetched ${inboxData.messages.length} message(s)`);

    // POST /api/reply
    const replyRes = await fetch(`${BASE}/api/reply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Muse 云电脑已收到并通过 Tailscale 回复！', reply_to: sentId, model: 'muse-cloud' }),
    });
    const replyData = await replyRes.json();
    if (!replyRes.ok || !replyData.ok) throw new Error('POST /api/reply failed');
    const replyId = replyData.message.id;
    await sleep(200);
    const gotRealtimeReply = ws.events.some((e) => e.type === 'message' && e.message && e.message.id === replyId);
    if (!gotRealtimeReply) throw new Error('WebSocket did not receive realtime reply broadcast');
    console.log(`[PASS] POST /api/reply -> id=${replyId}, WebSocket pushed in real time`);

    ws.socket.destroy();

    // Restart server & verify persistence
    await stopServer(srv.child);
    console.log('[INFO] Restarting server to verify persistence...');
    srv = startServer();
    await waitForHealth();

    const afterHistory = await (await fetch(`${BASE}/api/history?limit=100`, { headers: authHeaders })).json();
    const persistedUser = afterHistory.messages.some((m) => m.id === sentId);
    const persistedMuse = afterHistory.messages.some((m) => m.id === replyId);
    if (!persistedUser || !persistedMuse) {
      throw new Error('Persisted messages missing after restart');
    }
    console.log(`[PASS] Persistence verified after restart (total=${afterHistory.total}, found #${sentId} & #${replyId})`);
    console.log('\nALL RELAY ACCEPTANCE CHECKS PASSED.');
  } finally {
    await stopServer(srv.child);
  }
}

run().catch((err) => {
  console.error('[FAIL]', err.message);
  process.exit(1);
});
