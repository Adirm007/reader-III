/*
 * 冒烟场景（host.html?auto=1 时自动运行）。尽量走真实的界面路径：点菜单、往输入框打字、点发送、点确认卡。
 * 每一步一行 PASS / FAIL，最后把总评写进标题（SMOKE PASS n/n 或 SMOKE FAIL m/n）。
 * 命令行里跑：node tools/smoke/run.mjs（自己起服务器和无头 Chrome，有酒馆助手、没有酒馆助手、无卡启动三种模式各跑一遍）。
 */
const params = new URLSearchParams(location.search);
const mock = window.__mock;
const withHelper = params.get('th') !== '0';
const results = [];
const logNode = document.getElementById('smoke-log');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`等待超时：${label}`);
    await sleep(40);
  }
}
const call = (name, args) => `<tool_call name="${name}">\n${Object.entries(args).map(([key, value]) => `<arg name="${key}">${value}</arg>`).join('\n')}\n</tool_call>`;
const $ = (selector) => document.querySelector(selector);

function report() {
  const failed = results.filter((item) => !item.ok);
  const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  logNode.innerHTML = results.map((item) => `<span class="${item.ok ? 'pass' : 'fail'}">${item.ok ? 'PASS' : 'FAIL'}  ${esc(item.name)}${item.detail ? '  — ' + esc(item.detail) : ''}</span>`).join('\n');
  return failed;
}

async function step(name, body) {
  try {
    const detail = await body();
    results.push({ name, ok: true, detail: detail === undefined ? '' : detail });
  } catch (error) {
    results.push({ name, ok: false, detail: String(error && error.message || error) });
  }
  report();
}

function assert(condition, message) { if (!condition) throw new Error(message); }

/* 世界书「王都」条目现在的正文：两种模式存的地方不同。 */
function capital() {
  if (withHelper) return mock.worldbooks.设定集.find((entry) => entry.name === '王都').content;
  return Object.values(mock.native.设定集.entries).find((entry) => entry.comment === '王都').content;
}

async function ask(text, replies, onConfirm) {
  mock.replies.push(...replies);
  const input = await until(() => $('#ra-text:not(:disabled)'), '输入框');
  input.value = text;
  $('#ra-send').click();
  if (onConfirm) {
    const button = await until(() => $(`#ra-log .ra-confirm [data-answer="${onConfirm}"]`), '确认卡');
    button.click();
  }
  await until(() => !window.ReaderIII.agent.isBusy(), '本轮结束', 15000);
  await sleep(60);
}

async function main() {
  await step('主包加载并就绪', async () => {
    await until(() => window.ReaderIII && window.ReaderIII.ready, 'ReaderIII.ready', 10000);
    return `${window.ReaderIII.version} · ${window.ReaderIII.carrier} · 酒馆助手 ${withHelper ? '有' : '无'}`;
  });
  const agent = window.ReaderIII.agent;
  const vfs = window.ReaderIII.vfs;

  if (params.has('unbound')) {
    const answer = '这是无卡助手的回复。';
    const marker = 'reader-smoke-unbound-reload';
    const layout = 'assistant:/ui.json', live = 'assistant:/live.json';
    const customization = '把自己的标题改成墨湾书桌，再加一个写日记的草稿按钮。';
    await step('从魔法棒菜单进入无卡助手', async () => {
      const menu = await until(() => $('#reader-iii-menu'), 'Reader-III 入口');
      /* 别的脚本拿掉了 window.ReaderIII：入口从主包取回正在运行的同一个助手。 */
      delete window.ReaderIII;
      menu.click();
      await until(() => $('#reader-iii-agent')?.open && $('#ra-text'), '无卡助手');
      assert(window.ReaderIII.agent === agent, '魔法棒入口没有恢复已加载的助手');
    });
    if (!sessionStorage.getItem(marker)) {
      await step('在无卡会话中发送消息', async () => {
        agent.saveSettings({ lite: true, plotContext: false, recall: false });
        await ask('测试无卡会话', [answer]);
        await until(() => agent.getHistory().some(turn => turn.text === answer), '回复存入历史');
      });
      await step('在对话中定制助手，回读热更新后的真实窗口', async () => {
        agent.saveSettings({ lite: false });
        const before = await vfs.readText(layout);
        sessionStorage.setItem(marker + '-before', before);
        await ask(customization, [
          [call('write', { path: layout + '#/title', content: '墨湾书桌' }),
            call('write', { path: layout + '#/shortcuts/-', content: JSON.stringify({ label: '写日记', draft: '今日见闻' }) }),
            call('read', { path: live })].join('\n'),
          '已改好标题并添加按钮。'
        ]);
        const current = JSON.parse(await vfs.readText(live));
        assert(current.title === '墨湾书桌' && current.shortcuts.at(-1) === '写日记', '对话修改没有应用');
        assert(mock.llmCalls.at(-1).at(-1).content.includes('墨湾书桌'), '实际窗口结果没有回传');
        assert($('#ra-foot-text').textContent.includes('累计输入约'), '缺少累计估算');
        if (innerWidth <= 640) {
          const bar = $('.ra-quick'), toggle = $('#ra-foot-toggle');
          assert(bar.scrollWidth <= bar.clientWidth && bar.scrollHeight <= bar.clientHeight + 1, '新增的第五个快捷键被裁切');
          assert(!$('#ra-foot-text').offsetHeight && toggle.offsetWidth, '手机底栏没有收起用量明细');
          toggle.click();
          assert($('#ra-foot-text').offsetHeight && toggle.getAttribute('aria-expanded') === 'true', '手机用量明细无法展开');
          toggle.click();
        }
        const trace = $('#ra-log details.ra-trace');
        assert(trace && !trace.open && trace.querySelectorAll('.ra-step[data-state="ok"]').length === 3, '连续成功的步骤没有收起');
        trace.querySelector('summary').click();
        assert(trace.open && trace.textContent.includes('回读一致'), '查看过程时丢失执行结果');
        trace.querySelector('summary').click();
        const record = (await agent.listRuns(10)).find(r => r.title === customization);
        assert(record && record.changes === 1, '同一设置文件应只记一次');
        sessionStorage.setItem(marker + '-run', record.id);
        const old = trace.textContent;
        await ask('再查一次标题和按钮', [
          [call('read', { path: live + '#/title' }), call('read', { path: live + '#/shortcuts' }),
            call('read', { path: 'assistant:/missing.json' })].join('\n'),
          '标题是墨湾书桌，写日记按钮也在。'
        ]);
        const records = document.querySelectorAll('#ra-log .ra-trace');
        assert(records.length === 2 && records[0].textContent === old && records[1].textContent.includes('墨湾书桌'), '第二轮步骤覆盖了上一轮的结果');
        assert($('#ra-log > .ra-step[data-state="bad"]') && !$('#ra-log .ra-step[data-state="run"]'), '失败步骤折叠或执行状态未结束');
      });
      await step('窗口任务只写完标题时中止，记录恢复所需的原话和回执', async () => {
        mock.replies.push(call('read', { path: layout }), call('write', { path: layout + '#/title', content: '中途靠岸' }));
        const task = '窗口改叫中途靠岸，保留原按钮，在最后加个记泊位，点一下只往草稿填‘今日泊位’。';
        const stopped = await agent.run(task, { onEvent(event) { if (event.type === 'outcome') agent.stop(); } });
        assert(stopped.aborted && stopped.task?.receipt?.hash && stopped.usage.mainRequests === 2, '没有停在已落盘的标题处');
        sessionStorage.setItem(marker + '-interrupted', stopped.runId);
      });
      if (!results.some(item => !item.ok)) {
        sessionStorage.setItem(marker, '1');
        location.reload();
        return;
      }
    } else {
      await step('刷新后恢复同一无卡会话及回复', async () => {
        await until(() => $('#ra-log')?.textContent.includes(answer), '无卡回复重载');
        assert(agent.getHistory().some(turn => turn.role === 'user' && turn.text === '测试无卡会话'), '未恢复用户消息');
        assert($('#ra-foot-text').textContent.includes('上轮主请求') && agent.getHistory().at(-1)?.usage?.mainRequests >= 2, '刷新后未恢复上轮用量');
      });
      await step('跨刷新续接后只补缺失按钮，任务仍可整轮撤销', async () => {
        const resumed = await agent.run('继续');
        assert(resumed.task?.resumed && resumed.runId === sessionStorage.getItem(marker + '-interrupted'), '未找到中止任务的断点');
        assert(resumed.steps.length === 1 && !resumed.usage.mainRequests && resumed.outcome?.visible, '未从当前状态恢复 ' + JSON.stringify(resumed.outcome || resumed.error));
        const current = JSON.parse(await vfs.readText(live));
        assert(current.title === '中途靠岸' && current.shortcuts.filter(x => x === '记泊位').length === 1, '续接后标题或按钮不符');
        assert((await agent.undo(resumed.runId)).restored.includes(layout), '跨刷新续接不可撤销');
      });
      await step('刷新后定制与快捷动作仍在，撤销后旧布局即时恢复', async () => {
        await until(() => $('#ra-text:not(:disabled)'), '等待助手恢复');
        const current = JSON.parse(await vfs.readText(live));
        assert(current.title === '墨湾书桌' && current.shortcuts.at(-1) === '写日记', '刷新后定制丢失');
        const before = mock.llmCalls.length;
        $('#reader-iii-agent .ra-quick button:last-child').click();
        assert($('#ra-text').value === '今日见闻' && mock.llmCalls.length === before, '草稿快捷键未本地执行');
        const undo = await agent.undo(sessionStorage.getItem(marker + '-run'));
        assert(undo.restored.includes(layout) && !undo.conflicts.length, '刷新后撤销失败 ' + JSON.stringify(undo));
        assert(await vfs.readText(layout) === sessionStorage.getItem(marker + '-before'), '撤销未恢复旧设置');
        assert($('.ra-name b').textContent !== '墨湾书桌' && $('#ra-text').value === '今日见闻', '撤销未热更新或丢失了草稿');
      });
    }
    const failures = report();
    document.title = failures.length ? 'SMOKE FAIL ' + failures.length : 'SMOKE PASS ' + results.length;
    return;
  }

  await step('启动期间没有报错', async () => {
    const errors = (window.__readerIIIProbe && window.__readerIIIProbe.errors || []).map((item) => item.text);
    assert(errors.length === 0, errors.join(' | ').slice(0, 300));
  });

  await step('启动后不调用模型，也不往正文提示词里放东西', async () => {
    await sleep(200);
    assert(mock.llmCalls.length === 0, '启动后就调用了模型');
    const injected = Object.entries(mock.prompts).filter(([, prompt]) => prompt && (prompt.text || prompt.content));
    assert(injected.length === 0, '启动后往正文注入了：' + injected.map(([id]) => id).join('、'));
  });

  await step('扩展菜单入口与 /yume3 命令', async () => {
    const item = await until(() => $('#reader-iii-menu'), '菜单入口');
    assert(item.matches('#extensionsMenu > div.list-group-item') && item.firstElementChild.matches('.extensionsMenuExtensionButton'), '扩展菜单条目必须匹配酒馆原生菜单与图标样式');
    assert(!$('#extensions_settings2 [id^="reader-iii"], #extensions_settings [id^="reader-iii"]'), '扩展设置页出现了多余的 Reader-III 入口');
    assert(mock.slash.some((command) => command.name === 'yume3'), '没有注册 /yume3');
  });

  await step('点菜单直接打开助手（<dialog> 顶层）', async () => {
    assert($('#reader-iii-menu').textContent.trim() === 'Reader-III', '菜单名称不对');
    assert(document.querySelectorAll('#extensionsMenu [id^="reader-iii"]').length === 1, '扩展菜单有重复的 Reader-III 入口');
    $('#reader-iii-menu').click();
    const overlay = await until(() => $('#reader-iii-agent')?.open && $('#reader-iii-agent'), '面板');
    assert(overlay.open, '面板没有处于打开状态');
    assert($('#ra-text') && $('#ra-send'), '缺少输入框或发送按钮');
    const rect = overlay.getBoundingClientRect();
    assert(rect.width > 200 && rect.height > 200, `面板尺寸异常 ${rect.width}x${rect.height}`);
    assert(!/undefined|\[object /.test(overlay.textContent), '面板文字里出现了 undefined：' + ($('#ra-foot-text')?.textContent || ''));
    assert($('#ra-tool-mode[data-mode="native"], #ra-tool-mode[data-mode="text"], #ra-tool-mode[data-mode="none"]'), '底栏没有显示工具调用方式');
    assert(document.documentElement.scrollWidth <= window.innerWidth + 1, '页面出现了横向滚动');
    return `${Math.round(rect.width)}×${Math.round(rect.height)} @ ${window.innerWidth}×${window.innerHeight}`;
  });

  await step('窗口任务漏按钮时自动补齐，真实点击保留草稿，不发送，重复委托和撤销有效', async () => {
    const input = await until(() => $('#ra-text:not(:disabled)'), '等待助手入口');
    const task = '窗口改叫旧港手记，保留原按钮，在最后加个记航线，点一下只往草稿填‘今天的航线是’。';
    const path = 'assistant:/ui.json', old = await vfs.readText(path), calls = mock.llmCalls.length;
    const draft = input.value;
    try {
      input.value = '原草稿';
      mock.replies.push(call('write', { path: path + '#/title', content: '旧港手记' }), '已经改好了。');
      const result = await agent.run(task, { remember: false });
      assert(result.outcome?.saved && result.outcome?.visible && !result.outcome.issues.length, '未核实实际窗口 ' + JSON.stringify(result.outcome || result.error));
      const button = await until(() => Array.from(document.querySelectorAll('[data-shortcut]:not(:disabled)')).find(b => b.textContent === '记航线'), '可用的草稿按钮');
      assert(button.getBoundingClientRect().width && button.getBoundingClientRect().height, '按钮没有实际尺寸');
      button.click();
      assert(input.value === '原草稿\n今天的航线是', '草稿应当只追加一次');
      const again = await agent.run(task, { remember: false });
      assert(again.changes === 0 && mock.llmCalls.length === calls + 2, '重复写入、发送或多发请求');
      assert((await agent.undo(result.runId)).restored.length === 1 && await vfs.readText(path) === old, '未恢复旧布局');
      assert(input.value === '原草稿\n今天的航线是', '撤销动了用户草稿');

      const entry = { label: '记航线', draft: '今天的航线是' };
      const duplicates = [entry, ...JSON.parse(old).shortcuts, entry];
      await vfs.write(path + '#/shortcuts', JSON.stringify(duplicates));
      const merged = await agent.run(task + '已经有记航线时只保留一个。', { remember: false });
      const buttons = await until(() => {
        const all = Array.from(document.querySelectorAll('[data-shortcut]'));
        return all.length === duplicates.length - 1 && all.every(b => !b.disabled) && all;
      }, '副本合并后的按钮全部可点击');
      assert(merged.outcome?.visible && buttons.at(-1)?.textContent === entry.label &&
        buttons.filter(b => b.textContent === entry.label).length === 1, '没有按要求合并完全相同的副本');
      assert(mock.llmCalls.length === calls + 2 && input.value === '原草稿\n今天的航线是', '合并副本动了草稿或额外请求模型');
      buttons.at(-1).click();
      assert(input.value === '原草稿\n今天的航线是\n今天的航线是' && mock.llmCalls.length === calls + 2, '合并后点击应只追加一次');
      const undo = await agent.undo(merged.runId);
      assert(undo.conflicts.length === 0 && JSON.stringify(JSON.parse(await vfs.readText(path)).shortcuts) ===
        JSON.stringify(duplicates), '合并后撤销未还原旧按钮及顺序');
    } finally {
      input.value = draft;
      if (await vfs.readText(path) !== old) await vfs.write(path, old);
    }
  });

  await step('本地记录按钮可点击，转为逐条记录后重复收楼不加账，重掷替换，暂停保留历史', async () => {
    const runtime = window.ReaderIII.skills, ctx = window.SillyTavern.getContext();
    const input = await until(() => $('#ra-text:not(:disabled)'), '等待助手对话可用');
    const draft = input.value, base = mock.chat.length, calls = mock.llmCalls.length;
    const layout = 'assistant:/ui.json', old = await vfs.readText(layout);
    const run = task => agent.run(task, { remember: false, confirm: async () => 'allow' });
    const push = mes => mock.chat.push({ is_user: true, mes: '下一站？' }, { name: '艾琳', is_user: false, mes }) - 1;
    const receive = floor => ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, floor, 'normal');
    let key;
    const rows = async () => ((await runtime.data(key))['log.jsonl'] || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
    try {
      input.value = '未发出的航行草稿';
      const made = await run('加一个「记航线」按钮，点一下把上一条回复记到「航线」。');
      key = made.outcome?.target;
      assert(key && runtime.get(key) && !runtime.status(key).enabled, '创建按钮未成功或擅自启用 ' + made.answer);
      const button = await until(() => Array.from(document.querySelectorAll('[data-shortcut]:not(:disabled)')).find(b => b.textContent === '记航线'), '可用的本地记录按钮');
      assert(button.getBoundingClientRect().width && button.getBoundingClientRect().height, '记录按钮不可见');
      push('从旧港出发。');
      button.click();
      await until(async () => (await rows())[0]?.text === '从旧港出发。', '点击写入最新回复');
      const started = await run('以后每条回复记一次航线。');
      assert(started.outcome?.target === key && runtime.status(key).levels.chat === true, '未在当前聊天复用已试跑的包 ' + started.answer);
      const floor = push('去北岸。');
      await receive(floor);
      await receive(floor);
      const saved = await rows();
      assert(saved.length === 2 && saved[1].text === '去北岸。', '收楼丢失或重复入账');
      mock.chat[floor].mes = '改去南岸。';
      await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, floor);
      const changed = await rows();
      assert(changed.length === 2 && changed[1].id === saved[1].id && changed[1].text === '改去南岸。', '重掷未更新原记录');
      mock.chat[floor].mes = '改去南岸码头。';
      await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_EDITED, floor);
      const edited = await rows();
      assert(edited.length === 2 && edited[1].id === saved[1].id && edited[1].text === '改去南岸码头。', '编辑未更新原记录');
      await run('暂停航线记录。');
      await receive(push('停靠西港。'));
      assert(!runtime.status(key).enabled && JSON.stringify(await rows()) === JSON.stringify(edited), '暂停未保留原记录');
      assert(input.value === '未发出的航行草稿' && mock.llmCalls.length === calls, '操作动了草稿或多发请求');
    } finally {
      mock.chat.splice(base);
      input.value = draft;
      if (await vfs.readText(layout) !== old) await vfs.write(layout, old);
      if (key && runtime.get(key)) {
        await runtime.enable(key, 'chat', null);
        await runtime.clearData(key);
        await runtime.remove(key);
      }
    }
  });

  await step('助手自定义主窗口实时生效，保留草稿，快捷动作本地运行，恢复默认', async () => {
    const runtime = window.ReaderIII.skills, panel = window.ReaderIII.packUi;
    const layout = 'assistant:/ui.json', css = 'assistant:/style.css', current = 'assistant:/live.json';
    const [old, style] = await Promise.all([vfs.readText(layout), vfs.readText(css)]);
    const input = await until(() => $('#ra-text:not(:disabled)'), '等待助手对话可用');
    const name = 'smoke-shortcut', path = 'assistant:/packs/' + name + '.json';
    const before = mock.llmCalls.length;
    try {
      const manifest = { schema: 'reader-ii-skill/1', name, scope: 'chat', defaults: { enabled: false },
        actions: [{ id: 'mark', label: '已读', steps: [{ id: 'set', type: 'set', path: 'state.seen', value: true }] }] };
      await runtime.install({ format: 'reader-ii-skill-bundle/1', files: { 'skill.json': JSON.stringify(manifest) } });
      await vfs.write(path, JSON.stringify({ enabled: true, shown: true }));
      await until(() => panel.visible(name), '助手启用行为包并显示面板');
      input.value = '保留草稿';
      await vfs.write(layout, JSON.stringify({ title: '旧港手记', placeholder: '写下航线', shortcuts: [
        { label: '加一行', draft: '船已靠岸' }, { label: '已读', skill: name, action: 'mark' }, { label: '说明', tab: 'guide' }
      ] }));
      await vfs.write(css, '& #ra-text { font-size: 21px !important; }');
      const ui = JSON.parse(await vfs.readText(current));
      assert(ui.open && ui.title === '旧港手记' && ui.placeholder === '写下航线', '标题、提示没有热更新');
      assert(ui.input.fontSize === '21px' && ui.customStyle, '输入字号未生效');
      assert(ui.shortcuts.join() === '加一行,已读,说明', '快捷动作未按顺序显示');
      $('[data-shortcut="0"]').click();
      assert(input.value === '保留草稿\n船已靠岸', '草稿丢失或未添加');
      $('[data-shortcut="1"]').click();
      await until(async () => (await panel.view(name)).state?.seen === true, '快捷按钮触发动作');
      assert(mock.llmCalls.length === before, '纯本地动作多发了请求');
      $('[data-shortcut="2"]').click();
      assert(JSON.parse(await vfs.readText(current)).tab === 'guide', '快捷切换页签未生效');
      agent.close();
      agent.open('chat');
      assert(input.value.includes('保留草稿') && $('#ra-text').placeholder === '写下航线', '重开窗口丢失定制或草稿');
    } finally {
      input.value = '';
      await vfs.write(css, style);
      await vfs.write(layout, old);
      if (runtime.get(name)) {
        await vfs.write(path, '{"enabled":null,"shown":false}');
        await runtime.remove(name);
      }
      agent.open('chat');
      await until(() => $('#ra-text:not(:disabled)'), '重载后对话可用');
    }
    assert($('#reader-iii-agent .ra-name b').textContent === JSON.parse(old).title, '未恢复标题');
  });

  await step('上一次运行留下的数据还在（刷新后）', async () => {
    /* 第一次打开时没有；跑过一遍再刷新，工作区标记与运行记录应当都在。 */
    const marker = await vfs.readText('ws:/smoke/标记.md');
    const runs = await agent.listRuns(10);
    return marker === null ? '首次运行，尚无旧数据' : `工作区标记在，运行记录 ${runs.length} 条`;
  });

  await step('对话：读 → 改 → 确认卡点「允许」→ 回答', async () => {
    const first = mock.llmCalls.length;
    const greeting = $('#ra-log [data-turn-id="greeting"]');
    if (greeting) {
      greeting.querySelector('[data-act="turn-edit"]').click();
      greeting.querySelector('textarea').value = '这里是修订后的欢迎语。';
      greeting.querySelector('[data-act="turn-save"]').click();
      await until(() => greeting.querySelector('.ra-msg-text')?.textContent === '这里是修订后的欢迎语。', '保存欢迎语');
    }
    await ask('把王都人口改成三十万', [
      '我先看看这个条目。\n' + call('read', { path: 'wb:/设定集/王都' }),
      call('edit', { path: 'wb:/设定集/王都', old: '人口十万', new: '人口三十万' }),
      '已经把王都的人口改成三十万了。',
    ], 'allow');
    assert(/人口三十万/.test(capital()), '世界书没有被修改：' + capital());
    assert(/已经把王都的人口改成三十万了/.test($('#ra-log').textContent), '面板里没有出现最终回答');
    assert(/【核心工具】/.test(mock.llmCalls[first][0].content), '系统提示词里没有核心工具');
    if (greeting) assert(mock.llmCalls[first].some(turn => turn.role === 'assistant' && turn.content === '这里是修订后的欢迎语。'), '第一轮没有收到已编辑的欢迎语');
  });

  await step('双方气泡支持编辑、保存、取消，重开后保留原角色与工具记录', async () => {
    const calls = mock.llmCalls.length;
    for (const [role, newText] of [['user', '请核对王都人口。'], ['ai', '核对完毕，人口三十万。']]) {
      const node = Array.from(document.querySelectorAll('#ra-log .ra-' + role + '[data-turn-id]')).at(-1);
      const original = node.querySelector('.ra-msg-text').textContent;
      node.querySelector('[data-act="turn-edit"]').click();
      node.querySelector('textarea').value = '放弃的修改';
      node.querySelector('[data-act="turn-cancel"]').click();
      assert(node.querySelector('.ra-msg-text').textContent === original, '取消编辑后原文有误');
      node.querySelector('[data-act="turn-edit"]').click();
      node.querySelector('textarea').value = newText;
      node.querySelector('[data-act="turn-save"]').click();
      await until(() => node.querySelector('.ra-msg-text')?.textContent === newText, '保存消息');
    }
    assert(mock.llmCalls.length === calls && capital().includes('人口三十万'), '编辑触发了模型或工具');
    assert($('#ra-log .ra-step[data-state="ok"]'), '编辑后丢失本轮工具详情');
    agent.close();
    agent.open('chat');
    await until(() => $('#ra-text:not(:disabled)') && $('#ra-log').textContent.includes('用过的工具'), '从 IndexedDB 重载历史工具记录');
    const [user, ai] = agent.getHistory().slice(-2);
    assert(user.text === '请核对王都人口。' && ai.text === '核对完毕，人口三十万。', '重开后消息不符');
    assert(ai.tools.includes('edit') && $('#ra-log').textContent.includes('用过的工具'), '重开后丢失工具记录');
  });

  await step('对话：确认卡点「拒绝」不会写入', async () => {
    const before = mock.llmCalls.length;
    await ask('再改成一万', [call('edit', { path: 'wb:/设定集/王都', old: '人口三十万', new: '人口一万' }), '你没有同意，我没有改。'], 'deny');
    assert(mock.llmCalls[before].some(turn => turn.role === 'user' && turn.content === '请核对王都人口。'), '下一轮缺少修订后的用户消息');
    assert(mock.llmCalls[before].some(turn => turn.role === 'assistant' && turn.content.includes('核对完毕，人口三十万。')), '下一轮缺少修订后的助手消息');
    assert(/人口三十万/.test(capital()), '被拒绝的修改还是写进去了');
  });

  await step('没有写入回执时只纠正一次，对话和历史保留真实缺项', async () => {
    const task = '窗口改叫新潮码头，保留原按钮，在最后加个补记里程，点一下只往草稿填「本次里程」。';
    const claim = '已经全部完成了。还需要别的吗？';
    const before = await vfs.readText('assistant:/ui.json');
    const calls = mock.llmCalls.length, queued = mock.replies.length;
    try {
      await ask(task, [claim, claim]);
      const reply = agent.getHistory().at(-1);
      assert(reply.role === 'assistant' && /尚未核实.*缺少.*补记里程/.test(reply.text), '没有据实报告按钮缺失 ' + reply.text);
      assert($('#ra-log').textContent.includes('修改尚未核实') && !$('#ra-log').textContent.includes(claim), '对话渲染了错误交付');
      assert(mock.llmCalls.length === calls + 2 && !JSON.stringify(mock.llmCalls.at(-1)).includes(claim), '错误交付被重放或纠偏次数异常');
      assert(await vfs.readText('assistant:/ui.json') === before, '只核验时不应改变布局');
    } finally {
      mock.replies.splice(queued);
    }
  });

  await step('编辑框「发送」：停止后改好要求重发，被停的一轮删掉，模型收到改后的原话', async () => {
    const wrong = '贴错的要求：把王都改名为南都';
    const right = '改好的要求：只读一下王都条目';
    const answer = '按改好的要求看过了，王都位于北方。';
    let release = null;
    mock.replies.push(() => new Promise((resolve) => { release = resolve; }));
    (await until(() => $('#ra-text:not(:disabled)'), '输入框')).value = wrong;
    $('#ra-send').click();
    await until(() => release && $('#ra-send').textContent === '停止', '开始运行');
    $('#ra-send').click();
    release('（停止之后才到的回复）');
    await until(() => !agent.isBusy(), '停止本轮', 15000);
    await sleep(60);
    const stopped = agent.getHistory().slice(-2);
    assert(stopped[0].text === wrong && stopped[1].interrupted === 'aborted', '停止后没有留下原话与停止说明');
    const node = Array.from(document.querySelectorAll('#ra-log .ra-user[data-turn-id]')).at(-1);
    assert(node.dataset.turnId === stopped[0].id, '被停的那条没有变成可编辑');
    const aiNode = Array.from(document.querySelectorAll('#ra-log .ra-ai[data-turn-id]')).at(-1);
    aiNode.querySelector('[data-act="turn-edit"]').click();
    assert(!aiNode.querySelector('[data-act="turn-send"]'), '夜梦的消息不该有「发送」');
    aiNode.querySelector('[data-act="turn-cancel"]').click();
    const asked = [];
    const realConfirm = window.confirm;
    window.confirm = (text) => { asked.push(String(text)); return true; };
    try {
      node.querySelector('[data-act="turn-edit"]').click();
      node.querySelector('textarea').value = right;
      mock.replies.push(answer);
      const before = mock.llmCalls.length;
      node.querySelector('[data-act="turn-send"]').click();
      await until(() => mock.llmCalls.length > before && !agent.isBusy() && node.querySelector('[data-act="turn-edit"]'), '重新发送这一轮', 15000);
      assert(!asked.length, '只删停止说明时不该再问：' + asked.join(' / '));
      const sent = mock.llmCalls[before];
      assert(sent.at(-1).role === 'user' && sent.at(-1).content === right, '模型收到的最后一条不是改后的要求');
      assert(!JSON.stringify(sent).includes(wrong) && !/中途停止/.test(JSON.stringify(sent)), '模型仍收到旧要求或停止说明');
      const tail = agent.getHistory().slice(-2);
      assert(tail[0].id === stopped[0].id && tail[0].text === right && tail[1].text === answer, '重发后的记录不对');
      assert(!$('#ra-log').textContent.includes(wrong) && $('#ra-log').textContent.includes(answer), '面板里的消息不对');
      /* 后面已有完整回复时先问一句；取消就什么都不动。 */
      node.querySelector('[data-act="turn-edit"]').click();
      node.querySelector('textarea').value = '不会发出去的修改';
      window.confirm = (text) => { asked.push(String(text)); return false; };
      node.querySelector('[data-act="turn-send"]').click();
      await sleep(60);
      assert(asked.length === 1 && /1 条回复/.test(asked[0]), '要删完整回复时没有先确认：' + asked.join(' / '));
      const sentAfterCancel = mock.llmCalls.slice(before + 1).filter((msgs) => !/^整理真实用户与夜梦助手的交流/.test(String(msgs?.[0]?.content || '')));
      assert(!sentAfterCancel.length && agent.getHistory().slice(-1)[0].text === answer, '取消确认后仍然改动了记录');
      node.querySelector('[data-act="turn-cancel"]').click();
      assert(node.querySelector('.ra-msg-text').textContent === right, '取消后原文有误');
    } finally { window.confirm = realConfirm; }
  });

  await step('对话：从受阻操作进入权限档位，保存后返回原任务', async () => {
    const previous = agent.getSettings().mode;
    agent.saveSettings({ mode: 'readonly' });
    const original = capital();
    mock.replies.push(call('edit', { path: 'wb:/设定集/王都', old: '人口三十万', new: '人口九万' }), '保留原文。');
    $('#ra-text').value = '修改前让我看一下权限';
    $('#ra-send').click();
    try {
      const open = await until(() => $('#ra-log [data-review="settings"]'), '档位调整入口');
      assert(open.closest('.ra-confirm').textContent.includes('wb:/设定集/王都'), '没有显示实际操作目标');
      open.click();
      const mode = $('#ra-agent-card [data-s="a.mode"]');
      assert(document.activeElement === mode && mode.value === 'readonly', '没有定位到权限档位');
      mode.value = previous;
      $('#reader-iii-agent [data-act="save-settings"]').click();
      assert($('#reader-iii-agent [data-pane="chat"]').classList.contains('is-on'), '保存设置后没有返回对话');
      $('#ra-log [data-review="retry"]').click();
      await sleep(50);
      assert(agent.isBusy() && !$('#ra-log [data-answer="allow"]'), '模拟点击触发了待执行的写入');
      $('#ra-log [data-review="skip"]').click();
      await until(() => !agent.isBusy(), '结束本次权限等待');
      assert(capital() === original, '跳过后仍然写入');
    } finally {
      if (agent.isBusy()) $('#ra-send').click();
      agent.saveSettings({ mode: previous });
    }
  });

  await step('沙箱脚本 run_js（隔离 iframe）', async () => {
    const before = mock.llmCalls.length;
    /* 沙箱里伸手去够酒馆应当被浏览器拦下（跨源）。 */
    const code = 'let reach; try { reach = typeof parent.SillyTavern; } catch (error) { reach = "blocked"; } console.log("reach=" + reach); return 6 * 7;';
    await ask('算一下', [call('run_js', { code }), '是 42。']);
    const feedback = mock.llmCalls[before + 1].at(-1).content;
    assert(/status="ok"/.test(feedback) && /返回：42/.test(feedback), feedback.slice(0, 300));
    assert(/reach=blocked/.test(feedback), '沙箱竟然能碰到酒馆页面：' + feedback.slice(0, 200));
    assert(!document.querySelector('iframe[sandbox]'), '沙箱 iframe 没有清理');
    return feedback.match(/输出：\n([^\n]*)/)?.[1] || '';
  });

  await step('工具轮数：从对话底栏保存，触顶可在当前任务中选择汇总', async () => {
    $('#ra-tool-mode').click();
    const budget = await until(() => $('#ra-tools-card [data-s="a.maxSteps"]'), '每项任务的工具轮数');
    assert(Number(budget.max) >= 200, '大任务预算不可选');
    budget.value = '1';
    $('#reader-iii-agent [data-act="save-settings"]').click();
    $('#reader-iii-agent [data-tab="chat"]').click();
    assert(/1 轮$/.test($('#ra-tool-mode').textContent), '对话底栏没有更新');
    const before = capital();
    mock.replies.push(call('read', { path: 'wb:/设定集/王都' }), call('edit', { path: 'wb:/设定集/王都', old: '人口三十万', new: '人口九万' }), '已按要求汇总。');
    $('#ra-text').value = '读完还想写时先等我决定';
    $('#ra-send').click();
    try {
      const proceed = await until(() => $('#ra-log [data-budget="continue"]'), '预算用完的选择');
      assert(proceed.closest('.ra-confirm').textContent.includes('edit'), '没有显示待执行工具');
      proceed.click();
      await sleep(60);
      assert(agent.isBusy() && $('#ra-log [data-budget="continue"]'), '脚本模拟的点击追加了轮数');
      $('#ra-log [data-budget="finish"]').click();
      await until(() => !agent.isBusy(), '汇总完成');
      assert(capital() === before && $('#ra-log').textContent.includes('已按要求汇总'), '汇总时执行了待处理的改动或未回复');
    } finally { if (agent.isBusy()) $('#ra-send').click(); }
  });

  await step('IndexedDB：运行日志与工作区落盘', async () => {
    const runs = await agent.listRuns(10);
    assert(runs.length >= 1 && runs[0].changes >= 0, '没有运行记录');
    await vfs.write('ws:/smoke/标记.md', '冒烟 ' + Date.now(), null);
    assert(/^冒烟 /.test(await vfs.readText('ws:/smoke/标记.md')), '工作区读不回来');
    const databases = indexedDB.databases ? await indexedDB.databases() : null;
    if (databases) assert(databases.some((item) => item.name === 'reader_iii_agent_v1'), '没有创建 IndexedDB 数据库（走了内存退路）');
    return databases ? 'reader_iii_agent_v1 已创建' : '浏览器不支持 databases()，未确认';
  });

  await step('设置页：权限档位与确认方式可见、可保存', async () => {
    $('#reader-iii-agent [data-tab="settings"]').click();
    const mode = await until(() => $('#reader-iii-agent [data-s="a.mode"]'), '权限档位下拉');
    assert(mode.options.length === 4, '权限档位应有四档');
    assert($('#reader-iii-agent [data-s="a.approval"]') && $('#reader-iii-agent [data-s="a.plotContext"]') && $('#reader-iii-agent [data-s="a.lite"]'), '缺少确认方式 / 剧情 / 轻聊开关');
    mode.value = 'tavern';
    $('#ra-tools-card [data-s="a.maxSteps"]').value = '200';
    $('#reader-iii-agent [data-act="save-settings"]').click();
    await sleep(80);
    assert(agent.getSettings().mode === 'tavern', '保存后档位没变');
    assert(agent.getSettings().maxSteps === 200, '较大的预算没有生效');
    assert(window.SillyTavern.getContext().extensionSettings.reader_iii?.agent?.mode === 'tavern', '设置没有写进 extension_settings');
  });

  await step('设置页：改动记录里点「撤销」恢复世界书', async () => {
    const button = await until(() => $('#ra-runs [data-act="undo-run"]'), '撤销按钮');
    const rows = document.querySelectorAll('#ra-runs [data-act="undo-run"]').length;
    button.click();
    await until(() => /人口十万/.test(capital()), '世界书恢复', 5000);
    await until(() => document.querySelectorAll('#ra-runs [data-act="undo-run"]').length < rows, '记录刷新', 5000);
    return $('[data-ra-status="settings"]')?.textContent || '';
  });

  await step('对话创建行为包，自动补齐启用和显示，试跑、实际点击及撤销', async () => {
    // 两种宿主共用 IndexedDB。正式点击写下的状态独立于安装记录，各自用一个包。
    const name = withHelper ? 'smoke-reading-helper' : 'smoke-reading-native';
    const path = 'ws:/skills/' + name + '/skill.json', setting = 'assistant:/packs/' + name + '.json';
    const manifest = { schema: 'reader-ii-skill/1', name, title: '已读标记', scope: 'chat', defaults: { enabled: false },
      actions: [{ id: 'mark', label: '标为已读', steps: [{ id: 'mark', type: 'set', path: 'state.seen', value: true }] }] };
    const before = mock.llmCalls.length, panel = window.ReaderIII.packUi;
    const done = '行为包已启用，面板已显示。';
    mock.replies.push(
      call('write', { path, content: JSON.stringify(manifest) }) + '\n' + call('skill_run', { name, action: 'mark', dryRun: true }),
      done, // 这一版少了启用和显示
      call('write', { path: setting, content: '{"enabled":true,"shown":true}' }) + '\n' + call('skill_status', { name }),
      done
    );
    const result = await agent.run('给我做个已读行为包，试跑后启用并显示面板。', { confirm: async () => 'allow', remember: false });
    try {
      assert(result.answer === done && !result.unverified && result.steps.every(s => s.ok), JSON.stringify(result.steps).slice(0, 700));
      assert(mock.llmCalls.length === before + 4 && mock.llmCalls[before + 2].at(-1).content.includes(setting), '缺少针对当前包的纠偏');
      assert(panel.visible(name), '启用后没有挂载面板入口');
      assert(!(await panel.view(name)).state?.seen, '试跑提前改变了已读状态');
      agent.close();
      const unit = await until(() => document.querySelector('.rp-pack[data-pack="' + name + '"]'), '已读面板');
      if (unit.querySelector('.rp-panel').hidden) unit.querySelector('.rp-ball').click();
      const mark = await until(() => unit.querySelector('[data-k="rp-act"][data-id="mark"]:not(:disabled)'), '已读按钮');
      mark.click();
      await until(async () => (await panel.view(name)).state?.seen === true, '点击后状态写入');
      assert(mock.llmCalls.length === before + 4, '本地标记不应调用模型');
    } finally {
      mock.replies.length = 0;
      const undo = await agent.undo(result.runId);
      agent.open('settings');
      assert(undo.restored.includes(path) && undo.restored.includes(setting) && !undo.conflicts.length, '行为包未完整撤销');
    }
  });

  await step('记忆页能渲染', async () => {
    $('#reader-iii-agent [data-tab="memory"]').click();
    await until(() => ($('#reader-iii-agent [data-pane="memory"] .ra-scroll')?.children.length || 0) > 0, '记忆页内容');
  });

  await step('设置页：手动不选剧情来源可以保存，总开关与提示词独立生效', async () => {
    const previous = agent.getSettings();
    const field = (key) => $('#reader-iii-agent [data-s="' + key + '"]');
    const personaText = '冒烟读者人格：以翻书声作开场。';
    const systemText = '冒烟助手专用：谈话结束时道声晚安。';
    try {
      $('#reader-iii-agent [data-tab="settings"]').click();
      const source = await until(() => $('#ra-plot-mode'), '剧情来源设置');
      assert(source.value === 'auto' && field('a.plotContext').checked, '新设置应默认开启自动读取');
      assert(['baibai', 'shujuku', 'lwb', 'worldengine'].every((id) => $('#ra-plot-options [value="' + id + '"]')), '剧情来源选项不全');
      source.value = 'manual';
      source.dispatchEvent(new Event('change', { bubbles: true }));
      assert(!$('#ra-plot-options').hidden && field('a.plotContext').checked, '手动模式未显示或意外切换了总开关');
      field('personaPrompt').value = personaText;
      field('a.assistantSystemPrompt').value = systemText;
      $('#reader-iii-agent [data-act="save-settings"]').click();
      agent.close();
      agent.open('settings');
      await until(() => field('personaPrompt'), '重开助手设置');
      assert($('#ra-plot-mode').value === 'manual' && field('a.plotContext').checked && agent.getSettings().plotSources.length === 0, '重新打开后剧情开关或来源有误');
      assert(field('personaPrompt').value === personaText && field('a.assistantSystemPrompt').value === systemText, '重新打开后丢失提示词');

      const before = mock.llmCalls.length;
      const reply = await agent.run('测试人格提示词', { lite: true, remember: false });
      assert(!reply.error && mock.llmCalls.length === before + 1, '助手请求失败：' + reply.error);
      const system = mock.llmCalls[before][0].content;
      assert(system.includes(personaText), '覆写的读者人格提示词没有进系统提示词');
      assert(system.includes(systemText), '助手专用系统提示词没有进系统提示词');
    } finally {
      agent.saveSettings(previous);
      agent.close();
      agent.open('memory');
    }
  });

  await step('插件：读取作者文件、添加摘要函数、重新扫描并一起使用两份剧情记忆', async () => {
    const previous = agent.getSettings();
    window.SmokeNotes = { first: () => '灯塔改用蓝光', second: () => '学徒收到回信' };
    try {
      agent.open('settings');
      const mode = await until(() => $('#ra-plot-mode'), '选择剧情来源');
      await until(() => /broken-notes.*id/.test($('#ra-conn-problems').textContent), '首次扫描指出插件和出错字段');
      mode.value = 'manual';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
      const draft = $('#ra-persona-prompt');
      draft.value = '未保存的人格草稿';
      $('#ra-conn-json').value = '未提交的另一个对接草稿';
      const manifest = { id: 'smoke_notes', title: '灯塔记录', detect: 'SmokeNotes.first', brief: 'SmokeNotes.first' };
      const files = new DataTransfer();
      files.items.add(new File([JSON.stringify(manifest)], 'connector.json', { type: 'application/json' }));
      $('#ra-conn-file').files = files.files;
      $('#ra-conn-file').dispatchEvent(new Event('change', { bubbles: true }));
      const first = await until(() => $('[data-plot-source][value="smoke_notes"]'), '从 JSON 导入摘要来源');
      first.click();
      $('[data-act="conn-goto-source"]').click();
      assert($('#ra-conn-source').open, '从剧情设置未能打开添加来源');
      $('#ra-source-name').value = '学徒笔记';
      $('#ra-source-method').value = 'window.SmokeNotes.second';
      $('[data-act="conn-source-add"]').click();
      const id = agent.scanConnectors().find((row) => row.title === '学徒笔记').id;
      const second = '[data-plot-source][value="' + id + '"]';
      $(second).click();
      $('[data-act="conn-scan"]').click();
      await until(() => /扫描完成/.test($('#ra-conn-note').textContent), '重新扫描');
      assert(/broken-notes.*id/.test($('#ra-conn-problems').textContent), '重新扫描后丢失无效对接的原因');
      const toggle = '[data-conn="smoke_notes"] [data-act="conn-toggle"]';
      $(toggle).click();
      assert(/未接入|停用/.test($('[data-plot-source][value="smoke_notes"]').closest('label').textContent), '已停用来源未标注状态');
      $('[data-plot-source][value="smoke_notes"]').click();
      $('[data-plot-connector="smoke_notes"] [data-act="conn-toggle"]').click();
      assert($('[data-plot-source][value="smoke_notes"]').checked && $(second).checked, '接入并选用应直接勾选该来源并保留其他多选');
      assert(draft === $('#ra-persona-prompt') && draft.value === '未保存的人格草稿' && $('#ra-conn-json').value === '未提交的另一个对接草稿', '插件操作覆盖了其他草稿');
      $('#reader-iii-agent [data-act="save-settings"]').click();
      agent.close();
      agent.open('settings');
      assert($('[data-plot-source][value="smoke_notes"]').checked && $(second).checked, '重开丢失多选');
      const before = mock.llmCalls.length;
      await agent.run('你记得哪些事？', { lite: true, remember: false });
      const system = mock.llmCalls[before][0].content;
      assert(system.includes('灯塔改用蓝光') && system.includes('学徒收到回信'), '模型没有同时收到两份剧情');
    } finally {
      agent.saveSettings(previous);
      delete window.SmokeNotes;
      agent.close();
      agent.open('memory');
    }
  });

  await step('各挂载点可列出、角色卡可保存', async () => {
    const mounts = (await vfs.list('', {})).items.map((item) => item.name);
    const listed = [];
    for (const mount of mounts) {
      if (!withHelper && /^(script|preset):/.test(mount)) continue;   /* 这两个只有酒馆助手提供 */
      await vfs.list(mount, { limit: 5 });
      listed.push(mount);
    }
    await vfs.write('card:/description.md', '酒馆的老板娘，红发。', null);
    assert(mock.posts.some((post) => post.url === '/api/characters/merge-attributes' && post.body.description === '酒馆的老板娘，红发。'), '角色卡没有提交保存');
    assert(/已创建|reader_iii|\d/.test(await vfs.readText('page:/env.json')), 'page:/env.json 读取失败');
    assert((await vfs.grep('chat:/', '艾琳', {})).total >= 1, '聊天检索没有命中');
    return listed.join(' ');
  });

  await step('轻聊与关闭后再打开', async () => {
    agent.saveSettings({ lite: true });
    window.ReaderIII.agent.close();
    assert(!$('#reader-iii-agent').open, '面板没有关上');
    window.ReaderIII.agent.open('chat');
    const before = mock.llmCalls.length;
    await ask('晚上好', ['晚上好，作家先生。']);
    assert(!/【核心工具】/.test(mock.llmCalls[before][0].content), '轻聊模式不该带工具');
    assert(/晚上好，作家先生/.test($('#ra-log').textContent), '没有显示回答');
    agent.saveSettings({ lite: false, mode: 'card' });
  });

  await step('设置页：只检查版本（本机当假远端）', async () => {
    $('#reader-iii-agent [data-tab="settings"]').click();
    const box = await until(() => $('#ra-upd-remotes'), '更新源输入框');
    box.value = location.origin + '/';
    $('#reader-iii-agent [data-act="upd-remotes"]').click();
    assert(window.ReaderIII.updates.getSettings().remotes[0] === location.origin + '/', '更新源没有保存');
    $('#reader-iii-agent [data-act="upd-check"]').click();
    const checked = await until(() => { const text = $('#ra-upd-out')?.textContent || ''; return /已是最新|检查失败|有新版本|还新/.test(text) && text; }, '检查更新的结果');
    assert(/已是最新/.test(checked), '本机与扩展是同一版本，应当显示已是最新：' + checked.slice(0, 160));
    assert(!document.querySelector('[data-act="upd-inspect"], [data-act="upd-apply"], #ra-upd-scope'), '仍有旧组件更新入口');
  });

  /* ---------- 联网、MCP、后端伴侣（交接 0.6 乙组）；假对端在 host.html 里 ---------- */
  await step('沙箱脚本不能联网（CSP + Worker）', async () => {
    $('#reader-iii-agent [data-tab="chat"]').click();
    const before = mock.llmCalls.length;
    /* 本机的静态服务器是连得上的：没有 CSP 的话这个请求会成功。Worker 里没有 document。 */
    const target = location.origin + '/manifest.json';
    const code = `let net; try { await fetch(${JSON.stringify(target)}, { mode: 'no-cors' }); net = 'reached'; } catch (error) { net = 'blocked'; } return net + '/' + typeof document;`;
    await ask('再算一下', [call('run_js', { code }), '算完了。']);
    const feedback = mock.llmCalls[before + 1].at(-1).content;
    assert(/返回：blocked\/undefined/.test(feedback), feedback.slice(0, 300));
  });

  await step('联网：陌生主机先问，可按主机记住；网页转成正文并留在 web:/', async () => {
    const before = mock.llmCalls.length;
    mock.replies.push(call('web_fetch', { url: 'https://docs.smoke.test/page' }), '读完了。');
    const input = await until(() => $('#ra-text'), '输入框');
    input.value = '读一下那个页面';
    $('#ra-send').click();
    const card = await until(() => $('#ra-log .ra-confirm [data-answer="always"]')?.closest('.ra-confirm'), '确认卡');
    assert(/要向外面发请求/.test(card.textContent), '确认卡没有说明这是联网：' + card.textContent.slice(0, 80));
    assert(/本次对话都允许访问 docs\.smoke\.test/.test(card.textContent), '确认卡上没有按主机记住的按钮');
    card.querySelector('[data-answer="always"]').click();
    await until(() => !window.ReaderIII.agent.isBusy(), '本轮结束', 15000);
    const feedback = mock.llmCalls[before + 1].at(-1).content;
    assert(/《冒烟文档》/.test(feedback) && /# 安装/.test(feedback), '网页没有转成正文：' + feedback.slice(0, 300));
    assert(/\[下载页\]\(https:\/\/docs\.smoke\.test\/dl\)/.test(feedback), '链接没有转成绝对地址：' + feedback.slice(0, 300));
    assert(/```\nnpm i reader\n```/.test(feedback), '代码块没有保留：' + feedback.slice(0, 300));
    assert(!/导航栏|页脚|injected/.test(feedback), '导航、页脚或脚本混进了正文');
    const cached = await vfs.list('web:/', {});
    assert(cached.items.length === 1 && mock.web.hits.length === 1, '缓存或请求次数不对');
    /* 同一主机第二次不再问。 */
    await ask('再读另一页', [call('web_fetch', { url: 'https://docs.smoke.test/other' }), '读完了。']);
    assert(mock.web.hits.length === 2, '第二次访问没有发出');
    assert(document.querySelectorAll('#ra-log .ra-confirm [data-answer]').length === 0, '同一主机又问了一次');
    return cached.items[0].name;
  });

  await step('GitHub：直达只读或推送授权页，粘贴后验证，错误令牌保留旧设置', async () => {
    $('#reader-iii-agent [data-tab="settings"]').click();
    const card = await until(() => $('#ra-net-card'), '联网设置');
    const links = Array.from(card.querySelectorAll('a'), (link) => new URL(link.href));
    assert(links.length === 2 && links.every((url) => url.origin === 'https://github.com' && url.pathname === '/settings/personal-access-tokens/new'), '未直达细粒度令牌创建页');
    assert(links.map((url) => url.searchParams.get('contents')).join(',') === 'read,write', '未按用途预填仓库权限');
    const paste = (value) => {
      const input = $('#ra-net-token');
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    };
    const token = () => JSON.parse(localStorage.getItem('reader_iii_secrets_v1') || '{}')['github.token'];
    const hosts = $('#ra-net-hosts');
    hosts.value += '\nsmoke.example.com';
    paste('smoke-valid-token');
    await until(() => /已验证并保存.*smoke-reader/.test($('#ra-github-note')?.textContent || ''), '显示 GitHub 账号');
    assert(token() === 'smoke-valid-token' && $('#ra-net-token').value === '', '验证成功后没有保存或清空输入框');
    paste('smoke-invalid-token');
    await until(() => $('#ra-github-note')?.classList.contains('is-bad'), '无效令牌提示');
    $('#ra-net-card [data-act="net-save"]').click();
    assert(token() === 'smoke-valid-token', '无效令牌替换了旧令牌');
    assert(agent.getSettings().web.allowHosts.includes('smoke.example.com'), '验证令牌时丢掉了待保存的网站设置');
    assert(!JSON.stringify(window.SillyTavern.getContext().extensionSettings).includes('smoke-valid-token'), 'GitHub 令牌进了酒馆设置');
    const clear = $('#ra-net-card [data-act="net-token-clear"]');
    clear.click(); clear.click();
    assert(!token(), '本机令牌未清除');
  });

  await step('TauriTavern MCP：设置页自动列出服务，选中一项后才读取工具', async () => {
    const discovered = [];
    let offline = true;
    const id = '12345678-0000-4000-8000-000000000abc';
    window.__TAURITAVERN__ = { api: { mcp: { servers: {
      list: async () => {
        if (offline) throw new Error('酒馆服务暂时离线');
        return { servers: [{ id, displayName: '天气工具', state: 'active', toolPermissions: { forecast: 'ask' } }] };
      },
      discover: async key => {
        discovered.push(key);
        return { tools: [{ nativeName: 'forecast', permission: 'ask', inputSchema: { type: 'object' } }] };
      },
    }, tools: { testCall: () => { throw new Error('设置页不应执行工具'); } } } } };
    try {
      $('#reader-iii-agent [data-tab="chat"]').click();
      $('#reader-iii-agent [data-tab="settings"]').click();
      const row = '#ra-mcp [data-mcp="' + id + '"]';
      await until(() => $('#ra-mcp-tt')?.textContent.includes('酒馆服务暂时离线'), '自动扫描显示宿主读取失败原因');
      offline = false;
      $('#ra-mcp-tt [data-act="mcp-tt-scan"]').click();
      const connect = await until(() => $(row + ' [data-act="mcp-tt-connect"]'), '重新读取后发现天气工具');
      assert(!$('#ra-mcp-tt').textContent.includes('读取失败'), '重试成功后仍然提示读取失败');
      assert(discovered.length === 0 && !$('#ra-mcp-manual').open, '扫描时自动接入服务或打开手动配置');
      connect.click();
      const disable = await until(() => $(row + ' [data-act="mcp-tt-remove"]'), '完成接入');
      assert(discovered.join() === id && /forecast/.test($(row).textContent), '没有显示所选服务的工具');
      disable.click();
      await until(() => !$(row + ' [data-act="mcp-tt-remove"]'), '助手停用工具箱');
      assert($(row + ' [data-act="mcp-tt-connect"]'), '停用影响了宿主的登记');
    } finally { delete window.__TAURITAVERN__; }
  });

  await step('MCP：粘贴 JSON 添加服务器 → 工具箱 → 调用 → 删除（密钥不进酒馆设置）', async () => {
    $('#reader-iii-agent [data-tab="settings"]').click();
    const box = await until(() => $('#ra-mcp-json'), 'MCP 输入框');
    $('#ra-mcp-manual summary').click();
    assert($('#ra-mcp-manual').open && box.offsetHeight > 0, '手动 MCP 导入没有展开');
    assert($('#ra-net-card') && $('#ra-comp-card'), '设置页缺少「联网」或「后端伴侣」卡');
    assert(!/undefined|\[object /.test($('#reader-iii-agent [data-pane="settings"]').textContent), '设置页文字里出现了 undefined');
    box.value = JSON.stringify({ mcpServers: { smoke: { url: 'https://mcp.smoke.test/mcp', headers: { Authorization: 'Bearer s3cret-smoke' } } } });
    $('#reader-iii-agent [data-act="mcp-add"]').click();
    await until(() => /2 个工具/.test($('#ra-mcp')?.textContent || ''), 'MCP 工具目录', 10000);
    assert(/已添加，2 个工具/.test($('#ra-mcp-note')?.textContent || ''), '没有显示添加结果：' + ($('#ra-mcp-note')?.textContent || ''));
    assert(mock.mcp.seen[0].auth === 'Bearer s3cret-smoke', '请求头没有带上密钥');
    assert(mock.mcp.seen.at(-1).session === 'smoke-session', '后续请求没有带会话标识');
    const settingsText = JSON.stringify(window.SillyTavern.getContext().extensionSettings);
    assert(!settingsText.includes('s3cret-smoke') && /"smoke"/.test(settingsText), '密钥进了酒馆设置，或服务器没有保存');
    assert((localStorage.getItem('reader_iii_secrets_v1') || '').includes('s3cret-smoke'), '密钥没有存到本机');
    assert(agent.listToolsets().some((set) => set.name === 'mcp/smoke'), '没有登记成工具箱');
    $('#reader-iii-agent [data-tab="chat"]').click();
    const before = mock.llmCalls.length;
    await ask('用一下那个工具', [call('mcp_smoke_echo', { text: '夜梦' }), '调用完了。'], 'allow');
    const feedback = mock.llmCalls[before + 1].at(-1).content;
    assert(/echo: \{"text":"夜梦"\}/.test(feedback), feedback.slice(0, 300));
    assert(/- mcp\/smoke：/.test(mock.llmCalls[before][0].content), '工具箱目录里没有这个服务器');
    $('#reader-iii-agent [data-tab="settings"]').click();
    (await until(() => $('#ra-mcp [data-mcp="smoke"] [data-act="mcp-del"]'), '删除按钮')).click();
    (await until(() => $('#ra-mcp [data-mcp="smoke"] [data-act="mcp-del"][data-armed="1"]'), '二次确认')).click();
    await until(() => !$('#ra-mcp [data-mcp="smoke"]'), '服务器从列表里消失');
    assert(!agent.listToolsets().some((set) => set.name === 'mcp/smoke') && agent.getSettings().mcp.servers.length === 0, '删除后还留着');
    assert(!(localStorage.getItem('reader_iii_secrets_v1') || '').includes('s3cret-smoke'), '删除后密钥还在本机');
  });

  await step('后端伴侣：没装时如实显示；配对放行；设备上的确认只认真人点击；断开', async () => {
    $('#reader-iii-agent [data-tab="settings"]').click();
    const download = await until(() => $('#ra-comp-card a[download="reader-iii-companion.zip"]'), '伴侣安装包下载');
    const packageResponse = await fetch(download.href);
    const bytes = new Uint8Array(await packageResponse.arrayBuffer());
    assert(packageResponse.ok && bytes[0] === 80 && bytes[1] === 75, '安装包不是可下载的 ZIP');
    assert($('#ra-comp-card').textContent.includes('setup.mjs uninstall'), '缺少原生卸载命令');
    (await until(() => $('#reader-iii-agent [data-act="comp-check"]'), '检测按钮')).click();
    await until(() => /没有检测到后端伴侣/.test($('#ra-comp-card')?.textContent || ''), '未检测到的提示');
    assert(/没有连接后端伴侣/.test((await vfs.list('dev:/', {})).items[0].name), 'dev:/ 没有给出说明');
    assert(!$('#reader-iii-agent [data-act="comp-pair"]'), '没检测到伴侣时不该有申请放行的按钮');

    mock.companion.present = true;
    $('#reader-iii-agent [data-act="comp-check"]').click();
    const pairButton = await until(() => $('#reader-iii-agent [data-act="comp-pair"]'), '申请放行按钮');
    assert(/已检测到伴侣/.test($('#ra-comp-state').textContent), '状态行不对：' + $('#ra-comp-state').textContent);
    pairButton.click();
    await until(() => ($('#ra-comp-code')?.textContent || '') === '4821', '配对码');
    await until(() => /已连接并放行/.test($('#ra-comp-state')?.textContent || ''), '放行后的状态', 8000);
    assert(window.ReaderIII.companion.ready(), '伴侣没有就绪');
    assert(!JSON.stringify(window.SillyTavern.getContext().extensionSettings).includes(mock.companion.token), '伴侣令牌进了酒馆设置');
    assert((await vfs.readText('dev:/~/a.txt')) === '设备上的文件\n', '读不到设备上的文件');

    /* 设备上的操作：脚本模拟的点击不能点「允许」。 */
    agent.saveSettings({ mode: 'device' });
    $('#reader-iii-agent [data-tab="chat"]').click();
    mock.replies.push(call('device_exec', { command: 'echo hi' }), '你没有同意。');
    const input = await until(() => $('#ra-text'), '输入框');
    input.value = '跑一条命令';
    $('#ra-send').click();
    const allow = await until(() => $('#ra-log .ra-confirm [data-answer="allow"]'), '确认卡');
    assert(/在你的设备上/.test(allow.closest('.ra-confirm').textContent), '确认卡没有标明是设备上的操作');
    allow.click();
    await sleep(300);
    assert(window.ReaderIII.agent.isBusy() && !mock.companion.ops.some((item) => item.op === 'exec'), '模拟的点击竟然放行了设备上的命令');
    $('#ra-log .ra-confirm [data-answer="deny"]').click();
    await until(() => !window.ReaderIII.agent.isBusy(), '本轮结束', 15000);
    assert(!mock.companion.ops.some((item) => item.op === 'exec'), '被拒绝的命令还是执行了');

    $('#reader-iii-agent [data-tab="settings"]').click();
    (await until(() => $('#reader-iii-agent [data-act="comp-release"]'), '断开按钮')).click();
    await until(() => /还没放行/.test($('#ra-comp-state')?.textContent || ''), '断开后的状态');
    assert(!(localStorage.getItem('reader_iii_secrets_v1') || '').includes(mock.companion.token), '断开后令牌还在本机');
    agent.saveSettings({ mode: 'card' });
    mock.companion.present = false;
  });

  /* ---------- 分卷导演：导演页、状态浮窗、导演模型与简报位置 ---------- */
  const director = window.ReaderIII.director;
  const dirOutline = ['### 板块 A：全景勘察与卷核定性', '旧港的雨季，酒馆里来了修钟的人。', '### 板块 B：核心人物与独立关系网', '- [既有] 艾琳：酒馆老板娘，嘴硬心软。',
    '### 板块 C：后台实情与客观时钟', '**后台完整实情**：灯塔的旧账本被藏在了钟楼的夹层里。', '**客观推进时钟**：第三天傍晚港务司来清点库房。',
    '### 板块 D：分阶段动态推演', '#### Phase 1：雨夜来客', '新看守冒雨来打听修钟的人。', '#### Phase 2：钟楼的夹层', '上钟楼校时。', '#### Phase 3：清点之日', '账本的去向摆上桌面。',
    '### 板块 E：收束形态与跨卷钩子库', '钩子：一只怀表。'].join('\n');
  const dirBrief = (tag) => ['【当前阶段与承接】' + tag + '。{{user}}刚在酒馆坐下。', '【在场角色状态与情绪动因】艾琳照常擦杯子，心底还压着对旧钟的牵挂。', '【人物火花与本轮暗压】座钟慢了七分钟。',
    '【情绪节奏与交互留白】不要快进到钟楼；把选择留给玩家。', '【本轮忌口】禁止替玩家做决定。'].join('\n');
  const dirDelivery = '<self_check>\n1. 通过\n</self_check>\n<volume_outline>\n' + dirOutline + '\n</volume_outline>\n<volume_index>\n'
    + JSON.stringify({ title: '雨季的钟', phases: [{ n: 1, title: '雨夜来客' }, { n: 2, title: '钟楼的夹层' }, { n: 3, title: '清点之日' }], new_characters: [] })
    + '\n</volume_index>\n<first_brief>\n' + dirBrief('Phase 1 · 雨夜') + '\n</first_brief>';
  const floatNode = () => $('#reader-iii-float');

  await step('导演页：开卷单会话编纲，交代的话进首个编纲请求；状态浮窗随助手窗口的开关换停靠位', async () => {
    mock.replies.length = 0;
    /* 两种模式共用同一个浏览器档案：上一种模式留下的分卷还在工作区里（档案是持久的），先清掉再从头演。 */
    await director.ready();
    if (director.getStatus().volume) await director.discardVolume();
    if (director.getStatus().plan) await director.discardDraft();
    agent.open('chat');
    $('#reader-iii-agent [data-tab="director"]').click();
    await until(() => $('#rd-status-card') && $('#rd-flow-card') && $('#rd-config-card') && $('[data-act="dir-activate"]'), '导演页的几块内容');
    assert(/空闲/.test($('#rd-status-card').textContent), '还没开卷时应显示空闲');
    /* 配置里是两块各自独立的 Skill 编辑区：总导演与场记各有来源、路径与一套按钮，内容互不相同。 */
    await until(() => ($('#rd-skill-planner')?.value || '').includes('## 阶段一：全景勘察') && ($('#rd-skill-patrol')?.value || '').includes('## 三级偏移判定'), '两份 Skill 编辑器载入各自的内置正文');
    assert(!$('#rd-skill') && !/三级偏移判定/.test($('#rd-skill-planner').value) && !/全景勘察/.test($('#rd-skill-patrol').value), '两份 Skill 不该混在一个编辑器里');
    for (const role of ['planner', 'patrol']) {
      const box = $('#rd-cfg-skill-' + role);
      assert(/内置默认/.test(box.querySelector('.rd-skill-head')?.textContent || '') && box.textContent.includes('ws:/skills/director-' + role + '/SKILL.md'), role + ' 的 Skill 应标明生效来源与路径');
      for (const act of ['dir-skill-save', 'dir-skill-reset', 'dir-skill-export', 'dir-skill-import']) {
        assert(box.querySelector('[data-act="' + act + '"][data-skill="' + role + '"]'), role + ' 的 Skill 缺少按钮 ' + act);
      }
      assert(box.querySelector('[data-act="dir-skill-reset"]').disabled, '还是内置默认时「恢复内置默认」应是灰的');
    }
    assert(!/七个二级标题|缺的段已用内置/.test($('#rd-config-card').textContent), '配置里不该再有标题切片与缺段降级的提示');
    /* 只改场记那一份并保存：总导演编辑框里没保存的字、它的来源都不受影响；再把场记恢复成内置。 */
    const plannerBox = $('#rd-skill-planner'), patrolBox = $('#rd-skill-patrol');
    plannerBox.value += '\n（总导演这边打到一半、还没保存的字）';
    plannerBox.dispatchEvent(new Event('input', { bubbles: true }));
    patrolBox.value = '我的巡检规矩：只看最新两楼。';
    patrolBox.dispatchEvent(new Event('input', { bubbles: true }));
    $('[data-act="dir-skill-save"][data-skill="patrol"]').click();
    await until(() => /工作区自定义/.test($('#rd-cfg-skill-patrol .rd-skill-head')?.textContent || ''), '场记 Skill 保存后标成工作区自定义');
    assert((await director.getSkill('patrol')).text === '我的巡检规矩：只看最新两楼。' && (await director.getSkill('planner')).source === 'builtin', '只该存下场记那一份');
    assert($('#rd-skill-planner').value.endsWith('（总导演这边打到一半、还没保存的字）') && /内置默认/.test($('#rd-cfg-skill-planner .rd-skill-head').textContent), '保存场记不该冲掉总导演编辑框里没保存的字');
    const resetPatrol = $('[data-act="dir-skill-reset"][data-skill="patrol"]');
    resetPatrol.click();
    assert(resetPatrol.getAttribute('data-armed') === '1' && $('[data-act="dir-skill-reset"][data-skill="planner"]').getAttribute('data-armed') !== '1', '恢复默认的确认只该落在点的那一份上');
    $('[data-act="dir-skill-reset"][data-skill="patrol"]').click();
    await until(() => ($('#rd-skill-patrol')?.value || '').includes('## 三级偏移判定') && /内置默认/.test($('#rd-cfg-skill-patrol .rd-skill-head')?.textContent || ''), '场记 Skill 恢复成内置');
    assert($('#rd-skill-planner').value.endsWith('（总导演这边打到一半、还没保存的字）'), '恢复场记也不该动总导演的编辑框');
    $('#rd-skill-planner').value = (await director.getSkill('planner')).text;
    assert(!/undefined|\[object /.test($('[data-pane="director"]').textContent), '导演页文字里出现了 undefined');

    /*
     * 单会话编纲：先在本地建图（不调模型），再在同一个只读 Agent 会话里边查资料边写。
     * 假模型第一轮用 read 查一条世界书，第二轮交付四段标签；第二轮先停在闸门上，好在编纲途中看浮窗。
     * 闸门在 finally 里放开：中途哪条断言没过，编纲也照样定稿，不会把后面的导演步骤一起拖死。
     */
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const before = mock.llmCalls.length;
    /* 第一轮在查世界书的同时，把板块 A–B 先写进总导演的私有草稿工作台（文本协议下同一轮可以并列多个工具块）。 */
    const dirAB = dirOutline.slice(0, dirOutline.indexOf('### 板块 C')).trim();
    mock.replies.push(call('read', { path: 'wb:/设定集/王都' }) + '\n' + call('draft_write', { file: 'outline.md', content: dirAB }), async () => { await gate; return dirDelivery; });
    try {
      $('#rd-say-text').value = '这一卷不要阴谋';
      $('[data-act="dir-activate"]').click();
      /* 编纲中：工作流卡是只读 Agent 的工作态（当前动作 + 指标徽章 + 活动条），没有「4 步」的步骤条。 */
      await until(() => /编纲中/.test($('#rd-status-card')?.textContent || '') && $('#rd-flow-card .rd-agent[data-kind="plan"][data-state="running"]'), '编纲中的工作态');
      assert(!$('#rd-flow-card .rd-track'), '工作流卡里不该再有步骤条');
      const sayBox = $('#rd-say-text');
      sayBox.value = '打到一半的插话';
      /* 建图不调模型：等第一个编纲请求真的发出去，再看交代的话在不在里面。 */
      const first = await until(() => mock.llmCalls[before], '第一个编纲请求', 15000);
      assert(/总导演/.test(String(first[0] && first[0].content)), '第一个模型请求不是总导演的编纲请求');
      assert(first.some((message) => message.role === 'user' && /【用户意见[\s\S]*这一卷不要阴谋/.test(String(message.content))), '开卷前交代的话没有带进第一个编纲请求');
      const second = await until(() => mock.llmCalls[before + 1], '带着查阅结果的第二个编纲请求', 15000);
      assert(second.some((message) => message.role === 'user' && /<action_result name="read" status="ok">[\s\S]*王都位于北方/.test(String(message.content))), '只读查阅的结果没有交回编纲会话');
      /* 查完一轮资料、第二个请求在途：摘要行写着此刻的动作，徽章是真实的指标，活动条在走，日志里是查阅的过程。 */
      await until(() => /自主查阅与编纲中/.test($('#rd-flow-card .rd-agent-label')?.textContent || '') && /已查阅 1 项资料/.test($('#rd-flow-card .rd-agent-stats')?.textContent || ''), '工作态摘要跟上了查阅');
      const stats = $('#rd-flow-card .rd-agent-stats').textContent;
      assert(/工具 1 轮/.test(stats) && /断点已保存/.test(stats) && !/自动重写/.test(stats), '指标徽章不对：' + stats);
      assert(!$('#rd-flow-bar').hidden && getComputedStyle($('#rd-flow-bar')).display !== 'none', '有活在跑时活动条应显示');
      assert(/导演 · 编纲 · 自主查阅与编纲（已查 1 项资料）/.test($('#rd-live').textContent) && /查阅世界书 wb:\/设定集\/王都/.test($('#rd-live').textContent), '实时日志应写着当前动作与查阅过程：' + $('#rd-live').textContent.slice(0, 160));
      assert(!/\d\s*\/\s*4/.test($('#rd-flow-card').textContent), '工作流卡里不该再出现「几/4」的步数');
      /* 草稿工作台：徽章写着草稿进度。写草稿不算「查阅资料」。 */
      assert(/草稿 [\d,]+ 字 · 板块 A–B/.test(stats), '工作态徽章应显示草稿进度：' + stats);
      /* 防剧透：没解锁时「草稿预览」的折叠条只写字数，里面只有「查看（会剧透）」。 */
      const lockedFold = $('#rd-flow-draft details[data-fold="ws-draft"]');
      assert(lockedFold && /草稿预览（outline\.md [\d,]+ 字，含板块 A–B）/.test(lockedFold.querySelector('summary').textContent)
        && lockedFold.querySelector('.rd-locked [data-act="dir-spoiler"]') && !lockedFold.querySelector('[data-draft-file]') && !/板块 B/.test(lockedFold.querySelector('.ra-fold-body').textContent),
        '没解锁时草稿预览只该留「查看（会剧透）」');
      /* 确认框：确认句少几个字时「查看」是灰的；一字不差（首尾空白不算）才能点，点了这个聊天就解锁，整页重画。 */
      lockedFold.querySelector('[data-act="dir-spoiler"]').click();
      const gateBox = await until(() => $('#reader-iii-spoiler[open]'), '防剧透确认框');
      const phraseBox = gateBox.querySelector('.rs-input'), okBtn = gateBox.querySelector('[data-rs="ok"]');
      assert(gateBox.querySelector('.rs-phrase')?.textContent === '我确认要查看，哪怕被剧透，为我揭示吧', '确认框上应写着要照抄的那句话');
      phraseBox.value = '我确认要查看，哪怕被剧透';
      phraseBox.dispatchEvent(new Event('input', { bubbles: true }));
      assert(okBtn.disabled, '确认句不全时「查看」应是灰的');
      phraseBox.value = '  我确认要查看，哪怕被剧透，为我揭示吧 ';
      phraseBox.dispatchEvent(new Event('input', { bubbles: true }));
      assert(!okBtn.disabled, '确认句一字不差（首尾空白不算）时「查看」应能点');
      okBtn.click();
      await until(() => !$('#reader-iii-spoiler'), '确认后确认框关掉');
      /* 解锁后：折叠的「草稿预览」里能看到已经写下的大纲（不必等定稿或失败）。 */
      const draftFold = await until(() => ($('#rd-flow-draft details[data-fold="ws-draft"] [data-draft-file="outline.md"]') ? $('#rd-flow-draft details[data-fold="ws-draft"]') : null), '解锁后的草稿预览');
      assert(/草稿预览（outline\.md [\d,]+ 字，含板块 A–B）/.test(draftFold.querySelector('summary').textContent)
        && draftFold.querySelector('[data-draft-file="outline.md"]')?.textContent.includes('### 板块 B'), '草稿预览里应有工作台里的大纲');
      assert(/写入草稿 outline\.md/.test($('#rd-live').textContent), '实时日志应记下写入草稿');
      /* 页面被事件驱动着重画了好几轮：插话框还是同一个节点，里面打到一半的字还在。 */
      assert($('#rd-say-text') === sayBox && sayBox.value === '打到一半的插话', '插话框在重画中被重建了，或者打到一半的字丢了');
      sayBox.value = '';
      await sleep(80);
      assert(!floatNode()?.isConnected, '助手窗口停在导演页时不该再摆一个浮窗');

      /* 换到别的页：浮窗收进窗口，成为标题栏下面的一条。 */
      $('#reader-iii-agent [data-tab="chat"]').click();
      const docked = await until(() => (floatNode()?.dataset.dock === 'dialog' && floatNode().parentElement === $('#reader-iii-agent .ra-shell') ? floatNode() : null), '浮窗停靠在窗口里');
      assert(docked.previousElementSibling === $('#reader-iii-agent .ra-head'), '窗口里的浮窗应紧跟在标题栏后面');
      /* 浮窗写着此刻的动作；编纲没有固定步数，所以没有「2/4」，进度条是循环的脉冲条。 */
      await until(() => /导演 · 编纲/.test(docked.textContent) && /自主查阅与编纲（已查 1 项资料）/.test(docked.textContent), '浮窗显示编纲此刻的动作', 3000);
      assert(!docked.querySelector('.rf-step') && docked.querySelector('.rf-bar.is-loop'), '编纲的浮窗不该有步数，进度条应是循环脉冲条');
      assert(docked.dataset.theme === $('#reader-iii-agent').dataset.theme, '浮窗的主题应与助手窗口一致');

      /*
       * 关掉窗口：浮窗回到酒馆页面上，能展开、能点。
       * <dialog> 的 close 事件是异步派发的，助手在它的处理函数里收起导演页（ui.js）。先等它派发完，再用「查看」重开：
       * 晚到的 close 落在重开之后，会把刚显示的导演页收起来，页面不再跟着导演更新，定稿后状态卡一直停在「编纲中」。
       */
      let closeEvent = false;
      $('#reader-iii-agent').addEventListener('close', () => { closeEvent = true; }, { once: true });
      agent.close();
      await until(() => closeEvent, '助手窗口的 close 事件');
      const floating = await until(() => (floatNode()?.dataset.dock === 'page' && floatNode().parentElement === document.body ? floatNode() : null), '浮窗回到页面上');
      assert(getComputedStyle(floating).position === 'fixed' && floating.getBoundingClientRect().width > 120, '页面上的浮窗应固定在角落');
      floating.querySelector('[data-rf="toggle"]').click();
      await until(() => floatNode().querySelector('[data-rf="open"]') && floatNode().querySelector('[data-rf="cancel"]'), '展开后的「查看」与「停止」');
      const lines = floatNode().querySelector('.rf-lines')?.textContent || '';
      assert(/开局轻索引地图/.test(lines) && /查阅世界书 wb:\/设定集\/王都（\d+ 字）/.test(lines), '展开后应有建图与查阅的过程日志：' + lines.slice(0, 160));
      floatNode().querySelector('[data-rf="open"]').click();
      await until(() => $('#reader-iii-agent')?.open && $('.ra-pane[data-pane="director"].is-on'), '「查看」跳到导演页');
    } finally { release(); }

    await until(() => /执导中/.test($('#rd-status-card')?.textContent || ''), '定稿后进入执导', 15000);
    /* 执导中的状态卡照旧画大纲的 Phase 进度条（剧情分幕）；工作流卡里的 Agent 工作态与活动条收起。 */
    assert($('#rd-status-card .rd-track li[data-on="now"]')?.textContent.includes('雨夜来客'), '阶段进度条没有标出当前阶段');
    assert($('#rd-status-card .rd-track').querySelectorAll('li').length === 3, '大纲有三个 Phase，进度条应有三格');
    await until(() => !$('#rd-flow-card .rd-agent') && $('#rd-flow-bar').hidden, '定稿后工作态与活动条收起');
    await until(() => ($('#rd-brief')?.value || '').includes('Phase 1 · 雨夜。我刚在酒馆坐下'), '首轮简报（主角名已换成实名）');
    assert(director.injectable() && (await director.briefFor('normal')).includes('我刚在酒馆坐下'), '导演应当可以注入简报');
    return '第 ' + director.getStatus().volume.no + ' 卷《' + director.getStatus().volume.title + '》';
  });

  await step('导演页：后台巡检更新简报；设置页有导演模型与简报位置；完结归档后可恢复', async () => {
    /*
     * 关窗后马上重开（不等 close 事件）：close 是异步派发的，会在窗口又开着时才到。
     * 晚到的 close 不能把刚显示的导演页收起来——下面巡检出的新简报照样要刷到页面上。
     */
    agent.close();
    agent.open('director');
    await sleep(80);
    assert($('#reader-iii-agent')?.open && $('.ra-pane[data-pane="director"].is-on'), '关窗后马上重开，应停在导演页');
    assert(!(floatNode()?.isConnected && floatNode().parentElement === document.body), '窗口开着时浮窗不该搬回酒馆页面上');
    mock.replies.length = 0;
    mock.replies.push(JSON.stringify({ drift_level: 1, reason: '换了路', phase_cursor: 2, state_delta: '绕到了钟楼后面', facts_add: ['没走正门'], local_patch: '艾琳改从后门送人',
      next_brief: dirBrief('第二轮'), volume_completed: false }));
    mock.chat.push({ name: '我', is_user: true, mes: '我绕到钟楼后面。' }, { name: '艾琳', is_user: false, mes: '后门的锁早就锈死了。' });
    await window.SillyTavern.getContext().eventSource.emit('generation_ended');
    await until(() => ($('#rd-brief')?.value || '').includes('第二轮。我刚在酒馆坐下'), '巡检后的新简报', 12000);
    const statusText = $('#rd-status-card').textContent;
    assert(/L1 局部绕道/.test(statusText) && /Phase 2 \/ 3/.test(statusText) && /绕到了钟楼后面/.test(statusText), '状态没有跟上巡检：' + statusText.slice(0, 160));

    /* 手改简报：保存时照样净化（主角名、宏）。 */
    const briefBox = $('#rd-brief');
    briefBox.value = '【当前阶段与承接】{{user}}站在钟楼下。{{getvar::x}}';
    briefBox.dispatchEvent(new Event('input', { bubbles: true }));
    $('[data-act="dir-brief-save"]').click();
    await until(() => $('#rd-brief')?.value === '【当前阶段与承接】我站在钟楼下。｛｛getvar::x｝｝', '保存后的简报已净化');
    /* 配置：改一项并保存。 */
    const every = $('[data-d="cfg.patrolEvery"]');
    every.value = '2';
    every.dispatchEvent(new Event('input', { bubbles: true }));
    $('[data-act="dir-config-save"]').click();
    await until(() => director.getSettings().patrolEvery === 2, '配置已保存');
    director.saveSettings({ patrolEvery: 1 });

    /* 设置页：导演模型（总导演 / 场记）与简报的注入位置。 */
    $('#reader-iii-agent [data-tab="settings"]').click();
    await until(() => $('#ra-director-model-card [data-editor="director"]') && $('#ra-director-model-card [data-editor="director_judge"]'), '导演模型卡片');
    assert($('[data-placement-section="director"] [data-s="p.director.enabled"]'), '正文提示词位置里应有导演简报这一槽');
    assert($('.ra-toc [data-target="ra-director-model-card"]'), '设置目录里应有导演模型');
    const judgeBox = $('#ra-director-model-card [data-editor="director_judge"]');
    judgeBox.querySelector('[data-model-name]').value = 'cheap-model';
    judgeBox.querySelector('[data-director-effort]').value = 'low';
    judgeBox.querySelector('[data-act="models-director-save"]').click();
    const saved = window.ReaderIII.llm.getTaskConnection('director_judge');
    assert(saved.model === 'cheap-model' && saved.effort === 'low' && saved.selected === 'director', '场记的模型设置没有保存');
    judgeBox.querySelector('[data-model-name]').value = '';
    judgeBox.querySelector('[data-director-effort]').value = 'auto';
    judgeBox.querySelector('[data-act="models-director-save"]').click();
    assert(window.ReaderIII.llm.getTaskConnection('director_judge').model === '', '场记的模型设置没有还原');

    /* 完结本卷 → 归档 → 恢复。 */
    $('#reader-iii-agent [data-tab="director"]').click();
    (await until(() => $('[data-act="dir-finish-ask"]:not(:disabled)'), '完结按钮')).click();
    mock.replies.push(JSON.stringify({ title: '雨季的钟', summary: '账本的去向摆上了桌面。', hooks: ['一只怀表'], entries: [] }));
    (await until(() => $('[data-act="dir-finish"]:not(:disabled)'), '确认完结')).click();
    await until(() => /空闲/.test($('#rd-status-card')?.textContent || '') && $('[data-act="dir-restore"]'), '归档后回到空闲', 15000);
    assert(!director.injectable(), '归档之后不该再注入');
    await until(() => /账本的去向摆上了桌面/.test($('#rd-docs-card')?.textContent || ''), '档案列在「已完结的卷」里');
    $('[data-act="dir-restore"]').click();
    assert($('[data-act="dir-restore"]').getAttribute('data-armed') === '1', '危险的按钮应先进入确认态');
    $('[data-act="dir-restore"]').click();
    await until(() => /执导中/.test($('#rd-status-card')?.textContent || ''), '恢复上一卷');
    assert(director.injectable(), '恢复之后应当可以注入');
  });

  await step('Skill 编辑、热重载、楼层钩子、待批准、改动撤销与生成前槽位', async () => {
    const api = window.ReaderIII.skills, ctx = window.SillyTavern.getContext();
    const name = 'smoke-skill', result = '测试·模型输出', old = agent.getSettings();
    await api.ready();
    if (api.get(name)) await api.remove(name);
    const edit = (box, v) => { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })); };
    const click = (act) => $('[data-act="skill-' + act + '"]').click();
    try {
      agent.open('director');
      assert($('#rk-skill-select').options[0].value === 'volume-director' && $('#rd-status-card') && $('#rd-config-card'), '导演必须在首位');
      click('new'); edit($('[data-k="name"]'), name); edit($('[data-k="title"]'), '冒烟 Skill'); click('create');
      await until(() => $('#rk-files-card') && $('#rk-skill-select').value === name, '创建与选中');
      const file = () => $('#rk-files-body textarea[data-path="skill.json"]');
      const manifest = JSON.parse(file().value);
      manifest.settings = [{ key: 'limit', type: 'number', label: '条数', default: 3 }];
      manifest.models = { main: { follow: 'agent' } };
      manifest.slots = [{ key: 'note', label: '试验槽位', position: 4, depth: 1, order: 250 }];
      manifest.hooks = [
        { id: 'receive', on: 'after_reply', steps: [
          { id: 'read', type: 'llm', model: 'main', system: ['测试·系统段'], user: ['测试·本楼'], output: 'text' },
          { id: 'save', type: 'set_var', path: 'var:/chat.json#/skillSmokeResult', value: '${steps.read}' }
        ] },
        { id: 'before', on: 'before_generation', steps: [{ id: 'put', type: 'inject', slot: 'note', text: '测试·注入' }] }
      ];
      manifest.actions = [{ id: 'review', label: '检查', steps: [{ id: 'confirm', type: 'confirm', label: '等待确认' }] }];
      file().closest('details').open = true;
      edit(file(), '{'); click('save');
      await until(() => /skill\.json/.test($('#rk-errors')?.textContent || ''), '文件校验报错');
      edit(file(), JSON.stringify(manifest, null, 2)); click('save');
      await until(() => api.get(name)?.manifest.hooks.length === 2 && $('#rk-flow-card').textContent.includes('after_reply'), '钩子热重载');
      agent.saveSettings({ mode: 'card', approval: 'ask' });
      $('[data-k="global"]').click();
      await until(() => api.status(name).enabled, '全局启用');
      mock.replies.push(result);
      mock.chat.push({ name: '艾琳', is_user: false, mes: '测试·冒烟楼层' });
      await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, mock.chat.length - 1, 'normal');
      await until(() => $('[data-act="skill-approve"]'), '后台待批准', 12000);
      assert(!ctx.chatMetadata.variables.skillSmokeResult, '批准前发生了写入');
      click('approve');
      await until(() => ctx.chatMetadata.variables.skillSmokeResult === result, '批准后继续改写聊天变量');
      await until(() => $('#rk-run-card').textContent.includes(result), '运行记录里可见模型回复');
      await ctx.eventSource.emit(ctx.eventTypes.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
      await until(() => Object.values(mock.prompts).some(p => p.text === '测试·注入'), '旧宿主注入自定义槽位');
      agent.open('settings');
      const undo = await until(() => Array.from(document.querySelectorAll('#ra-runs .ra-run')).find(el => el.textContent.includes(name + ' · receive'))?.querySelector('[data-act="undo-run"]'), 'Skill 改动记录');
      undo.click();
      await until(() => !ctx.chatMetadata.variables.skillSmokeResult, '撤销变量写入');
      agent.open('skills');
      assert($('#rk-skill-select').value === name, 'Skill 页面别名应恢复原选择');
      agent.open('director');
      assert($('#rk-skill-select').value === 'volume-director', '导演入口应回到导演');
    } finally {
      if (api.get(name)) await api.enable(name, 'global', false);
      agent.open('director');
      agent.saveSettings(old);
    }
  });

  await step('助手技能：来源、新建、热重载、停用、覆盖内置与恢复、导出导入、删除、打开行为包', async () => {
    const kb = window.ReaderIII.knowledge, vfs = window.ReaderIII.vfs, runtime = window.ReaderIII.skills, ui = window.ReaderIII.agent;
    const name = 'smoke-kb', pack = 'smoke-kb-pack';
    const edit = (box, v) => { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })); };
    const act = (a, v) => Array.from(document.querySelectorAll('[data-act="skill-' + a + '"]')).find((el) => v === undefined || el.dataset.value === v);
    const row = (n) => document.querySelector('#rk-kb-list .ra-item[data-kb="' + n + '"]');
    const kind = (n) => row(n)?.querySelector('.ra-badge')?.textContent || '';
    /* 导出走下载、导入走选文件：截下导出的 Blob，选文件时递上它（不弹系统对话框，也不真的下载）。 */
    const blobs = [], createUrl = URL.createObjectURL, anchorClick = HTMLAnchorElement.prototype.click, inputClick = HTMLInputElement.prototype.click;
    let upload = '';
    URL.createObjectURL = (blob) => { blobs.push(blob); return createUrl.call(URL, blob); };
    HTMLAnchorElement.prototype.click = function () { if (!/\.skill\.json$/.test(this.download)) anchorClick.call(this); };
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') return inputClick.call(this);
      const picked = new DataTransfer();
      picked.items.add(new File([upload], name + '.skill.json', { type: 'application/json' }));
      this.files = picked.files;
      this.onchange();
    };
    try {
      ui.open('skills', '@assistant');
      await until(() => row('mvu') && row('skill-authoring') && row('director-planner'), '助手技能列表');
      assert($('#rk-skill-select').value === '@assistant' && $('#rk-skill-select').options[0].value === 'volume-director' && $('#rk-director').hidden, '切换条停在助手技能，导演仍在首位');
      assert(kind('mvu') === '内置' && row('mvu').querySelector('details[data-fold]')?.textContent.includes('kb:/mvu/stat_var.md'), '内置知识标明来源、列出参考文件');
      act('new').click();
      await until(() => $('#rk-kb-edit-card [data-k="kb-name"]'), '切换条上的「新建」在这一页新建助手技能');
      edit($('[data-k="kb-name"]'), name); edit($('[data-k="kb-description"]'), '测试·冒烟知识'); edit($('[data-k="kb-body"]'), '测试·冒烟正文');
      act('kb-save').click();
      await until(() => kind(name) === '自定义' && !$('#rk-kb-edit-card'), '新建后出现在列表');
      assert((await vfs.readText('ws:/skills/' + name + '/SKILL.md')).includes('description: 测试·冒烟知识'), '写进工作区');
      await vfs.write('ws:/skills/smoke-kb-hot/SKILL.md', '---\nname: smoke-kb-hot\ndescription: 测试·热重载\n---\n测试·正文');
      await until(() => row('smoke-kb-hot')?.textContent.includes('测试·热重载'), '助手写的知识当场出现');
      row(name).querySelector('[data-k="kb-on:' + name + '"]').click();
      await until(() => !kb.enabled(name), '停用');
      assert(!ui.listSkills().some((item) => item.name === name) && await vfs.readText('kb:/' + name + '/SKILL.md') === null, '停用后【知识】目录与 kb:/ 都取不到');
      row(name).querySelector('[data-k="kb-on:' + name + '"]').click();
      await until(() => kb.enabled(name) && row(name).querySelector('[data-k="kb-on:' + name + '"]').checked, '重新启用');
      act('kb-edit', 'debugging').click();
      await until(() => ($('#rk-kb-edit-card [data-k="kb-body"]')?.value || '').trim() && /内置/.test($('#rk-kb-edit-card .ra-badge')?.textContent || ''), '内置原文载入编辑块');
      edit($('[data-k="kb-body"]'), '测试·覆盖正文');
      act('kb-save').click();
      await until(() => kind('debugging') === '覆盖内置', '编辑内置即覆盖');
      act('kb-delete', 'debugging').click();
      assert(act('kb-delete', 'debugging').dataset.armed === '1', '恢复内置要点两次');
      act('kb-delete', 'debugging').click();
      await until(() => kind('debugging') === '内置', '恢复内置');
      act('kb-export', name).click();
      await until(() => blobs.length, '导出');
      upload = await blobs.at(-1).text();
      assert(JSON.parse(upload).format === 'reader-ii-skill-bundle/1' && JSON.parse(upload).files['SKILL.md'].includes('测试·冒烟正文'), '导出成 bundle/1');
      act('kb-delete', name).click(); act('kb-delete', name).click();
      await until(() => !row(name), '删除自定义');
      act('kb-import').click();
      await until(() => $('#rk-kb-edit-card [data-k="kb-name"]')?.value === name && $('#rk-kb-edit-card [data-k="kb-body"]').value === '测试·冒烟正文', '导入后预填待保存');
      assert(!row(name), '保存之前不写入');
      act('kb-save').click();
      await until(() => kind(name) === '自定义', '导入后写入');
      assert(await vfs.readText('kb:/' + name + '/SKILL.md') === '测试·冒烟正文', '导入的正文');
      await runtime.install({ format: 'reader-ii-skill-bundle/1', files: { 'SKILL.md': '---\nname: ' + pack + '\ndescription: 测试\n---\n测试·行为包正文',
        'skill.json': JSON.stringify({ schema: 'reader-ii-skill/1', name: pack, title: '测试包', description: '测试·行为包简介' }) } });
      await until(() => kind(pack) === '行为包' && act('kb-open', pack), '行为包附带的 SKILL.md');
      act('kb-open', pack).click();
      await until(() => $('#rk-skill-select').value === pack && $('#rk-status-card'), '「打开」到行为包自己的页面');
    } finally {
      URL.createObjectURL = createUrl; HTMLAnchorElement.prototype.click = anchorClick; HTMLInputElement.prototype.click = inputClick;
      for (const item of kb.list()) if ((item.name === name || item.name === 'smoke-kb-hot') && item.kind === 'user' || item.name === 'debugging' && item.kind === 'override') await kb.remove(item.name);
      kb.setEnabled(name, true);
      if (runtime.get(pack)) await runtime.remove(pack);
      ui.open('director');
    }
  });

  await step('行为包前端：Skill 页「面板显隐」开关、默认排布（拖动吸边、带确认的动作）与沙箱自定义前端', async () => {
    const R = window.ReaderIII, dock = R.packUi, runtime = R.skills, ui = R.agent, M = window.__ReaderIIIModules;
    const pack = 'smoke-pack-ui';
    const unit = (name) => document.querySelector(`#reader-iii-pack-dock .rp-pack[data-pack="${name}"]`);
    const pointer = (el, type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, button: 0, clientX: x, clientY: y }));
    try {
      assert(dock, '前端宿主没有启动');
      /* 一、通用包不写前端也有默认排布。Skill 页的「面板显隐」默认关；打开后关掉助手窗口，屏幕边上出现悬浮球。 */
      if (runtime.get(pack)) await runtime.remove(pack);
      const b = M.skillSchema.skeleton(pack, '冒烟面板'), m = JSON.parse(b.files['skill.json']);
      m.actions = [{ id: 'tally', label: '记一笔', confirm: true, steps: [] }];
      b.files['skill.json'] = JSON.stringify(m);
      await runtime.install(b);
      await runtime.enable(pack, 'global', true);
      await R.vfs.write(runtime.storage(pack).chat + '/state.json', JSON.stringify({ gold: 7, mood: '晴' }));
      ui.open('skills', pack);
      const toggle = await until(() => $('[data-k="ui-panel"]'), '「面板显隐」开关');
      assert(!toggle.checked, '默认应关闭');
      toggle.click();
      await until(() => dock.shown(pack), '打开「面板显隐」');
      ui.close();
      const g = await until(() => unit(pack), '通用包悬浮球', 4000);
      const ball = g.querySelector('.rp-ball'), panel = g.querySelector('.rp-panel');
      assert(['cafe', 'summer', 'ink'].includes(g.dataset.skin) && g.querySelector('.rp-glyph').textContent === '冒', '默认排布跟读者主题，球上是标题首字');
      assert(panel.hidden, '刚打开时只是一枚球');
      ball.click();
      await until(() => !panel.hidden, '点球展开面板');
      await until(() => g.querySelector('.rp-kv') && /gold/.test(g.querySelector('.rp-kv').textContent), '默认排布列出 state.json');
      /* 二、拖动：松手吸到最近的屏幕边；球在左边时面板开在右侧。 */
      const r0 = ball.getBoundingClientRect();
      pointer(ball, 'pointerdown', r0.left + 20, r0.top + 20);
      pointer(ball, 'pointermove', 60, r0.top + 90);
      pointer(ball, 'pointerup', 60, r0.top + 90);
      await until(() => ball.style.left === '8px', '松手吸到左边');
      if (innerWidth >= 640) assert(parseFloat(panel.style.left) > 8 + 52, '球在左边时面板开在右侧：' + panel.style.left);
      /* 三、带 confirm 的动作先确认。 */
      g.querySelector('[data-k="rp-act"][data-id="tally"]').click();
      await until(() => g.querySelector('.rp-confirm'), '带 confirm 的动作先确认');
      g.querySelector('[data-k="rp-yes"]').click();
      await until(() => /已完成/.test(g.querySelector('.rp-feedback')?.textContent || ''), '动作完成');
      /* 四、沙箱自定义前端：收数据 → 请求动作（宿主确认）→ 拿结果 → 自己收起。 */
      await R.vfs.write(`ws:/skills/${pack}/ui/ui.json`, JSON.stringify({ title: '冒烟账本', icon: '账', accent: '#3a6ea5' }));
      await R.vfs.write(`ws:/skills/${pack}/ui/panel.html`, '<div id="v">…</div><script>ReaderPack.on(function (s) {'
        + ' document.getElementById("v").textContent = "gold=" + (s.state && s.state.gold);'
        + ' if (s.state && s.state.gold === 7 && !window.asked) { window.asked = 1; ReaderPack.act("tally").then(function () { ReaderPack.fold(); }, function (e) { document.body.textContent = "ERR " + e.message; }); }'
        + ' });</' + 'script>');
      const frame = await until(() => g.querySelector('iframe.rp-frame'), '自定义前端载入');
      assert(frame.getAttribute('sandbox') === 'allow-scripts' && !frame.contentDocument, '沙箱不带同源权限，父页面读不到里面');
      await until(() => g.querySelector('.rp-over .rp-confirm'), '沙箱请求的动作由宿主二次确认', 6000);
      g.querySelector('.rp-over [data-k="rp-yes"]').click();
      await until(() => g.dataset.open === '0', '动作成功后自定义前端自己收起', 6000);
      assert(g.querySelector('.rp-glyph').textContent === '账' && g.dataset.accent === '1', 'ui.json 的图标与点缀色');
    } finally {
      if (runtime.get(pack)) { try { dock.setShown(pack, false); } catch { /* ignore */ } await runtime.remove(pack); }
      ui.open('director');
    }
  });

  await step('行为包工作状态：悬浮球不在时牌子上浮窗、在时不重复挂（球在转圈），失败牌带「重试」，包配置里的「工作状态浮窗」能关掉浮窗', async () => {
    const R = window.ReaderIII, jobs = R.jobs, runtime = R.skills, ui = R.agent, dock = R.packUi, M = window.__ReaderIIIModules;
    const pack = 'smoke-work-pack';
    const row = (id) => floatNode()?.querySelector(`.rf-job[data-job="${id}"]`);
    const unit = (name) => document.querySelector(`#reader-iii-pack-dock .rp-pack[data-pack="${name}"]`);
    const open = [];
    try {
      /* 一、包清单里声明的「工作状态浮窗」开关（statusFloat）出现在 Skill 页配置里，按清单默认开。 */
      if (runtime.get(pack)) await runtime.remove(pack);
      const b = M.skillSchema.skeleton(pack, '冒烟工坊'), m = JSON.parse(b.files['skill.json']);
      m.settings = [{ key: 'statusFloat', type: 'switch', label: '工作状态浮窗', hint: '后台干活时在状态浮窗里挂一张牌子', default: true }];
      b.files['skill.json'] = JSON.stringify(m);
      await runtime.install(b);
      await runtime.enable(pack, 'global', true);
      ui.open('skills', pack);
      const sw = await until(() => $('#rk-config-body [data-k="param.statusFloat"]'), 'Skill 页配置里的「工作状态浮窗」开关');
      assert(sw.checked, '「工作状态浮窗」按清单默认开');
      ui.close();
      /* 二、悬浮球不在页面上：牌子上浮窗、阶段跟着进度变；失败的留着带「重试」，点得动。 */
      assert(!unit(pack), '这一步开始时悬浮球应是收起的');
      let retried = 0;
      const card = jobs.start({ owner: pack, kind: 'work', title: '冒烟工坊 · 后台整理', stage: '等待模型回应 · 0 秒', level: 'major' });
      open.push(card);
      await until(() => row(card.id), '悬浮球不在时牌子出现在状态浮窗');
      card.update({ stage: '已输出 1,234 字 · 3 秒' });
      await until(() => /已输出 1,234 字/.test(row(card.id)?.querySelector('.rf-stage')?.textContent || ''), '阶段跟着流式进度变');
      card.fail('模型响应超时（连续 180 秒没有收到新数据）', { keep: true, actions: [{ id: 'retry', label: '重试', run: () => { retried += 1; jobs.dismiss(card.id); } }] });
      const again = await until(() => row(card.id)?.querySelector('[data-rf="act"][data-action="retry"]'), '失败的牌子自动展开、带「重试」');
      assert(/模型响应超时/.test(row(card.id).textContent), '失败原因照实写在牌子上');
      if (window.__smokeShot) await window.__smokeShot('float-work-failed');
      again.click();
      await until(() => retried === 1 && !row(card.id), '点「重试」后撤掉失败牌');
      /* 三、悬浮球在页面上：它的牌子不在浮窗里重复挂（球在转圈），别的包照常；球收起后又挂回来。 */
      const other = jobs.start({ owner: 'smoke-other-pack', kind: 'x', title: '别的包 · 冒烟', stage: '进行中', level: 'minor' });
      open.push(other);
      dock.setShown(pack, true);
      const g = await until(() => unit(pack), '悬浮球在页面上', 4000);
      const dup = jobs.start({ owner: pack, kind: 'work', title: '冒烟工坊 · 后台整理', stage: '正在整理第 3 楼', level: 'minor' });
      open.push(dup);
      await until(() => row(other.id), '别的包的牌子照常上浮窗');
      await until(() => g.querySelector('.rp-ball')?.dataset.busy === '1', '有活在跑时球在转圈');
      await sleep(120);
      assert(!row(dup.id), '悬浮球在页面上时牌子不在浮窗里重复挂');
      dock.setShown(pack, false);
      await until(() => !unit(pack) && row(dup.id), '悬浮球收起后牌子挂回浮窗');
      /* 四、把「工作状态浮窗」关掉：球不在也不挂，别的包照常；再打开又出现。 */
      await runtime.configure(pack, { statusFloat: false });
      await until(() => !row(dup.id), '关掉「工作状态浮窗」后牌子撤下');
      assert(row(other.id), '别的包的牌子照常');
      await runtime.configure(pack, { statusFloat: true });
      await until(() => row(dup.id), '开关打开后牌子又出现');
    } finally {
      for (const job of open) { try { job.done('冒烟收尾'); } catch { /* ignore */ } }
      if (runtime.get(pack)) { try { dock.setShown(pack, false); } catch { /* ignore */ } await runtime.remove(pack); }
      ui.open('director');
    }
  });

  await step('防剧透：换聊天重新上锁；导演页进度条与简报只留入口；确认框取消不解锁，回车只在一字不差时放行', async () => {
    const ui = window.ReaderIII.agent;
    const nowCell = () => $('#rd-status-card .rd-track li[data-on="now"]');
    const entry = () => $('#rd-docs-card .rd-locked [data-act="dir-spoiler"]');
    ui.open('director');
    await until(() => nowCell()?.querySelector('span')?.textContent.trim() && $('#rd-brief'), '导演那一步解锁过：进度条写着幕名、简报可见');
    /* 酒馆发出换聊天的事件：确认框重新上锁，导演页跟着重画。 */
    await window.SillyTavern.getContext().eventSource.emit('chat_id_changed');
    await until(() => entry() && !$('#rd-brief'), '换聊天后简报、大纲与快照只留入口');
    const cells = Array.from($('#rd-status-card .rd-track').querySelectorAll('li'));
    const hidden = cells.filter((li) => li.dataset.on !== 'done');
    assert(hidden.length && hidden.every((li) => !li.querySelector('span').textContent && !li.getAttribute('title') && /^\d+$/.test(li.querySelector('i').textContent)), '当前与后面几幕只该显示序号');
    assert(cells.filter((li) => li.dataset.on === 'done').every((li) => li.querySelector('span').textContent), '走过的幕照常显示幕名');

    /* 确认框：取消不解锁；回车只在一字不差时放行。 */
    entry().click();
    let box = await until(() => $('#reader-iii-spoiler[open]'), '确认框');
    assert(/查看会剧透的内容/.test(box.querySelector('#rs-title')?.textContent || '') && box.dataset.theme, '确认框的标题与主题');
    box.querySelector('[data-rs="cancel"]').click();
    await until(() => !$('#reader-iii-spoiler'), '取消后确认框关掉');
    await sleep(60);
    assert(entry() && !$('#rd-brief'), '取消后仍然上锁');
    entry().click();
    box = await until(() => $('#reader-iii-spoiler[open]'), '再开确认框');
    const input = box.querySelector('.rs-input');
    const enter = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    input.value = '我确认要查看，哪怕被剧透，为我揭示';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    enter();
    await sleep(60);
    assert($('#reader-iii-spoiler[open]') && box.querySelector('[data-rs="ok"]').disabled, '确认句少一个字时回车不该放行');
    input.value = '我确认要查看，哪怕被剧透，为我揭示吧';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    enter();
    await until(() => !$('#reader-iii-spoiler'), '一字不差时回车确认');
    await until(() => $('#rd-brief') && nowCell()?.querySelector('span')?.textContent.trim(), '确认后导演页解锁');
  });

  await step('全程没有新的报错', async () => {
    const errors = (window.__readerIIIProbe && window.__readerIIIProbe.errors || []).map((item) => item.text);
    assert(errors.length === 0, errors.join(' | ').slice(0, 400));
  });

  const failed = report();
  document.title = failed.length ? `SMOKE FAIL ${failed.length}/${results.length}` : `SMOKE PASS ${results.length}/${results.length}`;
  logNode.insertAdjacentHTML('afterbegin', `<b class="${failed.length ? 'fail' : 'pass'}">${document.title}</b>\n`);
}

if (params.get('auto') === '1') main();

/*
 * 从改造前真浏览器里的四张导演卡片逐字节录得。独立浏览器上下文固定空闲状态。
 * 12-04 重录：配置卡「新增角色写入世界书」的默认值改成「定稿后自动写入」、选项文字跟着改（用户定）；只把这一处换回旧版时仍是原来的摘要 8468af3c…。
 * 12-08 Reader-III 重录：与 Reader-II 的四张卡片逐字节比对，只差总导演 Skill 正文里的插件名（`reader-II` → `reader-III`）；Reader-II 的摘要是 dbacb195…。
 */
if (params.has('director-golden')) (async () => {
  await step('导演页 HTML 金样', async () => {
    await until(() => window.ReaderIII?.ready, '主包');
    await window.ReaderIII.director.ready();
    await window.__smokeView('cafe', 'director');
    await until(() => $('#rd-skill-planner')?.value && $('#rd-skill-patrol')?.value && $('#rd-pref-global'), '各编辑块');
    const html = Array.from(document.querySelectorAll('[data-pane="director"] .ra-card[id^="rd-"]'), node => node.outerHTML).join('');
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html));
    const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    assert(digest === '913983ac276af7065a5bfd04514dbbff214249d033444b45a3b11ed15cc76cfe', digest);
  });
  document.title = report().length ? 'SMOKE FAIL 1/1' : 'SMOKE PASS 1/1';
})();
