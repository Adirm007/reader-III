/* 真实 Agent + 内存酒馆。脚本只指定模型做什么，检查实际请求、宿主状态和撤销。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHost, makeNativeDirectorHost, nativeReply, toolCall, plain, until } from './director-host.mjs';

const book = 'wb:/命定之诗/旧港规矩';
const edit = ['edit', { path: book, old: '子时', new: '三更' }];
const task = '把旧港规矩的宵禁从子时改为三更。';
const claim = '已将旧港宵禁改为三更。';
const write = (path, value) => ['write', { path, content: typeof value === 'string' ? value : JSON.stringify(value) }];
const read = path => ['read', { path }];
const answer = content => nativeReply({ content });
const calls = (rows, turn = 1) => nativeReply({ content: null, tool_calls: rows.map(([name, args], n) => toolCall(name, args, 'r' + turn + '_' + n)) }, 'tool_calls');
const action = (name, id, dryRun = false) => ['skill_run', { name, action: id, dryRun }];
const packPath = name => 'ws:/skills/' + name + '/skill.json';
const manifest = (name, steps = [{ id: 'save', type: 'set', path: 'state.seen', value: true }]) =>
  ({ schema: 'reader-ii-skill/1', name, title: name, scope: 'chat', defaults: { enabled: false }, actions: [{ id: 'mark', label: '已读', steps }] });

async function setup(t, plan, agentSettings = {}) {
  const h = makeNativeDirectorHost({
    agentSettings, backend(body, turn) {
      if (typeof plan === 'function') return plan(body, turn);
      const item = plan[turn - 1];
      if (item === undefined) throw new Error('未预期的额外请求 ' + turn);
      return typeof item === 'string' ? answer(item) : calls(item, turn);
    }
  });
  t.after(() => h.dispose());
  await h.api.skills.ready();
  h.modules.AGENT_NET_RETRY_DELAYS = [1, 1, 1];
  h.run = async (text, options = {}) => {
    const result = await h.agent.run(text, { confirm: async () => 'allow', ...options });
    assert.equal(result.error, '');
    assert.equal(result.aborted, false);
    return result;
  };
  h.wire = index => h.backendCalls.at(index).body.messages;
  return h;
}

test('常驻工具保留读写和派发，记忆按需展开；展开不重复发送整本手册', async t => {
  const h = await setup(t, [[['toolbox', { name: 'memory' }]], '打开了。']);
  const estimates = [];
  const result = await h.run('看一下记忆工具', { onEvent: e => { if (e.type === 'context') estimates.push(e.used); } });
  assert.equal(result.usage.reported, 0);
  assert.equal(result.usage.mainRequests, 2);
  assert.equal(result.usage.estimatedMainInput, estimates[0] + estimates[1]);
  const [a, b] = h.backendCalls.map(row => row.body);
  const names = a.tools.map(x => x.function.name);
  assert.ok(['read', 'edit', 'write', 'delegate_task', 'capabilities', 'toolbox'].every(name => names.includes(name)));
  assert.ok(!names.includes('memory_save'));
  assert.match(a.messages[0].content, /- memory：.*记忆/);
  assert.match(a.messages[0].content, /- skills：.*行为包/);
  assert.ok(b.tools.some(x => x.function.name === 'memory_save'));
  assert.ok(b.messages.at(-1).content.length < 180);
  assert.ok(estimates[0] < 5000, '首轮固定开销回升，检查常驻目录和工具声明');
});

test('常用任务首轮直接提供相关工具，普通下一轮恢复小目录，不另发分类请求', async t => {
  const h = await setup(t, ['甲', '乙', '丙', '丁']);
  for (const [input, expected] of [
    ['把我们最近的助手对话整理成记忆，告诉我记下了什么。', 'memory_consolidate'],
    ['看看页面最近有没有报错，帮我找出原因。', ''],
    ['查一下行为包的运行状态。', 'skill_status'],
    ['你好。', '']
  ]) {
    await h.run(input, { remember: false });
    const active = h.backendCalls.at(-1).body.tools.map(t => t.function.name);
    for (const name of ['memory_consolidate','reader_state','skill_status']) assert.equal(active.includes(name), expected === name);
  }
  assert.equal(h.backendCalls.length, 4);
});

test('长知识给可定位的目录，按章节号或关键词取得末尾的前端契约，保留非内置文档行号', async t => {
  const skill = section => ['skill', { name: 'skill-authoring', section }];
  const h = await setup(t, [[skill()], [skill('前端')], [skill('9')], [['skill', { name: 'my-guide', section: '目录' }]], '已查。']);
  h.agent.registerSkill({ name: 'my-guide', summary: '自定义', body: '\n# 自定\n~~~md\n## 伪标题\n~~~\n## 真标题\n示例' });
  const result = await h.run('看看自定义前端怎么调动作。');
  assert.ok(result.steps.every(s => s.ok));
  const index = h.wire(1).at(-1).content;
  assert.match(index, /9\. 前端/);
  assert.ok(index.length < 1200 && !index.includes('已截断'));
  assert.match(h.wire(2).at(-1).content, /ReaderPack\.act\(/);
  assert.equal(h.wire(2).at(-1).content, h.wire(3).at(-1).content);
  assert.doesNotMatch(h.wire(4).at(-1).content, /伪标题/);
  assert.match(h.wire(4).at(-1).content, /6 真标题/);
});

test('同轮重复读取只带一次全文，历史保持原生调用配对，跨轮重新读到新值', async t => {
  const h = await setup(t, [[read(book), read(book)], [read(book)], '完成。', [read(book)], '看到了。']);
  const long = '巡夜人去码头。'.repeat(300);
  h.worldbooks.命定之诗[0].content = long;
  const result = await h.run('读规矩。');
  assert.deepEqual(plain(result.steps.map(x => !!x.reused)), [false, true, true]);
  const replies = h.wire(2).filter(m => m.role === 'tool');
  assert.deepEqual(replies.map(m => m.tool_call_id), ['r1_0', 'r1_1', 'r2_0']);
  assert.equal(replies.filter(x => x.content.includes(long)).length, 1);
  h.worldbooks.命定之诗[0].content = '变更后的规矩。';
  await h.run('再读一次。');
  assert.match(h.wire(-1).at(-1).content, /变更后/);
});

test('大结果只调用一次，按字段取回末尾证据，检索完整文本，任务结束后释放', async t => {
  let path, invoked = 0;
  const h = await setup(t, (body, turn) => {
    if (turn === 1) return calls([['expensive_query', {}]]);
    if (turn === 2) {
      const result = body.messages.at(-1).content;
      path = result.match(/result:\/[\w-]+\.json/)?.[0];
      assert.ok(path && result.length <= 2000 && result.includes('顶层字段'));
      assert.doesNotMatch(result, /钟楼/);
      return calls([read(path + '#/conclusion'), ['grep', { path, pattern: '钟楼' }]], turn);
    }
    return answer('末尾的证据在钟楼。');
  }, { resultCap: 2000 });
  h.agent.registerTool({ name: 'expensive_query', scope: 'workspace', effect: 'read', summary: '查阅档案', run() {
    invoked++;
    return { logs: '海港'.repeat(18000), conclusion: '钟楼' };
  } });
  const result = await h.run('查阅档案，核实结论');
  assert.equal(result.steps.length, 3);
  assert.ok(result.steps.every(s => s.ok), JSON.stringify(result.steps));
  assert.equal(invoked, 1);
  for (const m of h.wire(-1).slice(-2)) assert.match(m.content, /钟楼/);
  assert.equal(await h.vfs.readText(path), null);
  assert.equal((await h.vfs.list('result:/')).total, 0);
});

test('长任务清单只随更新发送，压缩后原文与未完计划重新可见，摘要计入用量', async t => {
  const label = '精确核对码头灯号';
  const todo = ['todo', { items: [{ text: label, status: 'doing' }] }];
  const note = '水手'.repeat(1460) + '【三声钟响】';
  const h = await setup(t, (body, turn) => {
    if (body.messages[0].content.includes('任务交接摘要整理器')) {
      return { ...answer('已确认钟响次数。'), usage: { prompt_tokens: 4420, completion_tokens: 21 } };
    }
    const main = h.backendCalls.filter(c => c.body.tools).length;
    if (main === 1) return calls([todo, read(book)]);
    if (main === 2) return calls([read(book)], turn);
    return answer('确认了。');
  });
  h.worldbooks.命定之诗[0].content = note;
  h.agent.saveModelSettings({ contextWindow: 65536, compactAt: 7500 });
  const summaries = [];
  const result = await h.run('分两轮查规矩。', { onEvent(e) { if (e.type === 'compact') summaries.push(e); } });
  assert.equal(summaries.length, 2);
  assert.equal(result.usage.stages.summary.output, 42);
  assert.equal(result.steps.at(-1).reused, undefined);
  assert.match(h.wire(-1).map(m => m.content).join(''), new RegExp(label));
  assert.equal(h.backendCalls.filter(c => JSON.stringify(c.body).includes('三声钟响')).length, 2);
});

test('检索按行匹配、上下文保留长行命中，指针只检索目标，读长行的续点不会切断表情', async t => {
  const { vfs } = await setup(t, []);
  const path = 'ws:/labels.json', long = '⚓🌙'.repeat(850) + '命中';
  await vfs.write(path, JSON.stringify({ other: '港口', note: '第一行\n港口\n' + long }));
  const result = await vfs.grep(path + '#/note', '^港口$|命中', { context: 1 });
  assert.equal(result.total, 2);
  assert.match(result.hits.at(-1), /命中/);
  assert.equal((await vfs.grep(path + '#/other', '第一行')).total, 0);
  let offset = 3, column = 0, joined = '';
  for (let n = 0; n < 40; n++) {
    const page = await vfs.read(path + '#/note', { offset, column, cap: 143 });
    assert.ok(page.text.length <= 143);
    assert.doesNotMatch(page.text, /[\uD800-\uDBFF]$/);
    joined += page.text.split('\t')[1];
    if (!page.more) break;
    const match = page.more.match(/offset=(\d+) column=(\d+)/);
    assert.ok(match);
    offset = Number(match[1]); column = Number(match[2]);
  }
  assert.equal(joined, long);
});

test('检索逐页遍历两千多份资料，报告跳过的文件，显式扫描上限也带回范围', async t => {
  const path = 'archive:/', requests = [];
  let reads = 0;
  const h = await setup(t, [[['grep', { path, pattern: '末卷' }]], '末卷记载了去向。']);
  h.vfs.mount({
    id: 'archive', scope: 'workspace',
    list(segs, { offset, limit }) {
      requests.push(offset);
      const total = 2109, n = Math.min(total - offset, limit, 147);
      return { total, items: Array.from({ length: n }, (_, i) => ({ name: 'p' + (offset + i) })) };
    },
    read([file]) {
      if (!file) return null;
      reads++;
      if (file === 'p31') throw new Error('暂时不可读');
      return file === 'p2108' ? '末卷记载了去向。' : '旧记录';
    }
  });
  await h.run('找出末卷。');
  const result = h.wire(-1).at(-1).content;
  assert.match(result, /archive:\/p2108:1: 末卷/);
  assert.match(result, /不完整.*archive:\/p31/);
  assert.equal(requests.length, Math.ceil(2109 / 147));
  reads = 0;
  const small = await h.vfs.grep(path, '末卷', { maxFiles: 17, flags: 'iig' });
  assert.equal(small.scanned, 17);
  assert.equal(reads, 17);
  assert.match(small.incomplete, /上限/);
});

test('某本世界书暂时不可读时保留其他命中，重试会读取恢复的书', async t => {
  const search = ['grep', { path: 'wb:/', pattern: '备用舵钥匙|后文' }];
  const h = await setup(t, [[search], [search], '已找到后文。']);
  h.worldbooks.卷二 = [{ name: '续篇', content: '后文在这里' }];
  const get = h.host.TavernHelper.getWorldbook;
  let tried = 0;
  h.host.TavernHelper.getWorldbook = async name => {
    if (name === '卷二' && !tried++) throw new Error('暂时离线');
    return get(name);
  };
  const result = await h.run('从世界书里找后文');
  assert.match(h.wire(1).at(-1).content, /不完整.*wb:\/卷二[\s\S]*备用舵钥匙/);
  assert.match(h.wire(2).at(-1).content, /后文在这里/);
  assert.equal(tried, 2);
  assert.ok(result.steps[0].partial && !result.steps[1].partial && !result.steps[1].reused);
});

test('变量仅有第三方读取接口时，保留其内容并对原生落盘做回读和撤销', async t => {
  const path = 'var:/global.json';
  const h = await setup(t, [[['remove', { path: path + '#/码头' }]], '已删除。'], { mode: 'tavern' });
  h.ctx.extensionSettings.variables = { global: {} };
  h.variables.global = { 码头: 7 };
  assert.equal(await h.vfs.readText(path + '#/码头'), '7');
  const result = await h.run('删除码头变量');
  assert.ok(result.steps[0].ok, result.steps[0].summary);
  assert.equal(await h.vfs.readText(path + '#/码头'), null);
  assert.equal((await h.agent.undo(result.runId)).restored.length, 1);
  assert.equal(await h.vfs.readText(path + '#/码头'), '7');
});

test('写入静默失效时不宣称完成、无虚假撤销项；部分落盘仍能冲突检测与恢复', async t => {
  const h = await setup(t, [[edit], claim, claim, [write('test:/file', '新文')], '只写入了一部分。']);
  h.host.TavernHelper.updateWorldbookWith = async name => plain(h.worldbooks[name]);
  const ignored = await h.run(task);
  assert.equal(ignored.steps[0].code, 'verification_failed');
  assert.equal(ignored.changes, 0);
  assert.equal(ignored.unverified, true);
  assert.match(ignored.answer, /回读与目标不符/);
  let data = '原文';
  h.vfs.mount({ id: 'test', scope: 'workspace', read: () => data, write(_, next) {
    data = next === '新文' ? '部分' : next;
    if (next === '新文') throw new Error('写入中断');
  } });
  const partial = await h.run('写入测试文件');
  assert.equal(partial.steps[0].ok, false);
  assert.equal(partial.changes, 1);
  assert.equal(data, '部分');
  data = '外部变更';
  assert.equal((await h.agent.undo(partial.runId)).conflicts.length, 1);
  data = '部分';
  assert.equal((await h.agent.undo(partial.runId)).restored.length, 1);
  assert.equal(data, '原文');
});

test('异常交付只补问一次，成功修复后按证据收尾；拒绝后直接标未执行', async t => {
  const h = await setup(t, [claim, [edit], claim, [edit], claim]);
  const result = await h.run(task);
  assert.equal(result.answer, claim);
  assert.equal(result.steps[0].ok, true);
  assert.equal(result.usage.responses, 3);
  assert.match(h.wire(2).at(-1).content, /回读一致/);
  assert.match(h.worldbooks.命定之诗[0].content, /三更/);
  await h.agent.undo(result.runId);
  let asked = 0;
  const denied = await h.run(task, { confirm: async () => { asked++; return 'deny'; } });
  assert.equal(asked, 1);
  assert.equal(denied.unverified, true);
  assert.match(denied.answer, /未执行/);
  assert.doesNotMatch(denied.answer, /请直接向用户|请告诉用户/);
  assert.match(h.worldbooks.命定之诗[0].content, /子时/);
  assert.equal(h.backendCalls.length, 5);
});

test('短句完成声明按任务意图核对；纯对话与明确的失败说明原样保留', async t => {
  const h = await setup(t, ['搞定了。', '已完成。', 'Done!', '未写入。']);
  const absent = await h.run(task);
  assert.ok(absent.unverified && absent.answer.includes('尚未核实'));
  assert.equal((await h.run('用英语说一声完成了')).answer, 'Done!');
  assert.equal((await h.run(task)).answer, '未写入。');
});

test('正常问答、引用和编辑文案不额外催一次', async t => {
  const examples = ['举例说明如何修改世界书。', '把这句话改成“已保存”。', '解释设置。', '把这段话改成简短提示。'];
  const replies = ['例如“世界书已修改”。', '“已保存”', '已启用表示开关打开。', '已保存。'];
  const h = await setup(t, replies);
  for (const [i, input] of examples.entries()) assert.equal((await h.run(input)).answer, replies[i]);
  assert.equal(h.backendCalls.length, replies.length);
});

test('部分成功与全部完成分开核对，修复同一文件后认可最新结果', async t => {
  const done = '两个文件都已修改。';
  const first = write('ws:/first.txt', '甲'), second = write('ws:/second.txt', '乙');
  const bad = ['edit', { path: 'ws:/second.txt', old: '不存在', new: '乙' }];
  const h = await setup(t, [[first, bad], done, done, [first, bad], done, [second], done]);
  const failed = await h.run('修改两个文件。');
  assert.ok(failed.unverified);
  assert.match(failed.answer, /部分操作已完成.*ws:\/second\.txt/);
  assert.equal(await h.vfs.readText('ws:/second.txt'), null);
  const fixed = await h.run('再修改两个文件。');
  assert.equal(fixed.answer, done);
  assert.equal(fixed.unverified, undefined);
  assert.equal(await h.vfs.readText('ws:/second.txt'), '乙');
});

test('行为包校验失败保留文件和错误；同轮修复、试跑、启用显示、核对与整轮撤销', async t => {
  const name = 'port-log', path = packPath(name), state = 'assistant:/packs/' + name + '.json';
  const h = await setup(t, [
    [[ 'toolbox', { name: 'skills' } ], write(path, {})], '行为包已经可用。',
    [write(path, manifest(name))], [action(name, 'mark', true)],
    [write(state, { enabled: true, shown: true }), ['skill_status', { name }]], '行为包已经可用。'
  ]);
  const result = await h.run('添加记账行为包，试跑并启用面板。');
  const bad = result.steps[1];
  assert.equal(bad.ok, false);
  assert.ok(bad.saved && bad.validation[0].errors.length);
  assert.ok(result.steps.slice(2).every(s => s.ok), JSON.stringify(result.steps));
  assert.equal(result.unverified, undefined);
  assert.equal(h.api.skills.status(name).enabled, true);
  assert.equal(h.api.packUi.shown(name), true);
  const status = JSON.parse(h.wire(-1).at(-1).content);
  assert.equal(status.panel.shown, true);
  assert.equal(status.frontend.state, null);
  assert.equal(status.frontend.actions[0].id, 'mark');
  const undo = await h.agent.undo(result.runId);
  assert.deepEqual(plain(undo.restored), [state, path]);
  assert.equal(h.api.packUi.shown(name), false);
  assert.equal(await h.vfs.readText(path), null);
});

test('只写清单却宣称已启用时用运行时状态纠偏，同一任务补上启用及显示', async t => {
  const name = 'dock-note', state = 'assistant:/packs/' + name + '.json';
  const h = await setup(t, [
    [write(packPath(name), manifest(name))], '已创建并启用行为包，面板已显示。',
    [write(state, { enabled: true, shown: true })], '行为包已启用，面板显示开关已打开。'
  ]);
  const result = await h.run('给我做一个已读行为包，启用并显示面板。');
  assert.equal(h.api.skills.status(name)?.enabled, true);
  assert.equal(h.api.packUi.shown(name), true);
  assert.equal(result.unverified, undefined);
  assert.ok(h.wire(2).at(-1).content.includes(state));
  assert.equal(h.backendCalls.length, 4);
});

test('显示偏好、启用和仅保存草稿分别判断；重复误报时按实际状态交付', async t => {
  const name = 'dock-switch', state = 'assistant:/packs/' + name + '.json';
  const claim = '面板已显示。', draft = '已创建行为包草稿，启用后即可使用。';
  const h = await setup(t, [
    [write(packPath(name), manifest(name))], draft,
    [write(state, { enabled: true, shown: false })], claim, claim
  ]);
  assert.equal((await h.run('先创建行为包草稿，稍后再启用。')).answer, draft);
  const result = await h.run('启用行为包并显示面板。');
  assert.ok(result.unverified);
  assert.match(result.answer, /面板.*未显示/);
  assert.equal(h.backendCalls.length, 5);
});

test('独立版保留原有快捷入口，定制与恢复只使用 Reader-III 的账号和本机设置', async t => {
  const other = { agent: { customUi: { layout: { title: '另一个窗口' } }, assistantSystemPrompt: '另一份指令' } };
  const mock = () => ({
    storage: { reader_ii_agent_settings_v1: other.agent },
    extend({ ctx }) { ctx.extensionSettings.reader_ii = structuredClone(other); }
  });
  const h = makeHost(mock());
  t.after(() => h.dispose());
  await h.api.skills.ready();
  const layout = await h.readJson('assistant:/ui.json');
  assert.equal(layout.title, '九十九夜梦');
  assert.deepEqual(layout.shortcuts.map(x => x.label), ['查报错', '看看这张卡', '整理记忆', '你还记得什么']);
  assert.ok(!h.agent.listTools().some(x => x.name === 'reader_state' || x.name === 'adapt_variables'));
  await h.vfs.write('assistant:/ui.json', JSON.stringify({ ...layout, title: '独立窗口' }));
  await h.vfs.write('assistant:/instructions.md', '独立指令');
  assert.equal(h.ctx.extensionSettings.reader_iii.agent.customUi.layout.title, '独立窗口');
  assert.equal(h.ctx.extensionSettings.reader_iii.agent.assistantSystemPrompt, '独立指令');
  assert.deepEqual(h.ctx.extensionSettings.reader_ii, other);
  assert.deepEqual(JSON.parse(h.storage.get('reader_ii_agent_settings_v1')), other.agent);
  const next = makeHost({ ...mock(), storage: Object.fromEntries(h.storage) });
  t.after(() => next.dispose());
  await next.api.skills.ready();
  assert.equal((await next.readJson('assistant:/ui.json')).title, '独立窗口');
  assert.equal(await next.vfs.readText('assistant:/instructions.md'), '独立指令');
});

test('主界面定制通过 Agent 写入，可热更新和按轮恢复，错误布局不覆盖已有内容', async t => {
  const file = 'assistant:/ui.json', css = 'assistant:/style.css', instructions = 'assistant:/instructions.md';
  const h = await setup(t, [
    [[ 'capabilities', { query: '快捷按钮 主题' } ], read(file)],
    [write(file + '#/shortcuts', [{ label: '查错', prompt: '看看页面报错' }]), write(css, '& .ra-log{gap:18px}'), write(instructions, '先给结论。')],
    [read(file)], '已更新。', [write(file, { shortcuts: [{ label: '无动作' }] })], '格式有误。'
  ]);
  const original = await h.vfs.readText(file);
  const result = await h.run('给助手添加查错按钮。');
  assert.ok(result.steps.every(s => s.ok), JSON.stringify(result.steps));
  assert.ok(h.wire(1).some(m => m.role === 'tool' && m.content.includes('assistant:/')));
  assert.equal(result.steps.at(-1).reused, undefined);
  assert.equal(JSON.parse(await h.vfs.readText(file)).shortcuts[0].label, '查错');
  assert.equal(await h.vfs.readText(css), '& .ra-log{gap:18px}');
  assert.equal(h.wire(3)[0].content, h.wire(0)[0].content, '本轮始终保留最初的指令');
  const invalid = await h.run('改一下按钮');
  assert.equal(invalid.steps[0].ok, false);
  assert.equal(invalid.changes, 0);
  assert.match(h.wire(-1)[0].content, /^先给结论/);
  const undone = await h.agent.undo(result.runId);
  assert.equal(undone.restored.length, 3);
  assert.equal(await h.vfs.readText(file), original);
  assert.equal(await h.vfs.readText(css), '');
  await assert.rejects(h.vfs.write(file, JSON.stringify({ shortcuts: [{ label: '错误', prompt: 42, draft: '草稿' }] })), /唯一/);
  assert.equal(await h.vfs.readText(file), original);
});

test('只传新增按钮本身，自动追加并核对真实下标，保留旧按钮且整轮可撤销', async t => {
  const path = 'assistant:/ui.json#/shortcuts';
  const add = { label: '写日记', draft: '日记正文' };
  const h = await setup(t, [[write(path + '/-', add)], '已添加按钮。']);
  const before = JSON.parse(await h.vfs.readText(path));
  const result = await h.run('加一个写日记按钮');
  assert.ok(result.steps[0].ok && result.steps[0].summary.includes(path + '/' + before.length));
  assert.deepEqual(JSON.parse(await h.vfs.readText(path)), before.concat(add));
  assert.equal((await h.agent.undo(result.runId)).restored.length, 1);
  assert.deepEqual(JSON.parse(await h.vfs.readText(path)), before);
});

test('嵌套 tool/skill_run 继承试跑；真实执行后重新读取，面板大状态只回传一次', async t => {
  const name = 'mark-log', parent = 'nested-log', path = packPath(name);
  let state;
  const h = await setup(t, (body, turn) => {
    if (turn === 1) return calls([read(state), action(name, 'mark'), read(state), ['skill_status', { name }]]);
    return answer('已读。');
  });
  await h.vfs.write(path, JSON.stringify(manifest(name)));
  await h.vfs.write(packPath(parent), JSON.stringify(manifest(parent, [
    { id: 'child', type: 'tool', name: 'skill_run', args: { name, action: 'mark' } }
  ])));
  const skills = h.api.skills;
  await until(() => skills.get(name) && skills.get(parent), '热重载两份行为包');
  await skills.enable(name, 'chat', true);
  await skills.enable(parent, 'chat', true);
  state = skills.storage(name).chat + '/state.json';
  await skills.run(parent, 'mark', {}, { dryRun: true });
  assert.equal(skills.status(name).recent.dryRun, true);
  assert.equal(await h.vfs.readText(state), null);
  await h.vfs.write(state, JSON.stringify({ seen: false, long: 'a'.repeat(5850) }));
  const result = await h.run('标记已读，检查状态。');
  assert.ok(result.steps.every(s => s.ok));
  assert.ok(!result.steps[2].reused);
  const replies = h.wire(-1).filter(m => m.role === 'tool');
  assert.match(replies[0].content, /false/);
  assert.match(replies[2].content, /true/);
  const status = JSON.parse(replies[3].content);
  assert.equal(status.frontend.actions[0].id, 'mark');
  assert.equal(status.frontend.state.seen, true);
  assert.equal(status.frontend.data['state.json'], undefined);
  assert.equal((await h.api.packUi.view(name)).data['state.json'].seen, true);
});

test('不兼容与瞬时故障分开处理，鉴权与欠费直报，限流后恢复保持原协议', async t => {
  for (const [status, message, expected] of [[401,'unauthorized',1], [429,'insufficient quota',1], [503,'temporarily unavailable',4]]) {
    const h = await setup(t, () => ({ status, body: { error: { message } } }));
    const result = await h.agent.run('查一下');
    assert.ok(result.error);
    assert.equal(h.backendCalls.length, expected);
    assert.ok(h.backendCalls.every(c => c.body.tools));
  }
  const h = await setup(t, (_, i) => i === 1 ? { status: 429, body: { error: { message: 'rate limit' } } } : answer('恢复了。'));
  assert.equal((await h.run('你好')).protocol, 'native');
  assert.equal(h.backendCalls.length, 2);
});

test('前台运行行为包时，包内 llm 和 agent 请求独立计入本次任务', async t => {
  const name = 'port-review';
  const h = await setup(t, (body, turn) => {
    const reply = turn === 1 ? calls([action(name, 'mark')]) : answer('核对过了。');
    return { ...reply, usage: { prompt_tokens: 100 * turn, completion_tokens: 5 } };
  });
  const skill = manifest(name, [
    { id: 'review', type: 'llm', system: ['核对时刻'], user: ['子时'] },
    { id: 'confirm', type: 'agent', system: ['定稿'], user: ['审校'], tools: 'readonly' },
  ]);
  skill.models = { main: { follow: 'agent' } };
  await h.vfs.write(packPath(name), JSON.stringify(skill));
  await until(() => h.api.skills.get(name), '热加载');
  const result = await h.run('运行港口校对包');
  assert.ok(result.steps[0].ok, result.steps[0].summary);
  const u = result.usage;
  assert.deepEqual([u.responses, u.reported, u.input, u.output], [4, 4, 1000, 20]);
  assert.equal(u.stages.tool.input, 500);
  assert.equal(u.stages.main.input, 500);
});

test('服务端用量区分缓存口径，统计整轮响应与缺报，主请求和派发分别累加', async t => {
  const h = await setup(t, (body, turn) => {
    if (turn === 1) return { ...calls([['delegate_task', { task: '审校' }]]), usage: { prompt_tokens: 100, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 75 } } };
    if (turn === 2) return { ...answer('审校完成。'), usage: { input_tokens: 21, output_tokens: 9, cache_creation_input_tokens: 17, cache_read_input_tokens: 55 } };
    if (turn === 3) return { ...calls([read(book)], turn), usageMetadata: { promptTokenCount: 122, cachedContentTokenCount: 81, candidatesTokenCount: 11, thoughtsTokenCount: 8 } };
    return answer('完成。');
  });
  const events = [];
  const result = await h.run('校对旧港。', { onEvent: e => { if (e.type === 'usage') events.push(e.usage); } });
  assert.equal(result.steps[0].ok, true);
  const u = result.usage;
  assert.deepEqual([u.responses, u.reported, u.input, u.output, u.cacheRead, u.cacheWrite], [4, 3, 315, 50, 211, 17]);
  assert.equal(u.stages.delegate.input, 93);
  assert.equal(u.stages.main.input, 222);
  assert.equal(events[0].input, 100);
  assert.deepEqual(plain(events.at(-1)), plain(u));
  assert.deepEqual(plain(h.agent.getHistory().at(-1).usage), plain(u));
  await h.run('接着说。');
  assert.doesNotMatch(JSON.stringify(h.wire(-1)), /estimatedMainInput|cacheWrite|mainRequests/);
  assert.deepEqual(plain(h.agent.getHistory().at(-3).usage), plain(u));
});
