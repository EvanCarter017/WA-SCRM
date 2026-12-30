/**
 * WA-SCRM V2 · Cloudflare Email Routing Worker (Zero-Dependency Single File)
 *
 * 直接粘贴到任意 Cloudflare 账号的 Workers 编辑器即可部署（无需 npm / wrangler）。
 *
 * 必配环境变量（Workers -> Settings -> Variables and Secrets）：
 *   - SCRM_INBOUND_URL    (Text):   https://scrm.lunhuiyan.com/api/email/inbound
 *   - SCRM_EMAIL_SECRET   (Secret): 在 SCRM 运维后台 /tech/email 生成的 64 位入站密钥
 * 可选环境变量：
 *   - STORE_ID            (Text):   如 s0010（留空则由 SCRM 按收件域名自动识别）
 *   - FALLBACK_EMAIL      (Text):   已验证的兜底转发邮箱（当 SCRM 返回 5xx 或超时时防丢信）
 *
 * 路由绑定建议（Cloudflare -> Email -> Email Routing -> Routing rules）：
 *   - 若启用了「客服英文名发件前缀」（如 jessica@dalhoben.com），建议将 Catch-All 绑定到此 Worker，
 *     或为 support@、orders@ 及每位客服英文名分别建 Custom Address -> Send to a Worker。
 */

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const MAX_BODY_CHARS = 250000;

function bytesToLatin1(bytes) {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function bytesToBase64(bytes) {
  return btoa(bytesToLatin1(bytes));
}

function base64ToBytes(b64) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return new Uint8Array(0);
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

function decodeQuotedPrintableBytes(str) {
  const unfolded = String(str || '').replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded.charCodeAt(i);
    if (ch === 61 /* = */ && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(ch & 0xff);
  }
  return new Uint8Array(out);
}

function decodeCharset(bytes, charsetRaw = 'utf-8') {
  const cs = String(charsetRaw || 'utf-8').trim().replace(/^["']|["']$/g, '').toLowerCase();
  const normalized = cs === 'utf8' ? 'utf-8' : cs === 'gb2312' ? 'gbk' : cs;
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeRfc2047(raw) {
  const input = String(raw || '').replace(/\?=\s+=\?/g, '?==?');
  return input.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    try {
      const bytes = enc.toLowerCase() === 'b'
        ? base64ToBytes(text)
        : decodeQuotedPrintableBytes(text.replace(/_/g, ' '));
      return decodeCharset(bytes, charset);
    } catch {
      return text;
    }
  });
}

function splitHeaderAndBody(rawStr) {
  const idxCrlf = rawStr.indexOf('\r\n\r\n');
  const idxLf = rawStr.indexOf('\n\n');
  if (idxCrlf !== -1 && (idxLf === -1 || idxCrlf < idxLf)) {
    return [rawStr.slice(0, idxCrlf), rawStr.slice(idxCrlf + 4)];
  }
  if (idxLf !== -1) {
    return [rawStr.slice(0, idxLf), rawStr.slice(idxLf + 2)];
  }
  return [rawStr, ''];
}

function parseHeaders(headerBlock) {
  const map = {};
  const lines = String(headerBlock || '').replace(/\r\n/g, '\n').split('\n');
  let curKey = '';
  for (const line of lines) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && curKey) {
      map[curKey] += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    curKey = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    map[curKey] = map[curKey] ? `${map[curKey]}, ${val}` : val;
  }
  return map;
}

function getHeaderParam(headerVal, paramName) {
  const raw = String(headerVal || '');
  const re = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]+))`, 'i');
  const m = raw.match(re);
  return m ? decodeRfc2047((m[1] ?? m[2] ?? m[3] ?? '').trim()) : '';
}

function parseAddressDisplay(raw) {
  const decoded = decodeRfc2047(String(raw || '').trim());
  const m = decoded.match(/^(.*?)<\s*([^>\s]+@[^>\s]+)\s*>/);
  if (m) {
    return {
      name: m[1].trim().replace(/^["']|["']$/g, ''),
      email: m[2].trim().toLowerCase(),
    };
  }
  const bare = decoded.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
  return { name: '', email: bare ? bare[1].toLowerCase() : '' };
}

function decodePartBody(bodyLatin1, transferEncoding) {
  const enc = String(transferEncoding || '').trim().toLowerCase();
  if (enc === 'base64') return base64ToBytes(bodyLatin1);
  if (enc === 'quoted-printable') return decodeQuotedPrintableBytes(bodyLatin1);
  const out = new Uint8Array(bodyLatin1.length);
  for (let i = 0; i < bodyLatin1.length; i++) out[i] = bodyLatin1.charCodeAt(i) & 0xff;
  return out;
}

function parseMimeEntity(rawLatin1, state, depth = 0) {
  if (depth > 8) return;
  const [headerBlock, body] = splitHeaderAndBody(rawLatin1);
  const headers = parseHeaders(headerBlock);
  if (depth === 0) state.headers = headers;

  const ctRaw = headers['content-type'] || 'text/plain; charset=utf-8';
  const ct = ctRaw.split(';')[0].trim().toLowerCase();
  const dispRaw = headers['content-disposition'] || '';
  const disp = dispRaw.split(';')[0].trim().toLowerCase();
  const enc = headers['content-transfer-encoding'] || '7bit';

  if (ct.startsWith('multipart/')) {
    const boundary = getHeaderParam(ctRaw, 'boundary');
    if (!boundary) return;
    const marker = `--${boundary}`;
    const chunks = body.split(marker);
    for (let i = 1; i < chunks.length; i++) {
      let part = chunks[i];
      if (part.startsWith('--')) break;
      if (part.startsWith('\r\n')) part = part.slice(2);
      else if (part.startsWith('\n')) part = part.slice(1);
      part = part.replace(/\r?\n$/, '');
      if (part) parseMimeEntity(part, state, depth + 1);
    }
    return;
  }

  const filename = getHeaderParam(dispRaw, 'filename') || getHeaderParam(ctRaw, 'name');
  const isAttachment = disp === 'attachment' || Boolean(filename && ct !== 'text/plain' && ct !== 'text/html');

  if (isAttachment) {
    if (state.attachments.length >= MAX_ATTACHMENTS) return;
    const cleanName = (filename || 'attachment.bin').slice(0, 120);
    // Avoid decoding massive base64 payloads inside Worker memory
    const estSize = enc.toLowerCase() === 'base64' ? Math.floor(body.replace(/\s+/g, '').length * 0.75) : body.length;
    if (estSize > MAX_ATTACHMENT_BYTES) {
      state.attachments.push({ filename: cleanName, contentType: ct, sizeBytes: estSize, skippedReason: 'oversize' });
      return;
    }
    const bytes = decodePartBody(body, enc);
    if (bytes.length > MAX_ATTACHMENT_BYTES || state.totalAttachmentBytes + bytes.length > MAX_TOTAL_ATTACHMENT_BYTES) {
      state.attachments.push({ filename: cleanName, contentType: ct, sizeBytes: bytes.length, skippedReason: 'oversize' });
      return;
    }
    state.totalAttachmentBytes += bytes.length;
    state.attachments.push({
      filename: cleanName,
      contentType: ct,
      sizeBytes: bytes.length,
      contentBase64: bytesToBase64(bytes),
    });
    return;
  }

  const charset = getHeaderParam(ctRaw, 'charset') || 'utf-8';
  const bytes = decodePartBody(body, enc);
  const decodedText = decodeCharset(bytes, charset);
  if (ct === 'text/plain') {
    state.text = state.text ? `${state.text}\n\n${decodedText}` : decodedText;
  } else if (ct === 'text/html') {
    state.html = state.html ? `${state.html}\n${decodedText}` : decodedText;
  }
}

async function hmacSha256Hex(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async email(message, env) {
    const inboundUrl = String(env.SCRM_INBOUND_URL || 'https://scrm.lunhuiyan.com/api/email/inbound').trim();
    const secret = String(env.SCRM_EMAIL_SECRET || '').trim();
    if (!secret) {
      console.error('Missing SCRM_EMAIL_SECRET');
      if (env.FALLBACK_EMAIL) await message.forward(env.FALLBACK_EMAIL);
      return;
    }

    const rawBuf = await new Response(message.raw).arrayBuffer();
    const rawLatin1 = bytesToLatin1(new Uint8Array(rawBuf));
    const parsed = { headers: {}, text: '', html: '', attachments: [], totalAttachmentBytes: 0 };
    parseMimeEntity(rawLatin1, parsed, 0);

    const h = parsed.headers || {};
    const fromParsed = parseAddressDisplay(h['from'] || message.from || '');
    const replyToParsed = parseAddressDisplay(h['reply-to'] || '');
    const toParsed = parseAddressDisplay(h['to'] || message.to || '');
    const messageId = (message.headers?.get('message-id') || h['message-id'] || '').trim();
    const inReplyTo = (message.headers?.get('in-reply-to') || h['in-reply-to'] || '').trim();
    const references = (message.headers?.get('references') || h['references'] || '').trim();
    const subject = decodeRfc2047(message.headers?.get('subject') || h['subject'] || '(No Subject)').slice(0, 240);
    const receivedAt = new Date().toISOString();

    const eventSeed = messageId || `${message.from}|${message.to}|${subject}|${rawBuf.byteLength}|${h['date'] || receivedAt}`;
    const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(eventSeed));
    const eventHash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    const eventId = `evt_em_in_${eventHash}`;

    const payload = {
      eventId,
      storeId: String(env.STORE_ID || '').trim().toLowerCase() || undefined,
      fromEmail: fromParsed.email || String(message.from || '').toLowerCase(),
      fromName: fromParsed.name || '',
      replyTo: replyToParsed.email || '',
      envelopeFrom: String(message.from || '').toLowerCase(),
      toEmail: String(message.to || toParsed.email || '').toLowerCase(),
      headerTo: toParsed.email || '',
      headerCc: decodeRfc2047(h['cc'] || '').slice(0, 600),
      subject,
      messageId,
      inReplyTo,
      references,
      text: parsed.text.slice(0, MAX_BODY_CHARS),
      html: parsed.html.slice(0, MAX_BODY_CHARS),
      headers: {
        'auto-submitted': h['auto-submitted'] || '',
        'list-unsubscribe': h['list-unsubscribe'] || '',
        date: h['date'] || '',
      },
      attachments: parsed.attachments,
      receivedAt,
      rawSizeBytes: rawBuf.byteLength,
    };

    const rawBody = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await hmacSha256Hex(secret, `${ts}.${rawBody}`);

    let ok = false;
    try {
      const resp = await fetch(inboundUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Hub-Timestamp': ts,
          'X-Hub-Event-Id': eventId,
          'X-Hub-Signature': `sha256=${sig}`,
        },
        body: rawBody,
      });
      ok = resp.ok;
      if (!resp.ok) {
        console.error('SCRM inbound rejected:', resp.status, (await resp.text()).slice(0, 200));
      }
    } catch (err) {
      console.error('SCRM inbound fetch failed:', err?.message || String(err));
    }

    if (!ok && env.FALLBACK_EMAIL) {
      try { await message.forward(env.FALLBACK_EMAIL); } catch {}
    }
  },
};
