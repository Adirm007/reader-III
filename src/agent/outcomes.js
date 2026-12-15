(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var UI = 'assistant:/ui.json';

  /* 只识别有明确字面值的请求。引号里的标点、空格以及“发送”等词都是用户数据。 */
  function clauses(input) {
    if (!input || input.length > 4000 || /[\x01\x02]/.test(input)) return null;
    var literals = [];
    var text = input.replace(/“([^”]*)”|「([^」]*)」|『([^』]*)』|"([^"]*)"|‘([^’]*)’/g, function (match) {
      return '\x01' + (literals.push(match.slice(1, -1)) - 1) + '\x02';
    });
    if (/[“”「」『』"‘’？?]/.test(text)) return null;
    function value(part, quoted) {
      var raw = part.trim(), m = /^\x01(\d+)\x02$/.exec(raw);
      if (m) return literals[+m[1]].trim() ? literals[+m[1]] : '';
      if (quoted || !/^[\p{L}\p{N}·_-]{1,40}$/u.test(raw)) return '';
      return /还有|还有个|改成|换成|叫做|暂时|以后|或者|还是|只要|不想|就好|就行|并且|然后|顺便|同时|别动|先别|不要|的话|如果|怎么|吗$|吧$/.test(raw) ? '' : raw;
    }
    return { parts: text.split(/[,，、。；;！!\n]/).map(function (p) { return p.trim(); }).filter(Boolean), value: value };
  }

  function windowGoal(source) {
    var goal = {};
    for (var part of source.parts) {
      var p = part.replace(/^(?:请)?(?:帮我)?/, ''), m;
      if (!goal.title && (m = /^(?:把|将)?(?:你(?:自己)?的|助手的?)?(?:主)?窗口(?:标题)?(?:改成|改叫|换成|改为|设为)(.+)$/.exec(p))) {
        goal.title = source.value(m[1]);
        if (!goal.title) return null;
      } else if (/^(?:保留(?:原来|现有|原有)?的?(?:快捷)?按钮|原来的按钮都保留|保留(?:所有|全部)?原按钮)$/.test(p)) {
        goal.keep = true;
      } else if (!goal.label && (m = /^(?:在)?(?:最后|末尾)?(?:添加|加|新增)(?:一个|个)(?:快捷按钮|按钮)?(.+)$/.exec(p))) {
        goal.last = /^(?:在)?(?:最后|末尾)/.test(p);
        goal.label = source.value(m[1].replace(/(?:快捷)?按钮$/, ''));
        if (!goal.label) return null;
      } else if (!goal.draft && (m = /^(?:点一下|点击后|点击时|点它)只?往(?:输入框|草稿)(?:填|追加)(.+)$/.exec(p))) {
        goal.draft = source.value(m[1], true);
        if (!goal.draft) return null;
      } else if (!goal.draft && (m = /^(?:点一下|点击后|点击时|点它)只?把(.+?)(?:填进|填入|追加到|放入|放进)(?:输入框|草稿)$/.exec(p))) {
        goal.draft = source.value(m[1], true);
        if (!goal.draft) return null;
      } else if (goal.label && (m = /^已经有(.+?)时只保留一个$/.exec(p)) && source.value(m[1]) === goal.label) {
        goal.unique = true;
      } else return null;
    }
    return goal.label && goal.draft ? goal : null;
  }

  // 同名且动作完全相同才可复用。只有明确「只保留一个」才能合并原有副本。
  function buttonPlan(goal, original) {
    var add = { label: goal.label, draft: goal.draft }, keep = [], first = -1;
    for (var b of original) {
      if (b.label !== goal.label) { keep.push(b); continue; }
      if (!modules.sameVfsValue(b, add) || first >= 0 && !goal.unique) return null;
      if (first < 0) first = keep.length;
    }
    var wanted = keep.slice();
    wanted.splice(first < 0 || goal.last ? keep.length : first, 0, add);
    return { add: add, keep: keep, wanted: wanted, reuse: first >= 0 };
  }

  function checkWindow(goal, before, layout) {
    var issues = [], list = layout.shortcuts, plan = buttonPlan(goal, before.shortcuts);
    if (layout.title !== (goal.title || before.title)) issues.push('窗口标题未符合要求');
    if (layout.placeholder !== before.placeholder) issues.push('原输入提示被改动');
    var matches = list.filter(function (b) { return b.label === goal.label; });
    var button = '草稿按钮「' + goal.label + '」';
    if (!matches.length) issues.push('缺少' + button);
    else if (matches.length > 1) issues.push(button + '重复');
    else if (matches[0].draft !== goal.draft) issues.push(button + '点击动作或内容不符');
    else if (goal.last && list[list.length - 1] !== matches[0]) issues.push(button + '未在末尾');
    var original = plan ? plan.keep : before.shortcuts, kept = 0;
    list.forEach(function (b) {
      if (kept < original.length && modules.sameVfsValue(original[kept], b)) kept++;
    });
    if (kept < original.length || !issues.length && (!plan || !modules.sameVfsValue(list, plan.wanted))) {
      issues.push('原有按钮内容或顺序改变');
    }
    if (hasOtherButtons(list, before.shortcuts, goal.label)) issues.push('出现了未要求的新按钮');
    return { target: UI, issues: issues };
  }

  // 每个旧按钮只能匹配一次，防止整组提议在保留原按钮的同时夹带新入口或重复旧入口。
  function hasOtherButtons(list, original, label) {
    var rest = original.slice();
    for (var b of list) {
      if (b && b.label === label) continue;
      var index = rest.findIndex(function (item) { return modules.sameVfsValue(item, b); });
      if (index < 0) return true;
      rest.splice(index, 1);
    }
    return false;
  }

  /* 只修复本轮可归因的差异。优先追加或改单项。旧按钮有同名但不同动作时保留歧义。 */
  function windowFix(goal, before, layout) {
    if (layout.title !== (goal.title || before.title)) return write(UI + '#/title', goal.title || before.title);
    if (layout.placeholder !== before.placeholder) return write(UI + '#/placeholder', before.placeholder);
    var plan = buttonPlan(goal, before.shortcuts), list = layout.shortcuts;
    if (!plan || modules.sameVfsValue(list, plan.wanted)) return null;
    var add = plan.add, keep = plan.keep, wanted = plan.wanted, path = UI + '#/shortcuts';
    if (!plan.reuse && modules.sameVfsValue(list, keep)) return write(path + '/-', add);
    if (!plan.reuse && list.length === wanted.length && list[list.length - 1].label === goal.label && modules.sameVfsValue(list.slice(0, -1), keep)) {
      return write(path + '/' + keep.length, add);
    }
    /* 不覆盖计划外新增的内容。整体还原仅限于能对上本轮镜像的旧按钮和本次新增按钮。 */
    return hasOtherButtons(list, keep, goal.label) ? null : write(path, wanted);
  }

  function write(path, value) {
    return { name: 'write', args: { path: path, content: typeof value === 'string' ? value : JSON.stringify(value) } };
  }

  function base(path) {
    try { return modules.parseVfsPath(path).canonical.split('#')[0]; } catch (_) { return ''; }
  }

  function windowCheck(goal, deps) {
    var initial;
    async function snapshot() {
      if (!deps.canRead(UI) || !initial) return { conflict: '无法核对原有按钮，已保留当前窗口。' };
      var row = await deps.journal.change(deps.run, UI);
      var current = await deps.vfs.readText(UI), layout = JSON.parse(current);
      var before = row ? JSON.parse(row.before) : initial;
      var last = row && deps.run.lastWrite;
      var conflict = { conflict: '窗口已被其他操作修改，保留了最新内容。' };
      if (!before || !layout || (row && (!last || row.afterHash !== modules.hashText(last)))) return conflict;
      var prior = row ? JSON.parse(last) : initial;
      if (!modules.sameVfsValue(prior, layout)) {
        /* 标题或目标按钮被其他操作改过时不替对方作决定。只合并未触及的字段和新追加的其他入口。 */
        if (prior.title !== layout.title && goal.title && layout.title !== goal.title) return conflict;
        var added = layout.shortcuts.slice(prior.shortcuts.length);
        if (!modules.sameVfsValue(prior.shortcuts, layout.shortcuts.slice(0, prior.shortcuts.length)) ||
            added.some(function (b) { return b.label === goal.label; })) return conflict;
        before = Object.assign({}, before, { shortcuts: before.shortcuts.concat(added) });
        if (prior.placeholder !== layout.placeholder) before.placeholder = layout.placeholder;
        if (prior.title !== layout.title) before.title = layout.title;
        if (row && !await deps.journal.rebase(deps.run, UI, JSON.stringify(before, null, 1), current)) return conflict;
        if (!row) initial = layout;
      }
      return { before: before, layout: layout, current: current };
    }
    async function evidence(before, layout) {
      var proof = checkWindow(goal, before, layout);
      proof.saved = !proof.issues.length;
      if (!proof.saved) return proof;
      var live;
      try {
        var path = 'assistant:/live.json';
        if (deps.canRead(path)) live = JSON.parse(await deps.vfs.readText(path));
      } catch (_) { /* 未打开的窗口仍能核对保存值 */ }
      proof.visible = !!(live && live.open && live.title === layout.title &&
        modules.sameVfsValue(live.shortcuts, layout.shortcuts.map(function (b) { return b.label; })));
      if (live && live.open && !proof.visible) proof.issues.push('设置已保存，窗口显示尚未同步');
      return proof;
    }
    return {
      answer: function (proof, text) {
        if (!proof.saved || proof.issues.length) return text;
        if (/已(?:经)?(?:点击|点过|实测)|测试通过|实测过/.test(text) ||
            !proof.visible && /显示|可见|看到了|已出现|已经出现|已生效/.test(text)) {
          return '窗口设置已保存，' + (proof.visible ? '已核对窗口中的按钮。' : '尚未核实窗口显示。') +
            '「' + goal.label + '」设为只追加草稿。';
        }
        return text;
      },
      summary: function () { return '窗口设置已补齐，「' + goal.label + '」只追加草稿。'; },
      start: async function () {
        if (!deps.canRead(UI)) return;
        deps.run.watchPath = UI;
        initial = JSON.parse(await deps.vfs.readText(UI));
        if (deps.task && !deps.run.seen[UI]) {
          var titleHash = modules.hashText(initial.title);
          var base = deps.task.base;
          if (base && base.title !== titleHash && goal.title && initial.title !== goal.title) {
            var conflict = '窗口标题已被其他操作修改，已保留现状。';
            return { proof: { target: UI, issues: [conflict] }, answer: conflict };
          }
          deps.task.base = { target: UI, title: titleHash };
        }
        var view = await snapshot();
        if (view.conflict) return { proof: { target: UI, issues: [view.conflict] }, answer: view.conflict };
        var proof = await evidence(view.before, view.layout);
        if (deps.resume && !proof.saved) return { local: true, route: { name: 'resume', target: UI } };
        var plan = buttonPlan(goal, view.before.shortcuts);
        if (!proof.saved && plan && plan.reuse) return { local: true, route: { name: 'reuse', target: UI } };
        if (!proof.issues.length) {
          return { proof: proof, answer: '窗口设置已符合要求，「' + goal.label + '」只追加草稿，保留了现有按钮。' };
        }
      },
      preflight: async function (name, args, path, repair) {
        if (path.split('#')[0] !== UI) return;
        var view = await snapshot();
        if (view.conflict) return view;
        if (repair) return { expected: view.current };
        var outside = { outside: '仅按要求调整标题或追加草稿按钮，已跳过其他布局改动。' };
        if (path === UI + '#/title') return goal.title && name !== 'remove' ? { expected: view.current } : outside;
        var before = view.before;
        var plan = buttonPlan(goal, before.shortcuts);
        if (!plan) {
          return { conflict: '已有同名按钮「' + goal.label + '」，保留了原动作。新按钮要换个名字吗？' };
        }
        if (name !== 'write') return outside;
        var group = UI + '#/shortcuts';
        if (path === group) {
          var buttons = JSON.parse(args.content);
          if (Array.isArray(buttons) && hasOtherButtons(buttons, before.shortcuts, goal.label)) return outside;
        } else if (path === group + '/-' || path === group + '/' + view.layout.shortcuts.length) {
          if (JSON.parse(args.content).label !== goal.label) return outside;
        } else if (path !== UI) return outside;
        if (path === UI) {
          var wanted = Object.assign({}, before, { title: goal.title || before.title, shortcuts: plan.wanted });
          if (!modules.sameVfsValue(wanted, JSON.parse(args.content))) {
            return { args: { path: args.path, content: JSON.stringify(wanted) }, expected: view.current };
          }
        }
        return { expected: view.current };
      },
      matches: function (s) {
        return /^(?:write|edit|remove)$/.test(s.name) && base(s.args.path) === UI;
      },
      inspect: async function () {
        var view = await snapshot();
        if (view.conflict) return { target: UI, issues: [view.conflict] };
        var before = view.before, layout = view.layout, current = view.current;
        var proof = await evidence(before, layout);
        if (!proof.saved) proof.fix = windowFix(goal, before, layout);
        if (proof.fix) proof.fix.expected = current;
        return proof;
      }
    };
  }

  /* 只对明确指定条目、字段和新旧值的定点编辑做推导。正文其余部分必须逐字保留。 */
  function bookGoal(source) {
    var parts = source.parts.slice();
    if (/^(?:保留其他内容|其他(?:内容)?不动|只改这一处(?:并核对)?|其余不变)$/.test(parts[parts.length - 1])) parts.pop();
    var m = /^(?:请)?(?:帮我)?只?(?:把|将)(?:世界书《([^》]+)》的?)?(?:条目)?(.+?)(?:中的?|里的?|的)，?(.+?)(?:从|由)(.+?)(?:改到|改成|改为|换成)(.+)$/.exec(parts.join('，'));
    if (!m) return null;
    var entry = source.value(m[2]), field = source.value(m[3]), from = source.value(m[4]), to = source.value(m[5]);
    if (!entry || !field || !from || !to || from === to || /[#/]/.test(entry) || /\.meta\.json$/.test(entry)) return null;
    return { book: m[1], entry: entry, field: field, from: from, to: to };
  }

  function replacement(goal, text) {
    var field = goal.field.replace(/开始时间$/, '') || goal.field;
    var markers = [goal.field, field].filter(function (s, i, all) { return i === all.indexOf(s); });
    function locate(word) {
      var hits = [];
      markers.forEach(function (key) {
        var at = text.indexOf(key);
        while (at >= 0) {
          var start = at + key.length;
          var join = /^(?:从|由|为|是|[:：])?[ \t]*/.exec(text.slice(start, start + 32))[0];
          var offset = start + join.length;
          if (text.startsWith(word, offset)) hits.push({ start: at, offset: offset });
          at = text.indexOf(key, start);
        }
      });
      return hits;
    }
    var from = locate(goal.from), to = locate(goal.to);
    if (!from.length && to.length === 1) return { wanted: text };
    if (from.length !== 1 || to.length) return null;
    var at = from[0], end = at.offset + goal.from.length;
    return { wanted: text.slice(0, at.offset) + goal.to + text.slice(end),
      old: text.slice(at.start, end), next: text.slice(at.start, at.offset) + goal.to };
  }

  function bookCheck(goal, deps) {
    var path, before, uid, edit, problem = '暂时无法核对「' + goal.entry + '」的原文，已保留现状。';
    return {
      start: async function () {
        var books = goal.book ? [goal.book] : await deps.linkedWorldbooks();
        var found = [];
        for (var book of books) {
          var dir = 'wb:/' + modules.vfsEnc(book);
          if (!deps.canRead(dir) || !deps.canRead(dir + '/')) return;
          var rows = await deps.vfs.list(dir, { limit: 100000, identity: true });
          if (rows.total > rows.items.length) return;
          rows.items.forEach(function (row) {
            if (row.name === goal.entry || row.name.startsWith(goal.entry + '#')) found.push({ path: dir + '/' + modules.vfsEnc(row.name), uid: row.uid });
          });
        }
        if (found.length > 1) { problem = '有多个「' + goal.entry + '」条目，要改哪一个？'; return; }
        if (!found.length || !deps.canRead(found[0].path)) return;
        path = found[0].path;
        uid = found[0].uid;
        before = await deps.vfs.readText(path);
        if (before == null) return;
        var prior = deps.task && deps.task.base;
        if (prior && (prior.target !== path || prior.uid !== uid || prior.hash !== modules.hashText(before) && !deps.run.seen[path])) {
          return { proof: { target: path, issues: ['条目已变动'] }, answer: '上次要改的条目已变动，已保留现状。' };
        }
        if (deps.task) deps.task.base = { target: path, uid: uid, hash: modules.hashText(before) };
        edit = replacement(goal, before);
        if (!edit) { problem = '无法唯一定位「' + goal.entry + '」的' + goal.field + '，请指定要改的原句。'; return; }
        if (before === edit.wanted) return { proof: { target: path, issues: [] }, answer: '「' + goal.entry + '」的' + goal.field + '已经是「' + goal.to + '」，保留了原文。' };
        if (deps.resume) {
          var intent = deps.resume.saved.intent;
          if (intent && (intent.target !== path || intent.beforeHash !== modules.hashText(before))) {
            return { proof: { target: path, issues: ['条目已变动'] }, answer: '上次要改的条目已变动，已保留现状。' };
          }
          return { local: true, route: { name: 'resume', target: path } };
        }
      },
      summary: function () { return '「' + goal.entry + '」的' + goal.field + '已改为「' + goal.to + '」，其他内容保持原样。'; },
      preflight: async function (name, args, target) {
        if (!/^wb:\//.test(target)) return;
        if (!edit || !deps.canRead(path)) return { conflict: problem };
        if (target !== path || !/^(?:write|edit)$/.test(name)) return { conflict: '只需修改「' + goal.entry + '」的' + goal.field + '，已保留其他条目。' };
        var current = await deps.vfs.readText(path);
        if (current === edit.wanted) return { skip: '原文已符合要求，跳过重复修改。' };
        if (current !== before) return { conflict: '原条目已被其他操作修改，已保留最新内容。' };
        var guard = { expected: { text: before, uid: uid } };
        if (name === 'write') {
          if (args.content !== edit.wanted) guard.args = { path: args.path, content: edit.wanted };
        } else {
          var exact = args.old && before.split(args.old).length === 2 && before.replace(args.old, function () { return args.new; }) === edit.wanted;
          if (!exact) guard.args = { path: args.path, old: edit.old, new: edit.next, all: false };
        }
        return guard;
      },
      matches: function (s) { return path && base(s.args.path) === path && /^(?:write|edit)$/.test(s.name); },
      inspect: async function () {
        if (!edit) return { target: path, issues: [problem], blocked: true };
        var current = deps.canRead(path) && await deps.vfs.readText(path, { uid: uid });
        var proof = { target: path, issues: current === edit.wanted ? [] : ['「' + goal.entry + '」的条目正文与定点修改的预期不符'] };
        if (deps.resume && current === before && before !== edit.wanted) {
          proof.fix = { name: 'edit', args: { path: path, old: edit.old, new: edit.next }, expected: { text: before, uid: uid } };
        }
        return proof;
      }
    };
  }

  /* 模型只收到短回执。原值和补做参数留在本地，补做后重新读取宿主。 */
  function createOutcomeCheck(input, deps) {
    if (!/草稿|输入框|改到|改成|改为|换成|试跑|回复|记一下|记一次|先停|暂停|停用|恢复/.test(input)) return null;
    var source = clauses(input);
    if (!source) return null;
    var ui = windowGoal(source), book = !ui && bookGoal(source);
    if (ui && deps.resume && deps.resume.saved.title) ui.title = deps.resume.saved.title;
    var replies = !ui && !book && modules.createReplyCheck(source, deps);
    var checker = ui ? windowCheck(ui, deps) : book ? bookCheck(book, deps) : replies || modules.createPackCheck(source, deps);
    if (!checker) return null;
    var attempted = new Set();
    async function check(batch, apply, report) {
      var conflict = batch.find(function (s) { return s.conflict; });
      if (conflict) {
        report({ issues: [conflict.summary] });
        return '';
      }
      if (batch.length && !batch.some(function (s) {
        return s.ok && !s.preview && (s.code === 'outside_task' || checker.matches && checker.matches(s));
      })) return '';
      var mayFix = batch.every(function (s) { return s.ok && !s.denied && !s.preview; });
      var repaired = false;
      while (true) {
        var proof;
        try { proof = await checker.inspect(); }
        catch (error) { proof = { issues: ['实际结果尚未核实'] }; }
        var fix = proof.fix;
        delete proof.fix;
        report(proof);
        if (!proof.issues.length) return repaired ? '已按原要求补齐并核实。' : '';
        var key = fix && JSON.stringify([fix.name, fix.args.path || fix.args.name, fix.args.action, !!fix.args.dryRun]);
        if (!mayFix || !fix || attempted.has(key)) return '仍需核对：' + proof.issues.join('、');
        attempted.add(key);
        var step = await apply(fix);
        if (step && step.conflict) report({ target: proof.target, issues: [step.summary] });
        if (!step || !step.ok) return '尚未补齐：' + proof.issues.join('、') + (step ? '。' + step.summary : '');
        repaired = true;
      }
    }
    check.verify = async function (previous, report) {
      if (previous && previous.issues.length) return;
      var latest;
      try { latest = await checker.inspect(); }
      catch (_) { latest = { target: previous && previous.target, issues: ['交付时无法核实最新结果'] }; }
      delete latest.fix;
      if (report && (!previous || !modules.sameVfsValue(previous, latest))) report(latest);
      return latest;
    };
    check.kind = ui ? 'window' : book ? 'book' : replies ? 'replies' : 'pack';
    check.summary = checker.summary;
    check.receipt = checker.receipt;
    check.answer = checker.answer;
    check.start = checker.start;
    // 整句只表达一个明确的编辑目标时，同批中无关的文件操作不进入确认和变更记录。
    // 复合请求无法通过上面的整句匹配，仍走完整工具流程。
    check.preflight = function (tool, args, path, repair) {
      if ((ui || book) && (/^(?:write|edit|remove)$/.test(tool) && (ui ? base(path) !== UI : !/^wb:\//.test(path)) ||
          tool === 'skill_run' && !args.dryRun)) {
        return { outside: ui ? '本次只调整助手窗口，已跳过无关改动。' : '本次只修改指定条目，已跳过无关改动。' };
      }
      return checker.preflight && checker.preflight(tool, args, path, repair);
    };
    return check;
  }
  modules.createOutcomeCheck = createOutcomeCheck;
})(typeof globalThis !== 'undefined' ? globalThis : window);
