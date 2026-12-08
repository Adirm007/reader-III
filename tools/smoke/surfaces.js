/* 冒烟与截图共用的打开路径，不改界面样式。界面主题只存在这台设备的浏览器里（reader_iii_visual_theme）。 */
window.__smokeUntil = async function (check, label, timeout = 15000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('等待超时：' + label);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
};
/* 截图用的非导演 Skill：各类设置字段、模型角色、槽位、声明权限、钩子与动作都有一点，界面每张卡都有内容可看。文字全是测试假文本。 */
window.__smokeShotSkill = async function () {
  const api = window.ReaderIII.skills;
  await api.ready();
  if (api.get('smoke-shot')) return api;
  const manifest = {
    schema: 'reader-ii-skill/1', name: 'smoke-shot', title: '截图 Skill', version: '1.0.0', description: '测试·截图用的包',
    settings: [{ key: 'keep', type: 'number', label: '保留楼数', default: 3, min: 0, max: 50 }, { key: 'style', type: 'select', label: '风格', default: 'a', options: ['a', 'b'] },
      { key: 'on', type: 'switch', label: '开关', default: true }, { key: 'memo', type: 'textarea', label: '备注', default: '' }],
    models: { main: { follow: 'agent' } }, slots: [{ key: 'note', label: '截图槽位', position: 4, depth: 1, order: 260 }],
    permissions: [{ effect: 'write', scope: 'chat', path: 'var:/chat.json' }],
    hooks: [
      { id: 'after', on: 'after_reply', steps: [{ id: 'pick', type: 'collect', select: 'trigger' }, { id: 'ask', type: 'llm', system: ['测试'], user: ['${steps.pick.text}'] }, { id: 'save', type: 'write', path: '${storage.chat}/out.md', text: '${steps.ask}' }] },
      { id: 'before', on: 'before_generation', steps: [{ id: 'put', type: 'inject', slot: 'note', text: '测试' }] },
    ],
    actions: [{ id: 'review', label: '检查', steps: [{ id: 'wait', type: 'confirm', label: '等待确认' }, { id: 'w', type: 'write', path: '${storage.chat}/ok.md', text: '测试' }] }],
  };
  await api.install({ format: 'reader-ii-skill-bundle/1', files: { 'SKILL.md': '---\nname: smoke-shot\ndescription: 测试·截图用\n---\n测试·正文', 'skill.json': JSON.stringify(manifest, null, 2), 'prompts/intro.md': '测试·片段' } });
  return api;
};
/* 截图结束：撤掉截图用的包与待批准项，切回导演，别让同一浏览器档案里后面的冒烟看到它（上次查看的 Skill 会被记住）。 */
window.__smokeShotCleanup = async function () {
  const api = window.ReaderIII && window.ReaderIII.skills;
  if (!api) return;
  api.approvals.list().forEach((item) => api.approvals.reject(item.id));
  if (api.get('smoke-shot')) await api.remove('smoke-shot');
  window.ReaderIII.agent.open('director');
  window.ReaderIII.agent.close();
};
/* §3.4：用很长的测试文本临时盖住全部占位（只在内存里），截一遍图看换行、溢出与手机宽度；关掉就还原。 */
window.__smokeLongCopy = function (on) {
  const table = window.__ReaderIIIModules.SKILL_COPY;
  window.__smokeCopyBackup = window.__smokeCopyBackup || Object.fromEntries(Object.entries(table).map(([key, row]) => [key, row.text]));
  for (const [key, row] of Object.entries(table)) row.text = on ? '测试·很长的占位文本，'.repeat(Math.ceil((row.limit || 600) / 10)).slice(0, row.limit || 600) : window.__smokeCopyBackup[key];
};
window.__smokeView = async function (theme, page) {
  const until = window.__smokeUntil;
  await until(() => window.ReaderIII?.ready, '扩展就绪');
  localStorage.setItem('reader_iii_visual_theme', theme);
  /* 上一页（skill-run）留下的待批准运行：先拒掉、等它停下、撤掉牌子，别混进后面几页的浮窗与看板。 */
  if (window.ReaderIII.skills && window.ReaderIII.skills.get('smoke-shot')) {
    const board = window.ReaderIII.jobs;
    window.ReaderIII.skills.approvals.list().forEach((item) => window.ReaderIII.skills.approvals.reject(item.id));
    await until(() => !board.list().some((job) => job.owner === 'smoke-shot' && job.state === 'running'), '截图 Skill 停下');
    board.list().filter((job) => job.owner === 'smoke-shot').forEach((job) => board.dismiss(job.id));
  }
  window.ReaderIII.agent.close();
  if (page === 'float' || page === 'float-dock') {
    /* 后台任务的状态浮窗：挂一张进行中的牌子和一张失败的牌子。float 是助手窗口关着时浮在页面上的样子，float-dock 是收进窗口里的样子。 */
    const board = window.ReaderIII.jobs;
    board.list().forEach((job) => { if (job.state === 'running') board.cancel(job.id); else board.dismiss(job.id); });
    if (window.__smokeJob) window.__smokeJob.cancelled('截图换页');
    board.list().forEach((job) => board.dismiss(job.id));
    board.start({ owner: 'director', kind: 'patrol', level: 'minor', title: '导演 · 后台巡检', stage: '场记判定偏移' }).fail(new Error('场记没有按约定返回 JSON：回复里没有 JSON 对象'));
    window.__smokeJob = board.start({ owner: 'director', kind: 'plan', title: '导演 · 编纲', stage: '第 2 步 · 卷核立意与关系网', steps: 4, step: 2, cancel() {}, open() {} });
    window.__smokeJob.log('勘察资料 8420 字（上限 11702）');
    window.__smokeJob.log('第 1 步完成（512 字）');
    if (page === 'float-dock') window.ReaderIII.agent.open('chat');
    const dock = page === 'float' ? 'page' : 'dialog';
    /* 浮窗是异步重画的：认准这一次新挂的那张牌子（按 id），别把上一轮留在页面上的旧内容当成新的。 */
    const row = () => document.querySelector(`#reader-iii-float .rf-job[data-job="${window.__smokeJob.id}"]`);
    await until(() => {
      const found = document.querySelector('#reader-iii-float');
      return found && found.dataset.dock === dock && found.dataset.theme === theme && found.querySelectorAll('.rf-job').length === 2 && row();
    }, '状态浮窗 ' + dock);
    if (row().dataset.open !== '1') row().querySelector('[data-rf="toggle"]').click();
    await until(() => row() && row().dataset.open === '1', '浮窗展开');
  } else if (page === 'skill-kb' || page === 'skill-kb-edit') {
    /* 助手技能：列表（截图 Skill 也装着，列表里有一条「行为包」）与编辑内置 mvu 的编辑块，参考文件的折叠都展开。 */
    await window.__smokeShotSkill();
    window.ReaderIII.agent.open('skills', '@assistant');
    await until(() => document.querySelector('#rk-kb-list .ra-item[data-kb="mvu"]') && document.querySelector('#reader-iii-agent')?.dataset.theme === theme, '助手技能列表');
    if (page === 'skill-kb-edit') {
      document.querySelector('[data-act="skill-kb-edit"][data-value="mvu"]').click();
      await until(() => document.querySelector('#rk-kb-edit-card [data-k="kb-body"]')?.value, '助手技能编辑块');
    }
    const fold = document.querySelector(page === 'skill-kb-edit' ? '#rk-kb-edit-card details' : '#rk-kb-list .ra-item[data-kb="ejs-prompt-template"] details');
    if (fold) fold.open = true;
    const scroll = document.querySelector('#rk-detail');
    if (scroll) scroll.scrollTop = 0;
  } else if (page === 'skills' || page.startsWith('skill-')) {
    const api = await window.__smokeShotSkill();
    api.approvals.list().forEach((item) => api.approvals.reject(item.id));
    window.ReaderIII.agent.open('skills');
    await until(() => document.querySelector('#rk-skill-select'), 'Skill 切换条');
    if (page === 'skill-new') document.querySelector('[data-act="skill-new"]').click();
    else {
      /* 从「新建」页过来时切换条的值可能已是它：照样派发一次，退出新建状态。 */
      const select = document.querySelector('#rk-skill-select');
      select.value = 'smoke-shot';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const target = { skills: '#rk-status-card', 'skill-new': '#rk-new-card', 'skill-files': '#rk-files-card', 'skill-run': '#rk-run-card' }[page];
    await until(() => document.querySelector(target) && document.querySelector('#reader-iii-agent')?.dataset.theme === theme, 'Skill 卡片 ' + page);
    if (page === 'skill-files') {
      const fold = document.querySelector('#rk-files-body details');
      if (fold) fold.open = true;
    }
    if (page === 'skill-run') {
      api.run('smoke-shot', 'review').catch(() => {});
      await until(() => document.querySelector('#rk-run-card [data-act="skill-approve"]') && document.querySelector('#rk-run-card .rd-agent'), '运行中与待批准');
    }
    const scroll = document.querySelector('#rk-detail');
    if (scroll) scroll.scrollTop = 0;
    if (page !== 'skills' && page !== 'skill-new') document.querySelector(target).scrollIntoView({ block: 'start' });
  } else {
    window.ReaderIII.agent.open(page);
    await until(() => {
      const dialog = document.querySelector('#reader-iii-agent');
      return dialog?.open && dialog.dataset.theme === theme && dialog.querySelector(`.ra-pane[data-pane="${page}"].is-on`);
    }, '助手页与主题 ' + page);
    const scroll = document.querySelector(`[data-pane="${page}"] .ra-scroll`);
    if (scroll) scroll.scrollTop = 0;
  }
  if (document.fonts?.ready) await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return true;
};
