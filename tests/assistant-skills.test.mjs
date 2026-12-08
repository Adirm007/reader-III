/*
 * 助手技能（夜梦助手对话时按需调取的知识，src/agent/skills.js）的管理接口：
 * 来源标记、停用（【知识】目录、skill 工具、kb:/ 三处都取不到）、新建 / 编辑 / 删除、覆盖内置与恢复、
 * 参考文件、reader-ii-skill-bundle/1 导出导入、热重载通知、开关随账号存且本机兜底。
 * 宿主是 director-host 的 makeHost；界面本身由冒烟（tools/smoke）覆盖。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHost, until, plain, read } from './director-host.mjs';

const call = (name, args) => `<tool_call name="${name}">\n${Object.entries(args).map(([key, value]) => `<arg name="${key}">${value}</arg>`).join('\n')}\n</tool_call>`;
/* 内置正文只内联了导演两份与 skill-authoring，别的从扩展目录取：这里按仓库里的文件回。上游参考文件回一句测试文本。 */
const fetchKnowledge = async (url) => {
  const hit = String(url).match(/knowledge\/([a-z0-9-]+)\/SKILL\.md$/);
  if (hit) return { ok: true, status: 200, text: async () => read('knowledge/' + hit[1] + '/SKILL.md') };
  if (/stat_var\.md$/.test(String(url))) return { ok: true, status: 200, text: async () => '测试·上游参考文件' };
  return { ok: false, status: 404, text: async () => '' };
};

async function host(t, options = {}) {
  const h = makeHost({ agentSettings: { mode: 'card', approval: 'auto' }, fetch: fetchKnowledge, ...options });
  t.after(() => h.dispose());
  await h.api.skills.ready();
  return h;
}
const row = (h, name) => h.api.knowledge.list().find((item) => item.name === name);
const PACK = JSON.stringify({ schema: 'reader-ii-skill/1', name: 'pack-kb', description: '测试·行为包简介' });

test('助手技能：列出全部知识并标明来源（内置、自定义、覆盖内置、行为包、插件），自己的排前面', async (t) => {
  const h = await host(t);
  const kb = h.api.knowledge;
  await h.vfs.write('ws:/skills/my-notes/SKILL.md', '---\nname: my-notes\ndescription: 测试·自定义简介\n---\n测试·自定义正文');
  await h.vfs.write('ws:/skills/debugging/SKILL.md', '---\nname: debugging\ndescription: 测试·覆盖简介\n---\n测试·覆盖正文');
  await h.vfs.write('ws:/skills/pack-kb/skill.json', PACK);
  await h.vfs.write('ws:/skills/pack-kb/SKILL.md', '---\nname: pack-kb\n---\n测试·行为包正文');
  h.api.agent.registerSkill({ name: 'plug-kb', summary: '测试·插件简介', body: '测试·插件正文' });
  await until(() => row(h, 'my-notes') && row(h, 'pack-kb')?.kind === 'behavior' && row(h, 'debugging')?.kind === 'override', '工作区里的三份登记完');
  const rows = kb.list(), order = rows.map((item) => item.name);
  assert.deepEqual(['my-notes', 'debugging', 'mvu', 'pack-kb', 'plug-kb'].map((name) => rows.find((item) => item.name === name).kind),
    ['user', 'override', 'builtin', 'behavior', 'plugin']);
  assert.equal(row(h, 'debugging').summary, '测试·覆盖简介');
  assert.equal(row(h, 'pack-kb').summary, '测试·行为包简介', '行为包的简介取 skill.json');
  assert.deepEqual(plain(row(h, 'mvu').refs.map((item) => item.name)), ['stat_var.md', 'supplementary-tutorial.md'], '内置的联网参考文件');
  assert.ok(order.indexOf('my-notes') < order.indexOf('tavern-anatomy') && order.indexOf('pack-kb') < order.indexOf('tavern-anatomy'), '工作区自己的排在内置前面');
  assert.ok(order.indexOf('tavern-anatomy') < order.indexOf('debugging') && order.indexOf('debugging') < order.indexOf('mvu'), '覆盖了内置的留在内置的顺序里');
  assert.equal(order.at(-1), 'plug-kb', '插件登记的排在最后');
  assert.ok(rows.every((item) => item.enabled), '默认全部启用');
  assert.ok(order.includes('skill-authoring') && order.includes('director-planner'));
});

test('助手技能：停用的不进【知识】目录，skill 与 kb:/ 也取不到；导演自己读的那份不受影响', async (t) => {
  let turn = 0;
  /* 只认夜梦助手的主请求（System 里有【知识】目录）：第一轮调 skill，第二轮收尾；别的后台请求（标题、记忆提取）另回一句。 */
  const h = await host(t, { replies: { other: (item) => item.system.includes('【知识】') ? (turn++ === 0 ? call('skill', { name: 'mvu' }) : '测试·读完了') : '测试·无关' } });
  const kb = h.api.knowledge;
  kb.setEnabled('mvu', false);
  kb.setEnabled('director-planner', false);
  assert.equal(kb.enabled('mvu'), false);
  assert.deepEqual(plain(h.ctx.extensionSettings.reader_iii.knowledge), { disabled: { mvu: true, 'director-planner': true } }, '随账号存');
  assert.deepEqual(JSON.parse(h.storage.get('reader_iii_knowledge_settings_v1')), { disabled: { mvu: true, 'director-planner': true } }, '本机也写一份');
  assert.ok(plain(h.ctx.extensionSettings.reader_iii.agent), '别的设置原样留着');
  assert.ok(!h.api.agent.listSkills().some((item) => item.name === 'mvu'));
  assert.equal(await h.vfs.readText('kb:/mvu/SKILL.md'), null);
  assert.equal(await h.vfs.readText('kb:/mvu/stat_var.md'), null, '参考文件也取不到');
  assert.ok(!(await h.vfs.list('kb:/', { offset: 0, limit: 200 })).items.some((item) => item.name === 'mvu'));
  assert.equal(row(h, 'mvu').enabled, false, '管理页照样列出停用的');
  await h.agent.run('测试·讲讲 MVU', {});
  const calls = h.model.calls.filter((item) => item.system.includes('【知识】'));
  assert.ok(calls.length >= 2, '助手跑了两轮');
  assert.ok(calls[0].system.includes('- tavern-anatomy：') && !calls[0].system.includes('- mvu：') && !calls[0].system.includes('- director-planner：'), '【知识】目录里没有停用的');
  assert.match(calls[1].last, /没有名为 mvu 的知识/);
  assert.ok(!/可用：[^\n]*\bmvu\b/.test(calls[1].last), '报错里列的可用知识也不含停用的');
  assert.ok((await h.director.getSkill('planner')).text.includes('## 阶段一：全景勘察'), '导演读自己的 Skill 不走助手的开关');
  kb.setEnabled('mvu', true);
  assert.match(await h.vfs.readText('kb:/mvu/SKILL.md'), /MVU（MagVarUpdate）/);
  assert.ok(h.api.agent.listSkills().some((item) => item.name === 'mvu'));
  assert.deepEqual(plain(h.ctx.extensionSettings.reader_iii.knowledge), { disabled: { 'director-planner': true } });
});

test('助手技能：新建写出 frontmatter，编辑只换 name 与 description，编辑内置即覆盖、删掉即恢复', async (t) => {
  const h = await host(t);
  const kb = h.api.knowledge;
  const saved = await kb.save('my-notes', { description: '测试·一句话\n第二行', body: '测试·正文' });
  assert.equal(saved.kind, 'user');
  assert.equal(await h.vfs.readText('ws:/skills/my-notes/SKILL.md'), '---\nname: my-notes\ndescription: 测试·一句话 第二行\n---\n测试·正文');
  assert.equal(row(h, 'my-notes').summary, '测试·一句话 第二行');
  assert.equal(await h.vfs.readText('kb:/my-notes/SKILL.md'), '测试·正文');
  await h.vfs.write('ws:/skills/my-notes/SKILL.md', '---\nname: my-notes\nlicense: MIT\ndescription: >\n  测试·旧的\n  多行说明\nmetadata: 测试\n---\n测试·旧正文');
  await until(async () => (await kb.detail('my-notes')).body === '测试·旧正文', '外部改动重新登记');
  await kb.save('my-notes', { description: '测试·新说明', body: '测试·新正文' });
  assert.equal(await h.vfs.readText('ws:/skills/my-notes/SKILL.md'), '---\nname: my-notes\nlicense: MIT\ndescription: 测试·新说明\nmetadata: 测试\n---\n测试·新正文', '别的键原样留着');
  const mine = await kb.detail('my-notes');
  assert.equal(mine.kind, 'user');
  assert.equal(mine.description, '测试·新说明');
  assert.equal(mine.body, '测试·新正文');

  const builtin = await kb.detail('mvu');
  assert.equal(builtin.kind, 'builtin');
  assert.equal(builtin.description, row(h, 'mvu').summary, '内置的说明取目录里那一句');
  assert.match(builtin.body, /MVU（MagVarUpdate）/);
  await kb.save('mvu', { description: builtin.description, body: '测试·我的 MVU 笔记' });
  assert.equal(row(h, 'mvu').kind, 'override');
  assert.deepEqual(plain(row(h, 'mvu').refs.map((item) => item.name)), ['stat_var.md', 'supplementary-tutorial.md'], '覆盖了内置，联网参考文件照样挂着');
  assert.equal(await h.vfs.readText('kb:/mvu/SKILL.md'), '测试·我的 MVU 笔记');
  assert.equal(await h.vfs.readText('kb:/mvu/stat_var.md'), '测试·上游参考文件');
  assert.match(await h.vfs.readText('ws:/skills/mvu/SKILL.md'), /^---\nname: mvu\ndescription: MVU Beta/, '以内置原文的 frontmatter 为底稿');
  assert.equal(await kb.remove('mvu'), 'builtin');
  assert.equal(row(h, 'mvu').kind, 'builtin');
  assert.match(await h.vfs.readText('kb:/mvu/SKILL.md'), /MVU（MagVarUpdate）/, '删掉覆盖即回到内置');

  kb.setEnabled('my-notes', false);
  assert.equal(await kb.remove('my-notes'), 'none');
  assert.equal(row(h, 'my-notes'), undefined);
  assert.equal(kb.enabled('my-notes'), true, '删掉自定义的，停用记号一并清掉');
  assert.equal(await h.vfs.readText('ws:/skills/my-notes/SKILL.md'), null);

  await h.vfs.write('ws:/skills/pack-kb/skill.json', PACK);
  await h.vfs.write('ws:/skills/pack-kb/SKILL.md', '---\nname: pack-kb\n---\n测试·行为包正文');
  await until(() => row(h, 'pack-kb')?.kind === 'behavior', '行为包');
  await assert.rejects(kb.remove('pack-kb'), /只能删除工作区里的知识/);
  await assert.rejects(kb.remove('tavern-anatomy'), /只能删除工作区里的知识/);
  await assert.rejects(kb.save('pack-kb', { body: '测试' }), /已有同名行为包/);
  await assert.rejects(kb.save('Bad Name', { body: '测试' }), /name：格式无效/);
  await assert.rejects(kb.save('empty-one', { body: '   ' }), /正文为空/);
  await assert.rejects(kb.exportBundle('pack-kb'), /行为包不在这里导出/);
});

test('助手技能：文件夹里的参考文件挂到 kb:/，导出成 bundle/1，导入按包写入', async (t) => {
  const h = await host(t);
  const kb = h.api.knowledge;
  await h.vfs.write('ws:/skills/my-notes/refs/table.md', '测试·参考表');
  await h.vfs.write('ws:/skills/my-notes/SKILL.md', '---\nname: my-notes\ndescription: 测试·带参考\n---\n测试·正文');
  await until(() => row(h, 'my-notes')?.refs.length === 1, '参考文件登记');
  assert.deepEqual(plain(row(h, 'my-notes').refs), [{ name: 'refs/table.md', path: 'kb:/my-notes/refs/table.md', from: 'ws:/skills/my-notes/refs/table.md' }]);
  assert.equal(await h.vfs.readText('kb:/my-notes/refs/table.md'), '测试·参考表');
  assert.deepEqual(plain((await h.vfs.list('kb:/my-notes', { offset: 0, limit: 50 })).items.map((item) => item.name)), ['SKILL.md', 'refs/table.md']);
  await h.vfs.write('ws:/skills/my-notes/extra.md', '测试·后加');
  await until(() => row(h, 'my-notes')?.refs.length === 2, '后加的参考文件当场挂上');

  const bundle = plain(await kb.exportBundle('my-notes'));
  assert.equal(bundle.format, 'reader-ii-skill-bundle/1');
  assert.deepEqual(Object.keys(bundle.files).sort(), ['SKILL.md', 'extra.md', 'refs/table.md']);
  assert.match((await kb.exportBundle('debugging')).files['SKILL.md'], /^---\nname: debugging/, '内置的导出原文');
  const good = kb.checkBundle(bundle);
  assert.equal(good.ok, true);
  assert.equal(good.name, 'my-notes');
  assert.equal(good.description, '测试·带参考');
  assert.equal(good.body, '测试·正文');
  assert.deepEqual(plain(kb.checkBundle({ format: 'x', files: {} }).errors), ['包格式无效']);
  assert.deepEqual(plain(kb.checkBundle({ format: 'reader-ii-skill-bundle/1', files: { '../x.md': '测试' } }).errors), ['文件路径无效：../x.md', '缺少 SKILL.md']);
  assert.ok(kb.checkBundle({ format: 'reader-ii-skill-bundle/1', files: { 'SKILL.md': '测试', 'skill.json': '{}' } }).errors.includes('文件路径无效：skill.json'), '行为包不走知识导入');

  const extra = { ...good.files };
  delete extra['SKILL.md'];
  await kb.save('imported', { description: good.description, body: good.body }, { files: extra, original: good.files['SKILL.md'], replace: true });
  assert.deepEqual(Object.keys((await kb.exportBundle('imported')).files).sort(), ['SKILL.md', 'extra.md', 'refs/table.md']);
  assert.equal(await h.vfs.readText('ws:/skills/imported/SKILL.md'), '---\nname: imported\ndescription: 测试·带参考\n---\n测试·正文');
  assert.equal(row(h, 'imported').refs.length, 2);
  await kb.save('imported', { description: '测试·再导入', body: '测试·再导入正文' }, { files: { 'only.md': '测试·唯一' }, original: '', replace: true });
  assert.deepEqual(Object.keys((await kb.exportBundle('imported')).files).sort(), ['SKILL.md', 'only.md'], '覆盖导入删掉不在包里的旧文件');
  await assert.rejects(kb.save('imported', { body: '测试' }, { files: { '../evil.md': '测试' } }), /文件路径无效/);
});

test('助手技能：助手写的知识当场登记并通知界面；盖住插件那份、删掉后插件那份回来；停用开关本机兜底、账号优先', async (t) => {
  const h = await host(t, { storage: { reader_iii_knowledge_settings_v1: { disabled: { 'card-workflow': true } } } });
  const kb = h.api.knowledge;
  assert.equal(kb.enabled('card-workflow'), false, '账号设置里没有时用本机的');
  assert.ok(!h.api.agent.listSkills().some((item) => item.name === 'card-workflow'));
  h.ctx.extensionSettings.reader_iii = { ...h.ctx.extensionSettings.reader_iii, knowledge: { disabled: {} } };
  assert.equal(kb.enabled('card-workflow'), true, '账号设置优先');

  const seen = [];
  const off = kb.on((name) => seen.push(name));
  await h.vfs.write('ws:/skills/hot-one/SKILL.md', '---\nname: hot-one\ndescription: 测试·热重载\n---\n测试·正文');
  await until(() => seen.includes('hot-one') && row(h, 'hot-one'), '热重载通知');
  assert.equal(row(h, 'hot-one').summary, '测试·热重载');
  await h.vfs.remove('ws:/skills/hot-one/SKILL.md');
  await until(() => !row(h, 'hot-one'), '删掉文件即从目录里去掉');
  off();

  h.api.agent.registerSkill({ name: 'plug-kb', summary: '测试·插件简介', body: '测试·插件正文' });
  await kb.save('plug-kb', { description: '测试·我的', body: '测试·我的正文' });
  assert.equal(row(h, 'plug-kb').kind, 'user');
  assert.equal(await h.vfs.readText('kb:/plug-kb/SKILL.md'), '测试·我的正文');
  await kb.remove('plug-kb');
  assert.equal(row(h, 'plug-kb').kind, 'plugin');
  assert.equal(await h.vfs.readText('kb:/plug-kb/SKILL.md'), '测试·插件正文', '插件原来登记的那份回来');
});
