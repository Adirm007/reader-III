(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  function createSkillScheduler(deps, execute) {
    var queue = [], live = new Set(), pending = new Map(), failures = new Map(), seq = 0, disposed = false;
    function abort(task, reason) {
      if (task.finished) return;
      task.reason = reason;
      if (!task.controller.signal.aborted) task.controller.abort();
      task.interrupt();
    }
    function finish(task, value, error) {
      if (task.finished) return;
      task.finished = true;
      clearTimeout(task.timeout);
      clearTimeout(task.debounce);
      var index = queue.indexOf(task);
      if (index >= 0) queue.splice(index, 1);
      live.delete(task);
      if (pending.get(task.key) === task) pending.delete(task.key);
      if (error) task.reject(error); else task.resolve(value);
      pump();
    }
    function pump() {
      if (disposed) return;
      var background = Array.from(live).filter(function (t) { return t.background; }).length;
      for (var task of queue.slice()) {
        if (task.sleeping || task.finished || task.background && background >= deps.settings().concurrency) continue;
        if (Array.from(live).some(function (t) { return t.lock === task.lock; })) continue;
        queue.splice(queue.indexOf(task), 1);
        live.add(task);
        task.started = true;
        if (task.background) background++;
        start(task);
      }
    }
    /* 任务牌只在真要跑的时候才挂：prepare 判出 when 不成立就静悄悄地结束。 */
    function card(task) {
      if (task.job) return task.job;
      var hook = task.spec;
      task.baseActions = hook.mode === 'blocking' ? [{ id: 'release', label: '放行', run: function () { abort(task, hook.onTimeout || 'release'); } }] : [];
      // 自己挂牌的代码型包（导演）：干活时它自己在看板上挂牌子，这里只留一张不上看板的空牌，同一件活不挂两张。
      if (deps.quiet && deps.quiet(task)) {
        var nothing = function () {};
        task.job = { id: task.id, log: nothing, update: nothing, done: nothing, fail: nothing, cancelled: nothing };
        return task.job;
      }
      task.job = deps.jobs.start({ owner: task.name, kind: hook.id, title: task.name + ' · ' + (hook.label || hook.id),
        level: hook.level || (task.background ? 'minor' : 'major'), stage: hook.id, steps: (hook.steps || []).length,
        cancel: function () { abort(task, 'stopped'); }, open: function () { deps.open(task.name); }, actions: task.baseActions
      });
      return task.job;
    }
    async function start(task) {
      var hook = task.spec;
      try {
        var prepared = deps.prepare ? await Promise.race([deps.prepare(task), task.interrupted]) : {};
        if (!prepared || prepared.stopped) { finish(task, prepared || null); return; }
        var job = card(task);
        var output = await Promise.race([execute(task, prepared), task.interrupted]);
        if (task.controller.signal.aborted) job.cancelled(task.reason);
        else { failures.delete(task.key); job.done(); }
        finish(task, output);
      } catch (error) {
        var failed = card(task);
        // 楼层在运行途中被别人改写：不算这个钩子的失败（不累计自动暂停），由运行时按新内容重新排一次。
        if (error && error.name === 'StaleFloorError') { failed.cancelled(String(error.message || error)); finish(task, null, error); return; }
        if (task.controller.signal.aborted) { failed.cancelled(task.reason); finish(task, null, error); return; }
        failed.fail(error);
        // 自动暂停只针对钩子的自动触发；手动动作、手动试跑的失败不累计。
        if (task.opts.auto) {
          // 代码型包自己记着连续失败的次数（导演的 failStreak 连手动巡检一起算）：报了就以它为准，两边口径一致。
          var count = error && Number.isInteger(error.streak) ? error.streak : (failures.get(task.key) || 0) + 1;
          failures.set(task.key, count);
          if (count >= (hook.failLimit || 3)) deps.onFail(task.name, hook.id, error);
        }
        finish(task, null, error);
      }
    }
    function submit(name, spec, input, options) {
      if (disposed) return Promise.reject(new Error('运行时已停止'));
      var opts = options || {}, lock = JSON.stringify([deps.owner(), name]), key = lock + '/' + spec.id;
      var delay = opts.delay != null ? Math.max(0, Number(opts.delay) || 0) : spec.debounceMs;
      var old = pending.get(key);
      if (old && !old.finished && opts.auto) {
        if (old.sleeping) { abort(old, 'merged'); }
        else if (spec.concurrency === 'restart') abort(old, 'restarted');
        else if (spec.concurrency !== 'queue') return old.promise;
      }
      var task = { id: 'sk-' + Date.now().toString(36) + '-' + (++seq), lock: lock, key: key, name: name,
        spec: spec, opts: opts, input: input, owner: deps.owner(), epoch: deps.epoch(), inbox: [], controller: new AbortController(),
        background: opts.auto && spec.mode === 'background', sleeping: !!(opts.auto && delay), reason: '' };
      task.promise = new Promise(function (yes, no) { task.resolve = yes; task.reject = no; });
      task.interrupted = new Promise(function (yes) {
        task.interrupt = function () {
          var result = { stopped: true, strategy: task.reason };
          if (task.reason === 'abort_generation') deps.abortGeneration(opts.detail);
          if (task.reason === 'release_last') deps.releaseLast(task);
          if (!live.has(task)) finish(task, result);
          yes(result);
        };
      });
      queue.push(task);
      pending.set(key, task);
      // 从排队起计时，另一个等待人工批准的任务不能挡死正文。
      // instant 只该读预先算好的东西：给一个短的硬上限（默认 3 秒、最多 10 秒），超了照样放行。
      if (spec.mode === 'blocking' || spec.mode === 'instant') {
        var instant = spec.mode === 'instant';
        var ms = Math.max(1, Math.min(instant ? 10000 : 600000, Number(spec.timeoutMs) || (instant ? 3000 : deps.settings().timeoutMs)));
        task.timeout = setTimeout(function () { abort(task, spec.onTimeout || 'release'); }, ms);
      }
      if (task.sleeping) {
        task.debounce = setTimeout(function () {
          task.sleeping = false;
          // 代码型钩子到点时再问一次「现在闲着吗」：导演在生成中、正忙着别的活，就这一次作罢，等下一个事件再排。
          if (deps.wake && !deps.wake(task)) { finish(task, { stopped: true, strategy: 'busy' }); return; }
          pump();
        }, delay);
        if (task.debounce && task.debounce.unref) task.debounce.unref();
      }
      pump();
      return task.promise;
    }
    function cancelWhere(filter, reason) {
      queue.concat(Array.from(live)).forEach(function (task) { if (filter(task)) abort(task, reason); });
    }
    function sleeping(name, id) {
      var task = pending.get(JSON.stringify([deps.owner(), name]) + '/' + id);
      return !!(task && !task.finished && task.sleeping);
    }
    return { submit: submit, pump: pump, live: function () { return Array.from(live); }, cancelWhere: cancelWhere, sleeping: sleeping,
      dispose: function () { disposed = true; cancelWhere(function () { return true; }, 'disposed'); } };
  }
  modules.createSkillScheduler = createSkillScheduler;
})(typeof globalThis !== 'undefined' ? globalThis : window);
