// Run: node --test tests/gwin-engine.test.cjs
// Which engine Gwin calls and where its key may go (supabase/functions/gwin/engine.ts).
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const source = readFileSync(join(__dirname, '../../supabase/functions/gwin/engine.ts'), 'utf8');
const engine = {};
new Function('exports', ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(engine);
const { engineFrom, requestFor, replyFrom } = engine;

test('the console row decides the engine, address, model and effort', () => {
  const e = engineFrom({ engine: 'openai', base_url: 'https://api.openai.com/v1/', model: 'gpt-x', effort: 'low', api_key: 'k1' }, 'env');
  assert.deepEqual(e, { kind: 'openai', base: 'https://api.openai.com/v1', key: 'k1', model: 'gpt-x', effort: 'low' });
  const { url, init } = requestFor(e, 'sys', 'hello', 100);
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, 'Bearer k1');
  const body = JSON.parse(init.body);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.max_completion_tokens, 100);
  assert.deepEqual(body.messages[0], { role: 'developer', content: 'sys' });
});

test('the secret key only goes to Anthropic itself', () => {
  const own = engineFrom({ engine: 'anthropic', model: 'claude-opus-5' }, 'env');
  assert.equal(own.key, 'env');
  assert.equal(requestFor(own, 's', 'u', 10).url, 'https://api.anthropic.com/v1/messages');
  assert.equal(engineFrom({ engine: 'anthropic', base_url: 'https://proxy.example.com', model: 'm' }, 'env'), null);
  assert.equal(engineFrom({ engine: 'openai', model: 'm' }, 'env'), null, 'no OpenAI key, no call');
});

test('anything but https, or an odd model name, is not called', () => {
  assert.equal(engineFrom({ engine: 'openai', base_url: 'http://api.openai.com/v1', model: 'm', api_key: 'k' }), null);
  assert.equal(engineFrom({ engine: 'openai', base_url: 'https://u:p@x.com', model: 'm', api_key: 'k' }), null);
  assert.equal(engineFrom({ engine: 'other', model: 'm', api_key: 'k' }), null);
  assert.equal(engineFrom({ engine: 'openai', model: 'a b', api_key: 'k' }), null);
});

test('only a finished answer counts', () => {
  const o = engineFrom({ engine: 'openai', model: 'm', api_key: 'k' });
  assert.equal(replyFrom(o, { choices: [{ finish_reason: 'stop', message: { content: 'CLEAR' } }] }), 'CLEAR');
  assert.equal(replyFrom(o, { choices: [{ finish_reason: 'length', message: { content: 'CLE' } }] }), null);
  assert.equal(replyFrom(o, { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }] }), null);
  const a = engineFrom({ engine: 'anthropic', model: 'm', api_key: 'k' });
  assert.equal(replyFrom(a, { content: [{ type: 'thinking' }, { type: 'text', text: 'FLAG x' }] }), 'FLAG x');
  assert.equal(replyFrom(a, { stop_reason: 'refusal', content: [] }), null);
});

test('a picture goes to OpenAI as a data URL', () => {
  const o = engineFrom({ engine: 'openai', model: 'm', api_key: 'k' });
  const body = JSON.parse(requestFor(o, 's', [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
    { type: 'text', text: 't' },
  ], 10).init.body);
  assert.deepEqual(body.messages[1].content[0], { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } });
});
