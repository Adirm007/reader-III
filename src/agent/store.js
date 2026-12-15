(function (root) {
  'use strict';

  /*
   * 本地存储与运行日志。
   *
   * createStore  IndexedDB 的最小封装（键值形式）；没有 IndexedDB 时退回内存，功能不变、只是不持久。
   * createJournal 每轮运行的记录 + 写入前镜像。撤销 = 把镜像按相反顺序写回去；
   *               写回前比对「当时写完的内容」与「现在的内容」的哈希，被别处改过就算冲突，不强行覆盖。
   *
   * 大数据都放这里，不进聊天文件，也不进 settings.json。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var DB_NAME = 'reader_iii_agent_v1';
  var STORES = ['runs', 'changes', 'files', 'kv'];
  var KEEP_RUNS = 30;
  var MAX_IMAGE = 4 * 1024 * 1024;

  function createStore(env, name) {
    var memory = {};
    var opening = null;
    var broken = false;
    STORES.forEach(function (store) { memory[store] = new Map(); });

    function open() {
      if (broken) return Promise.resolve(null);
      if (opening) return opening;
      opening = new Promise(function (resolve) {
        var factory = null;
        try { factory = env && env.host && env.host.indexedDB; } catch (error) { factory = null; }
        if (!factory) { broken = true; resolve(null); return; }
        var request;
        try { request = factory.open(name || DB_NAME, 1); } catch (error) { broken = true; resolve(null); return; }
        request.onupgradeneeded = function () {
          STORES.forEach(function (store) { if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store); });
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = request.onblocked = function () { broken = true; resolve(null); };
      });
      return opening;
    }

    /* 以 prefix 开头的字符串键的范围；宿主没有 IDBKeyRange 时返回 null（调用方退回全量再筛）。 */
    function prefixRange(prefix) {
      if (!prefix) return null;
      var Range = null;
      try { Range = env && env.host && env.host.IDBKeyRange || root.IDBKeyRange || null; } catch (error) { Range = null; }
      if (!Range || typeof Range.bound !== 'function') return null;
      try { return Range.bound(prefix, prefix + '￿'); } catch (error) { return null; }
    }
    function startsWith(key, prefix) { return !prefix || String(key).indexOf(prefix) === 0; }

    function run(store, mode, work) {
      return open().then(function (db) {
        if (!db) return work(null, memory[store]);
        return new Promise(function (resolve, reject) {
          var tx, result;
          try { tx = db.transaction(store, mode); } catch (error) { reject(error); return; }
          var request = work(tx.objectStore(store), null);
          if (request) request.onsuccess = function () { result = request.result; };
          tx.oncomplete = function () { resolve(result); };
          tx.onerror = tx.onabort = function () { reject(tx.error || new Error('本地存储写入失败')); };
        });
      });
    }

    return {
      /* 对话目录和正文一起提交。先在同一事务内读取目录，供多个标签页比较修订号。 */
      update: async function (store, key, work) {
        var db = await open();
        if (!db) {
          var map = memory[store], writes = [], deletes = [];
          var value = work(modules.clone(map.get(key)), {
            put: function (k, v) { writes.push([k, v]); }, del: function (k) { deletes.push(k); }
          });
          writes.forEach(function (pair) { map.set(pair[0], pair[1]); });
          deletes.forEach(function (k) { map.delete(k); });
          return value;
        }
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(store, 'readwrite'), os = tx.objectStore(store);
          var read = os.get(key), answer, failed;
          read.onsuccess = function () {
            try { answer = work(read.result, { put: function (k, v) { os.put(v, k); }, del: function (k) { os.delete(k); } }); }
            catch (error) { failed = error; tx.abort(); }
          };
          tx.oncomplete = function () { resolve(answer); };
          tx.onerror = tx.onabort = function () { reject(failed || tx.error || new Error('保存助手对话失败')); };
        });
      },
      get: function (store, key) { return run(store, 'readonly', function (os, map) { return os ? os.get(key) : map.get(key); }); },
      put: function (store, key, value) { return run(store, 'readwrite', function (os, map) { if (os) return os.put(value, key); map.set(key, value); }); },
      del: function (store, key) { return run(store, 'readwrite', function (os, map) { if (os) return os.delete(key); map.delete(key); }); },
      /* prefix：只要以它开头的键（工作区列一个目录、取一轮运行的镜像时，不必把整张表搬出来）。 */
      keys: function (store, prefix) {
        var range = prefixRange(prefix);
        return run(store, 'readonly', function (os, map) { return os ? (range ? os.getAllKeys(range) : os.getAllKeys()) : Array.from(map.keys()); })
          .then(function (keys) { return prefix ? (keys || []).filter(function (key) { return startsWith(key, prefix); }) : keys; });
      },
      all: function (store, prefix) {
        if (!prefix) return run(store, 'readonly', function (os, map) { return os ? os.getAll() : Array.from(map.values()); });
        var range = prefixRange(prefix);
        return open().then(function (db) {
          if (!db) return Array.from(memory[store].entries()).filter(function (pair) { return startsWith(pair[0], prefix); }).map(function (pair) { return pair[1]; });
          if (range) return run(store, 'readonly', function (os) { return os.getAll(range); });
          /* 没有键范围：先取键再逐条取值，免得把无关的大镜像都读进来。 */
          return run(store, 'readonly', function (os) { return os.getAllKeys(); }).then(function (keys) {
            return Promise.all((keys || []).filter(function (key) { return startsWith(key, prefix); }).map(function (key) {
              return run(store, 'readonly', function (os) { return os.get(key); });
            }));
          });
        });
      },
      persistent: function () { return open().then(function (db) { return !!db; }); }
    };
  }

  function createJournal(store) {
    var sequence = 0;

    function begin(info) {
      var now = Date.now();
      var run = {
        id: now.toString(36) + '-' + (++sequence).toString(36) + Math.random().toString(36).slice(2, 6),
        chat: String(info && info.chat || ''), title: String(info && info.title || '').slice(0, 120),
        startedAt: now, endedAt: 0, status: 'running', changes: 0, notes: [], seen: {}
      };
      return run;
    }

    function persist(run) {
      var record = { id: run.id, chat: run.chat, title: run.title, startedAt: run.startedAt, endedAt: run.endedAt, status: run.status, changes: run.changes, notes: run.notes.slice(0, 40), undone: run.undone === true };
      return store.put('runs', run.id, record);
    }

    /* 写入前调用：同一轮里同一路径只留第一份镜像，撤销回到这一轮开始前的样子。 */
    async function capture(run, path, before, uid) {
      if (!run || run.seen[path]) return;
      var index = run.changes;
      run.seen[path] = run.id + ':' + String(index).padStart(4, '0');
      run.changes += 1;
      var tooLarge = typeof before === 'string' && before.length > MAX_IMAGE;
      await store.put('changes', run.seen[path], {
        runId: run.id, seq: index, path: path, existed: before !== null && before !== undefined,
        before: tooLarge ? null : before, tooLarge: tooLarge, uid: uid, afterHash: null, at: Date.now()
      });
      if (index === 0) await persist(run);
    }

    /* 写入后调用：记下写完的内容哈希，撤销时用来判断有没有被别处改过。 */
    async function settle(run, path, after, unchanged) {
      if (!run || !run.seen[path]) return;
      var record = await store.get('changes', run.seen[path]);
      if (!record) return;
      /* 宿主静默忽略了这次操作。只撤掉刚为它新增的尾记录，保留同一路径此前已完成的修改。 */
      if (unchanged && record.afterHash === null && record.seq === run.changes - 1 && !record.tooLarge && record.before === (after == null ? null : after)) {
        await store.del('changes', run.seen[path]);
        delete run.seen[path];
        run.changes -= 1;
        if (!run.changes) await store.del('runs', run.id);
        else await persist(run);
        return;
      }
      if (run.watchPath === path) {
        run.lastWrite = after;
        /* 小型窗口布局保留写后值，跨刷新后仍可逐字段比较。正文只存哈希。 */
        if (run.tracking) record.layout = typeof after === 'string' && after.length <= MAX_IMAGE ? after : null;
      }
      record.afterHash = after === null || after === undefined ? '' : modules.hashText(after);
      if (run.tracking) run.lastReceipt = { path: path, hash: record.afterHash };
      await store.put('changes', run.seen[path], record);
    }

    function note(run, text) {
      if (run && run.notes.length < 40) run.notes.push(String(text).slice(0, 200));
    }

    async function end(run, status) {
      if (!run) return;
      run.status = status || 'done';
      run.endedAt = Date.now();
      if (run.changes || run.notes.length) { await persist(run); await prune(); }
    }

    async function list(limit, chat) {
      var runs = (await store.all('runs')) || [];
      if (chat !== undefined) runs = runs.filter(function (run) { return run.chat === chat; });
      runs.sort(function (left, right) { return right.startedAt - left.startedAt; });
      return runs.slice(0, limit || KEEP_RUNS);
    }

    function change(run, path) {
      var key = run && run.seen[path];
      return key ? store.get('changes', key) : null;
    }

    /* 只用于已逐字段核对的外部修改。撤销也应保留这些字段。 */
    async function rebase(run, path, before, current) {
      var row = await change(run, path);
      if (!row || row.tooLarge || before.length > MAX_IMAGE || row.afterHash !== modules.hashText(run.lastWrite)) return false;
      await store.put('changes', run.seen[path], Object.assign({}, row, { before: before, afterHash: modules.hashText(current), layout: current }));
      run.lastWrite = current;
      return true;
    }

    async function changes(runId) {
      var rows = (await store.all('changes', runId + ':')) || [];
      return rows.filter(function (row) { return row && row.runId === runId; }).sort(function (left, right) { return left.seq - right.seq; });
    }

    /* 仅续接同一聊天的中断任务。复用首份写前镜像，让续做和原操作可以一起撤销。 */
    async function reopen(runId, chat, read, windowTask) {
      var row = await store.get('runs', runId);
      if (!row) return null;
      if (row.chat !== chat || row.undone || row.status === 'done') return { conflict: true };
      var list = await changes(runId);
      var run = Object.assign({}, row, { seen: {}, status: 'running', endedAt: 0, changes: list.length });
      for (var change of list) {
        var value = await read(change.path);
        if (change.tooLarge || !change.afterHash || value == null) return { conflict: true };
        var layout = windowTask && change.path === 'assistant:/ui.json';
        var last = layout && change.layout || value;
        if (modules.hashText(last) !== change.afterHash) return { conflict: true };
        run.seen[change.path] = runId + ':' + String(change.seq).padStart(4, '0');
        if (layout) run.lastWrite = last;
      }
      return run;
    }

    async function prune() {
      var runs = await list(1000);
      var drop = runs.slice(KEEP_RUNS);
      if (!drop.length) return;
      var keys = (await store.keys('changes')) || [];
      for (var index = 0; index < drop.length; index += 1) {
        var prefix = drop[index].id + ':';
        for (var k = 0; k < keys.length; k += 1) if (String(keys[k]).indexOf(prefix) === 0) await store.del('changes', keys[k]);
        await store.del('runs', drop[index].id);
      }
    }

    /*
     * io: { chat, read(path) → string|null, restore(path, before|null) }
     * 返回 { restored: [path], conflicts: [{path, reason}], notes: [不可自动撤销的操作] }
     */
    async function undo(runId, io, options) {
      var force = options && options.force === true;
      var record = await store.get('runs', runId);
      if (!record) throw new Error('找不到这轮改动的运行记录');
      if (io.chat !== undefined && record.chat !== io.chat) throw new Error('这轮改动属于另一个聊天，请回到原聊天撤销');
      var items = (await changes(runId)).reverse();
      var report = { restored: [], conflicts: [], notes: record && record.notes || [] };
      for (var index = 0; index < items.length; index += 1) {
        var item = items[index];
        try {
          if (item.tooLarge) { report.conflicts.push({ path: item.path, reason: '原内容太大，没有保存镜像' }); continue; }
          var current = await io.read(item.path);
          var currentHash = current === null || current === undefined ? '' : modules.hashText(current);
          if (!force && item.afterHash !== null && currentHash !== item.afterHash) {
            report.conflicts.push({ path: item.path, reason: '这之后内容又被改过' });
            continue;
          }
          await io.restore(item.path, item.existed ? item.before : null, item.uid == null ? undefined : { uid: item.uid, text: current });
          report.restored.push(item.path);
        } catch (error) {
          report.conflicts.push({ path: item.path, reason: String(error && error.message || error).slice(0, 160) });
        }
      }
      record.undone = items.length > 0 && report.conflicts.length === 0;
      await store.put('runs', runId, record);
      return report;
    }

    return { begin: begin, reopen: reopen, capture: capture, settle: settle, note: note, end: end, list: list, change: change, rebase: rebase, changes: changes, undo: undo };
  }

  /*
   * 只载入目录及当前线程正文。账号独享数据库，角色以 avatar + 酒馆聊天 ID 标识；
   * 未打开卡的对话归属为空。切换宿主聊天时同步使旧缓存失效。
   */
  function createThreadHistory(env, kit, storeFactory) {
    var databases = new Map(), state = null;
    var ephemeralAccount = null;
    var host = env.host || {};
    function id() {
      return host.crypto && host.crypto.randomUUID ? host.crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    }
    function account(ctx) {
      var prefs = ctx.extensionSettings;
      if (!prefs) return ephemeralAccount || (ephemeralAccount = id());
      var bag = prefs.reader_iii || (prefs.reader_iii = {});
      if (!bag.threadVault) {
        bag.threadVault = id();
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
      }
      return bag.threadVault;
    }
    function hostOwner(ctx) {
      var chat = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
      var group = ctx.groupId != null && ctx.groupId !== '';
      var card = ctx.characters && ctx.characters[ctx.characterId];
      var noCharacter = ctx.characterId == null || ctx.characterId === '' || String(ctx.characterId) === '-1';
      if (chat == null || chat === '' || (!group && noCharacter)) return { key: '', label: '无卡' };
      var owner = group ? 'group:' + ctx.groupId : 'card:' + (card && card.avatar || ctx.characterId);
      var name = group ? ((ctx.groups || []).find(function (item) { return String(item.id) === String(ctx.groupId); }) || {}).name || '群聊 ' + ctx.groupId : card && card.name || ctx.name2 || '角色卡';
      return { key: JSON.stringify([owner, String(chat)]), label: String(name) + ' / ' + chat };
    }
    function scope() {
      var ctx = kit.context() || {}, vault = account(ctx), owner = hostOwner(ctx);
      if (state && state.vault === vault && state.owner.key === owner.key) return state;
      if (!databases.has(vault)) databases.set(vault, (storeFactory || createStore)(env, 'reader_iii_threads_' + vault));
      state = { vault: vault, owner: owner, db: databases.get(vault), rows: [], active: null, data: null, loading: null, remembered: false };
      return state;
    }
    function same(s) {
      if (scope() !== s) throw new Error('聊天或账号已切换，请重试');
    }
    function fresh() { return { turns: [], extracted: 0 }; }
    function makeRow(owner, title, parent) {
      return { id: id(), owner: owner, title: title || '', parentId: parent || '', updated: Date.now(), revision: 0 };
    }
    function key(row) { return 'thread:' + row.id; }
    function mutate(s, change) {
      return s.db.update('kv', 'directory', function (raw, write) {
        same(s);
        var directory = raw || { rows: [], selected: {} };
        var answer = change(directory, write);
        write.put('directory', directory);
        return { directory: directory, value: answer };
      });
    }
    function choose(directory, owner, write) {
      var selected = directory.selected[owner.key];
      var row = directory.rows.find(function (item) { return item.id === selected && item.owner.key === owner.key; })
        || directory.rows.find(function (item) { return item.owner.key === owner.key; });
      if (!row) {
        row = makeRow(owner);
        directory.rows.unshift(row);
        write.put(key(row), fresh());
      }
      directory.selected[owner.key] = row.id;
      return row;
    }
    async function install(s, result, data) {
      var row = result.value;
      var body = data || await s.db.get('kv', key(row));
      same(s);
      if (!body) throw new Error('找不到这条对话，可能已被其他标签页删除');
      s.active = row;
      s.data = body;
      s.rows = result.directory.rows;
      return row.id;
    }
    async function load(s) {
      var result = await mutate(s, function (directory, write) { return choose(directory, s.owner, write); });
      await install(s, result);
      s.remembered = await s.db.persistent();
    }
    function ready() {
      var s = scope();
      if (!s.loading) s.loading = load(s).catch(function (error) { s.loading = null; throw error; });
      return s.loading;
    }
    function currentId() { var row = scope().active; return row ? row.id : ''; }
    function canRun() { var s = scope(); return !!s.active && s.active.owner.key === s.owner.key; }
    function isUnbound() { var row = scope().active; return !row || !row.owner.key; }
    function read() {
      var s = scope();
      return Object.assign({}, modules.clone(s.data || fresh()), { threadId: currentId(), revision: s.active ? s.active.revision : 0 });
    }
    async function write(next) {
      var s = scope(), expectedId = next.threadId || currentId();
      await ready();
      same(s);
      var row = s.active, revision = next.revision == null ? row.revision : next.revision;
      if ((expectedId && expectedId !== row.id) || !canRun()) throw new Error('对话已切换，请重新操作');
      var data = { turns: modules.clone(next.turns), extracted: Number(next.extracted) || 0 };
      if (next.checkpoint && next.checkpoint.text) data.checkpoint = modules.clone(next.checkpoint);
      var result = await mutate(s, function (directory, writer) {
        var live = directory.rows.find(function (item) { return item.id === row.id; });
        if (!live || live.revision !== revision) {
          var conflict = new Error('对话已被其他操作修改，请重新打开对话');
          conflict.code = 'thread_conflict';
          throw conflict;
        }
        var first = data.turns.find(function (turn) { return turn.role === 'user'; });
        if (!live.title && first) live.title = first.text.trim().slice(0, 40);
        live.updated = Date.now();
        live.revision++;
        writer.put(key(live), data);
        return live;
      });
      same(s);
      if (currentId() === row.id) await install(s, result, data);
      return true;
    }
    /*
     * 读-改-写合成一个排队动作（助手追加消息、存工作摘要用）：前面排着的写入都落定后才读，
     * 不会拿着旧版本去撞别处刚写下的内容（例如记忆整理推进的游标）。别的标签页改过这条对话时
     * （版本对不上），重新载入一次再改；对话被删了或已经换成别的，就照原样报错。
     * mutator 直接改传进来的副本，返回 false 表示不用写。
     */
    async function update(mutator) {
      var s = scope();
      await ready(); same(s);
      var expectedId = currentId();
      for (var attempt = 0; ; attempt += 1) {
        var data = read();
        if (mutator(data) === false) return true;
        try {
          return await write(data);
        } catch (error) {
          if (attempt || !error || error.code !== 'thread_conflict') throw error;
          var result = await mutate(s, function (directory) {
            var live = directory.rows.find(function (item) { return item.id === expectedId; });
            if (!live) throw error;
            return live;
          });
          await install(s, result);
          if (currentId() !== expectedId || !canRun()) throw error;
        }
      }
    }
    async function create(options) {
      var s = scope();
      await ready(); same(s);
      var opts = options || {}, data = fresh(), owner = s.owner;
      if (opts.fromId) {
        if (currentId() !== opts.fromId || !canRun()) throw new Error('交接来源已切换，请重试');
        data.checkpoint = { text: opts.summary, throughId: '', task: String(opts.input || '') };
        /* 交接前用户说过的话（原文，助手已按条数和字数截好）：新对话的模型照原文看，不只看摘要。 */
        if (Array.isArray(opts.users) && opts.users.length) data.checkpoint.users = opts.users.map(String);
      }
      var title = opts.fromId ? '交接 · ' + String(opts.input || s.active.title || '继续任务').slice(0, 35) : '';
      var row = makeRow(owner, title, opts.fromId);
      var parentData = opts.fromId ? modules.clone(s.data) : null;
      /* 助手开工时已经把这句存进原对话的（inputId），不再补第二遍。 */
      var recorded = parentData && opts.inputId && parentData.turns.some(function (turn) { return turn.id === opts.inputId; });
      if (parentData && opts.input && !recorded) parentData.turns.push({ id: id(), role: 'user', text: String(opts.input), at: Date.now() });
      var result = await mutate(s, function (directory, writer) {
        if (opts.fromId) {
          var parent = directory.rows.find(function (item) { return item.id === opts.fromId; });
          if (!parent || parent.revision !== s.active.revision) throw new Error('交接来源已经变更');
          parent.nextId = row.id;
          parent.updated = row.updated;
          parent.revision++;
          if (!parent.title && opts.input) parent.title = String(opts.input).slice(0, 40);
          writer.put(key(parent), parentData);
        }
        directory.rows.unshift(row);
        directory.selected[owner.key] = row.id;
        writer.put(key(row), data);
        return row;
      });
      return install(s, result, data);
    }
    async function select(threadId) {
      var s = scope();
      await ready(); same(s);
      var result = await mutate(s, function (directory) {
        var row = directory.rows.find(function (item) { return item.id === threadId; });
        if (!row) throw new Error('找不到这条对话');
        if (row.owner.key === s.owner.key) directory.selected[s.owner.key] = row.id;
        return row;
      });
      return install(s, result);
    }
    async function refresh() {
      var s = scope();
      if (!s.active) return ready();
      var result = await mutate(s, function (directory, writer) {
        return directory.rows.find(function (item) { return item.id === s.active.id; }) || choose(directory, s.owner, writer);
      });
      return install(s, result);
    }
    async function remove(threadId) {
      var s = scope();
      await ready(); same(s);
      var result = await mutate(s, function (directory, writer) {
        var index = directory.rows.findIndex(function (item) { return item.id === threadId; });
        if (index >= 0) {
          var row = directory.rows.splice(index, 1)[0];
          writer.del(key(row));
          if (directory.selected[row.owner.key] === row.id) delete directory.selected[row.owner.key];
        }
        var active = directory.rows.find(function (item) { return item.id === s.active.id; });
        return active || choose(directory, s.owner, writer);
      });
      try { await work.drop(threadId, null); } catch (error) { /* 工作记录删不掉只占点空间，对话本身已删除 */ }
      return install(s, result);
    }
    /*
     * 每轮运行的工作记录：模型发出的工具调用、工具结果、随这句话附上的附注，照发给模型时的样子按「对话 + 用户那句话」单独存，
     * 键是 work:<对话 ID>:<用户消息 ID>。不放进对话正文：读历史、刷新面板都要复制正文，工具结果动辄几 MB。
     * 下一轮原样带给模型（断点续接；前缀一字不变，上游的提示缓存才接得上）。被摘要盖住、重新发送作废、对话删除时一起删。
     * 账号下所有聊天共用一个库，对话 ID 全局唯一：跑到一半切走聊天，照样写回原对话。
     */
    function workPrefix(threadId) { return 'work:' + threadId + ':'; }
    var work = {
      load: async function (threadId) {
        var rows = threadId ? await scope().db.all('kv', workPrefix(threadId)) : [];
        var map = Object.create(null);
        (rows || []).forEach(function (row) {
          if (row && typeof row.turn === 'string' && Array.isArray(row.messages)) map[row.turn] = row;
        });
        return map;
      },
      save: async function (threadId, record) {
        if (!threadId || !record || typeof record.turn !== 'string' || !record.turn) return false;
        await scope().db.put('kv', workPrefix(threadId) + record.turn, record);
        return true;
      },
      /* turnIds 为 null 时删掉这条对话的全部工作记录。 */
      drop: async function (threadId, turnIds) {
        if (!threadId) return;
        var db = scope().db;
        var keys = Array.isArray(turnIds) ? turnIds.filter(Boolean).map(function (id) { return workPrefix(threadId) + id; })
          : await db.keys('kv', workPrefix(threadId));
        await Promise.all((keys || []).map(function (item) { return db.del('kv', item); }));
      }
    };
    /* IndexedDB 的目录事务和正文读取之间可插入别的操作。排队到缓存安装完毕，
       避免旧刷新最后返回，盖过较新的选择或已写入的消息。 */
    function queued(action) {
      return function (value) {
        var s = scope();
        var run = (s.pending || Promise.resolve()).then(function () { same(s); return action(value); });
        s.pending = run.catch(function () {});
        return run;
      };
    }
    function whenReady() {
      var s = scope();
      return s.pending ? s.pending.then(function () { same(s); return ready(); }) : ready();
    }
    var newThread = queued(create);
    return {
      ready: whenReady, refresh: queued(refresh), read: read, write: queued(write), update: queued(update), turnId: id, currentId: currentId, canRun: canRun, isUnbound: isUnbound,
      checkpoint: function () { var data = scope().data; return data && modules.clone(data.checkpoint); },
      list: function () { return modules.clone(scope().rows).sort(function (a, b) { return b.updated - a.updated; }); },
      persistent: function () { return scope().remembered; },
      create: newThread, select: queued(select), remove: queued(remove), handoff: newThread, work: work
    };
  }

  modules.createThreadHistory = createThreadHistory;
  modules.createStore = createStore;
  modules.createJournal = createJournal;
})(typeof globalThis !== 'undefined' ? globalThis : window);
