import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EXT_MODULES, AGENT_MODULES, DEFAULTS_MODULE, INLINE_SKILLS, bundle, defaultsModule, inlineDefaults, inlineSkill } from '../build.mjs';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 3000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等不到：' + label);
    await sleep(5);
  }
}

/* 导演的两份内置 Skill：总导演（编纲与重构）与场记（每轮巡检与简报），物理上是两个文件。 */
const PLANNER_SKILL = read('knowledge/director-planner/SKILL.md');
const PATROL_SKILL = read('knowledge/director-patrol/SKILL.md');
const CODE = bundle(EXT_MODULES);

/* ---------- 纯逻辑 ---------- */
function loadCore() {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout });
  for (const file of ['src/reader-env.js', 'src/agent/kernel.js', 'src/agent/turns.js', 'src/agent/director-core.js', 'src/agent/director-wb.js']) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  return ctx.__ReaderIIIModules;
}
const M = loadCore();
const core = M.directorCore;
const wbCore = M.directorWorldbook;

/* ---------- 样例：大纲、简报、模型的回复 ---------- */
const HIDDEN = '灯塔的旧账本其实被莫师傅藏在了钟楼的夹层里，他是为了替死去的徒弟瞒下一笔亏空。';
const CLOCK = '第三天傍晚，港务司会来清点灯塔的库房；雨停之前渡船不开。';
const OUTLINE = [
  '### 板块 A：全景勘察与卷核定性',
  '旧港的雨季。林渡在艾琳的酒馆落脚修钟，镇上的灯塔换了看守。',
  '### 板块 B：核心人物与独立关系网',
  '- [既有] 艾琳：酒馆老板娘，记账一丝不苟，嘴硬心软。',
  '- [新增] 莫师傅：钟楼的老匠人，耳背，爱把零件揣在围裙里。',
  '- [新增] 港务司书记：只在清点那天露面的小吏。',
  '### 板块 C：后台实情与客观时钟',
  '**后台完整实情**：' + HIDDEN,
  '**客观推进时钟**：' + CLOCK,
  '### 板块 D：分阶段动态推演',
  '#### Phase 1：雨夜来客',
  '灯塔的新看守冒雨来酒馆打听修钟的人。',
  '#### Phase 2：钟楼的夹层',
  '林渡上钟楼校时，莫师傅守着楼梯不肯让开。',
  '#### Phase 3：清点之日',
  '港务司的人到了，账本的去向摆上桌面。',
  '### 板块 E：收束形态与跨卷钩子库',
  '多元收束：账本归还，或由林渡代为保管。钩子：莫师傅徒弟留下的一只怀表。',
].join('\n');
const OUTLINE_V2 = OUTLINE.replace('#### Phase 1：雨夜来客', '#### Phase 1：渡口改道').replace('#### Phase 2：钟楼的夹层', '#### Phase 2：对岸的钟').replace('\n#### Phase 3：清点之日\n港务司的人到了，账本的去向摆上桌面。', '');
const INDEX = {
  title: '雨季的钟',
  phases: [{ n: 1, title: '雨夜来客' }, { n: 2, title: '钟楼的夹层' }, { n: 3, title: '清点之日' }],
  new_characters: [
    { name: '莫师傅', kind: 'npc', brief: '钟楼的老匠人，耳背', keywords: ['莫师傅', '老莫'] },
    { name: '港务司书记', kind: 'temp_event', brief: '清点那天露面的小吏', keywords: ['书记'] },
  ],
};
const brief = (tag) => [
  '【当前阶段与承接】' + tag + '。{{user}}刚在酒馆坐下，门外有人收伞。',
  '【在场角色状态与情绪动因】艾琳照常擦杯子，心底还挂着旧钟的事，对<user>多看了一眼。',
  '【人物火花与本轮暗压】柜台上的座钟慢了七分钟。',
  '【情绪节奏与交互留白】不要快进到钟楼；把选择留给玩家决定要不要搭话。',
  '【本轮忌口】禁止写「眼底闪过一丝算计」；禁止替玩家做决定。',
].join('\n');
const delivery = (outline, index, firstBrief, note = '') => (note ? `<restructure_note>${note}</restructure_note>\n` : '<self_check>\n1. 通过\n</self_check>\n')
  + `<volume_outline>\n${outline}\n</volume_outline>\n<volume_index>\n${JSON.stringify(index)}\n</volume_index>\n<first_brief>\n${firstBrief}\n</first_brief>`;
const judge = (fields = {}) => JSON.stringify({
  drift_level: 0, reason: '顺着雨夜的节奏走', phase_cursor: 1, state_delta: '新看守进了门，还没开口', facts_add: [], local_patch: '',
  next_brief: brief('下一轮'), volume_completed: false, ...fields,
});
const ENTRY_NPC = '<reader_entry_name>莫师傅</reader_entry_name>\n<reader_content>\n基本信息:\n  姓名: 莫师傅\n  身份: 钟楼的老匠人，守了四十年的钟。\n背景:\n  现状: 每天清晨上钟楼校时，耳背，说话嗓门大。\n性格:\n  核心: 倔，护短，嘴上不饶人。认定的事八匹马拉不回，对徒弟的事绝口不提。\n语言风格:\n  语气: 短句，带旧港的土话，常把「啥」挂在嘴边。\n</reader_content>\n<reader_primary_keywords>\n莫师傅\n老莫\n</reader_primary_keywords>\n<reader_secondary_keywords></reader_secondary_keywords>';
const ENTRY_TEMP = '<reader_entry_name>港务司书记</reader_entry_name>\n<reader_content>\n名称: 港务司书记\n定位: 清点那天带着册子来的小吏，只认条文。\n样子: 灰呢制服，袖口磨得发亮，腋下夹一本硬皮册子。\n言行: 说话先清嗓子，问一句记一笔。\n与主角: 公事公办，对林渡没有成见。\n</reader_content>\n<reader_primary_keywords>\n书记\n</reader_primary_keywords>\n<reader_secondary_keywords></reader_secondary_keywords>';
const ARCHIVE = JSON.stringify({ title: '雨季的钟', summary: '账本的去向摆上了桌面，莫师傅把怀表交给了林渡。', hooks: ['莫师傅徒弟留下的怀表', '港务司的旧册子少了一页'], entries: [{ name: '莫师傅', keep: true, why: '结下了交情' }] });

/* 按提示词的内容分流的脚本化模型：不靠调用顺序，测试里换一种回复只要改对应的那一项。 */
function scriptedModel(replies = {}) {
  const calls = [];
  const table = {
    plan: delivery(OUTLINE, INDEX, brief('Phase 1 · 雨夜')),
    judge: judge(),
    restructure: delivery(OUTLINE_V2, { title: '雨季的钟', phases: [{ n: 1, title: '渡口改道' }, { n: 2, title: '对岸的钟' }], new_characters: [] }, brief('重构后的 Phase 1'), '玩家提前渡河，原定的钟楼冲突不再成立'),
    archive: ARCHIVE,
    entry_npc: ENTRY_NPC,
    entry_temp: ENTRY_TEMP,
    ...replies,
  };
  function classify(prompts) {
    const system = String(prompts[0].content), last = String(prompts.at(-1).content);
    const allUser = prompts.slice(1).map((m) => String(m.content || '')).join('\n');
    if (system.includes('分卷导演 · 场记')) return 'judge';
    if (system.includes('正在给刚刚落幕的这一卷归档')) return 'archive';
    if (system.includes('通用世界书条目编写器')) return last.includes('一次性的龙套') ? 'entry_temp' : 'entry_npc';
    if (allUser.includes('## 结构重构')) return 'restructure';
    if (allUser.includes('## 编纲与交付任务')) return 'plan';
    return 'other';
  }
  async function handler(config) {
    const prompts = plain(config.ordered_prompts);
    const kind = classify(prompts);
    const call = { kind, prompts, system: String(prompts[0].content), last: String(prompts.at(-1).content) };
    calls.push(call);
    let reply = table[kind];
    if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
    if (typeof reply === 'function') reply = await reply(call, calls);
    if (reply instanceof Error) throw reply;
    return reply === undefined ? '（没有脚本化的回复：' + kind + '）' : reply;
  }
  return { calls, table, handler, of: (kind) => calls.filter((call) => call.kind === kind) };
}

const EVENTS = ['GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED',
  'MESSAGE_DELETED', 'MESSAGE_EDITED', 'CHAT_CHANGED', 'WORLDINFO_ENTRIES_LOADED', 'GENERATE_AFTER_DATA', 'CHAT_COMPLETION_SETTINGS_READY',
  'CHAT_COMPLETION_PROMPT_READY', 'GENERATE_AFTER_COMBINE_PROMPTS'];

/* mock 酒馆 + mock 酒馆助手；事件源是真的能发事件的。options: { replies, chat, agentSettings, directorSettings, storage, debounceMs, fetch } */
function makeHost(options = {}) {
  const model = scriptedModel(options.replies);
  const chat = options.chat || [
    { name: '艾琳', is_user: false, mes: '「欢迎回来。」艾琳放下了手里的杯子。' },
    { name: '林渡', is_user: true, mes: '我推开了酒馆的门，把工具箱搁在柜台上。' },
    { name: '艾琳', is_user: false, mes: '雨水顺着门檐落下来，她递来一条干毛巾。' },
  ];
  const worldbooks = { 设定集: [{ uid: 0, name: '旧港', enabled: true, content: '旧港在北岸，雨季很长。', strategy: { type: 'constant', keys: [] }, position: { order: 100 } }] };
  const mounted = { additional: [] };
  const storage = new Map(Object.entries(options.storage || {}).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  const listeners = new Map();
  const eventSource = {
    on(name, handler) { listeners.set(name, [...(listeners.get(name) || []), handler]); },
    makeLast(name, handler) { this.on(name, handler); },
    removeListener(name, handler) { listeners.set(name, (listeners.get(name) || []).filter((fn) => fn !== handler)); },
    async emit(name, ...args) { for (const fn of listeners.get(name) || []) await fn(...args); },
  };
  const metadata = { variables: {} };
  const ctx = {
    chat, characterId: 0, name1: '林渡', name2: '艾琳', chatId: 'chat-1',
    characters: [{ name: '艾琳', avatar: 'ailin.png', description: '旧港酒馆的老板娘。', data: { description: '旧港酒馆的老板娘。', extensions: {} } }],
    chatMetadata: metadata, extensionSettings: {}, powerUserSettings: { persona_description: '走街串巷的修表匠，话不多。' },
    getCurrentChatId: () => ctx.chatId, saveMetadata: async () => {}, saveSettingsDebounced: () => {}, saveChat: async () => {},
    setExtensionPrompt: () => {}, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    eventSource, eventTypes: Object.fromEntries(EVENTS.map((name) => [name, name])),
  };
  const helper = {
    getWorldbookNames: () => Object.keys(worldbooks),
    getGlobalWorldbookNames: () => [],
    getCharWorldbookNames: () => ({ primary: '设定集', additional: mounted.additional.slice() }),
    getChatWorldbookName: () => null,
    getWorldbook: async (name) => plain(worldbooks[name]),
    createWorldbook: async (name) => { worldbooks[name] = []; },
    rebindCharWorldbooks: async (_which, books) => { mounted.additional = books.additional.slice(); },
    updateWorldbookWith: async (name, updater) => { worldbooks[name] = plain(updater(plain(worldbooks[name]))); return plain(worldbooks[name]); },
    createWorldbookEntries: async (name, entries) => {
      const made = entries.map((entry, index) => ({ uid: worldbooks[name].length + index + 10, enabled: true, strategy: { type: 'selective', keys: [] }, position: {}, ...entry }));
      worldbooks[name].push(...made);
      return { new_entries: plain(made) };
    },
    getVariables: () => ({}),
    generateRaw: (config) => model.handler(config),
  };
  const host = {
    SillyTavern: { getContext: () => ctx }, TavernHelper: helper,
    localStorage: { getItem: (key) => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
    console: { log() {}, info() {}, warn() {}, error() {} },
    toastr: { warning: (text) => host.__toasts.push(text) }, __toasts: [],
    document: { querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {} }), body: { appendChild() {} }, head: { appendChild() {} } },
    navigator: { userAgent: 'node-test' },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, CustomEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    fetch: options.fetch || (async () => { throw new Error('离线'); }),
    Function, setTimeout, clearTimeout, AbortController, crypto: globalThis.crypto,
    __READER_III_NO_AUTOBOOT__: true,
  };
  host.window = host;
  host.parent = host;
  /* 只给 Skill 探针用：补上浏览器才有的东西（事件目标、定时器、沙箱 iframe）与额外的宿主函数。不传就和原来一模一样。 */
  if (options.extend) options.extend({ host, ctx, helper, model });
  /*
   * 新角色建档的产品默认是定稿后自动写入（12-04）。大多数用例测的是导演别的部分，建档在后台自己跑会多出模型请求与任务牌，
   * 所以宿主默认钉在「列出来等我点」（带上 wbPolicyV，免得被当成旧版本存下的 preview）；要测产品默认值的用例传 directorSettings: null。
   */
  const directorSettings = options.directorSettings === null ? null : { wbPolicy: 'preview', wbPolicyV: 2, ...(options.directorSettings || {}) };
  if (options.agentSettings || directorSettings) {
    ctx.extensionSettings.reader_iii = { ...(options.agentSettings ? { agent: options.agentSettings } : {}), ...(directorSettings ? { director: directorSettings } : {}) };
  }
  vm.createContext(host);
  vm.runInContext(CODE, host, { filename: 'reader-iii.ext.js' });
  const modules = host.__ReaderIIIModules;
  const createDirector = modules.createDirector;
  modules.createDirector = (env, kit, llm, deps) => createDirector(env, kit, llm, Object.assign({}, deps, { debounceMs: options.debounceMs ?? 5 }));
  modules.bootReaderIII();
  const api = host.ReaderIII;
  const h = {
    host, api, modules, ctx, chat, worldbooks, mounted, storage, model, director: api.director, agent: api.agent, vfs: api.vfs,
    emit: (name, ...args) => eventSource.emit(name, ...args),
    readJson: async (path) => { const text = await api.vfs.readText(path); return text ? JSON.parse(text) : null; },
    dir: () => 'ws:/director/chats/' + core.hashId(JSON.stringify(['card:ailin.png', String(ctx.chatId)])),
    /* 演一个回合：用户发言 → AI 回复 → 酒馆的生成结束事件 → 等后台巡检跑完。judges 是这一回合预期多出来的场记调用数。 */
    async turn(userText, aiText, judges = 1) {
      const before = model.of('judge').length;
      await eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
      chat.push({ name: '林渡', is_user: true, mes: userText });
      chat.push({ name: '艾琳', is_user: false, mes: aiText });
      await eventSource.emit('MESSAGE_RECEIVED', chat.length - 1);
      await eventSource.emit('GENERATION_ENDED', chat.length - 1);
      if (judges > 0) await until(() => model.of('judge').length >= before + judges && !api.director.getStatus().work, '后台巡检');
      else await sleep(40);
    },
    dispose() { try { api.dispose(); } catch { /* ignore */ } },
  };
  return h;
}

/* 开一卷并等它定稿。 */
async function activated(options = {}) {
  const h = makeHost(options);
  await h.director.ready();
  const result = await h.director.activate(options.activate);
  assert.deepEqual(plain(result), { done: true });
  return h;
}

/* 为真 Agent 测试构建带独立 API 原生工具后端、多源变量与多条目世界书的宿主。 */
/* 流式响应：body.getReader() 一段段交出 pieces；遇到 Error 就在那一段抛出（模拟中途断网）。 */
function sseResponse(pieces, signal) {
  const enc = new TextEncoder();
  let index = 0;
  return {
    ok: true, status: 200, headers: { get: () => 'text/event-stream' },
    body: {
      getReader: () => ({
        async read() {
          await sleep(2);
          if (signal && signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          if (index >= pieces.length) return { done: true, value: undefined };
          const piece = pieces[index++];
          if (piece instanceof Error) throw piece;
          return { done: false, value: enc.encode(piece) };
        },
        releaseLock() {},
      }),
    },
    text: async () => { throw new Error('流式响应不该整段读'); },
  };
}
const sseDelta = (delta, finish = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: typeof delta === 'string' ? { content: delta } : delta, finish_reason: finish }] }) + '\n\n';

function makeNativeDirectorHost(options = {}) {
  const backendCalls = [];
  const chat = options.chat || [
    { name: '艾琳', is_user: false, mes: '开场：柜台下压着一枚刻字的旧铜币。' },
    { name: '林渡', is_user: true, mes: '我推开酒馆门。' },
    { name: '艾琳', is_user: false, mes: '她擦着杯子说雨还没停。' },
  ];
  const worldbooks = options.worldbooks || {
    命定之诗: [
      { uid: 0, name: '旧港规矩', enabled: true, content: '旧港宵禁从子时开始。', strategy: { type: 'constant', keys: [] }, position: { order: 100 } },
      { uid: 1, name: '格温', enabled: true, content: '表层：钟表铺学徒。\n' + '日常。'.repeat(120) + '\n中后段隐秘设定：格温其实保管着旧港渡船的备用舵钥匙。', strategy: { type: 'selective', keys: ['格温', '学徒'] }, position: { order: 10 } },
    ],
  };
  const variables = {
    chat: {
      reader_iii_director: { enabled: true },
      reader_iii_agent: { v: 2, turns: [] },
      人物状态: { 格温: { 好感度: 68, 戒心: '低', 携带物: ['备用舵钥匙', '磨损怀表'] } },
      ...(options.chatVars || {}),
    },
    mvu: {
      stat_data: { 天气: '大雨', 资金: { 铜币: 24 } },
      ...(options.mvuVars || {}),
    },
    character: { 初始阵营: '旧港修表行', ...(options.charVars || {}) },
    global: {},
  };
  const preset = { id: 'dir-preset', name: '总导演专用', apiurl: 'https://dir.test/v1', key: 'dir-secret', model: 'director-flagship', source: 'openai' };
  const storage = {
    reader_iii_independent_api_v2: { version: 2, presets: [preset], defaultId: preset.id, routes: {} },
    reader_iii_task_connections_v1: { director: { selected: preset.id, model: 'director-flagship', enabled: true, effort: 'high' } },
    ...(options.storage || {}),
  };

  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/status') || url.endsWith('/models')) {
      return Response.json({ data: [{ id: 'director-flagship', context_length: 128000, supported_reasoning_efforts: ['low', 'high'] }] });
    }
    if (url === '/api/backends/chat-completions/generate' || url.endsWith('/chat/completions')) {
      backendCalls.push({ url, body: plain(body), headers: plain(init.headers) });
      const res = await options.backend(body, backendCalls.length, init.signal);
      /* { sse: [文字段, …, Error] }：按段流式交付，遇到 Error 就在那里断开（模拟断网）。 */
      if (res && Array.isArray(res.sse)) return sseResponse(res.sse, init.signal);
      const status = res && res.status ? res.status : 200;
      const payload = res && res.status ? res.body : res;
      return { ok: status < 400, status, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(payload), json: async () => plain(payload) };
    }
    throw new Error('unexpected fetch: ' + url);
  };

  const h = makeHost({ chat, storage, fetch, agentSettings: options.agentSettings, directorSettings: options.directorSettings });
  /* 有 TextDecoder，网关才会用 body.getReader() 边收边读流式响应；没有 body 的假响应照旧整段读。 */
  h.host.TextDecoder = TextDecoder;
  /* 覆盖世界书与变量读取接口，模拟真实酒馆中的多源变量（MVU + 小白X聊天变量 + 角色卡变量） */
  Object.keys(h.worldbooks).forEach((k) => delete h.worldbooks[k]);
  Object.assign(h.worldbooks, worldbooks);
  h.host.TavernHelper.getCharWorldbookNames = () => ({ primary: Object.keys(worldbooks)[0], additional: [] });
  h.ctx.chatMetadata.variables = variables.chat;
  h.host.TavernHelper.getVariables = (opt) => {
    if (!opt || opt.type === 'chat') return plain(variables.chat);
    if (opt.type === 'character') return plain(variables.character);
    if (opt.type === 'global') return plain(variables.global);
    if (opt.type === 'message') return plain(variables.mvu);
    return {};
  };
  return { ...h, backendCalls, variables };
}

const nativeReply = (message, finish = 'stop') => ({ choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', ...message } }] });
const toolCall = (name, args, id = 'c_' + name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });


export { read, plain, sleep, until, PLANNER_SKILL, PATROL_SKILL, CODE, loadCore, M, core, wbCore, HIDDEN, CLOCK, OUTLINE, OUTLINE_V2, INDEX, brief, delivery, judge, ENTRY_NPC, ENTRY_TEMP, ARCHIVE, scriptedModel, EVENTS, makeHost, activated, sseResponse, sseDelta, makeNativeDirectorHost, nativeReply, toolCall };
