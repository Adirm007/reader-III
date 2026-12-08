// 行为包前端（ui-packs.js）的非界面部分：清单里的 ui/ 文件与选项校验、当场动作不排队、
// 面板显隐的开关与「为什么没出现」、交给自定义前端的数据（skill_status 的 frontend 同源），以及沙箱页面的拼装。界面本身在浏览器冒烟里走。
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHost, until, plain } from './director-host.mjs';

async function host(t) {
  const h = makeHost();
  t.after(() => h.dispose());
  await h.api.skills.ready();
  return h;
}
function bundle(h, name, delta = {}, files = {}) {
  const b = h.modules.skillSchema.skeleton(name, name);
  b.files['skill.json'] = JSON.stringify(Object.assign(JSON.parse(b.files['skill.json']), delta));
  Object.assign(b.files, files);
  return b;
}

test('清单：ui/ 下的前端文件合法，ui.json 的选项逐项校验，自定义页面列为待审风险', async t => {
  const h = await host(t), schema = h.modules.skillSchema;
  for (const ok of ['ui/panel.html', 'ui/panel.css', 'ui/ball.svg', 'ui/ui.json', 'ui/parts/board.js']) assert.ok(schema.validFile(ok), ok);
  for (const bad of ['ui/../skill.json', 'ui/run.exe', 'ui', 'ui/']) assert.ok(!schema.validFile(bad), bad);
  const good = schema.validateBundle(bundle(h, 'ui-good', {}, { 'ui/ui.json': JSON.stringify({ title: '记账本', icon: '账', accent: '#3a6ea5', frame: 'bare', width: 360, height: 400, data: ['state.json', 'notes/public.json'], show: true }), 'ui/panel.html': '<p>测试</p>' }), 'ui-good');
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.ok(good.risks.some((r) => r.path === 'ui/panel.html' && r.type === 'frontend'), '自定义页面要进待审风险');
  const bad = schema.validateBundle(bundle(h, 'ui-bad', {}, { 'ui/ui.json': JSON.stringify({ frame: 'full', width: 100, accent: 'red', icon: '一二三四五', data: ['../secret.json', 3], show: 'yes' }) }), 'ui-bad');
  const paths = plain(bad.errors.map((e) => e.path)).sort();
  assert.deepEqual(paths, ['ui/ui.json.accent', 'ui/ui.json.data[0]', 'ui/ui.json.data[1]', 'ui/ui.json.frame', 'ui/ui.json.icon', 'ui/ui.json.show', 'ui/ui.json.width'].sort());
  assert.match(schema.validateUi('{')[0].path, /^ui\/ui\.json/);
});

test('代码型包的当场动作不进调度器：同包有任务卡着锁时也立刻生效', async t => {
  const h = await host(t), api = h.api.skills;
  let release, calls = 0;
  const m = { schema: 'reader-ii-skill/1', name: 'direct-probe', title: '探针', defaults: { enabled: true }, actions: [{ id: 'wait', steps: [] }] };
  const remove = api.register({ manifest: m, handlers: { wait: () => new Promise((resolve) => { release = resolve; }) }, direct: { ping: (input, opts) => { calls++; return { got: input, dry: opts.dryRun }; } } });
  t.after(remove);
  const slow = api.run('direct-probe', 'wait');
  await until(() => release, '慢任务开跑');
  const fast = await api.run('direct-probe', 'ping', { a: 1 });
  assert.deepEqual(plain(fast), { got: { a: 1 }, dry: false });
  assert.equal(calls, 1);
  assert.deepEqual(plain(await api.run('direct-probe', 'ping', null, { dryRun: true })), { got: {}, dry: true });
  release('完成');
  assert.equal(await slow, '完成');
});

test('通用包：没写前端也有默认排布；面板显隐、未启用的原因、state.json 与 ui.json 的 data 交给前端', async t => {
  const h = await host(t), api = h.api.skills, dock = h.api.packUi;
  await api.install(bundle(h, 'ledger-pack', { scope: 'chat', actions: [{ id: 'tally', label: '记一笔', confirm: true, steps: [] }, { id: 'note', label: '备注', input: { text: 'string' }, steps: [] }] }));
  assert.equal(dock.shown('ledger-pack'), false);
  const first = dock.setShown('ledger-pack', true);
  assert.deepEqual(plain(first), { shown: true, visible: false, why: '这个行为包在当前聊天没有启用' });
  await api.enable('ledger-pack', 'global', true);
  assert.equal(dock.why('ledger-pack'), '');
  const base = api.storage('ledger-pack').chat;
  await h.vfs.write(base + '/state.json', JSON.stringify({ gold: 12, items: ['灯油'] }));
  let view = await dock.view('ledger-pack');
  assert.deepEqual(plain(view.state), { gold: 12, items: ['灯油'] });
  assert.deepEqual(plain(view.actions), [{ id: 'tally', label: '记一笔', confirm: true, input: false }, { id: 'note', label: '备注', confirm: false, input: true }]);
  assert.equal(view.pack.name, 'ledger-pack');
  assert.equal(view.status.enabled, true);
  await h.vfs.write(base + '/public.json', JSON.stringify({ shown: '公开' }));
  await h.vfs.write('ws:/skills/ledger-pack/ui/ui.json', JSON.stringify({ title: '账本', data: ['public.json'] }));
  await until(async () => (await dock.view('ledger-pack')).pack.title === '账本', 'ui.json 热重载');
  view = await dock.view('ledger-pack');
  assert.deepEqual(Object.keys(view.data), ['public.json'], '只交出 ui.json 列的文件');
  assert.equal(view.state, null, 'state.json 不在列表里就不给');
  assert.equal(api.get('ledger-pack').error, '', '带 ui/ 文件的包仍然合法');
  assert.equal(dock.custom('ledger-pack'), false);
  await h.vfs.write('ws:/skills/ledger-pack/ui/panel.html', '<div id="app"></div>');
  await until(() => dock.custom('ledger-pack'), '自定义页面热重载');
  dock.setShown('ledger-pack', false);
  assert.equal(dock.shown('ledger-pack'), false);
});

test('沙箱页面：CSP 与桥放在最前，片段包成整页，整页插进 <head>', async t => {
  const h = await host(t), doc = h.modules.packFrameDoc;
  const piece = doc('<p>测试</p>', 'p{color:red}');
  assert.match(piece, /^<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
  assert.ok(piece.indexOf('window.ReaderPack') > 0 && piece.indexOf('window.ReaderPack') < piece.indexOf('<p>测试</p>'));
  assert.ok(piece.includes('p{color:red}'));
  const whole = doc('<!doctype html><html lang="zh"><head><title>x</title></head><body>甲</body></html>', '');
  assert.ok(whole.indexOf('Content-Security-Policy') < whole.indexOf('<title>'), 'CSP 必须先于页面自己的东西');
  assert.equal((whole.match(/<head/g) || []).length, 1);
});
