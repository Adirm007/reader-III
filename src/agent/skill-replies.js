(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var turns = modules.skillTurns;
  function hash(value) { return modules.directorCore.hashId(JSON.stringify(value)); }

  /* 楼号会变。优先采用宿主提供的稳定标识，消息本身不写入任何标记。 */
  function stable(chat, msg) {
    var extra = msg && msg.extra || {};
    var source = msg && (msg.uuid || extra.uuid || extra.message_id);
    return source != null && source !== '' ? 'message-' + hash([chat, source]) : '';
  }
  function stamp(chat, msg, anchor) {
    return hash([chat, stable(chat, msg) || anchor, anchor.contentHash]);
  }
  // 活动页面可认回原消息对象。弱引用不留住已删除的正文，也不往宿主消息写标记。
  var boundaryRefs = new WeakMap();
  function track(start, raw) {
    var msg = raw[start.anchor.floor];
    if (!start.id && msg) boundaryRefs.set(msg, hash([start.chat, start.anchor]));
    return start;
  }
  function boundary(chat, raw, view) {
    var floor = view.lastVisible();
    return track({ chat: hash(chat), anchor: turns.anchorOf(view, floor), id: stable(chat, raw[floor]) }, raw);
  }
  function locate(start, chat, raw, view) {
    if (!start || start.chat !== hash(chat) || !start.anchor) return null;
    if (start.id) {
      var floor = start.anchor.floor;
      if (stable(chat, raw[floor]) === start.id) return floor;
      var hits = view.visible.filter(function (i) { return stable(chat, raw[i]) === start.id; });
      return hits.length === 1 ? hits[0] : null;
    }
    var mark = hash([start.chat, start.anchor]);
    if (boundaryRefs.get(raw[start.anchor.floor]) === mark) return start.anchor.floor;
    var known = view.visible.filter(function (i) { return boundaryRefs.get(raw[i]) === mark; });
    if (known.length === 1) return known[0];
    if (turns.snapshotMatches(start.anchor, view, Infinity)) {
      track(start, raw);
      return start.anchor.floor;
    }
    var moved = view.visible.filter(function (i) {
      return view.contentHash(i) === start.anchor.contentHash && view.tailHash(i) === start.anchor.tailHash;
    });
    return moved.length === 1 ? moved[0] : null;
  }

  /* 启用前最后一楼可能被改写或删除。只用能确认的宿主事件更新边界，
   * 已经定位到同一位置的重复事件不会再把起点往前移。 */
  function moveBoundary(start, chat, raw, view, reason, changed) {
    if (!start || start.chat !== hash(chat) || !start.anchor || !Number.isInteger(changed) ||
        changed < 0 || changed > start.anchor.floor) return;
    var anchor = start.anchor, floor = anchor.floor;
    var at = locate(start, chat, raw, view);
    if (at === null && reason === 'MESSAGE_DELETED') {
      if (changed === floor) {
        at = -1;
        for (var i of view.visible) {
          if (i >= floor) break;
          at = i;
        }
      } else if (!start.id && view.contentHash(floor - 1) === anchor.contentHash) at = floor - 1;
    } else if (at === null && !start.id && view.role(floor)) {
      if (changed === floor ? view.tailHash(floor) === anchor.tailHash : view.contentHash(floor) === anchor.contentHash) at = floor;
    }
    if (at === null || at === floor && turns.snapshotMatches(anchor, view, Infinity)) return;
    return track(Object.assign({}, start, { anchor: turns.anchorOf(view, at), id: stable(chat, raw[at]) }), raw);
  }

  function latestReply(kit, canRead) {
    var raw = kit.rawChat(), v = turns.createChatView(raw, kit.cleanText), floor = v.lastAssistant();
    if (floor < 0 || canRead && !canRead('chat:/' + floor) || !v.text(floor).trim()) return null;
    var chat = modules.agentKernel.chatOwner(kit.context()).key;
    var anchor = turns.anchorOf(v, floor), id = stable(chat, raw[floor]);
    return { id: id, anchor: anchor, text: v.text(floor), stamp: stamp(chat, raw[floor], anchor) };
  }

  /* 重开时一次索引原记录。按位置重定位时要同时匹配前文，按内容迁移则要求来源和记录都唯一。 */
  function indexReplies(rows, view) {
    var places = new Map(), bodies = new Map(), counts;
    rows.forEach(function (r) {
      var a = r.anchors && r.anchors[0];
      if (!r.reply || !a) return;
      var slot = r.reply + '/' + a.floor + '/' + a.tailHash, body = r.reply + '/' + a.contentHash;
      if (!places.has(slot)) places.set(slot, []);
      places.get(slot).push(r);
      bodies.set(body, bodies.has(body) ? null : r.id);
    });
    return function find(context, anchor, revision) {
      var slot = context + '/' + anchor.floor + '/' + anchor.tailHash;
      var hits = (places.get(slot) || []).filter(function (r) {
        return revision || r.anchors[0].contentHash === anchor.contentHash;
      });
      if (hits.length) return hits.length === 1 ? hits[0].id : null;
      var moved = bodies.get(context + '/' + anchor.contentHash);
      if (!moved) return null;
      if (!counts) {
        counts = new Map();
        view.visible.forEach(function (i) {
          var h = view.contentHash(i);
          counts.set(h, (counts.get(h) || 0) + 1);
        });
      }
      return counts.get(anchor.contentHash) === 1 ? moved : null;
    };
  }

  function createReplySegments(kit, write) {
    var ids = new WeakMap();
    /* 生成记录时把正文版本与身份分开。先核对前文，再按可唯一定位的正文处理删楼。 */
    function identity(msg, chat, path, anchor, context, revision, find, runId) {
      var id = stable(chat, msg);
      if (id) return { id: id };
      var known = ids.get(msg);
      if (!known) { known = new Map(); ids.set(msg, known); }
      var scope = chat + '/' + path;
      id = known.get(scope);
      if (!id) {
        id = find(context, anchor, revision) || 'reply-' + hash([chat, anchor, runId]);
        known.set(scope, id);
      }
      return { id: id, reply: context };
    }

    /* 重开只处理显式选择补记的本地分段步骤，不重放宿主事件，不运行别的包。 */
    return async function save(path, old, step, value, ctx, ops) {
      var t = ctx.trigger, chat = ctx.chat.key, view = ops.view, raw = kit.rawChat();
      if (ops.dryRun) return write(path, old || '', ctx, ops);
      var start = locate(ops.replyStart, chat, raw, view), catchUp = step.catchUp === true;
      if (catchUp && (t.on !== 'chat_open' || start === null)) return { changed: false, skipped: '无法确认补记起点' };
      // 起点不明时不猜测补记范围。迟到的收楼也不能倒收原起点及以前的楼。
      var limit = start === null && ops.replyStart && ops.replyStart.anchor ? ops.replyStart.anchor.floor : start;
      var manual = t.on === 'manual';
      var floors = catchUp ? view.visible.filter(function (i) { return i > start; }) : [manual ? view.lastAssistant() : t.floor];
      if (manual && floors[0] < 0) return { ok: false, reason: '暂时没有可记录的回复' };
      var rows = (old || '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
      var index = new Map(rows.map(function (r, i) { return [r.id, i]; })), pending = new Map();
      var lookup;
      function find(context, anchor, revision) {
        if (!lookup) lookup = indexReplies(rows, view);
        return lookup(context, anchor, revision);
      }
      var prior = -1, sources = [];
      for (var floor of floors) {
        if (view.role(floor) === 'user') { prior = floor; continue; }
        var msg = raw[floor];
        if (!msg || view.role(floor) !== 'assistant' || !view.text(floor).trim()) continue;
        var user = manual ? -1 : catchUp ? prior : t.userFloor;
        if (user < 0 && (!catchUp || prior === -1)) {
          user = view.previousVisible(floor);
          while (user >= 0 && view.role(user) !== 'user') user = view.previousVisible(user);
          if (catchUp) prior = user < 0 ? -2 : user;
        }
        var anchor = turns.anchorOf(view, floor), context = hash([chat, msg.name || '', view.contentHash(user)]);
        if (catchUp && (ops.replyStart.partial || []).includes(stamp(chat, msg, anchor))) continue;
        var revise = t.on === 'message_changed' || ['regenerate','continue','swipe'].includes(t.type);
        var row = identity(msg, chat, path, anchor, context, revise, find, ops.runId);
        var at = index.get(row.id);
        if (at === undefined && (t.on === 'message_changed' || !manual && limit !== null && floor <= limit)) continue;
        sources.push({ anchor: anchor, id: stable(chat, msg) });
        row.anchors = [anchor];
        row.text = catchUp ? view.text(floor) : value;
        if (at === undefined) { index.set(row.id, rows.length); rows.push(row); }
        else rows[at] = row;
        pending.set(row.id, Object.assign({}, anchor, { kind: 'segment', anchors: row.anchors, path: path, segmentId: row.id, by: 'reply' }));
      }
      if (!pending.size) return { changed: false };
      var text = rows.map(function (r) { return JSON.stringify(r); }).join('\n') + '\n';
      if (text !== old) await write(path, text, ctx, ops, function () {
        var live = kit.rawChat(), current = turns.createChatView(live, kit.cleanText);
        for (var source of sources) {
          var floor = source.anchor.floor;
          if (!turns.snapshotMatches(source.anchor, current, Infinity) || stable(chat, live[floor]) !== source.id) {
            throw Object.assign(new Error('回复已被替换，跳过旧版本。'), { name: 'StaleFloorError', floor: floor, noReplay: true });
          }
        }
        if (manual && ctx.input && ctx.input.replyStamp) {
          var latest = latestReply(kit);
          if (!latest || latest.stamp !== ctx.input.replyStamp) throw new Error('待记录的回复已变动，请重新核对。');
        }
      }, old);
      /* 正文已落盘但台账未完成时，重试只补索引。相同事件零次业务写入。 */
      var ledger = ops.ledger || [], next = ledger.map(function (r) {
        if (r.kind !== 'segment' || r.path !== path || !pending.has(r.segmentId)) return r;
        var current = pending.get(r.segmentId);
        pending.delete(r.segmentId);
        return current;
      }).concat(Array.from(pending.values()));
      if (ops.saveLedger && JSON.stringify(ledger) !== JSON.stringify(next)) {
        await ops.saveLedger(next);
        ledger.splice(0, ledger.length, ...next);
      }
      return { changed: text !== old };
    };
  }

  modules.replyId = stable;
  modules.replyStamp = stamp;
  modules.latestReply = latestReply;
  modules.replyBoundary = boundary;
  modules.moveReplyBoundary = moveBoundary;
  modules.replyBoundaryMatches = function (start, chat) { return start && start.chat === hash(chat); };
  modules.createReplySegments = createReplySegments;
})(typeof globalThis !== 'undefined' ? globalThis : window);
