'use strict';
// Thin, fail-fast build-time patch for OpenWA (message-mapper.js).
// Exposes WhatsApp Web's CTWA ad referral context (Facebook / Instagram ad card) as `incoming.adReferral`
// on both realtime webhook events and chat history fetches. Fails the Docker build loudly if upstream
// changes the anchor in message-mapper.js so a broken image can never ship silently.
const fs = require('node:fs');
const assert = require('node:assert/strict');

const TARGET = process.env.OPENWA_MAPPER_PATH || '/app/dist/engine/adapters/message-mapper.js';
const UTILS_TARGET = process.env.OPENWA_WWEBJS_UTILS_PATH || '/app/node_modules/whatsapp-web.js/src/util/Injected/Utils.js';
const MESSAGING_TARGET = process.env.OPENWA_WWEBJS_MESSAGING_PATH || '/app/dist/engine/adapters/wwebjs-messaging.js';
const EVENTS_TARGET = process.env.OPENWA_WWEBJS_EVENTS_PATH || '/app/dist/engine/adapters/wwebjs-message-events.js';
const MARKER = '/* WA-SCRM-CTWA-PATCH:v1 */';
const FWD_MARKER = '/* WA-SCRM-FORWARD-LAZY-PATCH:v1 */';
const DEEP_HIST_MARKER = '/* WA-SCRM-DEEP-HISTORY-SYNC-PATCH:v1 */';
const HD_META_MARKER = '/* WA-SCRM-HD-COPY-META-PATCH:v1 */';
const HD_FILTER_MARKER = '/* WA-SCRM-HD-DUAL-UPLOAD-FILTER-PATCH:v1 */';
const FWD_OWN_FILTER_MARKER = '/* WA-SCRM-FORWARD-OWN-FILTER-PATCH:v1 */';

const HELPER = `${MARKER}
function extractAdReferral(msg) {
    try {
        const raw = msg && typeof msg._data === 'object' && msg._data ? msg._data : null;
        if (!raw)
            return undefined;
        const ctwa = (raw.ctwaContext && typeof raw.ctwaContext === 'object' && raw.ctwaContext)
            || (raw.contextInfo && typeof raw.contextInfo.externalAdReply === 'object' && raw.contextInfo.externalAdReply)
            || (raw.externalAdReply && typeof raw.externalAdReply === 'object' && raw.externalAdReply)
            || null;
        const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
        const convSource = str(raw.entryPointConversionSource, 60);
        const convApp = str(raw.entryPointConversionApp, 60);
        const sourceApp = str(ctwa?.sourceApp, 60) || convApp;
        const sourceType = str(ctwa?.sourceType, 60) || convSource;
        const rawUrl = str(ctwa?.sourceUrl, 400) || (ctwa ? str(raw.canonicalUrl, 400) : '');
        const sourceUrl = /^https?:\\/\\//i.test(rawUrl) ? rawUrl : '';
        const sourceId = str(ctwa?.sourceId, 80);
        const title = str(ctwa?.title, 200) || (ctwa ? str(raw.title, 200) : '');
        const description = str(ctwa?.description, 400) || str(ctwa?.body, 400) || (ctwa ? str(raw.description, 400) : '');
        const greeting = str(ctwa?.greetingMessageBody, 300);
        const ctwaClid = str(ctwa?.ctwaClid, 200);
        const hay = (sourceApp + ' ' + sourceType + ' ' + sourceUrl).toLowerCase();
        const isInstagram = /\\b(instagram|ig|ig_ad|ig_post|ig_story|ig_reel)\\b/.test(hay) || /instagram\\.com|ig\\.me/.test(hay);
        const isFacebook = !isInstagram && (/\\b(facebook|fb|fb_ad|fb_post|fb_page|ctwa_ad)\\b/.test(hay) || /facebook\\.com|fb\\.me/.test(hay));
        const hasSignal = Boolean(ctwa || isInstagram || isFacebook || /ad|ctwa/i.test(convSource));
        if (!hasSignal)
            return undefined;
        const platform = isInstagram ? 'instagram' : isFacebook ? 'facebook' : ctwa ? 'meta' : '';
        const out = {};
        if (platform)
            out.platform = platform;
        if (sourceApp)
            out.sourceApp = sourceApp;
        if (sourceType)
            out.sourceType = sourceType;
        if (sourceUrl)
            out.sourceUrl = sourceUrl;
        if (sourceId)
            out.sourceId = sourceId;
        if (title)
            out.title = title;
        if (description)
            out.description = description;
        if (greeting)
            out.greeting = greeting;
        if (ctwaClid)
            out.ctwaClid = ctwaClid;
        return Object.keys(out).length ? out : undefined;
    }
    catch {
        return undefined;
    }
}
`;

const FN_ANCHOR = 'function buildIncomingMessageBase(msg) {';
const RET_ANCHOR = '    return incoming;\n}';
const RET_PATCHED = `    const adReferral = extractAdReferral(msg);
    if (adReferral) {
        incoming.adReferral = adReferral;
    }
    if (incoming.type === 'unknown') {
        const rawType = String((msg && msg.type) || '').toLowerCase();
        const nonText = new Set(['ciphertext', 'reaction', 'revoked', 'e2e_notification', 'gp2', 'protocol', 'notification', 'notification_template', 'broadcast_notification', 'group_notification', 'debug', 'album']);
        if (!nonText.has(rawType)) {
            const raw = msg && typeof msg._data === 'object' && msg._data ? msg._data : null;
            if (!incoming.body && raw) {
                const fallback = [raw.caption, raw.hydratedContentText, raw.contentText, raw.title, raw.description, adReferral && adReferral.greeting, adReferral && adReferral.title]
                    .find(v => typeof v === 'string' && v.trim());
                if (fallback) incoming.body = fallback.trim();
            }
            if (incoming.body || adReferral) {
                incoming.type = 'text';
            }
        }
    }
    return incoming;
}`;

function applyPatch(filePath = TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(MARKER)) return { patched: false, already: true };
  const fnIdx = src.indexOf(FN_ANCHOR);
  assert(fnIdx >= 0, `OpenWA CTWA patch anchor missing: "${FN_ANCHOR}" in ${filePath}. Upstream OpenWA may have changed message-mapper.js.`);
  const retIdx = src.indexOf(RET_ANCHOR, fnIdx);
  assert(retIdx > fnIdx, `OpenWA CTWA return anchor missing inside buildIncomingMessageBase in ${filePath}.`);
  src = src.slice(0, fnIdx) + HELPER + src.slice(fnIdx, retIdx) + RET_PATCHED + src.slice(retIdx + RET_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

function selfTest(filePath = TARGET) {
  delete require.cache[require.resolve(filePath)];
  const mapper = require(filePath);
  const base = {
    id: { _serialized: 'false_123456@c.us_TEST1' },
    from: '123456@c.us',
    to: '999999@c.us',
    body: 'What is the minimum order quantity?',
    type: 'chat',
    timestamp: 1762063380,
    fromMe: false,
  };
  const plain = mapper.buildIncomingMessageBase({ ...base, _data: { notifyName: 'Plain' } });
  assert.equal(plain.adReferral, undefined, 'ordinary message must not get adReferral');

  const fb = mapper.buildIncomingMessageBase({
    ...base,
    _data: {
      notifyName: 'Gianna',
      ctwaContext: {
        sourceApp: 'facebook',
        sourceType: 'ad',
        sourceUrl: 'https://fb.me/2xExampleAd',
        sourceId: '12021999999999',
        title: 'Black Friday Factory Direct',
        description: 'Direct wholesale inquiry',
        greetingMessageBody: 'Hello! If you have any questions, you can tell us directly.',
        ctwaClid: 'clid_fb_001',
      },
    },
  });
  assert.equal(fb.adReferral?.platform, 'facebook');
  assert.equal(fb.adReferral?.title, 'Black Friday Factory Direct');
  assert.equal(fb.adReferral?.sourceUrl, 'https://fb.me/2xExampleAd');
  assert.equal(fb.adReferral?.greeting, 'Hello! If you have any questions, you can tell us directly.');

  const ig = mapper.buildIncomingMessageBase({
    ...base,
    _data: {
      entryPointConversionSource: 'ctwa_ad',
      entryPointConversionApp: 'instagram',
      ctwaContext: {
        sourceUrl: 'https://www.instagram.com/p/demo/',
        sourceId: '12021888888888',
        title: 'IG Reels Campaign',
      },
    },
  });
  assert.equal(ig.adReferral?.platform, 'instagram');
  assert.equal(ig.adReferral?.sourceApp, 'instagram');

  const badUrl = mapper.buildIncomingMessageBase({
    ...base,
    _data: {
      ctwaContext: {
        sourceApp: 'instagram',
        sourceUrl: 'javascript:alert(1)',
      },
    },
  });
  assert.equal(badUrl.adReferral?.platform, 'instagram');
  assert.equal(badUrl.adReferral?.sourceUrl, undefined, 'non-http(s) sourceUrl must be rejected');

  const interactiveAd = mapper.buildIncomingMessageBase({
    ...base,
    body: '',
    type: 'interactive',
    _data: {
      caption: 'Interested in wholesale price',
      ctwaContext: { sourceApp: 'facebook', title: 'FB Ad Card', greetingMessageBody: 'Hello!' },
    },
  });
  assert.equal(interactiveAd.type, 'text', 'interactive CTWA message must be promoted from unknown to text');
  assert.equal(interactiveAd.body, 'Interested in wholesale price');
  assert.equal(interactiveAd.adReferral?.platform, 'facebook');

  const cipherMsg = mapper.buildIncomingMessageBase({ ...base, body: '', type: 'ciphertext', _data: {} });
  assert.equal(cipherMsg.type, 'unknown', 'ciphertext placeholder must stay unknown until decrypted');
}

const FWD_ANCHOR = "        return await window.require('WAWebChatForwardMessage').forwardMessages({";
const FWD_PATCHED = `        ${FWD_MARKER}
        let fwdMod;
        try { fwdMod = window.require('WAWebChatForwardMessage'); } catch {}
        if (!fwdMod || typeof fwdMod.forwardMessages !== 'function') {
            try {
                const loader = window.require('WAWebForwardMessageFlowLoadable');
                if (loader && typeof loader.requireBundle === 'function') await loader.requireBundle();
            } catch {}
            try { fwdMod = window.require('WAWebChatForwardMessage'); } catch {}
        }
        if (!fwdMod || typeof fwdMod.forwardMessages !== 'function') {
            try {
                const rawRes = window.require('JSResourceForInteraction');
                const jsRes = typeof rawRes === 'function' ? rawRes : rawRes?.default;
                const ref = typeof jsRes === 'function' ? jsRes('WAWebForwardMessageFlow.react') : null;
                if (ref && typeof ref.load === 'function') await ref.load();
            } catch {}
            try { fwdMod = window.require('WAWebChatForwardMessage'); } catch {}
        }
        if (!fwdMod || typeof fwdMod.forwardMessages !== 'function') {
            try {
                const bl = window.require('Bootloader');
                if (bl && typeof bl.loadModules === 'function') {
                    await new Promise((resolve) => {
                        const timer = setTimeout(resolve, 10000);
                        bl.loadModules(['WAWebForwardMessageFlow.react'], () => { clearTimeout(timer); resolve(); }, 'WWebJS.forwardMessage');
                    });
                }
            } catch {}
            try { fwdMod = window.require('WAWebChatForwardMessage'); } catch {}
        }
        if (!fwdMod || typeof fwdMod.forwardMessages !== 'function') {
            throw new Error('WAWebChatForwardMessage.forwardMessages unavailable');
        }
        return await fwdMod.forwardMessages({`;

function applyForwardPatch(filePath = UTILS_TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(FWD_MARKER)) return { patched: false, already: true };
  const idx = src.indexOf(FWD_ANCHOR);
  assert(idx >= 0, `OpenWA forward lazy-load anchor missing in ${filePath}. Upstream whatsapp-web.js may have changed Utils.js.`);
  src = src.slice(0, idx) + FWD_PATCHED + src.slice(idx + FWD_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

async function selfTestForward(filePath = UTILS_TARGET) {
  const src = fs.readFileSync(filePath, 'utf8');
  assert(src.includes(FWD_MARKER), 'forward lazy-load marker missing after patch');
  const start = src.indexOf('window.WWebJS.forwardMessage = async');
  assert(start >= 0, 'window.WWebJS.forwardMessage missing');
  const end = src.indexOf('    };\n', start);
  assert(end > start, 'window.WWebJS.forwardMessage closing brace missing');
  const snippet = src.slice(start, end + 7);
  let loaded = false;
  const calls = [];
  const fakeMsg = { id: 'M1' }, fakeChat = { id: 'C2' };
  const win = {
    WWebJS: { getChat: async () => fakeChat },
    require(name) {
      if (name === 'WAWebCollections') return { Msg: { get: () => fakeMsg } };
      if (name === 'WAWebChatForwardMessage') return loaded ? { forwardMessages: async opts => { calls.push(opts); return 'OK'; } } : undefined;
      if (name === 'JSResourceForInteraction') return { default: mod => ({ load: async () => { if (mod === 'WAWebForwardMessageFlow.react') loaded = true; } }) };
      return undefined;
    },
  };
  new Function('window', snippet)(win);
  const res = await win.WWebJS.forwardMessage('C2', 'M1');
  assert.equal(res, 'OK');
  assert.equal(loaded, true, 'lazy chunk must be loaded on demand');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { chat: fakeChat, msgs: [fakeMsg], multicast: true, includeCaption: true, appendedText: undefined });
}

const DEEP_HIST_ANCHOR = `            chatWid = (0, whatsapp_web_js_types_1.readWid)(chat.id);
            return chat.fetchMessages({ limit: safeLimit });`;

const DEEP_HIST_PATCHED = `            chatWid = (0, whatsapp_web_js_types_1.readWid)(chat.id);
            ${DEEP_HIST_MARKER}
            if (safeLimit <= 100) {
                return chat.fetchMessages({ limit: safeLimit });
            }
            const waClient = this.client();
            const targetId = (chat.id && chat.id._serialized) ? chat.id._serialized : chatId;
            let msgs = await chat.fetchMessages({ limit: safeLimit });
            const initialCount = msgs.length;
            const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
            const oldestTs = list => {
                let min = Number.POSITIVE_INFINITY;
                for (const m of Array.isArray(list) ? list : []) {
                    const t = Number(m && m.timestamp) || 0;
                    if (t > 0 && t < min) min = t;
                }
                return min;
            };
            const pollMs = Math.max(10, Number(process.env.WA_SCRM_DEEP_POLL_MS) || 1250);
            const roundWaitMs = Math.max(pollMs, Number(process.env.WA_SCRM_DEEP_WAIT_MS) || 10000);
            const probeWaitMs = Math.max(pollMs, Number(process.env.WA_SCRM_DEEP_PROBE_WAIT_MS) || 3750);
            const cipherWaitMs = Math.max(pollMs, Number(process.env.WA_SCRM_DEEP_CIPHER_WAIT_MS) || 10000);
            const settleMs = Math.max(0, process.env.WA_SCRM_DEEP_SETTLE_MS === undefined ? 500 : Number(process.env.WA_SCRM_DEEP_SETTLE_MS));
            const maxRounds = Math.max(1, Math.min(12, Number(process.env.WA_SCRM_DEEP_MAX_ROUNDS) || 8));
            const readEndType = async () => {
                if (!waClient || !waClient.pupPage || typeof waClient.pupPage.evaluate !== 'function') return null;
                return await waClient.pupPage.evaluate(async (cid) => {
                    try {
                        const wid = window.require('WAWebWidFactory').createWid(cid);
                        const col = window.require('WAWebCollections').Chat;
                        const c = col.get(wid) ?? (await col.find(wid));
                        if (!c) return { found: false, endType: null };
                        return { found: true, endType: c.endOfHistoryTransferType ?? null };
                    } catch {
                        return null;
                    }
                }, targetId).catch(() => null);
            };
            const clearNoEarlier = async () => {
                if (!waClient || !waClient.pupPage || typeof waClient.pupPage.evaluate !== 'function') return;
                await waClient.pupPage.evaluate((cid) => {
                    try {
                        const wid = window.require('WAWebWidFactory').createWid(cid);
                        const c = window.require('WAWebCollections').Chat.get(wid);
                        if (c && c.msgs && c.msgs.msgLoadState) c.msgs.msgLoadState.noEarlierMsgs = false;
                    } catch {}
                }, targetId).catch(() => {});
            };
            const requestPhoneHistory = async (allowNullProbe) => {
                if (!waClient || !waClient.pupPage || typeof waClient.pupPage.evaluate !== 'function') {
                    if (typeof chat.syncHistory === 'function') {
                        const ok = await chat.syncHistory().catch(() => false);
                        return { requested: Boolean(ok), endType: ok ? 0 : 1, err: '' };
                    }
                    return { requested: false, endType: null, err: '' };
                }
                return await waClient.pupPage.evaluate(async (cid, allowNull) => {
                    try {
                        const wid = window.require('WAWebWidFactory').createWid(cid);
                        const col = window.require('WAWebCollections').Chat;
                        const c = col.get(wid) ?? (await col.find(wid));
                        if (!c) return { requested: false, endType: null, err: '' };
                        const et = c.endOfHistoryTransferType ?? null;
                        // 1 = COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY -> already at very beginning
                        if (et === 1) return { requested: false, endType: 1, err: '' };
                        // 0 = COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY
                        // 2 = COMPLETE_ON_DEMAND_SYNC_BUT_MORE_MSG_REMAIN_ON_PRIMARY
                        const canReq = et === 0 || et === 2 || (allowNull && et === null);
                        if (!canReq) return { requested: false, endType: et, err: '' };
                        if (c.msgs && c.msgs.msgLoadState) {
                            try { c.msgs.msgLoadState.noEarlierMsgs = false; } catch {}
                        }
                        const reqMod = window.require('WAWebSendNonMessageDataRequest');
                        if (!reqMod || typeof reqMod.sendPeerDataOperationRequest !== 'function') {
                            return { requested: false, endType: et, err: 'missing-peer-req-mod' };
                        }
                        await reqMod.sendPeerDataOperationRequest(3, { chatId: c.id });
                        return { requested: true, endType: et, err: '' };
                    } catch (error) {
                        return { requested: false, endType: null, err: String((error && error.message) || error).slice(0, 120) };
                    }
                }, targetId, allowNullProbe).catch(error => ({ requested: false, endType: null, err: String((error && error.message) || error).slice(0, 120) }));
            };
            let rounds = 0;
            let lastEndType = null;
            let lastErr = '';
            let nullProbed = false;
            for (let round = 0; round < maxRounds; round++) {
                if (signal?.aborted || msgs.length >= safeLimit) break;
                const allowNullProbe = !nullProbed && msgs.length > 0;
                const reqRes = await requestPhoneHistory(allowNullProbe);
                lastEndType = reqRes.endType;
                if (reqRes.err) lastErr = reqRes.err;
                if (!reqRes.requested) break;
                const wasNullProbe = reqRes.endType === null;
                if (wasNullProbe) nullProbed = true;
                rounds += 1;
                const beforeCount = msgs.length;
                const beforeOldest = oldestTs(msgs);
                let grew = false;
                const waitLimit = wasNullProbe ? probeWaitMs : roundWaitMs;
                const deadline = Date.now() + waitLimit;
                while (Date.now() < deadline && !signal?.aborted) {
                    await sleep(pollMs);
                    if (signal?.aborted) break;
                    await clearNoEarlier();
                    const next = await chat.fetchMessages({ limit: safeLimit });
                    const nextOldest = oldestTs(next);
                    if (next.length > beforeCount || nextOldest < beforeOldest) {
                        msgs = next;
                        grew = true;
                        break;
                    }
                    const st = await readEndType();
                    if (st && st.endType === 1) {
                        lastEndType = 1;
                        msgs = next;
                        break;
                    }
                }
                if (!grew) break;
                if (settleMs > 0 && !signal?.aborted) {
                    await sleep(settleMs);
                    await clearNoEarlier();
                    const settled = await chat.fetchMessages({ limit: safeLimit });
                    if (settled.length >= msgs.length) msgs = settled;
                }
                const afterSt = await readEndType();
                if (afterSt && afterSt.endType !== null) lastEndType = afterSt.endType;
                if (lastEndType === 1) break;
            }
            // Recover historical ciphertext placeholders (e.g. initial CTWA ad messages synced as encrypted stubs)
            // by invoking WhatsApp Web's own placeholder resend helper, which whatsapp-web.js only triggers for isNewMsg.
            const getMsgId = m => (m && m.id && m.id._serialized) ? m.id._serialized : (typeof m?.id === 'string' ? m.id : '');
            const cipherTargetIds = msgs
                .filter(m => m && m.type === 'ciphertext' && !(m._data && typeof m._data.subtype === 'string' && m._data.subtype.endsWith('_unavailable_fanout')))
                .map(getMsgId)
                .filter(Boolean)
                .slice(0, 50);
            const cipherBefore = cipherTargetIds.length;
            let cipherAfter = cipherBefore;
            if (cipherBefore > 0 && !signal?.aborted && waClient && waClient.pupPage && typeof waClient.pupPage.evaluate === 'function') {
                const resendRes = await waClient.pupPage.evaluate(async (ids) => {
                    try {
                        try {
                            const gating = window.require('WAWebGatingUtils');
                            if (gating && typeof gating.isPlaceholderMessageResendEnabled === 'function') {
                                gating.isPlaceholderMessageResendEnabled = () => true;
                            }
                        } catch {}
                        const msgCol = window.require('WAWebCollections').Msg;
                        const models = [];
                        for (const id of ids) {
                            const model = msgCol && typeof msgCol.get === 'function' ? msgCol.get(id) : null;
                            if (!model || model.type !== 'ciphertext') continue;
                            if (typeof model.subtype === 'string' && model.subtype.endsWith('_unavailable_fanout')) continue;
                            models.push(model);
                        }
                        if (!models.length) return { requested: 0, err: '' };
                        const resendMod = window.require('WAWebNonMessageDataRequestPlaceholderMessageResendUtils');
                        if (!resendMod || typeof resendMod.handlePlaceholderMsgsSeen !== 'function') {
                            return { requested: 0, err: 'missing-placeholder-resend-mod' };
                        }
                        await Promise.resolve(resendMod.handlePlaceholderMsgsSeen(models, true));
                        return { requested: models.length, err: '' };
                    } catch (error) {
                        return { requested: 0, err: String((error && error.message) || error).slice(0, 120) };
                    }
                }, cipherTargetIds).catch(error => ({ requested: 0, err: String((error && error.message) || error).slice(0, 120) }));
                if (resendRes.err) lastErr = lastErr ? (lastErr + ';' + resendRes.err) : resendRes.err;
                if (resendRes.requested > 0) {
                    const targetSet = new Set(cipherTargetIds);
                    const cDeadline = Date.now() + cipherWaitMs;
                    let lastRem = cipherBefore;
                    let stableAfterDrop = 0;
                    while (Date.now() < cDeadline && !signal?.aborted) {
                        await sleep(pollMs);
                        if (signal?.aborted) break;
                        const refreshed = await chat.fetchMessages({ limit: safeLimit });
                        if (refreshed.length >= msgs.length) msgs = refreshed;
                        const rem = msgs.filter(m => m && m.type === 'ciphertext' && targetSet.has(getMsgId(m))).length;
                        cipherAfter = rem;
                        if (rem === 0) break;
                        if (rem < lastRem) {
                            lastRem = rem;
                            stableAfterDrop = 0;
                        } else if (rem < cipherBefore) {
                            stableAfterDrop += 1;
                            if (stableAfterDrop >= 2) break;
                        }
                    }
                }
            }
            // Inspect & recover WhatsApp Web type=unknown futureproof messages (e.g. wrapped CTWA/extendedText
            // messages stored in futureproofBuffer / plainProtobufBytes during on-demand history sync).
            const decodeFutureproofPb = (b64) => {
                try {
                    const buf = Buffer.from(b64, 'base64');
                    const readFields = (b) => {
                        const out = [];
                        let i = 0;
                        while (i < b.length) {
                            let tag = 0, shift = 0;
                            while (i < b.length) {
                                const byte = b[i++];
                                tag |= (byte & 0x7f) << shift;
                                if ((byte & 0x80) === 0) break;
                                shift += 7;
                            }
                            const fn = tag >>> 3, wt = tag & 7;
                            if (!fn) break;
                            if (wt === 0) {
                                let v = 0, s = 0;
                                while (i < b.length) { const byte = b[i++]; v += (byte & 0x7f) * (2 ** s); if ((byte & 0x80) === 0) break; s += 7; }
                                out.push([fn, wt, v]);
                            } else if (wt === 1) { i += 8; }
                            else if (wt === 5) { i += 4; }
                            else if (wt === 2) {
                                let len = 0, s = 0;
                                while (i < b.length) { const byte = b[i++]; len |= (byte & 0x7f) << s; if ((byte & 0x80) === 0) break; s += 7; }
                                if (len < 0 || i + len > b.length) break;
                                out.push([fn, wt, b.subarray(i, i + len)]);
                                i += len;
                            } else break;
                        }
                        return out;
                    };
                    const str = b => b.toString('utf8').replace(/\u0000/g, '').trim();
                    const unpackMsg = (b, depth = 0) => {
                        if (depth > 4 || !b || !b.length) return null;
                        const fields = readFields(b);
                        let text = '';
                        let ctwa = null;
                        let convSource = '';
                        let convApp = '';
                        for (const [fn, wt, val] of fields) {
                            if (wt !== 2) continue;
                            if (fn === 1 && !text) text = str(val);
                            if (fn === 6) {
                                for (const [efn, ewt, evalBuf] of readFields(val)) {
                                    if (ewt !== 2) continue;
                                    if (efn === 1 && !text) text = str(evalBuf);
                                    if (efn === 17) {
                                        for (const [cfn, cwt, cval] of readFields(evalBuf)) {
                                            if (cwt !== 2) continue;
                                            if (cfn === 43) convSource = str(cval);
                                            if (cfn === 44) convApp = str(cval);
                                            if (cfn === 28) {
                                                const ad = {};
                                                for (const [afn, awt, aval] of readFields(cval)) {
                                                    if (awt !== 2) continue;
                                                    if (afn === 1) ad.title = str(aval);
                                                    else if (afn === 2) ad.body = str(aval);
                                                    else if (afn === 7) ad.sourceType = str(aval);
                                                    else if (afn === 8) ad.sourceId = str(aval);
                                                    else if (afn === 9) ad.sourceUrl = str(aval);
                                                    else if (afn === 14) ad.sourceApp = str(aval);
                                                    else if (afn === 15) ad.greetingMessageBody = str(aval);
                                                    else if (afn === 17) ad.ctwaClid = str(aval);
                                                }
                                                if (Object.keys(ad).length) ctwa = ad;
                                            }
                                        }
                                    }
                                }
                            }
                            if (fn === 37 || fn === 40 || fn === 55 || fn === 74) {
                                for (const [wfn, wwt, wval] of readFields(val)) {
                                    if (wfn === 1 && wwt === 2) {
                                        const inner = unpackMsg(wval, depth + 1);
                                        if (inner && (inner.text || inner.ctwa)) return inner;
                                    }
                                }
                            }
                            if (fn === 53) {
                                for (const [wfn, wwt, wval] of readFields(val)) {
                                    if (wfn === 2 && wwt === 2) {
                                        const inner = unpackMsg(wval, depth + 1);
                                        if (inner && (inner.text || inner.ctwa)) return inner;
                                    }
                                }
                            }
                        }
                        if (!text && !ctwa && !convSource && !convApp) return null;
                        return { text, ctwa, convSource, convApp };
                    };
                    return unpackMsg(buf, 0);
                } catch {
                    return null;
                }
            };
            const unknownTargets = msgs.filter(m => m && m.type === 'unknown').slice(0, 20);
            let fpRecovered = 0;
            let unknownDiag = '';
            if (unknownTargets.length > 0 && !signal?.aborted && waClient && waClient.pupPage && typeof waClient.pupPage.evaluate === 'function') {
                const uIds = unknownTargets.map(getMsgId).filter(Boolean);
                const inspectRes = await waClient.pupPage.evaluate((ids) => {
                    const out = [];
                    try {
                        const msgCol = window.require('WAWebCollections').Msg;
                        const toB64 = (buf) => {
                            if (!buf) return '';
                            const u8 = buf instanceof Uint8Array ? buf : (buf instanceof ArrayBuffer ? new Uint8Array(buf) : (ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null));
                            if (!u8 || !u8.length || u8.length > 65536) return '';
                            let s = '';
                            for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
                            return btoa(s);
                        };
                        for (const id of ids) {
                            const model = msgCol && typeof msgCol.get === 'function' ? msgCol.get(id) : null;
                            if (!model) { out.push({ id, found: false }); continue; }
                            const fpBuf = model.futureproofBuffer || model.__x_futureproofBuffer || null;
                            const plBuf = model.plainProtobufBytes || model.__x_plainProtobufBytes || null;
                            const rawSer = typeof model.serialize === 'function' ? model.serialize() : {};
                            const nonEmptyKeys = Object.keys(rawSer).filter(k => rawSer[k] !== undefined && rawSer[k] !== null && rawSer[k] !== '' && rawSer[k] !== false).slice(0, 25);
                            out.push({
                                id,
                                found: true,
                                fpType: String(model.futureproofType || model.__x_futureproofType || rawSer.futureproofType || ''),
                                fpSub: String(model.futureproofSubtype || model.__x_futureproofSubtype || rawSer.futureproofSubtype || ''),
                                fpB64: toB64(fpBuf),
                                plB64: toB64(plBuf),
                                hasCtwa: Boolean(model.ctwaContext || rawSer.ctwaContext),
                                keys: nonEmptyKeys.join('|'),
                            });
                        }
                    } catch (e) {
                        out.push({ err: String((e && e.message) || e).slice(0, 80) });
                    }
                    return out;
                }, uIds).catch(() => []);
                const byId = new Map(unknownTargets.map(m => [getMsgId(m), m]));
                const diags = [];
                for (const item of Array.isArray(inspectRes) ? inspectRes : []) {
                    if (item.err) { diags.push('err:' + item.err); continue; }
                    diags.push('f=' + (item.found ? 1 : 0) + ',fpT=' + (item.fpType || '-') + ',fpS=' + (item.fpSub || '-') + ',fpB=' + (item.fpB64 ? item.fpB64.length : 0) + ',plB=' + (item.plB64 ? item.plB64.length : 0) + ',ctwa=' + (item.hasCtwa ? 1 : 0) + ',k=[' + (item.keys || '') + ']');
                    const b64 = item.fpB64 || item.plB64;
                    if (!b64) continue;
                    const decoded = decodeFutureproofPb(b64);
                    const target = byId.get(item.id);
                    if (decoded && target) {
                        if (decoded.text) target.body = decoded.text;
                        if (decoded.ctwa || decoded.convSource || decoded.convApp) {
                            target._data = target._data || {};
                            if (decoded.ctwa) target._data.ctwaContext = decoded.ctwa;
                            if (decoded.convSource) target._data.entryPointConversionSource = decoded.convSource;
                            if (decoded.convApp) target._data.entryPointConversionApp = decoded.convApp;
                        }
                        if (decoded.text || decoded.ctwa) {
                            target.type = 'chat';
                            fpRecovered += 1;
                        }
                    }
                }
                unknownDiag = diags.slice(0, 3).join(';');
            }
            const knownTypes = new Set(['chat', 'buttons_response', 'list_response', 'template_button_reply', 'image', 'video', 'audio', 'ptt', 'document', 'sticker', 'location', 'vcard', 'multi_vcard', 'call_log', 'poll_creation', 'revoked', 'order', 'product', 'e2e_notification', 'notification_template', 'notification', 'broadcast_notification', 'group_notification', 'protocol', 'debug', 'gp2', 'album']);
            const unmappedCounts = {};
            for (const m of msgs) {
                const t = String((m && m.type) || '');
                if (!t || knownTypes.has(t)) continue;
                const sub = m && m._data && m._data.subtype ? (t + ':' + m._data.subtype) : t;
                unmappedCounts[sub] = (unmappedCounts[sub] || 0) + 1;
            }
            const rawUnmapped = Object.entries(unmappedCounts).map(([k, v]) => k + '=' + v).join(',');
            if (this.host && this.host.logger && typeof this.host.logger.log === 'function') {
                this.host.logger.log(\`[wa-scrm-deep-sync] rounds=\${rounds} initial=\${initialCount} final=\${msgs.length} endType=\${lastEndType} cipher=\${cipherBefore}->\${cipherAfter} fpRec=\${fpRecovered}\${rawUnmapped ? ' unmapped=' + rawUnmapped : ''}\${unknownDiag ? ' uDiag=' + unknownDiag : ''}\${lastErr ? ' err=' + lastErr : ''}\`);
            }
            return msgs;`;

function applyDeepHistorySyncPatch(filePath = MESSAGING_TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(DEEP_HIST_MARKER)) return { patched: false, already: true };
  const idx = src.indexOf(DEEP_HIST_ANCHOR);
  assert(idx >= 0, `OpenWA deep history sync anchor missing in ${filePath}. Upstream OpenWA may have changed wwebjs-messaging.js.`);
  src = src.slice(0, idx) + DEEP_HIST_PATCHED + src.slice(idx + DEEP_HIST_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

async function selfTestDeepHistorySync(filePath = MESSAGING_TARGET) {
  const src = fs.readFileSync(filePath, 'utf8');
  assert(src.includes(DEEP_HIST_MARKER), 'deep history sync marker missing after patch');
  const start = src.indexOf('async getChatHistory(');
  assert(start >= 0, 'getChatHistory missing in wwebjs-messaging.js');
  const blockStart = src.indexOf(DEEP_HIST_MARKER, start);
  const blockEnd = src.indexOf('            return msgs;\n        });', blockStart);
  assert(blockStart > start && blockEnd > blockStart, 'patched deep history sync block bounds missing');
  const body = src.slice(blockStart, blockEnd + '            return msgs;'.length);
  const runner = new Function('chat', 'chatId', 'safeLimit', 'signal', `return (async function () {\n${body}\n}).call(this);`);

  const prevPoll = process.env.WA_SCRM_DEEP_POLL_MS;
  const prevWait = process.env.WA_SCRM_DEEP_WAIT_MS;
  const prevProbe = process.env.WA_SCRM_DEEP_PROBE_WAIT_MS;
  const prevCipherWait = process.env.WA_SCRM_DEEP_CIPHER_WAIT_MS;
  const prevSettle = process.env.WA_SCRM_DEEP_SETTLE_MS;
  process.env.WA_SCRM_DEEP_POLL_MS = '10';
  process.env.WA_SCRM_DEEP_WAIT_MS = '80';
  process.env.WA_SCRM_DEEP_PROBE_WAIT_MS = '40';
  process.env.WA_SCRM_DEEP_CIPHER_WAIT_MS = '80';
  process.env.WA_SCRM_DEEP_SETTLE_MS = '0';
  try {
    // Case 1: safeLimit <= 100 never touches pupPage or peer data sync
    let evals = 0;
    const ctxFast = {
      host: { logger: { log() {} } },
      client: () => ({ pupPage: { evaluate: async () => { evals += 1; return null; } } }),
    };
    const fastChat = { id: { _serialized: '1@lid' }, fetchMessages: async () => [{ timestamp: 200 }] };
    const rFast = await runner.call(ctxFast, fastChat, '1@lid', 50, undefined);
    assert.equal(rFast.length, 1);
    assert.equal(evals, 0, 'normal history fetch <= 100 must skip phone sync');

    // Case 2: safeLimit = 2000 with endType 0 -> 2 -> 1 pulls two on-demand batches from phone
    let phoneReqs = 0;
    let storedMsgs = [{ timestamp: 300 }, { timestamp: 400 }];
    const fakeChatObj = {
      id: { _serialized: '2@lid' },
      endOfHistoryTransferType: 0,
      msgs: { msgLoadState: { noEarlierMsgs: true } },
    };
    const fakeWin = {
      require(name) {
        if (name === 'WAWebWidFactory') return { createWid: id => id };
        if (name === 'WAWebCollections') return { Chat: { get: () => fakeChatObj, find: async () => fakeChatObj } };
        if (name === 'WAWebSendNonMessageDataRequest') {
          return {
            sendPeerDataOperationRequest: async (op, payload) => {
              assert.equal(op, 3);
              assert.equal(payload.chatId, fakeChatObj.id);
              phoneReqs += 1;
              if (phoneReqs === 1) {
                storedMsgs = [{ timestamp: 200 }, ...storedMsgs];
                fakeChatObj.endOfHistoryTransferType = 2;
              } else if (phoneReqs === 2) {
                storedMsgs = [{ timestamp: 100 }, ...storedMsgs];
                fakeChatObj.endOfHistoryTransferType = 1;
              }
            },
          };
        }
        return undefined;
      },
    };
    const ctxDeep = {
      host: { logger: { log() {} } },
      client: () => ({
        pupPage: {
          evaluate: async (fn, ...args) => {
            const prevWin = globalThis.window;
            globalThis.window = fakeWin;
            try { return await fn(...args); } finally { globalThis.window = prevWin; }
          },
        },
      }),
    };
    const deepChat = { id: { _serialized: '2@lid' }, fetchMessages: async () => storedMsgs.slice() };
    const rDeep = await runner.call(ctxDeep, deepChat, '2@lid', 2000, undefined);
    assert.equal(phoneReqs, 2, 'must continue on-demand sync across endType 0 and 2 until 1');
    assert.equal(rDeep.length, 4);
    assert.equal(rDeep[0].timestamp, 100);
    assert.equal(fakeChatObj.msgs.msgLoadState.noEarlierMsgs, false);

    // Case 3: endType = 1 skips immediately with 0 phone requests
    let doneReqs = 0;
    const doneChatObj = { id: { _serialized: '3@lid' }, endOfHistoryTransferType: 1, msgs: { msgLoadState: { noEarlierMsgs: true } } };
    const doneWin = {
      require(name) {
        if (name === 'WAWebWidFactory') return { createWid: id => id };
        if (name === 'WAWebCollections') return { Chat: { get: () => doneChatObj, find: async () => doneChatObj } };
        if (name === 'WAWebSendNonMessageDataRequest') return { sendPeerDataOperationRequest: async () => { doneReqs += 1; } };
        return undefined;
      },
    };
    const ctxDone = {
      host: { logger: { log() {} } },
      client: () => ({
        pupPage: {
          evaluate: async (fn, ...args) => {
            const prevWin = globalThis.window;
            globalThis.window = doneWin;
            try { return await fn(...args); } finally { globalThis.window = prevWin; }
          },
        },
      }),
    };
    const rDone = await runner.call(ctxDone, { id: { _serialized: '3@lid' }, fetchMessages: async () => [{ timestamp: 500 }] }, '3@lid', 2000, undefined);
    assert.equal(rDone.length, 1);
    assert.equal(doneReqs, 0, 'endType=1 must not send peer data requests');

    // Case 4: historical ciphertext placeholder triggers handlePlaceholderMsgsSeen and recovers decrypted message
    let resendCalls = 0;
    const cipherModel = { id: { _serialized: 'false_4@lid_CIPH1' }, type: 'ciphertext', subtype: '', timestamp: 100 };
    let cipherMsgs = [cipherModel, { id: { _serialized: 'true_4@lid_OK2' }, type: 'chat', timestamp: 200 }];
    const cipherChatObj = { id: { _serialized: '4@lid' }, endOfHistoryTransferType: 1, msgs: { msgLoadState: { noEarlierMsgs: true } } };
    const cipherWin = {
      require(name) {
        if (name === 'WAWebWidFactory') return { createWid: id => id };
        if (name === 'WAWebCollections') {
          return {
            Chat: { get: () => cipherChatObj, find: async () => cipherChatObj },
            Msg: { get: id => (id === 'false_4@lid_CIPH1' ? cipherModel : null) },
          };
        }
        if (name === 'WAWebNonMessageDataRequestPlaceholderMessageResendUtils') {
          return {
            handlePlaceholderMsgsSeen: async (models, seen) => {
              assert.equal(seen, true);
              assert.equal(models.length, 1);
              resendCalls += 1;
              cipherModel.type = 'chat';
              cipherMsgs = [{ id: { _serialized: 'false_4@lid_CIPH1' }, type: 'chat', body: 'Recovered ad msg', timestamp: 100 }, cipherMsgs[1]];
            },
          };
        }
        return undefined;
      },
    };
    const ctxCipher = {
      host: { logger: { log() {} } },
      client: () => ({
        pupPage: {
          evaluate: async (fn, ...args) => {
            const prevWin = globalThis.window;
            globalThis.window = cipherWin;
            try { return await fn(...args); } finally { globalThis.window = prevWin; }
          },
        },
      }),
    };
    const rCipher = await runner.call(ctxCipher, { id: { _serialized: '4@lid' }, fetchMessages: async () => cipherMsgs.slice() }, '4@lid', 2000, undefined);
    assert.equal(resendCalls, 1, 'historical ciphertext placeholder must request resend from primary phone');
    assert.equal(rCipher[0].type, 'chat');
    assert.equal(rCipher[0].body, 'Recovered ad msg');
  } finally {
    if (prevPoll === undefined) delete process.env.WA_SCRM_DEEP_POLL_MS; else process.env.WA_SCRM_DEEP_POLL_MS = prevPoll;
    if (prevWait === undefined) delete process.env.WA_SCRM_DEEP_WAIT_MS; else process.env.WA_SCRM_DEEP_WAIT_MS = prevWait;
    if (prevProbe === undefined) delete process.env.WA_SCRM_DEEP_PROBE_WAIT_MS; else process.env.WA_SCRM_DEEP_PROBE_WAIT_MS = prevProbe;
    if (prevCipherWait === undefined) delete process.env.WA_SCRM_DEEP_CIPHER_WAIT_MS; else process.env.WA_SCRM_DEEP_CIPHER_WAIT_MS = prevCipherWait;
    if (prevSettle === undefined) delete process.env.WA_SCRM_DEEP_SETTLE_MS; else process.env.WA_SCRM_DEEP_SETTLE_MS = prevSettle;
  }
}

const HD_META_ANCHOR = `        msg.isEphemeral = message.isEphemeral;
        msg.isStatusV3 = message.isStatusV3;`;

const HD_META_PATCHED = `        msg.isEphemeral = message.isEphemeral;
        msg.isStatusV3 = message.isStatusV3;
        ${HD_META_MARKER}
        try {
            const rawAssoc = msg.associationType ?? message.associationType ?? message.__x_associationType;
            if (rawAssoc != null) msg.associationType = rawAssoc;
            const rawViewMode = msg.viewMode ?? message.viewMode ?? message.__x_viewMode;
            if (rawViewMode != null) msg.viewMode = rawViewMode;
            const rawKind = msg.kind ?? message.kind ?? message.__x_kind;
            if (rawKind != null) msg.kind = rawKind;
            const rawParent = msg.parentMsgKey ?? message.parentMsgKey ?? message.__x_parentMsgKey;
            if (rawParent != null) {
                msg.parentMsgKey = typeof rawParent === 'string'
                    ? rawParent
                    : (rawParent._serialized || rawParent.$1 || (typeof rawParent.toString === 'function' ? rawParent.toString() : undefined));
            }
        } catch {}`;

function applyHdMetaPatch(filePath = UTILS_TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(HD_META_MARKER)) return { patched: false, already: true };
  const idx = src.indexOf(HD_META_ANCHOR);
  assert(idx >= 0, `OpenWA HD metadata anchor missing in ${filePath}. Upstream whatsapp-web.js may have changed Utils.js.`);
  src = src.slice(0, idx) + HD_META_PATCHED + src.slice(idx + HD_META_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

function selfTestHdMeta(filePath = UTILS_TARGET) {
  const src = fs.readFileSync(filePath, 'utf8');
  assert(src.includes(HD_META_MARKER), 'HD metadata marker missing after patch');
  const start = src.indexOf('window.WWebJS.getMessageModel = (message) => {');
  assert(start >= 0, 'window.WWebJS.getMessageModel missing');
  const end = src.indexOf('    };\n', start);
  assert(end > start, 'window.WWebJS.getMessageModel closing brace missing');
  const snippet = src.slice(start, end + 7);
  const win = {
    WWebJS: {},
    require(name) {
      if (name === 'WALinkify') return { findLinks: () => [] };
      return undefined;
    },
  };
  new Function('window', snippet)(win);

  const hdChild = win.WWebJS.getMessageModel({
    id: { _serialized: 'true_1@lid_HD1', remote: { _serialized: '1@lid' } },
    type: 'image',
    body: '',
    isEphemeral: false,
    isStatusV3: false,
    associationType: 'HD_IMAGE_DUAL_UPLOAD',
    viewMode: 'HIDDEN',
    kind: 'associatedImage',
    parentMsgKey: { _serialized: 'true_1@lid_PARENT1' },
    serialize() {
      return { id: { _serialized: 'true_1@lid_HD1', remote: { _serialized: '1@lid' } }, type: 'image', body: '' };
    },
  });
  assert.equal(hdChild.associationType, 'HD_IMAGE_DUAL_UPLOAD');
  assert.equal(hdChild.viewMode, 'HIDDEN');
  assert.equal(hdChild.kind, 'associatedImage');
  assert.equal(hdChild.parentMsgKey, 'true_1@lid_PARENT1');

  const hdDollarKey = win.WWebJS.getMessageModel({
    id: { $1: 'true_1@lid_HD2', remote: { $1: '1@lid' } },
    type: 'video',
    body: '',
    __x_associationType: 'HD_VIDEO_DUAL_UPLOAD',
    __x_viewMode: 'HIDDEN',
    __x_parentMsgKey: { $1: 'true_1@lid_PARENT2' },
    serialize() {
      return { id: { $1: 'true_1@lid_HD2', remote: { $1: '1@lid' } }, type: 'video', body: '' };
    },
  });
  assert.equal(hdDollarKey.associationType, 'HD_VIDEO_DUAL_UPLOAD');
  assert.equal(hdDollarKey.viewMode, 'HIDDEN');
  assert.equal(hdDollarKey.parentMsgKey, 'true_1@lid_PARENT2');

  const plain = win.WWebJS.getMessageModel({
    id: { _serialized: 'true_1@lid_PLAIN', remote: { _serialized: '1@lid' } },
    type: 'image',
    body: '',
    serialize() {
      return { id: { _serialized: 'true_1@lid_PLAIN', remote: { _serialized: '1@lid' } }, type: 'image', body: '' };
    },
  });
  assert.equal(plain.associationType, undefined);
  assert.equal(plain.viewMode, undefined);
  assert.equal(plain.parentMsgKey, undefined);
}

const HD_FILTER_ANCHOR = `function isNotice(msg, logger) {
    if (!NOTICE_TYPES.has(msg.type))
        return false;`;

const HD_FILTER_PATCHED = `${HD_FILTER_MARKER}
const HD_DUAL_UPLOAD_TYPES = new Set([
    'HD_IMAGE_DUAL_UPLOAD',
    'HD_VIDEO_DUAL_UPLOAD',
    'HEVC_VIDEO_DUAL_UPLOAD',
    'AV1_VIDEO_DUAL_UPLOAD',
    'STREAMED_HD_VIDEO_DUAL_UPLOAD',
    'ORIGINAL_VIDEO_DUAL_UPLOAD',
    'ORIGINAL_IMAGE_DUAL_UPLOAD',
    'STREAMED_HEVC_VIDEO_DUAL_UPLOAD',
    '5', '10', '19', '21', '22', '23', '24', '25',
]);
function isHiddenDualUploadCopy(msg) {
    try {
        const raw = msg && typeof msg._data === 'object' && msg._data ? msg._data : null;
        if (!raw)
            return false;
        const assoc = raw.associationType != null ? String(raw.associationType).trim().toUpperCase() : '';
        const viewMode = raw.viewMode != null ? String(raw.viewMode).trim().toUpperCase() : '';
        if (assoc && (HD_DUAL_UPLOAD_TYPES.has(assoc) || assoc.endsWith('_DUAL_UPLOAD'))) {
            return true;
        }
        if (viewMode === 'HIDDEN' && assoc !== 'MEDIA_ALBUM' && assoc !== 'MEDIA_POLL') {
            const msgType = String((msg && msg.type) || raw.type || '').toLowerCase();
            const rawKind = String(raw.kind || '').toLowerCase();
            if (raw.parentMsgKey || rawKind === 'associatedimage' || rawKind === 'associatedvideo' || msgType === 'image' || msgType === 'video') {
                return true;
            }
        }
        return false;
    }
    catch {
        return false;
    }
}
function isNotice(msg, logger) {
    if (isHiddenDualUploadCopy(msg)) {
        const raw = msg && typeof msg._data === 'object' && msg._data ? msg._data : {};
        const msgId = (0, whatsapp_web_js_types_1.readWid)(msg && msg.id);
        const assoc = raw.associationType != null ? String(raw.associationType) : '-';
        const viewMode = raw.viewMode != null ? String(raw.viewMode) : '-';
        const parentKey = raw.parentMsgKey != null ? String(raw.parentMsgKey) : '-';
        logger?.log?.(\`[wa-scrm-hd-drop] id=\${msgId || '-'} assoc=\${assoc} viewMode=\${viewMode} parent=\${parentKey}\`);
        return true;
    }
    if (!NOTICE_TYPES.has(msg.type))
        return false;`;

function applyHdDualUploadFilterPatch(filePath = EVENTS_TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(HD_FILTER_MARKER)) return { patched: false, already: true };
  const idx = src.indexOf(HD_FILTER_ANCHOR);
  assert(idx >= 0, `OpenWA HD dual-upload filter anchor missing in ${filePath}. Upstream OpenWA may have changed wwebjs-message-events.js.`);
  src = src.slice(0, idx) + HD_FILTER_PATCHED + src.slice(idx + HD_FILTER_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

function selfTestHdDualUploadFilter(filePath = EVENTS_TARGET) {
  const src = fs.readFileSync(filePath, 'utf8');
  assert(src.includes(HD_FILTER_MARKER), 'HD dual-upload filter marker missing after patch');
  const start = src.indexOf(HD_FILTER_MARKER);
  const end = src.indexOf('\nfunction isUnlistedContentless(', start);
  assert(start >= 0 && end > start, 'patched isNotice block bounds missing in wwebjs-message-events.js');
  const block = src.slice(start, end);
  const fn = new Function('NOTICE_TYPES', 'whatsapp_web_js_types_1', `${block}\nreturn { isNotice, isHiddenDualUploadCopy };`);
  const { isNotice } = fn(
    new Set(['e2e_notification', 'gp2', 'album', 'protocol']),
    { readWid: id => (typeof id === 'string' ? id : (id && (id._serialized || id.$1)) || '') }
  );
  const logs = [];
  const logger = { log: m => logs.push(m), debug() {} };

  // Must DROP all dual-upload HD children (string enums, proto numeric ids, future *_DUAL_UPLOAD, hidden associated media)
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD1' }, type: 'image', _data: { associationType: 'HD_IMAGE_DUAL_UPLOAD', viewMode: 'HIDDEN', parentMsgKey: 'true_1@lid_P1' } }, logger), true);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD2' }, type: 'video', _data: { associationType: 'HD_VIDEO_DUAL_UPLOAD', viewMode: 'HIDDEN', parentMsgKey: 'true_1@lid_P2' } }, logger), true);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD3' }, type: 'image', _data: { associationType: 10, parentMsgKey: 'true_1@lid_P3' } }, logger), true);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD4' }, type: 'video', _data: { associationType: 5, parentMsgKey: 'true_1@lid_P4' } }, logger), true);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD5' }, type: 'image', _data: { associationType: 'ULTRA_HD_IMAGE_DUAL_UPLOAD' } }, logger), true);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD6' }, type: 'image', _data: { viewMode: 'HIDDEN', kind: 'associatedImage', parentMsgKey: 'true_1@lid_P6' } }, logger), true);
  // Safe when logger is undefined (e.g. wwebjs-chats.js lastMessage)
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_HD7' }, type: 'image', _data: { associationType: 'HD_IMAGE_DUAL_UPLOAD' } }), true);
  assert.ok(logs.some(l => l.includes('[wa-scrm-hd-drop]') && l.includes('HD_IMAGE_DUAL_UPLOAD')));

  // Must KEEP standard HD parent, MEDIA_ALBUM photos, MEDIA_POLL photos, and ordinary messages
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_P1' }, type: 'image', _data: { viewMode: 'VISIBLE' } }, logger), false);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_ALB1' }, type: 'image', _data: { associationType: 'MEDIA_ALBUM', viewMode: 'MEDIA_ALBUM', parentMsgKey: 'true_1@lid_ALB_PARENT' } }, logger), false);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_ALB2' }, type: 'image', _data: { associationType: 1, viewMode: 'MEDIA_ALBUM', parentMsgKey: 'true_1@lid_ALB_PARENT' } }, logger), false);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_POLL1' }, type: 'image', _data: { associationType: 'MEDIA_POLL', viewMode: 'POLL_MEDIA' } }, logger), false);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_TXT1' }, type: 'chat', _data: {} }, logger), false);
  assert.equal(isNotice({ id: { _serialized: 'true_1@lid_DOC1' }, type: 'document', _data: { viewMode: 'VISIBLE' } }, logger), false);
  // Original notice types stay dropped
  assert.equal(isNotice({ id: { _serialized: 'false_1@lid_N1' }, type: 'e2e_notification', _data: {} }, logger), true);
}

const FWD_OWN_FILTER_ANCHOR = `        return (await chat?.fetchMessages({ fromMe: true })) ?? [];
    }
    async reactToMessage(`;

const FWD_OWN_FILTER_PATCHED = `        ${FWD_OWN_FILTER_MARKER}
        const own = (await chat?.fetchMessages({ fromMe: true })) ?? [];
        return own.filter(m => !(0, wwebjs_message_events_1.isNotice)(m, this.host.logger));
    }
    async reactToMessage(`;

function applyLoadedOwnMessagesFilterPatch(filePath = MESSAGING_TARGET) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (src.includes(FWD_OWN_FILTER_MARKER)) return { patched: false, already: true };
  const idx = src.indexOf(FWD_OWN_FILTER_ANCHOR);
  assert(idx >= 0, `OpenWA loadedOwnMessages filter anchor missing in ${filePath}. Upstream OpenWA may have changed wwebjs-messaging.js.`);
  src = src.slice(0, idx) + FWD_OWN_FILTER_PATCHED + src.slice(idx + FWD_OWN_FILTER_ANCHOR.length);
  fs.writeFileSync(filePath, src, 'utf8');
  return { patched: true, already: false };
}

async function selfTestLoadedOwnMessagesFilter(filePath = MESSAGING_TARGET) {
  const src = fs.readFileSync(filePath, 'utf8');
  assert(src.includes(FWD_OWN_FILTER_MARKER), 'loadedOwnMessages filter marker missing after patch');
  const start = src.indexOf('async loadedOwnMessages(chatId) {');
  const end = src.indexOf('\n    async reactToMessage(', start);
  assert(start >= 0 && end > start, 'loadedOwnMessages bounds missing in wwebjs-messaging.js');
  const methodSrc = src.slice(start, end);
  const cls = new Function('wwebjs_chats_1', 'wwebjs_message_events_1', `return class { ${methodSrc} };`)(
    { recoverGroupChatById: () => null },
    { isNotice: m => Boolean(m && m._data && m._data.associationType === 'HD_IMAGE_DUAL_UPLOAD') }
  );
  const inst = new cls();
  inst.host = { logger: { log() {} } };
  inst.client = () => ({
    getChatById: async () => ({
      fetchMessages: async () => [
        { id: { _serialized: 'true_1@lid_PARENT' }, type: 'image', _data: { viewMode: 'VISIBLE' } },
        { id: { _serialized: 'true_1@lid_HDCHILD' }, type: 'image', _data: { associationType: 'HD_IMAGE_DUAL_UPLOAD', viewMode: 'HIDDEN' } },
      ],
    }),
  });
  const own = await inst.loadedOwnMessages('1@lid');
  assert.equal(own.length, 1, 'loadedOwnMessages must filter out hidden HD child copy');
  assert.equal(own[0].id._serialized, 'true_1@lid_PARENT');
}

if (require.main === module) {
  (async () => {
    const res = applyPatch(TARGET);
    selfTest(TARGET);
    const fwd = applyForwardPatch(UTILS_TARGET);
    await selfTestForward(UTILS_TARGET);
    const hdMeta = applyHdMetaPatch(UTILS_TARGET);
    selfTestHdMeta(UTILS_TARGET);
    const hdFilter = applyHdDualUploadFilterPatch(EVENTS_TARGET);
    selfTestHdDualUploadFilter(EVENTS_TARGET);
    const deep = applyDeepHistorySyncPatch(MESSAGING_TARGET);
    await selfTestDeepHistorySync(MESSAGING_TARGET);
    const ownFilter = applyLoadedOwnMessagesFilterPatch(MESSAGING_TARGET);
    await selfTestLoadedOwnMessagesFilter(MESSAGING_TARGET);
    console.log(
      `openwa-ctwa-patch ok patched=${res.patched ? 1 : 0} already=${res.already ? 1 : 0}`
      + ` fwdPatched=${fwd.patched ? 1 : 0} fwdAlready=${fwd.already ? 1 : 0}`
      + ` hdMetaPatched=${hdMeta.patched ? 1 : 0} hdMetaAlready=${hdMeta.already ? 1 : 0}`
      + ` hdFilterPatched=${hdFilter.patched ? 1 : 0} hdFilterAlready=${hdFilter.already ? 1 : 0}`
      + ` deepPatched=${deep.patched ? 1 : 0} deepAlready=${deep.already ? 1 : 0}`
      + ` ownFilterPatched=${ownFilter.patched ? 1 : 0} ownFilterAlready=${ownFilter.already ? 1 : 0}`
    );
  })().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  applyPatch,
  selfTest,
  applyForwardPatch,
  selfTestForward,
  applyHdMetaPatch,
  selfTestHdMeta,
  applyHdDualUploadFilterPatch,
  selfTestHdDualUploadFilter,
  applyDeepHistorySyncPatch,
  selfTestDeepHistorySync,
  applyLoadedOwnMessagesFilterPatch,
  selfTestLoadedOwnMessagesFilter,
  MARKER,
  FWD_MARKER,
  DEEP_HIST_MARKER,
  HD_META_MARKER,
  HD_FILTER_MARKER,
  FWD_OWN_FILTER_MARKER,
};
