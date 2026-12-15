(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var DEFAULT_UI = {
    title: '九十九夜梦', placeholder: '',
    shortcuts: [
      { label: '查报错', prompt: '看看页面最近有没有报错，帮我找出原因。' },
      { label: '看看这张卡', prompt: '读一下当前角色卡和它绑定的世界书，概括设定，再指出可以改进的地方。' },
      { label: '整理记忆', prompt: '把我们最近的助手对话整理成记忆，告诉我记下了什么。' },
      { label: '你还记得什么', prompt: '你还记得我们聊过哪些事？' }
    ]
  };
  var GUIDE = [
    '助手自身定制，文件均在 assistant:/。先读目标，优先 edit 或 write 路径#/字段，随改动记录可撤销。',
    'ui.json 是助手主窗口，title 标题、placeholder 输入提示（空串随设备）、shortcuts 按钮数组。整份写入时省略项恢复默认，{} 恢复原布局。',
    '每个按钮给 label，再选一种：prompt 发送消息、draft 填入草稿、tab 切到 chat/skills/memory/settings/guide，或 skill 包名 + action 动作 id + 可选 input 直接运行。',
    '新增单个按钮用 write assistant:/ui.json#/shortcuts/-，content 为 {"label":"记账","skill":"ledger","action":"mark"}。改第一个按钮的文案写入 #/shortcuts/0/label。整体替换按钮写入 #/shortcuts 数组。',
    'style.css 写助手根元素内的 CSS，使用 & 指根。例：& .ra-msg{font-size:18px} & .ra-quick{gap:6px}。可选 .ra-shell、.ra-head、.ra-tabs、.ra-log、.ra-user、.ra-chip、.ra-input、#ra-text、#ra-send。空串恢复原主题。',
    'live.json 查看当前打开的窗口、控件和实际样式。ui.json 与 style.css 热更新，instructions.md 对应设置里的助手专用系统提示词，从下一次任务生效。以上随账号保存。',
    '新功能用 skill(name=skill-authoring,section=目录)，按需查步骤、示例或前端章节。在 ws:/skills/<名>/ 先写资源，最后写 skill.json。用 skills 工具箱试跑和验收。',
    'packs/<名>.json 控制行为包，enabled 是当前聊天启用状态（null 继承），shown 是面板显隐偏好。例 {"enabled":true,"shown":true}。skill_status 查实际启用和前端状态。'
  ].join('\n');

  function checkFields(value, names, location) {
    if (!modules.isObject(value)) throw new Error(location + ' 需要 JSON 对象');
    Object.keys(value).forEach(function (key) {
      if (!names.includes(key)) throw new Error(location + ' 未知字段 ' + key + '，可用 ' + names.join('、'));
    });
  }

  function checkUi(value) {
    checkFields(value, ['title', 'placeholder', 'shortcuts'], 'ui.json');
    var ui = Object.assign({}, DEFAULT_UI, value);
    if (typeof ui.title !== 'string' || typeof ui.placeholder !== 'string') throw new Error('title 与 placeholder 应为字符串');
    if (!Array.isArray(ui.shortcuts)) throw new Error('shortcuts 应为按钮数组');
    ui.shortcuts.forEach(function (item, i) {
      var loc = 'shortcuts[' + i + ']';
      checkFields(item, ['label','prompt','draft','tab','skill','action','input'], loc);
      function has(key) { return typeof item[key] === 'string' && !!item[key].trim(); }
      var kinds = ['prompt','draft','tab','skill'].filter(function (key) { return item[key] !== undefined; });
      if (!has('label') || kinds.length !== 1 || !has(kinds[0])) throw new Error(loc + ' 需要 label 和唯一的非空字符串 prompt、draft、tab 或 skill');
      if (has('tab') && !['chat','skills','memory','settings','guide'].includes(item.tab)) throw new Error(loc + ' 的 tab 应为 chat、skills、memory、settings 或 guide');
      if (has('skill') && !has('action')) throw new Error(loc + ' 缺少 action');
      if (!has('skill') && (item.action !== undefined || item.input !== undefined)) throw new Error(loc + ' 的 action 和 input 与 skill 配套使用');
    });
    return ui;
  }

  function installAssistantSpace(vfs, agent, skills, dock, live) {
    function config() {
      var saved = agent.getSettings().customUi;
      var ui;
      try { ui = checkUi(saved.layout || {}); } catch (_) { ui = DEFAULT_UI; }
      return { layout: ui, css: typeof saved.css === 'string' ? saved.css : '' };
    }

    function packName(segs) {
      var m = segs.length === 2 && segs[0] === 'packs' && /^([a-z0-9][a-z0-9-]{1,47})\.json$/.exec(segs[1]);
      return m && m[1];
    }

    function pack(name) {
      var status = skills.status(name), panel = dock();
      if (!status) return null;
      var local = status.chatSwitch !== undefined ? status.chatSwitch : status.levels.chat;
      return { enabled: local, shown: !!(panel && panel.shown(name)) };
    }

    async function changePack(name, value) {
      var item = skills.get(name), panel = dock();
      if (!item) throw new Error('未找到行为包 ' + name);
      if (item.error) throw new Error(item.error);
      checkFields(value, ['enabled', 'shown'], '行为包设置');
      if (value.enabled != null && typeof value.enabled !== 'boolean') throw new Error('enabled 取 true、false 或 null');
      if (value.shown !== undefined && typeof value.shown !== 'boolean') throw new Error('shown 取 true 或 false');
      if (value.shown !== undefined && !panel) throw new Error('行为包面板尚未就绪');
      var before = pack(name);
      if (value.enabled !== undefined && value.enabled !== before.enabled) await skills.enable(name, 'chat', value.enabled);
      if (value.shown !== undefined && value.shown !== before.shown) panel.setShown(name, value.shown);
    }

    function json(value) { return value == null ? null : JSON.stringify(value, null, 1); }
    var files = {
      'README.md': '定制指南与示例', 'ui.json': '标题、输入提示、快捷按钮',
      'style.css': '主窗口样式', 'live.json': '当前窗口实际效果（只读）',
      'instructions.md': '助手专用系统提示词', packs: '行为包启停与面板显隐'
    };
    vfs.mount({
      id: 'assistant', title: '助手自身：界面、主题、快捷按钮、指令与行为包',
      hint: '读 assistant:/README.md 定制主窗口前端、快捷动作、行为包启停与显隐',
      scope: function (segs) { return packName(segs) ? 'chat' : 'workspace'; },
      verification: function (segs) { return packName(segs) || segs[0] === 'ui.json' ? 'patch' : 'text'; },
      list: function (segs, options) {
        var items = !segs.length ? Object.keys(files).map(function (name) { return { name: name, dir: name === 'packs', note: files[name] }; })
          : segs.length === 1 && segs[0] === 'packs' ? skills.list().map(function (item) { return { name: item.name + '.json', note: item.title }; }) : [];
        var start = options.offset || 0;
        return { total: items.length, items: items.slice(start, start + (options.limit || 100)) };
      },
      read: function (segs) {
        var name = packName(segs);
        if (name) return json(pack(name));
        if (segs.length !== 1) return null;
        switch (segs[0]) {
          case 'README.md': return GUIDE;
          case 'ui.json': return json(config().layout);
          case 'style.css': return config().css;
          case 'live.json': return json(live());
          case 'instructions.md': return agent.getSettings().assistantSystemPrompt;
          default: return null;
        }
      },
      write: async function (segs, text) {
        var name = packName(segs);
        if (name) return changePack(name, JSON.parse(text));
        var key = segs.length === 1 && segs[0];
        if (key === 'instructions.md') { agent.saveSettings({ assistantSystemPrompt: text }); return; }
        var next = config();
        if (key === 'ui.json') next.layout = checkUi(JSON.parse(text));
        else if (key === 'style.css') next.css = text;
        else throw new Error('请按 assistant:/README.md 中的可编辑文件名写入');
        agent.saveSettings({ customUi: next });
      }
    });
    return { config: config };
  }

  modules.installAssistantSpace = installAssistantSpace;
})(typeof globalThis !== 'undefined' ? globalThis : window);
