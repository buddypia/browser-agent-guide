// ai-client の候補選択(callAIChoice)の単体テスト。ネットワーク・課金なし(globalThis.fetch を差し替える)。
// bare node script: `node test/ai-client.test.mjs`

import assert from 'node:assert/strict';
import { callAIChoice } from '../lib/ai-client.js';
import { DEFAULT_SETTINGS, migrateAi } from '../lib/storage.js';

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`ok - ${name}`);
}

const realFetch = globalThis.fetch;
const realWarn = console.warn;
const ai = { provider: 'custom', apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' };
const messages = [{ role: 'user', content: 'pick' }];

// (1) 応答しない呼び出しは上限で打ち切って失敗にする(自動実行が「実行中」のまま止まり続けない)。
{
  let calls = 0;
  globalThis.fetch = (_url, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  };
  console.warn = () => {};
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout のタイマーはプロセスを生かさない
  try {
    const started = Date.now();
    await assert.rejects(callAIChoice({ ai, messages, keys: ['c0'], timeoutMs: 50 }), (e) => e.name === 'TimeoutError');
    assert.equal(calls, 2); // 1回だけ再試行する
    assert.ok(Date.now() - started < 2000);
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
  ok('callAIChoice は応答の無い呼び出しを timeoutMs で打ち切る');
}

// (2) 通常の応答は enum に閉じた選択として返す(enum 外は none)。
{
  const reply = (content) => async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  try {
    globalThis.fetch = reply(JSON.stringify({ choice: 'none', reason: '価格情報がない' }));
    assert.deepEqual(await callAIChoice({ ai, messages, keys: ['c0', 'c1'] }), { choice: 'none', reason: '価格情報がない' });
    globalThis.fetch = reply(JSON.stringify({ choice: 'c9', reason: 'x' }));
    assert.equal((await callAIChoice({ ai, messages, keys: ['c0', 'c1'] })).choice, 'none');
  } finally {
    globalThis.fetch = realFetch;
  }
  ok('callAIChoice は候補キーか none だけを返す');
}

// (3) temperature を拒否する 400 にだけ、temperature を外して送り直す。
{
  const sent = [];
  const choice = { choice: 'c0', reason: 'r' };
  const success = {
    openai: { choices: [{ message: { content: JSON.stringify(choice) } }] },
    anthropic: { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(choice) }] },
  };
  const server = (provider, message) => async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if ('temperature' in body) return new Response(JSON.stringify({ error: { message } }), { status: 400 });
    return new Response(JSON.stringify(success[provider]), { status: 200 });
  };
  console.warn = () => {};
  try {
    for (const provider of ['openai', 'anthropic']) {
      sent.length = 0;
      globalThis.fetch = server(provider, "Unsupported parameter: 'temperature'");
      const result = await callAIChoice({ ai: { ...ai, provider, anthropicModel: 'claude-sonnet-4-6', temperature: 0 }, messages, keys: ['c0'] });
      assert.equal(result.choice, 'c0');
      assert.deepEqual(sent.map((b) => 'temperature' in b), [true, false]);
    }
    sent.length = 0;
    globalThis.fetch = server('openai', 'invalid schema');
    await assert.rejects(callAIChoice({ ai, messages, keys: ['c0'] }), /400/);
    assert.ok(sent.every((b) => 'temperature' in b)); // 別の原因の 400 では外さない
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
  ok('temperature 非対応の 400 だけ、外して送り直す');
}

// (4) 停止する旧既定モデルの保存値は、OpenAI 本家に向いているときだけ後継へ移る。
{
  const saved = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
  assert.notEqual(DEFAULT_SETTINGS.ai.model, 'gpt-4o-mini');
  assert.equal(migrateAi(saved).model, DEFAULT_SETTINGS.ai.model);
  for (const model of ['gpt-4o', 'gpt-4.1', 'gpt-4.1-mini-2025-04-14', 'gpt-5-nano']) assert.equal(migrateAi({ ...saved, model }).model, 'gpt-6-luna');
  assert.equal(migrateAi({ ...saved, provider: 'custom' }).model, 'gpt-4o-mini');
  assert.equal(migrateAi({ ...saved, baseUrl: 'http://127.0.0.1:1234/v1' }).model, 'gpt-4o-mini');
  assert.equal(migrateAi({ ...saved, model: 'gpt-5.6-sol' }).model, 'gpt-5.6-sol');
  assert.equal(migrateAi(undefined).model, DEFAULT_SETTINGS.ai.model);
  ok('migrateAi は停止するモデルだけを後継へ移す');
}

// (5) Claude には output_config.format で頼む。ツール強制と temperature は新しいモデルが 400 で拒否する。
{
  const choice = { choice: 'c0', reason: 'r' };
  const sent = [];
  const respond = (reply) => async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  const call = (anthropicModel) => callAIChoice({ ai: { ...ai, provider: 'anthropic', anthropicModel, temperature: 0 }, messages, keys: ['c0'] });
  console.warn = () => {};
  try {
    // 思考ブロックが先に来ても本文だけを読む
    globalThis.fetch = respond({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(choice) }] });
    assert.equal((await call(DEFAULT_SETTINGS.ai.anthropicModel)).choice, 'c0');
    const [latest] = sent;
    assert.equal(latest.output_config.format.type, 'json_schema');
    assert.deepEqual(latest.output_config.format.schema.properties.choice.enum, ['c0', 'none']);
    for (const key of ['temperature', 'tools', 'tool_choice', 'thinking']) assert.ok(!(key in latest), `${key} は送らない`);
    await call('claude-sonnet-4-6');
    assert.equal(sent.at(-1).temperature, 0); // 決定性: 受け付ける世代には送る
    assert.ok(!('effort' in sent.at(-1).output_config)); // Haiku 4.5 などは effort を受け付けない
    // 途中で終わった応答は、本文が JSON として読めても使わない
    for (const reason of ['max_tokens', 'refusal', 'schema_enforcement_failed']) {
      globalThis.fetch = respond({ stop_reason: reason, content: [{ type: 'text', text: JSON.stringify(choice) }] });
      await assert.rejects(call(DEFAULT_SETTINGS.ai.anthropicModel), new RegExp(reason));
    }
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
  ok('Claude は output_config.format で呼び、途中で終わった応答を使わない');
}

console.log(`\n${passed} passed`);
