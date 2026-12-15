(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  /* 对点名的当前聊天任务验收。讨论、条件、改口和额外要求仍交给模型。 */
  function goalOf(source) {
    var goal = {};
    for (var part of source.parts) {
      var p = part.replace(/^(?:请)?(?:帮我)?/, ''), m;
      if ((m = /^(?:给|为)当前聊天(?:做|创建|安装)(?:一个|个)?(?:本地)?已读(行为包|面板)$/.exec(p))) {
        goal.create = true;
        if (m[1] === '面板') goal.panel = true;
      } else if ((m = /^包名\s*([a-z0-9][a-z0-9-]{1,47})$/.exec(p))) goal.name = m[1];
      else if ((m = /^动作\s*([a-z][a-z0-9_-]*)$/.exec(p))) goal.action = m[1];
      else if (/^试跑(?:并启用)?$/.test(p)) { goal.trial = true; if (p.includes('启用')) goal.enable = true; }
      else if (/^启用(?:并显示面板)?$/.test(p)) { goal.enable = true; if (p.includes('面板')) goal.panel = true; }
      else if (/^正式标记留给我(?:自己)?(?:点|点击)$/.test(p)) goal.manual = true;
      else if (!/^点一下把(?:已读)?状态\s*(?:seen\s*)?设为\s*(?:真|true)$/.test(p)) return null;
    }
    return goal.create && goal.trial && goal.enable && goal.manual ? goal : null;
  }

  function readAction(item, goal) {
    if (!item || item.error || item.code) return null;
    var m = item.manifest, actions = m.actions || [];
    if ((m.scope || 'chat') !== 'chat' || (m.hooks || []).length || m.defaults && m.defaults.enabled) return null;
    var matches = actions.filter(function (a) {
      if (goal.action && a.id !== goal.action || a.when != null || a.input != null) return false;
      var steps = a.steps || [], s = steps[0];
      return steps.length === 1 && s.type === 'set' && s.path === 'state.seen' && s.value === true && s.when == null;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  /* 只在用户明确要的效果可由完整动作满足时进入本地路线。先比较同版本的实际记录，再比较确认和改动次数。 */
  function candidates(rt, goal, deps) {
    if (!rt || !deps.canUse('skill_run') || !deps.canUse('write')) return [];
    var choices = [];
    rt.list().forEach(function (item) {
      var name = item.name, file = 'ws:/skills/' + name + '/skill.json', path = 'assistant:/packs/' + name + '.json';
      if (goal.name && name !== goal.name || !deps.canRead(file) || !deps.canRead(path)) return;
      var action = readAction(item, goal);
      if (!action) return;
      var status = rt.status(name), panel = deps.packState(name).panel;
      if (status.paused || !deps.canRead(rt.storage(name).chat + '/state.json')) return;
      var current = status.levels.chat === true;
      var change = !current || !!(goal.panel && !(panel && panel.shown && !panel.why));
      var permission = change ? deps.decision('write', { path: path, content: '{}' }) : 'allow';
      if (permission === 'deny' || deps.decision('skill_run', { name: name, action: action.id, dryRun: true }) === 'deny') return;
      var run = status.recent;
      var tested = modules.isSkillTrial(run, item, action.id);
      var quality = !tested ? 1 : run.status === 'done' && run.output === true ? 2 : 0;
      choices.push({ name: name, action: action.id, current: current, quality: quality, asks: permission === 'ask' ? 1 : 0,
        writes: Number(change), time: tested ? run.endedAt - run.startedAt : 0 });
    });
    return choices.sort(compare);
  }

  function compare(a, b) {
    return b.quality - a.quality || a.asks - b.asks || a.writes - b.writes || Number(b.current) - Number(a.current) || a.time - b.time;
  }

  async function loadTrial(deps, key, trialId) {
    if (!trialId || !/^sk-[a-z0-9-]+$/.test(trialId)) return null;
    var rt = deps.skills, status = rt.status(key);
    if (status && status.recent && status.recent.id === trialId) return status.recent;
    var ref = rt.storage(key).chat + '/runs/' + trialId + '.json';
    if (!deps.canRead(ref)) return null;
    var run = JSON.parse(await deps.vfs.readText(ref));
    return run && run.id === trialId ? run : null;
  }

  function packCheck(source, deps) {
    var goal = goalOf(source);
    if (!goal || !deps.skills) return null;
    var rt = deps.skills, name, settings, statePath, previousState, previousTrial, restoredTrial;
    var saved = deps.resume && (deps.resume.saved.base || deps.resume.saved.evidence);
    if (saved && saved.target) goal.name = saved.target;
    async function bind(key) {
      if (name) return name === key;
      if (goal.name && key !== goal.name) return false;
      var path = rt.storage(key).chat + '/state.json';
      if (!deps.canRead(path)) return false;
      previousState = await deps.vfs.readText(path);
      var status = rt.status(key);
      previousTrial = status && status.recent && status.recent.id;
      if (saved) restoredTrial = await loadTrial(deps, key, saved.trialId);
      statePath = path;
      name = key;
      settings = 'assistant:/packs/' + key + '.json';
      if (deps.task && !deps.task.base) deps.task.base = { target: key, stateHash: previousState == null ? '' : modules.hashText(previousState) };
      return true;
    }

    function trialReceipt(item, action, status) {
      var run = status && status.recent;
      if (!run || run.id === previousTrial) run = restoredTrial;
      return modules.isSkillTrial(run, item, action.id) && run.status === 'done' && run.output === true ? run.id : null;
    }

    return {
      start: async function () {
        await rt.ready();
        var choices = candidates(rt, goal, deps);
        if (choices.length > 1 && compare(choices[0], choices[1]) === 0) {
          var labels = choices.filter(function (c) { return !compare(choices[0], c); }).slice(0, 5).map(function (c) { return c.name; });
          return { proof: { issues: ['有多个合适的已读动作'] }, answer: '可用的已读行为包有「' + labels.join('」、「') + '」，用哪一个？' };
        }
        if (choices.length && await bind(choices[0].name)) return { local: true, route: choices[0] };
      },
      receipt: function (tool, args) {
        if (tool !== 'skill_run' || !args.dryRun || args.name !== name || !deps.task) return;
        var item = rt.get(name), action = readAction(item, goal);
        if (action) deps.task.base.trialId = trialReceipt(item, action, rt.status(name));
      },
      summary: function (proof) {
        return '已复用「' + name + '」并试跑成功，当前聊天已启用。' +
          (goal.panel ? proof.visible ? '面板已显示。' : '面板开关已打开，尚未核实实际显示。' : '') + '正式标记留给你点击。';
      },
      preflight: async function (tool, args, path) {
        var file = /^ws:\/skills\/([a-z0-9-]+)\/skill\.json(?:#|$)/.exec(path);
        if (/^(?:write|edit|remove)$/.test(tool) && !/^assistant:\/packs\//.test(path) && !/^ws:\/skills-data\//.test(path)) {
          var folder = /^ws:\/skills\/([a-z0-9-]+)\//.exec(path);
          if (!folder || (name || goal.name) && folder[1] !== (name || goal.name)) {
            return { outside: '本次只制作当前聊天的已读动作，已跳过无关改动。' };
          }
          // 模型也可能先写面板资源再写清单。只在新包内接受这一顺序。
          if (!name && !file && (rt.get(folder[1]) || !await bind(folder[1]))) {
            return { conflict: '已有同名行为包或无法核对目标，已保留原有资源。' };
          }
        }
        if (file) {
          var existing = !name && rt.get(file[1]);
          if (!deps.canRead(path) || !await bind(file[1])) return { conflict: '请核对要安装的行为包及当前聊天。' };
          if (existing) {
            if (readAction(existing, goal)) return { skip: '已找到当前聊天可用的同名已读动作，保留原包。' };
            return { conflict: '已有同名的其他行为包，保留了原包。新包要换个名字吗？' };
          }
          if (tool === 'write' && !path.includes('#')) {
            var config;
            try { config = JSON.parse(args.content); } catch (_) { /* 清单格式由现有校验器报告 */ }
            if (config && config.hooks && config.hooks.length) return { conflict: '手动已读动作不需要自动触发，已保留当前设置。' };
            if (config && (config.scope && config.scope !== 'chat' || config.defaults && config.defaults.enabled)) {
              config.scope = 'chat';
              config.defaults = Object.assign({}, config.defaults, { enabled: false });
              return { args: { path: args.path, content: JSON.stringify(config) }, expected: await deps.vfs.readText(path) };
            }
          }
        }
        if (tool === 'skill_run' && !args.dryRun) {
          if (args.name !== name) return { conflict: '正式动作留给你点击，未执行其他行为包。' };
          return { skip: '正式动作留给用户点击，改为核对试跑。' };
        }
        if (/^ws:\/skills-data\//.test(path)) return { conflict: '正式标记留给你点击，未改动业务数据。' };
        if (/^assistant:\/packs\//.test(path)) {
          if (path.split('#')[0] !== settings) return { conflict: '没有确认要启用的已读行为包。' };
          var item = rt.get(name), action = readAction(item, goal);
          if (!action || !trialReceipt(item, action, rt.status(name))) return { skip: '先核实试跑，再启用。' };
          if (!deps.canRead(settings)) return { conflict: '无法核实当前聊天的启用状态。' };
          return { expected: await deps.vfs.readText(settings) };
        }
      },
      answer: function (proof, text) {
        if (proof.ready && !proof.visible && /面板.{0,8}(?:显示|可见|出现|挂载)|显示了?面板/.test(text)) {
          return '已读动作已试跑并在当前聊天启用，面板开关已打开。尚未核实实际显示，第一次标记留给你点击。';
        }
        return text;
      },
      matches: function (s) {
        return name && ((s.validation || []).some(function (row) { return row.skill === name; }) ||
          s.name === 'skill_run' && s.args.name === name || String(s.args.path || '').split('#')[0] === settings);
      },
      inspect: async function () {
        var item = rt.get(name), status = rt.status(name), action = readAction(item, goal);
        var proof = { target: name, issues: [], installed: !!item && !item.error };
        if (!action) { proof.issues.push('尚未核实当前聊天中唯一的已读动作'); return proof; }
        proof.stateHash = previousState == null ? '' : modules.hashText(previousState);
        if (!deps.canRead(statePath) || saved && saved.stateHash !== undefined && saved.stateHash !== proof.stateHash ||
            previousState !== await deps.vfs.readText(statePath)) {
          proof.issues.push('正式已读状态发生变化或无法核对');
          return proof;
        }
        proof.trialId = trialReceipt(item, action, status);
        proof.tried = !!proof.trialId;
        proof.enabled = !!(status.enabled && status.levels.chat === true && !status.paused);
        if (!proof.tried) proof.issues.push('当前版本尚未成功试跑');
        if (!proof.enabled) proof.issues.push('当前聊天未启用');
        var panel = deps.packState(name).panel;
        proof.visible = !!(panel && panel.visible && !panel.why);
        proof.ready = !!(panel && panel.shown && !panel.why && proof.enabled && proof.tried);
        if (goal.panel && !proof.ready) proof.issues.push('面板尚未就绪');
        if (!proof.tried) {
          proof.fix = { name: 'skill_run', args: { name: name, action: action.id, dryRun: true } };
        } else if ((!proof.enabled || goal.panel && !proof.ready) && !status.paused && deps.canRead(settings)) {
          var prefs = { enabled: true };
          if (goal.panel) prefs.shown = true;
          proof.fix = { name: 'write', args: { path: settings, content: JSON.stringify(prefs) },
            expected: await deps.vfs.readText(settings) };
        }
        return proof;
      }
    };
  }

  /* 只有主动查相关能力时才附上做法，常驻工具声明和轻聊提示保持不变。 */
  function methods(terms, deps) {
    var text = terms.join(' '), list = [], rt = deps.skills;
    if (/窗口|快捷|草稿|assistant:\//.test(text) && deps.canUse('write') && deps.canRead('assistant:/ui.json')) {
      list.push({ kind: 'tool', name: 'write', scope: 'workspace', target: 'assistant:/ui.json',
        requires: '先读标题和现有入口，草稿用 draft', verify: '回读设置及 live.json 的可见标题与按钮', cost: { requests: 0, writes: 1 } });
    }
    if (/世界书|条目|定点|wb:\//.test(text) && deps.canUse('edit')) {
      list.push({ kind: 'tool', name: 'edit', scope: 'wb', requires: '定位唯一条目和原句',
        verify: '比较完整正文，保留非目标段落', cost: { requests: 0, writes: 1 } });
    }
    if (rt && /逐条|每条|每次|记录回复|回复记录|航线|去重/.test(text) && deps.canUse('write') && deps.canUse('skill_run')) {
      list.push({ kind: 'compose', name: 'reply-log', scope: 'chat',
        requires: '单次或按钮用手动动作。明确要求自动时才开 after_reply，按消息排队，write 用 segment 和 by=reply',
        verify: '试跑、同条去重、重掷替换、暂停保留历史。浏览器关闭期间不运行，重开可用 chat_open 补记',
        cost: { requests: 0 } });
    }
    if (!rt || !/已读|面板|行为包|前端|动作|技能|skill/.test(text)) return list;
    if (/已读/.test(text)) {
      candidates(rt, { panel: /面板/.test(text) }, deps).slice(0, 4).forEach(function (c) {
        list.push({ kind: 'action', name: c.name, action: c.action, scope: 'chat', requires: '当前聊天，正式标记由用户点击',
          verify: '试跑已读为真，正式状态不变，回查聊天开关', cost: { requests: 0, writes: c.writes, confirmations: c.asks } });
      });
    } else {
      rt.list().some(function (item) {
        if (item.error || !deps.canRead('ws:/skills/' + item.name + '/skill.json')) return false;
        (item.manifest.actions || []).some(function (a) {
          if (!terms.some(function (term) { return [item.name, item.title, a.id, a.label].join(' ').toLowerCase().includes(term); })) return false;
          list.push({ kind: 'action', name: item.name, action: a.id, scope: item.manifest.scope || 'chat',
            requires: a.input ? '先核对动作所需输入' : '核对当前启用范围', verify: 'skill_status 与试跑回执', cost: '依动作步骤而定' });
          return list.length >= 4;
        });
        return list.length >= 4;
      });
    }
    if (deps.canUse('write') && deps.canUse('skill_run') && deps.canUse('skill_status')) {
      list.push({ kind: 'compose', name: 'skill-authoring', scope: 'chat', requires: '现有动作不能覆盖时按需查步骤和前端。先写资源，再写 skill.json',
        verify: '校验、试跑、核对聊天启用和面板可见性', cost: '新建包并试跑，按需生成代码' });
    }
    return list;
  }

  modules.loadOutcomeTrial = loadTrial;
  modules.agentMethods = methods;
  modules.readPackAction = readAction;
  modules.createPackCheck = packCheck;
})(typeof globalThis !== 'undefined' ? globalThis : window);
