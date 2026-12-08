(function (root) {
  'use strict';

  /*
   * 运行环境。两种载体共用：
   *   extension  酒馆扩展，代码直接跑在酒馆主窗口；
   *   script     酒馆助手脚本，代码跑在脚本 iframe 里，酒馆是上层窗口。
   * 所有宿主接口都在调用时解析，酒馆助手晚于本脚本就绪、或根本没装时也不会在加载期报错。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  if (!modules.isObject) modules.isObject = function (value) { return !!value && typeof value === 'object' && !Array.isArray(value); };
  if (!modules.clone) modules.clone = function (value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); };
  if (!modules.hashText) {
    modules.hashText = function (text) {
      var hash = 0x811c9dc5, source = String(text == null ? '' : text);
      for (var index = 0; index < source.length; index += 1) {
        hash ^= source.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16);
    };
  }

  /*
   * 本机存储键（浏览器 localStorage，同一个站点共用）。左边是代码里引用的名字（沿用原版读者的 dream_* 叫法），
   * 右边是 Reader-III 实际用的键；与原版读者、Reader-II 的键都分开，几个扩展装在同一个浏览器里互不干扰。
   * 第三项是迁移开关：为 true 时，新键还没有值就从左边的旧键抄一次。Reader-III 不接手别的扩展的本机数据，所以都是 false。
   * 代码用 modules.localKey(旧键) 取新键。
   */
  modules.LOCAL_KEYS = [
    ['dream_visual_theme', 'reader_iii_visual_theme', false], /* 界面主题（咖啡馆 / 盛夏 / 水墨），按设备记 */
    ['dream_independent_api_v2', 'reader_iii_independent_api_v2', false], /* 模型连接的方案与路由；网关（reader-llm-gateway.js）读写 */
    ['dream_independent_api_v1', 'reader_iii_independent_api_v1', false] /* 更早的单方案格式：网关只在 v2 还不存在时读它 */
  ];
  /* 迁移做过的旧键记在这里：只抄一次，之后新键被删掉也不会再从旧键抄回来。 */
  modules.LOCAL_KEYS_MARK = 'reader_iii_local_keys_migrated_v1';

  modules.localKey = function (oldKey) {
    for (var index = 0; index < modules.LOCAL_KEYS.length; index += 1) {
      if (modules.LOCAL_KEYS[index][0] === oldKey) return modules.LOCAL_KEYS[index][1];
    }
    throw new Error('本机存储键表里没有 ' + oldKey);
  };

  /* createEnv 时自动跑一次。返回这次抄过去的新键。 */
  modules.migrateLocalKeys = function (storage) {
    var copied = [];
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return copied;
    var done;
    try { done = JSON.parse(storage.getItem(modules.LOCAL_KEYS_MARK) || '[]'); } catch (error) { done = []; }
    if (!Array.isArray(done)) done = [];
    var changed = false;
    modules.LOCAL_KEYS.forEach(function (entry) {
      if (!entry[2] || done.indexOf(entry[0]) >= 0) return;
      try {
        if (storage.getItem(entry[1]) == null) {
          var value = storage.getItem(entry[0]);
          if (value != null) {
            storage.setItem(entry[1], value);
            copied.push(entry[1]);
          }
        }
        done.push(entry[0]);
        changed = true;
      } catch (error) { /* 例如超出配额：这一项不记，下次再试 */ }
    });
    if (changed) {
      try { storage.setItem(modules.LOCAL_KEYS_MARK, JSON.stringify(done)); } catch (error) { /* ignore */ }
    }
    return copied;
  };

  function sameOrigin(win) {
    try { return !!win && !!win.document; } catch (error) { return false; }
  }

  /*
   * 酒馆主窗口：从自己往上找，取最外层、同源、带 SillyTavern.getContext 的那一层。
   * 不能停在第一个找到的：酒馆助手给脚本 iframe 的 SillyTavern 也可能带 getContext，停在那里会把界面建进看不见的脚本 iframe，
   * window.ReaderIII 也挂错地方。
   */
  function findHost(scope) {
    var start = scope.window || scope;
    var current = start;
    var found = null;
    for (var depth = 0; current && depth < 6; depth += 1) {
      try {
        if (sameOrigin(current) && current.SillyTavern && typeof current.SillyTavern.getContext === 'function') found = current;
      } catch (error) { /* 跨域上层 */ }
      var parent = null;
      try { parent = current.parent; } catch (error) { parent = null; }
      if (!parent || parent === current) break;
      current = parent;
    }
    if (found) return found;
    try { if (start.parent && start.parent !== start && sameOrigin(start.parent)) return start.parent; } catch (error) { /* ignore */ }
    return start;
  }

  function createEnv(scope, overrides) {
    var base = scope || root;
    var host = findHost(base);
    var candidates = [base, base.window, host].filter(function (item, index, list) { return item && list.indexOf(item) === index; });

    function find(name) {
      for (var index = 0; index < candidates.length; index += 1) {
        var candidate = candidates[index], value;
        try { value = candidate[name]; } catch (error) { value = undefined; }
        if (value !== undefined) return typeof value === 'function' ? value.bind(candidate) : value;
      }
      return undefined;
    }

    function findHelper(name) {
      for (var index = 0; index < candidates.length; index += 1) {
        var helper;
        try { helper = candidates[index].TavernHelper; } catch (error) { helper = null; }
        if (helper && helper[name] !== undefined) return typeof helper[name] === 'function' ? helper[name].bind(helper) : helper[name];
      }
      return undefined;
    }

    function resolveFunction(name) {
      var value = findHelper(name) || find(name);
      return typeof value === 'function' ? value : undefined;
    }

    function context() {
      try { return host.SillyTavern && typeof host.SillyTavern.getContext === 'function' ? host.SillyTavern.getContext() : null; }
      catch (error) { return null; }
    }

    function eventTypes() {
      var ctx = context();
      return find('tavern_events') || findHelper('tavern_events') || ctx && (ctx.eventTypes || ctx.event_types) || {};
    }

    /* 订阅酒馆事件，返回 { stop }。脚本载体用酒馆助手的 eventOn（随脚本卸载自动清理），扩展载体直接挂酒馆事件源。 */
    function eventOn(event, handler) {
      var helperOn = find('eventOn');
      if (typeof helperOn === 'function') {
        var handle = helperOn(event, handler);
        return handle && typeof handle.stop === 'function' ? handle : { stop: function () {
          var off = find('eventRemoveListener');
          if (typeof off === 'function') { try { off(event, handler); } catch (error) { /* ignore */ } }
        } };
      }
      var ctx = context();
      var source = ctx && ctx.eventSource;
      if (!source || typeof source.on !== 'function') return null;
      source.on(event, handler);
      return { stop: function () { try { source.removeListener(event, handler); } catch (error) { /* ignore */ } } };
    }

    /* 在酒馆主窗口的模块图里动态 import（世界书等内部模块只有这样才能拿到活的绑定）。 */
    function hostImport(path) {
      try { return new host.Function('p', 'return import(p)')(path); }
      catch (error) { return Promise.reject(error); }
    }

    /*
     * 宿主函数都在调用时解析：酒馆助手可能晚于扩展就绪，也可能根本没装。
     *   lazy(name)    酒馆助手有就用它的；没有就用原生实现（reader-native-host.js：直接读写酒馆自己的数据，存放位置与酒馆助手相同）。
     *   dynamic(name) 只认酒馆助手的（生成类：原生的生成走模型网关，不能再绕回这里）。
     */
    var nativeHelper = null;
    function nativeHost() {
      if (!nativeHelper && typeof modules.createNativeHelper === 'function') nativeHelper = modules.createNativeHelper(env);
      return nativeHelper;
    }
    function lazy(name) {
      return function () {
        var fn = resolveFunction(name);
        if (typeof fn !== 'function') {
          var fallback = nativeHost();
          fn = fallback && typeof fallback[name] === 'function' ? fallback[name] : null;
        }
        if (typeof fn !== 'function') throw new Error('当前环境没有 ' + name + ' 接口');
        return fn.apply(null, arguments);
      };
    }

    var env = {
      host: host,
      root: base,
      carrier: host === (base.window || base) ? 'extension' : 'script',
      console: find('console') || console,
      document: host && host.document,
      toastr: find('toastr'),
      find: find,
      findHelper: findHelper,
      resolveFunction: resolveFunction,
      context: context,
      eventOn: eventOn,
      hostImport: hostImport,
      nativeHost: nativeHost,
      getButtonEvent: find('getButtonEvent'),
      getChatMessages: lazy('getChatMessages'),
      getVariables: lazy('getVariables'),
      replaceVariables: lazy('replaceVariables'),
      updateVariablesWith: lazy('updateVariablesWith'),
      insertOrAssignVariables: lazy('insertOrAssignVariables'),
      injectPrompts: lazy('injectPrompts'),
      storage: (function () { try { return host && host.localStorage || null; } catch (error) { return null; } })()
    };
    ['waitGlobalInitialized', 'initializeGlobal', 'generate', 'generateRaw', 'getModelList', 'generateQuietPrompt'].forEach(function (name) {
      Object.defineProperty(env, name, { enumerable: true, configurable: true, get: function () { return resolveFunction(name); } });
    });
    Object.defineProperty(env, 'tavern_events', { enumerable: true, get: eventTypes });
    if (overrides) Object.keys(overrides).forEach(function (key) { Object.defineProperty(env, key, { enumerable: true, configurable: true, writable: true, value: overrides[key] }); });
    modules.migrateLocalKeys(env.storage);
    return env;
  }

  modules.findHostWindow = findHost;
  modules.createEnv = createEnv;
})(typeof globalThis !== 'undefined' ? globalThis : window);
