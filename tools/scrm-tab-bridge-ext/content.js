(() => {
  'use strict';

  const SCRM_ORIGIN = 'https://scrm.lunhuiyan.com';

  function isScrmCustomerDeepLink(rawHref) {
    if (!rawHref || typeof rawHref !== 'string') return null;
    let u;
    try {
      u = new URL(rawHref, location.href);
    } catch {
      return null;
    }
    if (u.origin !== SCRM_ORIGIN) return null;
    if (/^#new-customer\?/i.test(u.hash || '')) return u.href;
    const pn = (u.pathname || '/').replace(/\/+$/, '') || '/';
    if (pn === '/new-customer') return u.href;
    if (pn === '/' && (u.searchParams.has('phone') || u.searchParams.get('action') === 'new-customer')) {
      return u.href;
    }
    return null;
  }

  document.addEventListener(
    'click',
    (ev) => {
      // Respect right-click, middle-click, and Ctrl/Cmd/Shift/Alt modified clicks
      if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
      const el = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
      const anchor = el && typeof el.closest === 'function' ? el.closest('a[href]') : null;
      if (!anchor) return;
      const targetUrl = isScrmCustomerDeepLink(anchor.getAttribute('href') || anchor.href);
      if (!targetUrl) return;

      // Intercept in capture phase BEFORE page onClick / native navigation -> 0 tab flash!
      ev.preventDefault();
      ev.stopImmediatePropagation();

      try {
        chrome.runtime.sendMessage({ type: 'scrm-bridge:jump', url: targetUrl }, (res) => {
          if (chrome.runtime.lastError || !res?.ok) {
            // Safe fallback if extension was reloaded while page stayed open
            const w = window.open(targetUrl, 'wa_scrm_desk');
            try { w?.focus?.(); } catch {}
          }
        });
      } catch {
        const w = window.open(targetUrl, 'wa_scrm_desk');
        try { w?.focus?.(); } catch {}
      }
    },
    true
  );
})();
