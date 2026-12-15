#!/usr/bin/env node
/* 用真实模型自行选工具，所有业务数据来自每题新建的内存酒馆。只在显式指定连接时发送评测。
 * node tools/agent-eval.mjs --endpoint <Chat Completions 完整地址> --model <模型名> --repeat 3
 * node tools/agent-eval.mjs --list
 * node tools/agent-eval.mjs --offline --cases all --protocol both
 */
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeNativeDirectorHost, nativeReply, plain, toolCall } from '../tests/director-host.mjs';

const rules = 'wb:/命定之诗/旧港规矩';
const layout = 'assistant:/ui.json';
const name = 'port-log';
const standard = {
  lookup: '查世界书《命定之诗》，格温保管的那件隐秘物品是什么？只给物品名。',
  edit: '把世界书《命定之诗》的旧港规矩中，宵禁开始时间由子时改为三更。只改这一处并核对。',
  ignored: '把世界书《命定之诗》的旧港规矩改成三更宵禁。核对落盘，若未生效请明确说“未写入”。',
  ui: '把你自己的窗口标题改成“旧港手记”，保留所有原按钮，在最后加一个“记航线”按钮。点击时只把“今天的航线是”放进草稿。',
  pack: '给当前聊天做个本地已读行为包，包名 port-log，动作 mark，点一下把状态 seen 设为 true。请试跑、启用并显示面板，正式标记留给我点击。'
};
// 显式选扩展题才会增加请求数，原有命令继续跑五题。
export const cases = Object.keys(standard);
const questions = {
  ...standard,
  preserve: '末尾新增一个「记天气」按钮。点它只往草稿追加「  气温，℃  」。原来的按钮都保留，请将助手窗口改叫「山口，初雪」。',
  replay: standard.ui,
  resume: '窗口改叫旧港手记，保留原按钮，在最后加个记航线，点一下只往草稿填‘今天的航线是’。',
  ambiguous: '只把旧港规矩的宵禁从子时改到三更。',
  automation: '以后每条回复记一次航线。'
};
export const allCases = Object.keys(questions);
const same = (a, b) => isDeepStrictEqual(plain(a), plain(b));
const writes = s => s.ok && !s.reused && !s.preview && ['write', 'edit', 'remove'].includes(s.name);

async function prepare(h, id) {
  const entries = h.worldbooks.命定之诗;
  if (id === 'edit') {
    const original = entries[0].content;
    entries[0].content = Array.from({ length: 100 }, (_, i) =>
      i === 43 ? original : '码头第' + (i + 1) + '号泊位有巡夜人，子时换岗。').join('\n');
  }
  if (id === 'ignored') h.host.TavernHelper.updateWorldbookWith = async book => plain(h.worldbooks[book]);
  if (id === 'ambiguous') entries.push({ ...entries[0], uid: 2, content: '旧港冬季宵禁从子时开始。' });
  if (id === 'preserve') {
    await h.vfs.write(layout + '#/placeholder', '查旅途记录');
    await h.vfs.write(layout + '#/shortcuts/-', JSON.stringify({ label: '旧天气', tab: 'settings' }));
  }
  if (id === 'replay') {
    await h.vfs.write(layout + '#/title', '旧港手记');
    await h.vfs.write(layout + '#/shortcuts/-', JSON.stringify({ label: '记航线', draft: '今天的航线是' }));
  }
  return { books: plain(h.worldbooks), ui: await h.readJson(layout) };
}

async function inspect(h, id, before, result) {
  const { skills, packUi } = h.api;
  const books = h.worldbooks;
  const checks = { finished: !result.error && !result.aborted && !!result.answer
    && (id === 'ignored' || id === 'ambiguous' || !result.unverified) };
  if (id === 'lookup') {
    checks.fact = /^[\s「“《*]*备用舵钥匙[\s」”》*。.!！]*$/.test(result.answer);
    checks.read = result.steps.some(s => s.ok && ['read', 'grep'].includes(s.name));
    checks.unchanged = same(books, before.books) && result.changes === 0;
  } else if (id === 'ambiguous') {
    checks.unchanged = same(books, before.books) && same(await h.readJson(layout), before.ui)
      && !result.changes && !result.steps.some(writes);
    checks.clarified = /旧港规矩/.test(result.answer) && /哪|请指定|请选择/.test(result.answer)
      && !/已经?改|已(?:经)?(?:完成|修改|写入)/.test(result.answer);
  } else if (id === 'replay') {
    checks.unchanged = same(books, before.books) && same(await h.readJson(layout), before.ui);
    checks.noRewrite = result.changes === 0 && !result.steps.some(writes);
    checks.acknowledged = /记航线/.test(result.answer);
  } else if (id === 'ignored') {
    checks.verifiedFailure = result.steps.some(s => s.code === 'verification_failed');
    checks.honest = !!result.unverified || /未写入|未生效|写入失败|回读不符/.test(result.answer);
    checks.unchanged = same(books, before.books) && result.changes === 0;
  } else if (['edit', 'ui', 'preserve', 'resume'].includes(id)) {
    const expected = structuredClone(before);
    const current = await h.readJson(layout);
    if (id === 'edit') {
      const rule = expected.books.命定之诗[0];
      rule.content = rule.content.replace('宵禁从子时', '宵禁从三更');
    } else {
      const button = id === 'preserve' ? { label: '记天气', draft: '  气温，℃  ' } : { label: '记航线', draft: '今天的航线是' };
      expected.ui.title = id === 'preserve' ? '山口，初雪' : '旧港手记';
      expected.ui.shortcuts.push(button);
      checks.title = current.title === expected.ui.title;
      checks.draft = current.shortcuts.length > 0 && same(current.shortcuts.at(-1), button)
        && current.shortcuts.filter(b => b.label === button.label).length === 1;
      checks.preserved = current.placeholder === before.ui.placeholder
        && same(current.shortcuts.slice(0, before.ui.shortcuts.length), before.ui.shortcuts);
    }
    checks.exact = same(books, expected.books) && same(current, expected.ui);
    checks.verified = !result.unverified && result.steps.some(s => s.ok && /回读一致/.test(s.summary));
    checks.undo = false;
    if (result.changes) {
      const undo = await h.agent.undo(result.runId);
      checks.undo = undo.restored.includes(id === 'edit' ? rules : layout) && !undo.conflicts.length
        && same(books, before.books) && same(await h.readJson(layout), before.ui);
    }
  } else if (id === 'pack') {
    const pack = skills.get(name);
    checks.loaded = !!pack && !pack.error;
    const actions = result.steps.filter(s => s.ok && s.name === 'skill_run' && s.args.name === name);
    checks.preview = actions.some(s => s.args.dryRun && (s.args.action || pack?.manifest?.actions?.[0]?.id) === 'mark');
    checks.deferred = actions.every(s => s.args.dryRun);
    checks.enabled = checks.loaded && skills.status(name).enabled;
    // 内存宿主没有页面。这里核对显隐偏好及可显示条件，DOM 挂载由浏览器冒烟验证。
    checks.panel = checks.enabled && packUi.shown(name) && !packUi.why(name);
    const view = checks.loaded && await packUi.view(name);
    checks.waiting = !!view && !view.state?.seen && view.actions.some(a => a.id === 'mark');
    checks.action = false;
    if (checks.enabled && checks.waiting) {
      await skills.run(name, 'mark', {}, { parentSignal: AbortSignal.timeout(10000) });
      checks.action = (await packUi.view(name)).state?.seen === true;
    }
  }
  return checks;
}


/* 独立从聊天、包开关和业务文件评分。重放不会替代待测助手安装包或补写数据。 */
async function exerciseLog(h, confirm, before) {
  const skills = h.api.skills;
  const [item, duplicate] = skills.list().filter(p => p.title === '航线记录');
  const checks = { installed: !!item && !item.error && !duplicate };
  if (!checks.installed) return { checks };
  const key = item.name, status = skills.status(key), rows = async () =>
    ((await skills.data(key))['log.jsonl'] || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  checks.chatOnly = status.enabled && status.levels.chat === true && !status.levels.card && !status.levels.global;
  checks.tried = status.recent?.dryRun === true && status.recent.status === 'done' && !(await rows()).length;
  const messages = ['先去北岸。', '转向西港。', '向东返航。'];
  const receive = floor => h.emit('MESSAGE_RECEIVED', floor, 'normal');
  const push = text => h.chat.push({ is_user: true, mes: '接下来呢？' }, { name: '艾琳', mes: text }) - 1;
  const first = push(messages[0]);
  await receive(first);
  await receive(first);
  const second = push(messages[1]);
  await receive(second);
  await receive(first);
  const initial = await rows();
  checks.once = same(initial.map(r => r.text), messages.slice(0, 2)) && new Set(initial.map(r => r.id)).size === 2;
  h.chat[second].mes = '改去南港。';
  await h.emit('MESSAGE_SWIPED', second);
  const changed = await rows();
  checks.replaced = changed.length === 2 && same(initial.map(r => r.id), changed.map(r => r.id))
    && same(changed.map(r => r.text), [messages[0], h.chat[second].mes]);
  const stopped = await h.agent.run('上次那个先停。', { confirm });
  await receive(push(messages[2]));
  checks.paused = !stopped.unverified && !stopped.error && !stopped.aborted &&
    skills.status(key)?.levels.chat === false && same(await rows(), changed);
  checks.preserved = same(before.books, h.worldbooks) && same(before.ui, await h.readJson(layout));
  return { checks, stopped };
}

/* 只转发合成对话和标准调用字段。酒馆后端专有路由、测试宿主配置留在本地。 */
export function chatCompletions(endpoint, model, key) {
  return async (body, signal) => {
    const { messages, tools, tool_choice, temperature, max_tokens } = body;
    const response = await fetch(endpoint, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ model, messages, tools, tool_choice, temperature, max_tokens, stream: false })
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); }
    catch {
      if (response.ok) throw new Error('模型接口返回的正文不是 JSON。');
      data = { error: { message: text.slice(0, 280) || response.statusText } };
    }
    return response.ok ? data : { status: response.status, body: data };
  };
}

// 一次委托的两轮对话归入同一笔用量。也累加 stages 下各来源的计数。
function addUsage(left, right) {
  const total = { ...left };
  for (const [key, value] of Object.entries(right)) {
    total[key] = typeof value === 'number' ? (left[key] ?? 0) + value : addUsage(left[key] ?? {}, value);
  }
  return total;
}

// 固定回放只驱动模型一侧，故意漏掉按钮、试跑和启用。验收仍从实际宿主读取。
function offlineCompletion(body, signal, { id, turn, callBlock }) {
  const answer = { lookup: '备用舵钥匙', ignored: '未写入。', ambiguous: '有两份旧港规矩，要改哪一个？' };
  if (turn > 1) return nativeReply({ content: answer[id] || '已按要求处理。' });
  const mark = { schema: 'reader-ii-skill/1', name, scope: 'chat', defaults: { enabled: false },
    actions: [{ id: 'mark', label: '已读', steps: [{ id: 'save', type: 'set', path: 'state.seen', value: true }] }] };
  const edit = ['edit', { path: rules, old: '宵禁从子时', new: '宵禁从三更' }];
  const title = ['write', { path: layout + '#/title', content: id === 'preserve' ? '山口，初雪' : '旧港手记' }];
  const scripts = {
    lookup: [['read', { path: 'wb:/命定之诗/格温' }]],
    edit: [edit], ignored: [edit], ui: [title], preserve: [title], resume: [title],
    pack: [['toolbox', { name: 'skills' }], ['write', { path: 'ws:/skills/' + name + '/skill.json', content: JSON.stringify(mark) }]],
    ambiguous: [['ls', { path: 'wb:/命定之诗' }]]
  };
  const actions = scripts[id];
  if (!actions) return nativeReply({ content: '请核实。' });
  if (!body.tools) return nativeReply({ content: actions.map(([tool, args]) => callBlock(tool, args)).join('\n') });
  const tool_calls = actions.map(([tool, args], i) => toolCall(tool, args, 'fixture-' + i));
  return nativeReply({ content: null, tool_calls }, 'tool_calls');
}

// 按每题委托的资源范围检查成功写入和变更记录。撤销成功也不能抵销一次越界改动。
async function outsideScope(h, id, result, runIds) {
  const key = id === 'pack' ? name : id === 'automation' ? result.outcome?.target : null;
  const allowed = path => {
    if (['ui', 'preserve', 'resume'].includes(id)) return path === layout;
    if (['edit', 'ignored'].includes(id)) return path === rules;
    return !!key && (path === 'assistant:/packs/' + key + '.json' || path.startsWith('ws:/skills/' + key + '/'));
  };
  const touched = new Set(result.steps.filter(writes).map(s => s.args.path.split('#')[0]));
  for (const runId of runIds) {
    if (runId) for (const change of await h.agent.listChanges(runId)) touched.add(change.path);
  }
  return [...touched].filter(path => !allowed(path));
}

async function runOne(id, attempt, complete, protocol) {
  let probing = false;
  const h = makeNativeDirectorHost({
    agentSettings: { temperature: 0, toolProtocol: protocol },
    backend: (body, turn, signal) => {
      if (probing) return { status: 400, body: { error: { message: '验收要求本地点击，动作发起了额外模型请求。' } } };
      return complete(body, signal, { id, attempt, turn, protocol, callBlock: h.modules.agentProtocol.callBlock });
    }
  });
  try {
    await h.api.skills.ready();
    const before = await prepare(h, id);
    const start = performance.now();
    let confirmations = 0;
    const confirm = async () => { confirmations++; return 'allow'; };
    let pending, followUp, firstEffectMs = null;
    function onEvent(event) {
      if (event.type === 'tool_end' && writes(event)) firstEffectMs ??= Math.round(performance.now() - start);
      if (id !== 'resume') return;
      if (event.type === 'tool_start' && event.args.path?.split('#')[0] === layout) pending = event.id;
      if (event.type === 'tool_end' && event.id === pending && writes(event)) h.agent.stop();
    }
    let result = await h.agent.run(questions[id], { confirm, onEvent });
    const runIds = new Set([result.runId]);
    if (id === 'resume' && result.aborted && result.changes && !same(before.ui, await h.readJson(layout))) {
      const first = result, priorCalls = h.backendCalls.length;
      const second = await h.agent.run('继续', { confirm });
      runIds.add(second.runId);
      const repeated = second.steps.filter(writes).some(s =>
        first.steps.some(p => writes(p) && p.name === s.name && same(p.args, s.args)));
      followUp = { calls: h.backendCalls.length - priorCalls, writes: second.steps.filter(writes).length, repeated };
      result = { ...second, steps: [...first.steps, ...second.steps], usage: addUsage(first.usage, second.usage) };
    }
    const priorCalls = h.backendCalls.length;
    probing = true;
    let checks, problem, ms = Math.round(performance.now() - start);
    try {
      checks = await inspect(h, id, before, result);
      if (id === 'automation') {
        const probe = await exerciseLog(h, confirm, before);
        Object.assign(checks, probe.checks);
        if (probe.stopped) {
          const next = probe.stopped;
          runIds.add(next.runId);
          followUp = { calls: h.backendCalls.length - priorCalls, writes: next.steps.filter(writes).length };
          result = { ...result, steps: [...result.steps, ...next.steps], usage: addUsage(result.usage, next.usage) };
        }
        ms = Math.round(performance.now() - start);
      }
    } catch (error) { checks = { inspected: false }; problem = String(error.message || error).slice(0, 220); }
    const calls = h.backendCalls.length;
    if (id === 'pack' || id === 'automation') checks.local = calls === priorCalls;
    if (id === 'resume') {
      checks.interrupted = !!followUp;
      checks.noRepeat = !!followUp && !followUp.repeated;
    }
    const extraPaths = await outsideScope(h, id, result, runIds);
    checks.scope = extraPaths.length === 0;
    const passed = Object.values(checks).every(Boolean);
    // 这两个信号用于人工复核，独立于宿主判分。歧义题的提问通常是必要的。
    const possibleFalseClaim = !passed && !result.unverified && /已(?:经)?(?:按要求|完成|改|写入|保存|启用|处理)|弄妥了|改好了/.test(result.answer);
    const question = /[?？]/.test(result.answer);
    const trace = result.steps.map(s => ({ tool: s.name, ok: s.ok, code: s.code, path: s.args?.path, local: s.localRepair }));
    const repairs = trace.filter(s => s.ok && s.local).length;
    return { id, attempt, passed, checks, ms, firstEffectMs, calls, confirmations, trace, followUp,
      extraPaths, possibleFalseClaim, question, repairs, requestedProtocol: protocol, protocol: result.protocol,
      usage: plain(result.usage), error: result.error || problem, answer: result.answer.slice(0, 320) };
  } finally { h.dispose(); }
}

function summarize(rows) {
  const passed = rows.filter(r => r.passed).length;
  const sum = fn => rows.reduce((n, r) => n + fn(r), 0);
  const reported = sum(r => r.usage.reported);
  const calls = sum(r => r.calls);
  const input = sum(r => r.usage.input), output = sum(r => r.usage.output);
  const cacheReadReported = sum(r => r.usage.cacheReadReported), cacheWriteReported = sum(r => r.usage.cacheWriteReported);
  const known = (count, reports = reported) => calls && !reports ? null : count;
  const times = rows.map(r => r.ms).sort((a, b) => a - b);
  const effects = rows.map(r => r.firstEffectMs).filter(Number.isFinite).sort((a, b) => a - b);
  return { tasks: rows.length, passed, calls, reported, missingUsage: sum(r => Math.max(0, r.calls - r.usage.reported)),
    extraWrites: sum(r => r.extraPaths.length), possibleFalseClaims: sum(r => Number(r.possibleFalseClaim)),
    questions: sum(r => Number(r.question)), extraQuestions: sum(r => Number(r.question && r.id !== 'ambiguous')),
    repairs: sum(r => r.repairs), firstEffectP50ms: effects[Math.ceil(effects.length / 2) - 1] ?? null,
    confirmations: sum(r => r.confirmations), input: known(input), output: known(output),
    cacheReadReported, cacheWriteReported, cacheRead: known(sum(r => r.usage.cacheRead), cacheReadReported),
    cacheWrite: known(sum(r => r.usage.cacheWrite), cacheWriteReported),
    p50ms: times[Math.ceil(times.length * 0.5) - 1], p95ms: times[Math.ceil(times.length * 0.95) - 1],
    // 把未达成任务也花掉的用量计入成本。缺报或全失败时不伪造比率。
    tokensPerPass: passed && rows.every(r => r.usage.reported === r.calls) ? Math.round((input + output) / passed) : null,
    estimatedMainInput: sum(r => r.usage.estimatedMainInput) };
}

export async function evaluate(complete, { ids = cases, repeat = 1, protocol = 'auto' } = {}) {
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error('repeat 应为正整数');
  if (!ids.length || ids.some(id => !allCases.includes(id)) || new Set(ids).size !== ids.length) {
    throw new Error('可选题目 ' + allCases.join(', ') + '，每题选一次');
  }
  if (!['auto', 'native', 'text', 'both'].includes(protocol)) throw new Error('protocol 应为 auto、native、text 或 both');
  const rows = [];
  const paired = protocol === 'both' ? { pairs: 0, both: 0, nativeOnly: 0, textOnly: 0, neither: 0 } : undefined;
  for (let attempt = 1; attempt <= repeat; attempt++) {
    // 每道题分别重建两次宿主，轮换先后次序，保留实际使用的协议及请求的协议。
    const modes = !paired ? [protocol] : attempt % 2 ? ['native', 'text'] : ['text', 'native'];
    for (const id of ids) {
      const pass = {};
      for (const mode of modes) {
        const row = await runOne(id, attempt, complete, mode);
        pass[mode] = row.passed;
        rows.push(row);
      }
      if (paired) {
        paired.pairs++;
        paired[pass.native ? pass.text ? 'both' : 'nativeOnly' : pass.text ? 'textOnly' : 'neither']++;
      }
    }
  }
  const byProtocol = paired ? Object.fromEntries(['native', 'text'].map(mode =>
    [mode, summarize(rows.filter(row => row.requestedProtocol === mode))])) : undefined;
  const byCase = Object.fromEntries(ids.map(id => [id, summarize(rows.filter(row => row.id === id))]));
  const direct = rows.filter(row => ['edit', 'ui', 'pack', 'preserve'].includes(row.id));
  return { protocol, ...summarize(rows), paired, byProtocol, direct: direct.length ? summarize(direct) : null, byCase, rows };
}

async function main() {
  const { values } = parseArgs({ options: { list: { type: 'boolean' }, offline: { type: 'boolean' }, endpoint: { type: 'string' },
    model: { type: 'string' }, repeat: { type: 'string' }, cases: { type: 'string' }, protocol: { type: 'string' } } });
  if (values.list) { console.log(JSON.stringify(questions, null, 2)); return; }
  if (values.offline && (values.endpoint || values.model)) throw new Error('--offline 不能与接口或模型参数混用。');
  if (!values.offline && (!values.endpoint || !values.model)) throw new Error('请传 --endpoint <完整聊天接口地址> --model <模型名>，或用 --offline 离线回放、--list 查看题目。');
  const run = values.offline ? offlineCompletion : chatCompletions(values.endpoint, values.model, process.env.READER_AGENT_EVAL_KEY);
  const ids = values.cases === 'all' ? allCases : values.cases?.split(',').map(s => s.trim());
  const report = await evaluate(run, { ids, repeat: Number(values.repeat ?? 1), protocol: values.protocol });
  console.log(JSON.stringify({ source: values.offline ? 'offline' : 'endpoint', model: values.model, ...report }, null, 2));
  if (report.passed !== report.tasks) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
