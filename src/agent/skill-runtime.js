(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var CONFIG = 'reader_iii_skills_settings_v1', CHAT = 'reader_iii_skills';
  var PRELOAD = 'reader_iii_skill_before_prompt_v1';
  var defaults = { paused: false, concurrency: 2, timeoutMs: 60000, floatMode: 'all', keepRuns: 20 };
  function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
  function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  function n(value, min, max, fallback) { return Math.max(min, Math.min(max, Math.trunc(Number(value) || fallback))); }
  /* 手动和自动任务的试跑都绑定执行时的包内容及入口。 */
  modules.skillPackageHash = function (item) { return modules.hashText(JSON.stringify(item.files)); };
  modules.isSkillTrial = function (run, item, hook) {
    return !!(run && item && run.dryRun && run.name === item.name && run.hook === hook &&
      run.packageHash === modules.skillPackageHash(item));
  };
  function createSkillRuntime(deps) {
    var kit = deps.kit, host = deps.env.host, turns = modules.skillTurns, steps = modules.createSkillSteps(deps);
    var listeners = new Map(), waiting = new Map(), marks = new Map(), deposits = new Map(), requests = new Map();
    var claims = new Map(), timers = [], watch = [], hookMap = new Map(), appliedSlots = new Map();
    var history = new Map(), completed = new Map(), origin = new Map(), ownFloors = new Map(), epoch = 0, sequence = 0, destroyed = false;
    var controls = new Map(), codeSlots = new Map();
    var packages, bus, scheduler, ready;
    function owner() { return modules.agentKernel.chatOwner(kit.context()); }
    function key() { return owner().key; }
    function hash(value) { return modules.directorCore.hashId(String(value)); }
    function view() { return turns.createChatView(kit.rawChat(), kit.cleanText); }
    function settings() {
      var bag = (kit.context() || {}).extensionSettings;
      return Object.assign({}, defaults, bag && bag.reader_iii && bag.reader_iii.skills || kit.localRead(CONFIG, {}));
    }
    function saveSettings(patch) {
      var prior = settings(), cfg = Object.assign({}, prior, patch), ctx = kit.context() || {};
      if (prior.paused && !cfg.paused) cfg.replyEpoch = (prior.replyEpoch || 0) + 1;
      Object.keys(object(prior.pauses)).forEach(function (name) {
        if (!prior.pauses[name] || object(cfg.pauses)[name]) return;
        cfg.replyEpochs = setFlag(cfg.replyEpochs, name, (object(prior.replyEpochs)[name] || 0) + 1);
      });
      cfg.concurrency = n(cfg.concurrency, 1, 100, 2); cfg.timeoutMs = n(cfg.timeoutMs, 1, 600000, 60000);
      cfg.keepRuns = n(cfg.keepRuns, 1, 1000, 20);
      kit.localWrite(CONFIG, cfg);
      if (ctx.extensionSettings) {
        ctx.extensionSettings.reader_iii = Object.assign({}, ctx.extensionSettings.reader_iii, { skills: cfg });
        if (ctx.saveSettingsDebounced) ctx.saveSettingsDebounced();
      }
      if (prior.replyEpoch !== cfg.replyEpoch || prior.replyEpochs !== cfg.replyEpochs) resumeBoundaries(cfg);
      if (scheduler) {
        if (cfg.paused) scheduler.cancelWhere(function () { return true; }, 'paused');
        scheduler.pump();
      }
      refresh();
      return cfg;
    }
    function chatConfig() { return object(kit.readChatValue(CHAT)); }
    function replyEpoch(cfg, name) {
      return (cfg.replyEpoch || 0) + '/' + (object(cfg.replyEpochs)[name] || 0);
    }
    function replyStart(cfg, name) {
      var start = modules.replyBoundary(key(), kit.rawChat(), view());
      start.epoch = replyEpoch(cfg, name);
      return start;
    }
    /* 包或总开关恢复时，其他聊天在下次打开时再确定新的起点，不回放暂停期间的内容。 */
    function resumeBoundaries(cfg) {
      var chat = chatConfig(), starts = object(chat.replyStarts), changed = false;
      Object.keys(starts).forEach(function (name) {
        if (!object(chat.enabled)[name] || !modules.replyBoundaryMatches(starts[name], key())) return;
        if (starts[name].epoch === replyEpoch(cfg, name)) return;
        starts[name] = replyStart(cfg, name);
        changed = true;
      });
      if (changed) kit.writeChatValue(CHAT, chat);
    }
    function on(event, fn) {
      var group = listeners.get(event) || new Set(); listeners.set(event, group); group.add(fn);
      return function () { group.delete(fn); };
    }
    function tell(event, data) {
      (listeners.get(event) || []).forEach(function (fn) { try { fn(data); } catch (_) {} });
      if (event !== 'change') tell('change', { event: event, data: data });
    }
    function broadcast(skill, hook, event, data) {
      tell(event, data);
      if (host.CustomEvent && host.dispatchEvent) host.dispatchEvent(new host.CustomEvent('reader-iii-skill', { detail: { skill: skill, hook: hook, event: event, data: data } }));
    }
    function effective(item) {
      var cfg = settings(), name = item.name, card = owner().owner, chat = chatConfig();
      var global = object(cfg.enabled)[name], cardValue = object(object(cfg.cards)[card])[name], chatValue = object(chat.enabled)[name];
      var start = object(chat.replyStarts)[name];
      if (start && !modules.replyBoundaryMatches(start, key())) chatValue = null;
      var paused = !!object(cfg.pauses)[name], saved = object(object(cfg.settings)[name]), result = {};
      (item.manifest.settings || []).forEach(function (row) { result[row.key] = row.default; });
      Object.assign(result, saved, object(object(chat.settings)[name]));
      var enabled = chatValue != null ? chatValue : cardValue != null ? cardValue : global != null ? global : !!object(item.manifest.defaults).enabled;
      var info = { levels: { global: global == null ? !!object(item.manifest.defaults).enabled : global, card: cardValue == null ? null : cardValue, chat: chatValue == null ? null : chatValue },
        enabled: !!enabled, paused: paused, settings: result };
      if (item.code && item.code.status) Object.assign(info, item.code.status());
      return info;
    }
    function status(name) {
      var item = packages.get(name);
      if (!item) return null;
      var state = effective(item);
      state.recent = (history.get(name) || [])[0] || null;
      state.pausedHooks = Object.keys(object(settings().hookPauses)).filter(function (id) { return id.indexOf(name + '/') === 0; }).map(function (x) { return x.slice(name.length + 1); });
      return state;
    }
    function paths(name, who, runId) {
      var base = 'ws:/skills-data/' + name, chat = base + '/chats/' + hash(who.key);
      return { root: base, global: base + '/global', card: base + '/cards/' + hash(who.owner), chat: chat, run: chat + '/runs/' + (runId || '') };
    }
    function confirm(detail, name, signal) {
      if (signal && signal.aborted || destroyed) return Promise.resolve('deny');
      var id = 'approval-' + (++sequence), who = key();
      var promise = new Promise(function (yes) {
        function resolve(answer) {
          if (signal) signal.removeEventListener('abort', stop);
          waiting.delete(id); tell('approval', { id: id }); yes(answer);
        }
        function stop() { resolve('deny'); }
        waiting.set(id, { id: id, skill: name, owner: who, detail: detail, resolve: resolve });
        if (signal) signal.addEventListener('abort', stop, { once: true });
      });
      tell('approval', { id: id, skill: name });
      return promise;
    }
    function approve(id, always) {
      var entry = waiting.get(id);
      if (!entry || entry.owner !== key()) return false;
      var d = entry.detail;
      if (always && !d.confirmEach && (d.path || d.name)) {
        var rules = (deps.agent.getSettings().rules || []).slice();
        (d.paths && d.paths.length ? d.paths : [d.path || d.name]).forEach(function (path) {
          rules.unshift({ skill: entry.skill, effect: 'allow', action: (d.tier || d.effect) === 'read' ? 'read' : 'write', pattern: path });
        });
        deps.agent.saveSettings({ rules: rules });
      }
      entry.resolve('allow'); return true;
    }
    function options(name, ops) {
      return Object.assign({ confirm: function (d) { return confirm(d, name); }, check: function () {
        if (destroyed) throw new Error('运行时已停止');
      } }, ops);
    }
    function storageCtx(name) { return { skill: { name: name } }; }
    /* 内置包的私有数据目录（ws:/ 挂载上看不见）：运行时替那个包记账（运行记录等）时走它自己的存取口，别的包照旧经权限与 ws:/。 */
    function own(name, path) {
      var list = Array.isArray(deps.privateFiles) ? deps.privateFiles : deps.privateFiles ? [deps.privateFiles] : [];
      return list.filter(function (files) { return files && typeof files.owns === 'function' && files.owns(path, name); })[0] || null;
    }
    var io = {
      read: function (name, path, ops) { var p = own(name, path); return p ? p.readText(path) : steps.read(path, storageCtx(name), options(name, ops)); },
      write: function (name, path, value, ops) { var p = own(name, path); return p ? p.write(path, value) : steps.write(path, value, storageCtx(name), options(name, ops)); },
      remove: function (name, path, ops) { var p = own(name, path); return p ? p.remove(path) : steps.remove(path, storageCtx(name), options(name, ops)); },
      list: async function (name, path, page) {
        var p = own(name, path);
        if (p) return p.list(path, page);
        var req = { tool: 'ls', skill: name, effect: 'read', scope: deps.vfs.scope(path, 'read'), path: path };
        var decision = deps.agent.permissions.evaluate(req);
        if (decision.decision === 'ask' && await confirm(req, name) !== 'allow') throw new Error('已拒绝 ' + path);
        var latest = deps.agent.permissions.evaluate(req);
        if (latest.decision === 'deny') throw new Error(latest.reason);
        return deps.vfs.list(path, page);
      }
    };
    function setFlag(map, name, value) {
      var updated = Object.assign({}, map);
      if (value == null) delete updated[name]; else updated[name] = value;
      return updated;
    }
    function requireItem(name) { var item = packages.get(name); if (!item) throw new Error('没有 Skill ' + name); return item; }
    async function enable(name, level, value) {
      var item = requireItem(name);
      if (item.code && item.code.enable) { await item.code.enable(level, value); refresh(); return status(name); }
      var cfg = settings(), who = owner(), chat = chatConfig();
      if (level === 'chat') {
        var catchUp = (item.manifest.hooks || []).some(function (h) {
          return h.on === 'chat_open' && (h.steps || []).some(function (s) { return s.by === 'reply' && s.catchUp; });
        });
        if (catchUp && value && effective(item).levels.chat !== true) {
          chat.replyStarts = setFlag(chat.replyStarts, name, replyStart(cfg, name));
        } else if (chat.replyStarts && value == null) chat.replyStarts = setFlag(chat.replyStarts, name, null);
        chat.enabled = setFlag(chat.enabled, name, value);
        await kit.writeChatValue(CHAT, chat);
      } else if (level === 'card') {
        var cards = Object.assign({}, cfg.cards); cards[who.owner] = setFlag(cards[who.owner], name, value);
        saveSettings({ cards: cards });
      } else if (level === 'global') saveSettings({ enabled: setFlag(cfg.enabled, name, value) });
      else throw new Error('未知层级 ' + level);
      refresh(); return status(name);
    }
    function pause(name, value) {
      requireItem(name);
      var cfg = settings(), hooks = Object.assign({}, cfg.hookPauses);
      if (!value) Object.keys(hooks).forEach(function (id) { if (id.indexOf(name + '/') === 0) delete hooks[id]; });
      if (value) scheduler.cancelWhere(function (task) { return task.name === name; }, 'paused');
      var saved = saveSettings({ pauses: setFlag(cfg.pauses, name, value ? true : null), hookPauses: hooks });
      // 代码型包（导演）自己也因连续失败停着：这里点「恢复」，一并请它恢复。
      if (!value) Object.values(handlersOf(name)).forEach(function (impl) {
        if (impl && impl.resume) Promise.resolve().then(impl.resume).catch(function (error) { deps.env.console.warn('[ReaderIII] Skill ' + name, error); });
      });
      return saved;
    }
    function handlersOf(name) { var row = controls.get(name); return row ? row.handlers : {}; }
    function codeHook(name, id) { return handlersOf(name)[id] || null; }
    async function configure(name, values, opts) {
      var manifest = requireItem(name).manifest, cfg = settings(), chat = chatConfig();
      var global = Object.assign({}, object(cfg.settings)[name]), local = Object.assign({}, object(chat.settings)[name]);
      (manifest.settings || []).forEach(function (row) {
        if (!Object.prototype.hasOwnProperty.call(values, row.key)) return;
        var value = values[row.key];
        if (row.type === 'number') {
          value = Number(value);
          if (!Number.isFinite(value) || value < row.min || value > row.max) throw new Error('settings.' + row.key + ' 数值越界');
        }
        if (row.perChat || opts && opts.perChat) local[row.key] = value; else global[row.key] = value;
      });
      if (Object.keys(local).length) { chat.settings = setFlag(chat.settings, name, local); await kit.writeChatValue(CHAT, chat); }
      saveSettings({ settings: setFlag(cfg.settings, name, global) });
      return status(name);
    }
    function hasHook(on) { return !!(hookMap.get(on) || []).length; }
    function registered(name, spec) {
      return (hookMap.get(spec.on) || []).some(function (r) { return r.name === name && r.spec === spec; });
    }
    function refresh() {
      if (!packages || destroyed) return;
      var all = [], arms = [], nextSlots = new Map(), cfg = settings();
      hookMap.clear();
      var prompt = deps.prompt();
      packages.list().forEach(function (item) {
        if (item.error) return;
        var m = item.manifest, st = effective(item), active = !cfg.paused && st.enabled && !st.paused;
        // 钩子的触发表（rearm / hold）由总线订阅。代码型钩子（导演）的开关、卷暂停这类业务条件由它自己的 ready 去判。
        (m.hooks || []).forEach(function (hook) {
          if (!(hook.rearm || []).length && !(hook.hold || []).length) return;
          var code = !!codeHook(item.name, hook.id);
          if (code ? cfg.paused || object(cfg.pauses)[item.name] : !active || item.code && item.code.hostManaged) return;
          if (object(cfg.hookPauses)[item.name + '/' + hook.id]) return;
          arms.push({ name: item.name, id: hook.id, rearm: hook.rearm || [], hold: hook.hold || [] });
        });
        if (active && !(item.code && item.code.hostManaged)) (m.hooks || []).forEach(function (hook) {
          if (object(cfg.hookPauses)[item.name + '/' + hook.id]) return;
          var group = hookMap.get(hook.on) || [];
          group.push({ name: item.name, spec: hook }); hookMap.set(hook.on, group); all.push(hook);
        });
        if (item.code && item.code.hostManaged) return;
        (m.slots || []).forEach(function (slot) {
          var full = item.name + '/' + slot.key;
          var stamp = JSON.stringify(slot), old = appliedSlots.get(full);
          nextSlots.set(full, { stamp: stamp, prompt: prompt });
          if (prompt && (!old || old.stamp !== stamp || old.prompt !== prompt)) prompt.registerSlot(full, Object.assign({}, slot, {
            active: function () { var s = status(item.name); return !!s && s.enabled && !s.paused && !settings().paused; },
            brief: function (type, turn) { return take(item.name, slot.key, type, turn); }
          }));
        });
      });
      appliedSlots.forEach(function (old, full) { if (!nextSlots.has(full) && old.prompt) old.prompt.registerSlot(full, null); });
      appliedSlots = nextSlots;
      /* 停用和替换包时同时撤下已排队、尚在等确认的旧钩子。手动操作及自管调度不受影响。 */
      if (scheduler) scheduler.cancelWhere(function (t) {
        return t.opts.auto && !codeHook(t.name, t.spec.id) && !registered(t.name, t.spec);
      }, 'disabled');
      if (bus) bus.refresh(all, arms);
      try { if (hasHook('before_prompt')) host.localStorage.setItem(PRELOAD, '1'); else if (!loadingPackages) host.localStorage.removeItem(PRELOAD); } catch (_) {}
      tell('change', {});
    }
    var loadingPackages = true;
    packages = modules.createSkillPackages(deps, io, function (name, previous, item) {
      if (turns) turns.setMarkers(name, item && !item.error ? item.manifest.markers || [] : []);
      if (deps.llm.registerSkillModels && (previous || item) && !(item && item.code && item.code.hostManaged)) deps.llm.registerSkillModels(name, item && !item.error ? item.manifest.models : null);
      refresh();
    });
    function chatView(detail) {
      var v = view(), raw = kit.rawChat(), floor = Number.isInteger(detail.floor) ? detail.floor : v.lastVisible();
      var before = detail.on === 'before_prompt' || detail.on === 'before_generation';
      var max = before ? turns.injectionAnchor(v, detail.type).maxFloor : floor;
      var i = Math.min(raw.length - 1, floor);
      while (i >= 0 && (!raw[i] || raw[i].is_system || !raw[i].is_user)) i--;
      var msg = raw[floor] || {}, ai = v.lastAssistant(max);
      return { view: v, anchor: turns.anchorOf(v, before ? ai : floor), floor: floor, max: max,
        trigger: { on: detail.on, type: detail.type || 'normal', floor: floor, userInput: i >= 0 ? String(raw[i].mes || '') : '', userFloor: i,
          ai: detail.ai != null ? detail.ai : ai >= 0 ? v.text(ai) : '', hash: v.contentHash(floor), swipe: msg.swipe_id || 0,
          group: owner().group, speaker: msg.name || '', round: v.turns(floor), event: detail.event, data: detail.data } };
    }
    async function json(name, path, fallback, ops) {
      var raw = await io.read(name, path, ops);
      return raw == null ? fallback : JSON.parse(raw);
    }
    function setJSON(name, path, value, ops) { return io.write(name, path, JSON.stringify(value, null, 2), ops); }
    async function claim(item, store, ops) {
      var stamp = store.chat, existing = claims.get(stamp);
      if (existing) return existing;
      var who = owner(), task = (async function () {
        var chat = chatConfig(), old = object(chat.refs)[item.name], target = hash(who.key);
        if (old && /^[a-f0-9]{16}$/i.test(old) && old !== target) {
          var files = await packages.tree(store.root + '/chats/' + old, item.name);
          for (var file of Object.keys(files)) {
            ops.check();
            if (await io.read(item.name, store.chat + '/' + file, ops) === null) await io.write(item.name, store.chat + '/' + file, files[file], ops);
          }
        }
        for (var key of Object.keys(item.files)) if (key.startsWith('data/')) {
          var path = store[item.manifest.scope || 'chat'] + '/' + key.slice(5);
          if (await io.read(item.name, path, ops) === null) await io.write(item.name, path, item.files[key], ops);
        }
        ops.check();
        if (who.key && old !== target) {
          chat = chatConfig(); chat.refs = setFlag(chat.refs, item.name, target);
          await kit.writeChatValue(CHAT, chat);
        }
      })();
      claims.set(stamp, task);
      try { await task; } catch (error) { claims.delete(stamp); throw error; }
    }
    function depositKey(name) { return key() + '\n' + name; }
    async function depositsFor(name, store, ops) {
      var id = depositKey(name), hit = deposits.get(id);
      if (hit) return hit;
      hit = await json(name, store.chat + '/slots.json', {}, ops);
      if (!deposits.has(id)) deposits.set(id, hit);
      return deposits.get(id);
    }
    async function take(name, slot, type, turn) {
      var store = paths(name, owner()), who = key(), saved = await depositsFor(name, store);
      if (who !== key()) return '';
      var v = view(), max = turns.injectionAnchor(v, type).maxFloor;
      var hit = (saved[slot] || []).slice().reverse().find(function (row) {
        return (row.left == null || row.left > 0) && turns.snapshotMatches(row.anchor, v, max);
      });
      if (!hit) return '';
      if (turn) {
        var cache = turn.skillContents || (turn.skillContents = Object.create(null)), k = name + '/' + slot;
        if (Object.prototype.hasOwnProperty.call(cache, k)) return cache[k];
        cache[k] = hit.text;
      }
      if (hit.left != null) { hit.left--; await setJSON(name, store.chat + '/slots.json', saved); }
      return hit.text;
    }
    function abortGeneration(detail) {
      if (detail && typeof detail.abort === 'function') detail.abort(true);
      else { var ctx = kit.context(); if (ctx && ctx.stopGeneration) ctx.stopGeneration(); }
    }
    /*
     * 防回环：Skill 自己改过的楼，记下改成了什么。宿主随后（可能异步地）发来的 MESSAGE_UPDATED / EDITED，
     * 只要这一楼的正文还是我们写的那份，就是自己引起的，不再派发。写入进行中的事件另由 originGuard 挡住。
     */
    function markOwn(floor, text) { ownFloors.set(key() + '/' + floor, String(text)); }
    function ownEvent(floor) {
      if (origin.has(key())) return true;
      if (floor == null || !Number.isInteger(floor)) return false;
      var mark = ownFloors.get(key() + '/' + floor), msg = kit.rawChat()[floor];
      return mark !== undefined && !!msg && String(msg.mes) === mark;
    }
    async function ownRequest(fn) {
      var who = key();
      requests.set(who, (requests.get(who) || 0) + 1);
      try { return await fn(); } finally {
        var left = requests.get(who) - 1;
        if (left) requests.set(who, left); else requests.delete(who);
      }
    }
    async function originGuard(fn) {
      var who = key();
      origin.set(who, (origin.get(who) || 0) + 1);
      try { return await fn(); } finally {
        var remaining = origin.get(who) - 1;
        if (remaining) origin.set(who, remaining); else origin.delete(who);
      }
    }
    function run(name, entry, input, opts) {
      opts = opts || {};
      var item = requireItem(name), m = item.manifest;
      if (item.error) throw new Error(item.error);
      /* 代码型包的「当场动作」（界面开关一类）：不排队、不挂牌、不留运行记录，直接交给包自己。 */
      var direct = entry && item.code && item.code.direct && typeof item.code.direct[entry] === 'function' ? item.code.direct[entry] : null;
      if (direct) return Promise.resolve().then(function () { return direct(input == null ? {} : input, { dryRun: !!opts.dryRun }); });
      var spec = (m.actions || []).concat(m.exports || [], m.hooks || []).find(function (s) { return s.id === entry || !entry; });
      if (!spec) throw new Error('没有动作 ' + String(entry || ''));
      var stack = opts.stack || [];
      if (stack.length >= 3 || stack.includes(name)) throw new Error('Skill 调用循环或超过三层 ' + stack.concat(name).join(' → '));
      return scheduler.submit(name, spec, input, Object.assign({}, opts, { stack: stack.concat(name) }));
    }
    /*
     * 第一段：认领、读状态与台账、建表达式上下文、判钩子的 when。when 不成立就到此为止：
     * 不开任务牌、不开改动记录、不留运行记录（每次收楼都会问一遍的条件，不该在看板上闪一下）。
     */
    async function prepare(task) {
      var opts = task.opts, detail = Object.assign({ on: task.spec.on || 'manual' }, opts.detail), name = task.name;
      var dry = !!opts.dryRun, item = requireItem(name), signal = task.controller.signal, who = owner();
      var store = paths(name, who, task.id), v = chatView(detail);
      function check() {
        if (signal.aborted || task.epoch !== epoch || key() !== task.owner) throw Object.assign(new Error(task.reason || '聊天已切换'), { name: 'AbortError' });
      }
      var code = opts.auto ? codeHook(name, task.spec.id) : null;
      if (code) {
        // 代码型钩子：没有声明式包的认领、状态与台账；这一次有没有活由它自己判，没有就不挂牌、不留记录。
        check();
        if (code.ready && !await code.ready()) return null;
        check();
        return { detail: detail, dry: dry, item: item, store: store, v: v, code: code, who: who,
          ops: { signal: signal, check: check, dryRun: dry, runId: task.id, reason: function () { return task.reason; } },
          ctx: { trigger: v.trigger, input: task.input == null ? {} : task.input, settings: {}, state: {} } };
      }
      var cfg = effective(item);
      var ops = { signal: signal, check: check, dryRun: dry, runId: task.id, files: item.files, manifest: item.manifest, stack: opts.stack,
        anchor: v.anchor, view: v.view, replyStart: object(chatConfig().replyStarts)[name], promptChat: detail.chat, ownWrite: originGuard, ownRequest: ownRequest, markOwn: markOwn, inbox: task.inbox,
        blocking: task.spec.mode === 'blocking', confirm: function (d) { return confirm(d, name, signal); } };
      check();
      if (!dry) await claim(item, store, ops);
      var statePath = store[item.manifest.scope || 'chat'] + '/state.json', ledgerPath = store.chat + '/ledger.json';
      var cpPath = store.chat + '/checkpoints/' + task.spec.id + '.json';
      var state = await json(name, statePath, {}, ops), ledger = await json(name, ledgerPath, [], ops);
      ops.ledger = ledger; ops.savedCheckpoint = await json(name, cpPath, null, ops);
      ops.checkpoint = function (cp) { check(); if (!dry) return setJSON(name, cpPath, cp, ops); };
      ops.clearCheckpoint = async function () { check(); if (!dry && await io.read(name, cpPath, ops) !== null) await io.remove(name, cpPath, ops); };
      ops.writeState = function (st) { check(); if (!dry) return setJSON(name, statePath, st, ops); };
      ops.saveLedger = function (l) { check(); if (!dry) return setJSON(name, ledgerPath, l || ledger, ops); };
      var names = kit.names();
      var ctx = { trigger: v.trigger, input: task.input == null ? {} : task.input, chat: { key: who.key, hash: hash(who.key), name: who.chat },
        card: { hash: hash(who.owner), name: names.char }, user: { name: names.user }, settings: cfg.settings, state: state,
        prompt: { length: Array.isArray(detail.chat) ? detail.chat.length : 0 },
        vars: Object.create(null), steps: Object.create(null), storage: store,
        skill: { name: name, title: item.title, body: modules.parseSkillFrontmatter(item.files['SKILL.md'] || '').body }, now: Date.now() };
      if (task.spec.when != null && !await modules.skillExpr.evaluate(task.spec.when, ctx, {
        'files.exists': async function (path) { return await io.read(name, path, ops) !== null; },
        'ledger.unprocessed': function () { return turns.unprocessed(v.view, ledger); }
      })) return null;
      check();
      return { detail: detail, dry: dry, item: item, store: store, v: v, cfg: cfg, ops: ops, ctx: ctx, who: who };
    }
    async function execute(task, p) {
      var opts = task.opts, detail = p.detail, name = task.name, dry = p.dry, item = p.item, signal = task.controller.signal;
      var store = p.store, v = p.v, ops = p.ops, ctx = p.ctx, who = p.who;
      var record = { id: task.id, name: name, hook: task.spec.id, on: detail.on, floor: v.floor, anchor: v.anchor, startedAt: Date.now(),
        dryRun: dry, steps: [], writes: [], events: [], status: 'running' };
      if (dry) record.packageHash = modules.skillPackageHash(item);
      var journal = deps.journal.begin({ title: name + ' · ' + task.spec.id, chat: kit.chatKey() });
      journal.fieldSnapshots = true;
      function log(event) {
        var e = typeof event === 'string' ? { text: event } : event;
        record.events.push(e);
        if (e.path && (e.write || e.type === 'write' || e.preview)) record.writes.push(e.path);
        if (e.step || e.stepId || e.type === 'step') record.steps.push(e);
        if (e.text || e.label || e.stage) task.job.log(e.text || e.label || e.stage);
        if (e.stage) task.job.update({ stage: e.stage });
      }
      /* 等人工批准时，任务牌上多一个「批准」入口（打开这个 Skill 的运行卡）；批完或拒绝就撤掉。 */
      var asking = 0;
      function approvalEntry(on) {
        asking += on ? 1 : -1;
        task.job.update({ actions: (task.baseActions || []).concat(asking > 0 ? [{ id: 'approve', label: '批准', run: function () { deps.open(name); } }] : []) });
      }
      Object.assign(ops, { journalRun: journal, log: log, job: task.job, onUsage: opts.onUsage,
        release: function () { task.reason = task.spec.onTimeout || 'release'; task.controller.abort(); task.interrupt(); },
        onRequestController: function (ctl) { task.requestController = ctl; },
        onStream: function (part) {
          ops.check(); task.job.update({ detail: String(part && (part.text || part.content) || part || '').length + ' 字' });
        },
        confirm: function (d) {
          approvalEntry(true);
          return confirm(d, name, signal).finally(function () { approvalEntry(false); });
        },
        stopGeneration: function () { if (!dry) abortGeneration(detail); },
        call: function (other, id, input, preview) { ops.check(); return run(other, id, input, { stack: opts.stack, detail: detail, dryRun: dry || !!preview, parentSignal: signal, onUsage: ops.onUsage }); },
        emit: function (event, data) { if (!dry) broadcast(name, task.spec.id, event, data); } });
      var cancelParent = function () { task.controller.abort(); task.interrupt(); };
      if (opts.parentSignal) { if (opts.parentSignal.aborted) cancelParent(); else opts.parentSignal.addEventListener('abort', cancelParent, { once: true }); }
      var produced = [], result, failed;
      ops.inject = function (slot, text, options) {
        ops.check();
        if (!(item.manifest.slots || []).some(function (row) { return row.key === slot; })) throw new Error('槽位未登记 ' + slot);
        var copy = String(text == null ? '' : text);
        if (!(options && (options.allowMacros || options.sanitize === false))) copy = modules.directorCore.neutralizeMacros(modules.directorCore.expandUser(copy, kit.names().user));
        produced.push({ slot: slot, text: copy, left: options && options.ttl != null ? Number(options.ttl) : null, anchor: v.anchor });
        return copy;
      };
      broadcast(name, task.spec.id, 'start', { id: task.id });
      try {
        ops.check();
        var fingerprint = hash(JSON.stringify([ctx.settings, ctx.state, ctx.input, ctx.trigger.userInput, v.anchor, item.files, ctx.trigger.data]));
        var cacheKey = task.key, cached = completed.get(cacheKey);
        if (task.spec.cache === 'inputs' && cached && cached.fingerprint === fingerprint && !dry) {
          produced = clone(cached.produced); result = clone(cached.result); record.cached = true;
        } else {
          var handler = p.code ? p.code.run : item.code && (item.code.handlers || {})[task.spec.id];
          if (handler) result = await handler(ctx, ops);
          else if (item.code && item.code.run) result = await item.code.run(task.spec.id, task.input, ops);
          else result = await steps.run(task.spec.steps || [], ctx, ops);
        }
        ops.check();
        if (produced.length && !dry) {
          var slots = clone(await depositsFor(name, store, ops));
          produced.forEach(function (row) {
            slots[row.slot] = (slots[row.slot] || []).filter(function (old) { return JSON.stringify(old.anchor) !== JSON.stringify(row.anchor); }).concat(row).slice(-40);
          });
          await setJSON(name, store.chat + '/slots.json', slots, ops); ops.check(); deposits.set(depositKey(name), slots);
        }
        if (!dry) completed.set(cacheKey, { fingerprint: fingerprint, produced: clone(produced), result: clone(result) });
        record.output = clone(result); record.produced = produced; record.status = 'done';
        if (produced.length && !dry) broadcast(name, task.spec.id, 'output', produced);
        return result;
      } catch (error) {
        failed = error; record.error = String(error.message || error); record.status = signal.aborted ? 'stopped' : 'failed';
        throw error;
      } finally {
        if (opts.parentSignal) opts.parentSignal.removeEventListener('abort', cancelParent);
        if (signal.aborted) record.status = task.reason || 'stopped';
        record.endedAt = Date.now();
        await deps.journal.end(journal, record.status);
        if (task.epoch === epoch && task.owner === key() && !destroyed) {
          var recent = [record].concat(history.get(name) || []).slice(0, settings().keepRuns);
          history.set(name, recent);
          // 记录本身使用新的守卫，已停止的步骤仍留下诊断，但不能把迟到的结果写进新聊天。
          // 运行记录是运行时自己的账：权限要问的话就不记这一条，不排进待批准、不拖住这个 Skill 的锁。
          var logOps = { check: function () { if (task.epoch !== epoch || task.owner !== key()) throw new Error('聊天已切换'); },
            confirm: function () { return Promise.resolve('deny'); } };
          try {
            await setJSON(name, store.run + '.json', record, logOps);
            var files = await io.list(name, store.chat + '/runs', { offset: 0, limit: 10000 });
            var older = files.items.filter(function (f) { return !f.dir && /\.json$/.test(f.name); }).sort(function (a,b) { return b.name.localeCompare(a.name, undefined, { numeric: true }); }).slice(settings().keepRuns);
            for (var f of older) await io.remove(name, store.chat + '/runs/' + f.name, logOps);
          } catch (error) { if (!failed) deps.env.console.warn('[ReaderIII] Skill 运行记录', error); }
          broadcast(name, task.spec.id, 'end', record);
        }
        void who;
      }
    }
    function ordered(rows) {
      var result = [], remaining = rows.slice().sort(function (a, b) { return (a.spec.order || 0) - (b.spec.order || 0); });
      while (remaining.length) {
        var index = remaining.findIndex(function (r) {
          return !(r.spec.after || []).some(function (id) { return remaining.some(function (x) { return x !== r && [x.name, x.name + '/' + x.spec.id, x.spec.id].includes(id); }); });
        });
        if (index < 0) throw new Error('hooks.after 循环依赖');
        result.push(remaining.splice(index, 1)[0]);
      }
      return result;
    }
    /* 被明确中止的正文不能在重开时被误作漏收。只保存该版本的短指纹。 */
    function rememberPartial(floor) {
      var chat = chatConfig(), starts = object(chat.replyStarts), changed = false;
      if (!Object.keys(starts).length || !Number.isInteger(floor)) return;
      var v = view();
      if (v.role(floor) !== 'assistant') return;
      var stamp = modules.replyStamp(key(), kit.rawChat()[floor], turns.anchorOf(v, floor));
      Object.keys(starts).forEach(function (name) {
        var start = starts[name];
        if (!modules.replyBoundaryMatches(start, key()) || !object(chat.enabled)[name]) return;
        if (!start.partial) start.partial = [];
        if (start.partial.includes(stamp)) return;
        start.partial.push(stamp);
        changed = true;
      });
      if (changed) kit.writeChatValue(CHAT, chat);
    }
    async function dispatch(on, detail) {
      var rows = hookMap.get(on);
      if (!rows || !rows.length || origin.has(key())) return;
      detail = Object.assign({ on: on, type: 'normal' }, detail);
      if (detail.dryRun || detail.auxiliary) return;
      if (detail.partial) {
        if (on === 'after_reply') rememberPartial(detail.floor);
        return;
      }
      // Skill 自己的模型请求在途时，宿主里冒出来的非正文生成（quiet 等）多半就是它：不再派发，免得自己触发自己。
      if (requests.has(key()) && !modules.isSkillStoryType(detail.type) && on !== 'event' && on !== 'manual') return;
      var info = chatView(detail), parallel = [], generation = epoch, chat = key();
      for (var r of ordered(rows)) {
        if (generation !== epoch || chat !== key()) break;
        var h = r.spec;
        if (!registered(r.name, h)) continue;
        if (!(h.types ? h.types.includes(detail.type) : modules.isSkillStoryType(detail.type) || on === 'greeting' && detail.type === 'first_message')) continue;
        if (on === 'event' && h.event !== detail.event || on === 'schedule' && (h.intervalMs || 0) !== (detail.intervalMs || 0)) continue;
        // `per` 决定 every 的计数口径。楼层型钩子按可见消息计数，round 只在一轮的首个 AI 回复上计数。
        var count = h.per === 'message' ? info.floor + 1 : info.trigger.round;
        if ((h.every || 1) > 1 && (!count || count % h.every)) continue;
        var markKey = key() + '/' + r.name + '/' + h.id, signature;
        if (on === 'after_reply' || on === 'schedule' && !detail.intervalMs) {
          signature = h.per === 'round' ? String(info.trigger.round) :
            JSON.stringify([info.anchor, modules.replyId(chat, kit.rawChat()[info.floor])]);
          // 同一回合后来的楼（群聊多角色连发）：还在去抖里等着的那一轮换成最新的触发楼层，整回合仍只跑一次。
          if (marks.get(markKey) === signature && !(h.per === 'round' && scheduler.sleeping(r.name, h.id))) continue;
          marks.set(markKey, signature);
        }
        var promise = run(r.name, h.id, detail.data, { auto: true, detail: detail }).catch((function (row, mark, signature) {
          return function (e) {
            if (destroyed || generation !== epoch || chat !== key()) return;
            if (signature !== undefined && marks.get(mark) === signature) marks.delete(mark);
            // 落盘前发现这一楼在运行途中被改写：这次作废，等改写的一方写完再按新内容排一次。
            if (e && e.name === 'StaleFloorError' && !destroyed) {
              if (e.noReplay) return;
              var again = setTimeout(function () {
                if (!destroyed && generation === epoch && chat === key() && registered(row.name, row.spec)) {
                  dispatch(on, Object.assign({}, detail, { floor: e.floor }));
                }
              }, Math.max(300, row.spec.debounceMs || 0));
              if (again && again.unref) again.unref();
              return;
            }
            deps.env.console.warn('[ReaderIII] Skill ' + on, e);
          };
        })(r, markKey, signature));
        if (h.mode === 'background') continue;
        if (h.parallel) parallel.push(promise); else await promise;
      }
      await Promise.all(parallel);
    }
    function releaseLast(task) {
      var cached = completed.get(task.key);
      if (!cached) return;
      var id = depositKey(task.name), saved = deposits.get(id) || {}, v = chatView(Object.assign({}, task.opts.detail, { on: task.spec.on }));
      cached.produced.forEach(function (row) { saved[row.slot] = (saved[row.slot] || []).concat(Object.assign({}, row, { anchor: v.anchor })).slice(-40); });
      deposits.set(id, saved);
    }
    scheduler = modules.createSkillScheduler({ jobs: deps.jobs, settings: settings, owner: key, epoch: function () { return epoch; },
      open: deps.open, abortGeneration: abortGeneration, releaseLast: releaseLast, prepare: prepare,
      onFail: function (name, id) { saveSettings({ hookPauses: setFlag(settings().hookPauses, name + '/' + id, true) }); },
      wake: function (task) { var impl = codeHook(task.name, task.spec.id); return !impl || !impl.idle || impl.idle() === true; },
      quiet: function (task) { var impl = codeHook(task.name, task.spec.id); return !!(impl && impl.ownJob); }
    }, execute);
    /*
     * 代码型钩子由运行时调度：rearm 里的宿主事件（总线订阅）与包自己的状态变化都走 arm（去抖、合并、排队、并发上限、暂停、运行记录、
     * 失败计数）；hold 里的事件撤掉还没开跑的那一次。暂停全部、暂停这个 Skill、这个钩子因连续失败停着时一概不排。
     */
    function arm(name, id, delay) {
      var item = packages && packages.get(name), cfg = settings(), impl = codeHook(name, id) || {};
      if (destroyed || !scheduler || !item || item.error || !codeHook(name, id) && item.code && item.code.hostManaged) return null;
      if (cfg.paused || object(cfg.pauses)[name] || object(cfg.hookPauses)[name + '/' + id]) return null;
      var spec = (item.manifest.hooks || []).find(function (hook) { return hook.id === id; });
      if (!spec) return null;
      return scheduler.submit(name, spec, null, { auto: true, delay: delay != null ? delay : impl.debounceMs, detail: { on: spec.on, type: 'normal' } })
        .catch(function (error) { if (!(error && Number.isInteger(error.streak))) deps.env.console.warn('[ReaderIII] Skill ' + name + '/' + id, error); });
    }
    function hold(name, id) {
      if (scheduler) scheduler.cancelWhere(function (task) { return task.name === name && task.spec.id === id && !task.started; }, 'held');
    }
    /*
     * 代码型包的槽位：由运行时登记进正文提示词的槽位表，键名原样（导演就是 'director'，id、uid、默认位置都不变）。
     * 返回登记在哪个提示词模块上（没登记上是 null）；提示词模块换了，下一次核对时重登。
     */
    function ensureCodeSlot(key) {
      var row = codeSlots.get(key), prompt = null;
      if (!row || destroyed) return null;
      try { prompt = deps.prompt(); } catch (_) { prompt = null; }
      if (!prompt || typeof prompt.registerSlot !== 'function' || prompt === row.owner) return row.owner || null;
      try { if (prompt.registerSlot(key, row.provider)) row.owner = prompt; } catch (error) { deps.env.console.warn('[ReaderIII] 槽位登记失败 ' + key, error); }
      return row.owner || null;
    }
    function control(name) {
      var row = controls.get(name);
      if (row) return row.api;
      row = { handlers: Object.create(null) };
      row.api = {
        /* impl: { run(ctx, ops), ready(), idle(), resume(), debounceMs, ownJob } */
        handle: function (id, impl) { row.handlers[id] = impl; refresh(); },
        arm: function (id, delay) { return arm(name, id, delay); },
        hold: function (id) { hold(name, id); },
        resume: function (id) {
          var hooks = object(settings().hookPauses), full = name + '/' + id;
          if (hooks[full]) saveSettings({ hookPauses: setFlag(hooks, full, null) });
        },
        slot: function (key, provider) {
          var slot = codeSlots.get(key) || { owner: null };
          slot.provider = provider; codeSlots.set(key, slot);
          return ensureCodeSlot(key);
        },
        release: function (key) {
          var slot = codeSlots.get(key);
          codeSlots.delete(key);
          if (slot && slot.owner) { try { slot.owner.registerSlot(key, null); } catch (_) { /* 提示词模块已卸下 */ } }
        }
      };
      controls.set(name, row);
      return row.api;
    }
    function stopBlocking() { scheduler.cancelWhere(function (t) { return t.spec.mode === 'blocking'; }, 'stopped'); }
    async function changeChat() {
      epoch++;
      scheduler.cancelWhere(function () { return true; }, 'chat');
      waiting.forEach(function (w) { w.resolve('deny'); });
      marks.clear(); deposits.clear(); history.clear(); completed.clear(); claims.clear(); ownFloors.clear();
      resumeBoundaries(settings());
      refresh();
      await dispatch('chat_open', {});
    }
    async function reconcile(reason, floor) {
      if (!hookMap.size) return;
      var who = owner(), v = view(), chat = chatConfig(), starts = object(chat.replyStarts), changed = false;
      Object.keys(starts).forEach(function (name) {
        if (!object(chat.enabled)[name]) return;
        var next = modules.moveReplyBoundary(starts[name], who.key, kit.rawChat(), v, reason, floor);
        if (next) { starts[name] = next; changed = true; }
      });
      if (changed) {
        await kit.writeChatValue(CHAT, chat);
        if (key() !== who.key) return;
      }
      for (var item of packages.list()) {
        if (!item.manifest.anchors || !effective(item).enabled || item.error) continue;
        var policy = item.manifest.anchors.orphan || item.manifest.anchors;
        if (policy === 'keep') continue;
        var path = paths(item.name, who).chat + '/ledger.json';
        var ledger = await json(item.name, path, []);
        if (key() !== who.key) return;
        var orphaned = ledger.filter(function (row) {
          return !(row.anchors || [row.anchor || row]).every(function (anchor) { return turns.snapshotMatches(anchor, v, Infinity); });
        });
        /*
         * 台账是「来源楼层 → 产出」的索引：一个 segment 落了空、要被丢掉，它的来源楼层也一并退回「未处理」，
         * 否则没受影响的那几楼（比如被删楼层之前的）明明内容已经不在任何段落里，却永远不会再被处理。
         */
        var released = [];
        orphaned.forEach(function (row) { if (row.kind === 'segment') released = released.concat(row.anchors || []); });
        ledger.forEach(function (row) {
          if (row.kind !== 'mark' || orphaned.includes(row)) return;
          if (released.some(function (a) { return a.floor === row.floor && a.contentHash === row.contentHash && a.tailHash === row.tailHash; })) orphaned.push(row);
        });
        if (!orphaned.length) continue;
        var valid = ledger.filter(function (row) { return !orphaned.includes(row); });
        var journal = deps.journal.begin({ title: item.name + ' · ' + reason, chat: kit.chatKey() });
        var ops = { journalRun: journal, ownWrite: originGuard, check: function () { if (key() !== who.key) throw new Error('聊天已切换'); } };
        try {
        for (var row of orphaned) {
          if (row.kind === 'segment' && row.path && !valid.some(function (r) { return r.path === row.path && r.segmentId === row.segmentId; })) {
            var raw = await io.read(item.name, row.path, ops);
            if (!raw) continue;
            var kept = raw.split(/\r?\n/).filter(Boolean).filter(function (line) {
              var segment = JSON.parse(line);
              return segment.id !== row.segmentId || JSON.stringify(segment.anchors) !== JSON.stringify(row.anchors);
            });
            var next = kept.length ? kept.join('\n') + '\n' : '';
            if (raw !== next) await io.write(item.name, row.path, next, ops);
          } else if (row.kind === 'state' && row.path) {
            var statePath = paths(item.name, who)[item.manifest.scope || 'chat'] + '/state.json';
            var state = await json(item.name, statePath, {}, ops), keys = row.path.split('.').map(modules.skillExpr.key);
            var leaf = keys.pop(), node = keys.reduce(function (obj, k) { return obj && Object.hasOwn(obj,k) ? obj[k] : null; }, state);
            if (!node || JSON.stringify(node[leaf]) !== JSON.stringify(row.value)) continue;
            var fallback = valid.slice().reverse().find(function (r) { return r.kind === 'state' && r.path === row.path; });
            if (fallback) node[leaf] = fallback.value; else delete node[leaf];
            await setJSON(item.name, statePath, state, ops);
          }
        }
        await setJSON(item.name, path, valid, ops);
        } finally { await deps.journal.end(journal); }
        if (policy === 'recompute') { marks.clear(); await dispatch('after_reply', { event: reason }); }
      }
    }
    bus = modules.createSkillEvents(deps, { dispatch: dispatch, hasHook: hasHook, ownEvent: ownEvent,
      stopBlocking: stopBlocking, changeChat: changeChat, reconcile: reconcile, arm: arm, hold: hold });
    function start() {
      if (!ready) ready = packages.scan().finally(function () { loadingPackages = false; resumeBoundaries(settings()); refresh(); }).then(function () { return dispatch('chat_open', {}); });
      return ready;
    }
    /* 代码型包可以自带数据视图（可以只给公开投影）。 */
    async function data(name) {
      var item = requireItem(name);
      if (item.code && typeof item.code.data === 'function') return item.code.data();
      return packages.tree(paths(name, owner()).chat, name);
    }
    /* 夜梦助手（或别的工具调用）写了 ws:/skills/<名>/ 下的文件：立刻重载那个包，把校验结果作为数据交回工具结果。 */
    async function report(list, options) {
      var names = Array.from(new Set((list || []).map(function (path) {
        var m = /^ws:\/skills\/([a-z0-9][a-z0-9-]{1,47})(?:\/|$)/.exec(String(path || '').split('#')[0]);
        return m && m[1];
      }).filter(Boolean)));
      var rows = [];
      for (var name of names) {
        var item = await packages.reload(name);
        if (item) rows.push({ skill: name, ok: !item.error, errors: item.errors || [] });
      }
      var text = rows.length ? modules.promptText('prompt.skill.report') + '\n' + JSON.stringify(rows) : '';
      return options && options.structured ? { text: text, rows: rows } : text;
    }
    /* 声明的权限逐条按现有规则判一遍（不加限制，只报告「现在会放行 / 会问 / 会拒」）。 */
    function preflight(name) {
      var item = requireItem(name), agentPermissions = deps.agent.permissions;
      return (item.manifest.permissions || []).map(function (row) {
        var request = { skill: name, effect: row.effect || 'write', scope: row.scope || (row.path ? deps.vfs.scope(row.path, row.effect === 'read' ? 'read' : 'write') : 'tavern'),
          path: row.path || '', tool: row.tool || '' };
        var decision = agentPermissions.evaluate(request);
        return { permission: row, decision: decision.decision, reason: decision.reason || '' };
      });
    }
    /* 「一键生成免问规则」：给声明里每一条生成只对这个 Skill 生效的 allow 规则。deny 规则照旧优先。 */
    function allowDeclared(name) {
      var item = requireItem(name), rules = (deps.agent.getSettings().rules || []).slice(), added = 0;
      (item.manifest.permissions || []).forEach(function (row) {
        var pattern = row.path || row.tool;
        if (!pattern) return;
        var action = row.effect === 'read' ? 'read' : 'write';
        if (rules.some(function (rule) { return rule.skill === name && rule.pattern === pattern && rule.action === action && rule.effect === 'allow'; })) return;
        rules.unshift({ skill: name, effect: 'allow', action: action, pattern: pattern }); added++;
      });
      if (added) deps.agent.saveSettings({ rules: rules });
      return added;
    }
    async function runs(name) {
      var item = requireItem(name);
      var store = paths(name, owner()), files = await packages.tree(store.chat + '/runs', name);
      var stored = Object.values(files).map(function (file) { return JSON.parse(file); }).sort(function (a,b) { return b.startedAt - a.startedAt; });
      // 代码型包（导演）另有自己挂的任务牌，接在运行时的运行记录后面。
      return item.code && item.code.runs ? stored.concat(item.code.runs()) : stored;
    }
    async function clearData(name) {
      var own = requireItem(name);
      if (own.code && typeof own.code.clearData === 'function') { scheduler.cancelWhere(function (task) { return task.name === name; }, 'cleared'); await own.code.clearData(); history.delete(name); tell('change', { name: name }); return; }
      var who = owner(), base = paths(name, who).chat;
      scheduler.cancelWhere(function (task) { return task.name === name; }, 'cleared');
      var contents = await data(name);
      for (var file of Object.keys(contents)) { if (who.key !== key()) throw new Error('聊天已切换'); await io.remove(name, base + '/' + file); }
      claims.delete(base); deposits.delete(depositKey(name)); history.delete(name); marks.clear(); completed.clear(); tell('change', { name: name });
    }
    return { start: start, ready: start, list: packages.list, get: packages.get, register: packages.register, validate: packages.validate,
      install: async function (input, opts) {
        if (typeof input === 'string') input = JSON.parse(input);
        var name = opts && opts.name || (packages.validate(input).manifest || {}).name;
        if (!name) throw new Error('无效包 ' + JSON.stringify(packages.validate(input).errors));
        // 文件提交前关掉旧入口，导入与更新正在编辑的同一包各有独立语义。
        if (!opts || !opts.editing) {
          var cfg = settings(), cards = Object.assign({}, cfg.cards), chat = chatConfig();
          Object.keys(cards).forEach(function (k) { cards[k] = setFlag(cards[k], name, null); });
          if (packages.get(name) && !(opts && opts.overwrite)) throw new Error('Skill 已存在 ' + name);
          if (!packages.validate(input).ok) throw new Error(JSON.stringify(packages.validate(input).errors));
          saveSettings({ enabled: setFlag(cfg.enabled, name, false), cards: cards });
          if (chat.enabled && name in chat.enabled) { chat.enabled = setFlag(chat.enabled, name, null); await kit.writeChatValue(CHAT, chat); }
        }
        return packages.install(input, opts);
      }, export: packages.export, remove: packages.remove, status: status, runs: runs, data: data, clearData: clearData,
      getSettings: settings, saveSettings: saveSettings, configure: configure, enable: enable, pause: pause, run: run,
      /* 这个包在当前聊天的存储目录（root / global / card / chat / run）；前端宿主按清单的 scope 读 state.json。 */
      storage: function (name) { return paths(name, owner()); },
      report: report, preflight: preflight, allowDeclared: allowDeclared,
      approvals: { list: function () { return Array.from(waiting.values()).filter(function (w) { return w.owner === key(); }).map(function (w) { return Object.assign({}, w.detail, { id: w.id, skill: w.skill, detail: w.detail }); }); },
        approve: approve, reject: function (id) { var w = waiting.get(id); if (!w || w.owner !== key()) return false; w.resolve('deny'); return true; } },
      feedback: function (id, text) { var t = scheduler.live().find(function (t) { return t.id === id || t.job.id === id || t.name === id; }); if (t) { t.inbox.push(String(text)); if (t.requestController) t.requestController.abort(); } return !!t; },
      on: on, onHost: bus.onHost, hasHook: hasHook, dispatch: dispatch, refresh: refresh, control: control,
      dispose: function () {
        destroyed = true; epoch++; scheduler.dispose(); bus.dispose(); packages.dispose();
        waiting.forEach(function (w) { w.resolve('deny'); });
        appliedSlots.forEach(function (s, k) { if (s.prompt) s.prompt.registerSlot(k, null); });
        codeSlots.forEach(function (s, k) { if (s.owner) { try { s.owner.registerSlot(k, null); } catch (_) { /* 已卸下 */ } } }); codeSlots.clear();
        packages.list().forEach(function (item) { turns.setMarkers(item.name, []); });
        timers.forEach(clearTimeout); watch.forEach(function (off) { off(); }); listeners.clear();
      }
    };
  }
  modules.createSkillRuntime = createSkillRuntime;
})(typeof globalThis !== 'undefined' ? globalThis : window);
