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
  pinnedVersion: '0.36.0',
  pinnedTag: 'v0.36.0',
  baseImage: 'ghcr.io/rmyndharis/openwa:0.36.0@sha256:95e432943dfcbcfe3bf70cee5089ae49f7db6e98bd0fc01c4818331690eaef7d',
  patchedImage: 'wa-scrm-openwa:0.36.0-ctwa',
  patchVersion: 'ctwa-referral-v4',
  patchSummary: 'Passthrough WhatsApp Web ctwaContext / entryPointConversionSource/App as message.adReferral, lazy-load forwarding module, filter hidden HD dual-upload child copies, and trigger on-demand primary-phone history sync during deep backfill.',
  patchedDistFiles: ['dist/engine/adapters/message-mapper.js', 'dist/engine/adapters/wwebjs-message-events.js', 'dist/engine/adapters/wwebjs-messaging.js', 'node_modules/whatsapp-web.js/src/util/Injected/Utils.js'],
  watchedSourceFiles: [
    'src/engine/adapters/message-mapper.ts',
    'src/engine/adapters/wwebjs-message-events.ts',
    'src/engine/adapters/wwebjs-messaging.ts',
    'src/modules/session/message-projector.service.ts',
  ],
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

function buildAiRepatchPrompt({ manifest, latestTag, latestUrl, bump, touchedWatched, breakingSignals, upstreamSupportsCtwa }) {
  const lines = [
    `OpenWA 上游仓库 (${manifest.repo}) 已发布新版本 ${latestTag}（当前锁定基线：${manifest.pinnedTag}，变更级别：${bump}）。`,
    `Release 链接：${latestUrl || `https://github.com/${manifest.repo}/releases/tag/${latestTag}`}`,
  ];
  if (touchedWatched.length) lines.push(`涉及补丁敏感文件变更：${touchedWatched.join(', ')}`);
  if (breakingSignals.length) lines.push(`Release Notes 架构/破坏性提示：${breakingSignals.join('、')}`);
  if (upstreamSupportsCtwa) {
    lines.push('注意：上游 Release Notes 提及了 CTWA / referral 能力，请先确认新版 OpenWA 是否已原生输出广告归因字段；若已原生支持，请直接移除 deploy/openwa-ctwa 补丁层并切回官方原版镜像。');
  } else {
    lines.push('请执行新一轮 OpenWA CTWA 补丁升级：');
    lines.push(`1. 拉取并检查新版镜像 ghcr.io/rmyndharis/openwa:${String(latestTag).replace(/^v/, '')} 的 digest 与 dist/engine/adapters/message-mapper.js；`);
    lines.push('2. 更新 deploy/openwa-ctwa/patch-openwa-ctwa.cjs、deploy/openwa-ctwa/Dockerfile、deploy/openwa-ctwa/patch-manifest.json 和 deploy/compose.yml；');
    lines.push('3. 运行补丁内置自测、validate-scrm-lifecycle.cjs 与全部自动化测试；');
    lines.push('4. 构建新镜像并按单站点灰度（--renew-openwa <site>）验证无误后全量切换。');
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
  if (/\b(whatsapp-web\.js|wwebjs|baileys|engine)\b/i.test(notesJoined)) breakingSignals.push('底层 WhatsApp 引擎变动');
  const upstreamSupportsCtwa = /\b(ctwa|ctwaContext|adReferral|click[\s-]to[\s-]whatsapp|referral)\b/i.test(notesJoined);

  let touchedWatched = [];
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
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），且更新日志提及 CTWA / referral，可评估切回纯官方镜像。`;
    } else if (touchedWatched.length > 0 || bump === 'major' || breakingSignals.some(s => s.includes('Breaking') || s.includes('架构'))) {
      status = 'update-needs-repatch';
      severity = 'warn';
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），检测到${touchedWatched.length ? `补丁依赖文件改动（${touchedWatched.length} 个）` : '架构/引擎变动'}，升级前需让 AI 适配新一轮补丁。`;
    } else {
      status = 'update-low-risk';
      severity = 'info';
      summary = `发现新版 ${latestTag}（落后 ${releasesBehind} 个版本），${compareChecked ? '对比源码后补丁目标文件未改动' : '常规小版本迭代'}，升级风险较低。`;
    }
  }

  const aiPrompt = releasesBehind > 0
    ? buildAiRepatchPrompt({ manifest, latestTag, latestUrl: latest?.html_url || '', bump, touchedWatched, breakingSignals, upstreamSupportsCtwa })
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
    breakingSignals,
    upstreamSupportsCtwa,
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
