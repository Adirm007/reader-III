import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { assertGeminiSchema } from './fixtures/gemini-schema.mjs';

const scope = vm.createContext({ setTimeout, clearTimeout, AbortController });
for (const path of ['reader-env.js', 'reader-schema-dialect.js', 'reader-llm-gateway.js']) {
  vm.runInContext(readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'), scope);
}
const modules = scope.__ReaderIIIModules;
const dialect = modules.schemaDialect;
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const same = (actual, expected) => assert.deepStrictEqual(clone(actual), expected);

/* 回归样本（fixtures/schema-samples.json）：Reader-II 语义适配发出的真实 schema，Vertex AI / Gemini 曾因其中的整数 enum 回 400。
 * Reader-III 没有语义适配，这些 schema 只当作方言收窄的测试数据：五个容器槽、批量分析与工具参数里的映射表。 */
const SAMPLES = JSON.parse(readFileSync(new URL('./fixtures/schema-samples.json', import.meta.url), 'utf8'));
const SLOTS = Object.keys(SAMPLES.slots);
const REF = SAMPLES.ref;
const ROOTS_SCHEMA = { type: 'object', additionalProperties: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] }, minItems: 1 } };

function adaptation() {
  return {
    buildRequest: async (slot) => ({ jsonSchema: clone(SAMPLES.slots[slot]) }),
    buildBatchRequest: async () => ({ jsonSchema: clone(SAMPLES.batch) }),
  };
}

/* 沿 schema 的结构（properties / items / anyOf）收集出现过的关键字。 */
function keywords(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  Object.keys(node).forEach((key) => out.add(key));
  Object.values(node.properties || {}).forEach((child) => keywords(child, out));
  if (node.items) keywords(node.items, out);
  (node.anyOf || []).forEach((child) => keywords(child, out));
  return out;
}

function objects(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'object') out.push(node);
  Object.values(node.properties || {}).forEach((child) => objects(child, out));
  if (node.items) objects(node.items, out);
  (node.anyOf || []).forEach((child) => objects(child, out));
  return out;
}

/* Gemini 照收窄后的 schema 回的映射：没有 version，枚举换算表是 JSON 文本。 */
const GEMINI_REPLY = {
  slot: 'characters', rootRef: REF, containerKind: 'object', name: { from: 'key' },
  fields: { favor: { path: ['好感度'], transform: { type: 'enum', values: '{"友好":80,"敌对":10}' } }, present: { path: ['在场'] } },
};
const MAPPING = {
  version: 1, slot: 'characters', rootRef: REF, containerKind: 'object', name: { from: 'key' },
  fields: { favor: { path: ['好感度'], transform: { type: 'enum', values: { 友好: 80, 敌对: 10 } } }, present: { path: ['在场'] } },
};

test('报错原样：映射 schema 的整数 enum 不再发给 Gemini，回包补回 version、解回枚举换算表', async () => {
  const request = await adaptation().buildRequest('characters', REF);
  same(request.jsonSchema.value.properties.version, { type: 'integer', enum: [1] });
  const { envelope, plan } = dialect.fitEnvelope(request.jsonSchema, 'gemini');
  assertGeminiSchema(envelope.value);
  assert.equal(envelope.name, 'reader_mapping_characters');
  assert.equal(envelope.value.properties.version, undefined);
  assert.ok(!envelope.value.required.includes('version'));
  const values = envelope.value.properties.fields.properties.favor.properties.transform.properties.values;
  assert.equal(values.type, 'string');
  assert.match(values.description, /写成 JSON 文本，结构 \{"type":"object","minProperties":1,"additionalProperties":/);
  same(JSON.parse(dialect.reviveText(JSON.stringify(GEMINI_REPLY), plan)), MAPPING);
  /* 收窄不改调用方手里的原 schema */
  same(request.jsonSchema.value.properties.version, { type: 'integer', enum: [1] });
  assert.equal(request.jsonSchema.value.properties.fields.properties.favor.properties.transform.properties.values.type, 'object');
});

test('五个容器槽与批量分析的映射 schema 收窄后 Gemini 都收得下；只能是 {} 的 fields 不让模型写，回包补回', async () => {
  const llm = adaptation();
  for (const slot of SLOTS) {
    const { envelope } = dialect.fitEnvelope((await llm.buildRequest(slot, REF)).jsonSchema, 'gemini');
    assertGeminiSchema(envelope.value, slot);
    assert.equal(envelope.strict, false, slot);
  }
  const batch = await llm.buildBatchRequest();
  assertGeminiSchema(dialect.fitEnvelope(batch.jsonSchema, 'gemini').envelope.value, 'batch');
  const tasks = dialect.fitEnvelope((await llm.buildRequest('tasks', REF)).jsonSchema, 'gemini');
  assert.equal(tasks.envelope.value.properties.fields, undefined);
  const reply = { slot: 'tasks', rootRef: REF, containerKind: 'object', name: { from: 'key' } };
  same(JSON.parse(dialect.reviveText('```json\n' + JSON.stringify(reply) + '\n```', tasks.plan)), { ...reply, version: 1, fields: {} });
  /* 已经合规范的回复原样通过 */
  same(JSON.parse(dialect.reviveText(JSON.stringify(MAPPING), dialect.fitEnvelope((await llm.buildRequest('characters', REF)).jsonSchema, 'gemini').plan)), MAPPING);
});

test('Claude 方言：不留数值与长度约束，对象一律封闭，数字 enum 照留', async () => {
  const request = await adaptation().buildRequest('characters', REF);
  const { envelope, plan } = dialect.fitEnvelope(request.jsonSchema, 'anthropic');
  const used = keywords(envelope.value);
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'maxItems', 'minProperties']) assert.ok(!used.has(key), key);
  assert.ok(objects(envelope.value).every((node) => node.additionalProperties === false));
  same(envelope.value.properties.version, { enum: [1], type: 'integer' });
  assert.equal(envelope.value.properties.name.properties.path.minItems, 1);
  assert.match(envelope.value.properties.name.properties.path.description, /约束 \{"maxItems":12\}/);
  same(JSON.parse(dialect.reviveText(JSON.stringify({ ...GEMINI_REPLY, version: 1 }), plan)), MAPPING);
});

test('OpenAI 一族原样发；不满足 strict 子集时显式关掉 strict，调用方写 false 时不改回去', async () => {
  const request = await adaptation().buildRequest('characters', REF);
  const fitted = dialect.fitEnvelope(request.jsonSchema, 'openai');
  same(fitted.envelope.value, clone(request.jsonSchema.value));
  assert.equal(fitted.envelope.strict, false);
  assert.equal(fitted.plan, null);
  const strictOk = { name: 'x', value: { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string', enum: ['1'] } } } };
  assert.equal(dialect.fitEnvelope(strictOk, 'openai').envelope.strict, true);
  assert.equal(dialect.fitEnvelope({ ...strictOk, strict: false }, 'openai').envelope.strict, false);
  assert.equal(dialect.strictCompatible({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }), false);
});

test('按落地的上游判断方言：原生来源优先，OpenAI 兼容反代与聚合按模型名', () => {
  for (const [target, expected] of [
    [{ chat_completion_source: 'vertexai', model: 'gemini-3-pro' }, 'gemini'],
    [{ chat_completion_source: 'vertexai', model: 'claude-opus-5-5' }, 'anthropic'],
    [{ chat_completion_source: 'makersuite', model: '' }, 'gemini'],
    [{ chat_completion_source: 'claude', model: 'claude-fable-5-2' }, 'anthropic'],
    [{ chat_completion_source: 'custom', custom_api_format: 'gemini_generate_content', model: 'x' }, 'gemini'],
    [{ chat_completion_source: 'custom', custom_api_format: 'claude_messages', model: 'x' }, 'anthropic'],
    [{ chat_completion_source: 'opencode', opencode_api_format: 'gemini', model: 'x' }, 'gemini'],
    [{ chat_completion_source: 'custom', model: 'gemini-3-pro-preview' }, 'gemini'],
    [{ chat_completion_source: 'openrouter', model: 'google/gemini-3-pro' }, 'gemini'],
    [{ chat_completion_source: 'openai', model: 'gpt-5.5' }, 'openai'],
    [{ chat_completion_source: 'deepseek', model: 'deepseek-chat' }, 'openai'],
    [{}, 'openai'],
  ]) assert.equal(dialect.dialectOf(target), expected, JSON.stringify(target));
});

test('外来的 JSON Schema（MCP 工具常见写法）收窄后 Gemini 都收得下，回包解回原结构', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
    $defs: { tag: { type: 'string', pattern: '^#', format: 'uri' }, node: { type: 'object', properties: { child: { $ref: '#/$defs/node' } } } },
    properties: {
      tags: { type: 'array', items: { $ref: '#/$defs/tag' }, uniqueItems: true },
      mode: { const: 'fast', default: 'fast' },
      level: { oneOf: [{ type: 'integer', enum: [1, 2, 3] }, { type: 'null' }] },
      flag: { type: ['boolean', 'null'] },
      tree: { $ref: '#/$defs/node' },
      pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
      extra: { type: 'object', additionalProperties: { type: 'string' } },
      blank: { type: 'string', enum: ['', 'x'] },
      on: { const: true },
      both: { allOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, { properties: { b: { type: 'number', exclusiveMinimum: 0 } } }] },
      any: {},
      '': { type: 'string' },
    },
    required: ['mode', 'tags', 'on'],
    additionalProperties: false,
  };
  const { schema: lowered, plan } = dialect.lower(schema, 'gemini');
  assertGeminiSchema(lowered);
  const props = lowered.properties;
  same(props.mode, { type: 'string', enum: ['fast'] });
  same(props.level, { type: 'integer', minimum: 1, maximum: 3, description: '约束 {"enum":[1,2,3]}', nullable: true });
  same(props.flag, { type: 'boolean', nullable: true });
  assert.match(props.tags.items.description, /约束 \{"pattern":"\^#","format":"uri"\}/);
  assert.equal(props.on, undefined, '只能是 true 的必填属性由复原补回');
  same(Object.keys(props.both.properties), ['a', 'b']);
  same(props.both.required, ['a']);
  assert.equal(props[''], undefined);
  for (const key of ['pair', 'extra', 'any']) assert.equal(props[key].type, 'string', key);
  assert.equal(props.tree.properties.child.type, 'string', '递归引用改写成 JSON 文本');
  const reply = { mode: 'fast', tags: ['#a'], level: 2, tree: { child: '{"child":{}}' }, pair: '["a",1]', extra: '{"k":"v"}', any: '42' };
  same(dialect.revive(reply, plan), { mode: 'fast', tags: ['#a'], level: 2, tree: { child: { child: {} } }, pair: ['a', 1], extra: { k: 'v' }, any: 42, on: true });
});

test('酒馆主连接是 Vertex AI 时，发出的 responseSchema 不带整数 enum，回包按原结构复原', async () => {
  const request = await adaptation().buildRequest('characters', REF);
  let body;
  const ctx = { mainApi: 'openai', getRequestHeaders: () => ({ 'X-CSRF-Token': 'fixture' }) };
  const gateway = modules.createLlmGateway({
    host: { SillyTavern: { getContext: () => ctx }, fetch: async (url, options) => {
      assert.equal(url, '/api/backends/chat-completions/generate');
      body = JSON.parse(options.body);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(GEMINI_REPLY) } }] });
    } },
    hostImport: async () => ({
      oai_settings: { chat_completion_source: 'vertexai', vertexai_model: 'gemini-3-pro' },
      getChatCompletionModel: () => 'gemini-3-pro',
      createGenerationParameters: async (settings, model, type, messages, options) => ({
        generate_data: { chat_completion_source: settings.chat_completion_source, model, messages, json_schema: options.jsonSchema },
      }),
    }),
  });
  const text = await gateway.generate({ system: 'Return JSON', userInput: '映射角色容器', jsonSchema: request.jsonSchema, route: 'memory', maxChatHistory: 0, shouldSilence: true });
  assert.equal(body.chat_completion_source, 'vertexai');
  assert.equal(body.json_schema.name, 'reader_mapping_characters');
  assertGeminiSchema(body.json_schema.value);
  same(JSON.parse(text), MAPPING);
});

test('Gemini 通道的原生工具声明收窄后发出，工具参数回包解回原结构，调用方的工具定义不变', async () => {
  let body;
  const ctx = { mainApi: 'openai', getRequestHeaders: () => ({}) };
  const args = { roots: '{"characters":["角色"]}', mappings: { characters: { name: { from: 'key' }, fields: { favor: { path: ['好感'], transform: { type: 'enum', values: '{"友好":80}' } } } } } };
  const gateway = modules.createLlmGateway({
    host: { SillyTavern: { getContext: () => ctx }, fetch: async (_url, options) => {
      body = JSON.parse(options.body);
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'map_fields', arguments: JSON.stringify(args) } },
      ] } }] });
    } },
  });
  const tools = [
    { type: 'function', function: { name: 'map_fields', description: '映射字段', parameters: { type: 'object', properties: { roots: ROOTS_SCHEMA, mappings: clone(SAMPLES.mappingsSchema) }, required: ['roots'] } } },
    { type: 'function', function: { name: 'ping', description: '自检', parameters: { type: 'object', properties: {} }, strict: false } },
  ];
  const original = clone(tools);
  const reply = await gateway.chatTools({
    route: 'agent', api: { source: 'makersuite', model: 'gemini-3-flash', apiurl: 'https://generativelanguage.googleapis.com', key: 'k' },
    messages: [{ role: 'user', content: '映射字段' }], tools,
  });
  assert.equal(body.chat_completion_source, 'makersuite');
  assertGeminiSchema(body.tools[0].function.parameters, 'map_fields');
  same(body.tools[1].function, { name: 'ping', description: '自检' });
  same(tools, original);
  same(JSON.parse(reply.toolCalls[0].arguments), {
    roots: { characters: ['角色'] },
    mappings: { characters: { name: { from: 'key' }, fields: { favor: { path: ['好感'], transform: { type: 'enum', values: { 友好: 80 } } } } } },
  });
  /* 对话记录里保留模型的原话，下一轮原样带回 */
  assert.equal(reply.message.tool_calls[0].function.arguments, JSON.stringify(args));
});
