(() => {
  'use strict';
  try {
    const version = (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || '1.0.1';
    const root = document.documentElement;
    if (root) {
      root.dataset.waScrmBridgeExt = version;
    }
    window.dispatchEvent(new CustomEvent('wa-scrm-bridge:ready', { detail: { version } }));
  } catch {}
})();
