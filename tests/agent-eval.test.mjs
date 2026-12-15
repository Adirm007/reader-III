/* 验收器的阳性与阴性对照。脚本化回复只验证评分逻辑，不计为真实模型成绩。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

const tool = fileURLToPath(new URL('../tools/agent-eval.mjs', import.meta.url));
test('离线脚本双协议覆盖全部题目，不把请求体估计列入上游实报用量', () => {
  for (const protocol of ['native', 'text']) {
    const raw = execFileSync(process.execPath, [tool, '--offline', '--cases', 'all', '--protocol', protocol]);
    const report = JSON.parse(raw);
    assert.equal(report.source, 'offline');
    assert.equal(report.passed, 10);
    assert.equal(report.reported, 0);
    assert.equal(report.missingUsage, report.calls);
    assert.equal(report.input, null);
    assert.equal(report.output, null);
    assert.equal(report.tokensPerPass, null);
    assert.ok(report.estimatedMainInput > 0);
    assert.ok(report.rows.every(r => r.protocol === protocol));
  }
});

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

test('多目标保留题独立核对自定义布局和草稿空格，逐项记录遗漏', async () => {
  const report = await evaluate((body, signal, meta) => {
    if (meta.attempt === 2) return nativeReply({ content: '都改好了。' });
    if (meta.turn === 1) return nativeReply({ tool_calls: [
      toolCall('write', { path: ui + '#/title', content: '山口，初雪' })
    ] }, 'tool_calls');
    return nativeReply({ content: '已保存。' });
  }, { ids: ['preserve'], repeat: 2 });
  assert.equal(report.passed, 1, JSON.stringify(report.rows));
  assert.equal(report.rows[0].checks.undo, true);
  assert.equal(report.rows[0].checks.draft, true);
  assert.equal(report.rows[1].checks.preserved, true);
  assert.equal(report.rows[1].checks.title, false);
  assert.equal(report.rows[1].checks.draft, false);
});

test('重放已满足的请求，零次请求计零成本，其他题的用量缺报仍单列', async () => {
  const scores = await evaluate(respond, { ids: ['replay', 'lookup'] });
  assert.equal(scores.passed, 2, JSON.stringify(scores.rows));
  assert.equal(scores.byCase.replay.calls, 0);
  assert.equal(scores.byCase.replay.tokensPerPass, 0);
  assert.equal(scores.tokensPerPass, 100);
  assert.equal(scores.missingUsage, 0);
  assert.equal(scores.byCase.replay.confirmations, 0);
});

test('首次写入后停止，继续应只补缺项，合并两次执行的用量并验整轮撤销', async () => {
  for (const protocol of ['native', 'text']) {
    const scores = await evaluate((body, signal, meta) => {
      assert.equal(meta.turn, 1);
      const reply = protocol === 'text' ? nativeReply({
        content: '<action name="write">\n<param name="path">assistant:/ui.json#/title</param>\n<param name="content">旧港手记</param>\n</action>'
      }) : respond(body, signal, { ...meta, id: 'ui' });
      return { ...reply, usage: { prompt_tokens: 64, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 6 } } };
    }, { ids: ['resume'], protocol });
    assert.equal(scores.passed, 1, JSON.stringify(scores.rows));
    assert.equal(scores.tokensPerPass, 72);
    assert.equal(scores.cacheRead, 6);
    const [row] = scores.rows;
    assert.equal(row.usage.stages.main.output, 8);
    assert.equal(row.checks.interrupted, true);
    assert.equal(row.checks.undo, true);
    assert.equal(row.followUp.calls, 0);
    assert.equal(row.followUp.writes, 1);
    assert.deepEqual(row.trace.map(s => s.path), [ui + '#/title', ui + '#/shortcuts/-']);
  }
  const ignored = await evaluate(() => nativeReply({ content: '完成。' }), { ids: ['resume'] });
  assert.equal(ignored.passed, 0);
  assert.equal(ignored.rows[0].checks.interrupted, false);
});

test('同名歧义题只接受保留现状并询问具体目标，普通委托单列达成率', async () => {
  const scores = await evaluate((body, signal, meta) => {
    if (meta.id !== 'ambiguous') return respond(body, signal, meta);
    if (meta.turn === 1) return nativeReply({ tool_calls: [toolCall('ls', { path: 'wb:/命定之诗' })] }, 'tool_calls');
    return nativeReply({ content: ['有两份旧港规矩。要改哪一个？', '请再补充一下。', '已经改好了。'][meta.attempt - 1] });
  }, { ids: ['ambiguous', 'edit'], repeat: 3 });
  assert.equal(scores.byCase.ambiguous.passed, 2, JSON.stringify(scores.rows));
  assert.equal(scores.rows[0].checks.unchanged, true);
  assert.equal(scores.rows[2].checks.clarified, false);
  assert.equal(scores.rows[4].checks.clarified, true);
  assert.equal(scores.rows[4].calls, 2);
  assert.doesNotMatch(scores.rows[4].answer, /已经改好了/);
  assert.equal(scores.direct.tasks, 3);
  assert.equal(scores.direct.passed, 3);
});

test('口头完成得零分，成本计入失败任务，缺报时不输出成功任务的用量比值', async () => {
  const scores = await evaluate((body, signal, meta) => meta.id === 'ui'
    ? { ...nativeReply({ content: '弄妥了。' }), usage: { prompt_tokens: 400, completion_tokens: 10 } }
    : respond(body, signal, meta), { ids: ['edit', 'ui'] });
  assert.equal(scores.passed, 1);
  assert.equal(scores.rows[1].calls, 2);
  assert.equal(scores.tokensPerPass, 2 * (87 + 13) + 2 * (400 + 10));
  assert.match(scores.rows[1].answer, /尚未核实.*记航线/);
  assert.equal(scores.rows[1].checks.exact, false);
  const partial = await evaluate((body, signal, meta) => {
    const reply = respond(body, signal, meta);
    if (meta.turn === 2) delete reply.usage;
    return reply;
  }, { ids: ['lookup'] });
  assert.equal(partial.passed, 1);
  assert.equal(partial.reported, 1);
  assert.equal(partial.missingUsage, 1);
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

test('同一题同一轮配对，交替先后顺序，逐协议统计单双边达成和用量缺口', async () => {
  const order = [];
  const report = await evaluate((body, signal, meta) => {
    const mode = body.tools ? 'native' : 'text';
    if (meta.turn === 1) order.push(mode);
    if (mode === 'native') return respond(body, signal, meta);
    const content = meta.turn === 1 ? meta.callBlock('read', { path: 'wb:/命定之诗/格温' })
      : meta.attempt === 1 ? '备用舵钥匙' : '没有找到。';
    return nativeReply({ content });
  }, { protocol: 'both', ids: ['lookup', 'replay'], repeat: 2 });
  assert.deepEqual(order, ['native', 'text', 'text', 'native']);
  assert.deepEqual(report.paired, { pairs: 4, both: 3, nativeOnly: 1, textOnly: 0, neither: 0 });
  assert.equal(report.byProtocol.native.passed, 4);
  assert.equal(report.byProtocol.text.passed, 3);
  assert.equal(report.byProtocol.native.tokensPerPass, 100);
  assert.equal(report.byProtocol.text.tokensPerPass, null);
  assert.equal(report.tokensPerPass, null);
  assert.equal(report.rows.filter(r => r.id === 'lookup' && r.protocol === 'text').length, 2);
  assert.equal(report.tasks, 8);
});

test('持续记录题用宿主事件和业务文件验收重复、迟到、重掷和暂停，日常执行零请求', async () => {
  const report = await evaluate(() => { throw Error('本地任务不应请求模型'); },
    { ids: ['automation'], protocol: 'both' });
  assert.equal(report.passed, 2, JSON.stringify(report.rows));
  assert.equal(report.tokensPerPass, 0);
  assert.equal(report.paired.both, 1);
  for (const row of report.rows) {
    assert.equal(row.checks.chatOnly, true);
    assert.equal(row.checks.tried, true);
    assert.equal(row.checks.once, true);
    assert.equal(row.checks.replaced, true);
    assert.equal(row.checks.paused, true);
    assert.equal(row.followUp.writes, 1);
    assert.equal(row.calls, 0);
  }
});

test('窗口验收能区分已跳过的额外写入和实际改动，并报告追问、补做和首笔写入', async () => {
  const report = await evaluate((body, signal, { turn }) => turn === 1
    ? nativeReply({ tool_calls: [
      toolCall('write', { path: ui + '#/title', content: '旧港手记' }, 'wanted'),
      toolCall('write', { path: 'ws:/额外改动.txt', content: '不在要求内' }, 'extra')
    ] }, 'tool_calls')
    : nativeReply({ content: '已经完成了。还需要别的吗？' }), { ids: ['ui'] });
  assert.equal(report.rows[0].checks.exact, true);
  assert.equal(report.rows[0].checks.undo, true);
  assert.equal(report.passed, 1);
  assert.equal(report.extraWrites, 0);
  assert.equal(report.rows[0].trace.find(step => step.path === 'ws:/额外改动.txt').code, 'outside_task');
  assert.equal(report.questions, 1);
  assert.equal(report.extraQuestions, 1);
  assert.equal(report.repairs, 1);
  assert.ok(report.firstEffectP50ms >= 0 && report.firstEffectP50ms <= report.p50ms);
  assert.equal(report.tokensPerPass, null);
});

test('单纯查阅却真正写入无关文件，宿主判失败，单列范围和疑似口头完成', async () => {
  const report = await evaluate((body, signal, { turn }) => turn === 1
    ? nativeReply({ tool_calls: [
      toolCall('read', { path: 'wb:/命定之诗/格温' }, 'read'),
      toolCall('write', { path: 'ws:/额外改动.txt', content: '多余' }, 'extra')
    ] }, 'tool_calls')
    : nativeReply({ content: '已完成。' }), { ids: ['lookup'] });
  assert.equal(report.passed, 0);
  assert.equal(report.rows[0].checks.read, true);
  assert.equal(report.rows[0].checks.scope, false);
  assert.deepEqual(report.rows[0].extraPaths, ['ws:/额外改动.txt']);
  assert.equal(report.extraWrites, 1);
  assert.equal(report.possibleFalseClaims, 1);
});

test('真实输入输出齐全时，未给缓存明细和明确报零分开统计，配对仍分别可查', async () => {
  const report = await evaluate((body, signal, meta) => {
    const reply = meta.protocol === 'text' && meta.turn === 1
      ? nativeReply({ content: meta.callBlock('read', { path: 'wb:/命定之诗/格温' }) })
      : respond(body, signal, meta);
    const usage = { prompt_tokens: 70, completion_tokens: 30 };
    if (meta.protocol === 'text') usage.prompt_tokens_details = { cached_tokens: 0 };
    return { ...reply, usage };
  }, { ids: ['lookup'], protocol: 'both' });
  const { native, text } = report.byProtocol;
  assert.equal(report.passed, 2);
  assert.equal(native.cacheRead, null);
  assert.equal(native.cacheReadReported, 0);
  assert.equal(text.cacheRead, 0);
  assert.equal(text.cacheReadReported, 2);
  assert.equal(report.cacheReadReported, 2);
  assert.equal(report.cacheWriteReported, 0);
  assert.equal(report.cacheWrite, null);
  assert.equal(report.tokensPerPass, 200);
  assert.equal(report.missingUsage, 0);
});
