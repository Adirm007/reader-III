/*
 * 导演并入 Skill 运行时（§6.12 第 2 条）：收楼后巡检由运行时的总线与调度器派发，运行时的功能对导演同样生效。
 * 整包 + mock 酒馆 + 脚本化模型；不碰导演自己的逻辑，只看它在运行时里的表现。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { activated, judge, until, sleep, plain } from './director-host.mjs';

const runsOf = async (api) => (await api.runs('volume-director')).filter((row) => row.hook === 'inspect');

test('导演 · 巡检进运行记录、看板不另挂牌；「暂停全部 Skill」撤掉在途的巡检、暂停期间不巡检', async () => {
  const h = await activated();
  try {
    const api = h.api.skills;
    await h.turn('我接过毛巾。', '她朝窗外抬了抬下巴。');
    const done = await until(async () => (await runsOf(api)).find((row) => row.status === 'done'), '运行记录');
    assert.equal(done.name, 'volume-director');
    assert.equal(done.output.level, 0, '记录里是这次巡检的结果');
    assert.equal(api.status('volume-director').recent.hook, 'inspect');
    assert.equal(h.api.jobs.list().filter((job) => job.owner === 'volume-director').length, 0, '运行时不另挂牌');
    assert.equal(h.api.jobs.list().filter((job) => job.owner === 'director' && job.kind === 'patrol').length, 1, '牌子还是导演自己那张');

    let release = null;
    h.model.table.judge = [async () => { await new Promise((resolve) => { release = resolve; }); return judge(); }, judge()];
    const before = h.model.of('judge').length;
    await h.turn('我收起工具箱。', '她把伞递了过来。', 0);
    await until(() => h.model.of('judge').length === before + 1 && h.director.getStatus().work, '巡检在途');
    api.saveSettings({ paused: true });
    await until(() => !h.director.getStatus().work, '巡检被撤');
    const card = h.api.jobs.list().find((job) => job.owner === 'director' && job.kind === 'patrol');
    assert.equal(card.state, 'cancelled');
    release();
    await sleep(20);
    assert.equal(h.director.getStatus().volume.briefFloor, 4, '撤掉的那次没有落快照');

    const calls = h.model.of('judge').length;
    await h.turn('我在炉边坐下。', '炉火噼啪作响。', 0);
    assert.equal(h.model.of('judge').length, calls, '暂停全部期间不巡检');
    api.saveSettings({ paused: false });
    await h.turn('我起身。', '门外的雨停了。');
    assert.equal(h.director.getStatus().volume.briefFloor, h.chat.length - 1, '恢复后照常巡检');
  } finally { h.dispose(); }
});

test('导演 · 后台并发上限把导演算在内', async () => {
  let open = null;
  const gate = new Promise((resolve) => { open = resolve; });
  const h = await activated({ replies: { other: async (call) => { if (call.system.includes('测试·并发')) { await gate; return '好'; } return '（测试·无）'; } } });
  try {
    const api = h.api.skills;
    const manifest = { schema: 'reader-ii-skill/1', name: 'probe-busy', title: '探针·占位', version: '1', models: { main: { follow: 'agent' } },
      hooks: [{ id: 'hold', on: 'after_reply', mode: 'background', steps: [{ id: 'ask', type: 'llm', model: 'main', system: ['测试·并发'], user: ['x'] }] }] };
    await api.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(manifest) } });
    await api.enable('probe-busy', 'global', true);
    api.saveSettings({ concurrency: 1 });
    const before = h.model.of('judge').length;
    await h.turn('我接过毛巾。', '她朝窗外抬了抬下巴。', 0);
    await until(() => api.status('probe-busy') && h.model.calls.some((call) => call.system.includes('测试·并发')), '占位 Skill 在跑');
    await sleep(60);
    assert.equal(h.model.of('judge').length, before, '名额被占着：导演的巡检排队等');
    open();
    await until(() => h.model.of('judge').length === before + 1 && !h.director.getStatus().work, '腾出名额后导演接着巡检');
  } finally { open(); h.dispose(); }
});

test('导演 · 连续失败按 failLimit 记进运行时的钩子暂停；导演页「恢复」一并解开', async () => {
  const h = await activated({ replies: { judge: '我觉得这一轮写得不错。' } });
  try {
    const api = h.api.skills;
    /* 宿主时钟往后拨，跳过失败后的重试冷却（不是被测逻辑）。 */
    vm.runInContext('(() => { const now = Date.now; Date.now = () => now() + (globalThis.__shift || 0); })()', h.host);
    for (let round = 1; round <= 3; round += 1) {
      await h.turn('第' + round + '轮。', '她笑了一下（' + round + '）。', 2);
      await until(() => h.director.getStatus().failStreak === round, '第 ' + round + ' 次失败');
      h.host.__shift = (h.host.__shift || 0) + 400000;
    }
    const status = h.director.getStatus();
    assert.deepEqual([status.paused, status.pausedBy], [true, 'failures']);
    await until(() => api.status('volume-director').pausedHooks.includes('inspect'), '运行时记下钩子暂停');
    const failed = await runsOf(api);
    assert.ok(failed.filter((row) => row.status === 'failed').length >= 3, '失败也进运行记录');

    h.model.table.judge = judge();
    const before = h.model.of('judge').length;
    assert.deepEqual(plain(await h.director.resume()), { resumed: true });
    assert.deepEqual(plain(api.status('volume-director').pausedHooks), []);
    await until(() => h.model.of('judge').length === before + 1 && !h.director.getStatus().work, '恢复后补上巡检');
    assert.equal(h.director.getStatus().failStreak, 0);
  } finally { h.dispose(); }
});
