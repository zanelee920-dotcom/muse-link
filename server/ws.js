'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BIN = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

class WsClient extends EventEmitter {
  constructor(socket, meta = {}) {
    super();
    this.socket = socket;
    this.meta = meta;
    this.closed = false;
    this.isAlive = true;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragOpcode = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finalizeClose(1006, 'connection closed'));
    socket.on('end', () => this._finalizeClose(1000, 'end'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._finalizeClose(1006, err.message);
    });
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(String(text), 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  ping(payload = '') {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(OPCODE_PING, Buffer.from(String(payload), 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  pong(payloadBuf = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(OPCODE_PONG, payloadBuf));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf8');
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(OPCODE_CLOSE, body));
        this.socket.end();
      }
    } catch {
      if (!this.socket.destroyed) this.socket.destroy();
    }
    this.emit('close', code, reason);
  }

  _finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    this.isAlive = true;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'frame too large');
        return;
      }

      // RFC 6455 requires client-to-server frames to be masked
      if (!masked) {
        this.close(1002, 'unmasked client frame');
        return;
      }

      const frameLen = offset + 4 + payloadLen;
      if (this._buffer.length < frameLen) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this._buffer[offset + 4 + i] ^ maskKey[i & 3];
      }

      this._buffer = this._buffer.subarray(frameLen);

      if (opcode === OPCODE_PING) {
        this.pong(payload);
        continue;
      }

      if (opcode === OPCODE_PONG) {
        this.isAlive = true;
        this.emit('pong', payload);
        continue;
      }

      if (opcode === OPCODE_CLOSE) {
        let code = 1000;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        }
        this.close(code, reason);
        return;
      }

      if (opcode === OPCODE_TEXT || opcode === OPCODE_BIN) {
        if (fin) {
          if (opcode === OPCODE_TEXT) {
            this.emit('message', payload.toString('utf8'));
          }
        } else {
          this._fragOpcode = opcode;
          this._fragments = [payload];
        }
        continue;
      }

      if (opcode === OPCODE_CONT) {
        if (this._fragOpcode === null) {
          this.close(1002, 'unexpected continuation frame');
          return;
        }
        this._fragments.push(payload);
        const totalSize = this._fragments.reduce((sum, b) => sum + b.length, 0);
        if (totalSize > MAX_PAYLOAD_BYTES) {
          this.close(1009, 'message too large');
          return;
        }
        if (fin) {
          const full = Buffer.concat(this._fragments);
          const origOpcode = this._fragOpcode;
          this._fragments = [];
          this._fragOpcode = null;
          if (origOpcode === OPCODE_TEXT) {
            this.emit('message', full.toString('utf8'));
          }
        }
        continue;
      }

      this.close(1002, 'unsupported opcode');
      return;
    }
  }
}

function rejectUpgrade(socket, statusCode, message) {
  const body = `${statusCode} ${message}`;
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body
  );
  socket.destroy();
}

function acceptUpgrade(req, socket, head, meta = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(String(key).trim() + WS_GUID)
    .digest('base64');

  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
  ];

  // Echo selected subprotocol only if explicitly flagged
  if (meta.subprotocol) {
    headers.push(`Sec-WebSocket-Protocol: ${meta.subprotocol}`);
  }

  socket.setNoDelay(true);
  socket.write(headers.join('\r\n') + '\r\n\r\n');

  const client = new WsClient(socket, meta);
  if (head && head.length > 0) {
    client._onData(head);
  }
  return client;
}

module.exports = {
  WsClient,
  acceptUpgrade,
  rejectUpgrade,
};
