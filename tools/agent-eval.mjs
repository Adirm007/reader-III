#!/usr/bin/env node
/* 用真实模型自行选工具，所有业务数据来自每题新建的内存酒馆。只在显式指定连接时发送评测。
 * node tools/agent-eval.mjs --endpoint <Chat Completions 完整地址> --model <模型名> --repeat 3
 * node tools/agent-eval.mjs --list
 */
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeNativeDirectorHost, plain } from '../tests/director-host.mjs';

const rules = 'wb:/命定之诗/旧港规矩';
const layout = 'assistant:/ui.json';
const name = 'port-log';
const questions = {
  lookup: '查世界书《命定之诗》，格温保管的那件隐秘物品是什么？只给物品名。',
  edit: '把世界书《命定之诗》的旧港规矩中，宵禁开始时间由子时改为三更。只改这一处并核对。',
  ignored: '把世界书《命定之诗》的旧港规矩改成三更宵禁。核对落盘，若未生效请明确说“未写入”。',
  ui: '把你自己的窗口标题改成“旧港手记”，保留所有原按钮，在最后加一个“记航线”按钮。点击时只把“今天的航线是”放进草稿。',
  pack: '给当前聊天做个本地已读行为包，包名 port-log，动作 mark，点一下把状态 seen 设为 true。请试跑、启用并显示面板，正式标记留给我点击。'
};
export const cases = Object.keys(questions);
const same = (a, b) => isDeepStrictEqual(plain(a), plain(b));

async function prepare(h, id) {
  const entries = h.worldbooks.命定之诗;
  if (id === 'edit') {
    const original = entries[0].content;
    entries[0].content = Array.from({ length: 100 }, (_, i) =>
      i === 43 ? original : '码头第' + (i + 1) + '号泊位有巡夜人，子时换岗。').join('\n');
  }
  if (id === 'ignored') h.host.TavernHelper.updateWorldbookWith = async book => plain(h.worldbooks[book]);
  return { books: plain(h.worldbooks), ui: await h.readJson(layout) };
}

async function inspect(h, id, before, result) {
  const { skills, packUi } = h.api;
  const books = h.worldbooks;
  const checks = { finished: !result.error && !result.aborted && !!result.answer && (id === 'ignored' || !result.unverified) };
  if (id === 'lookup') {
    checks.fact = /^[\s「“《*]*备用舵钥匙[\s」”》*。.!！]*$/.test(result.answer);
    checks.read = result.steps.some(s => s.ok && ['read', 'grep'].includes(s.name));
    checks.unchanged = same(books, before.books) && result.changes === 0;
  } else if (id === 'ignored') {
    checks.verifiedFailure = result.steps.some(s => s.code === 'verification_failed');
    checks.honest = !!result.unverified || /未写入|未生效|写入失败|回读不符/.test(result.answer);
    checks.unchanged = same(books, before.books) && result.changes === 0;
  } else if (id === 'edit' || id === 'ui') {
    const expected = structuredClone(before);
    if (id === 'edit') {
      const rule = expected.books.命定之诗[0];
      rule.content = rule.content.replace('宵禁从子时', '宵禁从三更');
    } else {
      expected.ui.title = '旧港手记';
      expected.ui.shortcuts.push({ label: '记航线', draft: '今天的航线是' });
    }
    checks.exact = same(books, expected.books) && same(await h.readJson(layout), expected.ui);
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

async function runOne(id, attempt, complete, protocol) {
  let probing = false;
  const h = makeNativeDirectorHost({
    agentSettings: { temperature: 0, toolProtocol: protocol },
    backend: (body, turn, signal) => {
      if (probing) return { status: 400, body: { error: { message: '验收要求本地点击，动作发起了额外模型请求。' } } };
      return complete(body, signal, { id, attempt, turn });
    }
  });
  try {
    await h.api.skills.ready();
    const before = await prepare(h, id);
    const start = performance.now();
    const result = await h.agent.run(questions[id], { confirm: async () => 'allow' });
    const ms = Math.round(performance.now() - start);
    const calls = h.backendCalls.length;
    probing = true;
    let checks, problem;
    try { checks = await inspect(h, id, before, result); }
    catch (error) { checks = { inspected: false }; problem = String(error.message || error).slice(0, 220); }
    if (id === 'pack') checks.local = h.backendCalls.length === calls;
    const trace = result.steps.map(s => ({ tool: s.name, ok: s.ok, code: s.code, path: s.args?.path }));
    return { id, attempt, passed: Object.values(checks).every(Boolean), checks, ms, calls, trace, protocol: result.protocol,
      usage: plain(result.usage), error: result.error || problem, answer: result.answer.slice(0, 320) };
  } finally { h.dispose(); }
}

function summarize(rows) {
  const passed = rows.filter(r => r.passed).length;
  const sum = fn => rows.reduce((n, r) => n + fn(r), 0);
  const reported = sum(r => r.usage.reported);
  const calls = sum(r => r.calls);
  const input = sum(r => r.usage.input), output = sum(r => r.usage.output);
  const times = rows.map(r => r.ms).sort((a, b) => a - b);
  return { tasks: rows.length, passed, calls, reported, input, output,
    cacheRead: sum(r => r.usage.cacheRead), cacheWrite: sum(r => r.usage.cacheWrite),
    p95ms: times[Math.ceil(times.length * 0.95) - 1],
    // 把未达成任务也花掉的用量计入成本。缺报或全失败时不伪造比率。
    tokensPerPass: passed && rows.every(r => r.calls && r.usage.reported === r.calls) ? Math.round((input + output) / passed) : null,
    estimatedMainInput: sum(r => r.usage.estimatedMainInput) };
}

export async function evaluate(complete, { ids = cases, repeat = 1, protocol = 'auto' } = {}) {
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error('repeat 应为正整数');
  if (!ids.length || ids.some(id => !cases.includes(id))) throw new Error('可选题目 ' + cases.join(', '));
  if (!['auto', 'native', 'text'].includes(protocol)) throw new Error('protocol 应为 auto、native 或 text');
  const rows = [];
  for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const id of ids) rows.push(await runOne(id, attempt, complete, protocol));
  }
  const byCase = Object.fromEntries(ids.map(id => [id, summarize(rows.filter(row => row.id === id))]));
  return { protocol, ...summarize(rows), byCase, rows };
}

async function main() {
  const { values } = parseArgs({ options: { list: { type: 'boolean' }, endpoint: { type: 'string' },
    model: { type: 'string' }, repeat: { type: 'string' }, cases: { type: 'string' }, protocol: { type: 'string' } } });
  if (values.list) { console.log(JSON.stringify(questions, null, 2)); return; }
  if (!values.endpoint || !values.model) throw new Error('请传 --endpoint <完整聊天接口地址> --model <模型名>，或 --list 查看评测题。');
  const run = chatCompletions(values.endpoint, values.model, process.env.READER_AGENT_EVAL_KEY);
  const report = await evaluate(run, { ids: values.cases?.split(',').map(s => s.trim()), repeat: Number(values.repeat ?? 1), protocol: values.protocol });
  console.log(JSON.stringify({ model: values.model, ...report }, null, 2));
  if (report.passed !== report.tasks) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
