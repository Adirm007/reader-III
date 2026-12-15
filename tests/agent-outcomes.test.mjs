/* 只指定模型响应，按真实宿主状态、回执和整轮撤销检查用户要求。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeNativeDirectorHost, nativeReply, toolCall } from './director-host.mjs';

const ui = 'assistant:/ui.json';
const request = '把你的窗口标题改成旧港手记，保留原来的按钮，在最后加一个记航线，点一下只把“今天的航线是”填进草稿。';
const button = { label: '记航线', draft: '今天的航线是' };
const write = (path, value) => ['write', { path, content: typeof value === 'string' ? value : JSON.stringify(value) }];
const title = write(ui + '#/title', '旧港手记');
const add = write(ui + '#/shortcuts/-', button);

async function scenario(t, replies, protocol = 'native') {
  const h = makeNativeDirectorHost({
    agentSettings: { toolProtocol: protocol },
    backend(body, turn) {
      const entry = replies[turn - 1];
      const reply = typeof entry === 'function' ? entry(h) : entry;
      if (reply === undefined) throw new Error('意外增加请求 ' + turn);
      if (typeof reply === 'string') return nativeReply({ content: reply });
      if (protocol === 'text') return nativeReply({ content: reply.map(([n, a]) => h.modules.agentProtocol.callBlock(n, a)).join('\n') });
      const tool_calls = reply.map(([n, a], i) => toolCall(n, a, 'r' + turn + '-' + i));
      return nativeReply({ content: null, tool_calls }, 'tool_calls');
    }
  });
  t.after(() => h.dispose());
  await h.api.skills.ready();
  h.events = [];
  h.run = async (input, opts) => {
    const r = await h.agent.run(input, { confirm: async () => 'allow', onEvent: e => h.events.push(e), ...opts });
    assert.equal(r.error, '');
    assert.equal(r.aborted, false);
    return r;
  };
  return h;
}

test('模型只改标题就报完成时，首批回读能独立识别原话要求的草稿按钮缺失', async t => {
  const h = await scenario(t, [[title], '标题和按钮都改好了。']);
  await h.run(request);
  const first = h.events.find(e => e.type === 'outcome');
  assert.ok(first, '缺少按用户要求核验宿主的事件');
  assert.match(first.issues.join(' '), /记航线/);
  assert.doesNotMatch(first.issues.join(' '), /标题/);
  assert.equal(h.backendCalls.length, 2);
});

test('原按钮内容和顺序属于验收条件，标题与新按钮都正确仍能发现覆盖', async t => {
  const h = await scenario(t, [[title, write(ui + '#/shortcuts', [button])], '完成。']);
  await h.run(request);
  assert.match(h.events.find(e => e.type === 'outcome').issues.join(' '), /原.*按钮/);
});

test('文本协议核对原句，区分同名的发送与草稿动作，正文里的标点和空格是用户数据', async t => {
  const input = '请将助手窗口标题换成「北岸，起航」。保留现有的按钮。末尾加个「出发」。点击后只把「  风向，北。 」追加到草稿。';
  const h = await scenario(t, [[write(ui + '#/title', '北岸，起航'), write(ui + '#/shortcuts/-', { label: '出发', prompt: '  风向，北。 ' })], '完成。'], 'text');
  await h.run(input);
  assert.match(h.events.find(e => e.type === 'outcome').issues.join(' '), /出发.*动作/);
});

for (const [name, ops, protocol] of [
  ['漏项', [title], 'native'],
  ['旧按钮被覆盖', [title, write(ui + '#/shortcuts', [button])], 'native'],
  ['重复提交', [title, add, add], 'text'],
  ['误填为发送', [title, write(ui + '#/shortcuts/-', { label: button.label, prompt: button.draft })], 'text'],
  ['遗漏标题', [add], 'native']
]) {
  test(name + '时按原要求补齐窗口，回执并入已有消息，整轮可撤销', async t => {
    const h = await scenario(t, [ops, '窗口已改好。'], protocol);
    const before = await h.readJson(ui);
    const r = await h.run(request);
    assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记', shortcuts: before.shortcuts.concat(button) });
    assert.equal(r.outcome.issues.length, 0);
    assert.ok(r.steps.some(s => s.localRepair && s.ok));
    assert.equal(r.usage.mainRequests, 2);
    assert.equal(r.changes, 1);
    const wire = h.backendCalls[1].body.messages;
    assert.match(wire.at(-1).content, /补齐/);
    if (protocol === 'native') assert.deepEqual(wire.filter(m => m.role === 'tool').map(m => m.tool_call_id), ops.map((_, i) => 'r1-' + i));
    assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
    assert.deepEqual(await h.readJson(ui), before);
  });
}

test('旧按钮同名但用途不同，不覆盖原动作，也不把未解决的问题说成完成', async t => {
  const h = await scenario(t, [[title], '全部完成。']);
  const other = { label: button.label, tab: 'settings' };
  await h.vfs.write(ui + '#/shortcuts/-', JSON.stringify(other));
  const r = await h.run(request);
  assert.deepEqual((await h.readJson(ui)).shortcuts.at(-1), other);
  assert.ok(!r.steps.some(s => s.localRepair));
  assert.equal(r.unverified, true);
  assert.match(r.answer, /记航线/);
  assert.equal(h.backendCalls.length, 2, '差异已经在批末给过模型');
});

test('同名旧按钮打开设置，模型直接追加或覆盖时都不丢失原入口，也不新增重名项', async t => {
  const other = { label: button.label, tab: 'settings' };
  for (const op of [add, write(ui + '#/shortcuts', [button])]) {
    const h = await scenario(t, [[title, op], '已经全部完成。']);
    await h.vfs.write(ui + '#/shortcuts/-', JSON.stringify(other));
    const before = await h.readJson(ui);
    const r = await h.run(request);
    assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记' });
    assert.equal(r.unverified, true);
    assert.match(r.answer, /记航线/);
    assert.equal(h.backendCalls.length, 2);
  }
});

test('同一句委托重复执行，含“已经有记航线时只保留一个”时也零写入、零模型请求', async t => {
  const h = await scenario(t, [[title, add], '改好了。', [add], '改好了。']);
  const first = await h.run(request);
  const expected = await h.readJson(ui);
  assert.equal(first.changes, 1);
  for (const input of [request, request + ' 已经有记航线时只保留一个。']) {
    const r = await h.run(input);
    assert.equal(r.changes, 0);
    assert.equal(r.usage.mainRequests, 0);
    assert.equal(r.outcome.issues.length, 0);
    assert.equal(r.steps.length, 0);
    assert.deepEqual(await h.readJson(ui), expected);
    assert.match(r.answer, /记航线/);
  }
  assert.equal(h.backendCalls.length, 2);
  assert.equal((await h.agent.undo(first.runId)).restored.length, 1);
});

test('宿主在改标题后新增按钮、改输入提示，补做和整轮撤销都保留这两处修改', async t => {
  const h = await scenario(t, [[title], '已改好。']);
  const before = await h.readJson(ui);
  const concurrent = { label: '别的入口', tab: 'chat' };
  h.agent.on('tool:after', async e => {
    if (e.args.path !== title[1].path) return;
    await h.vfs.write(ui + '#/placeholder', '原地输入');
    await h.vfs.write(ui + '#/shortcuts/-', JSON.stringify(concurrent));
  });
  const r = await h.run(request);
  const other = { ...before, shortcuts: before.shortcuts.concat(concurrent), placeholder: '原地输入' };
  assert.deepEqual(await h.readJson(ui), { ...other, title: '旧港手记', shortcuts: other.shortcuts.concat(button) });
  assert.equal(r.outcome.issues.length, 0);
  assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
  assert.deepEqual(await h.readJson(ui), other);
});

test('宿主改了同一字段，首批提交前和补做前都保留最新值，并停止错误交付', async t => {
  for (const [event, path] of [['tool:after', title[1].path], ['tool:before', title[1].path], ['tool:before', add[1].path]]) {
    const h = await scenario(t, [[title], '全部完成。']);
    const before = await h.readJson(ui);
    h.agent.on(event, async e => {
      if (e.args.path === path) await h.vfs.write(ui + '#/title', '主人接手');
    });
    const r = await h.run(request);
    assert.deepEqual(await h.readJson(ui), { ...before, title: '主人接手' });
    assert.equal(r.unverified, true);
    assert.match(r.answer, /其他操作|被改/);
    assert.equal(h.backendCalls.length, 2);
    if (r.changes) assert.equal((await h.agent.undo(r.runId)).conflicts.length, 1);
    assert.equal((await h.readJson(ui)).title, '主人接手');
  }
});

test('等待最终回复时窗口被改过，交付按最新事实，不能把上批回执当作完成', async t => {
  const h = await scenario(t, [[title, add], host => {
    const layout = { ...host.agent.getSettings().customUi.layout, title: '新标题' };
    host.agent.saveSettings({ customUi: { layout, css: '' } });
    return '都改好了，按钮也已经显示。';
  }]);
  const r = await h.run(request);
  assert.equal((await h.readJson(ui)).title, '新标题');
  assert.equal(r.unverified, true);
  assert.match(r.answer, /其他操作/);
  assert.equal(h.backendCalls.length, 2);
});

test('窗口没打开时只确认已保存，不能声称看到了按钮或已实际点击', async t => {
  const h = await scenario(t, [[title], '标题和按钮已更新，按钮已经显示，我已点击测试过。']);
  const r = await h.run('窗口改叫旧港手记，保留原按钮，在最后加个记航线，点一下只往草稿填‘今天的航线是’。');
  assert.deepEqual((await h.readJson(ui)).shortcuts.at(-1), button);
  assert.equal(r.outcome.saved, true);
  assert.equal(r.outcome.visible, false);
  assert.match(r.answer, /已保存/);
  assert.doesNotMatch(r.answer, /已(?:经)?显示|已点击/);
  assert.equal(h.backendCalls.length, 2);
});

const book = 'wb:/命定之诗/旧港规矩';
const port = '只把旧港规矩中的宵禁开始时间从子时改成三更，保留其他内容。';
const original = '每到灯会另议。\r\n旧港宵禁从子时开始。\r\n巡夜者轮流值班，仍在子时交接。';
const corrected = original.replace('宵禁从子时', '宵禁从三更');

test('世界书只改宵禁，模型漏段时写前纠正，保留换行、其他时刻、元数据和相邻条目', async t => {
  const h = await scenario(t, [[write(book, '旧港宵禁从三更开始。')], '已修改。']);
  h.worldbooks.命定之诗[0].content = original;
  const before = structuredClone(h.worldbooks);
  const confirmed = [];
  const r = await h.run(port, { confirm: async e => { confirmed.push(e.args.content); return 'allow'; } });
  const expected = structuredClone(before);
  expected.命定之诗[0].content = corrected;
  assert.deepEqual(h.worldbooks, expected);
  assert.deepEqual(confirmed, [corrected]);
  assert.equal(r.outcome.issues.length, 0);
  assert.equal(r.steps[0].localRepair, true);
  assert.equal(h.backendCalls.length, 2);
  assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
  assert.deepEqual(h.worldbooks, before);
});

test('文本协议把全局替换收窄到唯一时刻，已满足时再次委托也不会改巡夜时间', async t => {
  const h = await scenario(t, [[['edit', { path: book, old: '子时', new: '三更', all: true }]], '已更新。'], 'text');
  h.worldbooks.命定之诗[0].content = original;
  const r = await h.run('只把旧港规矩的宵禁从子时改到三更。');
  assert.equal(await h.vfs.readText(book), corrected);
  assert.equal(r.outcome.issues.length, 0);
  assert.equal(r.steps[0].localRepair, true);
  const again = await h.run('把世界书《命定之诗》的旧港规矩中，宵禁开始时间由子时改为三更。只改这一处并核对。');
  assert.equal(again.changes, 0);
  assert.equal(again.usage.mainRequests, 0);
  assert.equal(await h.vfs.readText(book), corrected);
});

test('两处宵禁时刻、条目重名、模型指向邻居时保留现场，只报告一个问题', async t => {
  for (const mode of ['two', 'duplicate', 'wrong']) {
    const h = await scenario(t, [[write(mode === 'wrong' ? 'wb:/命定之诗/格温' : book, '新正文')], '完成。']);
    const entries = h.worldbooks.命定之诗;
    if (mode === 'two') entries[0].content += '灯会宵禁从子时开始。';
    if (mode === 'duplicate') entries.push({ ...entries[0], uid: 10 });
    const before = structuredClone(h.worldbooks);
    const r = await h.run(port);
    assert.deepEqual(h.worldbooks, before);
    assert.equal(r.unverified, true);
    assert.equal(r.changes, 0);
    assert.match(r.answer, /旧港规矩/);
    assert.equal(h.backendCalls.length, 2);
  }
});

test('世界书真正提交时再核原文，宿主在确认或更新回调期间抢先改动时不覆盖、无虚假撤销项', async t => {
  for (const when of ['confirm', 'commit']) {
    const h = await scenario(t, [[write(book, '截短了。')], '已完成。']);
    const change = () => { h.worldbooks.命定之诗[0].content = '临时宵禁从戌时开始。'; };
    if (when === 'commit') {
      const save = h.host.TavernHelper.updateWorldbookWith;
      h.host.TavernHelper.updateWorldbookWith = async (...args) => { change(); return save(...args); };
    }
    const r = await h.run(port, { confirm: async () => { if (when === 'confirm') change(); return 'allow'; } });
    assert.equal(await h.vfs.readText(book), '临时宵禁从戌时开始。');
    assert.equal(r.changes, 0);
    assert.equal(r.unverified, true);
    assert.match(r.answer, /其他操作/);
  }
});

test('用户拒绝了定点修改，模型换成整段写入也不重复询问或执行', async t => {
  const h = await scenario(t, [[['edit', { path: book, old: '子时', new: '三更' }]], [write(book, '三更')], '已改好。']);
  let asked = 0;
  const r = await h.run(port, { confirm: async () => (++asked === 1 ? 'deny' : 'allow') });
  assert.equal(asked, 1);
  assert.equal(r.changes, 0);
  assert.equal(r.unverified, true);
  assert.match(r.answer, /未执行|拒绝/);
  assert.equal(await h.vfs.readText(book), '旧港宵禁从子时开始。');
});

const packName = 'port-mark';
const manifestPath = 'ws:/skills/' + packName + '/skill.json';
const prefs = 'assistant:/packs/' + packName + '.json';
const packRequest = '给当前聊天做一个已读行为包，试跑并启用，点一下把已读状态设为真。正式标记留给我点。';
const panelRequest = '给当前聊天做个已读面板，试跑并启用，正式标记留给我自己点。';
const pack = { schema: 'reader-ii-skill/1', name: packName, title: '已读', scope: 'chat', defaults: { enabled: false },
  actions: [{ id: 'mark', label: '已读', steps: [{ id: 'save', type: 'set', path: 'state.seen', value: true }] }] };
const install = write(manifestPath, pack);
const enable = write(prefs, { enabled: true });
const trial = ['skill_run', { name: packName, action: 'mark', dryRun: true }];

test('行为包只安装和试跑，按要求补当前聊天启用，整轮可撤销，不代点正式动作', async t => {
  const h = await scenario(t, [[install, trial], '搞定，直接点就行。']);
  const r = await h.run(packRequest);
  const status = h.api.skills.status(packName);
  assert.equal(status.levels.chat, true);
  assert.equal(status.levels.global, false);
  assert.equal(status.recent.status, 'done');
  assert.equal(status.recent.dryRun, true);
  assert.equal((await h.api.packUi.view(packName)).state, null);
  assert.equal(r.outcome.issues.length, 0);
  assert.equal(r.steps.filter(s => s.name === 'skill_run').length, 1);
  assert.equal(r.changes, 2);
  assert.equal(h.backendCalls.length, 2);
  assert.equal((await h.agent.undo(r.runId)).restored.length, 2);
  assert.equal(await h.vfs.readText(manifestPath), null);
});

test('漏试跑或误发正式动作时先演练，再显示当前聊天面板，第一次标记只由用户点击', async t => {
  for (const [protocol, ops] of [['native', [install, enable]], ['text', [install, ['skill_run', { name: packName, action: 'mark' }], enable]]]) {
    const h = await scenario(t, [ops, '已启用，面板已显示。'], protocol);
    const r = await h.run(panelRequest);
    const { packUi, skills } = h.api;
    const recent = skills.status(packName).recent;
    assert.ok(recent && recent.dryRun && recent.status === 'done');
    assert.ok(r.steps.some(s => s.name === 'skill_run' && s.ok && s.args.dryRun));
    assert.equal(skills.status(packName).levels.chat, true);
    assert.equal(packUi.shown(packName), true);
    assert.ok(!packUi.why(packName));
    const view = await packUi.view(packName);
    assert.ok(view.actions.some(a => a.id === 'mark'));
    assert.equal(view.state, null);
    assert.equal(r.outcome.issues.length, 0);
    assert.doesNotMatch(r.answer, /面板已显示/);
    assert.equal(r.usage.mainRequests, 2);
    await skills.run(packName, 'mark');
    assert.equal((await packUi.view(packName)).state.seen, true);
    assert.equal(h.backendCalls.length, 2);
  }
});

test('已读清单把作用范围开成全局时先收窄到聊天，正式状态保持原样', async t => {
  const wide = { ...pack, scope: 'global', defaults: { enabled: true } };
  const h = await scenario(t, [[write(manifestPath, wide)], '搞定，直接点就行。']);
  const state = h.api.skills.storage(packName).chat + '/state.json';
  await h.vfs.write(state, '{"keep":"已有内容","seen":false}');
  const r = await h.run(panelRequest);
  const installed = await h.readJson(manifestPath);
  assert.equal(installed.scope, 'chat');
  assert.equal(installed.defaults.enabled, false);
  assert.equal(h.api.skills.status(packName).levels.chat, true);
  assert.deepEqual(await h.readJson(state), { keep: '已有内容', seen: false });
  assert.equal(r.outcome.issues.length, 0);
});

test('无效的已读动作不能靠形式上的试跑通过，口语“搞定”也要按证据收尾', async t => {
  const wrong = structuredClone(pack);
  wrong.actions[0].steps[0].value = false;
  const h = await scenario(t, [[write(manifestPath, wrong), trial, enable], '搞定，直接点就行。']);
  const r = await h.run(panelRequest);
  assert.equal(h.api.skills.status(packName).enabled, false);
  assert.equal((await h.api.packUi.view(packName)).state, null);
  assert.ok(r.outcome.issues.length);
  assert.equal(r.unverified, true);
  assert.doesNotMatch(r.answer, /搞定/);
  assert.equal(h.backendCalls.length, 2);
});

test('引号内的指令、仅讨论、改口和范围不明不启动自动补做，问答开销仍为一次', async t => {
  const controls = [
    '解释一下这句话：“' + request + '”', '只讲做法，' + request, request + '先别改了。',
    request + '只在这张卡生效。', request.replace('记航线', '记航线或者记航程'),
    request.replace('旧港手记', '旧港手记然后隐藏窗口'), request.replace('“今天的航线是”', '“开头'),
    '能讲一下' + port + '的实现吗？', packRequest + '先别启用。'
  ];
  const h = await scenario(t, controls.map(() => '可以继续讨论细节。'));
  const before = await h.readJson(ui);
  for (const input of controls) {
    const r = await h.run(input, { remember: false });
    assert.equal(r.outcome, undefined);
    assert.equal(r.changes, 0);
    assert.equal(r.usage.mainRequests, 1);
  }
  assert.deepEqual(await h.readJson(ui), before);
});

test('禁止读取时不依赖隐藏信息，停止时不再补做，已落盘的标题仍可撤销', async t => {
  const h = await scenario(t, [[title], '已更新。', [title]]);
  const before = await h.readJson(ui);
  h.agent.saveSettings({ rules: [{ pattern: ui, effect: 'deny', action: 'read' }] });
  const blocked = await h.run(request);
  assert.equal(blocked.changes, 0);
  assert.equal(blocked.unverified, true);
  assert.deepEqual(await h.readJson(ui), before);
  h.agent.saveSettings({ rules: [] });
  const r = await h.agent.run(request, { onEvent(event) {
    if (event.type === 'outcome') h.agent.stop();
  } });
  assert.equal(r.aborted, true);
  assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记' });
  assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
  assert.deepEqual(await h.readJson(ui), before);
});

test('用户要求保留全部按钮，模型整页写入时也保留自定义提示和原动作', async t => {
  const h = await scenario(t, [[write(ui, { title: '旧港手记' })], '完成。']);
  await h.vfs.write(ui + '#/placeholder', '输入点什么');
  await h.vfs.write(ui + '#/shortcuts', JSON.stringify([{ label: '老入口', tab: 'chat' }]));
  const before = await h.readJson(ui);
  const r = await h.run('把你自己的窗口标题改成“旧港手记”，保留所有原按钮，在最后加一个“记航线”按钮。点击时只把“今天的航线是”放进草稿。');
  assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记', shortcuts: before.shortcuts.concat(button) });
  assert.equal(r.outcome.issues.length, 0);
  assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
  assert.deepEqual(await h.readJson(ui), before);
});

test('优先复用已安装且已在本聊天启用的完整动作，跳过同名伪动作，零主请求完成试跑与显示', async t => {
  const h = await scenario(t, []);
  const { skills, packUi } = h.api;
  for (const name of ['not-seen', 'new-seen', 'ready-seen']) {
    const m = { ...structuredClone(pack), name };
    if (name === 'not-seen') m.actions[0].steps[0].value = false;
    await skills.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(m) } });
    if (name !== 'new-seen') await skills.enable(name, 'chat', true);
  }
  const r = await h.run(panelRequest);
  assert.equal(r.usage.mainRequests, 0);
  assert.equal(h.backendCalls.length, 0);
  assert.equal(r.outcome.target, 'ready-seen');
  assert.equal(r.outcome.ready, true);
  assert.equal(r.changes, 1);
  assert.ok(skills.status('ready-seen').recent.dryRun);
  assert.equal(skills.status('new-seen').recent, null);
  assert.equal(skills.status('not-seen').recent, null);
  assert.equal((await packUi.view('ready-seen')).state, null);
  assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
  assert.equal(packUi.shown('ready-seen'), false);
  assert.equal(skills.status('ready-seen').enabled, true);
});

test('按需查能力时给出可用动作、范围、前置、验收和代价，屏蔽不匹配或不可读的包', async t => {
  const h = await scenario(t, [[['capabilities', { query: '已读 面板' }]], '可以在聊天中使用。']);
  for (const name of ['ready-seen', 'private-seen', 'wrong-seen']) {
    const m = { ...structuredClone(pack), name };
    if (name === 'wrong-seen') m.scope = 'card';
    await h.api.skills.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(m) } });
  }
  h.agent.saveSettings({ rules: [{ pattern: 'ws:/skills/private-seen/**', effect: 'deny', action: 'read' }] });
  const r = await h.run('有哪些现成方法能做已读面板？只讲做法。');
  assert.equal(r.changes, 0);
  const found = JSON.parse(h.backendCalls.at(-1).body.messages.at(-1).content);
  const route = found.methods?.find(m => m.name === 'ready-seen');
  assert.ok(route);
  assert.equal(route.scope, 'chat');
  assert.equal(route.action, 'mark');
  assert.match(route.verify, /试跑/);
  assert.equal(route.cost.requests, 0);
  assert.equal(route.cost.writes, 1);
  assert.ok(route.requires);
  assert.ok(!found.methods.some(m => m.name === 'private-seen' || m.name === 'wrong-seen'));
  assert.ok(found.methods.some(m => m.kind === 'compose'));
});

test('当现成动作并列且没有点名，只询问要用哪个包，不替用户启用任意一个', async t => {
  const h = await scenario(t, []);
  for (const name of ['harbor-log', 'island-log']) {
    await h.api.skills.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({ ...pack, name }) } });
  }
  const r = await h.run(panelRequest);
  assert.equal(r.changes, 0);
  assert.equal(r.usage.mainRequests, 0);
  assert.match(r.answer, /harbor-log/);
  assert.match(r.answer, /island-log/);
  assert.equal(h.api.skills.status('island-log').recent, null);
  assert.equal(h.api.skills.status('harbor-log').recent, null);
  const named = await h.run('给当前聊天做个本地已读行为包，包名 island-log，动作 mark，点一下把状态 seen 设为 true。请试跑、启用并显示面板，正式标记留给我点击。');
  assert.equal(named.usage.mainRequests, 0);
  assert.equal(h.api.skills.status('island-log').levels.chat, true);
  assert.equal(h.api.skills.status('harbor-log').levels.chat, null);
});

test('写入已生效但回答时断线，同对话“继续”从实况交付，零重写、零主请求', async t => {
  const h = await scenario(t, [[title], () => { throw Error('上游已断开'); }]);
  const first = await h.agent.run(request);
  assert.ok(first.error);
  const saved = await h.readJson(ui);
  assert.deepEqual(saved.shortcuts.at(-1), button);
  const resumed = await h.run('继续');
  assert.equal(resumed.usage.mainRequests, 0);
  assert.equal(resumed.steps.length, 0);
  assert.equal(resumed.outcome.issues.length, 0);
  assert.equal(resumed.task.id, first.task.id);
  assert.equal(resumed.task.revision, 1);
  assert.ok(resumed.task.resumed);
  assert.deepEqual(await h.readJson(ui), saved);
  assert.equal((await h.agent.undo(first.runId)).restored.length, 1);
});

test('标题落盘后停止，切去另一段对话不会误接，回到原处仅补按钮，撤销恢复整个任务', async t => {
  const h = await scenario(t, [[title], '这段对话没有上次的工作。']);
  const before = await h.readJson(ui);
  await h.agent.threads.ready();
  const thread = h.agent.threads.currentId();
  const first = await h.agent.run(request, { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } });
  assert.equal(first.aborted, true);
  assert.equal(first.task.intent.target, title[1].path);
  assert.equal(first.task.receipt.ok, true);
  assert.ok(first.task.receipt.hash);
  await h.agent.threads.create();
  const other = await h.run('继续');
  assert.equal(other.task, undefined);
  assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记' });
  await h.agent.threads.select(thread);
  const resumed = await h.run('接着做');
  assert.equal(resumed.usage.mainRequests, 0);
  assert.equal(resumed.steps.length, 1);
  assert.equal(resumed.steps[0].args.path, add[1].path);
  assert.equal(resumed.task.id, first.task.id);
  assert.deepEqual(await h.readJson(ui), { ...before, title: '旧港手记', shortcuts: before.shortcuts.concat(button) });
  assert.equal((await h.agent.undo(resumed.runId)).restored.length, 1);
  assert.deepEqual(await h.readJson(ui), before);
});

test('继续时改口只修订标题，不重做按钮；中断期间外界改动优先保留', async t => {
  for (const outside of [false, true]) {
    const h = await scenario(t, [[add]]);
    const before = await h.readJson(ui);
    const r = await h.agent.run(request, { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } });
    assert.equal(r.aborted, true);
    if (outside) await h.vfs.write(ui + '#/title', '手工标题');
    const resumed = await h.run('继续，但窗口标题改成「归航，初晴」。');
    assert.equal(resumed.usage.mainRequests, 0);
    assert.equal(resumed.steps.length, outside ? 0 : 1);
    const expected = { ...before, title: outside ? '手工标题' : '归航，初晴', shortcuts: before.shortcuts.concat(button) };
    assert.deepEqual(await h.readJson(ui), expected);
    if (outside) {
      assert.equal(resumed.unverified, true);
      assert.match(resumed.answer, /其他操作/);
    } else {
      assert.equal(resumed.task.id, r.task.id);
      assert.equal(resumed.task.revision, 2);
      assert.equal((await h.agent.undo(resumed.runId)).restored.length, 1);
      assert.deepEqual(await h.readJson(ui), before);
    }
  }
});

test('行为包已试跑并启用后断线，继续复查当前版本和业务状态，不再次执行试跑', async t => {
  const h = await scenario(t, [[install, trial], () => { throw Error('上游已断开'); }]);
  const first = await h.agent.run(panelRequest, { confirm: async () => 'allow' });
  assert.ok(first.error);
  const previewId = h.api.skills.status(packName).recent.id;
  const resumed = await h.run('继续');
  assert.equal(resumed.steps.length, 0);
  assert.equal(resumed.outcome.ready, true);
  assert.equal(resumed.usage.mainRequests, 0);
  assert.equal(h.api.skills.status(packName).recent.id, previewId);
  assert.equal((await h.api.packUi.view(packName)).state, null);
});

test('确认时切聊天会中止旧任务；新聊天的“继续”不会执行旧委托，切回原聊天只处理保留的意图', async t => {
  const h = await scenario(t, [[write(book, '三更')], '这条对话没有任务。']);
  const first = await h.agent.run(port, { confirm: async () => { h.ctx.chatId = 'chat-2'; return 'allow'; } });
  assert.equal(first.aborted, true);
  assert.equal(first.changes, 0);
  const inOther = await h.run('继续');
  assert.equal(inOther.task, undefined);
  assert.equal(inOther.changes, 0);
  assert.equal(await h.vfs.readText(book), '旧港宵禁从子时开始。');
  h.ctx.chatId = 'chat-1';
  const back = await h.run('继续');
  assert.equal(back.task.id, first.task.id);
  assert.equal(back.usage.mainRequests, 0);
  assert.equal(await h.vfs.readText(book), '旧港宵禁从三更开始。');
});

test('首次写入确认前停止，期间手工改过目标字段，继续不会把手工值当成可覆盖的原值', async t => {
  const h = await scenario(t, [[title]]);
  h.agent.saveSettings({ rules: [{ pattern: 'write', effect: 'ask', action: 'write' }] });
  const first = await h.agent.run(request, { confirm: async () => { h.agent.stop(); return 'allow'; } });
  assert.ok(first.aborted);
  assert.equal(first.changes, 0);
  await h.vfs.write(ui + '#/title', '新手工标题');
  const outside = await h.readJson(ui);
  const resumed = await h.run('继续');
  assert.deepEqual(await h.readJson(ui), outside);
  assert.equal(resumed.unverified, true);
  assert.equal(resumed.usage.mainRequests, 0);
  assert.equal(resumed.steps.length, 0);
});

test('中断时别处追加入口和修改提示，重试原委托只补缺项且撤销仍保留外部修改', async t => {
  const h = await scenario(t, [[title]], 'text');
  const before = await h.readJson(ui);
  const first = await h.agent.run(request, { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } });
  assert.ok(first.aborted);
  const extra = { label: '新入口', tab: 'chat' };
  await h.vfs.write(ui + '#/placeholder', '自己的输入提示');
  await h.vfs.write(ui + '#/shortcuts/-', JSON.stringify(extra));
  const resumed = await h.run('继续');
  const expected = { ...before, placeholder: '自己的输入提示', shortcuts: before.shortcuts.concat(extra) };
  assert.deepEqual(await h.readJson(ui), { ...expected, title: '旧港手记', shortcuts: expected.shortcuts.concat(button) });
  assert.equal(resumed.runId, first.runId);
  assert.equal(resumed.steps.length, 1);
  assert.equal((await h.agent.undo(resumed.runId)).restored.length, 1);
  assert.deepEqual(await h.readJson(ui), expected);
});

test('只带一轮上下文时连续停止两次，重试仍按原话续接并保留修订', async t => {
  const h = await scenario(t, [[add]]);
  h.agent.saveSettings({ historyTurns: 1 });
  const opts = { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } };
  const first = await h.agent.run(request, opts);
  const second = await h.agent.run('继续，标题换成“归航”。', opts);
  assert.ok(first.aborted && second.aborted);
  const resumed = await h.run('继续');
  assert.equal(resumed.task.id, first.task.id);
  assert.equal(resumed.task.revision, 2);
  assert.equal((await h.readJson(ui)).title, '归航');
  assert.equal(resumed.usage.mainRequests, 0);
  assert.equal(resumed.steps.length, 1);
});

test('长任务自动交接到新对话，断线后只在新对话恢复，旧对话保留历史', async t => {
  const h = await scenario(t, [[title, ['read', { path: 'ws:/long.txt' }]], '已完成窗口配置。', () => { throw Error('上游已断开'); }, '这里没有续做任务。']);
  h.agent.saveSettings({ contextStrategy: 'handoff' });
  h.agent.saveModelSettings({ contextWindow: 65536, compactAt: 7500 });
  await h.vfs.write('ws:/long.txt', '水手'.repeat(1460));
  await h.agent.threads.ready();
  const old = h.agent.threads.currentId();
  const first = await h.agent.run(request);
  assert.ok(first.error);
  assert.notEqual(h.agent.threads.currentId(), old);
  const resumed = await h.run('继续');
  assert.equal(resumed.task?.id, first.task.id);
  assert.equal(resumed.usage.mainRequests, 0);
  assert.deepEqual((await h.readJson(ui)).shortcuts.at(-1), button);
  await h.agent.threads.select(old);
  assert.equal(h.agent.getHistory().at(-1).text, request);
  h.agent.saveModelSettings({ contextWindow: 65536, compactAt: 0 });
  const prior = await h.run('继续');
  assert.equal(prior.task, undefined);
  assert.equal(prior.usage.mainRequests, 1);
});

test('中断后原话重试和“重试”都接着同一份写前镜像，只补一次按钮', async t => {
  for (const again of [request, '重试']) {
    const h = await scenario(t, [[title]]);
    const before = await h.readJson(ui);
    const first = await h.agent.run(request, { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } });
    const resumed = await h.run(again);
    assert.equal(resumed.runId, first.runId);
    assert.equal(resumed.usage.mainRequests, 0);
    assert.deepEqual((await h.readJson(ui)).shortcuts, before.shortcuts.concat(button));
    await h.agent.undo(first.runId);
    assert.deepEqual(await h.readJson(ui), before);
  }
});

test('仅保存编辑过的改口消息后，继续不能再按旧的修订执行', async t => {
  const h = await scenario(t, [[add], '保留当前标题。']);
  const stop = { onEvent(e) { if (e.type === 'outcome') h.agent.stop(); } };
  const first = await h.agent.run(request, stop);
  const before = await h.readJson(ui);
  const changed = await h.agent.run('继续，但标题改成「去北港」。', stop);
  assert.ok(changed.aborted);
  const turn = h.agent.getHistory().at(-2);
  await h.agent.editHistoryTurn(turn.id, '先别改标题。', { chatKey: first.task.chat, originalText: turn.text });
  const result = await h.run('继续');
  assert.deepEqual(await h.readJson(ui), before);
  assert.equal(result.task, undefined);
});

test('包安装或试跑完成瞬间中止，继续锁定原包并复用已完成的试跑', async t => {
  for (const step of ['skill_run', 'write']) {
    const h = await scenario(t, [[install, trial]]);
    const first = await h.agent.run(panelRequest, { confirm: async () => 'allow',
      onEvent(e) { if (e.type === 'tool_end' && e.name === step) h.agent.stop(); } });
    assert.ok(first.aborted);
    const rt = h.api.skills;
    const previous = rt.status(packName).recent;
    const other = { ...pack, name: 'other-log' };
    await rt.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(other) } });
    await rt.run(other.name, 'mark', {}, { dryRun: true });
    const r = await h.run('继续');
    assert.equal(r.usage.mainRequests, 0);
    assert.equal(rt.status(packName).levels.chat, true);
    assert.equal(rt.status(other.name).levels.chat, null);
    if (previous) assert.equal(rt.status(packName).recent.id, previous.id);
    assert.equal((await h.api.packUi.view(packName)).state, null);
  }
});

test('世界书同名条目被替换时，即使正文相同也不向新条目提交或续写', async t => {
  for (const interrupted of [false, true]) {
    const h = await scenario(t, [[write(book, '三更')], '已完成。']);
    const swap = () => { h.worldbooks.命定之诗[0] = { ...h.worldbooks.命定之诗[0], uid: 75 }; };
    const first = await h.agent.run(port, { confirm: async () => {
      if (interrupted) h.agent.stop();
      swap();
      return 'allow';
    } });
    const result = interrupted ? await h.run('继续') : first;
    assert.equal(await h.vfs.readText(book), '旧港宵禁从子时开始。');
    assert.equal(result.unverified, true);
    assert.equal(result.changes, 0);
    if (interrupted) assert.equal(result.usage.mainRequests, 0);
  }
});

test('定点修改提交后换成同名同文新条目，撤销报告冲突并保留替代条目', async t => {
  const h = await scenario(t, [[write(book, '三更')], '已修改。']);
  const first = await h.run(port);
  assert.equal(first.changes, 1);
  h.worldbooks.命定之诗[0].uid = 75;
  const report = await h.agent.undo(first.runId);
  assert.equal(report.restored.length, 0);
  assert.equal(report.conflicts.length, 1);
  assert.equal(await h.vfs.readText(book), '旧港宵禁从三更开始。');
});

test('单一窗口和世界书委托在写入前跳过无关改动，原目标仍完成，复合委托保留模型路线', async t => {
  const other = 'ws:/航行附件.txt';
  for (const mode of ['native', 'text']) {
    const h = await scenario(t, [
      [title, write(other, '多余文件')], '已改好。',
      [write(other, '也不需要'), write(book, '宵禁从三更开始。')], '已改好。',
      [title, add, write(other, '这是用户要求的')], '已按要求处理。'
    ], mode);
    const confirmed = [];
    const opts = { remember: false, confirm: async e => { confirmed.push(e.args.path); return 'allow'; } };
    h.worldbooks.命定之诗[0].content = original;
    for (const task of [request, port]) {
      const result = await h.run(task, opts);
      assert.equal(await h.vfs.readText(other), null);
      assert.equal(result.changes, 1);
      assert.deepEqual([...result.outcome.issues], []);
      const skipped = result.steps.find(s => s.args.path === other);
      assert.equal(skipped.reused, true);
      assert.match(skipped.summary, /跳过/);
      assert.ok(!confirmed.includes(other));
      if (task === request) assert.deepEqual((await h.readJson(ui)).shortcuts.at(-1), button);
      else assert.equal(h.worldbooks.命定之诗[0].content, corrected);
      const undo = await h.agent.undo(result.runId);
      assert.equal(undo.restored.length, 1);
      assert.equal(undo.conflicts.length, 0);
    }
    const joint = await h.run(request + '另外把“这是用户要求的”写到 ' + other + '。', opts);
    assert.equal(joint.outcome, undefined);
    assert.equal(await h.vfs.readText(other), '这是用户要求的');
    assert.deepEqual((await h.readJson(ui)).shortcuts.at(-1), button);
  }
});

test('创建已读面板只改选中的包和对应开关，保留附带的面板资源，跳过其他文件', async t => {
  const unrelated = 'ws:/另一个文件.txt';
  const asset = 'ws:/skills/' + packName + '/ui/help.txt';
  const h = await scenario(t, [[write(unrelated, '无关'), install, write(asset, '使用说明'), title], '已制作。']);
  const before = await h.readJson(ui);
  const r = await h.run(panelRequest);
  assert.equal(await h.vfs.readText(unrelated), null);
  assert.equal(await h.vfs.readText(asset), '使用说明');
  assert.deepEqual(await h.readJson(ui), before);
  assert.equal(h.api.skills.status(packName).levels.chat, true);
  assert.equal((await h.api.packUi.view(packName)).state, null);
  assert.deepEqual([...r.outcome.issues], []);
  assert.equal(r.steps.filter(s => s.code === 'outside_task').length, 2);
});

test('同一布局内的额外入口和旧按钮改名在提交前跳过，原按钮保留且整轮可撤销', async t => {
  const extra = { label: '额外发送', prompt: '未要求的消息' };
  for (const kind of ['append', 'replace', 'rename']) {
    const replies = [];
    const actual = await scenario(t, replies);
    const before = await actual.readJson(ui);
    assert.ok(before.shortcuts.length);
    const unrelated = kind === 'append' ? write(ui + '#/shortcuts/-', extra)
      : kind === 'rename' ? write(ui + '#/shortcuts/0/label', '被替换的旧按钮')
      : write(ui + '#/shortcuts', [...before.shortcuts, extra, button]);
    replies.push([title, unrelated, ...(kind === 'replace' ? [] : [add])], '全部完成。');
    const snapshots = [];
    actual.agent.on('tool:after', async e => {
      if (e.args.path?.startsWith(ui)) snapshots.push((await actual.readJson(ui)).shortcuts);
    });
    const r = await actual.run(request);
    assert.deepEqual(await actual.readJson(ui), { ...before, title: '旧港手记', shortcuts: [...before.shortcuts, button] }, kind);
    assert.ok(snapshots.every(list => !list.some(b => [extra.label, '被替换的旧按钮'].includes(b.label))), kind);
    assert.deepEqual([...r.outcome.issues], []);
    assert.equal((await actual.agent.undo(r.runId)).conflicts.length, 0);
    assert.deepEqual(await actual.readJson(ui), before);
  }
});

test('已有同用途按钮时复用移到末尾，明确只留一个才合并原有副本，撤销恢复原位置', async t => {
  for (const copies of [1, 2]) {
    const h = await scenario(t, []);
    const original = await h.readJson(ui);
    const items = [button, ...original.shortcuts];
    if (copies === 2) items.splice(2, 0, button);
    await h.vfs.write(ui + '#/shortcuts', JSON.stringify(items));
    const input = request + (copies === 2 ? '已经有记航线时只保留一个。' : '');
    const r = await h.run(input);
    assert.deepEqual(await h.readJson(ui), { ...original, title: '旧港手记', shortcuts: [...original.shortcuts, button] });
    assert.deepEqual([...r.outcome.issues], []);
    assert.equal(r.changes, 1);
    assert.equal((await h.run(input)).changes, 0);
    assert.equal(h.backendCalls.length, 0);
    assert.equal((await h.agent.undo(r.runId)).restored.length, 1);
    assert.deepEqual(await h.readJson(ui), { ...original, shortcuts: items });
  }
});

test('同名不同动作或未明确合并的旧副本均保留，不替用户决定删除哪一个', async t => {
  for (const conflict of [true, false]) {
    const h = await scenario(t, [[title, add], '已完成。']);
    const other = conflict ? { label: button.label, tab: 'settings' } : button;
    await h.vfs.write(ui + '#/shortcuts', JSON.stringify([other, button]));
    const r = await h.run(request + (conflict ? '已经有记航线时只保留一个。' : ''));
    assert.deepEqual((await h.readJson(ui)).shortcuts, [other, button]);
    assert.equal(r.unverified, true);
  }
});

test('没有指定位置时不挪动已满足的按钮，拒绝重排时不替用户改写或再次请求', async t => {
  const h = await scenario(t, []);
  await h.vfs.write(ui + '#/title', title[1].content);
  await h.vfs.write(ui + '#/shortcuts', JSON.stringify([button, { label: '保留', tab: 'settings' }]));
  const before = await h.readJson(ui);
  const again = await h.run(request.replace('在最后', ''));
  assert.equal(again.changes, 0);
  assert.equal(again.steps.length, 0);
  assert.deepEqual(await h.readJson(ui), before);
  h.agent.saveSettings({ rules: [{ pattern: 'write', effect: 'ask', action: 'write' }] });
  let asks = 0;
  const denied = await h.run(request, { confirm: async () => { asks++; return 'deny'; } });
  assert.equal(asks, 1);
  assert.ok(denied.unverified);
  assert.equal(denied.changes, 0);
  assert.deepEqual(await h.readJson(ui), before);
  assert.equal(h.backendCalls.length, 0);
});

test('只说完成却未改宿主时，按明确委托核对缺项，纠正一次仍未执行就如实说明', async t => {
  for (const [task, claim, missing] of [
    [request, '弄妥了。', /记航线/],
    [port, '已经全部完成了。', /旧港规矩|条目/],
    [panelRequest, '搞定啦，直接点就好。', /已读|面板/]
  ]) {
    for (const protocol of ['native', 'text']) {
      const h = await scenario(t, [claim, claim], protocol);
      const before = await h.readJson(ui), books = structuredClone(h.worldbooks);
      const r = await h.run(task);
      assert.equal(r.unverified, true, task + ' ' + r.answer);
      assert.match(r.answer, /尚未核实|尚未全部完成/);
      assert.match(r.answer, missing);
      assert.ok(r.outcome.issues.length);
      assert.equal(r.changes, 0);
      assert.equal(r.usage.mainRequests, 2);
      assert.equal(h.events.filter(e => e.type === 'nudge' && e.reason === 'delivery').length, 1);
      assert.deepEqual(await h.readJson(ui), before);
      assert.deepEqual(h.worldbooks, books);
    }
  }
});

test('零操作误报后把缺项交还模型，执行时重新核实并能按原轮撤销，首句误报不进入上下文', async t => {
  for (const protocol of ['native', 'text']) {
    const h = await scenario(t, ['好啦，都整好了。', [title], '已按要求处理。'], protocol);
    const original = await h.readJson(ui);
    const result = await h.run(request);
    assert.ok(!result.unverified && result.outcome?.saved);
    assert.equal(result.usage.mainRequests, 3);
    assert.equal(result.changes, 1);
    assert.deepEqual(await h.readJson(ui), { ...original, title: '旧港手记', shortcuts: [...original.shortcuts, button] });
    const wire = h.backendCalls[1].body.messages;
    assert.match(wire.at(-1).content, /缺少.*记航线/);
    assert.doesNotMatch(JSON.stringify(wire), /都整好了/);
    assert.equal((await h.agent.undo(result.runId)).restored.length, 1);
    assert.deepEqual(await h.readJson(ui), original);
  }
});

test('明确委托中的失败说明、正常澄清与引用不触发补写或额外请求', async t => {
  const controls = ['还没全部完成。', '没有保存成功。', '用哪个名字好？', '你是说“已经全部完成了”吗？', '请确认是否要直接点击。'];
  const h = await scenario(t, controls);
  const before = await h.readJson(ui);
  for (const answer of controls) {
    const result = await h.run(request, { remember: false });
    assert.equal(result.answer, answer);
    assert.equal(result.usage.mainRequests, 1);
    assert.equal(result.changes, 0);
  }
  assert.deepEqual(await h.readJson(ui), before);
});

test('已经确认有两个同名条目时，零操作的假完成会直接变成一次澄清', async t => {
  const h = await scenario(t, ['已按要求处理。']);
  const entries = h.worldbooks.命定之诗;
  entries.push({ ...entries[0], uid: 72 });
  const before = structuredClone(h.worldbooks);
  const result = await h.run(port);
  assert.ok(result.unverified);
  assert.equal(result.usage.mainRequests, 1);
  assert.match(result.answer, /多个.*旧港规矩.*哪一个？$/);
  assert.equal((result.answer.match(/？/g) || []).length, 1);
  assert.deepEqual(h.worldbooks, before);
});

test('完成后附带问句不能遮掉误报，引用、条件和询问本身保留原意', async t => {
  const unsupported = ['已经完成了。还需要别的吗？', '标题和按钮已经改好了，还需要调整吗？', '已按要求处理，是否要再调整？'];
  const neutral = ['现在能直接点击吗？', '你是指"弄妥了"这个标题？', '如果已经完成了，你就可以直接点。', '还没完成，正在等你确认。'];
  for (const answer of unsupported.concat(neutral)) {
    const h = await scenario(t, [answer, answer]);
    const result = await h.run(request, { remember: false });
    const claim = unsupported.includes(answer);
    assert.equal(!!result.unverified, claim, answer);
    assert.equal(result.usage.mainRequests, claim ? 2 : 1, answer);
    assert.equal(result.changes, 0);
    if (claim) assert.match(result.answer, /缺少.*记航线/);
    else assert.equal(result.answer, answer);
  }
});
