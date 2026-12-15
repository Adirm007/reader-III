(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  function createSkillEvents(deps, runtime) {
    var listeners = new Map(), cleanups = [], custom = new Map(), frames = [], generation = null;
    var seenFloor = -1, partial = false;
    function onHost(name, fn) {
      var row = listeners.get(name);
      if (!row) {
        var subscribers = new Set();
        var sub = deps.kit.on(name, async function () {
          var args = arguments;
          for (var handler of Array.from(subscribers)) await handler.apply(null, args);
        });
        row = { handlers: subscribers, sub: sub };
        listeners.set(name, row);
      }
      row.handlers.add(fn);
      return { stop: function () {
        row.handlers.delete(fn);
        if (!row.handlers.size) {
          if (row.sub && row.sub.stop) row.sub.stop();
          listeners.delete(name);
        }
      } };
    }
    function listen(name, fn) { cleanups.push(onHost(name, fn)); }
    function active(on) { return runtime.hasHook(on) && !runtime.ownEvent(); }
    function send(on, detail) {
      if (active(on)) return runtime.dispatch(on, detail).catch(function (error) { deps.env.console.warn('[ReaderIII] ' + on, error); });
    }
    function currentType() { return generation || 'normal'; }
    function aux() { return frames.length > 0; }
    listen('GENERATION_STARTED', function (type, options, dry) {
      if (dry || (generation && !modules.isSkillStoryType(type))) { frames.push({ dry: !!dry, type: type }); return; }
      seenFloor = -1;
      partial = false;
      generation = type || 'normal';
    });
    listen('GENERATE_AFTER_DATA', function (_, dry) { if (dry && frames.length && frames[frames.length - 1].dry) frames.pop(); });
    listen('MESSAGE_SENT', function (floor) { if (!aux()) return send('user_message', { floor: floor, type: currentType() }); });
    listen('IMPERSONATE_READY', function (text) { if (!aux()) return send('after_reply', { type: 'impersonate', ai: text }); });
    listen('MESSAGE_RECEIVED', async function (floor, type) {
      if (aux() || runtime.ownEvent()) return;
      seenFloor = Number(floor);
      var stream = (deps.kit.context() || {}).streamingProcessor;
      if (stream && stream.isStopped && stream.abortController && stream.abortController.signal.aborted) {
        partial = true;
        return send('after_reply', { floor: floor, type: type || currentType(), partial: true });
      }
      var detail = { type: type || currentType(), floor: floor };
      if (type === 'first_message') await send('greeting', detail);
      await send('after_reply', detail);
      await send('schedule', detail);
    });
    listen('GENERATION_STOPPED', function () {
      runtime.stopBlocking();
      if (aux()) { frames.pop(); return; }
      generation = null;
      partial = true;
    });
    listen('GENERATION_ENDED', async function () {
      if (aux()) { frames.pop(); return; }
      var type = generation;
      generation = null;
      if (!type || partial || seenFloor >= 0 || !active('after_reply') && !active('schedule')) return;
      var raw = deps.kit.rawChat(), floor = raw.length - 1, last = raw[floor];
      if (last && !last.is_user && !last.is_system && last.mes) {
        await send('after_reply', { type: type, floor: floor });
        await send('schedule', { type: type, floor: floor });
      }
    });
    ['MESSAGE_UPDATED','MESSAGE_DELETED','MESSAGE_SWIPED','MESSAGE_EDITED'].forEach(function (name) {
      listen(name, async function (floor) {
        if (runtime.ownEvent(Number(floor))) return;
        await runtime.reconcile(name, floor);
        return send('message_changed', { floor: floor, event: name, type: currentType() });
      });
    });
    listen('CHAT_CHANGED', function () { frames = []; generation = null; return runtime.changeChat(); });
    function refresh(hooks, arms) {
      var needed = new Map();
      // 代码型钩子的触发表：rearm 里的宿主事件重新排一次（去抖合并），hold 里的撤掉还没开跑的那一次。dry run 不算一次生成。
      (arms || []).forEach(function (row) {
        row.rearm.forEach(function (event) { needed.set('rearm/' + row.name + '/' + row.id + '/' + event, { event: event, row: row }); });
        row.hold.forEach(function (event) { needed.set('hold/' + row.name + '/' + row.id + '/' + event, { event: event, row: row, hold: true }); });
      });
      hooks.forEach(function (hook) {
        if (hook.on === 'event' && hook.event) {
          var target = hook.target || (deps.env.tavern_events[hook.event] ? 'tavern' : 'window');
          needed.set(target + '/' + hook.event, { event: hook.event, target: target });
        }
        if (hook.on === 'schedule' && Number(hook.intervalMs) > 0) needed.set('interval/' + hook.intervalMs, { ms: +hook.intervalMs });
      });
      custom.forEach(function (off, key) { if (!needed.has(key)) { off(); custom.delete(key); } });
      needed.forEach(function (spec, key) {
        if (custom.has(key)) return;
        if (spec.row) {
          custom.set(key, onHost(spec.event, function () {
            if (spec.event === 'GENERATION_STARTED' && arguments[2] === true) return;
            if (spec.hold) runtime.hold(spec.row.name, spec.row.id); else runtime.arm(spec.row.name, spec.row.id);
          }).stop);
        } else if (spec.ms) {
          var timer = setInterval(function () { send('schedule', { intervalMs: spec.ms, type: 'normal' }); }, spec.ms);
          if (timer.unref) timer.unref();
          custom.set(key, function () { clearInterval(timer); });
        } else if (spec.target === 'tavern') {
          custom.set(key, onHost(spec.event, function () {
            if (!aux()) return send('event', { event: spec.event, data: Array.from(arguments), type: currentType() });
          }).stop);
        } else if (deps.env.host.addEventListener) {
          var cb = function (ev) { send('event', { event: spec.event, data: ev.detail, type: currentType() }); };
          deps.env.host.addEventListener(spec.event, cb);
          custom.set(key, function () { deps.env.host.removeEventListener(spec.event, cb); });
        }
      });
    }
    return { onHost: onHost, refresh: refresh, dispose: function () {
      custom.forEach(function (off) { off(); }); custom.clear();
      cleanups.forEach(function (sub) { sub.stop(); });
    } };
  }
  modules.isSkillStoryType = function (type) {
    return !type || ['normal','regenerate','swipe','continue','group_chat','group'].indexOf(type) >= 0;
  };
  modules.createSkillEvents = createSkillEvents;
})(typeof globalThis !== 'undefined' ? globalThis : window);
