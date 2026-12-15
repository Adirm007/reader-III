(function (root) {
  'use strict';

  /*
   * 资源挂载（VFS）：酒馆里的东西统一成「路径 → 文本」。
   *
   *   路径  <挂载名>:/<段>/<段>…[#/JSON/指针]
   *   名字里的 / # % 写成 %2F %23 %25（ls 给出的名字已经转好，照抄即可）。
   *
   * 挂载点（provider）接口，除 id 外都可省略：
   *   { id, title, hint, readonly,
   *     scope(segs, action) → 'workspace' | 'chat' | 'card' | 'tavern' | 'external' | 'device',
   *     list(segs, { offset, limit }) → { items: [{ name, dir, size, note }], total },
   *     read(segs) → string | null（不存在）,
   *     write(segs, text), remove(segs),
   *     verification(segs) → 'json'（结构相等）| 'patch'（只核对提交的字段）| 'text'（默认，原文相等）,
   *     bulk(segs) → [{ path, text }]   检索用的快速通道，省略时按 list / read 递归,
   *     grep(segs, pattern, { flags, context, limit, signal }) → { hits, total, files, scanned } | null
   *                                     整个检索交给挂载点自己做（设备上的目录在伴侣那边检索，不把文件一个个搬过来）；返回 null 时走默认办法 }
   *
   * 写入一律经过这里：先留写入前镜像（撤销用），再交给挂载点。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  function enc(name) { return String(name).replace(/%/g, '%25').replace(/\//g, '%2F').replace(/#/g, '%23'); }
  function dec(name) { try { return decodeURIComponent(name); } catch (error) { return name; } }

  function parsePath(input) {
    var raw = String(input == null ? '' : input).trim();
    var match = raw.match(/^([A-Za-z][\w-]*):\/?(.*)$/);
    if (!match) throw new Error('路径要写成「挂载名:/…」，例如 wb:/书名/条目名。用 ls 不带参数可以看到所有挂载点。');
    var rest = match[2], pointer = null;
    var hash = rest.indexOf('#/');
    if (hash < 0 && /#$/.test(rest)) hash = rest.length - 1;
    if (hash >= 0) { pointer = rest.slice(hash + 1); rest = rest.slice(0, hash); }
    var segs = rest.split('/').filter(function (part) { return part !== ''; }).map(dec);
    return { mount: match[1], segs: segs, pointer: pointer, canonical: match[1] + ':/' + segs.map(enc).join('/') + (pointer ? '#' + pointer : '') };
  }

  function pointerParts(pointer) {
    return String(pointer || '').split('/').slice(1).map(function (part) { return part.replace(/~1/g, '/').replace(/~0/g, '~'); });
  }

  function pointerGet(doc, pointer) {
    var parts = pointerParts(pointer), current = doc;
    for (var index = 0; index < parts.length; index += 1) {
      if (current === null || typeof current !== 'object' || !(parts[index] in current)) return { found: false };
      current = current[parts[index]];
    }
    return { found: true, value: current };
  }

  function pointerSet(doc, pointer, value, remove) {
    var parts = pointerParts(pointer);
    if (!parts.length) return value;
    var current = doc;
    for (var index = 0; index < parts.length - 1; index += 1) {
      var key = parts[index];
      if (/^(?:__proto__|constructor|prototype)$/.test(key)) throw new Error('路径里有不允许的键名');
      if (current[key] === null || typeof current[key] !== 'object') {
        if (remove) return doc;
        current[key] = /^\d+$/.test(parts[index + 1]) ? [] : {};
      }
      current = current[key];
    }
    var last = parts[parts.length - 1];
    if (/^(?:__proto__|constructor|prototype)$/.test(last)) throw new Error('路径里有不允许的键名');
    if (Array.isArray(current) && !/^(0|[1-9]\d*)$/.test(last)) throw new Error('数组使用从 0 开始的下标，追加一项可写入 /-');
    if (remove) { if (Array.isArray(current)) current.splice(Number(last), 1); else delete current[last]; }
    else current[last] = value;
    return doc;
  }

  function numbered(lines, start) {
    return lines.map(function (line, index) { return String(start + index).padStart(5, ' ') + '\t' + line; }).join('\n');
  }

  function sameValue(expected, actual, patch) {
    if (expected === actual) return true;
    if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object' || Array.isArray(expected) !== Array.isArray(actual)) return false;
    var keys = Object.keys(expected);
    return (patch || keys.length === Object.keys(actual).length) && keys.every(function (key) {
      return Object.prototype.hasOwnProperty.call(actual, key) && sameValue(expected[key], actual[key], false);
    });
  }

  /* 撤销记录保存实际结果，即使只写进了一部分也能恢复。验收另与目标内容核对。 */
  function matchesWrite(target, parsed, expected, actual) {
    if (expected === actual) return true;
    if (actual == null) return false;
    var mode = typeof target.verification === 'function' ? target.verification(parsed.segs) : 'text';
    if (!parsed.pointer && mode === 'text') return false;
    try {
      var want = JSON.parse(expected), got = JSON.parse(actual);
      if (parsed.pointer) {
        var left = pointerGet(want, parsed.pointer), right = pointerGet(got, parsed.pointer);
        return left.found && right.found && sameValue(left.value, right.value, false);
      }
      return sameValue(want, got, mode === 'patch');
    } catch (_) { return false; }
  }

  function mismatch(path, unchanged) {
    return Object.assign(new Error(path + ' 回读与目标不符，' + (unchanged ? '内容仍是原样' : '请按现状核对差异') + '。'), { code: 'verification_failed' });
  }

  function createVfs(deps) {
    var journal = deps && deps.journal;
    var mounts = new Map();
    var pauseAt = 0;
    var watchers = [];

    /* 写入、删除成功之后通知订阅者（知识库据此重新登记工作区里的知识）。订阅者出错不影响写入。 */
    function notify(parsed, removed) {
      if (!watchers.length) return;
      var event = { mount: parsed.mount, segs: parsed.segs.slice(), path: parsed.mount + ':/' + parsed.segs.map(enc).join('/'), removed: removed === true };
      watchers.slice().forEach(function (listener) { try { listener(event); } catch (error) { /* ignore */ } });
    }

    /* 长循环里隔一阵让出主线程，别让酒馆卡住。 */
    function breathe() {
      var now = Date.now();
      if (now - pauseAt < 24) return null;
      pauseAt = now;
      return new Promise(function (resolve) { setTimeout(function () { pauseAt = Date.now(); resolve(); }, 0); });
    }

    function provider(parsed) {
      var found = mounts.get(parsed.mount);
      if (!found) throw new Error('没有名为 ' + parsed.mount + ': 的挂载点。可用：' + Array.from(mounts.keys()).join('、'));
      return found;
    }

    function scope(path, action) {
      var parsed = parsePath(path), target = provider(parsed);
      return typeof target.scope === 'function' ? target.scope(parsed.segs, action) : target.scope || 'tavern';
    }

    async function list(path, options) {
      var raw = String(path == null ? '' : path).trim();
      if (!raw) {
        var items = Array.from(mounts.values()).map(function (item) { return { name: item.id + ':/', dir: true, note: item.title + (item.hint ? '。' + item.hint : '') }; });
        return { items: items, total: items.length };
      }
      var parsed = parsePath(raw), target = provider(parsed);
      if (typeof target.list !== 'function') throw new Error(parsed.mount + ': 不能列目录');
      var result = await target.list(parsed.segs, options || {});
      if (Array.isArray(result)) result = { items: result, total: result.length };
      return result || { items: [], total: 0 };
    }

    /* 原文；不存在时返回 null。带 JSON 指针时返回那棵子树（字符串叶子原样返回，其余为 JSON）。 */
    async function readText(path, identity) {
      var parsed = parsePath(path), target = provider(parsed);
      if (typeof target.read !== 'function') throw new Error(parsed.mount + ': 不能读取');
      var text = await target.read(parsed.segs, identity);
      if (text === null || text === undefined) return null;
      if (!parsed.pointer) return String(text);
      var doc;
      try { doc = JSON.parse(text); } catch (error) { throw new Error('这个文件不是 JSON，不能用 # 指针'); }
      var hit = pointerGet(doc, parsed.pointer);
      if (!hit.found) return null;
      return typeof hit.value === 'string' ? hit.value : JSON.stringify(hit.value, null, 1);
    }

    async function read(path, options) {
      var text = await readText(path);
      if (text === null) throw new Error('没有这个文件：' + path + '。先用 ls 看看上一级目录里有什么。');
      var lines = text.split('\n');
      var offset = Math.max(1, Math.trunc(Number(options && options.offset) || 1));
      var limit = Math.max(1, Math.min(2000, Math.trunc(Number(options && options.limit) || 200)));
      var cap = Math.max(128, Number(options && options.cap) || 12000);
      var slice = lines.slice(offset - 1, offset - 1 + limit);
      /* 单行极长（压成一行的脚本）时按字符再切，行号后标出列范围。 */
      var body = '', shown = 0, nextColumn = 0;
      for (var index = 0; index < slice.length; index += 1) {
        var line = slice[index];
        var column = index === 0 ? Math.max(0, Math.trunc(Number(options && options.column) || 0)) : 0;
        var label = (body ? '\n' : '') + String(offset + index).padStart(5, ' ');
        var room = cap - body.length - label.length - 1;
        if (column || line.length > room) room -= 3 * String(Math.max(column, line.length)).length + 4;
        if (room < 1) break;
        if (column + room < line.length && /[\uD800-\uDBFF]/.test(line.charAt(column + room - 1))) room--;
        if (!room) break;
        var piece = line.slice(column, column + room);
        var partial = column > 0 || piece.length < line.length - column;
        body += label + (partial ? '[' + column + '-' + (column + piece.length) + '/' + line.length + ']' : '') + '\t' + piece;
        if (column + piece.length < line.length) { nextColumn = column + piece.length; break; }
        shown += 1;
      }
      var next = offset + shown;
      var more = next <= lines.length;
      return {
        text: body, totalLines: lines.length, totalChars: text.length, from: offset, to: next - 1,
        more: more ? '还有内容：共 ' + lines.length + ' 行 / ' + text.length + ' 字。继续读用 offset=' + next + (nextColumn ? ' column=' + nextColumn : '') : ''
      };
    }

    /* 保存失败的宿主也可能写进了一部分。已有镜像时照常回读，保留真实改动及冲突检测。 */
    async function applyChange(parsed, target, run, checkContext, recordPath, original, mutation, expected, leaf, expectedSource) {
      var fresh = journal && run && !run.seen[recordPath];
      if (journal && run) await journal.capture(run, recordPath, original == null ? null : original, expectedSource?.uid);
      /* 等待写前镜像期间也可能切换状态。尚未提交时只撤下这次新建的空镜像。 */
      function verifySource(current, uid) {
        compareSource(current, expectedSource, uid);
        if (checkContext) checkContext();
      }
      var failure, started = false;
      try {
        if (expectedSource !== undefined) verifySource(await target.read(parsed.segs));
        else if (checkContext) checkContext();
        started = true;
        await mutation(expectedSource !== undefined ? verifySource : undefined);
      } catch (error) {
        if (!started || error && error.code === 'source_changed') {
          if (fresh) await journal.settle(run, recordPath, original, true);
          throw error;
        }
        failure = error;
      }
      var verified = !!(run || checkContext || expected == null) && typeof target.read === 'function';
      var after;
      try { after = verified ? await target.read(parsed.segs) : expected; }
      catch (readError) { throw failure || readError; }
      if (journal && run) {
        var snapshot = after;
        if (leaf && after != null) {
          var field = pointerGet(JSON.parse(after), parsed.pointer);
          snapshot = field.found ? String(field.value) : null;
        }
        await journal.settle(run, recordPath, snapshot, verified && snapshot === original);
      }
      if (!failure || (verified && after !== original)) notify(parsed, after == null);
      if (failure) throw failure;
      return { verified: verified, after: after };
    }

    /* 定点写入同时校验正文与宿主条目标识。只有宿主的更新回调能核对实际提交的 uid。 */
    function compareSource(actual, expected, uid) {
      var identified = expected && typeof expected === 'object';
      var text = identified ? expected.text : expected;
      if (text !== undefined && actual !== text || identified && uid != null && expected.uid != null && uid !== expected.uid) {
        throw Object.assign(new Error('内容已被其他操作修改，保留了最新内容。'), { code: 'source_changed' });
      }
    }

    async function writeRaw(parsed, target, text, run, checkContext, expectedSource) {
      var basePath = parsed.mount + ':/' + parsed.segs.map(enc).join('/');
      var before = typeof target.read === 'function' ? await target.read(parsed.segs) : null;
      compareSource(before, expectedSource);
      var next = text;
      if (parsed.pointer) {
        var doc;
        try { doc = before === null || before === undefined ? {} : JSON.parse(before); } catch (error) { throw new Error('这个文件不是 JSON，不能用 # 指针写入'); }
        /* 在现有数组末尾加一项。写入前解析成实际下标，后续回读核对同一位置。 */
        if (parsed.pointer.endsWith('/-')) {
          var parent = pointerGet(doc, parsed.pointer.slice(0, -2));
          if (Array.isArray(parent.value)) {
            var index = parent.value.length;
            parsed = Object.assign({}, parsed, { pointer: parsed.pointer.slice(0, -1) + index, canonical: parsed.canonical.slice(0, -1) + index });
          }
        }
        var existing = pointerGet(doc, parsed.pointer);
        var value;
        if (existing.found && typeof existing.value === 'string') value = text;
        else {
          try { value = JSON.parse(text); }
          catch (error) {
            if (existing.found) throw new Error('这里原来不是字符串，要写入合法的 JSON 值');
            value = text;
          }
        }
        next = JSON.stringify(pointerSet(doc, parsed.pointer, value), null, 1);
      }
      // 单个变量的写入单独留镜像，聊天中的其他变量更新时仍可撤销这一项。
      var leaf = journal && run && run.fieldSnapshots && parsed.mount === 'var' && /^\/[^/]+$/.test(parsed.pointer) &&
        before != null && (!existing.found || typeof existing.value === typeof value && typeof value !== 'object');
      var recordPath = leaf ? parsed.canonical : basePath;
      var original = leaf ? (existing.found ? String(existing.value) : null) : before;
      var saved = await applyChange(parsed, target, run, checkContext, recordPath, original,
        function (verify) { return target.write(parsed.segs, next, verify); }, next, leaf, expectedSource);
      if (saved.verified && !matchesWrite(target, parsed, next, saved.after)) throw mismatch(parsed.canonical, before === saved.after);
      return { path: parsed.canonical, created: before === null || before === undefined, chars: String(text).length, verified: saved.verified };
    }

    async function write(path, text, run, checkContext, expectedSource) {
      var parsed = parsePath(path), target = provider(parsed);
      if (target.readonly || typeof target.write !== 'function') throw new Error(parsed.mount + ': 是只读的');
      return writeRaw(parsed, target, String(text == null ? '' : text), run, checkContext, expectedSource);
    }

    async function remove(path, run, checkContext, expectedSource) {
      var parsed = parsePath(path), target = provider(parsed);
      if (parsed.pointer) {
        var before = await target.read(parsed.segs);
        if (before === null || before === undefined) throw new Error('没有这个文件：' + path);
        var doc = JSON.parse(before);
        if (!pointerGet(doc, parsed.pointer).found) throw new Error('没有这个字段：' + path);
        pointerSet(doc, parsed.pointer, undefined, true);
        var basePath = parsed.mount + ':/' + parsed.segs.map(enc).join('/');
        var after = (await applyChange(parsed, target, run, checkContext, basePath, before,
          function () { return target.write(parsed.segs, JSON.stringify(doc, null, 1)); }, null, false, expectedSource)).after;
        if (after == null || !sameValue(doc, JSON.parse(after), false)) throw mismatch(parsed.canonical, before === after);
        return { path: parsed.canonical, removed: true, verified: true };
      }
      if (target.readonly || typeof target.remove !== 'function') throw new Error(parsed.mount + ': 这里不能删除');
      var old = typeof target.read === 'function' ? await target.read(parsed.segs) : null;
      if (old === null || old === undefined) throw new Error('没有这个文件：' + path);
      var remaining = (await applyChange(parsed, target, run, checkContext, parsed.canonical, old,
        function () { return target.remove(parsed.segs); }, null, false, expectedSource)).after;
      if (remaining != null) throw mismatch(parsed.canonical, old === remaining);
      return { path: parsed.canonical, removed: true, verified: true };
    }

    /* 精确替换。old 必须在文件里恰好出现一次（all=true 时替换全部）。 */
    async function edit(path, oldText, newText, all, run, expectedSource, checkContext) {
      var text = await readText(path);
      if (text === null) throw new Error('没有这个文件：' + path + '。新建请用 write。');
      var needle = String(oldText == null ? '' : oldText);
      if (!needle) throw new Error('old 不能为空');
      var count = text.split(needle).length - 1;
      if (count === 0) {
        var loose = needle.replace(/\r\n/g, '\n').trim();
        var hint = loose && text.replace(/\r\n/g, '\n').indexOf(loose) >= 0 ? '（去掉首尾空白或换成 \\n 换行后能找到——请原样复制 read 给出的内容，不带行号）' : '';
        throw new Error('没有找到要替换的原文' + hint + '。先 read 或 grep 确认现在的内容。');
      }
      if (count > 1 && !all) throw new Error('要替换的原文出现了 ' + count + ' 次。多带一些上下文让它唯一，或者加 all=true 全部替换。');
      var next = all ? text.split(needle).join(String(newText == null ? '' : newText)) : text.replace(needle, function () { return String(newText == null ? '' : newText); });
      var outcome = await write(path, next, run, checkContext, expectedSource);
      outcome.replaced = all ? count : 1;
      return outcome;
    }

    /* 目录分批遍历，逐个交给 grep。保留当前目录的文件名用于识别重复分页，正文读完即可释放。 */
    async function* searchFiles(path, scan) {
      var parsed = parsePath(path), target = provider(parsed);
      if (parsed.pointer) {
        var field = await readText(path);
        if (field != null) yield { path: parsed.canonical, text: field };
        return;
      }
      if (typeof target.bulk === 'function') {
        var fast = await target.bulk(parsed.segs, scan);
        if (fast) { scan.total = fast.length; yield* fast; return; }
      }
      var single, failedRead = false;
      try { if (typeof target.read === 'function') single = await target.read(parsed.segs); }
      catch (_) { failedRead = true; }
      if (single != null) { yield { path: parsed.canonical, text: String(single) }; return; }
      var queue = [parsed.canonical];
      for (var at = 0; at < queue.length; at++) {
        var dir = queue[at], offset = 0, names = new Set();
        while (!scan.signal || !scan.signal.aborted) {
          var listing;
          try { listing = await list(dir, { offset: offset, limit: 500 }); }
          catch (_) { scan.missed(dir); break; }
          var start = names.size;
          for (var item of listing.items) {
            if (scan.signal && scan.signal.aborted) return;
            if (names.has(item.name)) continue;
            names.add(item.name);
            var child = dir.replace(/\/$/, '') + '/' + enc(item.name);
            if (item.dir) { queue.push(child); continue; }
            if (scan.remaining <= 0) { scan.limited = true; return; }
            var text;
            try { text = await readText(child); } catch (_) { text = null; }
            if (text !== null) yield { path: child, text: text };
            else scan.missed(child);
          }
          offset += listing.items.length;
          if (offset >= listing.total || listing.total == null) {
            if ((at === 0 && failedRead && !offset) || names.size < listing.total) scan.missed(dir);
            break;
          }
          if (names.size === start) { scan.missed(dir); break; }
          var pause = breathe();
          if (pause) await pause;
        }
        if (scan.signal && scan.signal.aborted) return;
      }
    }

    /* 在一个文件或一棵目录里检索。pattern 是正则（写错时按字面量找）。 */
    async function grep(path, pattern, options) {
      var opts = options || {};
      var flags = Array.from(new Set(String(opts.flags || 'i').replace(/[^imsu]/g, ''))).join('');
      var expression;
      try { expression = new RegExp(String(pattern), flags); }
      catch (error) { expression = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
      var context = Math.max(0, Math.min(5, Math.trunc(Number(opts.context) || 0)));
      var limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 40)));
      var where = parsePath(path), owner = provider(where);
      if (!where.pointer && typeof owner.grep === 'function') {
        var delegated = await owner.grep(where.segs, String(pattern), { flags: flags, context: context, limit: limit, signal: opts.signal, canonical: where.canonical });
        if (delegated) return delegated;
      }
      var maxFiles = Math.max(1, Math.trunc(Number(opts.maxFiles) || Infinity));
      var missing = 0, examples = [];
      var scan = { signal: opts.signal, remaining: maxFiles, limited: false, missed: function (where) {
        missing++;
        if (examples.length < 3) examples.push(String(where).slice(0, 140));
      } };
      var hits = [], total = 0, matchedFiles = 0, scanned = 0, aborted = false;
      for await (var file of searchFiles(path, scan)) {
        if (opts.signal && opts.signal.aborted) { aborted = true; break; }
        if (scan.remaining <= 0) { scan.limited = true; break; }
        scan.remaining--;
        scanned += 1;
        var foundInFile = false;
        var lines = file.text.split('\n');
        for (var line = 0; line < lines.length; line += 1) {
          var found = expression.exec(lines[line]);
          if (!found) continue;
          if (!foundInFile) { matchedFiles += 1; foundInFile = true; }
          total += 1;
          if (hits.length >= limit) continue;
          var textLine = lines[line];
          /* 极长的行只给命中处前后一段，并给出列号，方便接着 read column=…。 */
          var excerpt = textLine.length > 300
            ? '[列 ' + found.index + '] …' + textLine.slice(Math.max(0, found.index - 100), found.index + 180) + '…'
            : textLine;
          var block = file.path + ':' + (line + 1) + ': ' + excerpt;
          if (context) {
            var from = Math.max(0, line - context), to = Math.min(lines.length, line + context + 1);
            block = file.path + '\n' + numbered(lines.slice(from, to).map(function (item, at) {
              if (from + at === line) return excerpt;
              return item.length > 300 ? item.slice(0, 300) + '…' : item;
            }), from + 1);
          }
          hits.push(block);
        }
        var pause = breathe();
        if (pause) await pause;
      }
      if (opts.signal && opts.signal.aborted) aborted = true;
      var out = { hits: hits, total: total, files: matchedFiles, scanned: scanned, totalFiles: scan.total || scanned, aborted: aborted };
      if (scan.limited || missing) out.incomplete = (scan.limited ? '已达到扫描上限 ' + maxFiles + '。' : '')
        + (missing ? '有 ' + missing + ' 处未能完整读取，包括 ' + examples.join('、') + '。' : '');
      return out;
    }

    return {
      mount: function (item) { if (!item || !item.id) throw new Error('挂载点缺少 id'); mounts.set(item.id, item); return item; },
      unmount: function (id) { return mounts.delete(id); },
      mounts: function () { return Array.from(mounts.values()); },
      has: function (id) { return mounts.has(id); },
      /* onWrite(listener) → 取消订阅的函数；listener({ mount, segs, path, removed }) 在写入或删除成功之后调用。 */
      onWrite: function (listener) {
        watchers.push(listener);
        return function () { watchers = watchers.filter(function (item) { return item !== listener; }); };
      },
      parse: parsePath, scope: scope, list: list, readText: readText, read: read, write: write, remove: remove, edit: edit, grep: grep
    };
  }

  /* 超出单次回传预算的结果仅在当前任务内留存。用已有的 read / grep / JSON 指针
   * 定位原文，复查时无需再次调用可能收费、改变状态或按时间变化的工具。 */
  function createAgentResultFiles(vfs) {
    var files = new Map();
    vfs.mount({
      id: 'result', title: '本任务超长工具结果', scope: 'workspace', readonly: true,
      list: function (segs, options) {
        if (segs.length) return [];
        var start = options.offset || 0;
        var items = Array.from(files, function (entry) {
          return { name: entry[0], size: entry[1].body.length, note: entry[1].tool };
        });
        return { items: items.slice(start, start + (options.limit || 100)), total: items.length };
      },
      read: function (segs) {
        var item = segs.length === 1 && files.get(segs[0]);
        return item ? item.body : null;
      }
    });
    return {
      put: function (id, tool, body, json) {
        var name = id + (json ? '.json' : '.txt');
        files.set(name, { body: body, tool: tool });
        return 'result:/' + name;
      },
      clear: function () { files.clear(); }
    };
  }

  modules.createAgentResultFiles = createAgentResultFiles;
  modules.vfsNumbered = numbered;
  modules.vfsEnc = enc;
  modules.vfsDec = dec;
  modules.sameVfsValue = sameValue;
  modules.parseVfsPath = parsePath;
  modules.createVfs = createVfs;
})(typeof globalThis !== 'undefined' ? globalThis : window);
