/*
 * 夜梦助手内核的 Node 测试（mock 酒馆 + mock 酒馆助手 + 脚本化的模型回复）。
 *   node --test tests/agent.test.mjs
 * 覆盖：启动、VFS 各挂载点的读 / 检索 / 精确替换、JSON 指针、撤销与冲突、权限矩阵、
 *       主循环（工具调用、确认、拒绝、重复调用、步数上限、轻聊）、工具箱按需打开、插件对接与剧情察知。
 * 没覆盖：真实酒馆、IndexedDB（这里走内存退路）、面板 DOM、沙箱 iframe、无酒馆助手时的原生世界书通道。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EXT_MODULES, bundle } from '../build.mjs';

const CODE = bundle(EXT_MODULES);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
/* 被测代码跑在另一个 vm 上下文里，数组与对象的原型不同：比较前先转成普通值。 */
const same = (actual, expected) => assert.deepStrictEqual(clone(actual), expected);

function makeHost(options = {}) {
  const chat = [
    { name: '旁白', is_user: false, mes: '清晨，王都的钟声响起。<UpdateVariable>x</UpdateVariable>' },
    { name: '我', is_user: true, mes: '我推开了酒馆的门。' },
    { name: '艾琳', is_user: false, mes: '「欢迎回来。」艾琳放下了手里的杯子。' },
  ];
  const worldbooks = {
    设定集: [
      { uid: 0, name: '王都', enabled: true, content: '王都位于北方。\n人口十万。\n守卫队长是雷恩。', strategy: { type: 'selective', keys: ['王都'] }, position: { type: 'before_character_definition', order: 100 } },
      { uid: 1, name: '艾琳', enabled: true, content: '艾琳是酒馆的老板娘。', strategy: { type: 'constant', keys: [] }, position: {} },
    ],
    公共资料: [{ uid: 0, name: '货币', enabled: true, content: '通用货币是金币。', strategy: { type: 'selective', keys: ['金币'] }, position: {} }],
  };
  const regexes = {
    global: [{ id: 'g1', script_name: '状态栏', enabled: true, find_regex: '/<status>([\\s\\S]*?)<\\/status>/g', replace_string: '<div class="bar">$1</div>' }],
    character: [],
  };
  const longScript = 'const a=1;' + 'x'.repeat(5000) + ';function brokenThing(){ return undefinedVariable + 1 }' + 'y'.repeat(5000);
  const scripts = { global: [{ type: 'script', id: 's1', name: '大脚本', enabled: true, content: longScript, info: '' }], character: [], preset: [] };
  const vars = { chat: { 数据: { 角色: { 金币: 10 } } }, global: {}, character: {}, message: { stat_data: { 主角: { 生命: 100 } } } };
  const storage = new Map();
  const llmCalls = [];
  const replies = options.replies ? options.replies.slice() : [];
  const ctx = {
    chat, characterId: 0, name1: '我', name2: '艾琳', chatId: 'chat-1',
    characters: [{ name: '艾琳', avatar: 'ailin.png', description: '老板娘', data: { description: '老板娘', alternate_greetings: ['你好'], extensions: {} } }],
    chatMetadata: { variables: vars.chat }, extensionSettings: {},
    getCurrentChatId: () => 'chat-1', saveMetadata: async () => {}, saveSettingsDebounced: () => {}, saveChat: async () => {},
    setExtensionPrompt: () => {}, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    eventSource: { on() {}, once() {}, removeListener() {}, emit: async () => {} },
    eventTypes: { GENERATION_ENDED: 'generation_ended', MESSAGE_RECEIVED: 'message_received', CHAT_CHANGED: 'chat_id_changed', GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS' },
  };
  const helper = {
    getWorldbookNames: () => Object.keys(worldbooks),
    getGlobalWorldbookNames: () => ['公共资料'],
    getCharWorldbookNames: () => ({ primary: '设定集', additional: [] }),
    getChatWorldbookName: () => null,
    getWorldbook: async (name) => clone(worldbooks[name]),
    createWorldbook: async (name) => { worldbooks[name] = []; },
    updateWorldbookWith: async (name, updater) => { worldbooks[name] = clone(updater(clone(worldbooks[name]))); return clone(worldbooks[name]); },
    createWorldbookEntries: async (name, entries) => {
      const made = entries.map((entry, index) => ({ uid: worldbooks[name].length + index + 10, enabled: true, strategy: { type: 'selective', keys: [] }, position: {}, ...entry }));
      worldbooks[name].push(...made);
      return { new_entries: clone(made) };
    },
    /* 照酒馆助手当前版本的类型定义：选项键是 type（3.x 是 scope）。 */
    getTavernRegexes: ({ type }) => clone(regexes[type]),
    updateTavernRegexesWith: async (updater, { type }) => { regexes[type] = clone(updater(clone(regexes[type]))); },
    getScriptTrees: ({ type }) => clone(scripts[type]),
    updateScriptTreesWith: async (updater, { type }) => { scripts[type] = clone(updater(clone(scripts[type]))); },
    getVariables: (option) => clone(vars[option.type]),
    replaceVariables: async (value, option) => { vars[option.type] = clone(value); if (option.type === 'chat') ctx.chatMetadata.variables = vars.chat; },
    setChatMessages: async (list) => { list.forEach((item) => { chat[item.message_id].mes = item.message; }); },
    generateRaw: async (config) => {
      llmCalls.push(clone(config.ordered_prompts));
      const next = replies.shift();
      if (next === undefined) return '（没有更多脚本化回复）';
      return typeof next === 'function' ? next(config) : next;
    },
  };
  const host = {
    SillyTavern: { getContext: () => ctx }, TavernHelper: helper,
    localStorage: { getItem: (key) => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
    console: { log() {}, info() {}, warn() {}, error() {} },
    document: { querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {} }), body: { appendChild() {} }, head: { appendChild() {} } },
    navigator: { userAgent: 'node-test' },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, CustomEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    fetch: async (url) => ({ ok: true, status: 200, headers: { get: () => 'text/plain' }, text: async () => `---\nname: demo\ndescription: 演示\n---\n这是 ${url} 的正文`, json: async () => [{ name: 'third-party/demo-ext' }] }),
    Function, setTimeout, clearTimeout, AbortController, crypto: globalThis.crypto,
    ...(options.globals || {}),
  };
  host.window = host;
  host.parent = host;
  if (options.agentSettings) ctx.extensionSettings.reader_iii = { agent: options.agentSettings };
  if (options.requestMoreRounds || options.inspectHistory) host.__READER_III_NO_AUTOBOOT__ = true;
  vm.createContext(host);
  vm.runInContext(CODE, host, { filename: 'reader-iii.ext.js' });
  if (options.requestMoreRounds || options.inspectHistory) {
    const modules = host.__ReaderIIIModules;
    if (options.requestMoreRounds) {
      const createUi = modules.createAgentUi;
      modules.createAgentUi = (...args) => ({ ...createUi(...args), requestMoreRounds: options.requestMoreRounds });
    }
    if (options.inspectHistory) {
      const createHistory = modules.createThreadHistory;
      modules.createThreadHistory = (...args) => {
        const history = createHistory(...args);
        options.inspectHistory(history);
        return history;
      };
    }
    modules.bootReaderIII();
  }
  return { host, api: host.ReaderIII, agent: host.ReaderIII.agent, vfs: host.ReaderIII.vfs, worldbooks, regexes, scripts, vars, chat, llmCalls, ctx };
}

const call = (name, args) => `<tool_call name="${name}">\n${Object.entries(args).map(([key, value]) => `<arg name="${key}">${value}</arg>`).join('\n')}\n</tool_call>`;

test('误称无工具或列完计划只说要做时能继续，避免反复催促', async () => {
  const replies = ['我没有可用的工具。', call('capabilities', { query: '世界书' }),
    call('todo', { items: JSON.stringify([{ text: '核对王都位置', status: 'doing' }]) }), '我这就查看。',
    call('read', { path: 'wb:/设定集/王都' }), '王都位于北方。'];
  const { agent, llmCalls } = makeHost({ replies });
  const result = await agent.run('帮我看看王都在哪里');
  assert.equal(result.answer, '王都位于北方。');
  same(result.steps.map((step) => step.name), ['capabilities', 'todo', 'read']);
  assert.match(llmCalls[1].at(-1).content, /capabilities/);
  assert.match(llmCalls[4].at(-1).content, /核对王都位置/);
});

test('启动：只占 ReaderIII 一个全局名（不碰 Reader-II 的 ReaderAgent / ReaderMemory），挂载点齐全', () => {
  const { host, api, vfs } = makeHost();
  assert.equal(api.ready, true);
  assert.equal(host.ReaderIII, api);
  assert.equal(host.ReaderAgent, undefined);
  assert.equal(host.ReaderMemory, undefined);
  const mounts = vfs.mounts().map((item) => item.id);
  for (const id of ['chat', 'card', 'cards', 'wb', 'regex', 'script', 'preset', 'var', 'ext', 'page', 'ws', 'kb', 'mem']) assert.ok(mounts.includes(id), `缺少挂载点 ${id}`);
  const core = api.agent.listTools().filter((item) => item.toolset === 'core').map((item) => item.name);
  same(core.sort(), ['capabilities', 'delegate_task', 'edit', 'grep', 'ls', 'read', 'remove', 'run_js', 'skill', 'todo', 'toolbox', 'write']);
});

test('宿主全局被还原后再次启动，复用原助手实例', () => {
  const { host, api } = makeHost();
  vm.runInContext('delete window.ReaderIII;', host);
  assert.equal(host.__ReaderIIIModules.runningReaderIII(), api);
  const boot = host.__ReaderIIIModules.bootReaderIII;
  assert.equal(boot(), api);
  assert.equal(boot(), api);
  assert.equal(host.ReaderIII, api);
});

test('VFS：列目录、分段读、检索、精确替换', async () => {
  const { vfs, worldbooks } = makeHost();
  const books = await vfs.list('wb:/', {});
  same(books.items.map((item) => item.name), ['设定集', '公共资料']);
  assert.match(books.items[0].note, /当前卡/);
  const read = await vfs.read('wb:/设定集/王都', { offset: 2, limit: 1 });
  assert.match(read.text, /^\s+2\t人口十万。$/);
  assert.match(read.more, /offset=3/);
  const found = await vfs.grep('wb:/', '雷恩', {});
  assert.equal(found.total, 1);
  assert.match(found.hits[0], /^wb:\/设定集\/王都:3: /);
  await vfs.edit('wb:/设定集/王都', '人口十万', '人口二十万', false, null);
  assert.match(worldbooks.设定集[0].content, /人口二十万/);
  await assert.rejects(vfs.edit('wb:/设定集/王都', '不存在的句子', 'x', false, null), /没有找到/);
  await vfs.write('wb:/设定集/新条目', '全新的内容', null);
  assert.equal(worldbooks.设定集.at(-1).name, '新条目');
  const meta = JSON.parse(await vfs.readText('wb:/设定集/王都.meta.json'));
  assert.equal(meta.strategy.keys[0], '王都');
  assert.equal(meta.content, undefined);
});

test('原生世界书：没有酒馆助手或编辑器下拉框，单卡可改附加书、保留其他绑定和未列出的书', async () => {
  const wi = { world_names: ['主设定', '附录', '公共资料'], world_info: { charLore: [{ name: 'ailin', extraBooks: ['附录'] }] }, selected_world_info: ['公共资料'] };
  wi.updateWorldInfoSettings = (_, active) => { wi.selected_world_info = active; };
  const { host, api, agent, vfs, ctx } = makeHost({ globals: { Function: function (...args) {
    if (args[1] === 'return import(p)') return (path) => path === '/scripts/world-info.js' ? Promise.resolve(wi) : Promise.reject(new Error(path));
    return Function(...args);
  } }, replies: [call('edit', { path: 'wb:/附录/天气', old: '晴', new: '雨' }), call('edit', { path: 'wb:/公共资料/天气', old: '晴', new: '雨' }), '完成。'] });
  host.generateRaw = host.TavernHelper.generateRaw;
  delete host.TavernHelper;
  ctx.characters[0].data.extensions.world = '主设定';
  const rawBook = () => ({ name: '保留书级数据', entries: { 4: { uid: 4, comment: '天气', content: '晴', custom: '保留条目字段' } } });
  const books = { 附录: rawBook(), 公共资料: rawBook(), 未列出: rawBook() };
  ctx.loadWorldInfo = async (name) => clone(books[name]) || null;
  ctx.saveWorldInfo = async (name, value) => { books[name] = clone(value); };
  const asks = [];
  const result = await agent.run('修改世界书', { confirm: (request) => { asks.push(request.scope); return 'allow'; } });
  assert.equal(result.steps[0].ok, true, JSON.stringify(result));
  assert.equal(result.steps[1].denied, true);
  assert.deepEqual(asks, ['card']);
  assert.equal(books.附录.entries[4].content, '雨');
  assert.equal(books.公共资料.entries[4].content, '晴');
  same((await vfs.list('wb:/')).items.map((item) => item.name), wi.world_names);
  assert.equal(await vfs.readText('wb:/未列出/天气'), '晴');
  await vfs.write('wb:/未列出/新条目', '已加入');
  assert.equal(books.未列出.entries[4].content, '晴');
  assert.equal(books.未列出.entries[4].custom, '保留条目字段');
  assert.equal(books.未列出.name, '保留书级数据');
  assert.equal(books.未列出.entries[5].content, '已加入');
  await api.kit.mountWorldbook('新书', 'character');
  same(wi.world_info.charLore[0].extraBooks, ['附录', '新书']);
  await api.kit.mountWorldbook('新书', 'global');
  same(wi.selected_world_info, ['公共资料', '新书']);
  ctx.loadWorldInfo = async () => null;
  await assert.rejects(vfs.write('wb:/附录/另一个条目', '内容'), /读取世界书/);
  assert.equal(books.附录.entries[4].content, '雨');
});

test('原生角色变量：兼容卡内对象、键值对和早期字段', async () => {
  const { host, ctx, vfs } = makeHost();
  delete host.TavernHelper;
  const data = ctx.characters[0].data;
  const variables = { 人物: { 名称: '艾琳' } };
  for (const extensions of [{ tavern_helper: { variables } }, { tavern_helper: [['scripts', []], ['variables', variables]] }, { TavernHelper_characterScriptVariables: variables }]) {
    data.extensions = extensions;
    assert.equal(await vfs.readText('var:/character.json#/人物/名称'), '艾琳');
    assert.equal(vfs.scope('var:/character.json', 'write'), 'card');
  }
  await assert.rejects(vfs.write('var:/character.json', '{}'), /replaceVariables/);
  assert.equal(await vfs.readText('var:/character.json#/人物/名称'), '艾琳');
  ctx.characterId = undefined;
  await assert.rejects(vfs.readText('var:/character.json'), /打开.*角色卡/);
});

test('VFS：超长单行的脚本用 grep 定位、按列读取', async () => {
  const { vfs, scripts } = makeHost();
  const hit = await vfs.grep('script:/', 'undefinedVariable', {});
  assert.equal(hit.total, 1);
  assert.match(hit.hits[0], /\[列 \d+\]/);
  assert.ok(hit.hits[0].length < 500, '命中行应当被截短');
  const column = Number(hit.hits[0].match(/\[列 (\d+)\]/)[1]);
  const part = await vfs.read('script:/global/大脚本/content.js', { column: column - 40, cap: 1000 });
  assert.match(part.text, /brokenThing/);
  await vfs.edit('script:/global/大脚本/content.js', 'return undefinedVariable + 1', 'return 1', false, null);
  assert.match(scripts.global[0].content, /function brokenThing\(\)\{ return 1 \}/);
});

test('VFS：JSON 指针读写变量、正则字段、聊天正文、角色卡', async () => {
  const { vfs, vars, regexes, chat, ctx } = makeHost();
  assert.equal(await vfs.readText('var:/chat.json#/数据/角色/金币'), '10');
  await vfs.write('var:/chat.json#/数据/角色/金币', '25', null);
  assert.equal(vars.chat.数据.角色.金币, 25);
  assert.equal(await vfs.readText('var:/mvu.json#/stat_data/主角/生命'), '100');
  assert.equal(await vfs.readText('var:/chat.json#/没有/这个'), null);
  assert.match(await vfs.readText('regex:/global/状态栏/replace.html'), /class="bar"/);
  await vfs.edit('regex:/global/状态栏/replace.html', 'class="bar"', 'class="status-bar"', false, null);
  assert.match(regexes.global[0].replace_string, /status-bar/);
  await vfs.edit('chat:/2', '欢迎回来', '你回来了', false, null);
  assert.match(chat[2].mes, /你回来了/);
  assert.equal(await vfs.readText('card:/description.md'), '老板娘');
  assert.equal(await vfs.readText('card:/greetings/1.md'), '你好');
  assert.equal(vfs.scope('wb:/设定集/王都', 'write'), 'card');
  assert.equal(vfs.scope('wb:/公共资料/货币', 'write'), 'tavern');
  assert.equal(vfs.scope('ws:/notes/a.md', 'write'), 'workspace');
  await vfs.write('ws:/notes/a.md', '草稿', null);
  same((await vfs.list('ws:/notes', {})).items.map((item) => item.name), ['a.md']);
  assert.ok(ctx);
});

test('VFS：cards:/ 别的角色卡（含浅卡补全）、mem:/ 记忆', async () => {
  const { vfs, ctx, api } = makeHost();
  ctx.characters.push({ name: '雷恩', avatar: 'lein.png', shallow: true, data: { creator: '某人' } });
  ctx.unshallowCharacter = async (index) => { ctx.characters[index] = { name: '雷恩', avatar: 'lein.png', data: { description: '守卫队长', creator: '某人', extensions: {} } }; };
  same((await vfs.list('cards:/', {})).items.map((item) => item.name), ['艾琳', '雷恩']);
  assert.equal(await vfs.readText('cards:/雷恩/description.md'), '守卫队长');
  assert.equal(vfs.scope('cards:/艾琳/description.md', 'write'), 'card');
  assert.equal(vfs.scope('cards:/雷恩/description.md', 'write'), 'tavern');
  await vfs.write('cards:/雷恩/description.md', '王都守卫队长', null);
  assert.equal(ctx.characters[1].data.description, '王都守卫队长');
  await vfs.write('mem:/chat/偏爱简答.md', '用户喜欢简洁的回答。', null);
  const [record] = await api.memory.list({ store: 'chat' });
  assert.equal(record.title, '偏爱简答');
  assert.equal(record.owner, 'agent');
  await assert.rejects(vfs.write('mem:/chat/偏爱简答.meta.json', JSON.stringify({ owner: 'story' }), null), /助手交流/);
  await vfs.write('mem:/chat/偏爱简答.meta.json', JSON.stringify({ keys: ['简洁'] }), null);
  const meta = JSON.parse(await vfs.readText('mem:/chat/偏爱简答.meta.json'));
  assert.equal(meta.owner, 'agent');
  same(meta.keys, ['简洁']);
  assert.equal(vfs.scope('mem:/ocean/x.md', 'write'), 'chat');
  assert.match(JSON.stringify(await vfs.grep('mem:/', '简洁', {})), /mem:\/chat\/偏爱简答\.md/);
  assert.equal((await vfs.list('mem:/', {})).items.some(item => item.name === 'summary.md'), false);
  await vfs.remove('mem:/chat/偏爱简答.md', null);
  same(await api.memory.list({ store: 'chat' }), []);
});

test('权限：档位 × 确认方式 × 规则', () => {
  const { host } = makeHost();
  const modules = host.__ReaderIIIModules;
  let settings = { mode: 'card', approval: 'ask', rules: [] };
  const permissions = modules.createPermissions(() => settings);
  assert.equal(permissions.evaluate({ effect: 'read', scope: 'tavern', tool: 'read' }).decision, 'allow');
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'card', tool: 'edit' }).decision, 'ask');
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'tavern', tool: 'edit' }).decision, 'deny');
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'workspace', tool: 'write' }).decision, 'allow');
  assert.equal(permissions.evaluate({ effect: 'note', scope: 'chat', tool: 'memory_save' }).decision, 'allow');
  assert.equal(permissions.evaluate({ effect: 'read', scope: 'device', tool: 'read' }).decision, 'deny');
  settings = { mode: 'readonly', approval: 'yolo', rules: [] };
  assert.match(permissions.describe(), /ws:\//);
  settings.rules = [{ effect: 'ask', action: 'write', pattern: 'ws:/审核/**' }];
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'workspace', path: 'ws:/审核/草稿' }).decision, 'ask');
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'workspace', path: 'ws:/想法' }).decision, 'allow');
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'chat', tool: 'edit' }).decision, 'deny');
  assert.equal(permissions.evaluate({ effect: 'note', scope: 'chat', tool: 'memory_save' }).decision, 'deny');
  settings = { mode: 'tavern', approval: 'auto', rules: [{ effect: 'deny', action: '*', pattern: 'wb:/私密/**' }, { effect: 'ask', action: 'read', pattern: 'chat:/**' }] };
  assert.equal(permissions.evaluate({ effect: 'write', scope: 'tavern', tool: 'edit' }).decision, 'allow');
  assert.equal(permissions.evaluate({ effect: 'danger', scope: 'tavern', tool: 'remove' }).decision, 'ask');
  assert.equal(permissions.evaluate({ effect: 'read', scope: 'tavern', tool: 'read', path: 'wb:/私密/日记' }).decision, 'deny');
  assert.equal(permissions.evaluate({ effect: 'read', scope: 'chat', tool: 'read', path: 'chat:/3' }).decision, 'ask');
  settings = { mode: 'device', approval: 'yolo', rules: [] };
  assert.equal(permissions.evaluate({ effect: 'danger', scope: 'device', tool: 'shell' }).decision, 'allow');
});

test('主循环：读 → 改（确认）→ 回答，随后整轮撤销', async () => {
  const replies = [
    '我先看看这个条目。\n' + call('read', { path: 'wb:/设定集/王都' }),
    call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口三十万' }),
    '已经把王都的人口改成三十万了。',
  ];
  const { agent, worldbooks, llmCalls } = makeHost({ replies });
  const asked = [];
  const events = [];
  const result = await agent.run('把王都人口改成三十万', { confirm: async (request) => { asked.push(request); return 'allow'; }, onEvent: (event) => events.push(event.type) });
  assert.equal(result.answer, '已经把王都的人口改成三十万了。');
  assert.equal(result.error, '');
  same(result.steps.map((step) => [step.name, step.ok]), [['read', true], ['edit', true]]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].tier, 'write');
  assert.equal(asked[0].scope, 'card');
  assert.match(worldbooks.设定集[0].content, /人口三十万/);
  assert.equal(result.changes, 1);
  assert.ok(events.includes('confirm') && events.includes('final'));
  const system = llmCalls[0][0].content;
  assert.match(system, /【核心工具】/);
  assert.match(system, /【工具箱】/);
  assert.doesNotMatch(system, /【当前剧情】|艾琳放下了手里的杯子/);
  assert.ok(!/slash_run/.test(system), '没打开的工具箱不该出现在提示词里');
  assert.match(llmCalls[1].at(-1).content, /<action_result name="read" status="ok">/);

  const runs = await agent.listRuns(5);
  assert.equal(runs[0].id, result.runId);
  const report = await agent.undo(result.runId);
  same(report.conflicts, []);
  assert.match(worldbooks.设定集[0].content, /人口十万/);
});

test('主循环：拒绝、档位不足、撤销冲突', async () => {
  const replies = [
    call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口一万' }),
    call('edit', { path: 'wb:/公共资料/货币', old: '金币', new: '银币' }),
    '两处都没有改成。',
    call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口五万' }),
    '改好了。',
  ];
  const { agent, worldbooks, vfs } = makeHost({ replies });
  const first = await agent.run('改两处', { confirm: async () => 'deny' });
  same(first.steps.map((step) => step.denied), [true, true]);
  assert.match(first.steps[1].summary, /酒馆全权/);
  assert.match(worldbooks.设定集[0].content, /人口十万/);
  assert.match(worldbooks.公共资料[0].content, /金币/);

  const second = await agent.run('再改一次', { confirm: async () => 'allow' });
  assert.match(worldbooks.设定集[0].content, /人口五万/);
  await vfs.edit('wb:/设定集/王都', '人口五万', '人口六万', false, null);
  const conflict = await agent.undo(second.runId);
  assert.equal(conflict.conflicts.length, 1);
  assert.match(worldbooks.设定集[0].content, /人口六万/);
  const forced = await agent.undo(second.runId, { force: true });
  assert.equal(forced.restored.length, 1);
  assert.match(worldbooks.设定集[0].content, /人口十万/);
});

test('调整权限档位后在原任务复核原调用，仍须执行写入确认', async () => {
  const write = call('edit', { path: 'wb:/公共资料/货币', old: '金币', new: '银币' });
  const fixture = makeHost({ replies: [write, '已完成。'] });
  const events = [];
  const result = await fixture.agent.run('修改公共资料', {
    reviewPermission(request) {
      events.push([request.currentMode, request.requiredMode, request.path]);
      fixture.agent.saveSettings({ mode: 'tavern' });
      return true;
    },
    confirm(request) { events.push(request.name); return 'allow'; },
  });
  same(events, [['card', 'tavern', 'wb:/公共资料/货币'], 'edit']);
  assert.equal(result.steps.length, 1);
  assert.ok(result.steps[0].ok);
  assert.match(fixture.worldbooks.公共资料[0].content, /银币/);
});

test('请求复核不授予权限，跳过、本轮新增禁止规则和换聊天均不能执行原操作', async () => {
  const path = 'wb:/公共资料/货币';
  const write = call('edit', { path, old: '金币', new: '银币' });
  const rule = { effect: 'deny', action: 'write', pattern: 'wb:/公共资料/**' };
  for (const scenario of ['unchanged', 'skip', 'rule', 'newRule', 'chat']) {
    const fixture = makeHost({ replies: scenario === 'skip' ? [write, write, '结束。'] : [write, '结束。'] });
    let reviews = 0;
    let confirms = 0;
    if (scenario === 'rule') fixture.agent.saveSettings({ rules: [rule] });
    const outcome = await fixture.agent.run('核对后修改', {
      reviewPermission() {
        reviews++;
        if (scenario === 'chat') fixture.ctx.getCurrentChatId = () => 'chat-2';
        if (scenario === 'newRule') fixture.agent.saveSettings({ mode: 'tavern', rules: [rule] });
        return scenario !== 'skip';
      },
      confirm() { confirms++; return 'allow'; },
    });
    assert.equal(reviews, scenario === 'rule' ? 0 : 1, scenario);
    assert.equal(confirms, 0, scenario);
    if (scenario === 'chat') assert.equal(outcome.aborted, true);
    else assert.ok(outcome.steps.every((step) => step.denied), scenario);
    assert.match(fixture.worldbooks.公共资料[0].content, /金币/);
  }
});

test('主循环：重复只读调用复用结果、未知工具、步数上限', async () => {
  const same = call('read', { path: 'wb:/设定集/艾琳' });
  const { agent, llmCalls } = makeHost({ replies: [same, same, call('nope', { a: 1 }), '好了。'] });
  const result = await agent.run('看看艾琳', {});
  assert.equal(result.steps[1].summary, '重复调用，复用结果');
  assert.equal(result.steps[2].ok, false);
  assert.match(llmCalls[3].at(-1).content, /没有名为 nope 的工具/);

  const loop = makeHost({ replies: Array.from({ length: 10 }, (_, index) => call('ls', { path: 'wb:/', offset: String(index) })) });
  loop.agent.saveSettings({ maxSteps: 3 });
  const capped = await loop.agent.run('一直列', {});
  assert.match(capped.answer, /超出了上限/);
  assert.equal(loop.llmCalls.length, 4);
});

test('长任务：旧设置保留，可保存超过 60 轮，发送同批工具和协议提醒各自计数', async () => {
  const lookup = (offset) => call('read', { path: 'wb:/设定集/王都', offset });
  const replies = ['我会先核对这张卡的变量结构，再逐项转换并验证。', lookup(1) + '\n' + lookup(2),
    ...Array.from({ length: 65 }, (_, index) => lookup(index + 3)), '核对完毕。'];
  assert.equal(makeHost().agent.getSettings().maxSteps, 32);
  const { agent, ctx } = makeHost({ agentSettings: { maxSteps: 16 } });
  assert.equal(agent.getSettings().maxSteps, 16);
  agent.saveSettings({ maxSteps: 66 });
  const restored = makeHost({ agentSettings: ctx.extensionSettings.reader_iii.agent, replies });
  restored.agent.saveModelSettings({ contextWindow: 1000000 });
  const result = await restored.agent.run('按顺序核对', { remember: false });
  assert.equal(result.rounds, 66);
  assert.equal(result.steps.length, 67);
  assert.equal(result.answer, '核对完毕。');
  assert.match(restored.llmCalls[0][0].content, /获配 66 轮/);
  assert.match(restored.llmCalls[0][0].content, /设置 → 工具调用/);
  assert.match(restored.llmCalls[1].at(-1).content, /实际上什么都没有执行/);
});

test('追加预算：只有新调用才询问，同一任务接着读取并保留对写入的独立确认', async () => {
  const read = call('read', { path: 'wb:/设定集/王都' });
  const edit = call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口三十万' });
  const choices = [];
  const fixture = makeHost({
    agentSettings: { maxSteps: 1 },
    replies: [read, edit, read, '改完并核实了。', read, '查到了。'],
    requestMoreRounds: (request) => { choices.push([request.rounds, request.suggested, [...request.tools]]); return 2; },
  });
  const confirms = [];
  const options = { interactiveBudget: true, confirm: (request) => { confirms.push(request.name); return 'allow'; } };
  const first = await fixture.agent.run('修改并回读', options);
  assert.equal(first.answer, '改完并核实了。');
  assert.equal(first.rounds, 3);
  assert.equal(first.changes, 1);
  assert.equal((await fixture.agent.listRuns()).length, 1);
  assert.match(fixture.llmCalls[3].at(-1).content, /人口三十万/);
  assert.equal(fixture.agent.getSettings().maxSteps, 1);
  const next = await fixture.agent.run('读取即可', options);
  assert.equal(next.rounds, 1);
  assert.equal(next.answer, '查到了。');
  same(choices, [[1, 1, ['edit']]]);
  same(confirms, ['edit']);
});

test('用完预算选择汇总后，待执行的写入不会运行，修改默认值只影响下一任务', async () => {
  const read = call('read', { path: 'wb:/设定集/王都' });
  const edit = call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口三十万' });
  const fixture = makeHost({
    agentSettings: { maxSteps: 1 }, replies: [() => { fixture.agent.saveSettings({ maxSteps: 200 }); return read; }, edit, '只完成了读取。'],
    requestMoreRounds: () => 0,
  });
  const result = await fixture.agent.run('先读再写', { interactiveBudget: true, confirm: () => 'allow' });
  assert.equal(result.stopReason, 'step_limit');
  assert.equal(result.rounds, 1);
  assert.equal(result.answer, '只完成了读取。');
  assert.equal(result.changes, 0);
  assert.match(fixture.worldbooks.设定集[0].content, /人口十万/);
  assert.match(fixture.llmCalls.at(-1).at(-1).content, /已到本次请求的工具步数上限/);
});

test('超长预算下连续三次同样的失败会收尾，不继续花费剩余轮数', async () => {
  const invalid = call('no_such_card_tool', {});
  const fixture = makeHost({ agentSettings: { maxSteps: 1000 }, replies: [invalid, invalid, invalid, '工具不存在。'] });
  const result = await fixture.agent.run('核对角色卡');
  assert.equal(result.stopReason, 'no_progress');
  assert.equal(result.rounds, 3);
  assert.match(fixture.llmCalls.at(-1).at(-1).content, /连续三轮相同调用/);
});

test('默认欢迎语保持临时显示，主动保存后成为首条助手消息并带进下一轮', async () => {
  const fresh = makeHost({ replies: ['答复。'] });
  const greeting = fresh.agent.getGreeting();
  assert.equal(fresh.agent.getHistory().length, 0);
  await fresh.agent.run('第一问', { lite: true });
  assert.equal(fresh.llmCalls[0].some(t => t.content === greeting.text), false);

  const edited = makeHost({ replies: ['答复。'] });
  await edited.agent.editHistoryTurn(greeting.id, '新的欢迎语', { chatKey: '0|chat-1', originalText: greeting.text });
  assert.equal(edited.agent.getHistory()[0].role, 'assistant');
  assert.equal(edited.agent.getHistory()[0].text, '新的欢迎语');
  assert.notEqual(edited.agent.getHistory()[0].id, greeting.id);
  await edited.agent.run('第一问', { lite: true });
  assert.equal(edited.llmCalls[0].filter(t => t.content === '新的欢迎语').length, 1);
});

test('线程双方消息可编辑，保留工具记录与长原文，下一轮模型读取修订稿', async () => {
  let history;
  const { agent, llmCalls } = makeHost({ replies: ['继续。'], inspectHistory: store => { history = store; } });
  const original = '长'.repeat(13000) + '旧结尾';
  await history.ready();
  await history.write({ extracted: 2, turns: [
    { id: 'u', role: 'user', text: '原问题', at: 1 },
    { id: 'a', role: 'assistant', text: original, at: 1, tools: ['read'] },
  ] });
  const [user, ai] = agent.getHistory();
  assert.equal(ai.text, original);
  assert.notEqual(user.id, ai.id);
  const snapshot = originalText => ({ chatKey: '0|chat-1', originalText });
  await agent.editHistoryTurn(user.id, '修订的问题', snapshot('原问题'));
  const revised = '修订的回答\n' + original;
  await agent.editHistoryTurn(ai.id, revised, snapshot(original));
  assert.equal(llmCalls.length, 0);
  same(history.read().turns.map(t => t.id), [user.id, ai.id]);
  assert.equal(history.read().extracted, 2);
  const run = await agent.run('继续', { lite: true });
  assert.equal(run.answer, '继续。');
  assert.equal(llmCalls[0].find(t => t.role === 'user').content, '修订的问题');
  const answerInPrompt = llmCalls[0].find(t => t.role === 'assistant').content;
  assert.match(answerInPrompt, /^修订的回答/);
  assert.match(answerInPrompt, /旧结尾/);
  assert.match(answerInPrompt, /当时用过的工具：read/);
  const turns = agent.getHistory();
  assert.equal(turns[1].text, revised);
  same(turns[1].tools, ['read']);
  assert.equal(new Set(turns.map(t => t.id)).size, 4);
});

test('从较早的一条重新发送：之后的记录与盖住它的摘要作废，记忆整理退回这条之前，存盘失败原样保留', async () => {
  let history, diskFailure = false;
  const { agent, llmCalls } = makeHost({ replies: ['新回答。'], inspectHistory(store) {
    history = store;
    const write = store.write;
    store.write = (...args) => { if (diskFailure) throw new Error('磁盘不可写'); return write(...args); };
  } });
  await history.ready();
  await history.write({ extracted: 4, checkpoint: { text: '旧摘要', throughId: 'a1' }, turns: [
    { id: 'u1', role: 'user', text: '第一问', at: 1 },
    { id: 'a1', role: 'assistant', text: '第一答', at: 1 },
    { id: 'u2', role: 'user', text: '第二问', at: 2 },
    { id: 'a2', role: 'assistant', text: '第二答', at: 2, changes: 2 },
  ] });
  const snapshot = (originalText) => ({ chatKey: '0|chat-1', originalText });
  diskFailure = true;
  await assert.rejects(agent.editHistoryTurn('u1', '改过的第一问', snapshot('第一问'), { resend: true }), /磁盘不可写/);
  diskFailure = false;
  same(agent.getHistory().map((turn) => turn.id), ['u1', 'a1', 'u2', 'a2']);
  assert.equal(agent.getHistory()[3].changes, 2);
  assert.equal(history.read().checkpoint.text, '旧摘要');
  await agent.editHistoryTurn('u1', '改过的第一问', snapshot('第一问'), { resend: true });
  same(history.read().turns.map((turn) => [turn.id, turn.text]), [['u1', '改过的第一问']]);
  assert.equal(history.read().extracted, 0);
  assert.equal(history.read().checkpoint, undefined);
  await agent.run('改过的第一问', { lite: true, resend: 'u1' });
  same(llmCalls[0].filter((turn) => turn.role !== 'system').map((turn) => [turn.role, turn.content]), [['user', '改过的第一问']]);
  same(agent.getHistory().map((turn) => [turn.id === 'u1', turn.role, turn.text]), [[true, 'user', '改过的第一问'], [false, 'assistant', '新回答。']]);

  /* 写进「改动记录」的一轮，回复上记着处数：重新发送要删它时界面据此提醒。 */
  const changed = makeHost({ replies: [call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口九万' }), '改好了。'] });
  await changed.agent.run('改人口', { confirm: () => 'allow' });
  assert.match(changed.worldbooks.设定集[0].content, /人口九万/);
  assert.equal(changed.agent.getHistory().at(-1).changes, 1);
});

test('消息改动冲突、聊天切换、存盘失败都保留其余记录', async () => {
  let diskFailure = false;
  const { agent, ctx } = makeHost({ replies: ['回答。'], inspectHistory(history) {
    const write = history.write;
    history.write = (...args) => { if (diskFailure) throw new Error('磁盘不可写'); return write(...args); };
  } });
  await agent.run('问题', { lite: true });
  const [user, ai] = agent.getHistory();
  const snapshot = { chatKey: '0|chat-1', originalText: user.text };
  await agent.editHistoryTurn(user.id, '先保存的内容', snapshot);
  await assert.rejects(agent.editHistoryTurn(user.id, '旧编辑器', snapshot), /已被修改/);
  ctx.getCurrentChatId = () => 'chat-2';
  await assert.rejects(agent.editHistoryTurn(user.id, '另一聊天', snapshot), /聊天已切换/);
  ctx.getCurrentChatId = () => 'chat-1';
  diskFailure = true;
  await assert.rejects(agent.editHistoryTurn(ai.id, '未落盘', { ...snapshot, originalText: ai.text }), /磁盘不可写/);
  same(agent.getHistory().map(t => t.text), ['先保存的内容', ai.text]);
});

test('省 token：轻聊不带工具；关掉剧情察知；工具箱按需打开', async () => {
  const lite = makeHost({ replies: ['晚上好，作家先生。'] });
  lite.agent.saveSettings({ lite: true, plotContext: false });
  const greeting = await lite.agent.run('晚上好', {});
  assert.equal(greeting.answer, '晚上好，作家先生。');
  const system = lite.llmCalls[0][0].content;
  assert.ok(!/【核心工具】/.test(system) && !/【当前剧情】/.test(system) && !/tool_call/.test(system));

  const full = makeHost({ replies: [call('toolbox', { name: 'tavern' }), '打开了。', '第二轮。'] });
  const opened = await full.agent.run('打开酒馆工具箱', {});
  assert.equal(opened.steps[0].ok, true);
  assert.match(opened.steps[0].summary, /已打开工具箱 tavern/);
  assert.ok(!/【已打开的工具箱：tavern】/.test(full.llmCalls[0][0].content));
  await full.agent.run('继续', {});
  assert.match(full.llmCalls[2][0].content, /【已打开的工具箱：tavern】/);
  assert.match(full.llmCalls[2][0].content, /slash_run/);
});

test('剧情记忆来源：自动读取、手选、关闭、无记录和接口错误', async () => {
  const reads = [];
  const globals = {
    STBaiBaiBook: {
      getInjectedHistory() { return { relativeText: '只供正文注入的旧楼' }; },
      getHistory() { reads.push('baibai'); return { relativeText: '柏宝书近期记录' }; },
    },
    AutoCardUpdaterAPI: {
      exportTableAsJson() {
        reads.push('shujuku');
        return {
          mate: { version: '模板信息' },
          sheet_items: { name: '物品', orderNo: 1, content: [[null, '名称'], [null, '石头'.repeat(200)]] },
          sheet_summary: { name: '总结表', orderNo: 2, sourceData: { instructions: '模板指令' },
            content: [[null, '概要'], [null, '旧楼'.repeat(200)], [null, '数据库最新剧情']] },
        };
      },
    },
    LittleWhiteBox: {},
    WORLD_ENGINE_CORE: {
      hasState() { return true; },
      loadState() {
        reads.push('worldengine');
        return { worldDigest: '幕后局势', chapterSummaries: [{ content: '最近章节' }, { content: '旧章节'.repeat(300) }],
          blackbox: '隐私配置', config: { key: '配置值' } };
      },
    },
  };
  const { agent, ctx, llmCalls } = makeHost({ globals, agentSettings: { plotContext: false, plotBudget: 200, recall: false, lite: true } });
  const story = async (patch = {}, options = {}) => {
    agent.saveSettings(patch);
    const run = await agent.run('好', { remember: false, ...options });
    assert.equal(run.error, '');
    const prompt = llmCalls.at(-1)[0].content;
    assert.doesNotMatch(prompt, /我推开了酒馆的门|放下了手里的杯子/);
    return prompt;
  };
  const noPlot = /【当前剧情】/;
  assert.equal(agent.getSettings().plotSources, 'auto');
  assert.doesNotMatch(await story(), noPlot);
  same(reads, []);
  assert.match(await story({ plotContext: true }), /柏宝书近期记录/);
  same(reads.splice(0), ['baibai']);
  assert.match(await story({ plotSources: ['shujuku'] }), /数据库最新剧情/);
  assert.doesNotMatch(llmCalls.at(-1)[0].content, /柏宝书近期记录|石头|模板信息|模板指令/);
  same(reads.splice(0), ['shujuku']);
  assert.doesNotMatch(await story({}, { plotContext: false }), noPlot);
  assert.doesNotMatch(await story({ plotSources: [] }), noPlot);
  same(agent.getSettings().plotSources, []);
  same(reads, []);

  ctx.chatMetadata.extensions = { LittleWhiteBox: { storySummary: {
    json: { events: [{ title: '小白X既有事件', summary: '港口重开' }], facts: [{ s: '甲', p: '身份', o: '向导' }] },
    summaryHistory: ['回滚账本内容'],
  } } };
  ctx.extensionPrompts = { LittleWhiteBox_StorySummary: { value: '不带聊天标识的临时插槽' } };
  const oldMetadata = clone(ctx.chatMetadata.extensions);
  const lwb = await story({ plotContext: true, plotSources: ['lwb'] });
  assert.match(lwb, /港口重开/);
  assert.doesNotMatch(lwb, /回滚账本内容|临时插槽/);
  same(ctx.chatMetadata.extensions, oldMetadata);
  ctx.chatMetadata.extensions.LittleWhiteBox.storySummary.summaryInvalid = true;
  assert.doesNotMatch(await story(), noPlot);
  ctx.chatMetadata.extensions = {};
  assert.doesNotMatch(await story(), noPlot);

  assert.match(await story({ plotSources: ['worldengine'] }), /幕后局势\n最近章节/);
  assert.doesNotMatch(llmCalls.at(-1)[0].content, /隐私配置|配置值/);
  same(reads.splice(0), ['worldengine']);
  globals.WORLD_ENGINE_CORE.hasState = () => false;
  assert.doesNotMatch(await story(), noPlot);
  globals.AutoCardUpdaterAPI.exportTableAsJson = () => { throw Error('尚未就绪'); };
  assert.doesNotMatch(await story({ plotSources: ['shujuku'] }), noPlot);
  assert.doesNotMatch(await story({ plotSources: ['缺失来源'] }), noPlot);
  same(reads, []);
});

test('插件对接：探测、工具箱、剧情摘要、声明式自定义对接', async () => {
  const globals = {
    STBaiBaiBook: {
      getSnapshot: () => ({ state: { time: '第三天清晨', location: '王都酒馆' } }),
      getInjectedHistory: () => ({ relativeText: '昨天：主角抵达王都，结识了艾琳。' }),
      query: (query) => ({ asked: query.resource }),
    },
    MyPlugin: { getNote: (id) => `note-${id}` },
  };
  const { agent, llmCalls } = makeHost({ globals, replies: [call('baibai_query', { resource: 'state' }), call('myplugin_note', { id: '7' }), '查到了。'] });
  agent.saveSettings({ connectors: [{ id: 'myplugin', title: '我的插件', summary: '演示', detect: 'window.MyPlugin', tools: [{ name: 'myplugin_note', summary: '取备注', effect: 'read', call: 'MyPlugin.getNote', params: [{ name: 'id', type: 'string', required: true }] }] }] });
  const ids = agent.listConnectors().map((item) => item.id);
  assert.ok(ids.includes('baibai') && ids.includes('myplugin') && ids.includes('tavernhelper'));
  const result = await agent.run('查一下状态', {});
  same(result.steps.map((step) => step.ok), [true, true]);
  assert.match(result.steps[1].summary, /note-7/);
  const system = llmCalls[0][0].content;
  assert.match(system, /摘要来自柏宝书/);
  assert.match(system, /主角抵达王都/);
  assert.match(system, /- baibai：/);
});

test('剧情多选按来源分配总预算，忽略空值、重复内容和报错，停用、删除立即生效', async () => {
  const reads = [], globals = { Notes: {
    port() { reads.push('港口'); return '港口的钟声。'.repeat(250); },
    town() { reads.push('城镇'); return '城镇开门。'; },
    duplicate() { return this.town(); },
    empty() { return []; },
    broken() { throw Error('暂时离线'); }
  } };
  const { agent, llmCalls } = makeHost({ globals, agentSettings: { plotBudget: 200, recall: false, lite: true } });
  const sources = ['port', 'town', 'duplicate', 'empty', 'broken'].map(name => agent.addMemorySource(name, 'window.Notes.' + name));
  const ids = sources.map(s => s.id);
  assert.ok(sources.every(s => s.detected));
  assert.throws(() => agent.addMemorySource('同一个来源', 'Notes.port()'), /已列为/);
  assert.throws(() => agent.addMemorySource('未知来源', 'Notes.missing'), /找不到/);
  agent.saveSettings({ plotSources: [...ids, ids[0]] });
  same(agent.getSettings().plotSources, ids);
  const story = async () => {
    const result = await agent.run('读剧情', { remember: false });
    assert.equal(result.error, '');
    return llmCalls.at(-1)[0].content;
  };
  const prompt = await story();
  assert.match(prompt, /摘要来自port[\s\S]*港口的钟声[\s\S]*摘要来自town[\s\S]*城镇开门/);
  assert.doesNotMatch(prompt, /摘要来自(?:empty|broken|duplicate)/);
  const start = prompt.indexOf('（摘要来自port'), end = prompt.indexOf('城镇开门。', start) + '城镇开门。'.length;
  assert.ok(end - start <= 200, '多份摘要连同来源标签共用字数预算');
  assert.equal(reads.filter(x => x === '港口').length, 1);
  agent.setConnectorEnabled(ids[0], false);
  agent.removeConnector(ids[2]);
  assert.ok(!agent.getSettings().plotSources.includes(ids[2]));
  const changed = await story();
  assert.match(changed, /城镇开门/);
  assert.doesNotMatch(changed, /港口的钟声/);
  agent.setConnectorEnabled(ids[0], true);
  assert.match(await story(), /港口的钟声/);
});

test('对接目录扫描不会运行摘要或注册未选的工具，内置与声明重复时只展示一次', async () => {
  const manifest = { id: 'extra_notes', title: '旅途笔记', detect: 'Book', brief: 'Book.read',
    tools: [{ name: 'journey_lookup', call: 'Book.read', effect: 'read' }] };
  const files = { first: { reader_ii_connector: 'connector.json' }, duplicate: { reader_ii_connector: { ...manifest, id: 'baibai' } } };
  let count = 0;
  const globals = {
    Book: { read() { count++; return '下一站'; } }, STBaiBaiBook: { getHistory() { return {}; } },
    fetch: async url => {
      if (url === '/api/extensions/discover') return { ok: true, json: async () => Object.keys(files).map(name => ({ name: 'third-party/' + name })) };
      const [, dir, file] = String(url).match(/third-party\/([^/]+)\/([^/]+)$/) || [];
      return { ok: true, text: async () => JSON.stringify(file === 'manifest.json' ? files[dir] : manifest) };
    }
  };
  const { agent } = makeHost({ globals });
  await Promise.all([agent.discoverConnectors(), agent.discoverConnectors()]);
  const rows = agent.scanConnectors();
  assert.equal(rows.filter(r => r.id === 'baibai').length, 1);
  assert.equal(rows.find(r => r.id === 'baibai').origin, 'builtin');
  assert.throws(() => agent.addMemorySource('另一个名字', 'STBaiBaiBook.getHistory'), /已列为「柏宝书/);
  const offered = rows.find(r => r.id === manifest.id);
  assert.ok(offered.present && offered.hasBrief && !offered.enabled);
  assert.equal(count, 0);
  assert.ok(!agent.listTools().some(t => t.name === 'journey_lookup'));
  agent.setConnectorEnabled(manifest.id, true);
  assert.ok(agent.listTools().some(t => t.name === 'journey_lookup'));
  assert.equal(agent.getSettings().connectors.length, 0, '已安装插件的声明由作者维护，只保存用户的选择');
  manifest.tools[0].name = 'journey_search';
  const reopened = makeHost({ globals, agentSettings: agent.getSettings() }).agent;
  await reopened.run('你好', { lite: true, remember: false, plotContext: false });
  assert.ok(reopened.listTools().some(t => t.name === 'journey_search'), '首次对话前恢复选中的最新对接，无需先打开设置');
  assert.ok(!reopened.listTools().some(t => t.name === 'journey_lookup'));
  await agent.discoverConnectors({ force: true });
  assert.ok(agent.listTools().some(t => t.name === 'journey_search'));
  assert.ok(!agent.listTools().some(t => t.name === 'journey_lookup'));
  agent.setConnectorEnabled(manifest.id, false);
  assert.ok(!agent.listTools().some(t => t.name === 'journey_search'));
  assert.equal(agent.scanConnectors().find(r => r.id === manifest.id).enabled, false);
  assert.equal(count, 0);
});

test('扫描列出读不到的插件文件；其他可用来源仍可接入，修复后可重新扫描', async () => {
  const files = {
    missing: {},
    broken: { 'manifest.json': '{' },
    incomplete: { 'manifest.json': JSON.stringify({ reader_ii_connector: true }) },
    notes: { 'manifest.json': JSON.stringify({ reader_ii_connector: { id: 'notes', detect: 'Notes', brief: 'Notes.read' } }) },
  };
  const { agent } = makeHost({ globals: {
    Notes: { read: () => '剧终' },
    fetch: async url => {
      if (url === '/api/extensions/discover') return { ok: true, json: async () => Object.keys(files).map(name => 'third-party/' + name) };
      const [, dir, name] = String(url).match(/third-party\/([^/]+)\/([^/]+)$/) || [];
      const text = files[dir]?.[name];
      return { ok: text !== undefined, text: async () => text };
    },
  } });
  const issues = Array.from(await agent.discoverConnectors()).sort();
  assert.deepEqual(issues, ['broken：manifest.json 的 JSON 格式有误', 'incomplete：无法读取 connector.json', 'missing：无法读取 manifest.json']);
  assert.ok(agent.scanConnectors().find(item => item.id === 'notes').present);
  for (const name of ['missing', 'broken', 'incomplete']) files[name]['manifest.json'] = '{}';
  same(await agent.discoverConnectors({ force: true }), []);
});

test('只有识别能力的预置可由作者同 id 的摘要接口补全，只保留一项并由用户接入', async () => {
  const manifest = { id: 'yuzuki', title: '柚月剧情摘要', detect: 'YuzukiMemory', brief: 'YuzukiMemory.getSummary' };
  let reads = 0;
  const { agent, llmCalls } = makeHost({ globals: {
    YuzukiMemory: { getSummary() { reads++; return '湖边的灯塔已经点亮'; } },
    fetch: async url => url === '/api/extensions/discover'
      ? { ok: true, json: async () => ['third-party/yuzuki'] }
      : { ok: true, text: async () => JSON.stringify({ reader_ii_connector: manifest }) },
  } });
  const rows = () => agent.scanConnectors().filter(item => item.id === 'yuzuki');
  assert.equal(rows()[0].detectionOnly, true);
  assert.equal(rows()[0].enabled, false);
  await agent.discoverConnectors();
  assert.equal(rows().length, 1);
  assert.ok(rows()[0].hasBrief && !rows()[0].enabled);
  agent.setConnectorEnabled('yuzuki', true);
  assert.equal(reads, 0);
  agent.saveSettings({ plotSources: ['yuzuki'] });
  await agent.run('参考我勾选的剧情记忆', { remember: false });
  assert.equal(reads, 1);
  assert.match(llmCalls[0][0].content, /摘要来自柚月剧情摘要[\s\S]*湖边的灯塔/);
});

test('导入、更新及恢复已保存的插件对接时，工具名冲突不会覆盖原工具或留下半个工具箱', () => {
  const def = (id, ...names) => ({ id, detect: 'Notes', tools: names.map(name => ({ name, call: 'Notes.read', effect: 'read' })) });
  const broken = def('misconfigured', 'never_installed', 'read');
  const valid = def('working', 'private_note');
  const { agent } = makeHost({ agentSettings: { connectors: [broken, valid] }, globals: { Notes: { read() {} } } });
  const tools = () => Object.fromEntries(agent.listTools().map(tool => [tool.name, tool.toolset]));
  const conflicting = agent.scanConnectors().find(row => row.id === broken.id);
  assert.equal(conflicting.enabled, false);
  assert.match(conflicting.problem, /read.+core/);
  assert.equal(tools().never_installed, undefined);
  assert.equal(tools().read, 'core');
  assert.equal(tools().private_note, 'working');
  assert.throws(() => agent.importConnector(def('working', 'new_name', 'read')), /read.+core/);
  assert.throws(() => agent.importConnector(def('copy', 'private_note')), /private_note.+working/);
  assert.throws(() => agent.importConnector(def('repeat', 'same_tool', 'same_tool')), /重复工具名 same_tool/);
  assert.equal(tools().private_note, 'working');
  assert.equal(tools().new_name, undefined);
  agent.importConnector(def('working', 'private_note', 'new_name'));
  assert.equal(tools().new_name, 'working');
  agent.removeConnector(broken.id);
  assert.equal(tools().read, 'core');
});

test('运行时插件对接尊重其他工具的所有权，停用或重新扫描不会误删外部登记', () => {
  const { agent } = makeHost();
  const tool = name => ({ name, run() {} });
  const plugin = (id, ...names) => ({ id, title: id, detect: () => true, tools: names.map(tool) });
  agent.registerConnector(plugin('runtime_bad', 'unused', 'read'));
  assert.throws(() => agent.setConnectorEnabled('runtime_bad', true), /read.+core/);
  assert.ok(!agent.listTools().some(row => row.name === 'unused'));
  agent.registerConnector(plugin('first', 'shared_tool'));
  agent.registerConnector(plugin('second', 'shared_tool'));
  agent.setConnectorEnabled('second', true);
  assert.throws(() => agent.setConnectorEnabled('first', true), /shared_tool.+second/);
  assert.equal(agent.listTools().find(row => row.name === 'shared_tool').toolset, 'second');
  agent.setConnectorEnabled('second', false);
  agent.setConnectorEnabled('first', true);
  agent.registerTool({ ...tool('shared_tool'), toolset: 'independent' });
  agent.registerTool({ ...tool('extra_in_set'), toolset: 'first' });
  const first = agent.scanConnectors().find(row => row.id === 'first');
  assert.equal(first.enabled, false);
  assert.match(first.problem, /工具箱名称 first 已被使用/);
  agent.setConnectorEnabled('first', false);
  assert.equal(agent.listTools().find(row => row.name === 'shared_tool').toolset, 'independent');
  assert.equal(agent.listTools().find(row => row.name === 'extra_in_set').toolset, 'first');
  agent.registerToolset({ name: 'empty_group', summary: '外部保留的空工具箱' });
  agent.registerConnector(plugin('empty_group', 'spare_tool'));
  assert.throws(() => agent.setConnectorEnabled('empty_group', true), /工具箱名称 empty_group 已被使用/);
});

test('运行时对接更新时不能抢占后来接入的插件或尚未加载的内置插件工具', () => {
  const { agent, host } = makeHost();
  const plugin = (id, ...names) => ({ id, detect: () => true, tools: names.map(name => ({ name, run() {} })) });
  agent.registerConnector(plugin('first', 'old_name'));
  agent.registerConnector(plugin('second', 'keep_name'));
  for (const id of ['first', 'second']) agent.setConnectorEnabled(id, true);
  agent.registerConnector(plugin('first', 'new_name', 'keep_name'));
  let rows = agent.scanConnectors();
  assert.match(rows.find(row => row.id === 'first').problem, /keep_name.+second/);
  assert.ok(rows.find(row => row.id === 'second').enabled);
  assert.equal(agent.listTools().find(row => row.name === 'keep_name').toolset, 'second');
  assert.ok(!agent.listTools().some(row => ['old_name', 'new_name'].includes(row.name)));
  agent.registerConnector(plugin('first', 'baibai_query'));
  assert.throws(() => agent.setConnectorEnabled('first', true), /baibai_query.+柏宝书/);
  host.STBaiBaiBook = { getHistory() {} };
  rows = agent.scanConnectors();
  assert.ok(rows.find(row => row.id === 'baibai').enabled);
  assert.equal(agent.listTools().find(row => row.name === 'baibai_query').toolset, 'baibai');
});

test('损坏的旧对接、运行时工具、扩展文件均说明原因，其他工具可继续使用', async () => {
  const manifest = { id: 'found_notes', detect: 'MissingNotes', tools: [{ name: 'read', call: 'MissingNotes.read' }] };
  const { agent } = makeHost({ agentSettings: { connectors: [
    { title: '缺标识' }, { id: 'old_notes', detect: 'Notes', tools: {} },
  ] }, globals: {
    fetch: async url => url === '/api/extensions/discover'
      ? { ok: true, json: async () => ['third-party/notes'] }
      : { ok: true, text: async () => JSON.stringify({ reader_ii_connector: manifest }) },
  } });
  agent.registerConnector({ id: 'missing_detect' });
  agent.registerConnector({ id: 'bad_params', detect: () => true, tools: [
    { name: 'unused_tool', run() {} }, { name: 'malformed_tool', params: [null], run() {} },
  ] });
  await agent.discoverConnectors();
  const rows = agent.scanConnectors();
  assert.match(rows.find(row => row.title === '缺标识').problem, /id/);
  assert.match(rows.find(row => row.id === 'old_notes').problem, /对接工具.+列表/);
  assert.match(rows.find(row => row.id === 'missing_detect').problem, /detect/);
  assert.match(rows.find(row => row.id === 'bad_params').problem, /malformed_tool.+name/);
  assert.throws(() => agent.setConnectorEnabled(manifest.id, true), /read.+core/);
  assert.ok(!agent.listTools().some(row => row.name === 'unused_tool'));
  assert.equal(agent.listTools().find(row => row.name === 'read').toolset, 'core');
  assert.ok(agent.listConnectors().some(row => row.id === 'tavernhelper'));
});

test('助手记忆从空库开始，旧世界书只关闭触发，新记忆支持重开与导入', async () => {
  const { api, vars, worldbooks, ctx } = makeHost();
  const memory = api.memory;
  const legacy = {
    items: {
      a: { source: 'agent', type: 'bond', title: '喜欢猫', content: '用户喜欢猫。', keys: ['猫'] },
      s: { source: 'story', type: 'episode', title: '旧正文事件', content: '剧情秘密', pinned: true },
      m: { type: 'fact', source: 'manual', title: '旧设定', content: '来源不明的旧设定', pinned: true },
    }, summary: { text: '旧正文梗概' }, cursor: { index: 7 }, cfg: { store: 'ocean' },
  };
  vars.chat.reader_iii_memory = clone(legacy);
  worldbooks['夜之洋'] = [
    { uid: 0, name: '剧情记忆-旧事件', content: '<!--yzy {"id":"old","src":"story"} -->\n剧情秘密', enabled: true },
    { uid: 1, name: '情感记忆-深夜聊天', content: '<!--yzy {"id":"night","src":"agent","t":"bond"} -->\n聊到深夜。', enabled: true, strategy: { type: 'constant', keys: [] } },
    { uid: 2, name: '背景资料', content: '他人的世界书内容。', enabled: true },
    { uid: 3, name: '剧情记忆-自建条目', content: '手工创建的同名条目', enabled: true },
    { uid: 4, name: '设定记忆-旧署名', content: '> 记录于 2025/4/1 12:00:00 ｜ 设定记忆\n旧版无标记剧情', enabled: true },
  ];
  const oldBodies = worldbooks['夜之洋'].map(e => e.content);
  await memory.syncOceanVisibility();
  same(worldbooks['夜之洋'].map(e => e.content), oldBodies);
  same(worldbooks['夜之洋'].map(e => e.enabled), [false, false, true, true, false]);
  assert.equal(memory.targetStore(), 'chat');
  same(await memory.list(), []);
  assert.equal(await memory.get('night'), null);
  for (const oldExport of [Object.values(legacy.items), { items: Object.values(legacy.items) }, { v: 1, kind: 'reader-ii-memory', items: Object.values(legacy.items) }]) {
    await assert.rejects(memory.importAll(oldExport), /新版助手记忆/);
  }
  await assert.rejects(memory.add({ source: 'story', content: '剧情秘密' }), /助手交流/);
  await memory.add({ type: 'howto', title: '核对步骤', content: '与用户约定的核对步骤。', pinned: true }, { store: 'ocean' });
  await memory.add({ title: '回答要简短', content: '用户希望回复简短。', pinned: true }, { store: 'chat' });
  same(vars.chat.reader_iii_memory, legacy);
  const exported = await memory.exportAll();
  assert.doesNotMatch(JSON.stringify(exported), /喜欢猫|深夜聊天|剧情秘密|旧设定|旧正文梗概|旧署名/);
  const reopened = makeHost();
  reopened.vars.chat[memory.chatKey] = clone(vars.chat[memory.chatKey]);
  reopened.worldbooks['夜之洋'] = clone(worldbooks['夜之洋']);
  same((await reopened.api.memory.list()).map(i => i.title).sort(), ['回答要简短', '核对步骤']);
  const other = makeHost().api.memory;
  assert.equal((await other.importAll(exported)).added, 2);
  assert.equal((await other.importAll(exported)).skipped, 2);
});

test('旧世界书改名和切聊天后只停用挂载书中的 Reader 标记，正文不重复读库', async () => {
  const { host, api, worldbooks, llmCalls } = makeHost();
  const old = { uid: 0, name: '剧情记忆-旧约定', enabled: true, strategy: { type: 'constant' },
    content: '<!--yzy {"id":"mabc","t":"episode","src":"story","o":"story"} -->\n> 记录于 2025/4/1 ｜ 剧情记忆\n旧剧情' };
  const handwritten = { uid: 1, name: '剧情记忆-手记', enabled: true, content: '> 记录于 昨日 ｜ 剧情记忆\n手写条目' };
  const foreign = { uid: 2, name: '插件记录', enabled: true, content: '<!--yzy {"schema":"another-plugin","id":"mabc","t":"episode"} -->\n插件资料' };
  for (const name of ['当前记忆本', '先前的全局记忆本', '另一张卡的旧本', '未挂载的资料']) {
    worldbooks[name] = clone([old, handwritten, foreign]);
  }
  const events = new Map(), reads = [], writes = [];
  let catalog = [], globalBooks = [], extraBooks = [];
  const kit = { ...api.kit, on: (name, handler) => events.set(name, handler),
    localRead: () => ({ oceanBook: '当前记忆本' }), worldbookNames: () => catalog,
    worldbookScopes: () => ({ all: catalog, global: globalBooks }), linkedWorldbooks: async () => extraBooks,
    readWorldbook: name => { reads.push(name); return api.kit.readWorldbook(name); },
    updateWorldbook: (name, fn) => { writes.push(name); return api.kit.updateWorldbook(name, fn); } };
  const modules = host.__ReaderIIIModules;
  const env = modules.createEnv(host);
  const memory = modules.createMemorySystem(env, { chat() { assert.fail('正文不可整理记忆'); } }, kit, modules.createAgentHistory(env, kit));
  memory.install();
  await events.get('CHAT_CHANGED')();
  assert.deepEqual(reads, [], '启动时目录尚未就绪');
  catalog = Object.keys(worldbooks);
  globalBooks = ['先前的全局记忆本'];
  await events.get('GENERATION_AFTER_COMMANDS')();
  assert.deepEqual(writes, ['当前记忆本', '先前的全局记忆本']);
  same(worldbooks['当前记忆本'], [{ ...old, enabled: false }, handwritten, foreign]);
  same(worldbooks['先前的全局记忆本'], [{ ...old, enabled: false }, handwritten, foreign]);
  extraBooks = ['另一张卡的旧本', '先前的全局记忆本'];
  await events.get('CHAT_CHANGED')();
  same(worldbooks['另一张卡的旧本'], [{ ...old, enabled: false }, handwritten, foreign]);
  await events.get('GENERATION_AFTER_COMMANDS')();
  assert.deepEqual(reads, ['当前记忆本', '先前的全局记忆本', '另一张卡的旧本']);
  same(worldbooks['未挂载的资料'], [old, handwritten, foreign]);
  worldbooks['先前的全局记忆本'][0].enabled = true;
  events.get('WORLDINFO_UPDATED')('先前的全局记忆本');
  await events.get('GENERATION_AFTER_COMMANDS')();
  assert.equal(worldbooks['先前的全局记忆本'][0].enabled, false);
  assert.equal(llmCalls.length, 0);
  await memory.dispose();
});

test('正文消息与生成事件不触发助手记忆整理；手动、自动与工具共用助手历史游标', async () => {
  let history;
  const { host, api, agent, llmCalls, vars, ctx } = makeHost({ inspectHistory: store => { history = store; }, replies: ['好的，我之后会尽量简短。', '{"memories":[{"op":"add","type":"fact","title":"简短回答","content":"用户喜欢简短回答。","keys":["简短"]}]}'] });
  const modules = host.__ReaderIIIModules;
  const events = new Map();
  const env = modules.createEnv(host);
  const kit = { ...api.kit, on: (event, handler) => events.set(event, handler), readChat() { throw new Error('记忆不应读取正文'); } };
  const separate = modules.createMemorySystem(env, { chat() { throw new Error('正文不应调用记忆模型'); } }, kit, modules.createAgentHistory(env, kit));
  separate.install();
  for (const event of ['MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'GENERATION_AFTER_COMMANDS', 'CHAT_CHANGED']) {
    await events.get(event)?.();
  }
  assert.equal((await separate.consolidate()).window, 0);
  assert.equal(vars.chat[separate.chatKey], undefined);
  assert.equal(llmCalls.length, 0);
  await history.ready();
  await history.write({ extracted: 2, turns: [
    { id: 'history-u', role: 'user', text: '之前已整理的用户消息' }, { id: 'history-a', role: 'assistant', text: '之前已整理的助手回复' }
  ] });
  assert.equal(agent.getHistory().length, 2);
  assert.equal((await api.memory.consolidate()).window, 0);
  assert.equal(llmCalls.length, 0);
  api.memory.saveSettings({ agentEveryTurns: 1 });
  ctx.name1 = '正文主角名字';
  await agent.run('以后请说简短一点。');
  const report = await api.memory.consolidate();
  assert.ok(report.ok, report.error);
  const inputs = llmCalls.filter(messages => messages[0].content.includes('整理真实用户'));
  assert.equal(inputs.length, 1);
  assert.match(inputs[0][1].content, /真实用户：以后请说简短一点。/);
  assert.match(inputs[0][1].content, /夜梦助手：好的/);
  assert.doesNotMatch(JSON.stringify(inputs), /之前已整理|正文主角名字|酒馆的门|清晨，王都/);
  assert.equal(history.read().extracted, 4);
  assert.equal((await api.memory.list({ store: 'chat' }))[0].title, '简短回答');
  assert.equal((await api.memory.status()).pending.turns, 0);
  const tool = modules.createAgentTools(env, api.kit, { memory: api.memory }).find('memory_consolidate');
  assert.equal((await tool.run({}, {})).added.length, 0);
  assert.equal(llmCalls.length, 2);
});

test('助手记忆仅在当前批次成功落盘后前移：编辑、模型格式错误或世界书写入失败后可重试', async () => {
  const { host, api, vars, ctx } = makeHost();
  const modules = host.__ReaderIIIModules;
  const env = modules.createEnv(host);
  const history = modules.createAgentHistory(env, api.kit);
  history.write({ v: 1, turns: [{ role: 'user', text: '叫我小白', id: 'u' }, { role: 'assistant', text: '记下啦', id: 'a' }], extracted: 0 });
  const response = JSON.stringify({ memories: [{ type: 'fact', title: '称呼', content: '用户希望被叫作小蓝' }] });
  let answer = () => '<html>upstream error</html>';
  let failWrite = false;
  const kit = { ...api.kit, addWorldbookEntries(...args) {
    if (failWrite) throw new Error('写入失败');
    return api.kit.addWorldbookEntries(...args);
  } };
  const memory = modules.createMemorySystem(env, { chat: () => answer() }, kit, history);
  assert.match((await memory.consolidate()).error, /JSON/);
  assert.equal(history.read().extracted, 0);
  answer = () => {
    vars.chat.reader_iii_agent.turns[0].text = '叫我小蓝';
    return response;
  };
  assert.match((await memory.consolidate()).error, /变更/);
  same(await memory.list(), []);
  assert.equal(history.read().extracted, 0);
  memory.saveSettings({ store: 'ocean' });
  answer = () => response;
  failWrite = true;
  assert.match((await memory.consolidate()).error, /写入失败/);
  assert.equal(history.read().extracted, 0);
  failWrite = false;
  const saveMetadata = ctx.saveMetadata;
  ctx.saveMetadata = async () => { throw new Error('存盘失败'); };
  assert.match((await memory.consolidate()).error, /存盘失败/);
  assert.equal(history.read().extracted, 0);
  ctx.saveMetadata = saveMetadata;
  const retry = await memory.consolidate();
  assert.ok(retry.ok, retry.error);
  assert.equal(history.read().extracted, 2);
  assert.equal((await memory.list()).length, 1);
  const more = history.read();
  more.turns.push({ role: 'user', text: '嗯', id: 'u2' }, { role: 'assistant', text: '嗯嗯', id: 'a2' });
  history.write(more);
  answer = () => '{"memories":[]}';
  assert.equal((await memory.consolidate()).ok, true);
  assert.equal(history.read().extracted, 4);
});

test('整理期间在同一张卡切换助手对话，旧请求不能推进另一段对话的整理游标', async () => {
  let history, started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const { host, api, agent } = makeHost({ inspectHistory: value => { history = value; } });
  await history.ready();
  await history.write({ ...history.read(), turns: [
    { id: 'u', role: 'user', text: '我喜欢蓝色' }, { id: 'a', role: 'assistant', text: '记下了' }
  ] });
  const modules = host.__ReaderIIIModules;
  const memory = modules.createMemorySystem(modules.createEnv(host), { chat: () => { started(); return response; } }, api.kit, history);
  const pending = memory.consolidate();
  await entered;
  await agent.threads.create();
  release('{"memories":[{"op":"add","title":"颜色","content":"喜欢蓝色","type":"fact"}]}');
  assert.equal((await pending).ok, false);
  assert.equal(history.read().extracted, 0);
  assert.equal((await memory.list({ store: 'chat' })).length, 0);
});

test('无卡助手记忆随酒馆账号保存，打开卡后有独立的聊天记忆', async () => {
  const { api, ctx, vars } = makeHost();
  ctx.characterId = undefined;
  ctx.getCurrentChatId = () => undefined;
  await api.memory.add({ title: '无卡偏好', content: '偏爱短篇', type: 'fact' }, { store: 'chat' });
  assert.equal((await api.memory.list({ store: 'chat' })).length, 1);
  assert.equal(vars.chat[api.memory.chatKey], undefined);
  ctx.characterId = 0;
  ctx.getCurrentChatId = () => 'chat-1';
  assert.equal((await api.memory.list({ store: 'chat' })).length, 0);
});

test('知识：目录只列名字，skill 才读正文；kb:/ 可读参考文件', async () => {
  const { agent, vfs, llmCalls } = makeHost({ replies: [call('skill', { name: 'ejs-prompt-template' }), '读完了。'] });
  const result = await agent.run('教我写 EJS', {});
  assert.equal(result.steps[0].ok, true);
  assert.match(llmCalls[0][0].content, /- ejs-prompt-template：/);
  assert.match(llmCalls[1].at(-1).content, /knowledge\/ejs-prompt-template\/SKILL\.md 的正文/);
  assert.match(await vfs.readText('kb:/ejs-prompt-template/reference.md'), /ST-Prompt-Template/);
});

test('协议：标准写法、invoke 写法、块内 JSON、未闭合', () => {
  const { host } = makeHost();
  const protocol = host.__ReaderIIIModules.agentProtocol;
  assert.equal(protocol.parse(call('read', { path: 'a' })).calls[0].args.path, 'a');
  assert.equal(protocol.parse('<invoke name="read"><parameter name="path">b</parameter></invoke>').calls[0].args.path, 'b');
  assert.equal(protocol.parse('<tool_call name="read">{"path":"c"}</tool_call>').calls[0].args.path, 'c');
  const open = protocol.parse('先说一句\n<tool_call name="write"><arg name="path">ws:/a</arg><arg name="content">没写完');
  assert.equal(open.truncated, true);
  assert.equal(open.calls.length, 0);
});

test('主循环：再次打开工具箱、恢复计划均重新执行，也可关闭自动打开的工具箱', async () => {
  const openTavern = call('toolbox', { name: 'tavern' });
  const todo = (text) => call('todo', { items: JSON.stringify([{ text, status: 'doing' }]) });
  const update = [openTavern, call('toolbox', { name: 'tavern', action: 'close' }), openTavern,
    call('toolbox', { name: 'example', action: 'close' }), todo('甲'), todo('乙'), todo('甲')].join('\n');
  const { agent, llmCalls } = makeHost({ replies: [update, '已更新。', '好的。'] });
  agent.registerToolset({ name: 'example', auto: true, summary: '演示工具箱' });
  agent.registerTool({ name: 'example_info', toolset: 'example', run() { return '可用'; } });
  const plans = [];
  const result = await agent.run('调整计划和工具箱', { onEvent(e) { if (e.type === 'todo') plans.push(e.items[0].text); } });
  assert.ok(result.steps.every((step) => step.ok));
  assert.deepEqual(plans, ['甲', '乙', '甲']);
  await agent.run('确认');
  assert.match(llmCalls[2][0].content, /【已打开的工具箱：tavern】/);
  assert.doesNotMatch(llmCalls[2][0].content, /【已打开的工具箱：example】/);
});

test('主循环：结构化失败传给模型和界面，部分写入抛错后重新读取现场', async () => {
  const read = call('read_count', {});
  const { agent, llmCalls } = makeHost({ replies: [read, read, call('advance_count', {}), read, '查完了。'] });
  let attempt = 0, count = 0;
  agent.registerTool({ name: 'read_count', scope: 'workspace', run() {
    if (++attempt === 1) return { ok: false, note: '数据正在加载' };
    return { ok: true, count };
  } });
  agent.registerTool({ name: 'advance_count', scope: 'workspace', effect: 'write', run() {
    count++;
    throw new Error('第二步写入失败');
  } });
  const events = [];
  agent.on('tool:after', (e) => events.push(e.ok));
  const result = await agent.run('获取计数并更新');
  same(result.steps.map((step) => step.ok), [false, true, false, true]);
  assert.deepEqual(events, [false, true, false, true]);
  assert.equal(result.steps[0].summary, '数据正在加载');
  assert.match(llmCalls[1].at(-1).content, /status="error"[\s\S]*数据正在加载/);
  assert.match(llmCalls[4].at(-1).content, /"count": 1/);
});

test('主循环：缓存命中也须遵守本轮刚变更的读取规则', async () => {
  const read = call('read', { path: 'wb:/设定集/王都' });
  const { agent, llmCalls } = makeHost({ replies: [read, () => {
    agent.saveSettings({ rules: [{ effect: 'deny', action: 'read', pattern: 'wb:/设定集/**' }] });
    return read;
  }, '已停止读取。'] });
  const result = await agent.run('两次检查世界书');
  assert.equal(result.steps[0].ok, true);
  assert.ok(result.steps[1].denied);
  assert.match(llmCalls[2].at(-1).content, /status="denied"/);
  assert.doesNotMatch(llmCalls[2].at(-1).content, /守卫队长/);
});

test('主循环：用户确认期间切换聊天或收回写权限，原调用不能在新环境执行', async () => {
  const write = call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口九万' });
  const switched = makeHost({ replies: [write, '结束。'] });
  const stopped = await switched.agent.run('修改当前卡', { confirm() {
    switched.ctx.getCurrentChatId = () => 'chat-2';
    return 'always';
  } });
  assert.ok(stopped.aborted);
  assert.match(switched.worldbooks.设定集[0].content, /人口十万/);
  const revoked = makeHost({ replies: [write, '结束。'] });
  const denied = await revoked.agent.run('修改当前卡', { confirm() {
    revoked.agent.saveSettings({ mode: 'readonly' });
    return 'allow';
  } });
  assert.ok(denied.steps[0].denied);
  assert.match(revoked.worldbooks.设定集[0].content, /人口十万/);
});

test('撤销：插件部分写入后抛错仍保留写后镜像，外部后续修改按冲突处理', async () => {
  const { agent, vfs } = makeHost({ replies: [call('toolbox', { name: 'example' }), call('partial_write', {}), '结束。'] });
  const path = 'ws:/note.md';
  await vfs.write(path, '原稿');
  agent.registerTool({ name: 'partial_write', toolset: 'example', effect: 'write', scope: 'workspace', paths: () => [path],
    async run() {
      await vfs.write(path, '更新');
      throw new Error('未完成其余更新');
    } });
  const report = await agent.run('分步更新');
  assert.equal(report.steps[1].ok, false);
  await vfs.write(path, '后续修改');
  const undo = await agent.undo(report.runId);
  same(undo.conflicts.map((item) => item.path), [path]);
  assert.equal(await vfs.readText(path), '后续修改');
});

test('MVU / EJS / 小白X 2.0 & 3.0 工具箱、kb:/ 上游参考与功能说明模块', async () => {
  let mvuState = { stat_data: { 角色: { 艾琳: { 好感度: 20 } }, 地点: '王都' }, display_data: { 地点: '王都' }, delta_data: {} };
  const lwbV2Ops = [], lwbV3Ops = [], undoCalls = [];
  const { host, agent, vfs } = makeHost({
    globals: {
      Mvu: {
        getMvuData: () => clone(mvuState),
        replaceMvuData: async (next) => { mvuState = clone(next); },
        parseMessage: async (msg, oldData) => {
          const next = clone(oldData);
          if (msg.includes('好感度')) next.stat_data.角色.艾琳.好感度 = 35;
          return next;
        },
        isDuringExtraAnalysis: () => false,
      },
      EjsTemplate: {
        getSyntaxErrorInfo: async (tpl) => tpl.includes('<% if (') ? 'SyntaxError at line 1' : '',
        allVariables: () => ({ stat_data: mvuState.stat_data, localFlag: true }),
        getFeatures: () => ({ enabled: true, generate_enabled: true, render_enabled: true, sandbox: false }),
        prepareContext: async (data, lastId) => ({ ...(data || {}), __lastId: lastId }),
        evalTemplate: async (tpl, ctx) => `${tpl}|${ctx.tag || ''}|${ctx.__lastId ?? ''}`,
      },
      LWB_StateV2: {
        apply: (payload) => { lwbV2Ops.push(clone(payload)); return { status: 'ok', changes: payload.ops, corrections: [], errors: [], warnings: [] }; },
        applyText: (text) => ({ atoms: [text], errors: [] }),
        getInputSchema: () => ({ type: 'object', properties: { ops: { type: 'array' } } }),
      },
      LWB_StateV3: {
        inspect: async () => ({ ok: true, state: { hero: { coins: 50 } }, bundle: { definition: { name: '营地', updates: ['after'], initial: { hero: {} }, actions: [{ id: 'rest', title: '休息' }], views: { main: {} } }, functions: {} } }),
        preview: async (input, opts) => ({ ok: true, committed: false, input, opts }),
        apply: async (input, opts) => { lwbV3Ops.push(clone({ input, opts })); return { ok: true, committed: true }; },
        exportRules: async () => ({ definition: { format: 1, name: '营地' }, functions: {} }),
        tryDefinition: async (bundle, input, opts) => ({ ok: true, state: bundle.definition.initial, input, opts }),
        undo: async (opts) => { undoCalls.push(clone(opts)); return { ok: true }; },
        settings: () => ({ enabled: true }),
        updateStatus: () => ({ busy: false }),
        extensionTrust: () => 'unused',
        lastResult: () => ({ ok: true }),
      },
    },
    replies: [
      /* 第一批：打开 mvu / ejs / lwb 工具箱 */
      [call('toolbox', { name: 'mvu' }), call('toolbox', { name: 'ejs' }), call('toolbox', { name: 'lwb' })].join('\n'),
      /* 第二批：MVU 只读检查 + 试跑（不改状态） + 实际应用 */
      [call('mvu_inspect', { path: '角色.艾琳.好感度' }), call('mvu_test_update', { message: "_.set('角色.艾琳.好感度', 35);" })].join('\n'),
      call('mvu_apply_update', { message: "_.set('角色.艾琳.好感度', 35);" }),
      /* 第三批：EJS 语法检查、变量表、开关与带参渲染 */
      [
        call('ejs_check_syntax', { template: '<%- 1 + 1 %>' }),
        call('ejs_check_syntax', { template: '<% if ( %>' }),
        call('ejs_variables', { path: 'stat_data.角色.艾琳.好感度' }),
        call('ejs_features', {}),
        call('ejs_render', { template: 'ok', data: JSON.stringify({ tag: 'v' }), last_message_id: 2 }),
      ].join('\n'),
      /* 第四批：小白X V2 JSON + V3 完整工具链 */
      [
        call('lwb_state_apply_json', { ops: JSON.stringify([{ op: 'set', path: '数据.金币', value: -5 }]) }),
        call('lwb_v3_inspect', {}),
        call('lwb_v3_preview', { input: JSON.stringify([{ action: 'rest', params: {} }]), stage: 'after' }),
        call('lwb_v3_apply', { input: JSON.stringify([{ action: 'rest', params: {} }]), stage: 'after' }),
        call('lwb_v3_export_rules', {}),
        call('lwb_v3_check_draft', { bundle: JSON.stringify({ definition: { initial: { hp: 10 } }, functions: {} }), opening: 0 }),
        call('lwb_v3_undo', { index: 3, all: false }),
      ].join('\n'),
      '全部检查完毕。',
    ],
  });
  agent.saveSettings({ mode: 'card', approval: 'yolo' });
  const outcome = await agent.run('依次验证 MVU、EJS 和小白X 2.0/3.0 工具');
  assert.equal(outcome.answer, '全部检查完毕。');
  const byName = (name) => outcome.steps.filter((s) => s.name === name);
  assert.ok(byName('mvu_inspect')[0].ok && byName('mvu_inspect')[0].summary.includes('20'));
  assert.ok(byName('mvu_test_update')[0].ok && byName('mvu_test_update')[0].summary.includes('"changed": true'));
  assert.ok(byName('mvu_apply_update')[0].ok && mvuState.stat_data.角色.艾琳.好感度 === 35);
  assert.ok(byName('ejs_check_syntax')[0].ok && byName('ejs_check_syntax')[1].ok === false);
  assert.ok(byName('ejs_variables')[0].ok && byName('ejs_variables')[0].summary.includes('35'));
  assert.ok(byName('ejs_features')[0].ok && byName('ejs_features')[0].summary.includes('"generate_enabled": true'));
  assert.ok(byName('ejs_render')[0].ok && byName('ejs_render')[0].summary.includes('ok|v|2'));
  assert.ok(byName('lwb_state_apply_json')[0].ok);
  same(lwbV2Ops, [{ ops: [{ op: 'set', path: '数据.金币', value: -5 }] }]);
  assert.ok(byName('lwb_v3_inspect')[0].ok && byName('lwb_v3_inspect')[0].summary.includes('营地'));
  assert.ok(byName('lwb_v3_preview')[0].ok && byName('lwb_v3_apply')[0].ok);
  assert.equal(lwbV3Ops.length, 1);
  assert.ok(byName('lwb_v3_export_rules')[0].ok && byName('lwb_v3_check_draft')[0].ok);
  assert.ok(byName('lwb_v3_undo')[0].ok);
  same(undoCalls, [{ index: 3, all: false }]);

  /* kb:/ 上游参考文件登记完备 */
  const mvuKb = (await vfs.list('kb:/mvu')).items.map((item) => item.name);
  const ejsKb = (await vfs.list('kb:/ejs-prompt-template')).items.map((item) => item.name);
  const lwbKb = (await vfs.list('kb:/lwb-variables')).items.map((item) => item.name);
  assert.ok(mvuKb.includes('stat_var.md') && mvuKb.includes('supplementary-tutorial.md'));
  assert.ok(ejsKb.includes('reference.md') && ejsKb.includes('features.md') && ejsKb.includes('features_en.md'));
  assert.ok(lwbKb.includes('variables.md') && lwbKb.includes('variables-v2.md') && lwbKb.includes('variables-v3.md') && lwbKb.includes('variables-v3-external.md'));

  /* 功能说明子页面模块完整 */
  const guideUi = host.__ReaderIIIModules.createGuideUi({ card: (id, title, body) => `<section id="${id}"><h3>${title}</h3>${body}</section>` });
  const guideHtml = guideUi.contentHtml();
  assert.match(guideHtml, /前端设置调整/);
  assert.match(guideHtml, /Agent 功能/);
  assert.match(guideHtml, /单卷群像导演/);
  assert.match(guideHtml, /斜杠命令 \/skill3 /);
  assert.doesNotMatch(guideHtml, /卡内使用功能|大厅|黑幕|语义适配/);
});
