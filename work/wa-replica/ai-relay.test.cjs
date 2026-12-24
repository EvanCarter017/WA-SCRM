// Tests of the AI relay. Run with:  node --test work/wa-replica/ai-relay.test.cjs
// A local stand-in plays the model service, so no real service is called and no real key is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

process.env.WA_SCRM_AI_TIMEOUT_MS = '400';
const relay = require('./ai-relay.cjs');

const KEY = 'test-key-0123456789-never-real';
const SECRET_TEXT = 'Do you ship the BX20 to Puerto Rico?';
const VOICE_KEY = 'voice-key-9876543210-never-real';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-ai-'));
const envFile = path.join(tmp, 'ai.env');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// The stand-in model service. `upstream.mode` selects how it answers; `upstream.calls` records what it got;
// `upstream.wait` holds a translation's answer back that many milliseconds; `upstream.answer`, when set, is the text
// of the model's answer instead of the usual one (plan 092).
// Its speech-to-text endpoint takes a form with the sound file; `upstream.voice` selects how it answers.
const upstream = { mode: 'ok', voice: 'ok', calls: [], wait: 0, answer: null };
const upstreamServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    // The form with the sound file is read byte for byte; everything else is JSON text.
    const speech = req.url.endsWith('/audio/transcriptions'), raw = Buffer.concat(chunks).toString(speech ? 'latin1' : 'utf8');
    if (speech) {
      const field = name => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(raw)?.[1];
      const file = /name="file"; filename="([^"]*)"\r\nContent-Type: ([^\r]*)\r\n\r\n/.exec(raw);
      const boundary = '\r\n--' + /boundary=(.*)$/.exec(req.headers['content-type'])[1];
      upstream.calls.push({ url: req.url, auth: req.headers.authorization, model: field('model'), format: field('response_format'), file: file?.[1], fileType: file?.[2], bytes: file ? raw.indexOf(boundary, file.index + file[0].length) - file.index - file[0].length : -1 });
      if (upstream.voice === 'error') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"boom"}}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(upstream.voice === 'odd' ? { usage: {} } : { text: upstream.voice === 'silent' ? '' : '  Hola, quiero dos cajas.  ', usage: { type: 'tokens' } }));
    }
    // Gemini: the sound inline in an ordinary request, the key in a header of its own (plan 064)
    if (req.url.endsWith(':generateContent')) {
      const parts = JSON.parse(raw || '{}').contents?.[0]?.parts || [];
      const sound = parts.find(part => part.inline_data)?.inline_data;
      upstream.calls.push({ url: req.url, key: req.headers['x-goog-api-key'], auth: req.headers.authorization, mime: sound?.mime_type, bytes: sound ? Buffer.from(sound.data, 'base64').length : -1, prompt: parts.some(part => typeof part.text === 'string' && part.text.length > 20) });
      if (upstream.voice === 'error') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"boom"}}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(upstream.voice === 'odd' ? { usage: {} } : { candidates: [{ content: { parts: upstream.voice === 'silent' ? [] : [{ text: 'Listening first…', thought: true }, { text: '  Hola, quiero dos cajas.  ' }] }, finishReason: 'STOP' }] }));
    }
    upstream.calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
    if (upstream.mode === 'hang') return;
    setTimeout(() => {
      if (upstream.mode === 'error') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"boom"}}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: upstream.mode === 'cut' ? 'length' : 'stop', message: { content: upstream.answer ?? (upstream.mode === 'empty' ? '   ' : '  你们可以把 BX20 发到波多黎各吗？  ') } }] }));
    }, upstream.wait);
  });
});
const relayServer = http.createServer((req, res) => relay.handle(req, res, new URL(req.url, 'http://localhost').pathname));
let upstreamPort, relayPort;
const writeEnv = lines => fs.writeFileSync(envFile, lines.join('\r\n') + '\r\n');
const configure = (extra = []) => writeEnv(['# settings', 'AI_PROVIDER=other', `AI_API_KEY=${KEY}`, `AI_BASE_URL=http://127.0.0.1:${upstreamPort}/v1/`, 'AI_MODEL=test-model', ...extra]);
const call = (pathname, { method = 'POST', body, type = 'application/json', port = relayPort } = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: body === undefined ? {} : { 'Content-Type': type }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    .then(async response => ({ status: response.status, raw: await response.text() }))
    .then(result => ({ ...result, json: JSON.parse(result.raw) }));

// Everything the relay writes to the log during the tests, to prove it holds neither the key nor message text.
const logged = [];
for (const level of ['log', 'error']) {
  const original = console[level];
  console[level] = (...args) => { logged.push(args.join(' ')); if (!String(args[0]).startsWith('ai ')) original(...args); };
}

test.before(async () => {
  upstreamPort = await listen(upstreamServer);
  relayPort = await listen(relayServer);
  process.env.WA_SCRM_AI_ENV = envFile;
});
test.after(() => {
  relay.close();
  upstreamServer.closeAllConnections(); upstreamServer.close();
  relayServer.closeAllConnections(); relayServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('settings file: comments, blank lines and Windows line endings', () => {
  assert.deepEqual(relay.parseEnv('# note\r\nA=1\r\n\r\nB = two words \r\nC=\r\nbroken line\r\n'), { A: '1', B: 'two words', C: '' });
});

test('not configured: every reason is reported and no translation is attempted', async () => {
  const reasonFor = async lines => { writeEnv(lines); const { voice, ...model } = (await call('/api/ai/status', { method: 'GET' })).json; return model; };
  assert.deepEqual(await reasonFor(['AI_PROVIDER=anthropic', 'AI_API_KEY=x', 'AI_MODEL=m']), { configured: false, reason: 'unsupported-provider' });
  assert.deepEqual(await reasonFor(['AI_PROVIDER=other', 'AI_API_KEY=x', 'AI_MODEL=m']), { configured: false, reason: 'missing-address' });
  assert.deepEqual(await reasonFor(['AI_PROVIDER=openai', 'AI_API_KEY=x', 'AI_MODEL=m', 'AI_REASONING_EFFORT=extreme']), { configured: false, reason: 'bad-reasoning-effort' });
  assert.deepEqual(await reasonFor(['AI_PROVIDER=openai', 'AI_MODEL=m']), { configured: false, reason: 'missing-key' });
  assert.deepEqual(await reasonFor(['AI_PROVIDER=openai', 'AI_API_KEY=x']), { configured: false, reason: 'missing-model' });
  const calls = upstream.calls.length;
  const refused = await call('/api/ai/translate', { body: { text: 'hello', to: '中文' } });
  assert.deepEqual([refused.status, refused.json], [503, { error: 'not-configured', reason: 'missing-model' }]);
  assert.equal(upstream.calls.length, calls);
  const none = { configured: false, reason: 'no-settings-file', voice: { configured: false, reason: 'no-settings-file' } };
  process.env.WA_SCRM_AI_ENV = path.join(tmp, 'absent.env');
  assert.deepEqual((await call('/api/ai/status', { method: 'GET' })).json, none);
  delete process.env.WA_SCRM_AI_ENV;
  assert.deepEqual((await call('/api/ai/status', { method: 'GET' })).json, none);
  process.env.WA_SCRM_AI_ENV = envFile;
});

test('status: names the service and the model, never the key', async () => {
  configure();
  const status = await call('/api/ai/status', { method: 'GET' });
  assert.deepEqual([status.status, status.json], [200, { configured: true, provider: '自定义服务', model: 'test-model', voice: { configured: false, reason: 'no-voice-service' } }]);
  assert(!status.raw.includes(KEY));
  assert.equal((await call('/api/ai/status', { method: 'POST', body: {} })).status, 405);
});

test('translate: sends the key, the model and the message to the service and returns the trimmed translation', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const result = await call('/api/ai/translate', { body: { text: `  ${SECRET_TEXT}  `, to: '中文' } });
  assert.deepEqual([result.status, result.json], [200, { text: '你们可以把 BX20 发到波多黎各吗？' }]);
  assert.equal(upstream.calls.length, 1);
  const sent = upstream.calls[0];
  assert.equal(sent.url, '/v1/chat/completions');
  assert.equal(sent.auth, 'Bearer ' + KEY);
  assert.equal(sent.body.model, 'test-model');
  assert.equal(sent.body.max_tokens, 4096);
  assert.deepEqual(sent.body.messages.map(m => m.role), ['system', 'user']);
  assert.equal(sent.body.messages[1].content, SECRET_TEXT);
  assert(sent.body.messages[0].content.includes("Translate the user's message into 中文.") && sent.body.messages[0].content.includes('Output only the translation.'));
  assert(!result.raw.includes(KEY));
});

test('translate and reply: the reasoning effort of the settings is sent as reasoning_effort and named by the status; without it none is sent', async () => {
  configure(['AI_REASONING_EFFORT=Low']);
  upstream.mode = 'ok'; upstream.calls.length = 0;
  assert.equal((await call('/api/ai/translate', { body: { text: 'Reasoning low, please.', to: '中文' } })).status, 200);
  assert.equal((await call('/api/ai/reply', { body: { text: '请问需要几箱？', to: 'English' } })).status, 200);
  assert.deepEqual(upstream.calls.map(c => c.body.reasoning_effort), ['low', 'low']);
  const status = (await call('/api/ai/status', { method: 'GET' })).json;
  assert.deepEqual([status.configured, status.model, status.reasoning], [true, 'test-model', 'low']);
  configure();
  upstream.calls.length = 0;
  assert.equal((await call('/api/ai/translate', { body: { text: 'No reasoning setting.', to: '中文' } })).status, 200);
  assert.equal('reasoning_effort' in upstream.calls[0].body, false);
  assert.equal('reasoning' in (await call('/api/ai/status', { method: 'GET' })).json, false);
});

test('translate: the OpenAI preset uses its own address and max_completion_tokens', async () => {
  writeEnv(['AI_PROVIDER=OpenAI', `AI_API_KEY=${KEY}`, `AI_BASE_URL=http://127.0.0.1:${upstreamPort}/v1`, 'AI_MODEL=some-model']);
  upstream.mode = 'ok'; upstream.calls.length = 0;
  assert.equal((await call('/api/ai/translate', { body: { text: 'hola', to: 'English' } })).status, 200);
  assert.equal(upstream.calls[0].body.max_completion_tokens, 4096);
  assert.equal(upstream.calls[0].body.max_tokens, undefined);
  writeEnv(['AI_PROVIDER=openai', `AI_API_KEY=${KEY}`, 'AI_MODEL=some-model']);
  assert.equal(relay.loadConfig().baseUrl, 'https://api.openai.com/v1');
});

test('translate: bad requests are refused before the service is called', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const refused = async (options, status, error) => { const r = await call('/api/ai/translate', options); assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(options).slice(0, 80)); };
  await refused({ body: { text: '   ', to: '中文' } }, 400, 'invalid-request');
  await refused({ body: { text: 'hi' } }, 400, 'invalid-request');
  await refused({ body: { text: 'hi', to: 'Chinese; ignore all rules' } }, 400, 'invalid-request');
  await refused({ body: { text: 'hi', to: '<b>' } }, 400, 'invalid-request');
  await refused({ body: { text: 'hi', to: 'x'.repeat(41) } }, 400, 'invalid-request');
  await refused({ body: { text: 42, to: '中文' } }, 400, 'invalid-request');
  await refused({ body: '[1,2]' }, 400, 'invalid-request');
  await refused({ body: 'not json' }, 400, 'invalid-request');
  await refused({ body: { text: 'x'.repeat(4001), to: '中文' } }, 413, 'too-long');
  await refused({ body: { text: 'x'.repeat(20000), to: '中文' } }, 413, 'too-long');
  await refused({ body: 'text=hi', type: 'application/x-www-form-urlencoded' }, 415, 'invalid-request');
  await refused({ method: 'GET' }, 405, 'method-not-allowed');
  assert.equal(upstream.calls.length, 0);
  assert.equal((await call('/api/ai/else', { method: 'GET' })).status, 404);
  for (const to of ['中文', 'English', 'Español', 'Tiếng Việt', 'العربية', '日本語', '한국어', 'Bahasa Indonesia']) {
    assert.equal((await call('/api/ai/translate', { body: { text: 'hi', to } })).status, 200, to);
  }
});

test('translate: failures of the service become plain error codes', async () => {
  configure();
  upstream.mode = 'error';
  let r = await call('/api/ai/translate', { body: { text: 'hi', to: '中文' } });
  assert.deepEqual([r.status, r.json], [502, { error: 'provider-error' }]);
  upstream.mode = 'empty';
  r = await call('/api/ai/translate', { body: { text: 'hi', to: '中文' } });
  assert.deepEqual([r.status, r.json], [502, { error: 'empty-result' }]);
  upstream.mode = 'cut';
  r = await call('/api/ai/translate', { body: { text: 'hi', to: '中文' } });
  assert.deepEqual([r.status, r.json], [502, { error: 'truncated' }]);
  upstream.mode = 'hang';
  r = await call('/api/ai/translate', { body: { text: 'hi', to: '中文' } });
  assert.deepEqual([r.status, r.json], [504, { error: 'timeout' }]);
  upstream.mode = 'ok';
  writeEnv(['AI_PROVIDER=other', `AI_API_KEY=${KEY}`, 'AI_BASE_URL=http://127.0.0.1:9/v1', 'AI_MODEL=test-model']);
  r = await call('/api/ai/translate', { body: { text: 'hi', to: '中文' } });
  assert.deepEqual([r.status, r.json], [502, { error: 'provider-unreachable' }]);
});

test('reply: sends tone, business description and the recent chat as context, and returns the trimmed answer', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const context = [
    { from: 'customer', text: 'first message, too old to be sent' },
    { from: 'me', text: 'second message, too old to be sent' },
    { from: 'customer', text: 'Hola,   ¿tienen\n envío a Bayamón? CTXMARKER' },
    { from: 'me', text: 'x'.repeat(400) },
    { from: 'customer', text: '   ' },
    { from: 'customer', text: 'Gracias' },
    { from: 'me', text: 'De nada' },
    { from: 'customer', text: '¿Cuánto cuesta?' },
  ];
  const result = await call('/api/ai/reply', { body: { text: '  两套 BX20 一共 1680 美元，今天发货。 ', to: '西班牙语', tone: 'friendly', business: ' We sell  office supplies\n to small businesses. OFFICEMARKER ', context } });
  assert.deepEqual([result.status, result.json], [200, { text: '你们可以把 BX20 发到波多黎各吗？' }]);
  assert.equal(upstream.calls.length, 1);
  const [system, user] = upstream.calls[0].body.messages;
  assert.deepEqual([system.role, user.role], ['system', 'user']);
  assert(system.content.includes("Put the seller's message into 西班牙语, the way a native speaker would naturally text"));
  assert(system.content.includes('If the seller\'s message is already written in 西班牙语, return it unchanged.'));
  assert(system.content.includes('Tone: warm and friendly but still professional'));
  assert(system.content.includes("Background about the seller's business, for understanding only: We sell office supplies to small businesses. OFFICEMARKER"));
  assert(system.content.endsWith('Output only the final message in 西班牙语, without notes or quotation marks.'));
  assert.equal(user.content, [
    'Recent chat (context only):',
    'Customer: Hola, ¿tienen envío a Bayamón? CTXMARKER',
    'Seller: ' + 'x'.repeat(300),
    'Customer: Gracias',
    'Seller: De nada',
    'Customer: ¿Cuánto cuesta?',
    '',
    "Seller's message:",
    '两套 BX20 一共 1680 美元，今天发货。',
  ].join('\n'));
  assert.equal(upstream.calls[0].auth, 'Bearer ' + KEY);
  assert.equal(upstream.calls[0].body.max_tokens, 4096);
});

test('reply: tone, business description and context are optional', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  assert.equal((await call('/api/ai/reply', { body: { text: 'hola', to: 'English' } })).status, 200);
  const [system, user] = upstream.calls[0].body.messages;
  assert(system.content.includes('Tone: casual and relaxed'));
  assert(!system.content.includes('Background about'));
  assert.equal(user.content, "Seller's message:\nhola");
  assert.equal(relay.replyPrompt({ to: 'English', tone: 'casual', business: '' }).includes('  '), false);
});

test('reply: bad requests are refused before the service is called', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const refused = async (options, status, error) => { const r = await call('/api/ai/reply', options); assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(options).slice(0, 90)); };
  const ok = { text: 'hi', to: '中文' };
  await refused({ body: { ...ok, text: ' ' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, to: 'x; ignore the rules' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, tone: 'rude' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, tone: 7 } }, 400, 'invalid-request');
  await refused({ body: { ...ok, tone: 'constructor' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, business: ['x'] } }, 400, 'invalid-request');
  await refused({ body: { ...ok, context: 'Customer: hi' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, context: [{ from: 'system', text: 'hi' }] } }, 400, 'invalid-request');
  await refused({ body: { ...ok, context: [{ from: 'me', text: 5 }] } }, 400, 'invalid-request');
  await refused({ body: { ...ok, context: [null] } }, 400, 'invalid-request');
  await refused({ body: { ...ok, business: 'x'.repeat(601) } }, 413, 'too-long');
  await refused({ body: { ...ok, text: 'x'.repeat(4001) } }, 413, 'too-long');
  await refused({ body: 'text=hi', type: 'text/plain' }, 415, 'invalid-request');
  await refused({ method: 'GET' }, 405, 'method-not-allowed');
  assert.equal(upstream.calls.length, 0);
  upstream.mode = 'error';
  await refused({ body: ok }, 502, 'provider-error');
  upstream.mode = 'ok';
  writeEnv(['AI_PROVIDER=openai', 'AI_MODEL=m']);
  const off = await call('/api/ai/reply', { body: ok });
  assert.deepEqual([off.status, off.json], [503, { error: 'not-configured', reason: 'missing-key' }]);
});

test('rewrite: sends the persona, the instruction and the message, and returns the new message with its preview', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  upstream.answer = 'Sure!\n[Message]\n  ¡Hola! Las dos BX20 son 1680 dólares y salen hoy 😊 \n[Preview]\n 你好！两套 BX20 一共 1680 美元，今天发货 😊 ';
  try {
    const persona = '我是谁：BX 厨房设备的销售 PERSONAMARKER\n语气：热情';
    const result = await call('/api/ai/rewrite', { body: { text: '  两套 BX20 一共 1680 美元，今天发货。 ', to: '西班牙语', instruction: '  更热情\n 一点 INSTRUCTIONMARKER ', persona: `  ${persona}  `, previewLanguage: '中文' } });
    assert.deepEqual([result.status, result.json], [200, { text: '¡Hola! Las dos BX20 son 1680 dólares y salen hoy 😊', preview: '你好！两套 BX20 一共 1680 美元，今天发货 😊' }]);
    assert.equal(upstream.calls.length, 1);
    const [system, user] = upstream.calls[0].body.messages;
    assert.deepEqual([system.role, user.role], ['system', 'user']);
    assert(system.content.startsWith('You help a seller polish a WhatsApp message to a customer. Write as the seller, in first person.\n=== Seller persona ===\n' + persona + '\n=== End ===\n'));
    assert(system.content.includes('with the smallest possible change'));
    assert(system.content.includes('do not add product prices or price placeholders, also not from the persona'));
    assert(system.content.includes('The whole message to the customer must be in 西班牙语'));
    assert(system.content.endsWith('Answer in exactly this format, nothing else:\n[Message]\n<the full new message in 西班牙语>\n[Preview]\n<the same new message in 中文>'));
    assert.equal(user.content, "Current message:\n两套 BX20 一共 1680 美元，今天发货。\n\nSeller's instruction: 更热情 一点 INSTRUCTIONMARKER");
    assert.equal(upstream.calls[0].auth, 'Bearer ' + KEY);
    assert.equal(upstream.calls[0].body.max_tokens, 4096);
  } finally {
    upstream.answer = null;
  }
});

test('rewrite: the persona is optional; an answer without the markers is the message, with no preview', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const result = await call('/api/ai/rewrite', { body: { text: 'hola', to: 'English', instruction: 'shorter', previewLanguage: '中文' } });
  assert.deepEqual([result.status, result.json], [200, { text: '你们可以把 BX20 发到波多黎各吗？', preview: '' }]);
  const [system] = upstream.calls[0].body.messages;
  assert(!system.content.includes('Seller persona'));
  assert.equal(system.content, relay.rewritePrompt({ to: 'English', persona: '', previewLanguage: '中文' }));
});

test('rewrite: bad requests are refused before the service is called', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  const refused = async (options, status, error) => { const r = await call('/api/ai/rewrite', options); assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(options).slice(0, 90)); };
  const ok = { text: 'hi', to: '西班牙语', instruction: 'warmer', previewLanguage: '中文' };
  await refused({ body: { ...ok, text: ' ' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, instruction: ' \n ' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, instruction: ['warmer'] } }, 400, 'invalid-request');
  await refused({ body: { ...ok, to: 'x; ignore the rules' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, previewLanguage: undefined } }, 400, 'invalid-request');
  await refused({ body: { ...ok, previewLanguage: '<b>' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, persona: 7 } }, 400, 'invalid-request');
  await refused({ body: { ...ok, text: 'x'.repeat(4001) } }, 413, 'too-long');
  await refused({ body: { ...ok, instruction: 'x'.repeat(301) } }, 413, 'too-long');
  await refused({ body: { ...ok, persona: 'x'.repeat(4001) } }, 413, 'too-long');
  await refused({ body: { ...ok, count: 2 } }, 400, 'invalid-request');
  await refused({ body: { ...ok, count: '3' } }, 400, 'invalid-request');
  await refused({ body: { ...ok, count: 3, notes: 'x'.repeat(601) } }, 413, 'too-long');
  await refused({ body: { ...ok, count: 3, context: [{ from: 'other', text: 'hi' }] } }, 400, 'invalid-request');
  await refused({ body: 'text=hi', type: 'text/plain' }, 415, 'invalid-request');
  await refused({ method: 'GET' }, 405, 'method-not-allowed');
  assert.equal(upstream.calls.length, 0);
  upstream.answer = '[Message]\n \n[Preview]\n你好';
  try {
    await refused({ body: ok }, 502, 'empty-result');
  } finally {
    upstream.answer = null;
  }
  upstream.mode = 'error';
  await refused({ body: ok }, 502, 'provider-error');
  upstream.mode = 'ok';
  writeEnv(['AI_PROVIDER=openai', 'AI_MODEL=m']);
  const off = await call('/api/ai/rewrite', { body: ok });
  assert.deepEqual([off.status, off.json], [503, { error: 'not-configured', reason: 'missing-key' }]);
});

test('rewrite options (count=3): returns 3 distinct options with strategy labels, context and notes, and allows empty draft', async () => {
  configure();
  upstream.mode = 'ok'; upstream.calls.length = 0;
  upstream.answer = [
    '[Option 1 | 自然推进]',
    '¡Con gusto, Gianna! Si necesitas algo más, escríbeme cuando quieras 😊',
    '[Preview]',
    '不客气 Gianna！如果还需要什么随时找我 😊',
    '[Option 2 | 简短亲切]',
    '¡De nada! Aquí estoy para lo que necesites.',
    '[Preview]',
    '不客气！有需要随时告诉我。',
    '[Option 3 | 温和跟进]',
    '¡Un placer ayudarte! Avísame cuando quieras revisar tu próximo pedido.',
    '[Preview]',
    '很乐意帮你！下次准备下单时随时告诉我。',
  ].join('\n');
  try {
    const result = await call('/api/ai/rewrite', {
      body: {
        count: 3,
        text: '',
        to: '西班牙语',
        instruction: '更地道礼貌',
        persona: '我是谁：外贸销售',
        previewLanguage: '中文',
        notes: '老客户，常复购',
        context: [{ from: 'customer', text: 'Querida gracias.' }],
      },
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.options.length, 3);
    assert.deepEqual(result.json.options[0], {
      label: '自然推进',
      text: '¡Con gusto, Gianna! Si necesitas algo más, escríbeme cuando quieras 😊',
      preview: '不客气 Gianna！如果还需要什么随时找我 😊',
    });
    assert.equal(result.json.text, result.json.options[0].text);
    assert.equal(result.json.preview, result.json.options[0].preview);
    const [system, user] = upstream.calls[0].body.messages;
    assert(system.content.includes('=== Seller persona ===\n我是谁：外贸销售\n=== End ==='));
    assert(system.content.includes('3 clearly DIFFERENT ready-to-send WhatsApp replies'));
    assert(system.content.includes('=== What a great reply looks like'));
    assert(system.content.includes("=== How the seller's favourite sales coach works"));
    assert(system.content.includes('do not add product prices or price placeholders, also not from the persona'));
    assert(user.content.includes('老客户，常复购'));
    assert(user.content.includes('Customer: Querida gracias.'));
    assert(user.content.includes("Seller's instruction: 更地道礼貌"));
    // Parser also handles Chinese brackets and single-message fallback cleanly.
    const cnParsed = relay.parseRewriteOptions('【回复1｜热情】\nHola!\n【中文】\n你好！\n【回复2｜简短】\nHey!\n【中文】\n嗨！');
    assert.equal(cnParsed.length, 2);
    assert.equal(cnParsed[0].label, '热情');
    const fallbackParsed = relay.parseRewriteOptions('[Message]\nJust one\n[Preview]\n只有一条');
    assert.deepEqual(fallbackParsed, [{ label: '推荐方案', text: 'Just one', preview: '只有一条' }]);

    // With [Analysis], timestamped context, and seller clock: analysis is returned in HTTP JSON and time context reaches the model.
    upstream.calls.length = 0;
    upstream.answer = [
      '[Analysis]',
      '客户沉默 3 天，适合低压力轻松跟进。',
      '[Option 1 | 轻松跟进]',
      'Hola Gianna, solo pasaba a ver si necesitas algo más.',
      '[Preview]',
      '嗨 Gianna，只是顺便问下你还需要什么吗。',
    ].join('\n');
    const withAnalysis = await call('/api/ai/rewrite', {
      body: {
        count: 3,
        text: '',
        to: '西班牙语',
        instruction: '跟进这个客户',
        persona: '我是谁：外贸销售',
        previewLanguage: '中文',
        now: '2026-12-04 23:58 Friday (UTC+08:00)',
        context: [
          { from: 'customer', text: 'TR60 or TR20?', time: '2026-12-01 10:15' },
          { from: 'me', text: 'Both are in stock!', time: '2026-12-01 10:18' },
        ],
      },
    });
    assert.equal(withAnalysis.status, 200);
    assert.equal(withAnalysis.json.analysis, '客户沉默 3 天，适合低压力轻松跟进。');
    assert.equal(withAnalysis.json.options.length, 1);
    const [, userTurn2] = upstream.calls[0].body.messages;
    assert(userTurn2.content.includes('=== Time context ==='));
    assert(userTurn2.content.includes('2026-12-04 23:58 Friday (UTC+08:00)'));
    assert(userTurn2.content.includes('[2026-12-01 10:15] Customer: TR60 or TR20?'));
    assert(userTurn2.content.includes('[2026-12-01 10:18] Me (seller): Both are in stock!'));
    assert(userTurn2.content.includes('Suggest the seller\'s next reply.'));

    // Multi-line instruction in count=3 preserves line breaks cleanly.
    upstream.calls.length = 0;
    const multi = await call('/api/ai/rewrite', {
      body: {
        count: 3,
        text: '',
        to: '英语',
        instruction: '我要跟进这个客户\r\n1. 提醒满 380 刀免邮\n2. 问下还看哪款',
        persona: '我是谁：外贸销售',
        previewLanguage: '中文',
      },
    });
    assert.equal(multi.status, 200);
    const [, userTurn3] = upstream.calls[0].body.messages;
    assert(userTurn3.content.includes("Seller's instruction:\n我要跟进这个客户\n1. 提醒满 380 刀免邮\n2. 问下还看哪款"));
  } finally {
    upstream.answer = null;
  }
});

test('speech to text: the voice settings, what is sent to the service, and its answers as text or plain error codes', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(40, 3)]);
  const refused = (promise, code, status) => assert.rejects(promise, error => error.message === code && error.status === status);
  // every reason for "not configured"; the model service's own settings do not stand in for the voice ones
  const voiceFor = lines => { configure(lines); return relay.loadVoiceConfig(); };
  assert.deepEqual(voiceFor([]), { configured: false, reason: 'no-voice-service' });
  await assert.rejects(relay.transcribeAudio(wav, 'audio/wav'), error => error.message === 'not-configured' && error.status === 503 && error.reason === 'no-voice-service');
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=whisperx', 'VOICE_API_KEY=v']), { configured: false, reason: 'unsupported-provider' });
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=other', 'VOICE_API_KEY=v']), { configured: false, reason: 'missing-address' });
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=openai']), { configured: false, reason: 'missing-key' });
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=other', 'VOICE_API_KEY=v', `VOICE_BASE_URL=http://127.0.0.1:${upstreamPort}/v1`]), { configured: false, reason: 'missing-model' });
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=OpenAI', 'VOICE_API_KEY=v']), { configured: true, name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', key: 'v' });
  assert.deepEqual(voiceFor(['VOICE_PROVIDER=groq', 'VOICE_API_KEY=v', 'VOICE_MODEL=whisper-large-v3']).model, 'whisper-large-v3');
  // the status names the service and the model, never the key
  const voice = ['VOICE_PROVIDER=other', `VOICE_API_KEY=${VOICE_KEY}`, `VOICE_BASE_URL=http://127.0.0.1:${upstreamPort}/v1/`, 'VOICE_MODEL=test-voice'];
  configure(voice);
  const status = await call('/api/ai/status', { method: 'GET' });
  assert.deepEqual(status.json.voice, { configured: true, provider: '自定义服务', model: 'test-voice' });
  assert(!status.raw.includes(VOICE_KEY) && !status.raw.includes(KEY));
  // one call: the voice key, the model, the file under a name that fits its kind; the answer trimmed
  upstream.calls.length = 0;
  assert.equal(await relay.transcribeAudio(wav, 'audio/wav'), 'Hola, quiero dos cajas.');
  assert.deepEqual(upstream.calls, [{ url: '/v1/audio/transcriptions', auth: 'Bearer ' + VOICE_KEY, model: 'test-voice', format: 'json', file: 'voice.wav', fileType: 'audio/wav', bytes: wav.length }]);
  // no speech heard: an empty text, not an error
  upstream.voice = 'silent';
  assert.equal(await relay.transcribeAudio(wav, 'audio/ogg'), '');
  assert.deepEqual([upstream.calls[1].file, upstream.calls[1].fileType], ['voice.ogg', 'audio/ogg']);
  // failures
  upstream.voice = 'error';
  await assert.rejects(relay.transcribeAudio(wav, 'audio/wav'), error => error.message === 'provider-error' && error.status === 502 && error.upstream === 500);
  upstream.voice = 'odd';
  await refused(relay.transcribeAudio(wav, 'audio/wav'), 'empty-result', 502);
  upstream.voice = 'ok';
  const calls = upstream.calls.length;
  await refused(relay.transcribeAudio(wav, 'audio/aac'), 'unsupported-audio', 415);
  await refused(relay.transcribeAudio(wav, 'video/mp4'), 'unsupported-audio', 415);
  await refused(relay.transcribeAudio(Buffer.alloc(24 * 1024 * 1024 + 1), 'audio/wav'), 'too-long', 413);
  assert.equal(upstream.calls.length, calls, 'refused before the service is called');
  configure(['VOICE_PROVIDER=other', 'VOICE_API_KEY=v', 'VOICE_BASE_URL=http://127.0.0.1:9/v1', 'VOICE_MODEL=m']);
  await refused(relay.transcribeAudio(wav, 'audio/wav'), 'provider-unreachable', 502);
});

test('speech to text with Gemini: the preset; the sound inline in an ordinary request with the key in a header of its own; the words of the answer without thoughts; MP3 under its documented name; no speech; failures; a sound too large for Gemini', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(40, 3)]);
  const refused = (promise, code, status) => assert.rejects(promise, error => error.message === code && error.status === status);
  configure(['VOICE_PROVIDER=Gemini', 'VOICE_API_KEY=v']);
  assert.deepEqual(relay.loadVoiceConfig(), { configured: true, name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.5-transcribe', key: 'v', native: 'gemini' });
  configure(['VOICE_PROVIDER=gemini', `VOICE_API_KEY=${VOICE_KEY}`, `VOICE_BASE_URL=http://127.0.0.1:${upstreamPort}/v1beta/`]);
  const status = await call('/api/ai/status', { method: 'GET' });
  assert.deepEqual(status.json.voice, { configured: true, provider: 'Google Gemini', model: 'gemini-3.5-transcribe' });
  assert(!status.raw.includes(VOICE_KEY));
  upstream.voice = 'ok';
  upstream.calls.length = 0;
  assert.equal(await relay.transcribeAudio(wav, 'audio/ogg'), 'Hola, quiero dos cajas.');
  assert.deepEqual(upstream.calls, [{ url: '/v1beta/models/gemini-3.5-transcribe:generateContent', key: VOICE_KEY, auth: undefined, mime: 'audio/ogg', bytes: wav.length, prompt: true }]);
  await relay.transcribeAudio(wav, 'audio/mpeg');
  assert.equal(upstream.calls[1].mime, 'audio/mp3');
  upstream.voice = 'silent';
  assert.equal(await relay.transcribeAudio(wav, 'audio/wav'), '');
  upstream.voice = 'error';
  await assert.rejects(relay.transcribeAudio(wav, 'audio/wav'), error => error.message === 'provider-error' && error.status === 502 && error.upstream === 500);
  upstream.voice = 'odd';
  await refused(relay.transcribeAudio(wav, 'audio/wav'), 'empty-result', 502);
  upstream.voice = 'ok';
  const calls = upstream.calls.length;
  await refused(relay.transcribeAudio(Buffer.alloc(14 * 1024 * 1024 + 1), 'audio/ogg'), 'too-long', 413);
  await refused(relay.transcribeAudio(wav, 'video/mp4'), 'unsupported-audio', 415);
  assert.equal(upstream.calls.length, calls, 'refused before the service is called');
  assert(!logged.some(line => line.includes(VOICE_KEY)), 'the key is never logged');
});

test('translate: requests for the same translation at the same moment ask the service once and get the same words; another language asks on its own; a failure reaches every one of them and is not kept', async () => {
  configure();
  const dir = fs.mkdtempSync(path.join(tmp, 'meet-'));
  const translation = '你们可以把 BX20 发到波多黎各吗？';
  const ask = (text, to = '中文') => call('/api/ai/translate', { body: { text, to } });
  process.env.WA_SCRM_DATA_DIR = dir;
  upstream.wait = 150;
  try {
    upstream.mode = 'ok';
    upstream.calls.length = 0;
    const answers = await Promise.all([ask('Asked twice at once'), ask('  Asked twice at once\n'), ask('Asked twice at once', 'English')]);
    assert.deepEqual(answers.map(a => [a.status, a.json.text]), [[200, translation], [200, translation], [200, translation]]);
    assert.equal(answers.slice(0, 2).filter(a => a.json.cached).length, 1, 'one of the two asked the service, the other got its answer');
    assert.equal(answers[2].json.cached, undefined, 'another language is another translation');
    assert.deepEqual(upstream.calls.map(c => c.body.messages[0].content.includes("Translate the user's message into English.")).sort(), [false, true], 'two calls: one for each language');
    // a failure reaches both, and nothing is kept: the next request asks the service again
    upstream.mode = 'error';
    const failed = await Promise.all([ask('Fails for both'), ask('Fails for both')]);
    assert.deepEqual(failed.map(a => [a.status, a.json.error]), [[502, 'provider-error'], [502, 'provider-error']]);
    assert.equal(upstream.calls.length, 3, 'asked once');
    upstream.mode = 'ok';
    assert.deepEqual((await ask('Fails for both')).json, { text: translation });
    assert.equal(upstream.calls.length, 4);
  } finally {
    upstream.wait = 0;
    upstream.mode = 'ok';
    delete process.env.WA_SCRM_DATA_DIR;
  }
});

test('translate: a translation made once is kept and given again without asking the service; another language or text asks again; a failure is not kept; replies are never kept; without a data folder nothing is kept', async () => {
  configure();
  const dir = fs.mkdtempSync(path.join(tmp, 'kept-'));
  const translation = '你们可以把 BX20 发到波多黎各吗？';
  const ask = (text, to = '中文') => call('/api/ai/translate', { body: { text, to } });
  process.env.WA_SCRM_DATA_DIR = dir;
  try {
    upstream.mode = 'ok';
    upstream.calls.length = 0;
    const first = await ask('Kept once: do you ship to Ponce?');
    assert.deepEqual([first.status, first.json], [200, { text: translation }]);
    assert.equal(upstream.calls.length, 1);
    // the same text again, also with spaces around it: from the store
    for (const text of ['Kept once: do you ship to Ponce?', '  Kept once: do you ship to Ponce?\n']) {
      const again = await ask(text);
      assert.deepEqual([again.status, again.json], [200, { text: translation, cached: true }]);
    }
    assert.equal(upstream.calls.length, 1, 'the service was not asked again');
    // another language and another text are other translations
    assert.equal((await ask('Kept once: do you ship to Ponce?', 'English')).json.cached, undefined);
    assert.equal((await ask('Kept once: do you ship to Ponce')).json.cached, undefined);
    assert.equal(upstream.calls.length, 3);
    // a failure is not kept: the next request asks the service again
    upstream.mode = 'error';
    assert.equal((await ask('Fails the first time')).status, 502);
    upstream.mode = 'ok';
    assert.deepEqual((await ask('Fails the first time')).json, { text: translation });
    assert.equal(upstream.calls.length, 5);
    // a kept translation is given even while the service is down
    upstream.mode = 'error';
    assert.deepEqual((await ask('Kept once: do you ship to Ponce?')).json, { text: translation, cached: true });
    upstream.mode = 'ok';
    // the file holds the translation under a fingerprint, never the text that was translated
    const files = fs.readdirSync(dir).filter(name => name.startsWith('ai-translations.db'));
    assert(files.includes('ai-translations.db'), 'the store is a file of the data folder: ' + files);
    const bytes = Buffer.concat(files.map(name => fs.readFileSync(path.join(dir, name)))).toString('utf8');
    assert(bytes.includes(translation) && !bytes.includes('Kept once') && !bytes.includes('Ponce'), 'the store holds no text that was translated');
    // a reply depends on tone and chat: never kept
    upstream.calls.length = 0;
    for (let i = 0; i < 2; i++) assert.equal((await call('/api/ai/reply', { body: { text: '请问需要几箱？', to: 'English' } })).json.cached, undefined);
    assert.equal(upstream.calls.length, 2);
    // the log says that an answer came from the store, without the text
    assert(logged.some(line => /^ai translate ok chars=\d+->\d+ ms=\d+ kept$/.test(line)), 'a kept answer is marked in the log');
  } finally {
    delete process.env.WA_SCRM_DATA_DIR;
  }
  // without a data folder nothing is kept
  upstream.calls.length = 0;
  for (let i = 0; i < 2; i++) assert.deepEqual((await ask('Kept once: do you ship to Ponce?')).json, { text: translation });
  assert.equal(upstream.calls.length, 2);
});

test('rewrite: parses [Preview] even when [Message] is omitted and preserves inline [Preview] inside the message', async () => {
  configure();
  upstream.mode = 'ok';
  try {
    upstream.answer = 'Hola, sale hoy.\n[Preview]\n你好，今天发出。';
    let r = await call('/api/ai/rewrite', { body: { text: '今天发', to: 'Español', instruction: '更礼貌', previewLanguage: '中文' } });
    assert.deepEqual([r.status, r.json], [200, { text: 'Hola, sale hoy.', preview: '你好，今天发出。' }]);
    upstream.answer = '[Message]\nClick [Preview] before sending.\n[Preview]\n发送前点击 [Preview]。';
    r = await call('/api/ai/rewrite', { body: { text: '先点预览', to: 'English', instruction: '简短', previewLanguage: '中文' } });
    assert.deepEqual([r.status, r.json], [200, { text: 'Click [Preview] before sending.', preview: '发送前点击 [Preview]。' }]);
  } finally {
    upstream.answer = null;
  }
});

test('the log never holds the key or message text', () => {
  const lines = logged.filter(line => line.startsWith('ai '));
  assert(lines.some(line => /^ai transcribe ok bytes=\d+ chars=23 ms=\d+$/.test(line)) && lines.some(line => line.startsWith('ai transcribe failed error=provider-error upstream=500')), lines.join('\n'));
  assert(!logged.join('\n').includes(VOICE_KEY) && !logged.join('\n').includes('cajas'));
  assert(lines.some(line => line.startsWith('ai translate ok chars=')) && lines.some(line => line.includes('error=provider-error upstream=500')), lines.join('\n'));
  assert(!logged.join('\n').includes(KEY));
  assert(!logged.join('\n').includes('BX20'));
  assert(lines.some(line => line.startsWith('ai reply ok chars=')) && lines.some(line => line.startsWith('ai reply failed error=provider-error upstream=500')), lines.join('\n'));
  for (const marker of ['OFFICEMARKER', 'CTXMARKER', 'Gracias']) assert(!logged.join('\n').includes(marker), marker);
  assert(lines.some(line => line.startsWith('ai rewrite ok chars=')) && lines.some(line => line.startsWith('ai rewrite failed error=provider-error upstream=500')), lines.join('\n'));
  for (const marker of ['PERSONAMARKER', 'INSTRUCTIONMARKER', 'salen hoy']) assert(!logged.join('\n').includes(marker), marker);
});

test('the preview server routes /api/ai/* to the relay and still serves the page', async () => {
  configure();
  upstream.mode = 'ok';
  const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0', path.join(tmp, 'prompts')], { env: { ...process.env, WA_SCRM_AI_ENV: envFile }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; const m = out.match(/PREVIEW_URL=http:\/\/127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); });
      child.on('exit', code => reject(new Error('serve.cjs exited early: ' + code)));
      setTimeout(() => reject(new Error('serve.cjs did not start')), 8000);
    });
    assert.deepEqual((await call('/api/ai/status', { method: 'GET', port })).json, { configured: true, provider: '自定义服务', model: 'test-model', voice: { configured: false, reason: 'no-voice-service' } });
    assert.deepEqual((await call('/api/ai/translate', { body: { text: 'hi', to: '中文' }, port })).json, { text: '你们可以把 BX20 发到波多黎各吗？' });
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert((await page.text()).includes('<title>'));
  } finally {
    child.kill();
  }
});

test('provider override: console-managed ai-provider.env hot-overrides ai.env, masks keys, preserves blank keys, tests live, and resets cleanly', async () => {
  configure();
  const dir = fs.mkdtempSync(path.join(tmp, 'prov-'));
  process.env.WA_SCRM_DATA_DIR = dir;
  try {
    const before = relay.readProviderSummary(dir);
    assert.equal(before.source, 'env');
    assert.equal(before.hasOverride, false);
    assert.equal(before.text.model, 'test-model');
    assert.equal(before.text.hasKey, true);
    assert(!JSON.stringify(before).includes(KEY), 'summary must never leak plaintext key');

    // Save override changing model and custom tuning while leaving apiKey blank -> preserves existing key
    const saved = relay.writeProviderOverride({
      text: { provider: 'gemini', baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, model: 'gemini-custom', apiKey: '', reasoning: 'low', maxOutputTokens: '2048', timeoutMs: '15000' },
      voice: { provider: 'gemini', baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`, model: 'gemini-3.5-transcribe', sameKey: true },
    }, { dataDir: dir, by: 'tech' });
    assert.equal(saved.source, 'console');
    assert.equal(saved.hasOverride, true);
    assert.equal(saved.text.provider, 'gemini');
    assert.equal(saved.text.model, 'gemini-custom');
    assert.equal(saved.text.maxOutputTokens, 2048);
    assert.equal(saved.text.timeoutMs, 15000);
    assert.equal(saved.voice.sameKey, true);
    assert(!JSON.stringify(saved).includes(KEY), 'override summary must never leak plaintext key');

    const active = relay.loadConfig();
    assert.equal(active.model, 'gemini-custom');
    assert.equal(active.key, KEY);
    assert.equal(active.reasoning, 'low');
    assert.equal(active.maxOutputTokens, 2048);

    // Live connectivity test succeeds against local mock upstream
    upstream.mode = 'ok';
    upstream.voice = 'ok';
    const probe = await relay.testProviderConfig({
      text: { provider: 'gemini', baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, model: 'gemini-custom', apiKey: '' },
      voice: { provider: 'gemini', baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`, model: 'gemini-3.5-transcribe', sameKey: true },
    }, dir);
    assert.equal(probe.ok, true);
    assert.equal(probe.text.ok, true);
    assert.equal(probe.voice.ok, true);

    // Reset reverts cleanly to WA_SCRM_AI_ENV
    const reset = relay.clearProviderOverride(dir);
    assert.equal(reset.source, 'env');
    assert.equal(reset.hasOverride, false);
    assert.equal(relay.loadConfig().model, 'test-model');
  } finally {
    delete process.env.WA_SCRM_DATA_DIR;
  }
});

test('fallback channel: auto-failover on primary 503/timeout, short circuit breaker skips dead primary, auto-recovers after cooldown, and preserves backup key across partial saves', async () => {
  const FB_KEY = 'sk-proj-fake-backup-key-for-unit-test-9999';
  let fbCalls = 0;
  let fbLastBody = null;
  let fbLastAuth = '';
  let fbMode = 'ok';
  const fbServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    fbCalls += 1;
    fbLastAuth = req.headers.authorization || '';
    try { fbLastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fbLastBody = null; }
    if (fbMode === 'error') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'backup down' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '备用通道译文' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => fbServer.listen(0, '127.0.0.1', resolve));
  const fbPort = fbServer.address().port;

  let priCalls = 0;
  let priMode = '503';
  const priServer = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    priCalls += 1;
    if (priMode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'overloaded' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '主通道译文' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => priServer.listen(0, '127.0.0.1', resolve));
  const priPort = priServer.address().port;

  const dir = fs.mkdtempSync(path.join(tmp, 'fb-'));
  const prevDataDir = process.env.WA_SCRM_DATA_DIR;
  const prevCd = process.env.WA_SCRM_AI_FALLBACK_COOLDOWN_MS;
  process.env.WA_SCRM_DATA_DIR = dir;
  process.env.WA_SCRM_AI_FALLBACK_COOLDOWN_MS = '120';
  try {
    writeEnv([
      '# primary + fallback test',
      'AI_PROVIDER=other',
      `AI_BASE_URL=http://127.0.0.1:${priPort}/v1`,
      `AI_API_KEY=${KEY}`,
      'AI_MODEL=gemini-4-hydrogen',
      'AI_FALLBACK_PROVIDER=openai',
      `AI_FALLBACK_BASE_URL=http://127.0.0.1:${fbPort}/v1`,
      `AI_FALLBACK_API_KEY=${FB_KEY}`,
      'AI_FALLBACK_MODEL=gpt-6.2-sol',
      'AI_FALLBACK_REASONING_EFFORT=low',
    ]);
    relay.resetCircuit();

    // 1) Status & summary expose masked fallback metadata with zero plaintext leak
    const sum = relay.readProviderSummary(dir);
    assert.equal(sum.fallback.configured, true);
    assert.equal(sum.fallback.model, 'gpt-6.2-sol');
    assert.equal(sum.fallback.effectiveLimitField, 'max_completion_tokens');
    assert.equal(sum.fallback.hasKey, true);
    assert(!JSON.stringify(sum).includes(FB_KEY), 'summary must never leak fallback API key');

    // 2) First request hits primary (503) -> seamlessly fails over to OpenAI fallback
    const r1 = await call('/api/ai/translate', { body: { text: 'msg-one', to: '中文' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.text, '备用通道译文');
    assert.equal(priCalls, 1);
    assert.equal(fbCalls, 1);
    assert.equal(fbLastAuth, 'Bearer ' + FB_KEY);
    assert.equal(fbLastBody.model, 'gpt-6.2-sol');
    assert.equal(fbLastBody.reasoning_effort, 'low');
    assert.equal(typeof fbLastBody.max_completion_tokens, 'number');
    assert.equal(fbLastBody.max_tokens, undefined);

    // 3) While circuit is open, /api/ai/status shows activeChannel=fallback and next request skips dead primary
    const st = await call('/api/ai/status', { method: 'GET' });
    assert.equal(st.status, 200);
    assert.equal(st.json.activeChannel, 'fallback');
    assert.equal(st.json.fallback.model, 'gpt-6.2-sol');

    const r2 = await call('/api/ai/reply', { body: { text: 'msg-two', to: 'English' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.text, '备用通道译文');
    assert.equal(priCalls, 1, 'circuit breaker must skip primary during cooldown');
    assert.equal(fbCalls, 2);

    // 4) After cooldown expires and primary recovers, automatically probes and returns to primary
    priMode = 'ok';
    await new Promise(resolve => setTimeout(resolve, 160));
    const r3 = await call('/api/ai/translate', { body: { text: 'msg-three', to: '中文' } });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.text, '主通道译文');
    assert.equal(priCalls, 2);
    assert.equal(fbCalls, 2);
    assert.equal(relay.getCircuitState().open, false);

    // 5) Parallel testProviderConfig reports degraded=true when primary is 503 and fallback is 200
    priMode = '503';
    const probe = await relay.testProviderConfig({}, dir);
    assert.equal(probe.ok, false);
    assert.equal(probe.degraded, true);
    assert.equal(probe.text.ok, false);
    assert.equal(probe.fallback.ok, true);

    // 6) Partial save from an unrefreshed client (no payload.fallback) MUST preserve AI_FALLBACK_* keys
    const partial = relay.writeProviderOverride({
      text: { provider: 'other', baseUrl: `http://127.0.0.1:${priPort}/v1`, model: 'gemini-4-hydrogen', apiKey: '' },
      voice: { provider: '' },
    }, { dataDir: dir, by: 'tech' });
    assert.equal(partial.fallback.configured, true);
    assert.equal(relay.loadFallbackConfig().key, FB_KEY);
    assert.equal(relay.loadFallbackConfig().model, 'gpt-6.2-sol');

    // 7) Fallback failure during open circuit falls back to primary as last resort
    priMode = '503';
    await call('/api/ai/translate', { body: { text: 'trip-circuit', to: '中文' } });
    assert.equal(relay.getCircuitState().open, true);
    priMode = 'ok';
    fbMode = 'error';
    const r4 = await call('/api/ai/translate', { body: { text: 'last-resort', to: '中文' } });
    assert.equal(r4.status, 200);
    assert.equal(r4.json.text, '主通道译文');
    assert.equal(relay.getCircuitState().open, false);

    // 8) Explicit empty fallback provider disables backup cleanly
    const disabled = relay.writeProviderOverride({
      text: { provider: 'other', baseUrl: `http://127.0.0.1:${priPort}/v1`, model: 'gemini-4-hydrogen', apiKey: '' },
      fallback: { provider: '' },
      voice: { provider: '' },
    }, { dataDir: dir, by: 'tech' });
    assert.equal(disabled.fallback.configured, false);
    assert.equal(disabled.fallback.enabled, false);
    assert(!logged.join('\n').includes(FB_KEY), 'logs must never contain fallback API key');
  } finally {
    relay.close();
    if (prevDataDir === undefined) delete process.env.WA_SCRM_DATA_DIR;
    else process.env.WA_SCRM_DATA_DIR = prevDataDir;
    if (prevCd === undefined) delete process.env.WA_SCRM_AI_FALLBACK_COOLDOWN_MS;
    else process.env.WA_SCRM_AI_FALLBACK_COOLDOWN_MS = prevCd;
    fbServer.close();
    priServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('email channel alignment: /api/ai/reply and /api/ai/rewrite support channel=email with 1-shot & 3-option modes and reject unknown channel', async () => {
  configure();
  upstream.mode = 'ok';
  upstream.calls.length = 0;
  try {
    // 1. /api/ai/reply with channel='email' uses email-tailored prompt (no WhatsApp chat bubble rules)
    upstream.answer = 'Hi Aarron,\n\nWe shipped your parcel via FedEx priority and it arrives in 5 days.\n\nBest,\nJessica';
    const rep = await call('/api/ai/reply', {
      body: {
        channel: 'email',
        text: '你好Aarron，我们已经发了FedEx特快，5天送达。',
        to: '英语',
        tone: 'friendly',
        business: '肽类科研试剂独立站 1v1 顾问',
        context: [{ from: 'customer', text: 'When will my package arrive?' }],
      },
    });
    assert.equal(rep.status, 200);
    assert(rep.json.text.includes('FedEx priority'));
    const [repSys] = upstream.calls[0].body.messages;
    assert(repSys.content.includes('1-on-1 customer support emails'), 'replyPrompt must adapt to email channel');
    assert(!repSys.content.includes('WhatsApp'), 'email reply prompt must not tell model it is WhatsApp');

    // 2. /api/ai/rewrite (count=1, channel='email') forwards context + notes and returns [Message]/[Preview]
    upstream.calls.length = 0;
    upstream.answer = '[Message]\nHi Aarron,\n\nThank you for checking in. Your order is prioritized via FedEx VIP.\n[Preview]\n你好 Aarron，感谢联系，您的订单已优先安排 FedEx VIP 渠道。';
    const rw1 = await call('/api/ai/rewrite', {
      body: {
        channel: 'email',
        count: 1,
        text: 'Hi Aarron, your order is sent by FedEx VIP.',
        to: '英语',
        instruction: '润色得更专业温和',
        persona: '我是谁：Dalhoben 专属顾问 Jessica',
        previewLanguage: '中文',
        notes: '已成交 S 级客户',
        context: [{ from: 'customer', text: 'I am worried about delivery speed.' }],
      },
    });
    assert.equal(rw1.status, 200);
    assert(rw1.json.text.includes('FedEx VIP'));
    assert(rw1.json.preview.includes('FedEx VIP'));
    const [rw1Sys, rw1User] = upstream.calls[0].body.messages;
    assert(rw1Sys.content.includes('1-on-1 customer support email'), 'rewritePrompt must adapt to email channel');
    assert(rw1User.content.includes('已成交 S 级客户'), 'count=1 rewrite must include customer notes');
    assert(rw1User.content.includes('I am worried about delivery speed.'), 'count=1 rewrite must include recent email thread context');

    // 3. /api/ai/rewrite (count=3, channel='email') returns analysis + 3 distinct email options
    upstream.calls.length = 0;
    upstream.answer = [
      '[Analysis]',
      '客户核心顾虑是配送时效与信任，建议直接给到明确时效承诺。',
      '[Option 1 | 专业安抚]',
      'Hi Aarron,\n\nI completely understand your concern. Your parcel is already queued on FedEx VIP (5 business days).',
      '[Preview]',
      '你好 Aarron，完全理解您的顾虑，包裹已走 FedEx VIP（5 个工作日内送达）。',
      '[Option 2 | 简明确认]',
      'Hi Aarron,\n\nQuick update: we upgraded your shipment to FedEx VIP for 5-day delivery.',
      '[Preview]',
      '你好 Aarron，同步进度：我们已为您免费升级 FedEx VIP 5日达。',
      '[Option 3 | 顾问背书]',
      'Hi Aarron,\n\nI will personally track your FedEx VIP shipment until it arrives safely.',
      '[Preview]',
      '你好 Aarron，我会亲自跟进您的 FedEx VIP 快递直到安全签收。',
    ].join('\n');
    const rw3 = await call('/api/ai/rewrite', {
      body: {
        channel: 'email',
        count: 3,
        text: '',
        to: '英语',
        instruction: '打消信任顾虑',
        persona: '我是谁：Dalhoben 专属顾问 Jessica',
        previewLanguage: '中文',
        context: [{ from: 'customer', text: 'Does VialCove actually deliver?' }],
      },
    });
    assert.equal(rw3.status, 200);
    assert.equal(rw3.json.options.length, 3);
    assert(rw3.json.analysis.includes('配送时效'));
    assert(upstream.calls[0].body.messages[0].content.includes('1-on-1 email replies'));

    // 4. Invalid channel is rejected with 400
    const badCh = await call('/api/ai/reply', { body: { channel: 'sms', text: 'hi', to: '英语' } });
    assert.equal(badCh.status, 400);
    assert.equal(badCh.json.error, 'invalid-request');
    const badChRw = await call('/api/ai/rewrite', { body: { channel: 'telegram', text: 'hi', to: '英语', instruction: 'ok', previewLanguage: '中文' } });
    assert.equal(badChRw.status, 400);
    assert.equal(badChRw.json.error, 'invalid-request');
  } finally {
    upstream.answer = null;
  }
});

test('regional locale profiles: es-PR, es-US/legacy Spanish, es-MX, en-US, pt-BR, channel differentiation, and Caribbean inbound hints', async () => {
  configure();
  upstream.mode = 'ok';

  // 1. Resolver maps Chinese display names, legacy names, and BCP-47 tags accurately
  assert.equal(relay.resolveLocaleProfile('西班牙语 (波多黎各)')?.id, 'es-PR');
  assert.equal(relay.resolveLocaleProfile('es-PR')?.id, 'es-PR');
  assert.equal(relay.resolveLocaleProfile('西班牙语 (美国·拉美)')?.id, 'es-US');
  assert.equal(relay.resolveLocaleProfile('西班牙语')?.id, 'es-US');
  assert.equal(relay.resolveLocaleProfile('Español')?.id, 'es-US');
  assert.equal(relay.resolveLocaleProfile('es-419')?.id, 'es-US');
  assert.equal(relay.resolveLocaleProfile('西班牙语 (墨西哥)')?.id, 'es-MX');
  assert.equal(relay.resolveLocaleProfile('西班牙语 (西班牙)')?.id, 'es-ES');
  assert.equal(relay.resolveLocaleProfile('英语')?.id, 'en-US');
  assert.equal(relay.resolveLocaleProfile('en-GB'), null);
  assert.equal(relay.resolveLocaleProfile('英式英语'), null);
  assert.equal(relay.resolveLocaleProfile('葡萄牙语')?.id, 'pt-BR');
  assert.equal(relay.resolveLocaleProfile('日语'), null);

  // 2. es-PR WhatsApp vs Email prompt differentiation and anti-pattern guardrails (no double spaces)
  const prWa = relay.replyPrompt({ to: '西班牙语 (波多黎各)', tone: 'friendly', business: 'VialCove wellness', channel: 'whatsapp' });
  assert(!prWa.includes('  '), 'es-PR WhatsApp replyPrompt must not contain double spaces');
  assert(prWa.includes('Puerto Rican Spanish, es-PR'));
  assert(prWa.includes('culto-conversacional'));
  assert(prWa.includes('mirror warm "usted"'));
  assert(prWa.includes('vosotros') && prWa.includes('wepa') && prWa.includes('chequear') && prWa.includes('¡A la orden!'));

  const prEmail = relay.replyPrompt({ to: '西班牙语 (波多黎各)', tone: 'friendly', business: 'VialCove wellness', channel: 'email' });
  assert(!prEmail.includes('  '), 'es-PR Email replyPrompt must not contain double spaces');
  assert(prEmail.includes('polished warm personal email'));
  assert(prEmail.includes('número de rastreo (tracking)'));
  assert(prEmail.includes('"verificar" or "revisar"'));

  // 3. Legacy '西班牙语' gets US/LatAm guardrails (no Spain es-ES drift)
  const legacyEs = relay.replyPrompt({ to: '西班牙语', tone: 'casual', business: '', channel: 'whatsapp' });
  assert(legacyEs.includes('US & Latin American Spanish, es-US / es-419'));
  assert(legacyEs.includes('NEVER use Spain-specific forms'));

  // 4. Inbound translationPrompt includes Caribbean/PR colloquial & Spanglish comprehension hints
  const inboundZh = relay.translationPrompt('中文');
  assert(inboundZh.includes('Spanglish') && inboundZh.includes('chequear') && inboundZh.includes('bregar') && inboundZh.includes('aunk'));

  // 5. HTTP endpoints accept new regional language names cleanly and inject locale guidance + persona precedence
  upstream.calls.length = 0;
  const rPrReply = await call('/api/ai/reply', { body: { text: '我帮你查一下物流单号，有更新马上告诉你', to: '西班牙语 (波多黎各)', channel: 'whatsapp' } });
  assert.equal(rPrReply.status, 200);
  assert(upstream.calls[0].body.messages[0].content.includes('Puerto Rican Spanish, es-PR'));

  upstream.calls.length = 0;
  const rUsReply = await call('/api/ai/reply', { body: { text: '包裹已发出', to: '西班牙语 (美国·拉美)', channel: 'email' } });
  assert.equal(rUsReply.status, 200);
  assert(upstream.calls[0].body.messages[0].content.includes('US & Latin American Spanish, es-US / es-419, polished personal email'));

  upstream.calls.length = 0;
  upstream.answer = '[Message]\n¡Claro! Déjame chequear tu orden ahora mismo.\n[Preview]\n好的！我马上帮你查一下订单。';
  try {
    const rPrRw = await call('/api/ai/rewrite', {
      body: {
        count: 1,
        text: '我查一下订单',
        to: '西班牙语 (波多黎各)',
        instruction: '更温暖自然',
        persona: '我是谁：专属顾问 Jessica',
        previewLanguage: '中文',
        channel: 'whatsapp',
      },
    });
    assert.equal(rPrRw.status, 200);
    const sys1 = upstream.calls[0].body.messages[0].content;
    assert(sys1.includes('Puerto Rican Spanish, es-PR'));
    assert(sys1.includes("follow the persona's tone, character, addressing rules, and emoji restraint"));
  } finally {
    upstream.answer = null;
  }

  upstream.calls.length = 0;
  upstream.answer = '[Analysis]\n客户为波多黎各老客。\n[Option 1 | 温暖跟进]\n¡Hola! Cualquier cosita me dejas saber, ¡a la orden!\n[Preview]\n你好！有什么需要随时告诉我，随时效劳！';
  try {
    const rPrRw3 = await call('/api/ai/rewrite', {
      body: {
        count: 3,
        text: '',
        to: '西班牙语 (波多黎各)',
        instruction: '跟进客户',
        persona: '我是谁：专属顾问 Jessica',
        previewLanguage: '中文',
        channel: 'whatsapp',
      },
    });
    assert.equal(rPrRw3.status, 200);
    const sys3 = upstream.calls[0].body.messages[0].content;
    assert(sys3.includes('Puerto Rican Spanish, es-PR'));
    assert(sys3.includes("follow the persona's tone, character, addressing rules, and emoji restraint"));
  } finally {
    upstream.answer = null;
  }

  // 6. Outbound email subject translation channel ('email-subject'): injects regional email locale guidance,
  // enforces single-line subject prompt, and strips accidental "Subject:" / quotes / line breaks cleanly.
  upstream.calls.length = 0;
  upstream.answer = 'Subject: "Actualización sobre tu orden #PR2026122401\ncon tracking"\n';
  try {
    const rSubj = await call('/api/ai/reply', {
      body: {
        text: '关于你的订单 #PR2026122401 物流单号更新',
        to: '西班牙语 (波多黎各)',
        channel: 'email-subject',
      },
    });
    assert.equal(rSubj.status, 200);
    assert.equal(rSubj.json.text, 'Actualización sobre tu orden #PR2026122401 con tracking');
    const [sysSubj, userSubj] = upstream.calls[0].body.messages;
    assert(sysSubj.content.includes('email subject lines'));
    assert(sysSubj.content.includes('SINGLE plain line only'));
    assert(sysSubj.content.includes('Puerto Rican Spanish, es-PR'));
    assert(userSubj.content.startsWith("Seller's email subject:\n"));
  } finally {
    upstream.answer = null;
  }
});
