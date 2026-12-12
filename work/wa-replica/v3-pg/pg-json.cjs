'use strict';

/**
 * PostgreSQL 16 strict UTF-8 / RFC-8259 JSONB sanitizer.
 * Repairs lone UTF-16 surrogates (e.g., legacy JS `.slice(0, 1)` splitting emoji "🍠" into "\ud83c")
 * via ES2024 `String.prototype.toWellFormed()` and strips `\u0000` NUL bytes rejected by PG TEXT/JSONB.
 */

function cleanPgText(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  return (typeof s.toWellFormed === 'function' ? s.toWellFormed() : s).replace(/\u0000/g, '');
}

function sanitizeJsonValue(val) {
  if (typeof val === 'string') return cleanPgText(val);
  if (Array.isArray(val)) return val.map(sanitizeJsonValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      out[cleanPgText(k)] = sanitizeJsonValue(v);
    }
    return out;
  }
  return val;
}

function safePgJsonString(rawOrVal, fallback = {}) {
  if (rawOrVal === null || rawOrVal === undefined || rawOrVal === '') {
    return JSON.stringify(sanitizeJsonValue(fallback));
  }
  if (typeof rawOrVal === 'string') {
    try {
      return JSON.stringify(sanitizeJsonValue(JSON.parse(rawOrVal)));
    } catch {
      return JSON.stringify(sanitizeJsonValue(fallback));
    }
  }
  return JSON.stringify(sanitizeJsonValue(rawOrVal));
}

module.exports = { cleanPgText, sanitizeJsonValue, safePgJsonString };
