// プロバイダ非依存のAI呼び出し。Structured Outputs(構造化出力)で必ずJSONを得る。
// - openai / custom : chat/completions の response_format=json_schema(strict)
// - anthropic       : output_config.format=json_schema で構造化出力を得る(ツール強制は Claude 5.5 以降が 400 で拒否する)
// - gemini          : generateContent の responseMimeType + responseJsonSchema で構造化出力を得る

/**
 * 拡張が期待する応答スキーマを動詞名リストから生成する。
 * AIは reply(自然文) と actions(動詞の列) を返す。
 * 動詞ごとに引数の形が異なるため、args は JSON文字列(argsJson)として受け取り、
 * strictなStructured Outputsの制約(全プロパティrequired/additionalProperties:false)を満たす。
 */
// @term: verb-registry  (用語定義: glossary/extension/verb-registry.md。enum がレジストリを強制する)
export function buildResponseSchema(verbNames) {
  const verbEnum = verbNames.length ? verbNames : ['noop'];
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      reply: {
        type: 'string',
        description: 'ユーザーへの日本語の自然文での応答。実行した/する操作の要約も含める。',
      },
      actions: {
        type: 'array',
        description: 'ページに対して順番に実行する操作(動詞)の列。操作不要なら空配列。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            verb: {
              type: 'string',
              enum: verbEnum,
              description: '実行する動詞。必ずレジストリの動詞から選ぶ。',
            },
            argsJson: {
              type: 'string',
              description: 'この動詞へ渡す引数オブジェクトのJSON文字列。引数が無ければ "{}"。',
            },
            reason: {
              type: 'string',
              description: 'この操作を行う理由(短く)。',
            },
          },
          required: ['verb', 'argsJson', 'reason'],
        },
      },
    },
    required: ['reply', 'actions'],
  };
}
// @endterm: verb-registry

const SCHEMA_NAME = 'page_agent_plan';

// エラー文言のローカライズ用フォールバック。SW は呼び出し時に t() を渡してユーザー言語へ
// 解決する。t 未指定(Node テスト等)では下の英語フォールバックを使う(Node互換のため chrome 非依存)。
const AI_FALLBACK_EN = {
  'ai.err.apiError': '{provider} API error {status}: {body}',
  'ai.err.emptyResponse': 'The AI response was empty.',
  'ai.err.geminiEmpty': 'The Gemini response was empty. finishReason={reason}',
  'ai.err.anthropicStopped': 'The Claude response ended without a usable answer. stop_reason={reason}',
  'ai.err.bodyReadFailed': '(failed to read body)',
  'ai.err.jsonParseDetail':
    'JSON parse error: {message}\nText around the error:\n>>> {snippet}\n>>> {indicator}\nOriginal response (partial): {head}...',
  'ai.err.jsonParseSimple': 'JSON parse error: {message}. Original response: {content}',
};

function fallbackT(key, vars) {
  const tpl = AI_FALLBACK_EN[key] || key;
  return String(tpl).replace(/\{(\w+)\}/g, (m, name) =>
    vars && Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m
  );
}

/**
 * AIを呼び出して構造化された計画(reply + actions)を得る。
 * @returns {Promise<{reply:string, actions:Array<{verb,args,reason}>, raw:object}>}
 */
export async function callAI({ ai, messages, verbNames, t }) {
  const tr = typeof t === 'function' ? t : fallbackT;
  const schema = buildResponseSchema(verbNames);
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      let parsed;
      if (ai.provider === 'anthropic') {
        parsed = await callAnthropic({ ai, messages, schema, t: tr });
      } else if (ai.provider === 'gemini') {
        parsed = await callGemini({ ai, messages, schema, t: tr });
      } else {
        parsed = await callOpenAICompatible({ ai, messages, schema, t: tr });
      }
      // argsJson を実際のオブジェクトへ復元する。
      const actions = Array.isArray(parsed.actions)
        ? parsed.actions.map((a) => ({
            verb: a.verb,
            reason: a.reason || '',
            args: safeParseJson(a.argsJson),
          }))
        : [];
      return { reply: parsed.reply || '', actions, raw: parsed };
    } catch (err) {
      lastError = err;
      console.warn(`AI call attempt ${attempt} failed: ${err.message || err}. Retrying...`);
    }
  }
  throw lastError;
}

/**
 * 候補選択専用スキーマ。choice は候補キー + 'none' の enum(閉じた選択)で、自由入力の余地を与えない。
 * ワークフロー実行で「文脈で選ぶ」手順や、対象が見つからない/曖昧な手順の解決にだけ使う。
 */
export function buildChoiceSchema(keys) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      choice: {
        type: 'string',
        enum: [...(Array.isArray(keys) ? keys : []), 'none'],
        description: '選んだ候補のキー。適切な候補が無ければ none。',
      },
      reason: { type: 'string', description: '選んだ根拠(短く)。' },
    },
    required: ['choice', 'reason'],
  };
}

// 候補選択1回あたりの上限。応答の無い呼び出しで自動実行が「実行中」のまま止まり続けないようにする。
export const AI_CHOICE_TIMEOUT_MS = 45000;

/**
 * AI に候補キーを1つ選ばせる。
 * @returns {Promise<{choice:string, reason:string}>} choice は keys のいずれか、または 'none'
 */
export async function callAIChoice({ ai, messages, keys, t, timeoutMs = AI_CHOICE_TIMEOUT_MS }) {
  const tr = typeof t === 'function' ? t : fallbackT;
  const schema = buildChoiceSchema(keys);
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      let parsed;
      const signal = AbortSignal.timeout(timeoutMs);
      if (ai.provider === 'anthropic') parsed = await callAnthropic({ ai, messages, schema, t: tr, signal });
      else if (ai.provider === 'gemini') parsed = await callGemini({ ai, messages, schema, t: tr, signal });
      else parsed = await callOpenAICompatible({ ai, messages, schema, t: tr, signal });
      // enum を守らない応答(プロバイダの strict 非対応等)も none に落として閉じた選択を保証する。
      const choice = keys.includes(parsed?.choice) ? parsed.choice : 'none';
      return { choice, reason: String(parsed?.reason || '') };
    } catch (err) {
      lastError = err;
      console.warn(`AI choice attempt ${attempt} failed: ${err.message || err}. Retrying...`);
    }
  }
  throw lastError;
}

function safeParseJson(s) {
  if (s == null) return {};
  if (typeof s === 'object') return s;
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * JSON を POST する。新しい世代のモデルは temperature を受け付けず 400 を返す(推論が有効な OpenAI の
 * モデル、Claude 4.7 以降)ので、その場合だけ temperature を外して 1 回送り直す。
 */
async function postJson(url, headers, body, signal) {
  const send = (payload) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal,
    });
  const res = await send(body);
  if (res.status !== 400 || !('temperature' in body)) return res;
  const reason = await res.clone().text().catch(() => '');
  if (!/temperature/i.test(reason)) return res;
  const { temperature: _unsupported, ...rest } = body;
  return send(rest);
}

// ---- OpenAI互換 (OpenAI / 任意のOpenAI互換エンドポイント) ----
async function callOpenAICompatible({ ai, messages, schema, t = fallbackT, signal }) {
  const url = `${trimSlash(ai.baseUrl || 'https://api.openai.com/v1')}/chat/completions`;
  const body = {
    model: ai.model,
    temperature: typeof ai.temperature === 'number' ? ai.temperature : 0,
    // 推論を切ると temperature 0 が効き、応答も速い(既定モデル gpt-6-luna の既定は medium)
    ...(ai.model === 'gpt-6-luna' ? { reasoning_effort: 'none' } : {}),
    messages,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: SCHEMA_NAME,
        strict: true,
        schema,
      },
    },
  };
  const res = await postJson(url, { Authorization: `Bearer ${ai.apiKey}` }, body, signal);
  if (!res.ok) {
    throw new Error(t('ai.err.apiError', { provider: 'OpenAI', status: res.status, body: await safeText(res, t) }));
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error(t('ai.err.emptyResponse'));
  return cleanAndParseJson(content, t);
}

// ---- Anthropic (output_config.format の Structured Outputs) ----
// temperature を受け付けるのは 4.6 世代まで。以降のモデルは 0 でも 400 を返すので最初から送らない。
const ANTHROPIC_TEMPERATURE_MODELS = /^claude-(?:opus|sonnet|haiku)-4-[56](?:-|$)/;

async function callAnthropic({ ai, messages, schema, t = fallbackT, signal }) {
  const url = 'https://api.anthropic.com/v1/messages';
  // system メッセージは Anthropic では top-level の system へ分離する。
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const convo = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));

  const model = ai.anthropicModel || 'claude-sonnet-5-6';
  const body = {
    model,
    // 思考を切れないモデルでは思考もこの上限に含まれる。小さいと答えの JSON が途中で切れる。
    max_tokens: 16000,
    ...(ANTHROPIC_TEMPERATURE_MODELS.test(model)
      ? { temperature: typeof ai.temperature === 'number' ? ai.temperature : 0 }
      : {}),
    system,
    messages: convo,
    output_config: {
      format: { type: 'json_schema', schema },
      // 既定モデルの既定は medium。閉じた動詞を選ぶだけの短い判断なので low で速く返す。
      ...(model === 'claude-sonnet-5-6' ? { effort: 'low' } : {}),
    },
  };
  const headers = {
    'x-api-key': ai.apiKey,
    'anthropic-version': '2023-06-01',
    // 拡張(ブラウザ)からの直接呼び出しを許可する。
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  const res = await postJson(url, headers, body, signal);
  if (!res.ok) {
    throw new Error(t('ai.err.apiError', { provider: 'Anthropic', status: res.status, body: await safeText(res, t) }));
  }
  const data = await res.json();
  // end_turn 以外(max_tokens / refusal / schema_enforcement_failed など)の本文はスキーマどおりとは限らない。
  // 途中で切れた操作の列を実行しないよう、理由を示して止める。
  const content = (data?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
  if (data?.stop_reason !== 'end_turn' || !content) {
    throw new Error(t('ai.err.anthropicStopped', { reason: data?.stop_reason || 'unknown' }));
  }
  return cleanAndParseJson(content, t);
}

// ---- Gemini (generateContent の Structured Outputs) ----
async function callGemini({ ai, messages, schema, t = fallbackT, signal }) {
  const model = geminiModelPath(ai.geminiModel || 'gemini-3.5-flash-lite');
  const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent`;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const body = {
    contents,
    generationConfig: {
      temperature: typeof ai.temperature === 'number' ? ai.temperature : 0,
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
      responseJsonSchema: withGeminiPropertyOrdering(schema),
    },
  };
  if (system) {
    body.systemInstruction = { parts: [{ text: system }] };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': ai.apiKey,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw new Error(t('ai.err.apiError', { provider: 'Gemini', status: res.status, body: await safeText(res, t) }));
  }
  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((p) => p.text || '').join('').trim();
  if (!content) {
    const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || 'unknown';
    throw new Error(t('ai.err.geminiEmpty', { reason }));
  }
  return cleanAndParseJson(content, t);
}

function trimSlash(s) {
  return String(s).replace(/\/+$/, '');
}

function geminiModelPath(model) {
  const name = String(model || 'gemini-3.5-flash-lite').trim();
  const path = name.startsWith('models/') ? name : `models/${name}`;
  return path.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function withGeminiPropertyOrdering(value) {
  if (Array.isArray(value)) return value.map(withGeminiPropertyOrdering);
  if (!value || typeof value !== 'object') return value;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    next[key] = withGeminiPropertyOrdering(child);
  }
  if (next.type === 'object' && next.properties && !next.propertyOrdering) {
    next.propertyOrdering = Object.keys(next.properties);
  }
  return next;
}

async function safeText(res, t = fallbackT) {
  try {
    return await res.text();
  } catch {
    return t('ai.err.bodyReadFailed');
  }
}

export function cleanAndParseJson(content, t = fallbackT) {
  let clean = content.trim();

  // 1. Markdown code blocks を除去
  if (clean.startsWith('```')) {
    clean = clean.replace(/^```[a-zA-Z0-9]*\n/, '').replace(/\n```$/, '').trim();
  }

  // 2. コントロール文字(改行やタブなど)をエスケープ
  let sanitized = '';
  let inString = false;
  let escape = false;

  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inString) {
      if (escape) {
        sanitized += c;
        escape = false;
      } else if (c === '\\') {
        sanitized += c;
        escape = true;
      } else if (c === '"') {
        sanitized += c;
        inString = false;
      } else {
        const code = c.charCodeAt(0);
        if (code < 32) {
          if (c === '\n') sanitized += '\\n';
          else if (c === '\r') sanitized += '\\r';
          else if (c === '\t') sanitized += '\\t';
          else if (c === '\b') sanitized += '\\b';
          else if (c === '\f') sanitized += '\\f';
          else {
            const hex = code.toString(16).padStart(4, '0');
            sanitized += '\\u' + hex;
          }
        } else {
          sanitized += c;
        }
      }
    } else {
      if (c === '"') {
        inString = true;
      }
      sanitized += c;
    }
  }

  try {
    return JSON.parse(sanitized);
  } catch (err) {
    console.error('JSON Parse failed. Original content:', content);
    console.error('Sanitized content:', sanitized);

    const posMatch = err.message.match(/at position (\d+)/);
    if (posMatch) {
      const pos = parseInt(posMatch[1], 10);
      const start = Math.max(0, pos - 50);
      const end = Math.min(sanitized.length, pos + 50);
      const snippet = sanitized.slice(start, end);
      const indicator = ' '.repeat(pos - start) + '^';
      throw new Error(
        t('ai.err.jsonParseDetail', {
          message: err.message,
          snippet,
          indicator,
          head: content.slice(0, 200),
        })
      );
    }
    throw new Error(t('ai.err.jsonParseSimple', { message: err.message, content }));
  }
}
