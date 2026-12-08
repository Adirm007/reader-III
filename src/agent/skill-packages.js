(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var NAME = /^[a-z0-9][a-z0-9-]{1,47}$/;
  function validName(name) {
    if (!NAME.test(name)) throw new Error('Skill 名称无效 ' + name);
    return name;
  }
  function bundle(files) { return { format: 'reader-ii-skill-bundle/1', files: files }; }
  function validate(input, name) {
    if (typeof input === 'string') {
      try { input = JSON.parse(input); }
      catch (error) { return { ok: false, errors: [{ path: 'skill.json', message: error.message }], risks: [] }; }
    }
    return input && (input.format || input.files) ? modules.skillSchema.validateBundle(input, name) : modules.skillSchema.validate(input, name);
  }
  function createSkillPackages(deps, io, changed) {
    var items = new Map(), builtins = new Map(), serial = new Map(), revisions = new Map(), modifying = new Set();
    var disposed = false;
    function get(name) { return items.get(name) || null; }
    function list() { return Array.from(items.values()); }
    function put(name, item) {
      var previous = get(name);
      if (item) items.set(name, item); else items.delete(name);
      changed(name, previous, item);
    }
    async function entries(path, name) {
      var found = [], page;
      do {
        page = await io.list(name, path, { offset: found.length, limit: 100 });
        found.push.apply(found, page.items);
      } while (page.items.length && found.length < page.total);
      return found;
    }
    async function tree(path, name) {
      var files = Object.create(null);
      async function visit(relative) {
        var listing = await entries(path + relative, name);
        for (var item of listing) {
          var key = relative + '/' + item.name;
          if (item.dir) await visit(key);
          else {
            var text = await io.read(name, path + key);
            if (text !== null) files[key.slice(1)] = text;
          }
        }
      }
      await visit('');
      return files;
    }
    function entry(name, checked, files, source, code) {
      var errors = checked.errors || [];
      return { name: name, title: checked.manifest && checked.manifest.title || name, manifest: checked.manifest || {},
        files: files, source: source, errors: errors, risks: checked.risks || [], error: checked.ok ? '' : errors.map(function (e) { return e.path + ' ' + e.message; }).join('\n'), code: code };
    }
    async function reload(name) {
      if (!NAME.test(name) || disposed) return;
      var version = (revisions.get(name) || 0) + 1;
      revisions.set(name, version);
      var path = 'ws:/skills/' + name;
      var manifest = await io.read(name, path + '/skill.json');
      var item = builtins.get(name) || null;
      if (manifest !== null) {
        var files = await tree(path, name);
        var checked = validate(bundle(files), name);
        item = entry(name, checked, files, builtins.has(name) ? 'override' : 'user', builtins.get(name) && builtins.get(name).code);
      }
      if (!disposed && revisions.get(name) === version) put(name, item);
      return item;
    }
    function register(pkg) {
      var manifest = pkg.manifest || pkg, name = validName(manifest.name);
      var checked = validate(manifest, name);
      if (!checked.ok) throw new Error(checked.errors.map(function (e) { return e.path + ' ' + e.message; }).join('\n'));
      var files = Object.assign({}, pkg.files);
      if (files['skill.json'] === undefined) files['skill.json'] = JSON.stringify(manifest, null, 2);
      var item = entry(name, checked, files, pkg.builtin ? 'builtin' : 'code', pkg);
      builtins.set(name, item);
      if (!get(name) || get(name).source !== 'override') put(name, item);
      return function () {
        if (builtins.get(name) !== item) return;
        builtins.delete(name);
        if (get(name) === item) put(name, null);
      };
    }
    function exclusive(name, work) {
      var previous = serial.get(name) || Promise.resolve();
      var task = previous.catch(function () {}).then(work);
      serial.set(name, task);
      return task.finally(function () { if (serial.get(name) === task) serial.delete(name); });
    }
    async function replace(name, files) {
      var path = 'ws:/skills/' + name, old = await tree(path, name), applied = [];
      var keys = Array.from(new Set(Object.keys(files).concat(Object.keys(old)))).filter(function (key) { return old[key] !== files[key]; });
      // 最后发布清单。其他读取者在资源齐备后才会看见新版本。
      keys.sort(function (a, b) { return Number(a === 'skill.json') - Number(b === 'skill.json'); });
      modifying.add(name);
      try {
        for (var key of keys) {
          if (files[key] === undefined) await io.remove(name, path + '/' + key);
          else await io.write(name, path + '/' + key, files[key]);
          applied.push(key);
        }
      } catch (error) {
        for (var previous of applied.reverse()) {
          if (old[previous] === undefined) await io.remove(name, path + '/' + previous);
          else await io.write(name, path + '/' + previous, old[previous]);
        }
        throw error;
      } finally { modifying.delete(name); await reload(name); }
      return get(name);
    }
    async function install(input, options) {
      var opts = options || {}, checked = validate(input);
      if (!checked.ok || !input.files) throw new Error((checked.errors || []).map(function (e) { return e.path + ' ' + e.message; }).join('\n') || '缺少 files');
      var name = validName(opts.name || checked.manifest.name);
      var files = Object.assign({}, input.files);
      if (opts.name && name !== checked.manifest.name) {
        var doc = JSON.parse(files['skill.json']);
        doc.name = name;
        files['skill.json'] = JSON.stringify(doc, null, 2);
        if (files['SKILL.md']) files['SKILL.md'] = files['SKILL.md'].replace(/^(---\r?\n[\s\S]*?\bname:[ \t]*)[^\r\n]+/, function (_, prefix) { return prefix + name; });
      }
      return exclusive(name, async function () {
        if (get(name) && !opts.overwrite) throw new Error('Skill 已存在 ' + name);
        var result = await replace(name, files);
        return result;
      });
    }
    var unwatch = deps.vfs.onWrite(function (event) {
      var name = event.segs[1];
      if (event.mount !== 'ws' || event.segs[0] !== 'skills' || !NAME.test(name) || modifying.has(name)) return;
      reload(name).catch(function (error) { deps.env.console.warn('[ReaderIII] Skill ' + name, error); });
    });
    return { list: list, get: get, register: register, install: install, validate: validate, tree: tree, reload: reload,
      export: function (name) { var item = get(validName(name)); if (!item) throw new Error('没有 Skill ' + name); return bundle(Object.assign({}, item.files)); },
      remove: function (name) { return exclusive(validName(name), function () { return replace(name, {}); }); },
      scan: async function () {
        var dirs = await entries('ws:/skills', '');
        for (var dir of dirs) if (dir.dir && NAME.test(dir.name)) await reload(dir.name).catch(function (error) { deps.env.console.warn('[ReaderIII] Skill ' + dir.name, error); });
      },
      dispose: function () { disposed = true; unwatch(); }
    };
  }
  modules.createSkillPackages = createSkillPackages;
})(typeof globalThis !== 'undefined' ? globalThis : window);
