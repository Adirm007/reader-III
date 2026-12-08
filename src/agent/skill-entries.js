(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  /* Reader-II 占着 /skill：换一个名字，两个扩展同时装时互不覆盖。 */
  var SLASH = 'skill3';
  function installSkillEntries(runtime, registry, env, kit, options) {
    var opts = options || {};
    function items() {
      return runtime.list().map(function (p) { return { name: p.name, title: p.title, source: p.source, actions: (p.manifest.actions || []).map(function (a) { return a.id; }), error: p.error }; });
    }
    function add(name, params, run) {
      registry.registerTool({ name: name, toolset: 'skills', source: 'builtin', volatile: true, effect: 'read', scope: 'workspace',
        summary: modules.promptText('tool.' + name + '.summary'), params: params.map(function (p) {
          return { name: p[0], type: p[1], required: !!p[2], desc: modules.promptText('tool.' + name + '.param.' + p[0]) };
        }), run: run });
    }
    add('skill_list', [], items);
    add('skill_validate', [['bundle','json',true]], function (a) { return runtime.validate(a.bundle); });
    add('skill_status', [['name','string',true]], async function (a) {
      var status = runtime.status(a.name);
      if (!status || typeof opts.frontend !== 'function') return status;
      var view = null;
      try { view = await opts.frontend(a.name); } catch (_) { view = null; }
      return view ? Object.assign({}, status, { frontend: view }) : status;
    });
    add('skill_run', [['name','string',true],['action','string'],['input','json'],['dryRun','boolean']], function (a, tc) {
      return runtime.run(a.name, a.action, a.input, { dryRun: !!a.dryRun, parentSignal: tc.signal });
    });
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
