(function (root) {
  'use strict';

  /*
   * 夜梦助手的工具集。
   *
   * 每个工具：{ name, tier, summary, params: [{ name, type, required, desc }], run(args, ctx) }
   * tier：
   *   read    只读，直接执行；
   *   memory  助手自己的记事本（记忆的增改、整理），除“只读模式”外直接执行；
   *   write   改动卡内数据，按写入策略需要用户点头；
   *   danger  难以恢复的操作，始终需要用户点头，且要在设置里放开。
   * 读取类工具都带分页 / 上限参数：结果过长时返回开头并说明如何继续读，而不是把整本书塞进上下文。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var DANGER_API = /^(?:delete|uninstall|replace(?:Variables|TavernRegexes|Worldbook|Preset|ScriptTrees|Scripts)|createOrReplace)/;
  var WRITE_API = /^(?:create|replace|update|delete|insert|set|load|rename|rebind|install|uninstall|reinstall|inject|uninject|trigger|register|unregister|rotate|append|import|play|pause|stop|save|add|remove|refresh|reload|generate|builtin|toggle|switch|format|substitudeMacros)/;

  function text(value, limit) {
    var output = String(value == null ? '' : value);
    return limit && output.length > limit ? output.slice(0, limit) + '…（共 ' + output.length + ' 字）' : output;
  }

  function int(value, fallback, minimum, maximum) {
    var number = Math.trunc(Number(value));
    if (!Number.isFinite(number)) return fallback;
    return Math.max(minimum, Math.min(maximum, number));
  }

  function createAgentTools(env, kit, deps) {
    var memory = deps.memory;
    var skills = [];

    function helper() {
      try { return env.host && env.host.TavernHelper || root.TavernHelper || null; } catch (error) { return null; }
    }

    var tools = [];
    function tool(definition) { tools.push(definition); }

    /* ---------- 记忆 ---------- */
    var memoryView = function (record, full) {
      return {
        id: record.id, type: record.type, title: record.title,
        content: full ? record.content : text(record.content, 160),
        keys: record.keys, importance: record.importance, pinned: record.pinned,
        store: record.store === 'ocean' ? '夜之洋' : '当前聊天', owner: 'agent', score: record.score
      };
    };

    tool({
      name: 'memory_search', tier: 'read',
      summary: '在记忆库里检索与一句话相关的记忆（当前聊天的记忆与《夜之洋》一起找）。用户问起你们此前的交流时使用。',
      params: [
        { name: 'query', type: 'string', required: true, desc: '检索词或短句' },
        { name: 'limit', type: 'number', desc: '最多返回几条（默认 6）' },
        { name: 'type', type: 'string', desc: '只找某一类：episode 交流 | fact 事实 | bond 情感 | howto 功能' }
      ],
      run: async function (args) {
        var hits = await memory.search(String(args.query || ''), { limit: int(args.limit, 6, 1, 20), type: args.type || undefined });
        return { query: args.query, hits: hits.map(function (record) { return memoryView(record, true); }), note: hits.length ? '' : '没有相关记忆' };
      }
    });

    tool({
      name: 'memory_list', tier: 'read',
      summary: '列出记忆（最近更新的在前）。',
      params: [
        { name: 'type', type: 'string', desc: 'episode | fact | bond | howto' },
        { name: 'store', type: 'string', desc: 'chat 当前聊天 | ocean 夜之洋；留空两边都列' },
        { name: 'limit', type: 'number', desc: '最多列几条（默认 30）' }
      ],
      run: async function (args) {
        var all = await memory.list({ type: args.type || undefined, store: args.store === 'chat' || args.store === 'ocean' ? args.store : undefined });
        var limit = int(args.limit, 30, 1, 200);
        return { total: all.length, memories: all.slice(0, limit).map(function (record) { return memoryView(record, false); }) };
      }
    });

    tool({
      name: 'memory_save', tier: 'memory',
      summary: '保存你与真实用户的偏好、约定、情感或已验证的做法（仅用于助手与用户的交流记忆）。store 留空跟随用户设置，需跨存档保留时填 ocean。',
      params: [
        { name: 'type', type: 'string', required: true, desc: 'episode | fact | bond | howto' },
        { name: 'title', type: 'string', required: true, desc: '不超过 18 字的标题' },
        { name: 'content', type: 'string', required: true, desc: '独立成文的正文（40～220 字为宜）' },
        { name: 'keys', type: 'json', desc: '2～5 个触发词（数组）' },
        { name: 'importance', type: 'number', desc: '1～5' },
        { name: 'store', type: 'string', desc: 'chat | ocean（可省略）' },
        { name: 'pinned', type: 'boolean', desc: 'true=常驻：列出与整理时排在前面' }
      ],
      run: async function (args) {
        var record = await memory.add({ type: args.type, title: args.title, content: args.content, keys: args.keys, importance: args.importance, pinned: args.pinned === true, source: 'agent', owner: args.owner },
          { store: args.store === 'ocean' || args.store === 'chat' ? args.store : undefined });
        return { ok: true, memory: memoryView(record, false) };
      }
    });

    tool({
      name: 'memory_update', tier: 'memory',
      summary: '修改一条已有记忆（给 id；只改你给出的字段）。',
      params: [
        { name: 'id', type: 'string', required: true, desc: '记忆 id（memory_search / memory_list 返回的）' },
        { name: 'title', type: 'string', desc: '新标题' },
        { name: 'content', type: 'string', desc: '新的完整正文' },
        { name: 'keys', type: 'json', desc: '新的触发词数组' },
        { name: 'importance', type: 'number', desc: '1～5' },
        { name: 'pinned', type: 'boolean', desc: '是否常驻' }
      ],
      run: async function (args) {
        var patch = {};
        ['title', 'content', 'keys', 'importance', 'pinned', 'owner'].forEach(function (key) { if (args[key] !== undefined) patch[key] = args[key]; });
        return { ok: true, memory: memoryView(await memory.update(String(args.id || ''), patch), false) };
      }
    });

    tool({
      name: 'memory_forget', tier: 'write',
      summary: '删除一条记忆（给 id）。',
      params: [{ name: 'id', type: 'string', required: true, desc: '记忆 id' }],
      describe: function (args) { return '删除记忆 ' + (args.id || ''); },
      run: async function (args) {
        var removed = await memory.remove(String(args.id || ''));
        return { ok: removed, note: removed ? '' : '没有这条记忆' };
      }
    });

    tool({
      name: 'memory_consolidate', tier: 'memory',
      summary: '整理已经完成且尚未归档的用户与助手聊天，从中提取值得记住的内容。',
      params: [],
      run: async function (args, ctx) {
        var report = await memory.consolidate({ signal: ctx && ctx.signal, onUsage: ctx && ctx.onUsage });
        return { ok: report.ok, added: report.added, updated: report.updated, skipped: report.skipped, errors: report.errors, note: report.note || report.error || '' };
      }
    });

    /* ---------- 酒馆助手逃生口 ---------- */
    function apiTier(name) {
      if (DANGER_API.test(name)) return 'danger';
      return WRITE_API.test(name) ? 'write' : 'read';
    }

    tool({
      name: 'tavern_api_list', tier: 'read',
      summary: '列出酒馆助手（TavernHelper）开放的函数名，可按关键词过滤。专用工具做不到的事再用它配合 tavern_api_call。',
      params: [{ name: 'filter', type: 'string', desc: '函数名里包含的关键词' }],
      run: async function (args) {
        var target = helper();
        if (!target) throw new Error('酒馆助手不可用');
        var filter = String(args.filter || '').toLowerCase();
        var names = Object.keys(target).filter(function (name) { return typeof target[name] === 'function' && (!filter || name.toLowerCase().indexOf(filter) >= 0); }).sort();
        return { total: names.length, functions: names.slice(0, 200).map(function (name) { return name + (apiTier(name) === 'read' ? '' : '（' + (apiTier(name) === 'danger' ? '危险' : '写') + '）'); }) };
      }
    });

    tool({
      name: 'tavern_api_call', tier: 'dynamic',
      summary: '按函数名调用酒馆助手的任意开放函数。args 是按顺序排列的参数数组（JSON）。有专用工具时优先用专用工具。',
      params: [
        { name: 'name', type: 'string', required: true, desc: '函数名' },
        { name: 'args', type: 'json', desc: '位置参数数组，如 ["书名"]' }
      ],
      tierOf: function (args) { return apiTier(String(args.name || '')); },
      describe: function (args) { return '调用酒馆助手 ' + (args.name || '') + '(' + text(JSON.stringify(args.args === undefined ? [] : args.args), 160) + ')'; },
      run: async function (args) {
        var target = helper();
        if (!target) throw new Error('酒馆助手不可用');
        var name = String(args.name || '');
        if (!Object.prototype.hasOwnProperty.call(target, name) || typeof target[name] !== 'function') throw new Error('酒馆助手没有开放函数 ' + name + '；用 tavern_api_list 查看可用函数');
        var list = args.args === undefined ? [] : Array.isArray(args.args) ? args.args : [args.args];
        var result = await target[name].apply(target, list);
        return result === undefined ? { ok: true } : result;
      }
    });

    tool({
      name: 'slash_run', tier: 'write',
      summary: '执行一条酒馆斜杠命令（STscript），返回管道结果。',
      params: [{ name: 'command', type: 'string', required: true, desc: '完整命令，如 /echo hi' }],
      describe: function (args) { return '执行斜杠命令 ' + text(args.command, 160); },
      run: async function (args) {
        var command = String(args.command || '').trim();
        if (command[0] !== '/') throw new Error('command 必须以 / 开头');
        var result = await kit.need('triggerSlash')(command);
        return { ok: true, result: result === undefined ? '' : result };
      }
    });

    /* ---------- 用户登记的技能 ---------- */
    function validateSkill(skill) {
      var errors = [];
      if (!modules.isObject(skill)) return ['技能不是对象'];
      if (!/^[a-z_][a-z0-9_]{1,40}$/.test(String(skill.name || ''))) errors.push('name 须为小写字母、数字、下划线');
      if (tools.some(function (item) { return item.name === skill.name; })) errors.push('name 与内置工具重名');
      if (!skill.description) errors.push('缺少 description');
      var kind = skill.invoke && skill.invoke.kind;
      if (['slash', 'api'].indexOf(kind) < 0) errors.push('invoke.kind 只能是 slash / api');
      if (kind === 'slash' && !/^\//.test(String(skill.invoke.command || ''))) errors.push('slash 技能需要以 / 开头的 command');
      if (kind === 'api' && !skill.invoke.target) errors.push('api 技能需要 target（函数名）');
      return errors;
    }

    function skillTool(skill) {
      var params = Array.isArray(skill.params) ? skill.params.filter(function (param) { return param && /^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(String(param.name || '')); }).slice(0, 12) : [];
      return {
        name: skill.name,
        tier: skill.tier === 'read' ? 'read' : 'write',
        summary: '【用户技能】' + text(skill.description, 200),
        params: params.map(function (param) { return { name: param.name, type: param.type === 'number' || param.type === 'boolean' || param.type === 'json' ? param.type : 'string', required: param.required === true, desc: text(param.desc, 120) }; }),
        describe: function () { return '运行用户技能 ' + skill.name; },
        run: async function (args) {
          var invoke = skill.invoke;
          if (invoke.kind === 'slash') {
            var command = String(invoke.command).replace(/\{\{(\w+)\}\}/g, function (match, key) { return args[key] == null ? '' : String(args[key]); });
            return { result: await kit.need('triggerSlash')(command) };
          }
          var values = params.map(function (param) { return args[param.name]; });
          var target = helper();
          if (!target || typeof target[invoke.target] !== 'function') throw new Error('酒馆助手没有函数 ' + invoke.target);
          return target[invoke.target].apply(target, values);
        }
      };
    }

    function registerSkill(skill) {
      var errors = validateSkill(skill);
      if (errors.length) return { ok: false, errors: errors };
      skills = skills.filter(function (item) { return item.name !== skill.name; });
      skills.push(skillTool(modules.clone(skill)));
      return { ok: true, name: skill.name };
    }

    function unregisterSkill(name) {
      var before = skills.length;
      skills = skills.filter(function (item) { return item.name !== name; });
      return before !== skills.length;
    }

    function all() { return tools.concat(skills); }

    function find(name) {
      var list = all();
      for (var index = 0; index < list.length; index += 1) if (list[index].name === name) return list[index];
      return null;
    }

    function tierFor(definition, args) {
      if (definition.tier === 'dynamic') return definition.tierOf ? definition.tierOf(args) : 'write';
      return definition.tier;
    }

    return {
      all: all,
      find: find,
      tierFor: tierFor,
      registerSkill: registerSkill,
      unregisterSkill: unregisterSkill,
      listSkills: function () { return skills.map(function (item) { return { name: item.name, summary: item.summary, tier: item.tier }; }); },
      apiTier: apiTier
    };
  }

  modules.createAgentTools = createAgentTools;
})(typeof globalThis !== 'undefined' ? globalThis : window);
