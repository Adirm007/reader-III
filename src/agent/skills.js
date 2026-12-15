(function (root) {
  'use strict';

  /*
   * 知识库：提示词里只列名字与一句话，用到才读正文（skill 工具），参考文件再按需 grep / read（kb:/）。
   *
   * 内置知识的正文是扩展目录里的 knowledge/<名>/SKILL.md；参考文件可以指向上游仓库的原始文档
   * （例如提示词模板的语法手册，许可证与本仓库不同，所以不随仓库分发，按需拉取并缓存七天）。
   * 用户与助手自己写的知识放在工作区 ws:/skills/<名>/SKILL.md，启动时登记；同一文件夹里的别的文件是它的参考文件。
   * Skill 页「助手技能」一块可以逐个停用：停用的不进【知识】目录，skill 与 kb:/ 也取不到（开关随账号存，本机兜底）。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var CACHE_MS = 7 * 86400000;
  var FALLBACK_BASE = 'https://cdn.jsdelivr.net/gh/Adirm007/reader-III@main/';
  var CONFIG = 'reader_iii_knowledge_settings_v1';
  var FORMAT = 'reader-ii-skill-bundle/1';

  var BUILTIN = [
    { name: 'tavern-anatomy', summary: '酒馆里各样东西在哪：角色卡、世界书、正则、酒馆助手脚本、预设、变量各自的路径与写法要点' },
    { name: 'debugging', summary: '排查「爆红 / 不渲染 / 变量不更新 / 脚本没反应」的标准定位步骤' },
    { name: 'ejs-prompt-template', summary: '酒馆 EJS（ST-Prompt-Template）语法、@@ 装饰器、作用域、多阶段动态世界书与排错', files: {
      'reference.md': 'https://cdn.jsdelivr.net/gh/zonde306/ST-Prompt-Template@main/docs/reference_cn.md',
      'features.md': 'https://cdn.jsdelivr.net/gh/zonde306/ST-Prompt-Template@main/docs/features_cn.md',
      'features_en.md': 'https://cdn.jsdelivr.net/gh/zonde306/ST-Prompt-Template@main/docs/features.md'
    } },
    { name: 'mvu', summary: 'MVU Beta 与 MVUzod 变量框架：Zod 4 Schema、[InitVar]、[mvu_update]/[mvu_plot]、命令与 JSON Patch、$meta 与排错', files: {
      'stat_var.md': 'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@beta/doc/stat_var.md',
      'supplementary-tutorial.md': 'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@beta/doc/supplementary-tutorial.md'
    } },
    { name: 'lwb-variables', summary: '小白X（LittleWhiteBox）变量 2.0 与 3.0：宏、<varevent>、V2 <state>/$schema/JSON apply、V3 卡规则包/动作/结算/扩展', files: {
      'variables.md': 'https://cdn.jsdelivr.net/gh/RT15548/LittleWhiteBox@main/docs/user/variables.md',
      'variables-v2.md': 'https://cdn.jsdelivr.net/gh/RT15548/LittleWhiteBox@main/docs/user/variables-v2.md',
      'variables-v3.md': 'https://cdn.jsdelivr.net/gh/RT15548/LittleWhiteBox@main/docs/user/variables-v3.md',
      'variables-v3-external.md': 'https://cdn.jsdelivr.net/gh/RT15548/LittleWhiteBox@main/docs/user/variables-v3-external.md'
    } },
    { name: 'card-workflow', summary: '制卡工作流：从设定到角色卡、世界书、开场白、变量系统，再在当前酒馆里试跑验证' },
    { name: 'connector-authoring', summary: '给没有预置对接的插件写对接：找接口、起草 connector.json、试调、启用' },
    { name: 'reader-iii', summary: 'Reader-III 自身结构：助手窗口各页、权限与撤销、记忆、导演与 Skill、数据存放与排错入口' },
    { name: 'web-github', summary: '联网与 GitHub：抓网页、读仓库（gh:/）、搜代码、把工作区成果推送到仓库' },
    { name: 'mcp', summary: 'MCP 服务器：接入、使用工具箱与连接排查' },
    { name: 'device', summary: '通过后端伴侣在本地设备工作：dev:/ 文件、命令与后台任务、无头浏览器与酒馆扩展开发' },
    /* 导演的两份 Skill 物理独立、各管各的角色（「导演」页的后台子功能读的就是它们，可在「导演 → 配置」里分别编辑）。 */
    { name: 'director-planner', summary: '单卷群像导演 · 总导演（编纲与重构）的方法论：第 0 原则、全景勘察、十条红线、叙事引擎、五板块动态大纲与交付前自检' },
    { name: 'director-patrol', summary: '单卷群像导演 · 场记（每轮巡检与简报）的协议：导演简报五栏与防剧透、L0 / L1 / L2 三级偏移判定、双保险完结条件' }
  ];
  var NAME = /^[a-z0-9][a-z0-9-]{1,47}$/;

  /* 随包内联的内置正文（构建时生成，见 build.mjs 的 defaultsModule）：有它就不必联网，离线、单文件加载时也读得到。 */
  function inlineSkill(name) {
    if (name === 'skill-authoring') return modules.SKILL_AUTHORING || '';
    var table = modules.READER_BUILTIN_SKILLS;
    var text = table && typeof table[name] === 'string' ? table[name] : '';
    return text.trim() ? text : '';
  }

  function parseFrontmatter(text) {
    var source = String(text || '');
    var match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    var meta = {};
    if (match) {
      match[1].split(/\r?\n/).forEach(function (line) {
        var pair = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
        if (pair) meta[pair[1]] = pair[2].trim().replace(/^["']|["']$/g, '');
      });
    }
    return { meta: meta, body: match ? source.slice(match[0].length) : source };
  }

  /* 写回 SKILL.md：frontmatter 里别的键原样留着，只换 name 与 description（description 压成一行）。 */
  function composeSkill(original, name, description, body) {
    var match = String(original || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    var lines = match ? match[1].split(/\r?\n/) : [];
    [['name', name], ['description', String(description || '').replace(/\s*[\r\n]+\s*/g, ' ').trim()]].forEach(function (pair) {
      var line = pair[0] + ': ' + pair[1];
      var at = lines.findIndex(function (item) { return item.indexOf(pair[0] + ':') === 0; });
      if (at < 0) { lines.push(line); return; }
      var end = at + 1;
      while (end < lines.length && /^\s+\S/.test(lines[end])) end += 1;
      lines.splice(at, end - at, line);
    });
    return '---\n' + lines.join('\n') + '\n---\n' + String(body || '');
  }

  /* 知识包里的参考文件路径：相对路径，不许空段、. 与 ..；skill.json 属于行为包。 */
  function validRef(path) {
    var text = String(path || '');
    return text.length > 0 && text.length <= 200 && text !== 'skill.json' && text.indexOf('\\') < 0
      && text.split('/').every(function (part) { return part && part !== '.' && part !== '..'; });
  }

  function installSkills(registry, vfs, env, store, kit) {
    var builtinSkills = BUILTIN.concat([{ name: 'skill-authoring', summary: modules.promptText('kb.skill-authoring.summary') }]);
    /* 工作区里的每一份：kind 是 user（自定义）/ override（覆盖了内置）/ behavior（行为包附带的 SKILL.md），refs 是参考文件。 */
    var state = Object.create(null), shadowed = Object.create(null), pending = Object.create(null), listeners = [];
    function base() {
      var configured = '';
      try { configured = env.host.__ReaderIIIBase || ''; } catch (error) { configured = ''; }
      return String(configured || FALLBACK_BASE).replace(/\/?$/, '/');
    }

    async function fetchText(url, cacheKey) {
      if (cacheKey) {
        var cached = await store.get('kv', cacheKey);
        if (cached && Date.now() - cached.at < CACHE_MS) return cached.text;
      }
      var response = await env.host.fetch(url, { cache: 'no-cache' });
      if (!response.ok) throw new Error('读取失败（HTTP ' + response.status + '）：' + url);
      var text = await response.text();
      if (cacheKey) await store.put('kv', cacheKey, { at: Date.now(), text: text });
      return text;
    }

    function emit(name) {
      listeners.slice().forEach(function (listener) { try { listener(name || ''); } catch (error) { /* 界面出错不影响知识库 */ } });
    }

    /* 停用开关：随账号的 extension_settings，本机 localStorage 兜底（写法同 Skill 运行时的设置）。 */
    function settings() {
      var ctx = kit && typeof kit.context === 'function' ? kit.context() || {} : {}, bag = ctx.extensionSettings;
      var saved = bag && bag.reader_iii && bag.reader_iii.knowledge || (kit && kit.localRead ? kit.localRead(CONFIG, {}) : {});
      var off = saved && saved.disabled && typeof saved.disabled === 'object' ? saved.disabled : {};
      return { disabled: Object.assign({}, off) };
    }
    function saveSettings(patch) {
      var cfg = Object.assign(settings(), patch), ctx = kit && typeof kit.context === 'function' ? kit.context() || {} : {};
      if (kit && kit.localWrite) kit.localWrite(CONFIG, cfg);
      if (ctx.extensionSettings) {
        ctx.extensionSettings.reader_iii = Object.assign({}, ctx.extensionSettings.reader_iii, { knowledge: cfg });
        if (ctx.saveSettingsDebounced) ctx.saveSettingsDebounced();
      }
      emit('');
      return cfg;
    }
    function enabled(name) { return settings().disabled[name] !== true; }
    function setEnabled(name, on) {
      var off = settings().disabled;
      if (on) delete off[name]; else off[name] = true;
      return saveSettings({ disabled: off });
    }
    if (typeof registry.setSkillGate === 'function') registry.setSkillGate(enabled);

    function builtinOf(name) { return builtinSkills.filter(function (item) { return item.name === name; })[0] || null; }
    function entryOf(name) { return registry.skills({ all: true }).filter(function (item) { return item.name === name; })[0] || null; }
    function wsPath(name, rel) {
      var enc = typeof modules.vfsEnc === 'function' ? modules.vfsEnc : String;
      return 'ws:/skills/' + name + (rel ? '/' + String(rel).split('/').map(enc).join('/') : '');
    }

    /* 常驻目录用短索引，能力检索、知识管理页继续用完整说明。用户覆盖时采用用户自己的简介。 */
    var brief = {
      'tavern-anatomy': '酒馆资源路径与写法', debugging: '渲染、脚本、变量排错',
      'ejs-prompt-template': 'EJS 提示词模板', mvu: 'MVU/MVUzod、Schema 与变量更新',
      'lwb-variables': '小白X 2.0/3.0 变量', 'card-workflow': '制卡与试跑',
      'connector-authoring': '接入插件', 'reader-iii': '助手设置、记忆、导演、Skill、排错',
      'web-github': '联网、GitHub', mcp: 'MCP 接入与排错', device: '本机伴侣、浏览器、开发扩展',
      'director-planner': '单卷群像导演编纲与重构', 'director-patrol': '场记巡检与简报',
      'skill-authoring': '行为包、自动化、自定义前端面板'
    };
    function registerBuiltin(item) {
      registry.registerSkill({
        name: item.name, summary: item.summary, brief: brief[item.name], files: item.files || null, source: 'builtin',
        load: async function () {
          var inline = inlineSkill(item.name);
          return parseFrontmatter(inline || await fetchText(base() + 'knowledge/' + item.name + '/SKILL.md')).body;
        }
      });
    }
    builtinSkills.forEach(registerBuiltin);

    /* 覆盖了内置的，内置那几份联网的参考文件照样挂着；工作区文件夹里的参考文件按相对路径挂上。 */
    function registerUser(name, text, description, refs) {
      var parsed = parseFrontmatter(text), builtin = builtinOf(name), previous = entryOf(name), files = null;
      if (previous && previous.source !== 'user' && previous.source !== 'builtin' && !shadowed[name]) shadowed[name] = previous;
      if (builtin && builtin.files) files = Object.assign({}, builtin.files);
      (refs || []).forEach(function (path) { files = files || {}; files[path] = { ws: wsPath(name, path) }; });
      registry.registerSkill({ name: name, summary: description || parsed.meta.description || parsed.body.trim().split('\n')[0].slice(0, 120), body: parsed.body, files: files, source: 'user' });
    }

    /* 工作区里没有这一份了：回到内置的、回到插件原来登记的那份，或从目录里去掉。可以连着调好几次：插件登记的那份不会被第二次去掉。 */
    function restore(key) {
      var builtin = builtinOf(key), current = entryOf(key);
      if (builtin) { registerBuiltin(builtin); return 'builtin'; }
      if (shadowed[key]) { registry.registerSkill(shadowed[key]); delete shadowed[key]; return 'plugin'; }
      if (current && current.source !== 'user') return 'plugin';
      registry.unregisterSkill(key);
      return 'none';
    }

    /* 一个知识文件夹里的全部文件（相对路径，含子文件夹）。 */
    async function folder(name) {
      var found = [];
      async function visit(rel) {
        var offset = 0, page;
        do {
          try { page = await vfs.list(wsPath(name, rel), { offset: offset, limit: 200 }); } catch (error) { return; }
          for (var item of page.items) {
            var path = rel ? rel + '/' + item.name : item.name;
            if (item.dir) await visit(path); else found.push(path);
          }
          offset += page.items.length;
        } while (page.items.length && offset < page.total);
      }
      await visit('');
      return found.sort();
    }

    /* 工作区里的知识：ws:/skills/<名>/SKILL.md，frontmatter 里的 description 作为一句话说明。 */
    async function loadUserSkills() {
      var listing, offset = 0, count = 0;
      do {
        try { listing = await vfs.list('ws:/skills', { offset: offset, limit: 200 }); } catch (error) { return count; }
        for (var item of listing.items) {
          if (item.dir && NAME.test(item.name) && await reload(item.name) === 'user') count++;
        }
        offset += listing.items.length;
      } while (listing.items.length && offset < listing.total);
      return count;
    }

    /*
     * 按名字重新登记一份知识，返回现在生效的是哪一份：user（工作区里的）/ builtin（内置的）/ plugin（插件登记的）/ none；行为包是 behavior / invalid。
     * 工作区里的同名文件覆盖内置；文件被删掉或清空后回到内置（没有内置的就从目录里去掉）。
     * 启动时只扫一次工作区是不够的：她自己写了一份新知识、用户在面板里改了导演的某一份 Skill 或点了「恢复内置默认」，都要当场生效。
     * 同一个名字的重新登记排队进行：连着写好几个文件时，后读到的不会被先读到的旧结果盖掉。
     */
    function reload(name) {
      var key = String(name || '');
      if (!NAME.test(key)) return Promise.resolve('none');
      var task = (pending[key] || Promise.resolve()).catch(function () { return null; }).then(function () { return reloadNow(key); });
      pending[key] = task;
      task.then(function () { if (pending[key] === task) delete pending[key]; }, function () { if (pending[key] === task) delete pending[key]; });
      return task;
    }

    async function reloadNow(key) {
      var text = await vfs.readText(wsPath(key, 'SKILL.md')).catch(function () { return null; });
      var manifest = await vfs.readText(wsPath(key, 'skill.json')).catch(function () { return null; });
      var result;
      if (manifest !== null) {
        var checked = modules.skillSchema.validate(manifest, key);
        /*
         * 有 skill.json 的目录是行为包：怎么跑归 Skill 运行时管；它的 SKILL.md 仍是助手能按需读的知识（同一个名字空间），
         * 知识目录里的一句话简介取 skill.json 的 description（没写才退回 frontmatter）。清单坏了也照样能读正文。
         */
        /* 清单写了 assistantKnowledge: false 的行为包不进助手的【知识】目录（比如说明里写着不该让助手模型看到的东西）。 */
        var hasBody = typeof text === 'string' && text.trim() && !(checked.manifest && checked.manifest.assistantKnowledge === false);
        if (hasBody) {
          registerUser(key, text, checked.manifest && typeof checked.manifest.description === 'string' ? checked.manifest.description.trim() : '');
          state[key] = { kind: 'behavior', refs: [] };
        } else { delete state[key]; restore(key); }
        result = checked.ok ? 'behavior' : 'invalid';
      } else if (typeof text === 'string' && text.trim()) {
        var refs = (await folder(key)).filter(function (path) { return path !== 'SKILL.md'; });
        registerUser(key, text, '', refs);
        state[key] = { kind: builtinOf(key) ? 'override' : 'user', refs: refs };
        result = 'user';
      } else {
        delete state[key];
        result = restore(key);
      }
      emit(key);
      return result;
    }

    if (typeof vfs.onWrite === 'function') {
      vfs.onWrite(function (event) {
        if (event.mount !== 'ws' || event.segs.length < 2 || event.segs[0] !== 'skills' || !NAME.test(event.segs[1])) return;
        /* 行为包自己的 prompts / scripts / data 不是参考文件，那些归运行时；纯知识文件夹里的任何文件变了都要重算参考文件。 */
        var file = event.segs.slice(2).join('/'), known = state[event.segs[1]];
        if (file && file !== 'SKILL.md' && file !== 'skill.json' && known && known.kind === 'behavior') return;
        reload(event.segs[1]).catch(function () { /* 下次启动时会再扫一遍 */ });
      });
    }

    vfs.mount({
      id: 'kb', title: '知识库的参考文件（只读）', hint: 'kb:/<知识名>/…；先用 skill 读正文', readonly: true,
      scope: function () { return 'workspace'; },
      list: function (segs) {
        if (!segs.length) return registry.skills().map(function (skill) { return { name: skill.name, dir: true, note: skill.summary }; });
        var skill = registry.skills().filter(function (item) { return item.name === segs[0]; })[0];
        if (!skill) return [];
        var files = skill.files || {};
        return [{ name: 'SKILL.md' }].concat(Object.keys(files).map(function (file) {
          return typeof files[file] === 'string' ? { name: file, note: '参考文件，首次读取时联网获取' } : { name: file };
        }));
      },
      read: async function (segs) {
        if (segs.length < 2) return null;
        var skill = await registry.loadSkill(segs[0]);
        if (!skill) return null;
        var file = segs.slice(1).join('/');
        if (file === 'SKILL.md') return String(skill.body || '');
        var ref = skill.files && Object.prototype.hasOwnProperty.call(skill.files, file) ? skill.files[file] : null;
        if (ref && typeof ref === 'object') return vfs.readText(ref.ws);
        return typeof ref === 'string' ? fetchText(ref, 'kb:' + segs[0] + '/' + file) : null;
      }
    });

    /* 内置正文的原文（带 frontmatter）：先用随包内联的，没有再去扩展目录取。 */
    async function builtinText(name) {
      if (!builtinOf(name)) return null;
      return inlineSkill(name) || fetchText(base() + 'knowledge/' + name + '/SKILL.md');
    }

    function kindOf(skill) {
      var known = state[skill.name];
      return known ? known.kind : skill.source === 'builtin' ? 'builtin' : 'plugin';
    }
    function refsOf(skill) {
      var files = skill.files || {};
      return Object.keys(files).map(function (file) {
        var ref = files[file];
        return { name: file, path: 'kb:/' + skill.name + '/' + file, from: typeof ref === 'string' ? ref : ref && ref.ws || '' };
      });
    }

    /* 管理页用的全量清单（含停用的）：工作区里自己的在前，内置的（含被覆盖的）按内置顺序，插件登记的在最后。 */
    var RANK = { user: 0, behavior: 0, override: 1, builtin: 1, plugin: 2 };
    function list() {
      var off = settings().disabled, order = builtinSkills.map(function (item) { return item.name; });
      return registry.skills({ all: true }).map(function (skill) {
        return { name: skill.name, summary: skill.summary, kind: kindOf(skill), builtin: order.indexOf(skill.name) >= 0, enabled: off[skill.name] !== true, refs: refsOf(skill) };
      }).sort(function (a, b) {
        return RANK[a.kind] - RANK[b.kind] || (RANK[a.kind] === 1 ? order.indexOf(a.name) - order.indexOf(b.name) : a.name.localeCompare(b.name));
      });
    }

    /* 编辑用：SKILL.md 原文拆成一句话说明与正文。内置的取内置原文；插件登记的按名字、简介、正文拼一份。 */
    async function detail(name) {
      var skill = entryOf(name);
      if (!skill) throw new Error('没有这份知识：' + name);
      var kind = kindOf(skill), text;
      if (state[name]) text = await vfs.readText(wsPath(name, 'SKILL.md'));
      else if (kind === 'builtin') text = await builtinText(name);
      else { var loaded = await registry.loadSkill(name, { all: true }); text = composeSkill('', name, skill.summary, loaded && loaded.body); }
      var parsed = parseFrontmatter(text || '');
      return { name: name, kind: kind, text: String(text || ''), description: state[name] ? parsed.meta.description || '' : skill.summary,
        body: parsed.body, enabled: enabled(name), refs: refsOf(skill) };
    }

    /*
     * 写一份知识（新建、编辑、导入都走这里）：写 ws:/skills/<名>/SKILL.md，参考文件一并写入；SKILL.md 最后写，重新登记时参考文件已齐。
     * options.files 是要一并写入的参考文件，options.original 是拼 frontmatter 的底稿，options.replace 为真时删掉文件夹里不在这次里的文件。
     */
    async function save(name, input, options) {
      var key = String(name || '').trim(), opts = options || {}, data = input || {};
      if (!NAME.test(key)) throw new Error('name：格式无效');
      if (!String(data.body || '').trim()) throw new Error('正文为空');
      if (await vfs.readText(wsPath(key, 'skill.json')).catch(function () { return null; }) !== null) throw new Error('已有同名行为包：' + key);
      var original = opts.original != null ? opts.original : state[key] ? await vfs.readText(wsPath(key, 'SKILL.md')).catch(function () { return null; }) : null;
      if (original == null && builtinOf(key)) original = await builtinText(key).catch(function () { return ''; });
      var files = Object.assign({}, opts.files);
      delete files['SKILL.md'];
      Object.keys(files).forEach(function (path) { if (!validRef(path) || typeof files[path] !== 'string') throw new Error('文件路径无效：' + path); });
      if (opts.replace) {
        for (var old of await folder(key)) if (old !== 'SKILL.md' && !Object.prototype.hasOwnProperty.call(files, old)) await vfs.remove(wsPath(key, old));
      }
      for (var path of Object.keys(files)) await vfs.write(wsPath(key, path), files[path]);
      await vfs.write(wsPath(key, 'SKILL.md'), composeSkill(original || '', key, data.description, data.body));
      await reload(key);
      return list().filter(function (row) { return row.name === key; })[0] || null;
    }

    /* 删掉工作区里的这一份（连同参考文件）：覆盖了内置的回到内置；自定义的从目录里去掉，停用记号一并清掉。行为包归运行时删。 */
    async function remove(name) {
      var known = state[name];
      if (!known || known.kind === 'behavior') throw new Error('只能删除工作区里的知识：' + name);
      for (var path of await folder(name)) await vfs.remove(wsPath(name, path));
      var result = await reload(name);
      if (!entryOf(name) && !enabled(name)) setEnabled(name, true);
      return result;
    }

    /* 导出成 reader-ii-skill-bundle/1（没有 skill.json 的就是知识包）。 */
    async function exportBundle(name) {
      var skill = entryOf(name), files = {};
      if (!skill) throw new Error('没有这份知识：' + name);
      var kind = kindOf(skill);
      if (kind === 'behavior') throw new Error('行为包不在这里导出：' + name);
      if (state[name]) {
        for (var path of await folder(name)) {
          var text = await vfs.readText(wsPath(name, path)).catch(function () { return null; });
          if (text !== null) files[path] = text;
        }
      } else files['SKILL.md'] = (await detail(name)).text;
      return { format: FORMAT, files: files };
    }

    /* 读一个知识包：格式、路径、SKILL.md 齐不齐；frontmatter 里的 name / description 拿来预填。带 skill.json 的是行为包，交给运行时。 */
    function checkBundle(bundle) {
      if (!bundle || typeof bundle !== 'object' || bundle.format !== FORMAT || !bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) {
        return { ok: false, errors: ['包格式无效'], files: {} };
      }
      var errors = [], files = {};
      Object.keys(bundle.files).forEach(function (path) {
        if (path === 'skill.json' || !validRef(path) || typeof bundle.files[path] !== 'string') errors.push('文件路径无效：' + path);
        else files[path] = bundle.files[path];
      });
      if (typeof files['SKILL.md'] !== 'string' || !files['SKILL.md'].trim()) errors.push('缺少 SKILL.md');
      var parsed = parseFrontmatter(files['SKILL.md'] || '');
      return { ok: !errors.length, errors: errors, files: files, name: NAME.test(parsed.meta.name || '') ? parsed.meta.name : '',
        description: parsed.meta.description || '', body: parsed.body };
    }

    return {
      loadUserSkills: loadUserSkills, reload: reload, builtin: builtinSkills.map(function (item) { return item.name; }),
      builtinText: builtinText, format: FORMAT,
      list: list, detail: detail, save: save, remove: remove, exportBundle: exportBundle, checkBundle: checkBundle,
      enabled: enabled, setEnabled: setEnabled, getSettings: settings, saveSettings: saveSettings,
      on: function (listener) {
        listeners.push(listener);
        return function () { listeners = listeners.filter(function (item) { return item !== listener; }); };
      }
    };
  }

  modules.parseSkillFrontmatter = parseFrontmatter;
  modules.composeSkillText = composeSkill;
  modules.inlineBuiltinSkill = inlineSkill;
  modules.installSkills = installSkills;
})(typeof globalThis !== 'undefined' ? globalThis : window);
