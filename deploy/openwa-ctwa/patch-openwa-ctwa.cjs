'use strict';
// Thin, fail-fast build-time patch for OpenWA (message-mapper.js).
// Exposes WhatsApp Web's CTWA ad referral context (Facebook / Instagram ad card) as `incoming.adReferral`
// on both realtime webhook events and chat history fetches. Fails the Docker build loudly if upstream
// changes the anchor in message-mapper.js so a broken image can never ship silently.
const fs = require('node:fs');
const assert = require('node:assert/strict');

const TARGET = process.env.OPENWA_MAPPER_PATH || '/app/dist/engine/adapters/message-mapper.js';
const MARKER = '/* WA-SCRM-CTWA-PATCH:v1 */';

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
}

if (require.main === module) {
  const res = applyPatch(TARGET);
  selfTest(TARGET);
  console.log(`openwa-ctwa-patch ok patched=${res.patched ? 1 : 0} already=${res.already ? 1 : 0}`);
}

module.exports = { applyPatch, selfTest, MARKER };
