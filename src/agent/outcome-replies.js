(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  /* 只为明确的逐条记录生成声明式动作。正文来自宿主，不拼进脚本，也不把聊天写进包。 */
  function topic(source, raw) {
    var label = /^(?:航线|航程|见闻|旅程|天气|旅途)$/.test(raw) ? raw : source.value(raw, true);
    return /^[\p{L}\p{N}·_-]{1,24}$/u.test(label) ? label : '';
  }

  function goalOf(source) {
    var text = source.parts.join('，').replace(/^(?:请)?(?:在当前聊天(?:中|里)?，?)?/, '');
    var swap = /，(?:上次那个|刚才那个)先停(?:一下|了)?$/.exec(text);
    if (swap) text = text.slice(0, swap.index);
    var m = /^(?:从现在起|以后)，?(?:每条回复|每次收到回复|每收到一条回复)，?(?:都)?(?:帮我)?(?:自动)?(?:记录|记)(?:一次|一条)?(.+?)(?:，同一条只记一次)?$/.exec(text);
    if (m) {
      var label = topic(source, m[1]);
      return label ? { label: label, mode: 'auto', swap: !!swap } : null;
    }
    if (swap) return null;
    m = /^(?:帮我)?(?:记一下|记一次|把(?:上一条|这条|最后一条|最近一条)回复记到)(.+)$/.exec(text);
    if (m && topic(source, m[1])) return { label: topic(source, m[1]), mode: 'once' };
    m = /^(?:在最后)?(?:加|新增|添加)(?:一个|个)(.+?)(?:快捷)?按钮，(?:点一下|点它|点击时)把(?:上一条|这条|最近一条)回复记到(.+)$/.exec(text);
    if (m && source.value(m[1]) && topic(source, m[2])) {
      return { mode: 'button', button: source.value(m[1]), label: topic(source, m[2]) };
    }
    var last = '(?:上次那个|这个|刚才那个)';
    if (new RegExp('^' + last + '(?:先停|暂停|停用)(?:一下|了)?$').test(text)) return { mode: 'pause' };
    if (new RegExp('^恢复' + last + '$').test(text)) return { mode: 'resume' };
    m = /^(暂停|停用|恢复)(?:记录)?(.+?)(?:记录)?$/.exec(text);
    if (m && topic(source, m[2])) return { mode: m[1] === '恢复' ? 'resume' : 'pause', label: topic(source, m[2]) };
    return null;
  }

  function recipe(label) {
    var name = 'reply-log-' + modules.directorCore.hashId(label);
    var step = { id: 'save', type: 'write', mode: 'segment', by: 'reply', path: '${storage.chat}/log.jsonl', value: '${trigger.ai}' };
    return {
      schema: 'reader-ii-skill/1', name: name, title: label + '记录', version: '1',
      description: '在本聊天逐条保存回复正文。重掷更新原记录。暂停只停止以后的自动记录。',
      scope: 'chat', defaults: { enabled: false },
      actions: [{ id: 'record', label: '记' + label, steps: [step] }],
      hooks: [
        { id: 'catchup', label: '补记' + label, on: 'chat_open', mode: 'blocking', concurrency: 'queue',
          steps: [{ id: 'save', type: 'write', mode: 'segment', by: 'reply', path: step.path, catchUp: true }] },
        { id: 'log', label: '记' + label, on: 'after_reply', per: 'message', mode: 'blocking', concurrency: 'queue', steps: [step] },
        { id: 'revise', label: '更新' + label, on: 'message_changed', when: 'trigger.event == "MESSAGE_SWIPED" || trigger.event == "MESSAGE_EDITED"', mode: 'blocking', concurrency: 'queue', steps: [step] }
      ]
    };
  }

  function replyCheck(source, deps) {
    var goal = goalOf(source), rt = deps.skills;
    if (!goal || !rt) return null;
    var saved = deps.resume && deps.resume.saved.base;
    if (!goal.label) goal.label = saved && saved.label || deps.lastReplyLog();
    var previous = goal.swap && (saved && saved.previous || deps.lastReplyLog(goal.label));
    if (!goal.label || goal.swap && !previous) return { start: function () {
      return { proof: { issues: ['未找到可指代的记录任务'] }, answer: '这段对话里没找到对应的记录任务。你指的是哪一项？' };
    } };
    var manifest = recipe(goal.label), name = manifest.name;
    var old = previous && recipe(previous), oldSettings = old && 'assistant:/packs/' + old.name + '.json';
    var file = 'ws:/skills/' + name + '/skill.json', settings = 'assistant:/packs/' + name + '.json';
    var data, before, trial, latest;
    var once = goal.mode === 'once', button = goal.button && { label: goal.button, skill: name, action: 'record' };
    var manual = once || !!button, action = manual ? 'record' : 'log';
    function matches(item, expected) {
      return item && !item.code && !item.error && Object.keys(item.files).length === 1 &&
        modules.sameVfsValue(JSON.parse(item.files['skill.json']), expected || manifest);
    }
    function rememberTrial(item, run) {
      if (!modules.isSkillTrial(run, item, action) || run.status !== 'done' || !run.writes.includes(data)) return;
      trial = run.id;
      if (deps.task && deps.task.base) deps.task.base.trialId = trial;
    }
    function summary() {
      if (button) return '已在助手窗口保存「' + goal.button + '」按钮。点一下，把当前聊天最近一条回复收进「' + manifest.title + '」。';
      if (once) return '最近一条回复已收进「' + manifest.title + '」，同一条只记一次。';
      if (goal.mode === 'pause') return '已暂停当前聊天的「' + manifest.title + '」，以前的记录都保留了。';
      return (old ? '已暂停「' + old.title + '」，历史仍在。' : '') + '已在当前聊天启用「' + manifest.title + '」。每条新回复保存一份正文，重掷更新原记录。页面关闭时不运行，重开本聊天后补记能定位的回复。说“上次那个先停”可暂停并保留历史。';
    }
    async function inspect() {
      var proof = { target: name, label: goal.label, recurring: !manual, issues: [] };
      function need(text, fix) {
        proof.issues.push(text);
        if (fix) proof.fix = fix;
        return proof;
      }
      if (deps.unbound) return need('请在要记录的聊天里开启');
      if (deps.task && !deps.task.base) deps.task.base = { label: goal.label, target: name, previous: previous };
      if (old) {
        proof.previous = previous;
        var oldFile = 'ws:/skills/' + old.name + '/skill.json';
        if (!deps.canRead(oldFile) || !deps.canRead(oldSettings) || !matches(rt.get(old.name), old) ||
            rt.status(old.name).levels.chat == null) return need('无法核对上次的记录任务，保留了当前设置');
        proof.paused = !rt.status(old.name).enabled;
      }
      data = rt.storage(name).chat + '/log.jsonl';
      if (![file, settings, data].every(deps.canRead)) return need('无法核对当前聊天的记录与启用范围');
      var ledger = rt.storage(name).chat + '/ledger.json';
      if (once) {
        latest = deps.latestReply();
        if (!latest || !deps.canRead(ledger)) return need('没有可核对的回复或记录');
        if (deps.task) {
          if (deps.task.base.stamp && deps.task.base.stamp !== latest.stamp) return need('待记录的回复已改变，保留了原记录');
          deps.task.base.stamp = latest.stamp;
        }
      }
      var ui = 'assistant:/ui.json', sourceText, present;
      if (button) {
        if (!deps.canRead(ui)) return need('无法核对现有按钮');
        sourceText = await deps.vfs.readText(ui);
        var sameLabel = JSON.parse(sourceText).shortcuts.filter(function (b) { return b.label === button.label; });
        present = sameLabel.length === 1 && modules.sameVfsValue(sameLabel[0], button);
        if (sameLabel.length && !present) return need('已有同名按钮，保留了原动作。新按钮要换个名字吗？');
      }
      var item = rt.get(name);
      if (!item) {
        if (!manual && goal.mode !== 'auto') return need('没有找到这项记录，保留了现有设置');
        if (await deps.vfs.readText(file) != null) return need('已有同名文件，已保留原件');
        return need('尚未安装记录动作', { name: 'write', args: { path: file, content: JSON.stringify(manifest) }, expected: null });
      }
      if (!matches(item)) return need('同名行为包的做法不同，保留了原包');
      var status = rt.status(name);
      if (status.levels.global || status.levels.card) return need('现有记录作用于其他范围，请先核对启用范围');
      if (!manual && goal.mode !== 'auto' && status.levels.chat == null) return need('当前聊天没有这项自动记录');
      if (goal.mode === 'pause') {
        proof.enabled = status.enabled;
        if (!status.enabled) return proof;
        return need('尚未停止记录', { name: 'write', args: { path: settings, content: '{"enabled":false}' },
          expected: await deps.vfs.readText(settings) });
      }
      if (rt.getSettings().paused || status.paused || status.pausedHooks.length) return need('记录动作已暂停，请在行为包里核对暂停状态');
      proof.enabled = status.levels.chat === true && status.enabled;
      if (!trial && saved && saved.trialId) rememberTrial(item, await modules.loadOutcomeTrial(deps, name, saved.trialId));
      if (trial) proof.trialId = trial;
      function pausePrevious() {
        if (old && !proof.paused) return deps.vfs.readText(oldSettings).then(function (current) {
          return need('上次的记录仍在运行', { name: 'write', args: { path: oldSettings, content: '{"enabled":false}' }, expected: current });
        });
        return proof;
      }
      if (once) {
        var rows = (await deps.vfs.readText(data) || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
        var entries = JSON.parse(await deps.vfs.readText(ledger) || '[]');
        var found = rows.filter(function (r) {
          return (!latest.id || r.id === latest.id) && r.text === latest.text && modules.sameVfsValue(r.anchors, [latest.anchor]);
        });
        if (found.length === 1 && entries.some(function (e) { return e.path === data && e.segmentId === found[0].id; })) return proof;
      } else if (button ? present : proof.enabled) return pausePrevious();
      if (!trial) rememberTrial(item, status.recent);
      if (!trial) {
        before = await deps.vfs.readText(data);
        return need('需要先试跑记录动作', { name: 'skill_run', args: { name: name, action: action, dryRun: true } });
      }
      if (before !== undefined && before !== await deps.vfs.readText(data)) return need('试跑期间记录发生了变化，保留了当前设置');
      proof.trialId = trial;
      if (button) return need('尚未添加按钮', { name: 'write', args: { path: ui + '#/shortcuts/-', content: JSON.stringify(button) },
        expected: sourceText });
      if (once) return need('尚未记录本条回复', { name: 'skill_run', snapshots: [data, ledger],
        args: { name: name, action: action, input: { replyStamp: latest.stamp } } });
      if (old && !proof.paused) return pausePrevious();
      var partial = old ? '已暂停「' + old.title + '」，' : '';
      return need(partial + '「' + manifest.title + '」尚未在当前聊天启用', { name: 'write', args: { path: settings, content: '{"enabled":true}' },
        expected: await deps.vfs.readText(settings) });
    }
    return {
      start: async function () {
        await rt.ready();
        return { local: true, route: { name: name, scope: 'chat', action: goal.mode } };
      },
      receipt: function (tool, args) {
        if (tool === 'skill_run' && args.name === name && args.dryRun) {
          var status = rt.status(name);
          if (status) rememberTrial(rt.get(name), status.recent);
        }
      },
      preflight: function (tool, args, target) {
        if (target !== file) return { verify: function () {
          var now = once && deps.latestReply();
          return matches(rt.get(name)) && (!once || now && now.stamp === latest.stamp) &&
            (!old || matches(rt.get(old.name), old) && (target === oldSettings || !rt.status(old.name).enabled));
        } };
      },
      inspect: inspect, summary: summary
    };
  }

  modules.createReplyCheck = replyCheck;
})(typeof globalThis !== 'undefined' ? globalThis : window);
