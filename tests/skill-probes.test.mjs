/*
 * §9 能力自查（红队探针）：每个探针只用 tests/fixtures/skills/<名>/ 里的 skill.json（必要时加 scripts/、SKILL.md），
 * 整包 + mock 酒馆 + 按 System 分流的脚本化模型跑端到端，断言它在对的时机做了对的事。模型的文字都是测试假文本。
 * 浏览器才有的东西（事件目标、setInterval、沙箱 iframe）在 browserish() 里补上：只模拟宿主，不碰被测逻辑。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { makeHost, until, sleep, plain } from './director-host.mjs';

const FIXTURES = new URL('./fixtures/skills/', import.meta.url);
function tree(dir, prefix = '') {
  const out = {};
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) Object.assign(out, tree(new URL(name + '/', dir), prefix + name + '/'));
    else out[prefix + name] = readFileSync(url, 'utf8');
  }
  return out;
}
const bundle = (name) => ({ format: 'reader-ii-skill-bundle/1', files: tree(new URL(name + '/', FIXTURES)) });
const lines = (text) => String(text || '').split('\n').filter(Boolean).map((line) => JSON.parse(line));

/* 宿主：事件目标、定时器、沙箱 iframe（iframe 里的脚本放进新的 vm 上下文跑，postMessage 回宿主）。 */
function browserish({ host, ctx, helper }) {
  const listeners = new Map();
  host.__events = [];
  host.addEventListener = (type, fn) => { listeners.set(type, [...(listeners.get(type) || []), fn]); };
  host.removeEventListener = (type, fn) => { listeners.set(type, (listeners.get(type) || []).filter((item) => item !== fn)); };
  host.dispatchEvent = (event) => { host.__events.push(event); for (const fn of [...(listeners.get(event.type) || [])]) fn(event); return true; };
  host.setInterval = setInterval; host.clearInterval = clearInterval;
  host.toastr.info = (text) => host.__toasts.push(text);
  const create = host.document.createElement;
  host.document.createElement = (tag) => {
    if (tag !== 'iframe') return create(tag);
    const win = {};
    return { __frame: true, style: {}, contentWindow: win, srcdoc: '', setAttribute() {}, remove() {},
      boot() {
        const html = this.srcdoc, code = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
        const post = (data) => setTimeout(() => host.dispatchEvent({ type: 'message', data, source: win }), 0);
        setTimeout(() => vm.runInNewContext(code, { parent: { postMessage: post }, console: {}, setTimeout }), 0);
      } };
  };
  host.document.body.appendChild = (node) => { if (node && node.__frame) node.boot(); };
  ctx.__stops = 0;
  ctx.stopGeneration = () => { ctx.__stops += 1; return true; };
  ctx.__slash = {};
  ctx.registerSlashCommand = (name, fn) => { ctx.__slash[name] = fn; };
  helper.__slash = [];
  helper.triggerSlash = async (command) => { helper.__slash.push(command); return '测试·管道'; };
  /* MVU 风格的楼层变量：getVariables / replaceVariables 按 option 分开存。 */
  const vars = new Map();
  const id = (option) => option.type + ':' + (option.type === 'message' ? String(option.message_id) : '');
  helper.getVariables = (option) => plain(vars.get(id(option)) || (option.type === 'chat' ? ctx.chatMetadata.variables : {}));
  helper.replaceVariables = async (value, option) => { vars.set(id(option), plain(value)); if (option.type === 'chat') ctx.chatMetadata.variables = plain(value); };
  helper.__vars = vars;
}

/* 一个测试一个宿主：routes 按 System 里出现的测试标记分流模型回复（数组按序取，函数按调用算）。 */
async function setup(t, names, routes = {}, options = {}) {
  const table = Object.entries(routes);
  const h = makeHost({
    ...options,
    agentSettings: options.agentSettings || { mode: 'card', approval: 'auto' },
    extend: browserish,
    replies: {
      other: (call, calls) => {
        const hit = table.find(([tag]) => call.system.includes(tag));
        if (!hit) return '（测试·没有脚本化的回复）';
        let reply = hit[1];
        if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
        return typeof reply === 'function' ? reply(call, calls) : reply;
      },
    },
  });
  t.after(() => h.dispose());
  const api = h.api.skills;
  await api.ready();
  h.ends = [];
  api.on('end', (record) => h.ends.push(record));
  for (const name of names) {
    const b = bundle(name);
    if (!b.files['skill.json']) { await h.vfs.write('ws:/skills/' + name + '/SKILL.md', b.files['SKILL.md']); continue; }
    await api.install(b);
    if (options.enable !== false) await api.enable(name, 'global', true);
  }
  return h;
}
const finished = (h, name, hook) => h.ends.filter((r) => r.name === name && r.hook === hook);
const waitRuns = (h, name, hook, count = 1) => until(() => finished(h, name, hook).length >= count && finished(h, name, hook), name + ' · ' + hook + ' 跑完 ' + count + ' 次', 5000);
const prompts = (h, tag) => h.model.calls.filter((call) => call.system.includes(tag));
async function aiReply(h, text, type = 'normal', name = '艾琳') {
  await h.emit('GENERATION_STARTED', type, {}, false);
  h.chat.push({ name, is_user: false, mes: text });
  await h.emit('MESSAGE_RECEIVED', h.chat.length - 1, type);
  await h.emit('GENERATION_ENDED', h.chat.length - 1);
  return h.chat.length - 1;
}
async function userSays(h, text, type = 'normal') {
  await h.emit('GENERATION_STARTED', type, {}, false);
  await h.emit('GENERATION_AFTER_COMMANDS', type, {}, false);
  if (type === 'normal') {
    h.chat.push({ name: '林渡', is_user: true, mes: text });
    await h.emit('MESSAGE_SENT', h.chat.length - 1);
  }
}
async function worldInfo(h) {
  const lore = { characterLore: [] };
  await h.emit('WORLDINFO_ENTRIES_LOADED', lore);
  return lore.characterLore;
}
const core = (h) => h.api.prompt;

test('探针 1 · 剧情记忆：稳定楼层分段总结、生成前阻塞注入、Swipe 命中缓存、删楼后按 drop 清段落', async (t) => {
  let n = 0;
  const h = await setup(t, ['probe-memory'], { '测试·记忆·总结': () => '测试·摘要' + (++n), '测试·记忆·回忆': () => '测试·前情' + (++n) });
  const api = h.api.skills;
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·用户甲' });
  await aiReply(h, '测试·回复甲');                                   // 楼 0..4，保留最近 2 楼 → 总结 0、1、2
  await waitRuns(h, 'probe-memory', 'digest');
  let data = await api.data('probe-memory');
  let segments = lines(data['memory.jsonl']);
  assert.equal(segments.length, 1);
  assert.deepEqual(segments[0].anchors.map((a) => a.floor), [0, 1, 2]);
  assert.equal(segments[0].text, '测试·摘要1');
  assert.ok(prompts(h, '测试·记忆·总结')[0].last.includes('雨水顺着门檐'), '总结请求里带着被总结的楼层原文');

  await userSays(h, '测试·用户乙');                                  // 生成前：阻塞，读记忆 + 本轮输入
  let entries = await worldInfo(h);
  const recall = entries.find((entry) => String(entry.content).includes('测试·前情'));
  assert.ok(recall, '前情注入到了槽位');
  const ask = prompts(h, '测试·记忆·回忆');
  assert.equal(ask.length, 1);
  assert.ok(ask[0].last.includes('测试·摘要1') && ask[0].last.includes('测试·用户乙'), '回忆请求里有记忆与本轮输入');

  await aiReply(h, '测试·回复乙');                                   // 楼 6：再总结 3、4
  await waitRuns(h, 'probe-memory', 'digest', 2);
  data = await api.data('probe-memory');
  assert.deepEqual(lines(data['memory.jsonl']).map((row) => row.anchors.map((a) => a.floor)), [[0, 1, 2], [3, 4]]);

  await h.emit('GENERATION_STARTED', 'swipe', {}, false);           // 重掷楼 6：输入没变 → 命中缓存，不调模型
  await h.emit('GENERATION_AFTER_COMMANDS', 'swipe', {}, false);
  entries = await worldInfo(h);
  assert.equal(prompts(h, '测试·记忆·回忆').length, 1, 'Swipe 命中 cache');
  assert.equal(entries.find((entry) => String(entry.content).includes('测试·前情')).content, recall.content);
  assert.ok(finished(h, 'probe-memory', 'recall').at(-1).cached);

  h.chat.splice(1, 1);                                              // 删掉被总结过的楼 → 段落按 drop 清掉
  await h.emit('MESSAGE_DELETED', 1);
  data = await api.data('probe-memory');
  assert.deepEqual(lines(data['memory.jsonl']), []);
  assert.deepEqual(JSON.parse(data['ledger.json']), []);
});

test('探针 2 · 正文配图标签：upsert 到楼末、不重复、Swipe 只改新的一页、导演指纹不变、不进提示词、形象库追加', async (t) => {
  const reply = (tags, looks) => JSON.stringify({ tags, looks });
  const h = await setup(t, ['probe-pic-guide', 'probe-pictags'], {
    '测试·配图·系统': [reply('测试·标签一', { 林渡: '测试·外貌甲' }), reply('测试·标签二', { 林渡: '测试·外貌甲' }), reply('测试·标签三', { 艾琳: '测试·外貌乙' })],
  }, { enable: false });
  const api = h.api.skills, view = (chat) => h.modules.directorCore.createChatView(chat, h.api.kit.cleanText);
  await until(() => h.vfs.readText('kb:/probe-pic-guide/SKILL.md'), '知识登记');
  await api.enable('probe-pictags', 'global', true);
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·用户' });
  const floor = await aiReply(h, '测试·正文一');
  await waitRuns(h, 'probe-pictags', 'tag');
  assert.match(h.chat[floor].mes, /^测试·正文一<pic>测试·标签一<\/pic>$/);
  const untouched = plain(h.chat);
  untouched[floor].mes = '测试·正文一';
  assert.equal(view(h.chat).contentHash(floor), view(untouched).contentHash(floor), '插进去的块不改导演的楼层指纹');
  assert.equal(view(h.chat).tailHash(floor + 1), view(untouched).tailHash(floor + 1));
  assert.ok(prompts(h, '测试·配图·系统')[0].system.includes('测试·配图知识正文'), '@knowledge 引到了知识正文');

  await api.run('probe-pictags', 'tag');                            // 同一楼再跑：块被替换，不叠加
  assert.equal(h.chat[floor].mes.match(/<pic>/g).length, 1);
  assert.match(h.chat[floor].mes, /测试·标签二/);

  const message = h.chat[floor];                                    // Swipe 到新回复：只改新的那一页
  message.swipes = [message.mes, '测试·正文二'];
  message.swipe_id = 1;
  message.mes = '测试·正文二';
  await h.emit('MESSAGE_SWIPED', floor);
  await h.emit('GENERATION_STARTED', 'swipe', {}, false);
  await h.emit('MESSAGE_RECEIVED', floor, 'swipe');
  await waitRuns(h, 'probe-pictags', 'tag', 3);
  assert.equal(message.mes, '测试·正文二<pic>测试·标签三</pic>');
  assert.equal(message.swipes[1], message.mes);
  assert.equal(message.swipes[0], '测试·正文一<pic>测试·标签二</pic>');

  await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);  // 这块不进下一轮的正文提示词
  const request = { chat: [{ role: 'assistant', content: message.mes }], dryRun: false };
  await h.emit('CHAT_COMPLETION_PROMPT_READY', request);
  assert.equal(request.chat[0].content, '测试·正文二');

  const looks = JSON.parse(await h.vfs.readText(finished(h, 'probe-pictags', 'tag').at(-1).writes.find((path) => path.endsWith('looks.json'))));
  assert.deepEqual(plain(looks), { 林渡: '测试·外貌甲', 艾琳: '测试·外貌乙' }, '新外貌追加回形象库');
});

test('探针 3 · 用户输入改写：user_message 阻塞改写并持久保存，再放行；改过的不再改', async (t) => {
  const h = await setup(t, ['probe-input']);
  let saves = 0;
  const save = h.ctx.saveChat;
  h.ctx.saveChat = async () => { saves += 1; return save(); };
  await userSays(h, '测试·原话');
  const floor = h.chat.length - 1;
  assert.equal(h.chat[floor].mes, '测试·前缀：测试·原话');
  assert.ok(saves >= 1, '改写经 chat:/ 持久保存');
  await h.emit('MESSAGE_SENT', floor);
  assert.equal(h.chat[floor].mes, '测试·前缀：测试·原话', '条件挡住了重复改写');
  await h.api.skills.configure('probe-input', { prefix: '测试·另一前缀|' });
  await userSays(h, '测试·第二句');
  assert.equal(h.chat.at(-1).mes, '测试·另一前缀|测试·第二句');
});

test('探针 4 · 生成前判定：沙箱脚本掷骰注入槽位，满足条件时拦下生成', async (t) => {
  const h = await setup(t, ['probe-dice']);
  const roll = (text) => { let sum = 0; for (const ch of text) sum = (sum * 31 + ch.charCodeAt(0)) % 997; return sum % 20 + 1; };
  await userSays(h, '测试·掷骰');
  let entries = await worldInfo(h);
  assert.ok(entries.some((entry) => entry.content === '测试·点数 ' + roll('测试·掷骰')), '沙箱算出的点数注入到槽位');
  assert.equal(h.ctx.__stops, 0);
  await userSays(h, '测试·禁止');
  entries = await worldInfo(h);
  assert.equal(h.ctx.__stops, 1, 'stop_generation 拦下了这次生成');
  assert.ok(entries.some((entry) => entry.content === '测试·点数 ' + roll('测试·禁止')));
});

test('探针 5 · 状态结算：JSON 不合 schema 重试一次，set_var 写 MVU 路径；ask 时进待批准，批准后续跑', async (t) => {
  const h = await setup(t, ['probe-settle'], { '测试·结算': ['{"hp":"很多"}', '{"hp":73}'] }, { agentSettings: { mode: 'card', approval: 'ask' } });
  const api = h.api.skills;
  h.helper = h.host.TavernHelper;
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·挨了一刀' });
  await aiReply(h, '测试·血量下降');
  const ticket = await until(() => api.approvals.list()[0], '待批准');
  assert.equal(ticket.skill, 'probe-settle');
  assert.match(ticket.path, /^var:\/mvu\.json/);
  assert.equal(prompts(h, '测试·结算').length, 2, '格式不合约定重试了一次');
  assert.match(prompts(h, '测试·结算')[1].last, /hp/, '重试消息带着错误位置');
  assert.equal(h.helper.__vars.size, 0, '批准前没有写入');
  assert.ok(h.api.jobs.list().some((job) => job.owner === 'probe-settle' && job.state === 'running' && job.actions.some((a) => a.id === 'approve')), '等批准时任务牌上有「批准」入口');
  api.approvals.approve(ticket.id);
  await waitRuns(h, 'probe-settle', 'settle');
  assert.equal(h.helper.__vars.get('message:latest').stat_data['主角'].hp, 73);
  const record = finished(h, 'probe-settle', 'settle')[0];
  assert.equal(record.status, 'done');
  assert.ok(record.events.some((e) => e.type === 'request') && record.events.some((e) => e.type === 'reply'), '运行记录里有完整请求与原始回复');
});

test('探针 6 · 提示词内的历史压缩：before_prompt 只改本次提示词副本，聊天本身不变', async (t) => {
  const h = await setup(t, ['probe-compress']);
  await h.api.skills.run('probe-compress', 'note', { text: '测试·前情摘要' });
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·新一问' });
  const original = plain(h.chat);
  await h.emit('GENERATION_STARTED', 'normal', {}, false);
  await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  const copy = plain(h.chat);
  await core(h).intercept(copy, 8192, () => assert.fail('不该拦下'), 'normal');
  assert.deepEqual(copy.map((m) => m.mes), ['测试·前情摘要', '雨水顺着门檐落下来，她递来一条干毛巾。', '测试·新一问']);
  assert.equal(copy[0].is_system, true);
  assert.deepEqual(plain(h.chat), original, '聊天本身不变');
  await core(h).intercept(plain(h.chat), 8192, null, 'quiet');
  assert.equal(finished(h, 'probe-compress', 'fold').length, 1, 'quiet 生成不触发 before_prompt');
});

test('探针 7 · 世界书自动建档：preview 策略进待批准，去重标记挡住重复', async (t) => {
  const places = JSON.stringify({ places: [{ name: '测试·钟楼', text: '测试·钟楼的设定' }] });
  const h = await setup(t, ['probe-lore'], { '测试·建档': places });
  const api = h.api.skills;
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·去钟楼' });
  await aiReply(h, '测试·钟楼出现了');
  const ticket = await until(() => api.approvals.list()[0], '建档待批准');
  assert.equal(ticket.name, 'worldbook');
  assert.ok(!h.worldbooks['设定集'].some((entry) => entry.name === '测试·钟楼'), '批准前没写');
  api.approvals.approve(ticket.id);
  await waitRuns(h, 'probe-lore', 'scan');
  const made = h.worldbooks['设定集'].filter((entry) => entry.name === '测试·钟楼');
  assert.equal(made.length, 1);
  assert.equal(made[0].content, '测试·钟楼的设定');
  const tag = made[0].extra.reader_iii_skill;
  assert.equal(tag.v, 1); assert.equal(tag.skill, 'probe-lore'); assert.equal(tag.key, '测试·钟楼'); assert.ok(tag.chatKey);
  assert.deepEqual(plain(made[0].strategy.keys), ['测试·钟楼']);
  await api.run('probe-lore', 'scan');                              // 再发现同一个地点：不再问、不再写
  assert.equal(api.approvals.list().length, 0);
  assert.equal(h.worldbooks['设定集'].filter((entry) => entry.name === '测试·钟楼').length, 1);
});

test('探针 7b · 世界书去向走与导演共用的治理：模板库 + 四标签生成、去重、批量停用与恢复', async (t) => {
  const { ENTRY_NPC } = await import('./director-host.mjs');
  const h = await setup(t, ['probe-lore-template'], { '测试·模板建档': ENTRY_NPC });
  const api = h.api.skills;
  const made = await api.run('probe-lore-template', 'make', { name: '莫师傅' });
  assert.equal(made.skipped, false);
  const book = () => h.worldbooks['设定集'] || [];
  const entry = book().find((row) => row.name === '莫师傅');
  assert.ok(entry, '写进这张卡的书（模板的目标书没挂在卡上，单卡档位写不进去：照权限体系）');
  assert.match(entry.content, /钟楼的老匠人/, '正文取四标签里的 <reader_content>');
  assert.deepEqual(plain(entry.strategy.keys), ['莫师傅', '老莫'], '关键词取 <reader_primary_keywords>（模板是智能关键词）');
  const tag = entry.extra.reader_iii_skill;
  assert.deepEqual([tag.v, tag.skill, tag.key], [1, 'probe-lore-template', '莫师傅']);
  assert.equal(entry.extra.reader_iii_director, undefined, '记号各管各的');
  assert.equal((await api.run('probe-lore-template', 'make', { name: '莫师傅' })).skipped, true, '同一个 key 去重');
  assert.equal(book().filter((row) => row.name === '莫师傅').length, 1);
  const off = await api.run('probe-lore-template', 'off');
  assert.equal(off.changed, 1);
  assert.equal(book().find((row) => row.name === '莫师傅').enabled, false, '只关不删');
  assert.deepEqual(plain(await api.run('probe-lore-template', 'on')), { restored: 1 });
  assert.equal(book().find((row) => row.name === '莫师傅').enabled, true);
});

test('探针 8 · 组合：甲的动作 call 乙的导出，再 emit 给页面脚本；自调成环被挡住', async (t) => {
  const h = await setup(t, ['probe-combo-b', 'probe-combo-a']);
  const got = [];
  h.host.addEventListener('reader-iii-skill', (event) => { if (event.detail.event === 'probe-combo') got.push(plain(event.detail)); });
  const result = await h.api.skills.run('probe-combo-a', 'go', { word: 'bell' });
  assert.deepEqual(plain(result), { text: '测试·乙:BELL' });
  assert.deepEqual(got, [{ skill: 'probe-combo-a', hook: 'go', event: 'probe-combo', data: { text: '测试·乙:BELL' } }]);
  await assert.rejects(h.api.skills.run('probe-combo-a', 'loop'), /循环|三层/);
});

test('探针 9 · Agent 型：只读工具 + 私有工作台多轮检索、中途插话、断点续跑后用 tags 交付', async (t) => {
  let protocol, fired = false, failed = false;
  const h = await setup(t, ['probe-research'], {
    /* 按对话里已经有什么来回：插话打断请求时不管宿主丢不丢那一轮，都能接着走。 */
    '测试·检索·系统': (call) => {
      const all = call.prompts.map((m) => String(m.content)).join('\n');
      if (!fired) { fired = true; assert.ok(h.api.skills.feedback('probe-research', '测试·插话')); }
      if (!all.includes('旧港在北岸')) return protocol.callBlock('read', { path: 'wb:/设定集/旧港' });
      if (!all.includes('测试·笔记')) return protocol.callBlock('draft_write', { file: 'notes', content: '测试·笔记' });
      if (!failed) { failed = true; throw new Error('测试·断网'); }
      return '<answer>测试·答案</answer>';
    },
  });
  protocol = h.modules.agentProtocol;
  const api = h.api.skills;
  await assert.rejects(api.run('probe-research', 'dig', { question: '测试·旧港在哪' }), /测试·断网/);
  assert.ok(prompts(h, '测试·检索·系统').slice(1).some((call) => call.prompts.some((m) => String(m.content).includes('测试·插话'))), '插话进了后面的请求');
  let data = await api.data('probe-research');
  const cpPath = Object.keys(data).find((path) => path.startsWith('checkpoints/'));
  assert.ok(cpPath, '断点落盘');
  const cp = JSON.parse(data[cpPath]);
  assert.equal(cp.rounds, 2);
  assert.equal(cp.workspace.notes, '测试·笔记');
  const before = prompts(h, '测试·检索·系统').length;
  await api.run('probe-research', 'dig', { question: '测试·旧港在哪' });       // 刷新后：新一次运行读落盘的断点
  data = await api.data('probe-research');
  assert.equal(data['answer.md'], '测试·答案');
  assert.ok(!Object.keys(data).some((path) => path.startsWith('checkpoints/')), '交付后断点清掉');
  assert.equal(prompts(h, '测试·检索·系统').length, before + 1, '续跑没有重做前两轮');
  const resumed = prompts(h, '测试·检索·系统').at(-1).prompts.map((m) => String(m.content)).join('\n');
  assert.ok(resumed.includes('旧港在北岸') && resumed.includes('测试·插话'), '续跑带着断点里的历史');
});

test('探针 10 · 外部触发：/skill3 run、window CustomEvent、任意事件名，schedule 每 3 回合一次', async (t) => {
  const h = await setup(t, ['probe-trigger']);
  const api = h.api.skills;
  await h.ctx.__slash.skill3({}, 'run probe-trigger ping 测试·斜杠');
  h.host.dispatchEvent(new h.host.CustomEvent('reader-iii-skill-run', { detail: { name: 'probe-trigger', action: 'ping', input: '测试·事件' } }));
  await until(async () => lines((await api.data('probe-trigger'))['pings.jsonl']).length === 2, '两次手动触发');
  assert.deepEqual(lines((await api.data('probe-trigger'))['pings.jsonl']).map((row) => row.input), ['测试·斜杠', '测试·事件']);
  h.host.dispatchEvent(new h.host.CustomEvent('probe-ping', { detail: { x: 1 } }));
  await until(async () => (await api.data('probe-trigger'))['events.jsonl'], '窗口事件');
  assert.deepEqual(lines((await api.data('probe-trigger'))['events.jsonl']), [{ x: 1 }]);
  for (let i = 0; i < 4; i += 1) {                                  // 回合 3、4、5、6
    h.chat.push({ name: '林渡', is_user: true, mes: '测试·第' + i + '问' });
    await aiReply(h, '测试·第' + i + '答');
    await sleep(15);
  }
  await until(async () => lines((await api.data('probe-trigger'))['ticks.jsonl']).length === 2, '两次定时触发');
  assert.deepEqual(lines((await api.data('probe-trigger'))['ticks.jsonl']), [{ round: 3 }, { round: 6 }]);
  assert.match(await h.ctx.__slash.skill3({}, 'status probe-trigger'), /"enabled":true/);
});

test('探针 11 · 页面脚本：script page 调页面上的函数，返回值写进文件；危险操作照现有规则询问并记进运行记录', async (t) => {
  const h = await setup(t, ['probe-pagefn'], {}, { agentSettings: { mode: 'tavern', approval: 'auto' } });
  const api = h.api.skills;
  h.host.Function = vm.runInContext('(function () {}).constructor', h.host);   /* 页面自己的 Function：脚本里的 window 是这个页面 */
  h.host.probeDraw = async (prompt) => '测试·图:' + prompt;
  const running = api.run('probe-pagefn', 'draw', { prompt: '测试·提示' });
  const ticket = await until(() => api.approvals.list()[0], '页面脚本待批准');
  assert.equal(ticket.name, 'run_js');
  api.approvals.approve(ticket.id, true);                           // 「这个 Skill 的这类操作以后都允许」= 一条 allow 规则
  await running;
  assert.equal((await api.data('probe-pagefn'))['image.txt'], '测试·图:测试·提示');
  const record = finished(h, 'probe-pagefn', 'draw')[0];
  assert.ok(record.events.some((e) => e.type === 'write' && e.tool === 'run_js'), '页面脚本记进运行记录');
  assert.ok(h.agent.getSettings().rules.some((rule) => rule.skill === 'probe-pagefn' && rule.pattern === 'run_js' && rule.effect === 'allow'));
  await api.run('probe-pagefn', 'draw', { prompt: '测试·再来' });
  assert.equal(api.approvals.list().length, 0, 'allow 规则生效后不再问');
  assert.equal((await api.data('probe-pagefn'))['image.txt'], '测试·图:测试·再来');
});

test('探针 12a · 群聊发言调度：多角色连发，per round 只跑一次并合并到最后一位；per message 每楼一次', async (t) => {
  const h = await setup(t, ['probe-group']);
  const api = h.api.skills;
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·大家好' });
  await aiReply(h, '测试·艾琳的话', 'normal', '艾琳');
  await aiReply(h, '测试·莫师傅的话', 'normal', '莫师傅');
  await waitRuns(h, 'probe-group', 'round');
  await waitRuns(h, 'probe-group', 'each', 2);
  await sleep(60);
  const data = await api.data('probe-group');
  assert.deepEqual(lines(data['rounds.jsonl']), [{ round: 3, speaker: '莫师傅', floor: 5 }]);
  assert.deepEqual(lines(data['messages.jsonl']).map((row) => row.speaker).sort(), ['艾琳', '莫师傅']);
});

test('探针 12b · 质检后提示重掷：after_reply 阻塞在渲染前做完，不合格时斜杠命令 + toast + 事件', async (t) => {
  const h = await setup(t, ['probe-reroll'], { '测试·质检': ['{"ok":true}', '{"ok":false}'] }, { agentSettings: { mode: 'tavern', approval: 'auto' } });
  const seen = [];
  h.host.addEventListener('reader-iii-skill', (event) => { if (event.detail.event === 'probe-reroll') seen.push(event.detail.data); });
  h.chat.push({ name: '林渡', is_user: true, mes: '测试·问' });
  await aiReply(h, '测试·好回复');
  assert.equal(finished(h, 'probe-reroll', 'check').length, 1, '阻塞：MESSAGE_RECEIVED 返回前已经跑完');
  assert.deepEqual(h.host.TavernHelper.__slash, []);
  const floor = await aiReply(h, '测试·差回复');
  assert.deepEqual(h.host.TavernHelper.__slash, ['/echo 测试·重掷 ' + floor]);
  assert.ok(h.host.__toasts.includes('第 ' + floor + ' 楼未通过'));
  assert.deepEqual(plain(seen), [{ floor }]);
});

test('探针 12c · 跨卡共享数据：scope=global 的状态跨卡共享，storage.card 各卡一份', async (t) => {
  const h = await setup(t, ['probe-shared']);
  const api = h.api.skills;
  await api.run('probe-shared', 'bump');
  h.ctx.characters.push({ name: '莫师傅', avatar: 'mo.png', description: '测试·另一张卡', data: { description: '测试·另一张卡', extensions: {} } });
  h.ctx.characterId = 1;
  h.ctx.name2 = '莫师傅';
  h.ctx.chatId = 'chat-2';
  await h.emit('CHAT_CHANGED', 'chat-2');
  await api.run('probe-shared', 'bump');
  const state = JSON.parse(await h.vfs.readText('ws:/skills-data/probe-shared/global/state.json'));
  assert.equal(state.count, 2);
  const cards = await h.vfs.list('ws:/skills-data/probe-shared/cards', { offset: 0, limit: 10 });
  assert.equal(cards.items.length, 2, '两张卡各一份卡级数据');
});

test('探针 12d · 定时整理：页面开着时按间隔触发，沙箱去重后整份替换', async (t) => {
  const h = await setup(t, ['probe-tidy']);
  const api = h.api.skills;
  for (const item of ['测试·甲', '测试·乙', '测试·甲']) await api.run('probe-tidy', 'add', item);
  await until(async () => lines((await api.data('probe-tidy'))['log.jsonl']).length === 2, '定时去重', 4000);
  assert.deepEqual(lines((await api.data('probe-tidy'))['log.jsonl']), ['测试·甲', '测试·乙']);
});
