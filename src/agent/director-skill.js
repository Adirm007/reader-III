(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  function directorSkillPackage(director, jobs) {
    var name = 'volume-director';
    var description = modules.promptText('kb.volume-director.summary');
    var actions = {
      activate: ['开卷', director.activate], patrol: ['巡检', director.patrolNow],
      restructure: ['重构', director.restructureNow], pause: ['暂停', director.pause],
      resume: ['恢复', director.resume], finish: ['归档', director.finish]
    };
    var manifest = {
      schema: 'reader-ii-skill/1', name: name, title: '导演', version: modules.READER_AGENT_VERSION,
      description: description, scope: 'chat', defaults: { enabled: false }, storage: { root: 'ws:/director' },
      models: { planner: { follow: 'director', knowledge: 'director-planner', kind: 'director' },
        patrol: { follow: 'director', knowledge: 'director-patrol', kind: 'director_judge' } },
      slots: [{ key: 'director', label: '导演简报', position: 4, depth: 1, order: 300, role: 0 }],
      /* 收楼后巡检的触发表：这些宿主事件由运行时的总线订阅，交给调度器去抖合并；生成开始撤掉还没开跑的那一次。 */
      hooks: [{ id: 'inspect', on: 'after_reply', mode: 'background', per: 'round', debounceMs: 1500, concurrency: 'queue', failLimit: 3,
          rearm: ['GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED'],
          hold: ['GENERATION_STARTED'], steps: [] },
        { id: 'brief', on: 'before_generation', mode: 'instant', steps: [] }],
      actions: Object.keys(actions).map(function (id) { return { id: id, label: actions[id][0], steps: [] }; })
    };
    return {
      manifest: manifest, builtin: true, hostManaged: true,
      files: { 'skill.json': JSON.stringify(manifest, null, 2), 'SKILL.md': '---\nname: ' + name + '\ndescription: ' + description + '\n---\n' },
      status: director.getStatus,
      enable: function (level, value) {
        return level === 'global' ? director.saveSettings({ enabled: value === true }) : director.setChatEnabled(value);
      },
      run: function (id, input, options) {
        if (options && options.dryRun) return { action: id, state: director.getStatus(), dryRun: true };
        if (id === 'brief') return director.briefFor(input && input.type);
        if (id === 'inspect') return director.patrolNow(input && input.note);
        if (!Object.prototype.hasOwnProperty.call(actions, id)) throw new Error('未知动作 ' + id);
        return actions[id][1](input);
      },
      runs: function () {
        var board = jobs || (root.ReaderIII && root.ReaderIII.jobs);
        return board ? board.list().filter(function (job) { return job.owner === 'director'; }) : [];
      }
    };
  }

  modules.directorSkillPackage = directorSkillPackage;
})(globalThis);
