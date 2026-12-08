const test = require('node:test');
const assert = require('node:assert/strict');
const {
  lcFormatLocalPhone,
  lcDetectDialAndLocal,
  lcApplyPhoneEdit,
  lcPhoneE164Digits,
  lcComposeFullPhone,
  lcPhoneReadyForCheck,
  lcPhoneMatchKeys,
  lcPhonesEquivalent,
  lcParseDeepLinkPhone,
} = require('./phone-format.cjs');

test('+1 NANP formats progressively: AAA -> (AAA) -> (AAA) BBB -> (AAA) BBB-CCCC', () => {
  assert.equal(lcFormatLocalPhone('', 'US'), '');
  assert.equal(lcFormatLocalPhone('3', 'US'), '3');
  assert.equal(lcFormatLocalPhone('30', 'US'), '30');
  assert.equal(lcFormatLocalPhone('303', 'US'), '(303)');
  assert.equal(lcFormatLocalPhone('3039', 'US'), '(303) 9');
  assert.equal(lcFormatLocalPhone('30394', 'US'), '(303) 94');
  assert.equal(lcFormatLocalPhone('303944', 'US'), '(303) 944');
  assert.equal(lcFormatLocalPhone('3039444', 'US'), '(303) 944-4');
  assert.equal(lcFormatLocalPhone('3039444124', 'US'), '(303) 944-4124');
  // Caps at 10 local digits
  assert.equal(lcFormatLocalPhone('3039444124999', 'US'), '(303) 944-4124');
  assert.equal(lcComposeFullPhone('US', '(303) 944-4124'), '+1 (303) 944-4124');
  assert.equal(lcPhoneE164Digits('US', '(303) 944-4124'), '13039444124');
});

test('per-region digit grouping across international dial codes', () => {
  assert.equal(lcFormatLocalPhone('7911123456', 'GB'), '7911 123456');
  assert.equal(lcComposeFullPhone('GB', '7911123456'), '+44 7911 123456');
  assert.equal(lcFormatLocalPhone('13800138000', 'CN'), '138 0013 8000');
  assert.equal(lcComposeFullPhone('CN', '13800138000'), '+86 138 0013 8000');
  assert.equal(lcFormatLocalPhone('612345678', 'FR'), '6 12 34 56 78');
  assert.equal(lcFormatLocalPhone('9012345678', 'JP'), '90-1234-5678');
  assert.equal(lcFormatLocalPhone('11912345678', 'BR'), '(11) 91234-5678');
  assert.equal(lcFormatLocalPhone('1191234567', 'BR'), '(11) 9123-4567');
  assert.equal(lcFormatLocalPhone('91234567', 'HK'), '9123 4567');
  assert.equal(lcFormatLocalPhone('412345678', 'AU'), '412 345 678');
  assert.equal(lcComposeFullPhone('OTHER', '+41791234567'), '+417 9123 4567');
  assert.equal(lcPhoneE164Digits('OTHER', '+41791234567'), '41791234567');
});

test('Backspace over formatting delimiters never traps cursor', () => {
  // User is at end of "(303)" and presses Backspace -> raw becomes "(303"
  const b1 = lcApplyPhoneEdit({
    rawValue: '(303',
    selectionStart: 4,
    prevValue: '(303)',
    prevDigits: '303',
    inputType: 'deleteContentBackward',
    dialId: 'US',
  });
  assert.deepEqual({ formatted: b1.formatted, localDigits: b1.localDigits, caret: b1.caret }, { formatted: '30', localDigits: '30', caret: 2 });

  // User deletes hyphen in "(303) 944-" -> raw becomes "(303) 944"
  const b2 = lcApplyPhoneEdit({
    rawValue: '(303) 944',
    selectionStart: 9,
    prevValue: '(303) 944-',
    prevDigits: '303944',
    inputType: 'deleteContentBackward',
    dialId: 'US',
  });
  assert.equal(b2.formatted, '(303) 94');
  assert.equal(b2.localDigits, '30394');
});

test('smart paste auto-detects international dial codes and strips redundant country prefix', () => {
  assert.deepEqual(lcDetectDialAndLocal('+1 (303) 944-4124', 'US'), { dialId: 'US', localDigits: '3039444124' });
  assert.deepEqual(lcDetectDialAndLocal('+1 787-674-4579', 'US'), { dialId: 'PR', localDigits: '7876744579' });
  assert.deepEqual(lcDetectDialAndLocal('+44 7911 123456', 'US'), { dialId: 'GB', localDigits: '7911123456' });
  assert.deepEqual(lcDetectDialAndLocal('+86 138 0013 8000', 'US'), { dialId: 'CN', localDigits: '13800138000' });
  assert.deepEqual(lcDetectDialAndLocal('13039444124', 'US'), { dialId: 'US', localDigits: '3039444124' });

  const pasted = lcApplyPhoneEdit({ rawValue: '+44 7911 123456', dialId: 'US' });
  assert.equal(pasted.dialId, 'GB');
  assert.equal(pasted.formatted, '7911 123456');
});

test('lcPhoneReadyForCheck triggers auto-check only when dial-code digits are complete', () => {
  assert.equal(lcPhoneReadyForCheck('US', '(303) 944-412').ready, false);
  assert.deepEqual(lcPhoneReadyForCheck('US', '(303) 944-4124'), { ready: true, exact: true, e164: '13039444124', localLen: 10, min: 10, max: 10 });
  assert.equal(lcPhoneReadyForCheck('CN', '138 0013 800').ready, false);
  assert.deepEqual(lcPhoneReadyForCheck('CN', '138 0013 8000'), { ready: true, exact: true, e164: '8613800138000', localLen: 11, min: 11, max: 11 });
  // Variable-length countries (DE 10-11, OTHER 8-15) become ready at min without exact until max
  const de10 = lcPhoneReadyForCheck('DE', '151 2345 678');
  assert.equal(de10.ready, true);
  assert.equal(de10.exact, false);
  const de11 = lcPhoneReadyForCheck('DE', '151 2345 6789');
  assert.equal(de11.ready, true);
  assert.equal(de11.exact, true);
  assert.equal(lcPhoneReadyForCheck('OTHER', '+4179123').ready, false);
  assert.equal(lcPhoneReadyForCheck('OTHER', '+417912345').ready, true);
  assert.equal(lcPhoneReadyForCheck('OTHER', '+417912345').exact, false);
});

test('lcParseDeepLinkPhone preserves bare 10-digit US/PR/CA numbers and +521 MX mobile numbers', () => {
  // Bare 10-digit US numbers MUST NOT be misclassified as NL (+31), ES (+34), AU (+61), or OTHER
  assert.deepEqual(lcParseDeepLinkPhone('(310) 555-1234'), {
    dialId: 'US', localDigits: '3105551234', localPhone: '(310) 555-1234', e164Digits: '13105551234',
  });
  assert.deepEqual(lcParseDeepLinkPhone('3475559876'), {
    dialId: 'US', localDigits: '3475559876', localPhone: '(347) 555-9876', e164Digits: '13475559876',
  });
  assert.deepEqual(lcParseDeepLinkPhone('7876744579'), {
    dialId: 'PR', localDigits: '7876744579', localPhone: '(787) 674-4579', e164Digits: '17876744579',
  });
  // Unencoded '+' in query string decoded to space by URLSearchParams
  assert.equal(lcParseDeepLinkPhone('17876744579', { hadRawPlus: true }).e164Digits, '17876744579');
  // Explicit '+' missing leading '1' under US/PR hint
  assert.equal(lcParseDeepLinkPhone('+7876744579', { countryHint: 'PR' }).e164Digits, '17876744579');
  // Explicit non-NANP countryHint keeps local digits
  assert.equal(lcParseDeepLinkPhone('7911123456', { countryHint: 'GB' }).e164Digits, '447911123456');
  assert.equal(lcParseDeepLinkPhone('5512345678', { countryHint: 'MX' }).e164Digits, '525512345678');
  // Legacy WhatsApp Mexico +521 (13 digits) never truncates last digit
  assert.deepEqual(lcParseDeepLinkPhone('+5215512345678'), {
    dialId: 'MX', localDigits: '5512345678', localPhone: '55 1234 5678', e164Digits: '525512345678',
  });
  assert.equal(lcParseDeepLinkPhone('5215512345678').e164Digits, '525512345678');
});

test('lcPhonesEquivalent matches NANP 10/11, MX 52/521, AR 54/549, and @c.us JIDs (ignores @lid/@g.us)', () => {
  assert.equal(lcPhonesEquivalent('+1 (310) 555-1234', '3105551234'), true);
  assert.equal(lcPhonesEquivalent('17876744579@c.us', '(787) 674-4579'), true);
  assert.equal(lcPhonesEquivalent('+5215512345678', '+52 55 1234 5678'), true);
  assert.equal(lcPhonesEquivalent('+5491155551234', '+54 11 5555 1234'), true);
  assert.equal(lcPhonesEquivalent('+13105551234', '+13105551235'), false);
  assert.deepEqual(lcPhoneMatchKeys('155512345678901@lid'), []);
  assert.deepEqual(lcPhoneMatchKeys('12036300012345@g.us'), []);
});
