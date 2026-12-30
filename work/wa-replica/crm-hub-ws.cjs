'use strict';

/**
 * Zero-dependency RFC 6455 WebSocket Hub for WA-SCRM V2 live UI refresh (PRD SCRM-005).
 * Strictly used ONLY for WA-SCRM backend -> agent browser real-time updates (never server-to-server).
 */

const crypto = require('node:crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payloadBuf, opcode = 0x1) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendText(socket, text) {
  if (socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeFrame(Buffer.from(text, 'utf8'), 0x1));
    return true;
  } catch {
    return false;
  }
}

function sendControl(socket, opcode, payload = Buffer.alloc(0)) {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(encodeFrame(payload, opcode));
  } catch {}
}

function createCrmWsHub({ authenticateRequest, canUserAccessCustomer, sanitizePayloadForUser }) {
  const clients = new Set(); // { socket, user, alive, buf }

  function handleUpgrade(req, socket) {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname !== '/api/crm/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const user = authenticateRequest ? authenticateRequest(req) : null;
    if (!user || user.mustChangePassword) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // Redline #6: /tech role strictly forbidden from business WebSocket stream
    if (user.role === 'tech') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = String(req.headers['sec-websocket-key'] || '').trim();
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID, 'utf8').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const client = { socket, user, alive: true, buf: Buffer.alloc(0) };
    clients.add(client);

    const cleanup = () => {
      clients.delete(client);
    };

    socket.on('close', cleanup);
    socket.on('error', () => {
      cleanup();
      try { socket.destroy(); } catch {}
    });

    socket.on('data', (chunk) => {
      client.alive = true;
      client.buf = Buffer.concat([client.buf, chunk]);
      while (client.buf.length >= 2) {
        const b0 = client.buf[0];
        const b1 = client.buf[1];
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (client.buf.length < 4) return;
          payloadLen = client.buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (client.buf.length < 10) return;
          payloadLen = Number(client.buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (client.buf.length < offset + maskLen + payloadLen) return;
        const mask = masked ? client.buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(client.buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        client.buf = client.buf.subarray(offset + maskLen + payloadLen);

        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        if (opcode === 0x8) {
          sendControl(socket, 0x8);
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          sendControl(socket, 0x0a, payload);
        } else if (opcode === 0x0a) {
          client.alive = true;
        }
      }
    });

    sendText(socket, JSON.stringify({ type: 'ws:ready', username: user.username, role: user.role, at: new Date().toISOString() }));
  }

  function broadcastForCustomer(customerId, payload) {
    if (clients.size === 0) return 0;
    const base = { ...payload, at: new Date().toISOString() };
    let sent = 0;
    for (const c of clients) {
      try {
        if (canUserAccessCustomer(c.user, customerId)) {
          const out = typeof sanitizePayloadForUser === 'function' ? sanitizePayloadForUser(c.user, base) : base;
          if (sendText(c.socket, JSON.stringify(out))) sent += 1;
        }
      } catch {}
    }
    return sent;
  }

  function broadcastNotification(target, payload) {
    if (clients.size === 0) return 0;
    const rawTargets = Array.isArray(target?.targetOwners)
      ? target.targetOwners
      : (target?.targetOwner ? [target.targetOwner] : []);
    const targetSet = new Set(rawTargets.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
    const customerId = String(target?.customerId || payload?.customerId || payload?.notification?.customerId || '').trim();
    const base = { ...payload, at: new Date().toISOString() };
    let sent = 0;
    for (const c of clients) {
      try {
        const u = c.user;
        if (!u || u.role === 'tech') continue;
        const isSup = u.role === 'admin' || u.role === 'supervisor';
        if (!isSup && customerId && !canUserAccessCustomer(u, customerId)) continue;
        const uname = String(u.username || '').trim().toLowerCase();
        const ownerKeys = new Set([uname, u.site, ...(Array.isArray(u.sites) ? u.sites : []), ...(Array.isArray(u.extraSites) ? u.extraSites : [])].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
        // Zero broadcast: unbound-store events (empty targetSet) go ONLY to supervisors/admins.
        const allowed =
          isSup ||
          (targetSet.size > 0 && Array.from(ownerKeys).some((k) => targetSet.has(k)));
        if (allowed) {
          const out = typeof sanitizePayloadForUser === 'function' ? sanitizePayloadForUser(u, base) : base;
          if (sendText(c.socket, JSON.stringify(out))) sent += 1;
        }
      } catch {}
    }
    return sent;
  }

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        clients.delete(c);
        try { c.socket.destroy(); } catch {}
        continue;
      }
      c.alive = false;
      sendControl(c.socket, 0x9);
    }
  }, 25_000);
  heartbeat.unref();

  function close() {
    clearInterval(heartbeat);
    for (const c of clients) {
      try { sendControl(c.socket, 0x8); c.socket.destroy(); } catch {}
    }
    clients.clear();
  }

  return {
    handleUpgrade,
    broadcastForCustomer,
    broadcastNotification,
    clientCount: () => clients.size,
    close,
  };
}

module.exports = {
  createCrmWsHub,
};
