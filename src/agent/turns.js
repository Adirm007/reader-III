(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var TAIL_WINDOW = 4;
  var byPackage = new Map();
  var patterns = { prompt: [], fingerprint: [] };
  var revision = 0;

  function str(value) { return value == null ? '' : String(value); }

  // 先全部编译成功再替换旧配置，热重载出错不会留下半份规则。
  function setMarkers(name, list) {
    var compiled = (list || []).map(function (marker) {
      return { re: new RegExp(marker.pattern, 'g'), fingerprint: marker.fingerprint, prompt: marker.prompt };
    });
    if (!compiled.length && !byPackage.has(name)) return;
    if (compiled.length) byPackage.set(name, compiled);
    else byPackage.delete(name);
    patterns = { prompt: [], fingerprint: [] };
    byPackage.forEach(function (items) {
      items.forEach(function (item) {
        if (item.fingerprint === 'ignore') patterns.fingerprint.push(item.re);
        if (item.prompt === 'strip') patterns.prompt.push(item.re);
      });
    });
    revision++;
  }

  function stripMarkers(text, mode) {
    var value = str(text), active = patterns[mode];
    for (var i = 0; active && i < active.length; i++) value = value.replace(active[i], '');
    return value;
  }

  function hash32(text) {
    if (typeof modules.hashText === 'function') return modules.hashText(text);
    var hash = 0x811c9dc5, source = str(text);
    for (var index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
  }
  function pad8(hex) { return ('00000000' + hex).slice(-8); }

  /*
   * 16 位十六进制的稳定 id：同一段文本用两种加盐方式各算一次 32 位哈希再拼起来。
   * 单个 32 位哈希拿来当目录名、当楼层指纹都嫌短（几万个聊天、几千层楼就有撞的可能），拼成 64 位就够用了。
   */
  function hashId(text) {
    var source = str(text);
    return pad8(hash32('rd\u0001' + source)) + pad8(hash32(source + '\u0002' + source.length));
  }

  function stripBlocks(text) {
    return str(text)
      .replace(/<(thinking|think|reasoning|thought)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<UpdateVariable>[\s\S]*?(?:<\/UpdateVariable>|$)/gi, '')
      .replace(/<READER_(?:FP|TASK|ACTION)_EVENT>[\s\S]*?(?:<\/READER_(?:FP|TASK|ACTION)_EVENT>|$)/gi, '')
      .replace(/<(style|script)\b[\s\S]*?(?:<\/\1>|$)/gi, '');
  }

  function defaultClean(input) {
    return stripBlocks(input).replace(/```[\s\S]*?```/g, ' ').replace(/<\/?[A-Za-z_][^<>]{0,200}>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/[ \t\u3000]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /*
   * 一次生成 / 一次巡检里对聊天的只读视图。指纹按需算、算过就记着：注入时通常只要看最后一两楼，不必把整段聊天都哈希一遍。
   *   contentHash(楼)  这一楼「谁说的 + 清洗后的正文」的哈希。清洗掉变量更新块、Reader 事件、思维链之后，
   *                    别的扩展在收楼后往正文里补写这些东西，指纹不变。
   *   tailHash(楼)     它前面最多 TAIL_WINDOW 个可见楼层的指纹串起来再哈希：同一段正文出现在不同的前文后面，算两回事。
   * 可见楼层 = 没被隐藏（is_system）的楼层。回合 = 一段连续的 AI 楼（群聊里几个角色接连回复算一个回合）。
   */
  function createChatView(rawChat, cleanFn) {
    var chat = Array.isArray(rawChat) ? rawChat : [];
    var clean = typeof cleanFn === 'function' ? cleanFn : defaultClean;
    var visible = [], position = Object.create(null);
    for (var index = 0; index < chat.length; index += 1) {
      var message = chat[index];
      if (message && message.is_system !== true) { position[index] = visible.length; visible.push(index); }
    }
    var texts = Object.create(null), contents = Object.create(null), tails = Object.create(null);

    function role(floor) { var item = chat[floor]; return !item || position[floor] === undefined ? '' : item.is_user === true ? 'user' : 'assistant'; }
    function text(floor) {
      if (position[floor] === undefined) return '';
      if (texts[floor] === undefined) texts[floor] = str(clean(stripMarkers(chat[floor].mes, 'fingerprint')));
      return texts[floor];
    }
    function contentHash(floor) {
      if (position[floor] === undefined) return '';
      if (contents[floor] === undefined) contents[floor] = hashId(role(floor) + '\n' + text(floor));
      return contents[floor];
    }
    function tailHash(floor) {
      var at = position[floor];
      if (at === undefined) return '';
      if (tails[floor] === undefined) {
        var parts = [];
        for (var p = Math.max(0, at - TAIL_WINDOW); p < at; p += 1) parts.push(contentHash(visible[p]));
        tails[floor] = hashId(parts.join('>'));
      }
      return tails[floor];
    }
    function lastVisible() { return visible.length ? visible[visible.length - 1] : -1; }
    function previousVisible(floor) { var at = position[floor]; return at === undefined || at === 0 ? -1 : visible[at - 1]; }
    /* 不超过 maxFloor 的最后一个 AI 楼；没有就是 -1。 */
    function lastAssistant(maxFloor) {
      var top = maxFloor === undefined ? Infinity : maxFloor;
      for (var p = visible.length - 1; p >= 0; p -= 1) if (visible[p] <= top && role(visible[p]) === 'assistant') return visible[p];
      return -1;
    }
    function turns(maxFloor) {
      var top = maxFloor === undefined ? Infinity : maxFloor, count = 0, previous = '';
      for (var p = 0; p < visible.length && visible[p] <= top; p += 1) {
        var current = role(visible[p]);
        if (current === 'assistant' && previous !== 'assistant') count += 1;
        previous = current;
      }
      return count;
    }
    /* 不超过 maxFloor、且在 afterFloor 之后的最近 count 楼（从旧到新）；至少给一楼。 */
    function recent(maxFloor, count, afterFloor) {
      var top = maxFloor === undefined ? Infinity : maxFloor, floor = afterFloor === undefined ? -1 : afterFloor;
      var picked = [];
      for (var p = visible.length - 1; p >= 0 && picked.length < Math.max(1, count); p -= 1) {
        if (visible[p] > top) continue;
        if (visible[p] <= floor && picked.length) break;
        picked.push(visible[p]);
      }
      return picked.reverse().map(function (item) { return { floor: item, role: role(item), name: str(chat[item].name), text: text(item) }; });
    }

    return {
      length: chat.length, visible: visible, role: role, text: text, contentHash: contentHash, tailHash: tailHash,
      lastVisible: lastVisible, previousVisible: previousVisible, lastAssistant: lastAssistant, turns: turns, recent: recent
    };
  }

  /*
   * 这一次生成该用哪一楼之前的状态。返回 { maxFloor, floor, excluded, type }：快照只能取锚在 maxFloor 及之前的。
   * 重掷（swipe）、续写（continue）、以及末楼是 AI 时的重新生成：末楼就是要被替换（或接着写）的那一楼，
   * 它是上一份简报的产物——给它拍的快照里装的是「它之后」的指导，拿来指导重写它自己就错位了。所以把它排除，取再前面的。
   */
  function injectionAnchor(view, generationType) {
    var type = str(generationType) || 'normal';
    var last = view.lastVisible();
    var maxFloor = last, excluded = -1;
    if (last >= 0 && view.role(last) === 'assistant' && (type === 'swipe' || type === 'continue' || type === 'regenerate')) {
      excluded = last;
      maxFloor = view.previousVisible(last);
    }
    return { maxFloor: maxFloor, floor: view.lastAssistant(maxFloor), excluded: excluded, type: type };
  }

  function anchorOf(view, floor) {
    return floor >= 0 ? { floor: floor, contentHash: view.contentHash(floor), tailHash: view.tailHash(floor) } : { floor: -1, contentHash: '', tailHash: '' };
  }

  function snapshotMatches(entry, view, maxFloor) {
    if (!entry) return false;
    if (entry.floor < 0) return true;   /* 聊天还没有 AI 楼时立的基线：什么时候都算数 */
    if (entry.floor > maxFloor) return false;
    return view.contentHash(entry.floor) === entry.contentHash && view.tailHash(entry.floor) === entry.tailHash;
  }

  /*
   * 在 maxFloor 及之前，找与当前聊天对得上的那条快照。返回 { entry, source: ring|base|none, forked }。
   * 楼层对得上（正文指纹 + 前文指纹都一样）才算数，所以：
   *   · 重掷出了新正文 → 这一楼的旧快照对不上，自动退回上一楼的；切回原来那一页 → 又对上了；
   *   · 删楼 → 被删楼层的快照自然落空，取到的就是留下来的最后一楼的状态；
   *   · 改了某一楼 → 它和它后面几楼的快照落空，退回更早的一条，等下一次巡检补上。
   * 对得上的里面取楼层最高的（同一楼取最新的一条）。环里一条都对不上时退回基线；连基线也对不上，
   * 说明这段聊天与导演记录的不是同一条线（分支、导入、大段删改）：forked 为 true，调用方不该再注入，先重新巡检。
   */
  function pickSnapshot(snaps, view, maxFloor) {
    var ring = snaps && Array.isArray(snaps.ring) ? snaps.ring : [];
    var best = null;
    for (var index = ring.length - 1; index >= 0; index -= 1) {
      var entry = ring[index];
      if (!snapshotMatches(entry, view, maxFloor)) continue;
      if (!best || entry.floor > best.floor) best = entry;
    }
    var base = snaps && snaps.base || null;
    if (best && !(base && snapshotMatches(base, view, maxFloor) && base.floor > best.floor)) return { entry: best, source: 'ring', forked: false };
    if (snapshotMatches(base, view, maxFloor)) return { entry: base, source: 'base', forked: false };
    return { entry: base, source: base ? 'base' : 'none', forked: true };
  }

  function pushRing(ring, entry, limit) {
    var result = (ring || []).filter(function (item) {
      return !(item.floor === entry.floor && item.contentHash === entry.contentHash && item.tailHash === entry.tailHash);
    });
    result.push(entry);
    return result.slice(-Math.max(1, limit || 20));
  }

  function unprocessed(view, ledger) {
    var done = new Set();
    Object.values(ledger || {}).forEach(function (entry) {
      if (snapshotMatches(entry, view, view.lastVisible())) done.add(entry.floor);
    });
    return view.visible.filter(function (floor) { return !done.has(floor); });
  }

  modules.skillTurns = {
    hashId: hashId, stripBlocks: stripBlocks, createChatView: createChatView, injectionAnchor: injectionAnchor,
    anchorOf: anchorOf, snapshotMatches: snapshotMatches, pickSnapshot: pickSnapshot, pushRing: pushRing,
    setMarkers: setMarkers, stripMarkers: stripMarkers, unprocessed: unprocessed,
    markerRevision: function () { return revision; }, hasMarkers: function (mode) { return !!patterns[mode].length; }
  };
})(globalThis);
