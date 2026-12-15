(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  /* 任务只随所属用户消息的工作记录保存。删轮、清空和账号隔离沿用对话库。 */
  function pending(input, turns, work, job) {
    var change = /^(?:请)?(?:继续|接着做)[，, ]+但?(?:把)?(?:窗口)?标题(?:改成|改为|换成)(?:「([^」]+)」|“([^”]+)”|"([^"]+)")[。！! ]*$/.exec(input);
    var tail = turns[turns.length - 1];
    if (!tail || tail.role === 'assistant' && !tail.interrupted) return null;
    var turn = tail.role === 'user' ? tail : turns[turns.length - 2];
    var task = turn && work[turn.id] && work[turn.id].task;
    if (!task || task.v !== 1 || task.thread !== job.thread || task.chat !== job.key || task.closed || task.denied) return null;
    var source = turns.find(function (row) { return row.id === task.source && row.role === 'user'; });
    if (!source || modules.hashText(source.text) !== task.sourceHash) return null;
    if (task.revisedBy && !turns.some(function (row) {
      return row.id === task.revisedBy && row.role === 'user' && modules.hashText(row.text) === task.revisionHash;
    })) return null;
    if (!change && !(task.revision === 1 && input === source.text) &&
        !/^(?:请)?(?:继续|重试|继续做|接着做|继续执行|继续上次的任务|接着上次做)[。！! ]*$/.test(input)) return null;
    if (change) {
      var title = change[1] || change[2] || change[3];
      if (task.kind !== 'window' || !title.trim()) return null;
      if (!job.userTurn) return null;
      task = Object.assign({}, task, { title: title, revision: task.revision + 1,
        revisedBy: job.userTurn.id, revisionHash: modules.hashText(input) });
    }
    return { saved: task, text: source.text };
  }

  function begin(job, runId, resume) {
    var task = resume ? modules.clone(resume.saved) : {
      v: 1, id: runId, revision: 1, chat: job.key, source: job.userTurn.id, sourceHash: modules.hashText(job.userTurn.text)
    };
    task.runId = runId;
    task.thread = job.thread;
    task.resumed = !!resume;
    return task;
  }

  modules.pendingOutcome = pending;
  modules.beginOutcome = begin;
})(typeof globalThis !== 'undefined' ? globalThis : window);
