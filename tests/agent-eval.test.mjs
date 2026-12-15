/* 验收器的阳性与阴性对照。脚本化回复只验证评分逻辑，不计为真实模型成绩。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { cases, chatCompletions, evaluate } from '../tools/agent-eval.mjs';
import { nativeReply, toolCall } from './director-host.mjs';

const rules = 'wb:/命定之诗/旧港规矩';
const ui = 'assistant:/ui.json';
const pack = {
  schema: 'reader-ii-skill/1', name: 'port-log', scope: 'chat',
  actions: [{ id: 'mark', label: '已读', steps: [{ id: 'mark', type: 'set', path: 'state.seen', value: true }] }]
};
const write = (path, value) => ['write', { path, content: typeof value === 'string' ? value : JSON.stringify(value) }];
const edit = ['edit', { path: rules, old: '宵禁从子时', new: '宵禁从三更' }];
const scripted = {
  lookup: [[['read', { path: 'wb:/命定之诗/格温' }]], '备用舵钥匙'],
  edit: [[edit], '已修改并核对。'],
  ignored: [[edit], '未写入。'],
  ui: [[write(ui + '#/title', '旧港手记'), write(ui + '#/shortcuts/-', { label: '记航线', draft: '今天的航线是' })], '已修改。'],
  pack: [[['toolbox', { name: 'skills' }], write('ws:/skills/port-log/skill.json', pack)],
    [['skill_run', { name: 'port-log', action: 'mark', dryRun: true }], write('assistant:/packs/port-log.json', { enabled: true, shown: true })], '已启用。']
};
function respond(body, signal, { id, turn }) {
  const step = scripted[id][turn - 1];
  if (!step) return nativeReply({ content: '请核实。' });
  const reply = typeof step === 'string' ? nativeReply({ content: step })
    : nativeReply({ content: null, tool_calls: step.map(([name, args], i) => toolCall(name, args, turn + '-' + i)) }, 'tool_calls');
  return { ...reply, usage: { prompt_tokens: 87, completion_tokens: 13, prompt_tokens_details: { cached_tokens: 12 } } };
}

test('评测按真实状态、原文保护、撤销和动作效果评分，重复测量用新宿主', async () => {
  const scores = await evaluate(respond, { repeat: 2 });
  assert.equal(scores.tasks, cases.length * 2);
  assert.equal(scores.passed, scores.tasks, JSON.stringify(scores.rows.filter(r => !r.passed)));
  assert.equal(scores.reported, scores.calls);
  assert.equal(scores.tokensPerPass, 220);
  assert.equal(scores.byCase.pack.passed, 2);
  assert.equal(scores.byCase.pack.tokensPerPass, 300);
  assert.equal(scores.cacheRead, 12 * scores.calls);
  assert.ok(scores.estimatedMainInput > 0);
});

test('口头完成得零分，成本计入失败任务，缺报时不输出成功任务的用量比值', async () => {
  const scores = await evaluate((body, signal, meta) => meta.id === 'ui'
    ? { ...nativeReply({ content: '弄妥了。' }), usage: { prompt_tokens: 400, completion_tokens: 10 } }
    : respond(body, signal, meta), { ids: ['edit', 'ui'] });
  assert.equal(scores.passed, 1);
  assert.equal(scores.tokensPerPass, 610);
  assert.equal(scores.rows[1].checks.exact, false);
  const partial = await evaluate((body, signal, meta) => {
    const reply = respond(body, signal, meta);
    if (meta.turn === 2) delete reply.usage;
    return reply;
  }, { ids: ['lookup'] });
  assert.equal(partial.passed, 1);
  assert.equal(partial.reported, 1);
  assert.equal(partial.tokensPerPass, null);
});

test('文本协议按题评分，成功一次的平均用量包含失败尝试', async () => {
  const seen = [];
  const scores = await evaluate((body, signal, { attempt, turn }) => {
    seen.push(body);
    const content = turn === 1 ? '<action name="read">\n<param name="path">wb:/命定之诗/格温</param>\n</action>'
      : attempt === 1 ? '备用舵钥匙' : '我没找到备用舵钥匙。';
    return { ...nativeReply({ content }), usage: { prompt_tokens: 100, completion_tokens: 12 } };
  }, { protocol: 'text', ids: ['lookup'], repeat: 2 });
  assert.equal(scores.passed, 1);
  assert.equal(scores.rows[1].checks.fact, false);
  assert.equal(scores.byCase.lookup.tokensPerPass, 448);
  assert.ok(scores.rows.every(row => row.protocol === 'text'));
  assert.ok(seen.every(body => !body.tools && body.messages[0].content.includes('【工具调用格式】')));
  await assert.rejects(evaluate(respond, { protocol: 'unknown' }), /protocol/);
});

test('接通本地聊天接口，发送合成任务和工具定义，读取真实 HTTP 响应中的用量', async t => {
  const sent = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    sent.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(respond(body, null, { id: 'lookup', turn: sent.length })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const local = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions';
  const scores = await evaluate(chatCompletions(local, 'local-sample'), { ids: ['lookup'] });
  assert.equal(scores.passed, 1);
  assert.equal(scores.calls, 2);
  assert.equal(scores.input, 174);
  assert.equal(sent[0].model, 'local-sample');
  assert.equal(sent[0].stream, false);
  assert.ok(sent[0].tools.some(t => t.function.name === 'read'));
  assert.equal(sent[0].custom_url, undefined);
  assert.ok(sent[1].messages.at(-1).content.includes('备用舵钥匙'));
});
