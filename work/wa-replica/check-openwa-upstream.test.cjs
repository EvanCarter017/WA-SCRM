'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkOpenwaUpstream, compareSemver, bumpKind, readManifest } = require('./check-openwa-upstream.cjs');
const { applyPatch, selfTest, applyForwardPatch, selfTestForward, applyDeepHistorySyncPatch, selfTestDeepHistorySync } = require('../../deploy/openwa-ctwa/patch-openwa-ctwa.cjs');

test('semver comparison and bump classification handle v-prefixes and prereleases', () => {
  assert.equal(compareSemver('v0.31.0', '0.31.0'), 0);
  assert.equal(compareSemver('v0.32.0', 'v0.31.0'), 1);
  assert.equal(compareSemver('v0.31.0-rc.1', 'v0.31.0'), -1);
  assert.equal(bumpKind('0.31.0', '0.31.0'), 'same');
  assert.equal(bumpKind('0.31.0', '0.31.2'), 'patch');
  assert.equal(bumpKind('0.31.0', '0.32.0'), 'minor');
  assert.equal(bumpKind('0.31.0', '1.0.0'), 'major');
});

test('OpenWA upstream monitor reports up-to-date and caches result within TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-openwa-mon-'));
  const cacheFile = path.join(dir, 'cache.json');
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return {
      status: 200,
      json: async () => [{ tag_name: 'v0.35.0', name: 'OpenWA v0.35.0', draft: false, prerelease: false, published_at: '2026-12-03T13:03:15Z', html_url: 'https://github.com/rmyndharis/OpenWA/releases/tag/v0.35.0', body: 'Bug fixes' }],
    };
  };
  let clock = 1_700_000_000_000;
  const r1 = await checkOpenwaUpstream({ cacheFile, fetchImpl: fakeFetch, now: () => clock });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'up-to-date');
  assert.equal(r1.releasesBehind, 0);
  assert.equal(r1.cached, false);
  assert.equal(calls, 1);

  clock += 1000;
  const r2 = await checkOpenwaUpstream({ cacheFile, fetchImpl: fakeFetch, now: () => clock });
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);

  const r3 = await checkOpenwaUpstream({ cacheFile, force: true, fetchImpl: fakeFetch, now: () => clock });
  assert.equal(r3.cached, false);
  assert.equal(calls, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('OpenWA upstream monitor flags watched-file conflict and generates AI repatch prompt', async () => {
  const fakeFetch = async url => {
    if (url.includes('/releases')) {
      return {
        status: 200,
        json: async () => [
          { tag_name: 'v0.36.0', name: 'OpenWA v0.36.0', draft: false, prerelease: false, published_at: '2026-12-15T00:00:00Z', html_url: 'https://github.com/rmyndharis/OpenWA/releases/tag/v0.36.0', body: 'BREAKING: Refactor wwebjs message adapter' },
          { tag_name: 'v0.35.0', name: 'OpenWA v0.35.0', draft: false, prerelease: false, published_at: '2026-12-03T13:03:15Z', html_url: 'https://github.com/rmyndharis/OpenWA/releases/tag/v0.35.0', body: 'Prev' },
        ],
      };
    }
    return {
      status: 200,
      json: async () => ({
        files: [
          { filename: 'src/engine/adapters/message-mapper.ts' },
          { filename: 'README.md' },
        ],
      }),
    };
  };
  const r = await checkOpenwaUpstream({ fetchImpl: fakeFetch });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'update-needs-repatch');
  assert.equal(r.releasesBehind, 1);
  assert.deepEqual(r.touchedWatched, ['src/engine/adapters/message-mapper.ts']);
  assert.match(r.aiPrompt, /v0\.36\.0/);
  assert.match(r.aiPrompt, /message-mapper\.ts/);
});

test('OpenWA upstream monitor recognizes upstream native CTWA support and graceful offline errors', async () => {
  const nativeFetch = async url => {
    if (url.includes('/releases')) {
      return {
        status: 200,
        json: async () => [{ tag_name: 'v0.36.0', name: 'v0.36.0', draft: false, prerelease: false, body: 'Added native ctwaContext referral metadata to webhook messages.' }],
      };
    }
    return { status: 200, json: async () => ({ files: [] }) };
  };
  const r = await checkOpenwaUpstream({ fetchImpl: nativeFetch });
  assert.equal(r.status, 'upstream-native');
  assert.equal(r.upstreamSupportsCtwa, true);
  // Prompt must warn NOT to blindly delete deploy/openwa-ctwa (must verify forward lazy-load, deep sync, ciphertext resend too!)
  assert.match(r.aiPrompt, /严禁直接整包移除/);
  assert.match(r.aiPrompt, /crm-v2\.test\.cjs/);
  assert.match(r.aiPrompt, /SSRF_ALLOWED_HOSTS/);
  assert.match(r.aiPrompt, /lijun/);

  const down = await checkOpenwaUpstream({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(down.ok, false);
  assert.equal(down.error, 'github-unreachable');
});

test('OpenWA upstream monitor flags V2 middleware files (SSRF/Webhook/LID) and low-memory engine signals', async () => {
  const v2Fetch = async url => {
    if (url.includes('/releases')) {
      return {
        status: 200,
        json: async () => [
          { tag_name: 'v0.36.1', name: 'OpenWA v0.36.1', draft: false, prerelease: false, body: 'Experimental whatsmeow protocol engine and updated webhook SSRF check' },
        ],
      };
    }
    return {
      status: 200,
      json: async () => ({
        files: [
          { filename: 'src/modules/webhook/ssrf-guard.ts' },
          { filename: 'src/engine/adapters/lid-resolver.ts' },
          { filename: 'src/modules/webhook/ssrf-guard.spec.ts' },
        ],
      }),
    };
  };
  const r = await checkOpenwaUpstream({ fetchImpl: v2Fetch });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'update-needs-repatch');
  assert.deepEqual(r.touchedWatched, []);
  assert.deepEqual(r.touchedV2Middleware, ['src/modules/webhook/ssrf-guard.ts', 'src/engine/adapters/lid-resolver.ts']);
  assert.equal(r.lowMemoryEngineSignal, true);
  assert.match(r.aiPrompt, /SSRF_ALLOWED_HOSTS/);
  assert.match(r.aiPrompt, /warming/);
  assert.match(r.aiPrompt, /低内存引擎/);
});

test('CTWA OpenWA patch script patches a message-mapper fixture cleanly and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ctwa-patch-'));
  const fixture = path.join(dir, 'message-mapper.js');
  fs.writeFileSync(fixture, `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildIncomingMessageBase = buildIncomingMessageBase;
function buildIncomingMessageBase(msg) {
    const incoming = {
        id: msg.id && msg.id._serialized ? msg.id._serialized : '',
        from: msg.from,
        to: msg.to,
        body: msg.body || '',
        type: msg.type === 'chat' ? 'text' : 'unknown',
        timestamp: msg.timestamp,
        fromMe: msg.fromMe,
    };
    return incoming;
}
`);
  const r1 = applyPatch(fixture);
  assert.equal(r1.patched, true);
  selfTest(fixture);
  const r2 = applyPatch(fixture);
  assert.equal(r2.already, true);
  assert.equal(readManifest().patchVersion, 'ctwa-referral-v3');

  const utilsFixture = path.join(dir, 'Utils.js');
  fs.writeFileSync(utilsFixture, `    window.WWebJS.forwardMessage = async (chatId, msgId) => {
        const msg =
            window.require('WAWebCollections').Msg.get(msgId);
        const chat = await window.WWebJS.getChat(chatId, { getAsModel: false });
        return await window.require('WAWebChatForwardMessage').forwardMessages({
            chat: chat,
            msgs: [msg],
            multicast: true,
            includeCaption: true,
            appendedText: undefined,
        });
    };
`);
  assert.equal(applyForwardPatch(utilsFixture).patched, true);
  await selfTestForward(utilsFixture);
  assert.equal(applyForwardPatch(utilsFixture).already, true);

  const msgFixture = path.join(dir, 'wwebjs-messaging.js');
  fs.writeFileSync(msgFixture, `class X {
    async getChatHistory(chatId, limit = 50, includeMedia = false, mediaMaxBytes, signal) {
        const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : 50;
        let chatWid;
        const messages = await this.withPage('getChatHistory', async () => {
            const chat = await this.client().getChatById(chatId);
            if (!chat) return [];
            chatWid = (0, whatsapp_web_js_types_1.readWid)(chat.id);
            return chat.fetchMessages({ limit: safeLimit });
        });
        return messages;
    }
}
`);
  assert.equal(applyDeepHistorySyncPatch(msgFixture).patched, true);
  await selfTestDeepHistorySync(msgFixture);
  assert.equal(applyDeepHistorySyncPatch(msgFixture).already, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
