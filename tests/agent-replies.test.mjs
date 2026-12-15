import assert from 'node:assert/strict';
import test from 'node:test';
import { makeNativeDirectorHost, nativeReply, toolCall, until } from './director-host.mjs';

const name = 'voyage-log';
const step = { id: 'save', type: 'write', mode: 'segment', by: 'reply', path: '${storage.chat}/log.jsonl', value: '${trigger.ai}' };
const manifest = {
  schema: 'reader-ii-skill/1', name, title: '航线记录', scope: 'chat', defaults: { enabled: false },
  hooks: [
    { id: 'log', on: 'after_reply', per: 'message', mode: 'blocking', concurrency: 'queue', steps: [step] },
    { id: 'revise', on: 'message_changed', when: 'trigger.event == "MESSAGE_SWIPED"', mode: 'blocking', concurrency: 'queue', steps: [step] },
  ],
};

async function setup(t) {
  const h = makeNativeDirectorHost({ backend() { throw Error('本地记录无需模型'); } });
  t.after(() => h.dispose());
  const skills = h.api.skills;
  await skills.ready();
  await skills.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(manifest) } });
  await skills.run(name, 'log', {}, { dryRun: true });
  const rows = async () => ((await skills.data(name))['log.jsonl'] || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  assert.deepEqual(await rows(), []);
  await skills.enable(name, 'chat', true);
  return { ...h, skills, rows, reply: (floor, type = 'normal') => skills.dispatch('after_reply', { floor, type }) };
}

test('同一回复重掷更新原记录，切换备选时无须再派发收楼，业务台账只保留一条', async t => {
  const { chat, skills, rows, reply, emit, backendCalls } = await setup(t);
  await reply(2);
  const [before] = await rows();
  const original = chat[2].mes;
  Object.assign(chat[2], { mes: '改航北岸。', swipes: [original, '改航北岸。'], swipe_id: 1 });
  await reply(2, 'swipe');
  const revised = await rows();
  assert.equal(revised.length, 1);
  assert.equal(revised[0].id, before.id);
  assert.equal(revised[0].text, '改航北岸。');
  Object.assign(chat[2], { mes: original, swipe_id: 0 });
  await emit('MESSAGE_SWIPED', 2);
  assert.deepEqual(await rows(), [before]);
  assert.equal(JSON.parse((await skills.data(name))['ledger.json']).length, 1);
  assert.equal(backendCalls.length, 0);
});

test('乱序与并发重放不重写账本，停用保留历史，恢复只收新的正文', async t => {
  const { chat, skills, rows, reply, backendCalls } = await setup(t);
  chat.push({ is_user: true, mes: '下一站？' }, { name: '艾琳', mes: '北港。' });
  await Promise.all([reply(2), reply(2), reply(4)]);
  const history = await rows();
  assert.deepEqual(history.map(r => r.text), [chat[2].mes, chat[4].mes]);
  await reply(2);
  assert.deepEqual(await rows(), history);
  assert.deepEqual(Array.from(skills.status(name).recent.writes), []);
  await skills.enable(name, 'chat', false);
  chat.push({ is_user: true, mes: '何时出发？' }, { name: '艾琳', mes: '明天。' });
  await reply(6);
  await skills.enable(name, 'chat', true);
  await reply(5);
  await reply(123);
  await skills.dispatch('after_reply', { floor: 6, partial: true });
  await skills.dispatch('after_reply', { floor: 6, dryRun: true });
  await skills.dispatch('after_reply', { floor: 6, type: 'quiet' });
  await skills.dispatch('message_changed', { floor: 6, event: 'MESSAGE_SWIPED' });
  assert.deepEqual(await rows(), history);
  chat.push({ name: '艾琳', mes: '放晴就走。' });
  await reply(7);
  assert.deepEqual((await rows()).map(r => r.text), history.map(r => r.text).concat('放晴就走。'));
  assert.equal(backendCalls.length, 0);
});

test('重开后先按消息身份定位，删楼导致原位置被占用也不改错记录', async t => {
  const { chat, rows, reply, emit } = await setup(t);
  chat[2].extra = { message_id: 'harbor-1' };
  chat.push({ is_user: true, mes: '下一站？' }, { name: '艾琳', mes: '北港。', extra: { message_id: 'harbor-2' } });
  await reply(2);
  await reply(4);
  const before = await rows();
  chat.splice(1, 2);
  await emit('MESSAGE_DELETED', 1);
  chat[2] = { ...structuredClone(chat[2]), mes: '北港新码头。' };
  await emit('CHAT_CHANGED');
  await reply(2, 'regenerate');
  const after = await rows();
  assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
  assert.deepEqual(after[0], before[0]);
  assert.equal(after[1].text, '北港新码头。');
  assert.equal(after[1].anchors[0].floor, 2);
});

test('无消息标识时，重载按正文与前文认回原记录，删楼后定位唯一的回复并保留旧历史', async t => {
  const { chat, rows, reply, emit } = await setup(t);
  chat.push({ is_user: true, mes: '下一站？' }, { name: '艾琳', mes: '北港。' });
  await reply(2);
  await reply(4);
  const before = await rows();
  chat.splice(0, chat.length, ...structuredClone(chat));
  await emit('CHAT_CHANGED');
  await reply(2);
  assert.deepEqual(await rows(), before);
  chat.splice(1, 2);
  await emit('MESSAGE_DELETED', 1);
  await reply(2);
  const after = await rows();
  assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
  assert.equal(after[1].anchors[0].floor, 2);
  chat[2] = { name: '艾琳', mes: '还是北港。' };
  await reply(2, 'regenerate');
  assert.deepEqual((await rows()).map(r => r.text), [before[0].text, '还是北港。']);
  chat.splice(2);
  await emit('MESSAGE_DELETED', 2);
  chat.push({ name: '艾琳', mes: '换艘船。' });
  await reply(2);
  assert.deepEqual((await rows()).map(r => r.text), [before[0].text, '还是北港。', '换艘船。']);
});

const autoRequest = '以后每条回复记一次航线。';
async function assistant(t) {
  const h = makeNativeDirectorHost({ backend() { throw Error('不应向模型发送固定记录任务'); } });
  t.after(() => h.dispose());
  const skills = h.api.skills;
  await skills.ready();
  const run = (text, options) => h.agent.run(text, { confirm: async () => 'allow', ...options });
  const rows = async key => ((await skills.data(key))['log.jsonl'] || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  return { ...h, skills, run, rows };
}

test('一句话在本聊天启用回复记录，先试跑，真实收楼去重，重复委托和日常记录零主请求', async t => {
  const h = await assistant(t);
  const r = await h.run(autoRequest);
  assert.equal(r.error, '');
  assert.ok(!r.unverified);
  const key = r.outcome.target;
  const st = h.skills.status(key);
  assert.equal(st.levels.chat, true);
  assert.equal(st.levels.card, null);
  assert.equal(st.levels.global, false);
  assert.equal(st.recent.dryRun, true);
  assert.equal(st.recent.status, 'done');
  assert.deepEqual(await h.rows(key), []);
  assert.match(r.answer, /当前聊天/);
  assert.match(r.answer, /暂停|先停/);
  h.chat.push({ is_user: true, mes: '去哪里？' }, { name: '艾琳', mes: '向西去旧港。' });
  await h.emit('MESSAGE_RECEIVED', 4);
  await h.emit('MESSAGE_RECEIVED', 4);
  assert.deepEqual((await h.rows(key)).map(row => row.text), ['向西去旧港。']);
  const again = await h.run('以后每次收到回复，帮我记一条航线，同一条只记一次。');
  assert.equal(again.outcome.target, key);
  assert.equal(again.steps.length, 0);
  assert.equal(again.changes, 0);
  assert.equal(h.backendCalls.length, 0);
});

test('上次那个先停只暂停同一聊天和对话最后委托的记录，保留历史，可恢复，停用期间不补记', async t => {
  const h = await assistant(t);
  const route = (await h.run(autoRequest)).outcome.target;
  const weather = (await h.run('以后每条回复记录一次「天气」。')).outcome.target;
  assert.notEqual(route, weather);
  const push = async mes => {
    h.chat.push({ name: '艾琳', mes });
    await h.emit('MESSAGE_RECEIVED', h.chat.length - 1);
  };
  await push('晴，离港。');
  const orig = h.agent.threads.currentId();
  await h.agent.threads.create();
  const other = await h.run('上次那个先停。');
  assert.equal(other.steps.length, 0);
  assert.equal(h.skills.status(weather).enabled, true);
  await h.agent.threads.select(orig);
  const paused = await h.run('上次那个先停。');
  assert.equal(paused.error, '');
  assert.equal(paused.outcome?.target, weather);
  assert.match(paused.answer, /天气.*暂停|暂停.*天气/);
  assert.equal(h.skills.status(weather).levels.chat, false);
  assert.equal(h.skills.status(route).levels.chat, true);
  await push('转阴。');
  assert.deepEqual((await h.rows(weather)).map(x => x.text), ['晴，离港。']);
  assert.equal((await h.run('这个先停了。')).changes, 0);
  const resumed = await h.run('恢复上次那个。');
  assert.equal(resumed.outcome.target, weather);
  assert.equal(h.skills.status(weather).levels.chat, true);
  await push('起雾了。');
  assert.deepEqual((await h.rows(weather)).map(x => x.text), ['晴，离港。', '起雾了。']);
  assert.equal((await h.rows(route)).length, 3);
  assert.equal(h.backendCalls.length, 0);
});

test('自动记录仍在去抖队列时停用立即取消，已排队的旧事件不落账', async t => {
  const h = await setup(t);
  const pending = structuredClone(manifest);
  pending.hooks[0].debounceMs = 60;
  await h.skills.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(pending) } }, { editing: true, overwrite: true });
  const hold = setTimeout(() => {}, 800);
  t.after(() => clearTimeout(hold));
  const old = h.reply(2);
  await h.skills.enable(name, 'chat', false);
  await old;
  assert.deepEqual(await h.rows(), []);
  await h.skills.enable(name, 'chat', true);
  h.chat.push({ name: '艾琳', mes: '启用后的第一条。' });
  await h.reply(3);
  assert.deepEqual((await h.rows()).map(row => row.text), ['启用后的第一条。']);
});

test('重开聊天只补启用后漏掉的正文，反复重开、迟到、暂停与切聊天不跨范围', async t => {
  const h = await assistant(t);
  const result = await h.run(autoRequest);
  const key = result.outcome.target;
  const texts = async () => (await h.rows(key)).map(x => x.text);
  const append = mes => h.chat.push({ is_user: true, mes: '去哪？' }, { name: '艾琳', mes });
  await h.emit('MESSAGE_RECEIVED', 2);
  assert.deepEqual(await texts(), []);
  append('北岸。');
  await h.emit('MESSAGE_RECEIVED', 4);
  append('靠岸。');
  h.chat.push({ is_system: true, mes: '隐藏' }, { name: '艾琳', mes: '起锚。' });
  await h.emit('CHAT_CHANGED');
  await h.emit('CHAT_CHANGED');
  await h.emit('MESSAGE_RECEIVED', 6);
  assert.deepEqual(await texts(), ['北岸。', '靠岸。', '起锚。']);
  const ledger = JSON.parse((await h.skills.data(key))['ledger.json']);
  assert.equal(ledger.length, 3);
  assert.equal(new Set(ledger.map(r => r.segmentId)).size, 3);
  await h.run('暂停航线记录。');
  append('暂停期间。');
  await h.emit('CHAT_CHANGED');
  await h.run('恢复航线记录。');
  await h.emit('MESSAGE_RECEIVED', 10);
  append('新一天。');
  await h.emit('CHAT_CHANGED');
  assert.deepEqual(await texts(), ['北岸。', '靠岸。', '起锚。', '新一天。']);
  h.ctx.chatId = 'unrelated';
  await h.emit('CHAT_CHANGED');
  await h.emit('MESSAGE_RECEIVED', 12);
  assert.deepEqual(await texts(), []);
  assert.equal(h.backendCalls.length, 0);
  assert.match(result.answer, /重开|重新打开/);
  assert.match(result.answer, /关.*不运行|关.*不会运行/);
});

test('只记一次取最近的回复，跳过用户楼，重复零写入，整轮撤销且从不打开自动开关', async t => {
  const h = await assistant(t);
  h.chat.push({ is_user: true, mes: '这是我刚才发出去的。' });
  const r = await h.run('帮我记一下航线。');
  assert.equal(r.error, '');
  assert.ok(!r.unverified, r.answer);
  const key = r.outcome.target;
  assert.deepEqual((await h.rows(key)).map(x => x.text), [h.chat[2].mes]);
  assert.equal(h.skills.status(key).enabled, false);
  assert.equal(h.skills.hasHook('after_reply'), false);
  const again = await h.run('把上一条回复记到「航线」。');
  assert.equal(again.outcome.target, key);
  assert.equal(again.steps.length, 0);
  h.chat.push({ name: '艾琳', mes: '我们明天再走。' });
  await h.emit('MESSAGE_RECEIVED', 4);
  assert.equal((await h.rows(key)).length, 1);
  const next = await h.run('把这条回复记到「航线」。');
  assert.deepEqual((await h.rows(key)).map(x => x.text), [h.chat[2].mes, h.chat[4].mes]);
  assert.deepEqual(Array.from(next.steps, s => s.name).filter(x => x === 'write'), []);
  const undo = await h.agent.undo(next.runId);
  assert.equal(undo.conflicts.length, 0);
  assert.deepEqual((await h.rows(key)).map(x => x.text), [h.chat[2].mes]);
  assert.equal(JSON.parse((await h.skills.data(key))['ledger.json']).length, 1);
  assert.equal(h.backendCalls.length, 0);
});

const shortcutRequest = '加一个「记航线」按钮，点一下把上一条回复记到「航线」。';
const ui = 'assistant:/ui.json';

test('单次做法复用成快捷按钮，点按不请求模型，不改原按钮，不自行启用，重复和撤销不丢已有包', async t => {
  const h = await assistant(t);
  const first = await h.run('帮我记一下航线。');
  const key = first.outcome.target;
  const before = await h.readJson(ui);
  const result = await h.run(shortcutRequest);
  assert.equal(result.error, '');
  assert.ok(!result.unverified, result.answer);
  assert.equal(result.outcome.target, key);
  const current = await h.readJson(ui);
  const button = current.shortcuts.at(-1);
  assert.deepEqual(button, { label: '记航线', skill: key, action: 'record' });
  assert.deepEqual(current, { ...before, shortcuts: [...before.shortcuts, button] });
  assert.equal(h.skills.status(key).enabled, false);
  const again = await h.run(shortcutRequest);
  assert.equal(again.steps.length, 0);
  h.chat.push({ name: '艾琳', mes: '去西港。' });
  await h.emit('MESSAGE_RECEIVED', 3);
  assert.equal((await h.rows(key)).length, 1);
  await h.skills.run(button.skill, button.action);
  await h.skills.run(button.skill, button.action);
  assert.deepEqual((await h.rows(key)).map(row => row.text), [h.chat[2].mes, '去西港。']);
  assert.equal((await h.agent.undo(result.runId)).conflicts.length, 0);
  assert.deepEqual(await h.readJson(ui), before);
  assert.ok(h.skills.get(key));
  assert.equal(h.backendCalls.length, 0);
});

test('同一句委托先停上次的任务再开新记录，保留旧数据，撤销同时还原两处聊天开关', async t => {
  const h = await assistant(t);
  const old = (await h.run('以后每条回复记一次天气。')).outcome.target;
  h.chat.push({ name: '艾琳', mes: '晴。' });
  await h.emit('MESSAGE_RECEIVED', 3);
  const result = await h.run('以后每条回复记一次航线。上次那个先停。');
  assert.equal(result.error, '');
  assert.ok(!result.unverified, result.answer);
  const current = result.outcome.target;
  assert.notEqual(current, old);
  assert.equal(h.skills.status(old).levels.chat, false);
  assert.equal(h.skills.status(current).levels.chat, true);
  assert.match(result.answer, /暂停.*天气/);
  assert.match(result.answer, /航线/);
  h.chat.push({ name: '艾琳', mes: '往南港去。' });
  await h.emit('MESSAGE_RECEIVED', 4);
  assert.deepEqual((await h.rows(old)).map(r => r.text), ['晴。']);
  assert.deepEqual((await h.rows(current)).map(r => r.text), ['往南港去。']);
  assert.equal((await h.agent.undo(result.runId)).conflicts.length, 0);
  assert.equal(h.skills.status(old).enabled, true);
  assert.ok(!h.skills.status(current)?.enabled);
  assert.equal(h.backendCalls.length, 0);
});

test('切换记录中途停止，继续时记住已停的任务，核对原试跑并只做缺的开关', async t => {
  const h = await assistant(t);
  const old = (await h.run('以后每条回复记一次天气。')).outcome.target;
  let pausing;
  const switched = autoRequest + '上次那个先停。';
  const first = await h.run(switched, { onEvent(e) {
    if (e.type === 'tool_start' && e.args?.path === 'assistant:/packs/' + old + '.json') pausing = e.id;
    if (e.type === 'tool_end' && e.id === pausing) h.agent.stop();
  } });
  const key = first.outcome.target;
  assert.ok(first.aborted);
  assert.ok(!h.skills.status(old).enabled && !h.skills.status(key).enabled);
  const trial = h.skills.status(key).recent.id;
  await h.emit('CHAT_CHANGED');
  const next = await h.run('继续');
  assert.equal(next.runId, first.runId);
  assert.equal(next.outcome.target, key);
  assert.equal(next.steps.length, 1, JSON.stringify(next.steps));
  assert.equal(next.steps[0].args.path, 'assistant:/packs/' + key + '.json');
  assert.equal(next.outcome.trialId, trial);
  assert.equal(h.skills.status(key).enabled, true);
  assert.equal(h.skills.status(old).enabled, false);
  assert.equal((await h.run(switched)).steps.length, 0);
  assert.equal((await h.agent.undo(next.runId)).conflicts.length, 0);
  assert.ok(h.skills.status(old).enabled);
  assert.equal(h.backendCalls.length, 0);
});

test('拒绝新记录的开关时保留已暂停的旧任务，明确说明部分结果，不再追问或暗中恢复', async t => {
  const h = await assistant(t);
  const old = (await h.run('以后每条回复记一次天气。')).outcome.target;
  const asks = [];
  const r = await h.run(autoRequest + '上次那个先停。', { confirm: async item => {
    asks.push(item.path);
    return item.path === 'assistant:/packs/' + old + '.json' ? 'allow' : 'deny';
  } });
  assert.equal(r.unverified, true);
  assert.match(r.answer, /已暂停.*天气/);
  assert.match(r.answer, /未获准|拒绝/);
  assert.equal(asks.length, 2);
  assert.equal(h.skills.status(old).enabled, false);
  assert.equal(h.skills.status(r.outcome.target).enabled, false);
  assert.ok(!r.task.resumed);
  assert.equal(r.task.denied, true);
  assert.equal(h.backendCalls.length, 0);
  assert.equal((await h.agent.undo(r.runId)).conflicts.length, 0);
  assert.equal(h.skills.status(old).enabled, true);
});

test('被停止的半条正文不因重开补记；续写完整后只入账一次', async t => {
  const h = await assistant(t);
  const key = (await h.run(autoRequest)).outcome.target;
  h.chat.push({ is_user: true, mes: '航线？' }, { name: '艾琳', mes: '穿过海' });
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  h.ctx.streamingProcessor = { isStopped: true, abortController: { signal: { aborted: true } } };
  await h.emit('MESSAGE_RECEIVED', 4);
  await h.emit('GENERATION_STOPPED');
  h.ctx.streamingProcessor = null;
  assert.deepEqual(await h.rows(key), []);
  await h.emit('CHAT_CHANGED');
  assert.deepEqual(await h.rows(key), []);
  h.chat[4].mes = '穿过海峡，停在北港。';
  await h.emit('GENERATION_STARTED', 'continue', {}, false);
  await h.emit('MESSAGE_RECEIVED', 4, 'continue');
  await h.emit('GENERATION_ENDED');
  await h.emit('CHAT_CHANGED');
  assert.deepEqual((await h.rows(key)).map(x => x.text), [h.chat[4].mes]);
});

test('用行为包页面暂停或全局暂停后，恢复与重开都不补记暂停期间的回复', async t => {
  const h = await assistant(t);
  const key = (await h.run(autoRequest)).outcome.target;
  for (const how of ['package', 'global']) {
    const pause = v => how === 'package' ? h.skills.pause(key, v) : h.skills.saveSettings({ paused: v });
    await pause(true);
    h.chat.push({ name: '艾琳', mes: '暂停 ' + how });
    await h.emit('MESSAGE_RECEIVED', h.chat.length - 1);
    await pause(false);
    h.chat.push({ name: '艾琳', mes: '继续 ' + how });
    await h.emit('CHAT_CHANGED');
  }
  assert.deepEqual((await h.rows(key)).map(x => x.text), ['继续 package', '继续 global']);
});

test('同一楼删掉再发完全相同的正文，宿主标识不同要另记，编辑新楼不能改到旧记录', async t => {
  const h = await assistant(t);
  const key = (await h.run(autoRequest)).outcome.target;
  const post = async uuid => {
    h.chat.push({ is_user: false, uuid, name: '艾琳', mes: '向西。' });
    await h.emit('MESSAGE_RECEIVED', 3);
  };
  await post('old');
  const original = (await h.rows(key))[0];
  h.chat.pop();
  await h.emit('MESSAGE_DELETED', 3);
  await post('new');
  assert.equal((await h.rows(key)).length, 2);
  h.chat[3] = { ...h.chat[3], mes: '改向南。' };
  await h.emit('MESSAGE_EDITED', 3);
  const after = await h.rows(key);
  assert.deepEqual(after[0], original);
  assert.notEqual(after[0].id, after[1].id);
  assert.equal(after[1].text, '改向南。');
  await h.emit('CHAT_CHANGED');
  assert.deepEqual(await h.rows(key), after);
});

test('引用、反问、否定、全局范围和一次性说明都交给原对话，不能误安装记录', async t => {
  const prompts = [
    '“以后每条回复记一次航线。”这句话是什么意思？',
    '以后每条回复记一次航线怎么样？',
    '先不要以后每条回复记一次航线。',
    '给所有聊天以后每条回复记一次航线。',
    '以后每条回复记一次航线，但先别做。',
    '假如上次那个先停了。',
  ];
  for (const prompt of prompts) {
    const h = makeNativeDirectorHost({ backend: () => nativeReply({ content: '我们先讨论做法。' }) });
    t.after(() => h.dispose());
    await h.api.skills.ready();
    const before = h.api.skills.list().map(p => p.name);
    const result = await h.agent.run(prompt);
    assert.equal(result.outcome, undefined, prompt);
    assert.equal(result.usage.mainRequests, 1);
    assert.equal(result.changes, 0);
    assert.deepEqual(h.api.skills.list().map(p => p.name), before);
  }
});

test('按需查逐条回复的能力，说明记录身份、停用与重开范围，查询本身不安装', async t => {
  const h = makeNativeDirectorHost({ backend: (body, turn) => turn === 1
    ? nativeReply({ tool_calls: [toolCall('capabilities', { query: '记录回复 去重' })] }, 'tool_calls')
    : nativeReply({ content: '可以按条记录。' }) });
  t.after(() => h.dispose());
  await h.api.skills.ready();
  const result = await h.agent.run('逐条记录回复要怎么去重？');
  assert.equal(result.changes, 0);
  const report = JSON.parse(h.backendCalls[1].body.messages.at(-1).content);
  const info = report.methods?.find(m => m.name === 'reply-log');
  assert.equal(info?.scope, 'chat');
  assert.match(info.requires, /明确/);
  assert.match(info.verify, /重掷/);
  assert.match(info.verify, /暂停/);
  assert.match(info.verify, /重开/);
  assert.equal(info.cost.requests, 0);
});

test('等待已有确认时原楼被替换，过期正文和锚点都不提交，下一次真实收楼只记录新内容', async t => {
  const h = await assistant(t);
  const key = (await h.run(autoRequest)).outcome.target;
  const path = h.skills.storage(key).chat + '/log.jsonl';
  h.agent.saveSettings({ rules: [{ pattern: path, effect: 'ask', action: 'write', skill: key }] });
  h.chat.push({ uuid: 'first', name: '艾琳', mes: '即将撤回。' });
  const pending = h.emit('MESSAGE_RECEIVED', 3);
  const ticket = await until(() => h.skills.approvals.list()[0], '等待工作区写入确认');
  h.chat[3] = { uuid: 'next', name: '艾琳', mes: '新的正文。' };
  h.skills.approvals.approve(ticket.id);
  await pending;
  assert.deepEqual(await h.rows(key), []);
  assert.equal((await h.skills.data(key))['ledger.json'], undefined);
  h.agent.saveSettings({ rules: [] });
  await h.emit('MESSAGE_RECEIVED', 3);
  assert.deepEqual((await h.rows(key)).map(row => row.text), ['新的正文。']);
});

test('改写或删除启用边界后不倒收旧回复，新楼可占回原位置，重开仍能补记', async t => {
  for (const mode of ['swipe', 'delete', 'delete-id', 'earlier', 'late']) {
    const h = await assistant(t);
    const old = h.chat[2];
    if (mode === 'delete-id') old.uuid = 'before-start';
    const key = (await h.run(autoRequest)).outcome.target;
    const receive = i => h.emit('MESSAGE_RECEIVED', i, 'normal');
    if (mode === 'swipe' || mode === 'late') {
      old.mes = '启用前的回复改过了。';
      if (mode !== 'late') await h.emit('MESSAGE_SWIPED', 2);
      else h.chat[2] = { ...old }; // 宿主重新载入消息对象且没有发变更通知。
      await receive(2);
    } else if (mode === 'earlier') {
      h.chat.splice(1, 1);
      await h.emit('MESSAGE_DELETED', 1);
      await receive(1);
    } else {
      h.chat.pop();
      await h.emit('MESSAGE_DELETED', 2);
      await h.emit('MESSAGE_DELETED', 2);
    }
    await receive(0);
    assert.deepEqual(await h.rows(key), [], mode + ' 不能把旧楼当成新回复');
    const next = h.chat.push({ name: '艾琳', mes: '新的正文。' }) - 1;
    await receive(next);
    if (mode !== 'late') h.chat.push({ name: '艾琳', mes: '离线期间的正文。' });
    await h.emit('CHAT_CHANGED');
    await h.emit('CHAT_CHANGED');
    assert.deepEqual((await h.rows(key)).map(x => x.text), mode === 'late'
      ? ['新的正文。'] : ['新的正文。', '离线期间的正文。'], mode);
    assert.equal(h.backendCalls.length, 0);
  }
});

test('多楼一次移位且没有删除通知，启用边界仍在原消息上，迟到的旧楼不收，新楼回到旧楼号仍可收', async t => {
  const h = await assistant(t);
  h.chat.push({ is_user: true, mes: '接下来？' }, { name: '艾琳', mes: '边界。' });
  const key = (await h.run(autoRequest)).outcome.target;
  h.chat.splice(0, 2);
  await h.emit('MESSAGE_RECEIVED', 0);
  assert.deepEqual(await h.rows(key), []);
  h.chat.push({ is_user: true, mes: '之后？' }, { name: '艾琳', mes: '新楼。' });
  await h.emit('MESSAGE_RECEIVED', 4);
  await h.emit('CHAT_CHANGED');
  assert.deepEqual((await h.rows(key)).map(x => x.text), ['新楼。']);
  assert.equal(h.backendCalls.length, 0);
});
