// International dial-code catalog and per-region phone number formatter.
// Shared between the browser bundle (embedded by build-fidelity.cjs) and Node unit tests.
const LC_DIAL_CODES = [
  { id: 'US', code: '1', label: '美国 +1', short: '+1 美国', country: 'US', tz: 'America/New_York', min: 10, max: 10, placeholder: '(512) 555-0192', style: 'nanp' },
  { id: 'PR', code: '1', label: '波多黎各 +1', short: '+1 波多黎各', country: 'PR', tz: 'America/Puerto_Rico', min: 10, max: 10, placeholder: '(787) 555-0192', style: 'nanp' },
  { id: 'CA', code: '1', label: '加拿大 +1', short: '+1 加拿大', country: 'CA', tz: 'America/New_York', min: 10, max: 10, placeholder: '(416) 555-0192', style: 'nanp' },
  { id: 'GB', code: '44', label: '英国 +44', short: '+44 英国', country: 'GB', tz: 'Europe/London', min: 10, max: 10, placeholder: '7911 123456', groups: [4, 6] },
  { id: 'AU', code: '61', label: '澳大利亚 +61', short: '+61 澳洲', country: 'AU', tz: 'Australia/Sydney', min: 9, max: 9, placeholder: '412 345 678', groups: [3, 3, 3] },
  { id: 'DE', code: '49', label: '德国 +49', short: '+49 德国', country: 'DE', tz: 'Europe/Berlin', min: 10, max: 11, placeholder: '151 2345 6789', groups: [3, 4, 4] },
  { id: 'FR', code: '33', label: '法国 +33', short: '+33 法国', country: 'FR', tz: 'Europe/Paris', min: 9, max: 9, placeholder: '6 12 34 56 78', groups: [1, 2, 2, 2, 2] },
  { id: 'ES', code: '34', label: '西班牙 +34', short: '+34 西班牙', country: 'ES', tz: 'Europe/Madrid', min: 9, max: 9, placeholder: '612 345 678', groups: [3, 3, 3] },
  { id: 'IT', code: '39', label: '意大利 +39', short: '+39 意大利', country: 'IT', tz: 'Europe/Rome', min: 9, max: 10, placeholder: '312 345 6789', groups: [3, 3, 4] },
  { id: 'NL', code: '31', label: '荷兰 +31', short: '+31 荷兰', country: 'NL', tz: 'Europe/Amsterdam', min: 9, max: 9, placeholder: '6 1234 5678', groups: [1, 4, 4] },
  { id: 'MX', code: '52', label: '墨西哥 +52', short: '+52 墨西哥', country: 'MX', tz: 'America/Mexico_City', min: 10, max: 10, placeholder: '55 1234 5678', groups: [2, 4, 4] },
  { id: 'BR', code: '55', label: '巴西 +55', short: '+55 巴西', country: 'BR', tz: 'America/Sao_Paulo', min: 10, max: 11, placeholder: '(11) 91234-5678', style: 'br' },
  { id: 'AE', code: '971', label: '阿联酋 +971', short: '+971 阿联酋', country: 'AE', tz: 'Asia/Dubai', min: 9, max: 9, placeholder: '50 123 4567', groups: [2, 3, 4] },
  { id: 'SA', code: '966', label: '沙特 +966', short: '+966 沙特', country: 'SA', tz: 'Asia/Riyadh', min: 9, max: 9, placeholder: '50 123 4567', groups: [2, 3, 4] },
  { id: 'SG', code: '65', label: '新加坡 +65', short: '+65 新加坡', country: 'SG', tz: 'Asia/Singapore', min: 8, max: 8, placeholder: '8123 4567', groups: [4, 4] },
  { id: 'MY', code: '60', label: '马来西亚 +60', short: '+60 马来', country: 'MY', tz: 'Asia/Kuala_Lumpur', min: 9, max: 10, placeholder: '12 345 6789', groups: [2, 3, 5] },
  { id: 'JP', code: '81', label: '日本 +81', short: '+81 日本', country: 'JP', tz: 'Asia/Tokyo', min: 10, max: 10, placeholder: '90-1234-5678', groups: [2, 4, 4], sep: '-' },
  { id: 'KR', code: '82', label: '韩国 +82', short: '+82 韩国', country: 'KR', tz: 'Asia/Seoul', min: 9, max: 10, placeholder: '10-1234-5678', groups: [2, 4, 4], sep: '-' },
  { id: 'HK', code: '852', label: '中国香港 +852', short: '+852 香港', country: 'HK', tz: 'Asia/Hong_Kong', min: 8, max: 8, placeholder: '9123 4567', groups: [4, 4] },
  { id: 'TW', code: '886', label: '中国台湾 +886', short: '+886 台湾', country: 'TW', tz: 'Asia/Taipei', min: 9, max: 9, placeholder: '912 345 678', groups: [3, 3, 3] },
  { id: 'CN', code: '86', label: '中国大陆 +86', short: '+86 中国', country: 'CN', tz: 'Asia/Shanghai', min: 11, max: 11, placeholder: '138 0013 8000', groups: [3, 4, 4] },
  { id: 'OTHER', code: '', label: '其他区号', short: '其他 +', country: 'OTHER', tz: '', min: 8, max: 15, placeholder: '如 +41 79 123 45 67', style: 'other' },
];
const LC_DIAL_BY_PREFIX = LC_DIAL_CODES.filter(x => x.code).slice().sort((a, b) => b.code.length - a.code.length);

function lcDialSpec(dialId) {
  return LC_DIAL_CODES.find(x => x.id === dialId) || LC_DIAL_CODES[0];
}

function lcFormatDigitGroups(raw, groups, sep = ' ') {
  const parts = [];
  let pos = 0;
  for (const size of groups) {
    if (pos >= raw.length) break;
    parts.push(raw.slice(pos, pos + size));
    pos += size;
  }
  if (pos < raw.length) parts.push(raw.slice(pos));
  return parts.join(sep);
}

function lcFormatLocalPhone(rawDigits, dialId = 'US') {
  const spec = lcDialSpec(dialId);
  const d = String(rawDigits || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!d) return '';
  if (spec.style === 'nanp') {
    if (d.length <= 2) return d;
    if (d.length === 3) return `(${d})`;
    if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
    return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  }
  if (spec.style === 'br') {
    if (d.length <= 1) return d;
    if (d.length === 2) return `(${d})`;
    if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
    if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
    return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  }
  if (spec.style === 'other') {
    return '+' + lcFormatDigitGroups(d, [3, 4, 4, 4], ' ');
  }
  return lcFormatDigitGroups(d, spec.groups || [3, 4, 4], spec.sep || ' ');
}

// Detect a pasted international prefix (e.g. "+1 (303) 944-4124", "+44 7911 123456", or 11-digit "13039444124" under +1).
function lcDetectDialAndLocal(rawInput, currentDialId = 'US') {
  const text = String(rawInput || '').trim();
  const allDigits = text.replace(/\D/g, '');
  if (text.startsWith('+') || text.startsWith('00')) {
    const clean = text.startsWith('00') ? allDigits.slice(2) : allDigits;
    for (const item of LC_DIAL_BY_PREFIX) {
      if (clean.startsWith(item.code) && clean.length > item.code.length) {
        const rest = clean.slice(item.code.length);
        let picked = item.id;
        if (item.code === '1') {
          if (/^(787|939)/.test(rest)) picked = 'PR';
          else if (currentDialId === 'CA' || currentDialId === 'PR') picked = currentDialId;
          else picked = 'US';
        }
        // WhatsApp legacy mobile prefix in Mexico (+521 + 10 digits) -> normalize to 10-digit local MX so last digit is never truncated
        if (picked === 'MX' && rest.length === 11 && rest.startsWith('1')) {
          return { dialId: 'MX', localDigits: rest.slice(1) };
        }
        return { dialId: picked, localDigits: rest };
      }
    }
    if (clean.length >= 7) return { dialId: 'OTHER', localDigits: clean };
  }
  const cur = lcDialSpec(currentDialId);
  if (cur.code === '1' && allDigits.length === 11 && allDigits.startsWith('1')) {
    return { dialId: currentDialId, localDigits: allDigits.slice(1) };
  }
  if (cur.code && cur.code.length >= 2 && allDigits.startsWith(cur.code) && allDigits.length > cur.max && allDigits.length <= cur.max + cur.code.length) {
    return { dialId: currentDialId, localDigits: allDigits.slice(cur.code.length) };
  }
  return { dialId: currentDialId, localDigits: allDigits };
}

// Handles live input & Backspace across formatting delimiters (e.g. Backspace after "(303)" deletes the "3").
function lcApplyPhoneEdit({ rawValue, selectionStart = null, prevValue = '', prevDigits = '', inputType = '', dialId = 'US' }) {
  const raw = String(rawValue || '');
  const caret = selectionStart == null ? raw.length : Math.max(0, Math.min(raw.length, selectionStart));
  const looksInternationalPaste = (raw.trim().startsWith('+') || raw.trim().startsWith('00')) && dialId !== 'OTHER' && raw.replace(/\D/g, '').length >= 7;
  const spec = lcDialSpec(dialId);
  const looksPrefixedPaste = !looksInternationalPaste && spec.code && raw.replace(/\D/g, '').length > spec.max && lcDetectDialAndLocal(raw, dialId).localDigits.length <= spec.max;
  if (looksInternationalPaste || looksPrefixedPaste) {
    const det = lcDetectDialAndLocal(raw, dialId);
    const local = det.localDigits.slice(0, lcDialSpec(det.dialId).max || 15);
    const formatted = lcFormatLocalPhone(local, det.dialId);
    return { dialId: det.dialId, localDigits: local, formatted, caret: formatted.length };
  }
  let digitsBefore = raw.slice(0, caret).replace(/\D/g, '').length;
  let local = raw.replace(/\D/g, '');
  if (inputType === 'deleteContentBackward' && local === prevDigits && raw.length < prevValue.length && digitsBefore > 0) {
    local = local.slice(0, digitsBefore - 1) + local.slice(digitsBefore);
    digitsBefore -= 1;
  }
  local = local.slice(0, spec.max || 15);
  const formatted = lcFormatLocalPhone(local, dialId);
  let nextCaret = formatted.length;
  if (digitsBefore < local.length) {
    let seen = 0;
    nextCaret = 0;
    for (let i = 0; i < formatted.length; i++) {
      if (/\d/.test(formatted[i])) seen++;
      nextCaret = i + 1;
      if (seen >= digitsBefore) break;
    }
    if (digitsBefore === 0) nextCaret = formatted.startsWith('(') || formatted.startsWith('+') ? 1 : 0;
  }
  return { dialId, localDigits: local, formatted, caret: nextCaret };
}

function lcPhoneE164Digits(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!local) return '';
  return spec.code ? spec.code + local : local;
}

function lcComposeFullPhone(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!local) return '';
  const formatted = lcFormatLocalPhone(local, dialId);
  return spec.code ? `+${spec.code} ${formatted}` : formatted;
}

function lcPhoneReadyForCheck(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  const min = spec.min || 7, max = spec.max || 15;
  const e164 = local ? (spec.code ? spec.code + local : local) : '';
  const ready = local.length >= min && e164.length >= 7 && e164.length <= 15;
  const exact = ready && spec.id !== 'OTHER' && local.length === max;
  return { ready, exact, e164, localLen: local.length, min, max };
}

function lcPhoneMatchKeys(raw) {
  if (raw === null || raw === undefined) return [];
  let text = String(raw).trim();
  if (!text || /@(g\.us|lid)$/i.test(text)) return [];
  if (text.includes('@')) text = text.split('@')[0];
  let d = text.replace(/\D/g, '');
  if (text.startsWith('00') && d.length >= 9) d = d.slice(2);
  if (d.length < 7 || d.length > 15 || /^0+$/.test(d)) return [];
  const keys = [d];
  const add = k => { if (k && !keys.includes(k)) keys.push(k); };
  if (d.length === 10 && /^[2-9]/.test(d)) add('1' + d);
  else if (d.length === 11 && d.startsWith('1') && /^[2-9]/.test(d[1])) add(d.slice(1));
  if (d.length === 12 && d.startsWith('52') && d[2] !== '1') add('521' + d.slice(2));
  else if (d.length === 13 && d.startsWith('521')) add('52' + d.slice(3));
  if (d.length === 12 && d.startsWith('54') && d[2] !== '9') add('549' + d.slice(2));
  else if (d.length === 13 && d.startsWith('549')) add('54' + d.slice(3));
  return keys;
}

function lcPhonesEquivalent(a, b) {
  const ka = lcPhoneMatchKeys(a);
  if (!ka.length) return false;
  const kb = lcPhoneMatchKeys(b);
  if (!kb.length) return false;
  for (const k of ka) {
    if (kb.includes(k)) return true;
  }
  return false;
}

// Parse storefront deep-link phone numbers without misclassifying bare 10-digit US/PR/CA numbers
// (e.g. "3105551234" must become US +1 (310) 555-1234, never NL +31, and "+521..." must never truncate).
function lcParseDeepLinkPhone(rawPhone, { countryHint = '', hadRawPlus = false } = {}) {
  const fallbackDial = countryHint && LC_DIAL_CODES.some(z => z.id === countryHint) ? countryHint : 'US';
  const text = String(rawPhone || '').trim();
  if (!text) return { dialId: fallbackDial, localDigits: '', localPhone: '', e164Digits: '' };
  const is00 = text.startsWith('00');
  const hasPlus = Boolean(hadRawPlus) || text.startsWith('+') || is00;
  const rawDigits = text.replace(/\D/g, '');
  const cleanDigits = is00 ? rawDigits.slice(2) : rawDigits;
  if (!cleanDigits) return { dialId: fallbackDial, localDigits: '', localPhone: '', e164Digits: '' };

  const hintSpec = lcDialSpec(fallbackDial);
  const isNanpHint = hintSpec.code === '1';
  let det;
  if (hasPlus) {
    det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    // Recover "+7876744579" (explicit '+' missing leading '1' under US/PR/CA hint) only when no country prefix matched
    if (det.dialId === 'OTHER' && isNanpHint && cleanDigits.length === 10 && /^[2-9]/.test(cleanDigits)) {
      det = { dialId: /^(787|939)/.test(cleanDigits) ? 'PR' : fallbackDial, localDigits: cleanDigits };
    }
  } else if (countryHint && hintSpec.code && !isNanpHint) {
    const mxExtra = fallbackDial === 'MX' ? 1 : 0;
    if (
      cleanDigits.startsWith(hintSpec.code) &&
      cleanDigits.length >= hintSpec.code.length + hintSpec.min &&
      cleanDigits.length <= hintSpec.code.length + hintSpec.max + mxExtra
    ) {
      det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    } else if (cleanDigits.length >= hintSpec.min && cleanDigits.length <= hintSpec.max) {
      det = { dialId: fallbackDial, localDigits: cleanDigits };
    } else if (cleanDigits.length >= 11) {
      det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    } else {
      det = { dialId: fallbackDial, localDigits: cleanDigits };
    }
  } else if (cleanDigits.length === 10 && /^[2-9]/.test(cleanDigits)) {
    det = { dialId: /^(787|939)/.test(cleanDigits) ? 'PR' : fallbackDial, localDigits: cleanDigits };
  } else if (cleanDigits.length === 11 && cleanDigits.startsWith('1') && /^[2-9]/.test(cleanDigits[1])) {
    const rest = cleanDigits.slice(1);
    det = { dialId: /^(787|939)/.test(rest) ? 'PR' : fallbackDial, localDigits: rest };
  } else if (cleanDigits.length >= 11) {
    det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
  } else {
    det = lcDetectDialAndLocal(cleanDigits, fallbackDial);
  }

  let dialId = det.dialId || fallbackDial;
  if (dialId === 'US' && countryHint === 'PR') dialId = 'PR';
  const maxLen = lcDialSpec(dialId).max || 15;
  const localDigits = String(det.localDigits || '').replace(/\D/g, '').slice(0, maxLen);
  const localPhone = lcFormatLocalPhone(localDigits, dialId);
  const e164Digits = lcPhoneE164Digits(dialId, localDigits);
  return { dialId, localDigits, localPhone, e164Digits };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    LC_DIAL_CODES,
    lcDialSpec,
    lcFormatLocalPhone,
    lcDetectDialAndLocal,
    lcApplyPhoneEdit,
    lcPhoneE164Digits,
    lcComposeFullPhone,
    lcPhoneReadyForCheck,
    lcPhoneMatchKeys,
    lcPhonesEquivalent,
    lcParseDeepLinkPhone,
  };
}
