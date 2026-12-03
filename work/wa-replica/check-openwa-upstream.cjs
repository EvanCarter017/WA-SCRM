'use strict';
// OpenWA upstream release & patch-compatibility monitor.
// Used both by the supervisor master page (GET /api/auth/openwa-monitor) and as a standalone CLI / cron script:
//   node work/wa-replica/check-openwa-upstream.cjs [--refresh] [--json] [--exit-on-update]
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MANIFEST_PATH = path.resolve(__dirname, '../../deploy/openwa-ctwa/patch-manifest.json');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const FALLBACK_MANIFEST = {
  repo: 'rmyndharis/OpenWA',
  pinnedVersion: '0.35.0',
  pinnedTag: 'v0.35.0',
  baseImage: 'ghcr.io/rmyndharis/openwa:0.35.0@sha256:9fd6fa75f4ab615ad7860416918bb2a7fc1449c2306154cefa229528b637346e',
  patchedImage: 'wa-scrm-openwa:0.35.0-ctwa',
  patchVersion: 'ctwa-referral-v3',
  patchSummary: 'Passthrough WhatsApp Web ctwaContext / entryPointConversionSource/App as message.adReferral, lazy-load forwarding module, and trigger on-demand primary-phone history sync during deep backfill.',
  patchCapabilities: ['ctwa-ad-referral', 'forward-lazy-load', 'deep-history-sync', 'ciphertext-placeholder-resend'],
  patchedDistFiles: ['dist/engine/adapters/message-mapper.js', 'dist/engine/adapters/wwebjs-messaging.js', 'node_modules/whatsapp-web.js/src/util/Injected/Utils.js'],
  watchedSourceFiles: [
    'src/engine/adapters/message-mapper.ts',
    'src/engine/adapters/wwebjs-message-events.ts',
    'src/engine/adapters/wwebjs-messaging.ts',
    'src/modules/session/message-projector.service.ts',
  ],
  watchedV2MiddlewarePatterns: ['webhook', 'ssrf', 'lid', 'session-status', 'session.service'],
};

function readManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (raw && typeof raw === 'object') return { ...FALLBACK_MANIFEST, ...raw };
  } catch {}
  return { ...FALLBACK_MANIFEST };
}

function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(raw || '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' };
}

function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw), b = parseSemver(bRaw);
  if (!a || !b) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] > b[k] ? 1 : -1;
  }
  if (a.pre === b.pre) return 0;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre > b.pre ? 1 : -1;
}

function bumpKind(pinnedRaw, latestRaw) {
  const a = parseSemver(pinnedRaw), b = parseSemver(latestRaw);
  if (!a || !b) return 'unknown';
  const cmp = compareSemver(latestRaw, pinnedRaw);
  if (cmp === 0) return 'same';
  if (cmp < 0) return 'older';
  if (b.major > a.major) return 'major';
  if (b.minor > a.minor) return 'minor';
  return 'patch';
}

function matchesV2MiddlewareFile(filename, patterns) {
  const lower = String(filename || '').toLowerCase();
  if (!lower.startsWith('src/') || /\.(spec|test)\.[a-z]+$/.test(lower)) return false;
  const list = Array.isArray(patterns) && patterns.length ? patterns : FALLBACK_MANIFEST.watchedV2MiddlewarePatterns;
  return list.some(p => {
    const token = String(p || '').toLowerCase().trim();
    if (!token) return false;
    if (token === 'lid') return /(^|[\/._-])lid([\/._-]|$)/.test(lower);
    return lower.includes(token);
  });
}

function buildAiRepatchPrompt({
  manifest,
  latestTag,
  latestUrl,
  bump,
  touchedWatched = [],
  touchedV2Middleware = [],
  breakingSignals = [],
  upstreamSupportsCtwa = false,
  lowMemoryEngineSignal = false,
}) {
  const ver = String(latestTag).replace(/^v/, '');
  const lines = [
    `OpenWA 上游仓库 (${manifest.repo}) 已发布新版本 ${latestTag}（当前锁定基线：${manifest.pinnedTag}，补丁：${manifest.patchVersion}，变更级别：${bump}）。`,
    `Release 链接：${latestUrl || `https://github.com/${manifest.repo}/releases/tag/${latestTag}`}`,
  ];
  if (touchedWatched.length) lines.push(`涉及补丁敏感文件变更：${touchedWatched.join(', ')}`);
  if (touchedV2Middleware.length) lines.push(`涉及 V2 号池中间件敏感文件变更（Webhook / SSRF / LID / Session）：${touchedV2Middleware.join(', ')}`);
  if (breakingSignals.length) lines.push(`Release Notes 架构/破坏性提示：${breakingSignals.join('、')}`);
  if (upstreamSupportsCtwa) {
    lines.push('重要提醒：上游 Release Notes 提及了 CTWA / referral 能力，但 deploy/openwa-ctwa 当前同时承载 4 项能力（CTWA 归因、WAWebForwardMessageFlow 转发懒加载、手机深度历史同步、ciphertext 密文占位重拉与 futureproofBuffer 解包）。严禁直接整包移除 deploy/openwa-ctwa！必须逐项核对上述 4 项能力是否均已原生覆盖；若仅原生覆盖 CTWA，请只精简 CTWA 补丁片段并保留其余补丁。');
  }
  lines.push('请按 WA-SCRM V2 号池中间件规范执行 OpenWA 升级与补丁适配：');
  lines.push(`1. 拉取并核对新版镜像 ghcr.io/rmyndharis/openwa:${ver} 的 digest，检查 dist/engine/adapters/message-mapper.js、wwebjs-messaging.js 与 whatsapp-web.js/src/util/Injected/Utils.js 补丁锚点；同时核查 Webhook 签名头、SSRF_ALLOWED_HOSTS（V2 过渡期兼容 wa-scrm-site-<id>，终态兼容直推 wa-scrm-master）、RESOLVE_LID_TO_PHONE=true 与 session 状态事件是否变化；`);
  lines.push('2. 更新 deploy/openwa-ctwa/patch-openwa-ctwa.cjs、deploy/openwa-ctwa/Dockerfile、deploy/openwa-ctwa/patch-manifest.json 和 deploy/compose.yml；');
  lines.push('3. 运行补丁内置自测及全量 V1 + V2 回归测试（check-openwa-upstream.test.cjs、openwa-dedup.test.cjs、crm-v2.test.cjs、openwa-link.test.cjs、site-api.test.cjs）；');
  lines.push('4. 构建新镜像并按单槽位低峰灰度（--renew-openwa <slot>）：严格跳过处于 warming 养号期或风控中的槽位（如 lijun），必须保留原 Docker Volume 零重扫，确认升级瞬断仅触发 offline 告警而不误报废，并实测 Webhook 入站、@lid 归并、adReferral、转发懒加载与深度历史同步全通过后再分批滚升其余成熟槽位。');
  if (lowMemoryEngineSignal) {
    lines.push('附加评估：本次上游 Release 提及轻量/非 Chromium 协议引擎（如 Baileys / whatsmeow），可同步评估其稳定度，判断能否在 V2 池化中间件中试点低内存引擎以压降现有 Chromium 内存占用。');
  }
  return lines.join('\n');
}

function readCache(cacheFile) {
  if (!cacheFile) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeCache(cacheFile, data) {
  if (!cacheFile) return;
  try {
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, cacheFile);
  } catch {}
}

async function fetchJson(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
}

async function checkOpenwaUpstream({
  manifestPath = DEFAULT_MANIFEST_PATH,
  cacheFile = '',
  force = false,
  token = '',
  openwaImage = '',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const manifest = readManifest(manifestPath);
  const configuredImage = String(openwaImage || manifest.patchedImage || '').trim();
  const isPatchedImage = configuredImage.startsWith('wa-scrm-openwa:');
  const cached = readCache(cacheFile);
  const nowMs = now();
  if (!force && cached && cached.ok && cached.pinnedVersion === manifest.pinnedVersion && cached.patchVersion === manifest.patchVersion && (nowMs - Number(cached.checkedAtMs || 0)) < CACHE_TTL_MS) {
    return { ...cached, configuredImage, isPatchedImage, cached: true };
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'WA-SCRM-OpenWA-Monitor/1.0',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  let relRes;
  try {
    relRes = await fetchJson(fetchImpl, `https://api.github.com/repos/${manifest.repo}/releases?per_page=10`, headers);
  } catch {
    return {
      ok: false,
      error: 'github-unreachable',
      checkedAt: new Date(nowMs).toISOString(),
      checkedAtMs: nowMs,
      repo: manifest.repo,
      pinnedVersion: manifest.pinnedVersion,
      pinnedTag: manifest.pinnedTag,
      patchVersion: manifest.patchVersion,
      patchSummary: manifest.patchSummary,
      configuredImage,
      isPatchedImage,
      stale: cached && cached.ok ? cached : null,
    };
  }

  if (relRes.status === 403 || relRes.status === 429) {
    return {
      ok: false,
      error: 'github-rate-limited',
      checkedAt: new Date(nowMs).toISOString(),
      checkedAtMs: nowMs,
      repo: manifest.repo,
      pinnedVersion: manifest.pinnedVersion,
      pinnedTag: manifest.pinnedTag,
      patchVersion: manifest.patchVersion,
      patchSummary: manifest.patchSummary,
      configuredImage,
      isPatchedImage,
      stale: cached && cached.ok ? cached : null,
    };
  }
  if (relRes.status !== 200 || !Array.isArray(relRes.body)) {
    return {
      ok: false,
      error: 'github-error',
      httpStatus: relRes.status,
      checkedAt: new Date(nowMs).toISOString(),
      checkedAtMs: nowMs,
      repo: manifest.repo,
      pinnedVersion: manifest.pinnedVersion,
      pinnedTag: manifest.pinnedTag,
      patchVersion: manifest.patchVersion,
      patchSummary: manifest.patchSummary,
      configuredImage,
      isPatchedImage,
      stale: cached && cached.ok ? cached : null,
    };
  }

  const published = relRes.body.filter(r => r && !r.draft && typeof r.tag_name === 'string');
  const stable = published.filter(r => !r.prerelease);
  const latest = stable[0] || published[0] || null;
  const latestTag = latest?.tag_name || manifest.pinnedTag;
  const latestVersion = latestTag.replace(/^v/, '');
  const bump = bumpKind(manifest.pinnedVersion, latestVersion);
  const newerReleases = stable.filter(r => compareSemver(r.tag_name, manifest.pinnedVersion) > 0);
  const releasesBehind = newerReleases.length;
  const notesJoined = newerReleases.map(r => `${r.name || ''}\n${r.body || ''}`).join('\n');
  const breakingSignals = [];
  if (bump === 'major') breakingSignals.push('主版本升级 (major)');
  if (/\bbreaking(\s+change)?\b/i.test(notesJoined)) breakingSignals.push('Breaking Change 标记');
  if (/\b(refactor|rewrite|architecture|migration|deprecat)/i.test(notesJoined)) breakingSignals.push('架构/迁移说明');
  if (/\b(whatsapp-web\.js|wwebjs|baileys|whatsmeow|engine)\b/i.test(notesJoined)) breakingSignals.push('底层 WhatsApp 引擎变动');
  if (/\b(ssrf|webhook|resolve_lid|@lid)\b/i.test(notesJoined)) breakingSignals.push('V2 中间件 Webhook / SSRF / LID 变动');
  const lowMemoryEngineSignal = /\b(baileys|whatsmeow|neonize|non-chromium|lightweight\s+engine|protocol\s+engine)\b/i.test(notesJoined);
  if (lowMemoryEngineSignal) breakingSignals.push('低内存非 Chromium 引擎动态');
  const upstreamSupportsCtwa = /\b(ctwa|ctwaContext|adReferral|click[\s-]to[\s-]whatsapp|referral)\b/i.test(notesJoined);

  let touchedWatched = [];
  let touchedV2Middleware = [];
  let compareFilesCount = 0;
  let compareChecked = false;
  if (releasesBehind > 0) {
    try {
      const cmpRes = await fetchJson(
        fetchImpl,
        `https://api.github.com/repos/${manifest.repo}/compare/${encodeURIComponent(manifest.pinnedTag)}...${encodeURIComponent(latestTag)}`,
        headers
      );
      if (cmpRes.status === 200 && Array.isArray(cmpRes.body?.files)) {
        compareChecked = true;
        compareFilesCount = cmpRes.body.files.length;
        const watched = new Set(manifest.watchedSourceFiles || []);
        for (const f of cmpRes.body.files) {
          const name = String(f?.filename || '');
          if (watched.has(name) || name.startsWith('src/engine/adapters/message-mapper')) {
            touchedWatched.push(name);
          } else if (matchesV2MiddlewareFile(name, manifest.watchedV2MiddlewarePatterns)) {
            touchedV2Middleware.push(name);
          }
        }
      }
    } catch {}
  }

  let status = 'up-to-date';
  let severity = 'ok';
  let summary = `当前基线 ${manifest.pinnedTag} 已是最新官方发布版，CTWA 补丁 (${manifest.patchVersion}) 无需迭代。`;
  if (releasesBehind > 0) {
    if (upstreamSupportsCtwa) {
      status = 'upstream-native';
      severity = 'info';
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），且更新日志提及 CTWA / referral；需逐项核对转发懒加载、深度历史同步与密文恢复后再决定精简补丁。`;
    } else if (touchedWatched.length > 0 || touchedV2Middleware.length > 0 || bump === 'major' || breakingSignals.some(s => s.includes('Breaking') || s.includes('架构') || s.includes('V2 中间件'))) {
      status = 'update-needs-repatch';
      severity = 'warn';
      const reasons = [];
      if (touchedWatched.length) reasons.push(`补丁依赖文件改动（${touchedWatched.length} 个）`);
      if (touchedV2Middleware.length) reasons.push(`V2 中间件敏感文件改动（${touchedV2Middleware.length} 个）`);
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），检测到${reasons.length ? reasons.join('、') : '架构/引擎变动'}，升级前需让 AI 适配新一轮补丁并核验 V2 路由与 SSRF。`;
    } else {
      status = 'update-low-risk';
      severity = 'info';
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），${compareChecked ? '对比源码后补丁与 V2 中间件目标文件未改动' : '常规小版本迭代'}，升级风险较低。`;
    }
  }

  const aiPrompt = releasesBehind > 0
    ? buildAiRepatchPrompt({ manifest, latestTag, latestUrl: latest?.html_url || '', bump, touchedWatched, touchedV2Middleware, breakingSignals, upstreamSupportsCtwa, lowMemoryEngineSignal })
    : '';

  const result = {
    ok: true,
    cached: false,
    checkedAt: new Date(nowMs).toISOString(),
    checkedAtMs: nowMs,
    repo: manifest.repo,
    repoUrl: `https://github.com/${manifest.repo}`,
    pinnedVersion: manifest.pinnedVersion,
    pinnedTag: manifest.pinnedTag,
    patchVersion: manifest.patchVersion,
    patchSummary: manifest.patchSummary,
    configuredImage,
    isPatchedImage,
    latestVersion,
    latestTag,
    latestName: String(latest?.name || latestTag).slice(0, 120),
    latestPublishedAt: latest?.published_at || '',
    latestUrl: latest?.html_url || `https://github.com/${manifest.repo}/releases`,
    latestNotes: String(latest?.body || '').trim().slice(0, 800),
    bump,
    releasesBehind,
    compareChecked,
    compareFilesCount,
    touchedWatched,
    touchedV2Middleware,
    breakingSignals,
    upstreamSupportsCtwa,
    lowMemoryEngineSignal,
    status,
    severity,
    summary,
    aiPrompt,
  };
  writeCache(cacheFile, result);
  return result;
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const force = args.has('--refresh') || args.has('-r');
  const asJson = args.has('--json');
  const exitOnUpdate = args.has('--exit-on-update');
  const cacheFile = process.env.WA_SCRM_DATA_DIR ? path.join(process.env.WA_SCRM_DATA_DIR, 'openwa-upstream-cache.json') : '';
  checkOpenwaUpstream({
    cacheFile,
    force,
    token: process.env.WA_SCRM_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '',
    openwaImage: process.env.WA_SCRM_OPENWA_IMAGE || '',
  }).then(result => {
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!result.ok) {
      console.error(`[OpenWA Monitor] 检查失败: ${result.error} (当前锁定 ${result.pinnedTag}, 补丁 ${result.patchVersion})`);
    } else {
      console.log(`[OpenWA Monitor] 状态: ${result.status} | 锁定: ${result.pinnedTag} (${result.patchVersion}) | 最新: ${result.latestTag}`);
      console.log(`摘要: ${result.summary}`);
      if (result.touchedWatched.length) console.log(`变动敏感文件: ${result.touchedWatched.join(', ')}`);
      if (result.touchedV2Middleware?.length) console.log(`变动 V2 中间件敏感文件: ${result.touchedV2Middleware.join(', ')}`);
      if (result.aiPrompt) console.log(`\n--- 可直接发给 AI 的补丁更新提示词 ---\n${result.aiPrompt}`);
    }
    if (!result.ok) process.exit(1);
    if (exitOnUpdate && result.releasesBehind > 0) process.exit(2);
  }).catch(err => {
    console.error('[OpenWA Monitor] error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = { readManifest, parseSemver, compareSemver, bumpKind, checkOpenwaUpstream };
