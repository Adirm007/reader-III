(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  function createToolExecutor(deps) {
    var vfs = deps.vfs, journal = deps.journal, registry = deps.registry, permissions = deps.permissions;
    var protocol = modules.agentProtocol;
    function basePath(path) { return String(path).split('#')[0]; }
    function check(state, signal) { deps.check(state.chatKey, signal); if (state.check) state.check(); }
    /* 预检和实际调用解析同一份定义，包括随路径变化的范围及会话授权键。 */
    function toolAccess(def, args, ctx) {
      var effect = modules.resolveToolField(def.effect, args, 'write', ctx);
      var scope = modules.resolveToolField(def.scope, args, 'tavern', ctx);
      var paths = [];
      try { paths = typeof def.paths === 'function' ? (def.paths(args) || []) : []; } catch (error) { paths = []; }
      var canon = paths.map(function (path) { try { return vfs.parse(path).canonical; } catch (error) { return String(path); } });
      /* 没有 VFS 路径的工具用 target 给权限规则匹配（网址、cmd:命令）；sessionKey 决定「本次对话都允许」记在什么上。 */
      var target = String(modules.resolveToolField(def.target, args, '') || '');
      var request = { effect: effect, scope: scope, path: canon[0] || target || (args.path ? String(args.path) : ''), tool: def.name };
      if (def.confirmEach === true) request.confirmEach = true;
      var sessionKey = modules.resolveToolField(def.sessionKey, args, '');
      if (sessionKey) request.key = String(sessionKey);
      return { request: request, paths: canon };
    }

    /* 执行一次工具调用，返回 { status: ok | error | denied, body: 交还给模型的结果正文, step: 给界面的记录 } */
    async function execute(def, args, id, state, repair) {
      var access = toolAccess(def, args, state.toolCtx);
      var request = access.request, canon = access.paths;
      if (state.skill) request.skill = state.skill;
      var effect = request.effect, scope = request.scope;
      /* 预检只能收窄同一路径上的内容。确认卡、事件、日志与真正提交的参数保持一致。 */
      var guard;
      if (state.preflight && effect !== 'read' && !state.preview) {
        try { guard = await state.preflight(def.name, args, request.path, repair); }
        catch (_) { guard = { conflict: '无法核对原始内容，已保留现状。' }; }
        check(state, state.toolCtx.signal);
        if (guard && guard.args && guard.args.path === args.path) args = guard.args;
      }
      var alwaysLabel = String(modules.resolveToolField(def.alwaysLabel, args, '') || '');
      var description = typeof def.describe === 'function' ? def.describe(args) : def.name;
      var signature = def.name + ':' + JSON.stringify(args);
      state.emit({ type: 'tool_start', id: id, name: def.name, args: args, tier: effect, description: description });
      function finish(status, body, step) {
        if (state.preflight && status === 'denied' && effect !== 'read' && request.path) {
          if (!state.deniedTargets) state.deniedTargets = new Set();
          state.deniedTargets.add(basePath(request.path));
        }
        if (state.onReceipt && step.code !== 'outside_task' && (effect !== 'read' || def.name === 'skill_run')) state.onReceipt(step, def.name, args);
        if (repair || guard && guard.args) step.localRepair = true;
        state.emit(Object.assign({ type: 'tool_end', id: id, name: def.name }, step));
        return { status: status, body: body, step: Object.assign({ name: def.name, args: args }, step) };
      }
      if (guard && guard.outside) {
        return finish('ok', guard.outside, { ok: true, reused: true, code: 'outside_task', tier: effect, summary: guard.outside });
      }
      if (state.deniedTargets && effect !== 'read' && state.deniedTargets.has(basePath(request.path))) {
        var denied = '本轮已拒绝此目标的修改，未执行。';
        return finish('denied', denied, { ok: false, tier: effect, denied: true, summary: denied });
      }
      if (deps.unbound() && (scope === 'chat' || scope === 'card')) {
        var missing = '此助手对话未绑定角色卡。请在对应角色卡的助手对话中执行。';
        return finish('denied', missing, { ok: false, tier: effect, denied: true, summary: missing });
      }
      var changingView = typeof args.path === 'string' && /^(?:assistant:\/?live\.json|result:\/?$)/.test(args.path);
      var cacheable = effect === 'read' && def.volatile !== true && !changingView;
      function authorize() {
        var decisions = (canon.length ? canon : [request.path]).map(function (path) {
          return permissions.evaluate(Object.assign({}, request, { path: path }));
        });
        return decisions.find(function (item) { return item.decision === 'deny'; }) ||
          decisions.find(function (item) { return item.decision === 'ask'; }) || decisions[0];
      }
      var auth = authorize();
      if (auth.code === 'mode_required' && !state.skipModeReview && typeof state.opts.reviewPermission === 'function') {
        var retry = false;
        try {
          retry = await state.opts.reviewPermission({ name: def.name, path: request.path, description: description,
            currentMode: auth.currentMode, requiredMode: auth.requiredMode, signal: state.toolCtx.signal });
        } catch (error) { /* 没有收到用户的继续指令时保持原判定。 */ }
        check(state, state.toolCtx.signal);
        if (retry === true) auth = authorize();
        else {
          state.skipModeReview = true;
          auth.reason += ' 用户选择本任务保持当前档位。';
        }
      }
      if (auth.decision !== 'deny' && guard) {
        if (guard.conflict) return finish('error', guard.conflict, { ok: false, tier: effect, conflict: true, summary: guard.conflict });
        if (guard.skip) return finish('ok', guard.skip, { ok: true, tier: effect, reused: true, summary: guard.skip });
      }
      if (state.onIntent && auth.decision !== 'deny' && (effect !== 'read' || def.name === 'skill_run')) {
        await state.onIntent(def.name, request.path, args, (repair || guard || {}).expected);
      }
      if (auth.decision === 'ask' && !(state.preview && effect !== 'read')) {
        var reply = 'deny';
        if (typeof state.opts.confirm === 'function') {
          state.emit({ type: 'confirm', id: id, name: def.name, description: description, tier: effect });
          try { reply = await state.opts.confirm({ id: id, name: def.name, args: args, tier: effect, scope: scope, path: request.path, paths: canon, skill: state.skill, description: description, alwaysLabel: alwaysLabel, confirmEach: request.confirmEach }); }
          catch (error) { reply = 'deny'; }
        } else auth.reason = '这个操作需要用户确认，但当前界面无法询问。请告诉用户到助手面板里操作，或在设置里调整确认方式。';
        check(state, state.toolCtx.signal);
        var latest = authorize();
        if (latest.decision === 'deny') return finish('denied', latest.reason, { ok: false, tier: effect, denied: true, summary: '未执行：' + latest.reason });
        if (reply === 'always') { permissions.allowSession(request); reply = 'allow'; }
        auth.decision = reply === 'allow' ? 'allow' : 'deny';
        if (auth.decision === 'deny' && !auth.reason) auth.reason = '用户拒绝了该操作，请直接向用户说明当前状态并询问下一步安排。';
      }
      if (auth.decision === 'deny') return finish('denied', auth.reason, { ok: false, tier: effect, denied: true, summary: '未执行：' + auth.reason });
      if (state.preview && effect !== 'read') return finish('preview', '', { ok: true, preview: true });
      if (cacheable && !state.raw && Object.prototype.hasOwnProperty.call(state.seen, signature)) {
        var prior = state.seen[signature];
        return finish('ok', prior.length > 160 ? '同本轮前一次相同调用，原文见上。' : prior, { ok: true, reused: true, summary: '重复调用，复用结果' });
      }
      try {
        await registry.emit('tool:before', { name: def.name, args: args, effect: effect, scope: scope });
        if (guard && guard.verify && !guard.verify()) {
          throw Object.assign(new Error('等待期间目标已经变化，保留了当前内容。'), { code: 'source_changed' });
        }
        /* 核心工具由 VFS 留镜像。已核实的本地动作还会列出它要更新的工作区文件。 */
        var tracked = repair && repair.snapshots;
        var snapshot = effect !== 'read' && effect !== 'net' && state.run && def.toolset !== 'core' ? (tracked || canon).map(basePath) : [];
        for (var before = 0; before < snapshot.length; before += 1) {
          check(state, state.toolCtx.signal);
          try { await journal.capture(state.run, snapshot[before], await vfs.readText(snapshot[before])); } catch (error) { /* 留不了镜像不阻止执行 */ }
        }
        check(state, state.toolCtx.signal);
        /* 写入即使最后报错，也可能已经改动了其中一部分。 */
        if (effect !== 'read') state.seen = Object.create(null);
        /* 部分结果当场可用。独立标记每次读取，让下次复查有机会取到刚恢复的数据。 */
        var value, partial = false;
        var context = effect === 'read' ? Object.assign({}, state.toolCtx, { markPartial: function () { partial = true; } }) : state.toolCtx;
        if (repair || guard) context = Object.assign({}, context, { expectedSource: (repair || guard).expected,
          checkWrite: function () { check(state, state.toolCtx.signal); } });
        try { value = state.ownWrite && effect !== 'read' ? await state.ownWrite(function () { return def.run(args, context); }) : await def.run(args, context); }
        finally {
          for (var after = 0; after < snapshot.length; after += 1) {
            check(state);
            try { await journal.settle(state.run, snapshot[after], await vfs.readText(snapshot[after])); } catch (error) { /* ignore */ }
          }
        }
        if (effect !== 'read' && state.run && modules.resolveToolField(def.irreversible, args, false)) journal.note(state.run, description + '（无法自动撤销）');
        check(state, state.toolCtx.signal);
        var overflow = state.resultFiles && function (full, json) {
          return state.resultFiles.put(state.resultId + '-' + id, def.name, full, json);
        };
        var body = protocol.serialize(value, deps.settings().resultCap, overflow);
        if (modules.isObject(value) && value.ok === false) {
          var explanation = [value.error, value.reason, value.note].find(function (item) { return typeof item === 'string' && item.trim(); }) || body;
          var summary = explanation.replace(/\s+/g, ' ').slice(0, 200);
          await registry.emit('tool:after', { name: def.name, args: args, ok: false, error: summary });
          return finish('error', body, { ok: false, tier: effect, summary: summary });
        }
        if (cacheable && !state.raw && !partial) state.seen[signature] = body;
        /* 写进了 ws:/skills/<名>/：把那个包重载后的校验结果（数据）接在结果后面交回去。 */
        var validation;
        if (effect !== 'read' && typeof deps.report === 'function' && canon.some(function (path) { return /^ws:\/skills\//.test(path); })) {
          var extra = await deps.report(canon);
          if (extra && extra.text) body += '\n' + extra.text;
          validation = extra && extra.rows && extra.rows.length ? extra.rows : undefined;
          if (validation && validation.some(function (row) { return !row.ok; })) {
            var reason = '文件已保存，行为包校验失败。' + JSON.stringify(validation).slice(0, 160);
            await registry.emit('tool:after', { name: def.name, args: args, ok: false, error: reason });
            return finish('error', protocol.serialize(body, deps.settings().resultCap), { ok: false, tier: effect, saved: true, validation: validation, summary: reason });
          }
        }
        await registry.emit('tool:after', { name: def.name, args: args, ok: true });
        var done = finish('ok', body, { ok: true, tier: effect, partial: partial || undefined, validation: validation, summary: body.replace(/\s+/g, ' ').slice(0, 200) });
        if (state.raw) done.value = value;
        return done;
      } catch (error) {
        if (error && (error.name === 'AbortError' || state.skill && error.name === 'StaleFloorError')) throw error;
        var message = String(error && error.message || error).slice(0, 600);
        await registry.emit('tool:after', { name: def.name, args: args, ok: false, error: message });
        return finish('error', message, { ok: false, tier: effect, code: error && error.code, conflict: error && error.code === 'source_changed' || undefined, summary: message });
      }
    }

    return { access: toolAccess, execute: execute };
  }
  modules.createToolExecutor = createToolExecutor;
})(typeof globalThis !== 'undefined' ? globalThis : window);
