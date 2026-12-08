import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHost, until, plain, sleep } from './director-host.mjs';

async function host(t) {
  const h = makeHost();
  t.after(() => h.dispose());
  await h.api.skills.ready();
  return h;
}
function bundle(h, name, delta = {}) {
  const b = h.modules.skillSchema.skeleton(name, name);
  b.files['skill.json'] = JSON.stringify(Object.assign(JSON.parse(b.files['skill.json']), delta));
  return b;
}
test('包导入、导出、分层启用、精准热重载与坏包隔离', async t => {
  const h = await host(t), api = h.api.skills;
  const b = bundle(h, 'pack-one', { defaults:{enabled:true} });
  b.files['prompts/nested/reference.md'] = '测试·甲';
  await api.install(b);
  assert.equal(api.status('pack-one').enabled, false);
  assert.equal(api.export('pack-one').format, b.format);
  assert.deepEqual(plain(api.export('pack-one').files), plain(b.files));
  await api.install(b, { name: 'pack-two' });
  assert.equal(api.get('pack-two').manifest.name, 'pack-two');
  assert.match(api.export('pack-two').files['SKILL.md'], /name: pack-two/);
  await api.enable('pack-one','global',true);
  await api.enable('pack-one','card',false);
  await api.enable('pack-one','chat',true);
  assert.equal(api.status('pack-one').enabled,true);
  await api.enable('pack-one','chat',null);
  assert.equal(api.status('pack-one').enabled,false);
  await h.vfs.write('ws:/skills/pack-one/prompts/nested/reference.md','测试·乙');
  await until(() => api.get('pack-one').files['prompts/nested/reference.md'] === '测试·乙','资源热重载');
  await h.vfs.write('ws:/skills/pack-one/skill.json','{');
  await until(() => api.get('pack-one').error,'坏包隔离');
  assert.equal(api.get('pack-two').error,'');
  await api.remove('pack-one');
  assert.equal(api.get('pack-one'),null);
});
test('人工批准后从原步骤继续，拒绝不产生写入，后加 deny 优先', async t => {
  const h = await host(t), api = h.api.skills;
  const path = 'ws:/verification/out';
  await api.install(bundle(h,'approval-check',{actions:[{id:'save',steps:[{id:'write',type:'write',path,text:'测试·批准'}]}]}));
  h.agent.saveSettings({rules:[{effect:'ask',action:'write',pattern:path}]});
  const start = () => api.run('approval-check','save');
  const next = () => until(() => api.approvals.list()[0],'待批准');
  let p = start(), ticket = await next();
  assert.equal(await h.vfs.readText(path),null);
  api.approvals.reject(ticket.id);
  await assert.rejects(p);
  p = start(); ticket = await next();
  h.agent.saveSettings({rules:[{effect:'deny',action:'write',pattern:path}]});
  api.approvals.approve(ticket.id);
  await assert.rejects(p);
  assert.equal(await h.vfs.readText(path),null);
  h.agent.saveSettings({rules:[{effect:'ask',action:'write',pattern:path}]});
  p = start(); ticket = await next(); api.approvals.approve(ticket.id,true); await p;
  assert.equal(await h.vfs.readText(path),'测试·批准');
  await start();
  assert.equal(api.approvals.list().length,0);
});
test('阻塞钩子即使代码处理器忽略中止也能计时放行、手动放行及响应酒馆停止', async t => {
  const h = await host(t), api = h.api.skills;
  let releases = [], cancellations = 0;
  const m = {schema:'reader-ii-skill/1', name:'blocking-check',defaults:{enabled:true},hooks:[
    {id:'wait', on:'before_prompt',mode:'blocking',timeoutMs:50,onTimeout:'abort_generation',steps:[]}]};
  api.register({manifest:m,handlers:{wait:() => new Promise(resolve => releases.push(resolve))}});
  const invoke = () => api.dispatch('before_prompt',{abort:()=>cancellations++});
  await invoke(); assert.equal(cancellations,1);
  let task = invoke(); let job = await until(() => h.api.jobs.list().find(j=>j.owner===m.name && j.state==='running'),'任务牌');
  assert.equal(h.api.jobs.act(job.id,'release'),true); await task; assert.equal(cancellations,2);
  task = invoke(); await until(() => h.api.jobs.list().some(j=>j.owner===m.name && j.state==='running'),'任务牌');
  await h.emit('GENERATION_STOPPED'); await task; assert.equal(cancellations,2);
  releases.forEach(r=>r()); await sleep(20);
});
test('自写标记保住导演指纹并从提示词整块剥离', async t => {
  const h = await host(t), turns = h.modules.skillTurns, api = h.api.skills, floor = h.chat.length - 1;
  const initial = turns.createChatView(h.chat,h.api.kit.cleanText).contentHash(floor);
  await api.install(bundle(h,'marker-check',{markers:[{id:'addition',pattern:'<tag>[\\s\\S]*?</tag>',fingerprint:'ignore',prompt:'strip'}]}));
  const old = h.chat[floor].mes;
  h.chat[floor].mes += '<tag>测试·自写</tag>';
  assert.equal(turns.createChatView(h.chat,h.api.kit.cleanText).contentHash(floor),initial);
  assert.equal(turns.stripMarkers(h.chat[floor].mes,'prompt'),old);
});
test('文案替换、转义与失活仅发生在取用时', async t => {
  const {modules:m}=await host(t);
  m.SKILL_COPY['ui.skills.new'].text='参数 \u0024{x}';
  m.SKILL_COPY['prompt.retry.format'].text='<user> \u0024{error}';
  assert.equal(m.copy('ui.skills.new',{x:'<&"'}),'参数 &lt;&amp;&quot;');
  assert.equal(m.promptText('prompt.retry.format',{error:'{{x}} <%z%>'},'林渡'),'林渡 ｛｛x｝｝ ＜%z%＞');
});
