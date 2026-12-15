(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  /* Reader-II 占着 /skill：换一个名字，两个扩展同时装时互不覆盖。 */
  var SLASH = 'skill3';
  function installSkillEntries(runtime, registry, env, kit, options) {
    var opts = options || {};
    registry.registerToolset({ name: 'skills', source: 'builtin', summary: '行为包、自动化与自定义前端面板：校验、试跑、执行、查状态' });
    function items() {
      return runtime.list().map(function (p) {
        var actions = p.manifest && p.manifest.actions;
        return { name: p.name, title: p.title, source: p.source, actions: Array.isArray(actions) ? actions.filter(Boolean).map(function (a) { return a.id; }) : [], error: p.error };
      });
    }
    function add(name, params, run, effect) {
      registry.registerTool({ name: name, toolset: 'skills', source: 'builtin', volatile: true, effect: effect || 'read', scope: 'workspace',
        summary: modules.promptText('tool.' + name + '.summary'), params: params.map(function (p) {
          return { name: p[0], type: p[1], required: !!p[2], desc: modules.promptText('tool.' + name + '.param.' + p[0]) };
        }), run: run });
    }
    add('skill_list', [], items);
    add('skill_validate', [['bundle','json',true]], function (a) { return runtime.validate(a.bundle); });
    add('skill_status', [['name','string',true]], async function (a) {
      var item = runtime.get(a.name);
      if (!item) return { ok: false, error: '未找到行为包 ' + a.name };
      if (item.error) return { ok: false, error: item.error, errors: item.errors };
      var status = runtime.status(a.name);
      if (!status || typeof opts.frontend !== 'function') return status;
      var view = null;
      try { view = await opts.frontend(a.name); } catch (_) { view = null; }
      if (!view) return status;
      /* 只精简模型所见的投影。面板仍收到完整的 ReaderPack.state 和 data。 */
      var front = Object.assign({ actions: view.actions, status: view.status, ready: view.ready }, view);
      if (view.data && view.state != null && JSON.stringify(view.data['state.json']) === JSON.stringify(view.state)) {
        front.data = Object.assign({}, view.data);
        delete front.data['state.json'];
      }
      var panel = opts.panel && opts.panel(a.name);
      return Object.assign({ enabled: status.enabled, paused: status.paused, levels: status.levels, panel: panel, frontend: front }, status);
    });
    add('skill_run', [['name','string',true],['action','string'],['input','json'],['dryRun','boolean']], function (a, tc) {
      if (tc.callSkill) return tc.callSkill(a.name, a.action, a.input, a.dryRun);
      return runtime.run(a.name, a.action, a.input, { dryRun: !!a.dryRun, parentSignal: tc.signal, onUsage: tc.onUsage });
    }, function (args) { return args.dryRun ? 'read' : 'write'; });
    async function slash(_, text) {
      var m = /^(\S+)?(?:\s+(\S+))?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
      var cmd = m && m[1] || 'list', name = m && m[2], result;
      if (cmd === 'list') result = items();
      else if (cmd === 'run') result = await runtime.run(name, m[3], m[4] || '');
      else if (cmd === 'on' || cmd === 'off') result = await runtime.enable(name, 'chat', cmd === 'on');
      else if (cmd === 'status') result = runtime.status(name);
      else throw new Error('未知 /' + SLASH + ' 子命令 ' + cmd);
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
    var ctx = kit.context() || {}, parser = ctx.SlashCommandParser;
    if (parser && ctx.SlashCommand) parser.addCommandObject(ctx.SlashCommand.fromProps({ name: SLASH, callback: slash, helpString: modules.copy('slash.skill') }));
    else if (ctx.registerSlashCommand) ctx.registerSlashCommand(SLASH, slash, [], modules.copy('slash.skill'));
    function manual(event) {
      var d = event && event.detail;
      if (d && d.name && d.action) runtime.run(String(d.name), String(d.action), d.input, { dryRun: !!d.dryRun }).catch(function (error) { env.console.warn('[ReaderIII] Skill', error); });
    }
    if (env.host.addEventListener) env.host.addEventListener('reader-iii-skill-run', manual);
    return function () {
      if (env.host.removeEventListener) env.host.removeEventListener('reader-iii-skill-run', manual);
      if (parser && typeof parser.removeCommand === 'function') parser.removeCommand(SLASH);
    };
  }
  modules.installSkillEntries = installSkillEntries;
})(typeof globalThis !== 'undefined' ? globalThis : window);
