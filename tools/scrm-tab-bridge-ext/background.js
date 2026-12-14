'use strict';

const SCRM_ORIGIN = 'https://scrm.lunhuiyan.com';
const SCRM_MATCH_PATTERN = 'https://scrm.lunhuiyan.com/*';

function isAllowedScrmUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.origin === SCRM_ORIGIN;
  } catch {
    return false;
  }
}

function isAgentScrmTab(tab) {
  if (!tab || typeof tab.id !== 'number' || !tab.url) return false;
  try {
    const u = new URL(tab.url);
    if (u.origin !== SCRM_ORIGIN) return false;
    const pn = (u.pathname || '/').replace(/\/+$/, '') || '/';
    if (pn === '/tech' || pn.startsWith('/tech/')) return false;
    if (pn === '/master' || pn.startsWith('/master/')) return false;
    if (pn.startsWith('/api/') || pn.startsWith('/media/')) return false;
    return true;
  } catch {
    return false;
  }
}

function scoreAgentTab(tab, senderWindowId) {
  let score = 0;
  if (!tab.discarded) score += 100;
  if (tab.pinned) score += 30;
  if (tab.windowId === senderWindowId) score += 20;
  if (tab.active) score += 10;
  try {
    const pn = new URL(tab.url).pathname || '/';
    if (pn === '/inbox' || pn.startsWith('/chat/')) score += 15;
    else if (pn === '/customers' || pn === '/emails' || pn === '/dashboard') score += 10;
    else if (pn === '/login') score -= 60;
  } catch {}
  return score;
}

async function focusTabAndWindow(tab) {
  try {
    const win = await chrome.windows.get(tab.windowId);
    const updateInfo = { focused: true };
    if (win && win.state === 'minimized') updateInfo.state = 'normal';
    await chrome.windows.update(tab.windowId, updateInfo);
  } catch {}
  await chrome.tabs.update(tab.id, { active: true });
}

async function injectDeepLinkZeroReload(tabId, targetUrl) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [targetUrl],
      func: (url) => {
        try {
          if (window.WA_SITE?.halted?.()) return { handled: false, reason: 'halted' };
          if (window.WA_SITE?.user?.role !== 'agent') return { handled: false, reason: 'not-agent' };
          const shell = document.getElementById('app-shell');
          if (!shell || shell.hidden) return { handled: false, reason: 'not-mounted' };
          if (typeof window.WA_SCRM_DEEPLINK?.handleUrl === 'function') {
            const ok = Boolean(window.WA_SCRM_DEEPLINK.handleUrl(url));
            return { handled: ok, via: 'WA_SCRM_DEEPLINK' };
          }
          // Fallback for slightly older SCRM build still open in memory
          const u = new URL(url, location.origin);
          if (/^#new-customer\?/i.test(u.hash || '')) {
            location.hash = u.hash;
            return { handled: true, via: 'hash' };
          }
          return { handled: false, reason: 'no-api' };
        } catch (err) {
          return { handled: false, reason: String(err?.message || err) };
        }
      },
    });
    return results?.[0]?.result || { handled: false, reason: 'empty-result' };
  } catch (err) {
    return { handled: false, reason: String(err?.message || err) };
  }
}

async function handleScrmJump(targetUrl, sender) {
  if (!isAllowedScrmUrl(targetUrl)) {
    return { ok: false, error: 'disallowed-url' };
  }

  const allTabs = await chrome.tabs.query({ url: SCRM_MATCH_PATTERN });
  const senderWinId = sender?.tab?.windowId ?? -1;
  const candidates = allTabs
    .filter(isAgentScrmTab)
    .sort((a, b) => scoreAgentTab(b, senderWinId) - scoreAgentTab(a, senderWinId));

  const targetTab = candidates[0];
  if (targetTab) {
    await focusTabAndWindow(targetTab);
    if (!targetTab.discarded) {
      const injected = await injectDeepLinkZeroReload(targetTab.id, targetUrl);
      if (injected.handled) {
        return { ok: true, mode: 'focused_zero_reload', tabId: targetTab.id, via: injected.via };
      }
    }
    // Tab was discarded, on /login, or halted -> reuse exact same tab (0 new tabs!)
    await chrome.tabs.update(targetTab.id, { url: targetUrl, active: true });
    return { ok: true, mode: 'reused_tab_navigated', tabId: targetTab.id };
  }

  // No agent SCRM tab exists anywhere -> create exactly 1 tab
  const created = await chrome.tabs.create({
    url: targetUrl,
    active: true,
    ...(senderWinId > 0 ? { windowId: senderWinId } : {}),
  });
  return { ok: true, mode: 'created_new', tabId: created?.id || null };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'scrm-bridge:jump') return;
  handleScrmJump(msg.url, sender)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

// Toolbar icon click: instantly jump back to existing SCRM tab across any window, or open SCRM
chrome.action.onClicked.addListener(async (activeTab) => {
  try {
    const allTabs = await chrome.tabs.query({ url: SCRM_MATCH_PATTERN });
    const candidates = allTabs
      .filter(isAgentScrmTab)
      .sort((a, b) => scoreAgentTab(b, activeTab?.windowId ?? -1) - scoreAgentTab(a, activeTab?.windowId ?? -1));
    if (candidates[0]) {
      await focusTabAndWindow(candidates[0]);
      return;
    }
    await chrome.tabs.create({ url: `${SCRM_ORIGIN}/inbox`, active: true });
  } catch {}
});
