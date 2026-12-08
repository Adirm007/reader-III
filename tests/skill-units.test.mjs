/*
 * §10.1 单测：纯逻辑装进 vm 单测；运行器部分用整包 + mock 酒馆 + 脚本化模型（只替代上游模型）。
 * 断言只认 key 与位置、不认占位文字，日后填文案不会弄坏这里。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeHost, until, sleep, plain } from './director-host.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => fs.readFileSync(root + file, 'utf8');
function load(files, extra = {}) {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, ...extra });
  for (const file of files) vm.runInContext(read(file), ctx, { filename: file });
  return ctx.__ReaderIIIModules;
}
const pure = load(['src/agent/skill-expr.js', 'src/agent/skill-schema.js', 'src/agent/turns.js']);

/* ---------- schema 与表达式 ---------- */
test('schema：每类字段错误都报出字段路径，坏键被拦', () => {
  const bad = {
    schema: 'x', name: 'Bad Name', scope: 'room', defaults: { enabled: 'yes' }, models: { a: { follow: 'b' }, b: { follow: 'a' } },
    settings: [{ key: 'n', type: 'number', min: 5, max: 1, default: 9 }, { key: 'n', type: 'select' }],
    slots: [{ key: 's', position: 9 }], markers: [{ id: 'm', pattern: '(' }], permissions: [{ effect: 'fly' }],
    hooks: [
      { id: 'h', on: 'after_rply', steps: [{ id: 'x', type: 'teleport' }, { id: 'y', type: 'write' }, { id: 'z', type: 'llm', output: 'xml' }] },
      { id: 'e', on: 'event', steps: [] },
      { id: 'i', on: 'after_reply', intervalMs: 5, mode: 'instant', when: '1 +', steps: [] },
    ],
    actions: [{ id: 'a', steps: [{ id: 's1', type: 'script' }, { id: 's2', type: 'branch', if: 'true', then: [{ id: 'q', type: 'set' }] }] }],
  };
  const paths = pure.skillSchema.validate(bad).errors.map((e) => e.path);
  for (const expected of ['schema', 'name', 'scope', 'defaults.enabled', 'models.a.follow', 'settings[0].default', 'settings[1].key', 'settings[1].options',
    'slots[0].position', 'markers[0].pattern', 'permissions[0].effect', 'hooks[0].on', 'hooks[0].steps[0].type', 'hooks[0].steps[1].path',
    'hooks[0].steps[2].output', 'hooks[1].event', 'hooks[2].intervalMs', 'hooks[2].mode', 'hooks[2].when', 'actions[0].steps[0].file',
    'actions[0].steps[1].then[0].path']) assert.ok(paths.includes(expected), expected + ' 不在 ' + paths.join(','));
  const proto = pure.skillSchema.validate('{"schema":"reader-ii-skill/1","name":"ok-name","__proto__":{"x":1}}');
  assert.ok(proto.errors.some((e) => /__proto__/.test(e.path)));
  assert.equal(pure.skillSchema.validate({ schema: 'reader-ii-skill/1', name: 'ok-name' }, 'other-name').errors[0].path, 'name');
  assert.ok(pure.skillSchema.validateBundle({ format: 'reader-ii-skill-bundle/1', files: { '../x.md': '' } }).errors.some((e) => e.path === 'files.../x.md'));
  const risky = pure.skillSchema.validate({ schema: 'reader-ii-skill/1', name: 'risky-one', permissions: [{ effect: 'net', tool: 'web_fetch' }],
    actions: [{ id: 'a', steps: [{ id: 's', type: 'slash', command: '/echo' }, { id: 'p', type: 'script', target: 'page', code: 'return 1' }, { id: 't', type: 'tool', name: 'web_fetch' }] }] });
  assert.deepEqual(plain(risky.risks.map((r) => r.path)), ['permissions[0]', 'actions[0].steps[0]', 'actions[0].steps[1]', 'actions[0].steps[2]'], '导入时列出声明权限与高危步骤');
  const skeleton = pure.skillSchema.skeleton('blank-one', '测试');
  assert.equal(pure.skillSchema.validateBundle(skeleton, 'blank-one').ok, true, '空白骨架结构合法');
});

test('表达式与模板：纯求值，碰不到原型链与函数值，$${ 转义，单表达式保留原类型', () => {
  const E = pure.skillExpr;
  const ctx = { a: { b: [1, 2, 3] }, s: '测试', n: 7, o: { k: 'v' } };
  assert.equal(E.evaluate('a.b[1] + n * 2', ctx), 16);
  assert.equal(E.evaluate("len(a.b) > 2 && s == '测试' ? 'y' : 'n'", ctx), 'y');
  assert.equal(E.evaluate('missing ?? 5', ctx), 5);
  assert.equal(E.evaluate("'k' in o", ctx), true);
  assert.equal(E.evaluate("join(split('a,b', ','), '|')", ctx), 'a|b');
  assert.equal(E.render('x=${n} $${n}', ctx), 'x=7 ${n}');
  assert.deepEqual(plain(E.render('${a.b}', ctx)), [1, 2, 3]);
  for (const attack of ['constructor', 'a.constructor', 'a["__proto__"]', 'o.toString', 's.length.constructor', "a['constructor']['constructor']('return 1')()", 'this', 'globalThis', 'process', 'o.hasOwnProperty']) {
    let value;
    try { value = E.evaluate(attack, ctx); } catch (error) { value = 'blocked'; }
    assert.ok(value === undefined || value === 'blocked', attack);
  }
  assert.throws(() => E.evaluate('eval("1")', ctx), /未知函数/);
  assert.throws(() => E.parse('a +'), /表达式/);
  assert.throws(() => E.evaluate("parse_json('{\"__proto__\":{\"x\":1}}').__proto__", ctx), /不可访问/);
  assert.throws(() => E.evaluate('f()', { f: () => 1 }), /未知函数/);
  assert.throws(() => E.evaluate('o.f', { o: { f() {} } }), /不是数据/);
  assert.equal(({}).x, undefined);
});

/* ---------- turns ---------- */
test('turns：markers 归一化、锚点、快照环、台账 unprocessed（追加 / Swipe / 改旧楼 / 删中间楼 / 重新生成）与孤儿', () => {
  const T = pure.skillTurns;
  const chat = ['A0', 'U1', 'A2', 'U3', 'A4'].map((mes) => ({ is_user: mes[0] === 'U', mes, name: mes[0] }));
  const base = T.createChatView(chat).contentHash(4);
  chat[4].mes = 'A4<m>块</m>';
  assert.notEqual(T.createChatView(chat).contentHash(4), base, '没登记 marker 时插块会改指纹');
  T.setMarkers('pkg', [{ pattern: '<m>[\\s\\S]*?</m>', fingerprint: 'ignore', prompt: 'strip' }]);
  assert.equal(T.createChatView(chat).contentHash(4), base, 'fingerprint: ignore 的块整块剥掉');
  assert.equal(T.stripMarkers(chat[4].mes, 'prompt'), 'A4');
  assert.ok(T.hasMarkers('prompt'));
  T.setMarkers('pkg', []);
  assert.ok(!T.hasMarkers('prompt'));
  chat[4].mes = 'A4';
  const view = () => T.createChatView(chat);
  const ledger = [0, 1, 2].map((floor) => T.anchorOf(view(), floor));
  assert.deepEqual(plain(T.unprocessed(view(), ledger)), [3, 4]);
  chat.push({ is_user: true, mes: 'U5' }, { is_user: false, mes: 'A6' });
  assert.deepEqual(plain(T.unprocessed(view(), ledger)), [3, 4, 5, 6], '追加');
  chat[2].mes = 'A2·另一页';
  assert.deepEqual(plain(T.unprocessed(view(), ledger)), [2, 3, 4, 5, 6], 'Swipe 了已处理的楼');
  chat[2].mes = 'A2';
  chat[0].mes = 'A0·改过';
  assert.deepEqual(plain(T.unprocessed(view(), ledger)), [0, 1, 2, 3, 4, 5, 6], '改旧楼：它和后面几楼的前文指纹都对不上');
  chat[0].mes = 'A0';
  const removed = chat.splice(1, 1);
  assert.deepEqual(plain(T.unprocessed(view(), ledger)), [1, 2, 3, 4, 5], '删中间楼：之前的仍算处理过');
  chat.splice(1, 0, ...removed);
  const all = chat.map((_, floor) => T.anchorOf(view(), floor));
  chat[6].mes = 'A6·重新生成';
  assert.deepEqual(plain(T.unprocessed(view(), all)), [6], '重新生成');
  assert.equal(T.snapshotMatches(all[6], view(), Infinity), false, '对不上的就是孤儿');
  assert.equal(T.snapshotMatches(all[5], view(), Infinity), true);
  const ring = T.pushRing(T.pushRing([], { ...all[4], brief: '甲' }), { ...all[6], brief: '乙' });
  assert.equal(T.pickSnapshot({ ring }, view(), Infinity).entry.brief, '甲', '最新的那条落空时退回更早的');
  const anchor = T.injectionAnchor(view(), 'swipe');
  assert.deepEqual([anchor.excluded, anchor.maxFloor, anchor.floor], [6, 5, 4], 'swipe 排除待替换的末楼');
});

/* ---------- 动态槽位 ---------- */
test('placement：注册注销、uid 稳定避开 1–4 且持久、未加载槽位的已存配置不丢', () => {
  const store = new Map();
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const P = load(['src/reader-prompt-placement.js'], { localStorage }).readerPromptPlacement;
  const a = P.register('pkg/a', { label: '甲', position: 4, depth: 2, order: 150 });
  assert.ok(a.uid >= 5);
  assert.equal(P.register('pkg/a', { label: '甲' }).uid, a.uid);
  assert.equal(P.register('director').uid, 4, '导演的 uid 不变');
  assert.notEqual(P.register('pkg/b').uid, a.uid);
  const again = load(['src/reader-prompt-placement.js'], { localStorage }).readerPromptPlacement;
  assert.equal(again.register('pkg/a').uid, a.uid, '重新加载后 uid 不变');
  const ctx = { extensionSettings: { reader_iii: { storyPromptPlacement: { 'pkg/later': { enabled: false, position: 2, depth: 3, order: 10 } } } }, saveSettingsDebounced() {} };
  assert.deepEqual(plain(P.placements(ctx)['pkg/later']), { enabled: false, position: 2, depth: 3, order: 10 }, '没加载的槽位配置原样保留');
  P.save(ctx, { 'pkg/a': { enabled: true, position: 1, order: 20, depth: 1, role: 0 } });
  assert.equal(ctx.extensionSettings.reader_iii.storyPromptPlacement['pkg/later'].position, 2, '保存别的槽位时不丢它');
  P.unregister('pkg/a');
  assert.ok(!P.slots.some((slot) => slot.key === 'pkg/a'));
  P.unregister('director');
  assert.ok(P.slots.some((slot) => slot.key === 'director'), '导演槽位注销不掉');
});

const SLOT_PACK = (name, extra = {}) => ({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({
  schema: 'reader-ii-skill/1', name, slots: [{ key: 'note', label: '测试', position: 4, depth: 1, order: 200 }],
  hooks: [{ id: 'put', on: 'before_generation', mode: 'blocking', steps: [{ id: 'w', type: 'inject', slot: 'note', text: '测试·槽位内容 ${trigger.type}' }] }], ...extra,
}) } });
function events(names) {
  return ({ host, ctx }) => {
    for (const name of names) ctx.eventTypes[name] = name;
    const listeners = new Map();
    host.addEventListener = (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]);
    host.removeEventListener = (type, fn) => listeners.set(type, (listeners.get(type) || []).filter((x) => x !== fn));
    host.dispatchEvent = (event) => { for (const fn of [...(listeners.get(event.type) || [])]) fn(event); return true; };
  };
}
async function host(t, options = {}) {
  const h = makeHost({ agentSettings: { mode: 'card', approval: 'auto' }, ...options });
  t.after(() => h.dispose());
  await h.api.skills.ready();
  h.ends = [];
  h.api.skills.on('end', (record) => h.ends.push(record));
  return h;
}
async function add(h, b) { await h.api.skills.install(b); await h.api.skills.enable(JSON.parse(b.files['skill.json']).name, 'global', true); }

test('动态槽位：世界书通道注入、防吞槽兜底补回、同一次生成只跑一遍、注销后清掉', async (t) => {
  const h = await host(t);
  await add(h, SLOT_PACK('slot-check'));
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  const request = { type: 'normal', messages: [{ role: 'system', content: '测试·系统' }, { role: 'user', content: '测试·问' }] };
  await h.emit('CHAT_COMPLETION_SETTINGS_READY', request);           // 世界书通道被吞了：最终请求兜底补回
  assert.ok(request.messages.some((m) => String(m.content).includes('测试·槽位内容 normal')), '防吞槽补回动态槽位');
  const lore = { characterLore: [] };
  await h.emit('WORLDINFO_ENTRIES_LOADED', lore);
  assert.ok(lore.characterLore.some((entry) => entry.content === '测试·槽位内容 normal'));
  assert.equal(h.ends.filter((r) => r.name === 'slot-check').length, 1, '兜底与世界书通道共用同一次结果');
  await h.api.skills.enable('slot-check', 'global', false);
  assert.ok(h.modules.readerPromptPlacement.slots.some((slot) => slot.key === 'slot-check/note'), '停用后槽位仍列在位置设置里');
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  const off = { characterLore: [] };
  await h.emit('WORLDINFO_ENTRIES_LOADED', off);
  assert.ok(!off.characterLore.some((entry) => String(entry.content).includes('测试·槽位内容')), '停用后不再注入');
  await h.api.skills.remove('slot-check');
  assert.ok(!h.modules.readerPromptPlacement.slots.some((slot) => slot.key === 'slot-check/note'), '删包后槽位注销');
});

test('动态槽位：没有 WORLDINFO_ENTRIES_LOADED 的旧宿主走扩展提示词，等用户楼落地后再渲染', async (t) => {
  const prompts = {};
  const h = await host(t, { extend: ({ ctx }) => {
    delete ctx.eventTypes.WORLDINFO_ENTRIES_LOADED;
    ctx.setExtensionPrompt = (id, text) => { prompts[id] = text; };
  } });
  await add(h, SLOT_PACK('legacy-check'));
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·问' });
  await h.emit('MESSAGE_SENT', h.chat.length - 1);
  await until(() => prompts['reader_iii_skill_' + encodeURIComponent('legacy-check/note')], '旧宿主注入');
  assert.equal(prompts['reader_iii_skill_' + encodeURIComponent('legacy-check/note')], '测试·槽位内容 normal');
});

/* ---------- 钩子总线 ---------- */
const LOGGER = (name, hooks) => ({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({ schema: 'reader-ii-skill/1', name, hooks }) } });
const logStep = (file) => [{ id: 'w', type: 'write', path: '${storage.chat}/' + file, mode: 'jsonl', value: { type: '${trigger.type}', floor: '${trigger.floor}', on: '${trigger.on}' } }];
const jsonl = async (h, name, file) => String((await h.api.skills.data(name))[file] || '').split('\n').filter(Boolean).map((x) => JSON.parse(x));

test('钩子总线：dryRun、嵌套 quiet、first_message、impersonate、流式出错的半截都不触发 after_reply；greeting 只接 first_message', async (t) => {
  const h = await host(t, { extend: events(['IMPERSONATE_READY', 'MESSAGE_UPDATED']) });
  await add(h, LOGGER('bus-check', [{ id: 'reply', on: 'after_reply', steps: logStep('reply.jsonl') }, { id: 'hello', on: 'greeting', steps: logStep('hello.jsonl') }]));
  await h.emit('GENERATION_STARTED', 'normal', {}, true);            // 预演：辅助帧
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·预演' });
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');
  await h.emit('GENERATE_AFTER_DATA', {}, true);
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_STARTED', 'quiet', {}, false);            // 正文生成里嵌套的 quiet
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');
  await h.emit('GENERATION_ENDED', 3);
  await h.emit('MESSAGE_RECEIVED', 0, 'first_message');
  await h.emit('IMPERSONATE_READY', '测试·代写');
  h.ctx.streamingProcessor = { isStopped: true, abortController: { signal: { aborted: true } } };
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');                     // 流式出错：半截
  await h.emit('GENERATION_ENDED', 3);
  h.ctx.streamingProcessor = null;
  await sleep(80);
  assert.deepEqual(await jsonl(h, 'bus-check', 'reply.jsonl'), []);
  assert.deepEqual(await jsonl(h, 'bus-check', 'hello.jsonl'), [{ type: 'first_message', floor: 0, on: 'greeting' }]);
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');
  await h.emit('GENERATION_ENDED', 3);
  await until(async () => (await jsonl(h, 'bus-check', 'reply.jsonl')).length === 1, '正常收楼');
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');                     // 同一楼同一指纹：不再处理
  await sleep(60);
  assert.equal((await jsonl(h, 'bus-check', 'reply.jsonl')).length, 1);
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·漏发收楼事件' });   // 只有 GENERATION_ENDED：补偿调度
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_ENDED', 4);
  await until(async () => (await jsonl(h, 'bus-check', 'reply.jsonl')).length === 2, '补偿调度');
});

test('调度：去抖合并、单飞、后台并发上限、切聊天作废迟到结果、自己的写入不触发钩子', async (t) => {
  let release = [];
  const h = await host(t, {
    extend: (x) => { events(['MESSAGE_UPDATED'])(x); x.ctx.updateMessageBlock = (id) => { x.ctx.eventSource.emit('MESSAGE_UPDATED', id); }; },
    replies: { other: (call) => (call.system.includes('测试·慢') ? new Promise((resolve) => release.push(() => resolve('测试·慢回复'))) : '（测试）') },
  });
  const api = h.api.skills;
  await add(h, LOGGER('merge-check', [{ id: 'm', on: 'after_reply', per: 'message', debounceMs: 40, steps: logStep('m.jsonl') }]));
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·甲' });
  await h.emit('MESSAGE_RECEIVED', 3, 'normal');
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·乙' });
  await h.emit('MESSAGE_RECEIVED', 4, 'normal');
  await until(async () => (await jsonl(h, 'merge-check', 'm.jsonl')).length === 1, '去抖合并');
  await sleep(80);
  assert.deepEqual((await jsonl(h, 'merge-check', 'm.jsonl')).map((r) => r.floor), [4], '合并到最后一次触发');

  await api.enable('merge-check', 'global', false);
  const slow = (name) => LOGGER(name, [{ id: 'slow', on: 'after_reply', steps: [{ id: 'q', type: 'llm', system: ['测试·慢'], user: ['测试'] }] }]);
  await add(h, slow('lock-check'));
  await add(h, slow('other-check'));
  api.saveSettings({ concurrency: 1 });                              // 两个 Skill 的后台钩子：全局并发上限 1
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·并发' });
  await h.emit('MESSAGE_RECEIVED', h.chat.length - 1, 'normal');
  await until(() => release.length === 1, '一个在跑');
  await sleep(40);
  assert.equal(release.length, 1, '后台并发上限 1');
  release.shift()();
  await until(() => release.length === 1, '另一个接着跑');
  release.shift()();
  await until(() => h.ends.filter((r) => r.hook === 'slow').length === 2, '两个都跑完');
  api.saveSettings({ concurrency: 2 });
  const first = api.run('lock-check', 'slow');
  const second = api.run('lock-check', 'slow');                     // 同一 Skill 单飞：第二个排着
  await until(() => release.length === 1, '第一个在跑');
  await sleep(30);
  assert.equal(release.length, 1, '同一个 Skill 不并发');
  release.shift()();
  await first;
  await until(() => release.length === 1, '第二个接着跑');
  release.shift()();
  await second;

  const done = () => h.ends.filter((r) => r.name === 'other-check' && r.status === 'done').length;
  const before = done();
  const late = api.run('other-check', 'slow');                      // 切聊天：在途的作废
  await until(() => release.length === 1, '在途');
  h.ctx.chatId = 'chat-2';
  await h.emit('CHAT_CHANGED', 'chat-2');
  release.shift()();
  await late.catch(() => {});
  await sleep(40);
  assert.equal(done(), before, '迟到的结果作废');

  await api.enable('lock-check', 'global', false);
  await api.enable('other-check', 'global', false);
  await add(h, LOGGER('loop-check', [
    { id: 'patch', on: 'after_reply', steps: [{ id: 'p', type: 'patch_message', op: 'append', text: '·测试补记' }] },
    { id: 'changed', on: 'message_changed', steps: logStep('changed.jsonl') }]));
  h.chat.push({ name: '艾琳', is_user: false, mes: '测试·丙' });
  await h.emit('MESSAGE_RECEIVED', h.chat.length - 1, 'normal');
  await until(() => h.chat.at(-1).mes === '测试·丙·测试补记', '改楼');
  await sleep(80);
  assert.deepEqual(await jsonl(h, 'loop-check', 'changed.jsonl'), [], '自己的改楼不触发 message_changed');
  assert.equal(h.ends.filter((r) => r.name === 'loop-check' && r.hook === 'patch').length, 1, '也不会再触发 after_reply');
});

test('阻塞：release_last 用上一次的结果、步骤异常照样放行、before_prompt 超时 abort_generation', async (t) => {
  let hang = false, gate = null;
  const h = await host(t, { replies: { other: (call) => (hang ? new Promise((resolve) => { gate = resolve; }) : '测试·上一次') } });
  await add(h, { format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({
    schema: 'reader-ii-skill/1', name: 'block-check', slots: [{ key: 'note' }],
    hooks: [
      { id: 'gen', on: 'before_generation', mode: 'blocking', timeoutMs: 60, onTimeout: 'release_last', steps: [
        { id: 'q', type: 'llm', system: ['测试·阻塞'], user: ['${trigger.userInput}'] }, { id: 'w', type: 'inject', slot: 'note', text: '${steps.q}' }] },
      { id: 'boom', on: 'before_generation', mode: 'blocking', when: "trigger.userInput == '测试·炸'", steps: [{ id: 'r', type: 'read', path: 'ws:/不存在/文件' }] },
      { id: 'cut', on: 'before_prompt', mode: 'blocking', timeoutMs: 40, onTimeout: 'abort_generation', steps: [{ id: 'q', type: 'llm', system: ['测试·卡住'], user: ['x'] }] },
    ] }) } });
  const turn = async (text) => {
    await h.emit('GENERATION_STARTED', 'normal', {}, false);
    await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
    h.chat.push({ name: '林渡', is_user: true, mes: text });
    await h.emit('MESSAGE_SENT', h.chat.length - 1);
    const lore = { characterLore: [] };
    await h.emit('WORLDINFO_ENTRIES_LOADED', lore);
    return lore.characterLore.map((entry) => entry.content);
  };
  hang = false;
  assert.ok((await turn('测试·一')).includes('测试·上一次'));
  hang = true;
  const started = Date.now();
  assert.ok((await turn('测试·二')).includes('测试·上一次'), 'release_last 放行并沿用上一次');
  assert.ok(Date.now() - started < 3000, '没有卡住正文');
  if (gate) gate('测试·迟到');
  hang = false;
  assert.ok((await turn('测试·炸')).length >= 0, '步骤异常放行');
  assert.equal(h.ends.filter((r) => r.hook === 'boom').at(-1).status, 'failed');
  hang = true;
  let aborted = 0;
  await h.api.prompt.intercept(plain(h.chat), 8192, () => { aborted += 1; }, 'normal');
  assert.equal(aborted, 1, 'abort_generation 拦下这次生成');
  if (gate) gate('测试·迟到');
});

/* ---------- 去向与权限 ---------- */
test('去向：write 各模式、segment 锚定、原型污染被拦、edit_input 只在 user_message、deny 与档位照现有规则', async (t) => {
  const h = await host(t);
  const api = h.api.skills;
  await add(h, { format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({ schema: 'reader-ii-skill/1', name: 'dest-check', actions: [
    { id: 'files', steps: [
      { id: 'a', type: 'write', path: '${storage.chat}/r.txt', text: '甲' }, { id: 'b', type: 'write', path: '${storage.chat}/r.txt', mode: 'append', text: '乙' },
      { id: 'c', type: 'write', path: '${storage.chat}/l.jsonl', mode: 'jsonl', value: { n: 1 } }, { id: 'd', type: 'write', path: '${storage.chat}/l.jsonl', mode: 'jsonl', value: { n: 2 } },
      { id: 'e', type: 'write', path: '${storage.chat}/m.json', mode: 'json_merge', value: { a: { x: 1 } } }, { id: 'f', type: 'write', path: '${storage.chat}/m.json', mode: 'json_merge', value: { a: { y: 2 } } },
      { id: 'g', type: 'write', path: '${storage.chat}/s.jsonl', mode: 'segment', sources: [1, 2], text: '测试·段' },
    ] },
    { id: 'proto', steps: [{ id: 'p', type: 'set', path: 'vars.__proto__.polluted', value: 1 }] },
    { id: 'merge', steps: [{ id: 'p', type: 'write', path: '${storage.chat}/m.json', mode: 'json_merge', value: '${input.data}' }] },
    { id: 'input', steps: [{ id: 'p', type: 'edit_input', text: 'x' }] },
    { id: 'var', steps: [{ id: 'p', type: 'set_var', path: 'var:/chat.json', pointer: '/测试键', value: '测试·值' }] },
  ] }) } });
  await api.run('dest-check', 'files');
  const data = await api.data('dest-check');
  assert.equal(data['r.txt'], '甲乙');
  assert.deepEqual(data['l.jsonl'].trim().split('\n').map((x) => JSON.parse(x)), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(JSON.parse(data['m.json']), { a: { x: 1, y: 2 } });
  const segment = JSON.parse(data['s.jsonl']);
  assert.deepEqual(segment.anchors.map((a) => a.floor), [1, 2]);
  assert.ok(JSON.parse(data['ledger.json']).some((row) => row.kind === 'segment' && row.segmentId === segment.id), '段落进了台账');
  await assert.rejects(api.run('dest-check', 'proto'), /不可访问/);
  await assert.rejects(api.run('dest-check', 'merge', JSON.parse('{"data":{"__proto__":{"polluted":1}}}')), /不可访问/);   /* 运行时数据里的 __proto__ 也挡住 */
  assert.equal(({}).polluted, undefined);
  await assert.rejects(api.run('dest-check', 'input'), /user_message/);
  h.agent.saveSettings({ rules: [{ effect: 'deny', action: 'write', pattern: 'var:/chat.json#/测试键' }] });
  await assert.rejects(api.run('dest-check', 'var'), /权限规则/);
  h.agent.saveSettings({ rules: [], mode: 'readonly' });
  await assert.rejects(api.run('dest-check', 'var'), /档位/);
  h.agent.saveSettings({ mode: 'card' });
  await api.run('dest-check', 'var');
  assert.equal(h.ctx.chatMetadata.variables['测试键'], '测试·值');
  const ticketless = await api.run('dest-check', 'files', {}, { dryRun: true });   // 试运行：不落任何去向
  void ticketless;
  const dry = h.ends.filter((r) => r.name === 'dest-check' && r.dryRun).at(-1);
  assert.ok(dry.events.some((e) => e.type === 'write' && e.preview), '试运行列出将要写的地方');
  assert.equal((await api.data('dest-check'))['r.txt'], '甲乙', '试运行没有写');
});

test('权限自检与一键免问规则：只报告现有规则的判定，生成只对这个 Skill 生效的 allow', async (t) => {
  const h = await host(t, { agentSettings: { mode: 'card', approval: 'ask' } });
  const api = h.api.skills;
  await add(h, { format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify({ schema: 'reader-ii-skill/1', name: 'perm-check',
    permissions: [{ effect: 'write', scope: 'chat', path: 'var:/chat.json' }, { effect: 'read', path: 'chat:/0' }] }) } });
  assert.deepEqual(plain(api.preflight('perm-check').map((row) => row.decision)), ['ask', 'allow']);
  assert.equal(api.allowDeclared('perm-check'), 2);
  assert.deepEqual(plain(api.preflight('perm-check').map((row) => row.decision)), ['allow', 'allow']);
  assert.ok(h.agent.getSettings().rules.every((rule) => rule.skill === 'perm-check'));
  assert.equal(h.agent.permissions.evaluate({ effect: 'write', scope: 'chat', path: 'var:/chat.json', tool: 'write' }).decision, 'ask', '别的调用方不受这条规则影响');
});

test('夜梦助手写 ws:/skills 下的文件：工具结果里带回那个包重载后的校验结果', async (t) => {
  const h = await host(t);
  const report = await h.api.skills.report(['ws:/skills/none-here/x']);
  assert.equal(report, '', '不是包就不报');
  await h.vfs.write('ws:/skills/write-check/skill.json', '{"schema":"reader-ii-skill/1","name":"write-check","hooks":[{"id":"h","on":"nope","steps":[]}]}');
  const text = await h.api.skills.report(['ws:/skills/write-check/skill.json']);
  const rows = JSON.parse(text.slice(text.indexOf('\n') + 1));
  assert.equal(rows[0].skill, 'write-check');
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].errors[0].path, 'hooks[0].on');
  assert.ok(text.startsWith(h.modules.SKILL_COPY['prompt.skill.report'].text), '前导句走占位登记');
  await h.vfs.write('ws:/skills/write-check/skill.json', '{"schema":"reader-ii-skill/1","name":"write-check","description":"测试·行为包简介"}');
  await h.vfs.write('ws:/skills/write-check/SKILL.md', '---\nname: write-check\ndescription: 测试·旧简介\n---\n测试·行为包正文');
  await until(async () => String(await h.vfs.readText('kb:/write-check/SKILL.md')).includes('测试·行为包正文'), '行为包正文进知识目录');
  const listed = await h.vfs.list('kb:/', { offset: 0, limit: 200 });
  assert.equal(listed.items.find((item) => item.name === 'write-check').note, '测试·行为包简介', '知识目录简介取 skill.json 的 description');
});

/* ---------- Agent 循环 ---------- */
test('通用 Agent 循环：原生不支持时降级到文本协议并记住；断流的长半截抢救后接着写', async (t) => {
  const h = await host(t);
  const M = h.modules;
  let nativeCalls = 0;
  const fake = {
    taskToolSupport: () => ({ native: true, key: 'unit-key' }),
    chatTaskTools: async () => { nativeCalls += 1; throw Object.assign(new Error('测试'), { code: 'no_native_tools' }); },
    chatTask: async () => '<answer>测试·完</answer>',
  };
  const base = { llm: fake, kind: 'skill/unit/main', messages: [{ role: 'system', content: '测试·S' }, { role: 'user', content: '测试·U' }], tools: [], parseDelivery: (raw) => raw };
  const first = await M.runSkillAgent(base);
  assert.equal(first.protocol, 'text');
  assert.equal(nativeCalls, 1);
  await M.runSkillAgent(base);
  assert.equal(nativeCalls, 1, '降级记忆：同一连接不再试原生');
  const seen = [];
  const salvage = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => {
    seen.push(o.messages);
    if (seen.length === 1) throw Object.assign(new Error('测试·断流'), { code: 'stream_error', partialText: '测'.repeat(2500) });
    return '<answer>测试·续完</answer>';
  } };
  const out = await M.runSkillAgent({ ...base, llm: salvage });
  assert.equal(out.text, '<answer>测试·续完</answer>');
  assert.ok(seen[1].some((m) => m.role === 'assistant' && m.content === '测'.repeat(2500)), '半截作为已写出的内容接回去');
});

test('通用 Agent 循环（Skill 侧与导演同一个循环）：交付质检打回、流式进度、超窗压缩、轮数用尽后的收尾轮', async (t) => {
  const h = await host(t);
  const M = h.modules;
  const copy = (id) => M.SKILL_COPY['prompt.agent.' + id].text;
  const sys = [{ role: 'system', content: '测试·S' }, { role: 'user', content: '测试·U' }];

  /* 交付质检打回：不过关就带着 retry 占位与错误在同一会话里重来，过关后交回解析结果。 */
  const asked = [];
  const strict = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => { asked.push(o.messages); return asked.length === 1 ? '测试·不合格' : '测试·合格'; } };
  const delivered = await M.runSkillAgent({ llm: strict, kind: 'skill/unit/a', messages: sys, tools: [],
    parseDelivery: (raw) => { if (raw !== '测试·合格') throw new Error('测试·缺标签'); return { ok: raw }; } });
  assert.deepEqual(plain(delivered.parsed), { ok: '测试·合格' });
  const back = asked[1].at(-1);
  assert.ok(back.role === 'user' && back.content.includes(copy('retry')) && back.content.includes('测试·缺标签'), '打回提示走占位并带着错误');

  /* 流式进度：请求进行中的进度交给 onStream；请求结束之后晚到的进度不认。 */
  let late = null;
  const progress = [];
  const streaming = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => { o.onStream({ phase: 'text', textChars: 3 }); late = o.onStream; return '测试·流完'; } };
  await M.runSkillAgent({ llm: streaming, kind: 'skill/unit/b', messages: sys, tools: [], onStream: (p) => progress.push(p) });
  late({ phase: 'text', textChars: 9 });
  assert.deepEqual(plain(progress), [{ phase: 'text', textChars: 3 }]);

  /* 超窗压缩：窗口小、历史长时，较早的工具交互折叠成占位说明，发出去的比原来短。 */
  const long = [{ role: 'system', content: '测试·S' }, { role: 'user', content: '测试·U' }];
  for (let i = 0; i < 8; i += 1) {
    long.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'wb:/x/' + i }) } }] },
      { role: 'tool', tool_call_id: 'c' + i, toolName: 'read', toolStatus: 'ok', content: '测'.repeat(3000) + i });
  }
  const sent = [];
  const tight = { taskToolSupport: () => ({ native: true, key: 'unit-fit' }), chatTaskTools: async (o) => { sent.push(o.messages); return { text: '测试·压缩后完成', toolCalls: [] }; } };
  const fitted = await M.runSkillAgent({ llm: tight, kind: 'skill/unit/fit', messages: long, tools: [], contextWindow: 6000 });
  assert.equal(fitted.text, '测试·压缩后完成');
  const body = sent[0].map((m) => String(m.content)).join('\n');
  assert.ok(body.includes(copy('fold_batch')) || body.includes(copy('fold_result')), '折叠说明走占位');
  assert.ok(body.length < long.map((m) => String(m.content)).join('\n').length / 2, '发出去的比原来短得多');

  /* 轮数用尽：工作台里已经有内容，先进收尾轮（grace 占位、只认工作台工具），再用尽就最后一问（final 占位）交付。 */
  const calls = [];
  const looping = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => {
    calls.push(o.messages);
    if (o.messages.some((m) => String(m.content).includes(copy('final')))) return '测试·收尾交付';
    return calls.length === 1 ? M.agentProtocol.callBlock('draft_write', { file: 'notes', content: '测试·笔记' }) : M.agentProtocol.callBlock('read', { path: 'wb:/x/' + calls.length });
  } };
  const reader = { name: 'read', summary: '测试·读', effect: 'read', params: [{ name: 'path', type: 'string', required: true }], run: async (a) => '测试·内容' + a.path };
  const closed = await M.runSkillAgent({ llm: looping, kind: 'skill/unit/c', messages: sys, tools: [reader], workspace: ['notes'], maxRounds: 2 });
  assert.equal(closed.text, '测试·收尾交付');
  assert.equal(closed.workspace.notes, '测试·笔记');
  const seenText = calls.map((list) => list.map((m) => String(m.content)).join('\n'));
  assert.ok(seenText.some((text) => text.includes(copy('grace'))), '进了收尾轮');
  assert.ok(seenText.some((text) => text.includes(copy('grace_denied'))), '收尾轮里查阅工具不再执行');
});

test('通用 Agent 循环的三个可选项：check(files) 换掉 draft_check 报告、parseDelivery 拿到槽位、maxRevisions 定打回次数；不传时照旧', async (t) => {
  const h = await host(t);
  const M = h.modules;
  const copy = (id) => M.SKILL_COPY['prompt.agent.' + id].text;
  const sys = [{ role: 'system', content: '测试·S' }, { role: 'user', content: '测试·U' }];
  const text = (list) => list.map((m) => String(m.content)).join('\n');

  /* 写稿 → 自检 → 交付：check 拿到的是槽位 → 正文，报告原样作为 draft_check 的结果；parseDelivery 的第二参数是各槽位。 */
  function drafting() {
    const seen = [];
    const llm = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => {
      seen.push(o.messages);
      if (seen.length === 1) return M.agentProtocol.callBlock('draft_write', { file: 'script', content: '测试·剧本' });
      if (seen.length === 2) return M.agentProtocol.callBlock('draft_check', {});
      return '测试·交付';
    } };
    return { llm, seen };
  }
  const custom = drafting();
  const checked = [];
  const got = await M.runSkillAgent({ llm: custom.llm, kind: 'skill/unit/check', messages: sys, tools: [], workspace: ['script', 'index'],
    check: (files) => { checked.push(plain(files)); return '测试·自定义报告:' + Object.keys(files).join(','); },
    parseDelivery: (raw, files) => ({ raw, files: plain(files) }) });
  assert.deepEqual(checked, [{ script: '测试·剧本' }], 'check 拿到写过的槽位与正文');
  assert.ok(text(custom.seen[2]).includes('测试·自定义报告:script'), 'draft_check 的结果是调用方的报告');
  assert.deepEqual(plain(got.parsed), { raw: '测试·交付', files: { script: '测试·剧本' } });
  assert.deepEqual(plain(got.workspace), { script: '测试·剧本' });

  /* 返回对象时序列化成 JSON 交给模型。 */
  const objective = drafting();
  await M.runSkillAgent({ llm: objective.llm, kind: 'skill/unit/check-obj', messages: sys, tools: [], workspace: ['script'],
    check: () => ({ pass: false, issues: ['测试·缺板块'] }) });
  assert.ok(text(objective.seen[2]).includes(JSON.stringify({ pass: false, issues: ['测试·缺板块'] })));

  /* 不传 check：draft_check 仍是各槽位字数；不传 parseDelivery：parsed 就是原文。 */
  const plainRun = drafting();
  const bare = await M.runSkillAgent({ llm: plainRun.llm, kind: 'skill/unit/check-default', messages: sys, tools: [], workspace: ['script', 'index'] });
  assert.ok(text(plainRun.seen[2]).includes(JSON.stringify([{ file: 'script', length: 5 }, { file: 'index', length: 0 }])), '默认报告是槽位字数');
  assert.equal(bare.parsed, '测试·交付');

  /* maxRevisions：传 2 时连打回两次、第三稿过关；不传时打回一次、第二稿不过就抛（原行为）；传 0 时第一稿不过就抛。 */
  function revising(maxRevisions) {
    const asked = [];
    const llm = { taskToolSupport: () => ({ native: false }), chatTask: async (o) => { asked.push(o.messages); return '测试·第' + asked.length + '稿'; } };
    const run = M.runSkillAgent({ llm, kind: 'skill/unit/rev-' + String(maxRevisions), messages: sys, tools: [],
      ...(maxRevisions === undefined ? {} : { maxRevisions }),
      parseDelivery: (raw) => { if (raw !== '测试·第3稿') throw new Error('测试·还不行'); return { ok: raw }; } });
    return { run, asked };
  }
  const two = revising(2);
  assert.deepEqual(plain((await two.run).parsed), { ok: '测试·第3稿' });
  assert.equal(two.asked.length, 3);
  for (const n of [1, 2]) {
    const back = two.asked[n].at(-1);
    assert.ok(back.role === 'user' && back.content.includes(copy('retry')) && back.content.includes('测试·还不行'), '第 ' + n + ' 次打回走占位并带着错误');
  }
  const fallback = revising(undefined);
  await assert.rejects(fallback.run, /测试·还不行/);
  assert.equal(fallback.asked.length, 2, '不传 maxRevisions：只打回一次');
  const none = revising(0);
  await assert.rejects(none.run, /测试·还不行/);
  assert.equal(none.asked.length, 1, 'maxRevisions 为 0：不打回');
});

/* ---------- 文案登记 ---------- */
test('文案登记：代码里取用的 key 都已登记且填完；copy-slots 在 --strict 下零退出', () => {
  const M = load(['src/reader-env.js', 'src/agent/kernel.js', 'src/agent/turns.js', 'src/agent/director-core.js', 'src/agent/skill-copy.js']);
  const used = new Set();
  for (const dir of ['src/agent', 'src']) {
    for (const file of fs.readdirSync(root + dir).filter((name) => name.endsWith('.js'))) {
      for (const m of read(dir + '/' + file).matchAll(/(?:copy|promptText)\('([a-z][\w.-]+)'/g)) if (!m[1].endsWith('.')) used.add(m[1]);
    }
  }
  assert.ok(used.size >= 5);
  for (const key of used) assert.ok(M.SKILL_COPY[key], '未登记 ' + key);
  for (const [key, row] of Object.entries(M.SKILL_COPY)) {
    assert.ok(['user', 'model'].includes(row.for), key);
    assert.ok(row.where && row.purpose, key);
    assert.ok(typeof row.text === 'string' && row.text.trim() && !row.text.includes('⟦待写:'), key + ' 未填写');
    if (row.limit != null) assert.ok(row.text.length <= row.limit, key + ' 超出字数上限 ' + row.text.length + '/' + row.limit);
    assert.ok(!/\{\{|<%/.test(row.text), key + ' 含酒馆宏或 EJS');
  }
  const out = execFileSync(process.execPath, [root + 'tools/copy-slots.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const key of Object.keys(M.SKILL_COPY)) assert.ok(out.includes('| ' + key + ' |'), key);
  const strict = spawnSync(process.execPath, [root + 'tools/copy-slots.mjs', '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 0, '全部填完后 --strict 应零退出');
});
