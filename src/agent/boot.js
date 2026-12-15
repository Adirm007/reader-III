(function (root) {
  'use strict';

  /*
   * 扩展包（reader-iii.ext.js）的启动入口：装配环境 → 记忆 → Agent 内核 → 正文提示词槽位 → 分卷导演与 Skill → 面板，挂到宿主窗口的 ReaderIII 上。
   * 重复加载是安全的：已经有实例就什么都不做。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var SETTINGS_NAMESPACE = 'reader_iii';
  var instance = null;

  /* 只占 ReaderIII 这一个全局名：Reader-II 的 ReaderAgent / ReaderMemory 不碰，两个扩展可以同时装。 */
  function publish(host, api) {
    host.ReaderIII = api;
    return api;
  }

  function boot() {
    var env = modules.createEnv(root);
    var host = env.host;
    /* 已经启动过（例如入口脚本被再次执行）：保留运行中的助手及其对话、订阅。 */
    if (instance) return publish(host, instance);
    var existing = host.ReaderIII;
    if (existing && existing.ready === true && existing.agent && typeof existing.agent.open === 'function') {
      instance = existing;
      return instance;
    }

    var kit = modules.createHostKit(env);
    var llm = modules.createLlmGateway(env);
    var history = modules.createThreadHistory(env, kit);
    var memory = modules.createMemorySystem(env, llm, kit, history);
    var store = modules.createStore(env);
    var journal = modules.createJournal(store);
    var vfs = modules.createVfs({ journal: journal });
    var registry = modules.createRegistry();
    var probe = modules.installPageProbe(env);
    var agent = null, ui = null;
    /* 联网、MCP、后端伴侣（交接 0.6 乙组）。密钥只在本机；三者的设置是助手设置里的 web / mcp / companion 三段。 */
    var secrets = modules.createSecrets(env);
    var agentSettings = function () { return agent ? agent.getSettings() : {}; };
    var companion = null, mcp = null, web = null;
    var net = modules.createNet(env, kit, { secrets: secrets, settings: function () { return agentSettings().web; }, companion: function () { return companion; } });
    companion = modules.createCompanionClient(env, kit, {
      net: net, secrets: secrets, version: modules.READER_AGENT_VERSION,
      settings: function () { return agentSettings().companion; },
      allowed: function () { return agentSettings().mode === 'device'; }
    });

    /* 设置随酒馆账号走（extension_settings）；拿不到时退回 localStorage。 */
    var settingsIo = {
      read: function () {
        var ctx = kit.context();
        var bag = ctx && ctx.extensionSettings && ctx.extensionSettings[SETTINGS_NAMESPACE];
        if (bag && modules.isObject(bag.agent)) return bag.agent;
        return kit.localRead('reader_iii_agent_settings_v1', {});
      },
      write: function (value) {
        kit.localWrite('reader_iii_agent_settings_v1', value);
        var ctx = kit.context();
        if (!ctx || !ctx.extensionSettings) return;
        ctx.extensionSettings[SETTINGS_NAMESPACE] = Object.assign({}, ctx.extensionSettings[SETTINGS_NAMESPACE], { agent: value });
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
      }
    };

    function describeEnv() {
      var ctx = kit.context() || {};
      var version = '';
      try { version = host.TavernHelper && typeof host.TavernHelper.getTavernHelperVersion === 'function' ? host.TavernHelper.getTavernHelperVersion() : ''; } catch (error) { version = ''; }
      return {
        reader_iii: modules.READER_AGENT_VERSION, carrier: env.carrier,
        tauritavern: !!host.__TAURITAVERN__, tavern_helper: host.TavernHelper ? version || true : false,
        mobile: /Android|iPhone|iPad|Mobile/i.test(String(host.navigator && host.navigator.userAgent || '')),
        character: ctx.name2 || '', chat_length: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
        plugins: agent ? agent.listConnectors().map(function (item) { return item.title; }) : [],
        permission: agent ? agent.permissions.describe() : ''
      };
    }

    var builtins = modules.installBuiltinProviders(vfs, env, kit, { store: store, probe: probe, describeEnv: describeEnv, memory: memory }) || {};
    modules.installCoreTools(registry, { vfs: vfs, env: env, kit: kit });
    web = modules.installWebTools(registry, vfs, env, kit, { net: net, secrets: secrets });
    modules.installDeviceTools(registry, vfs, env, kit, { companion: companion });

    var legacy = modules.createAgentTools(env, kit, {
      memory: memory,
      openUi: function (tab) { return ui ? ui.open(tab) : null; }
    });
    modules.adoptLegacyTools(registry, legacy);
    var skills = modules.installSkills(registry, vfs, env, store, kit);
    var connectors = modules.installConnectors(registry, env, kit, agentSettings, vfs);

    agent = modules.createAgent(env, llm, kit, memory, {
      history: history, registry: registry, vfs: vfs, journal: journal, connectors: connectors, settingsIo: settingsIo, apiTier: legacy.apiTier,
      requestMoreRounds: function (request) { return ui ? ui.requestMoreRounds(request) : 0; },
      skillRuntime: function () { return runtime; },
      packState: function (name) {
        var status = runtime && runtime.status(name);
        return status ? { enabled: status.enabled, panel: panelState(name) } : null;
      },
      envLines: function () { return [web ? web.brief() : '', mcp ? mcp.brief() : '', companion.brief()]; }
    });
    mcp = modules.createMcp(env, kit, {
      registry: registry, net: net, secrets: secrets, store: store, version: modules.READER_AGENT_VERSION,
      companion: function () { return companion; },
      settings: function () { return agentSettings().mcp; },
      save: function (value) { agent.saveSettings({ mcp: value }); }
    });
    /* 与面板共用同一套切换约束。运行中的自动交接由引擎在自己的检查点完成。 */
    var threadActions = {
      ready: history.ready, refresh: history.refresh, list: history.list, currentId: history.currentId, canRun: history.canRun,
      isUnbound: history.isUnbound, persistent: history.persistent,
      checkpoint: history.checkpoint
    };
    ['create', 'select', 'remove'].forEach(function (action) {
      threadActions[action] = async function (value) {
        if (agent.isBusy()) throw new Error('请先停止当前任务，再切换或删除对话');
        var result = await history[action](action === 'create' ? undefined : value);
        if (agent.resetThreadState) agent.resetThreadState();
        if (ui && ui.refreshThreads) ui.refreshThreads();
        return result;
      };
    });
    agent.threads = threadActions;
    /* 设置被别处改了（面板、助手自己）时，MCP 工具箱跟着重新登记。 */
    agent.onChange(function (reason) { if (reason === 'settings') { try { mcp.sync(); } catch (error) { /* 登记失败不影响别的 */ } } });
    registry.on('run:start', kit.prepareWorldbooks);
    /* 之前放行过、或已经开到「设备全权」时，每轮开始前看一眼伴侣在不在（一分钟内不重复）；别的用户不会因此多发请求。 */
    registry.on('run:start', function () {
      if (companion.hasSaved() || agent.getSettings().mode === 'device') return companion.status(false);
      return null;
    });
    var updates = modules.createUpdater(env, kit);
    /*
     * 分卷导演：助手的后台子能力，有自己的锁与状态。
     * 它干活时在任务看板上挂牌子（jobs），状态浮窗（jobFloat）只读这块看板。
     * prompt 是正文提示词的槽位运行时（reader-prompt.js）：导演往它那里登记「导演简报」这一槽，行为包登记各自的注入槽。
     */
    var jobs = modules.createJobBoard();
    var jobFloat = null;
    var director = null;
    var packDock = null;
    var prompt = null;
    try { prompt = modules.createPromptRuntime({ kit: kit }, env); } catch (error) { env.console.error('[ReaderIII] 正文提示词模块启动失败', error); }
    function promptRuntime() { return prompt; }
    /* 浮窗每次重画都要问一遍，所以只读运行时存着的账号级设置（Skill 页配置默认就存在这里），不走 status() 那一整套。 */
    function packFloatOff(name) {
      try {
        var all = runtime.getSettings().settings, row = all && all[name];
        if (row && typeof row.statusFloat === 'boolean') return row.statusFloat === false;
        /* 没存过：照包清单里的默认值。 */
        var item = runtime.get(name), rows = item && item.manifest && item.manifest.settings || [];
        return rows.some(function (r) { return r.key === 'statusFloat' && r.default === false; });
      } catch (error) { return false; }
    }
    var runtime = modules.createSkillRuntime({ env: env, kit: kit, llm: llm, vfs: vfs, agent: agent, registry: registry, journal: journal,
      jobs: jobs, prompt: promptRuntime, open: function (name) { if (ui) ui.open('skills', name); } });
    try {
      director = modules.createDirector(env, kit, llm, {
        vfs: vfs, registry: registry, skills: skills, connectors: connectors, permissions: agent.permissions, journal: journal, jobs: jobs, agent: agent,
        prompt: promptRuntime, onHost: runtime.onHost, hooks: runtime.control('volume-director'), paused: function () { return runtime.getSettings().paused; },
        openTab: function (tab) { return ui ? ui.open(tab) : null; }
      });
    } catch (error) { env.console.warn('[ReaderIII] 分卷导演启动失败', error); }
    if (director) runtime.register(modules.directorSkillPackage(director, jobs));
    /* 防剧透确认框：导演页那四处与 Skill 页「数据」卡共用一个；解锁只对当前聊天、这次页面会话有效。 */
    var spoiler = modules.createSpoilerGate ? modules.createSpoilerGate(env, kit, { theme: modules.readerTheme }) : null;
    function panelState(name) {
      return packDock ? { shown: packDock.shown(name), visible: packDock.visible(name), custom: packDock.custom(name), why: packDock.why(name) } : null;
    }
    var removeSkillEntries = modules.installSkillEntries(runtime, registry, env, kit, {
      /* skill_status 附上前端此刻收到的数据（ReaderPack.state），助手写自定义前端时照着它来。 */
      frontend: function (name) { return packDock ? packDock.view(name) : null; },
      panel: panelState
    });
    var customization = modules.installAssistantSpace(vfs, agent, runtime, function () { return packDock; },
      function () { return ui ? ui.inspect() : { open: false }; });
    ui = modules.createAgentUi(env, kit, agent, memory, llm, {
      customization: customization,
      updates: updates,
      netUi: function (panel) { return modules.createNetUi(env, kit, agent, { net: net, secrets: secrets, mcp: mcp, companion: companion, web: web }, panel); },
      director: director, jobs: jobs, skills: runtime, knowledge: skills, spoiler: spoiler,
      packUi: function () { return packDock; },
      float: function () { return jobFloat; }
    });
    try {
      jobFloat = modules.createJobFloat(env, jobs, {
        isDialogOpen: function () { return ui.isOpen(); },
        dialogShell: function () { return ui.shell(); },
        /* 助手窗口正停在导演页时不重复显示：那一页自己就有完整的进度与日志。 */
        isSuppressed: function (job) { return ui.isOpen() && ui.currentTab() === 'director' && ui.skillOwner() === job.owner; },
        getTheme: function () { return ui.theme(); },
        /*
         * 行为包的牌子：它自己的悬浮球就在页面上时不挂（球与面板写着同样的状态，再挂一张是重复，12-04 用户定）；
         * 球不在（面板显隐关着、这个聊天没在用）时照挂，除非它的「工作状态浮窗」（statusFloat，默认开）关了。导演不受影响。
         */
        getMode: function (job) {
          if (job.owner !== 'director' && (packFloatOff(job.owner) || packDock && typeof packDock.onScreen === 'function' && packDock.onScreen(job.owner))) return 'off';
          return director && job.owner === 'director' ? director.getSettings().floatMode : runtime.getSettings().floatMode;
        }
      });
      if (director) director.onChange(function (reason) { if (reason === 'settings') jobFloat.sync(); });
      runtime.on('change', function () { jobFloat.sync(); });
    } catch (error) { env.console.warn('[ReaderIII] 状态浮窗启动失败', error); }
    /* 行为包的悬浮球与面板（ui-packs.js）：通用包走默认排布或它自带的 ui/ 前端；代码型包可以登记自己的原生前端。 */
    try {
      packDock = modules.createPackDock(env, kit, { runtime: runtime, vfs: vfs, jobs: jobs, open: function (name) { if (ui) ui.open('skills', name); } });
      /* 某个包的悬浮球出现或收起：状态浮窗跟着决定挂不挂它的牌子（见上面的 getMode）。 */
      if (jobFloat && typeof packDock.on === 'function') packDock.on(function () { jobFloat.sync(); });
    } catch (error) { env.console.warn('[ReaderIII] 行为包前端启动失败', error); }

    connectors.refresh();
    try { memory.install(); } catch (error) { env.console.warn('[ReaderIII] 记忆系统启动失败', error); }
    skills.loadUserSkills().catch(function () { /* 工作区不可用时没有用户知识 */ });
    mcp.load().catch(function () { /* 没有缓存就等用户点刷新 */ });

    /* 导演挂在助手下面（ReaderIII.agent.director），也直接挂在 ReaderIII 上；看板一并给出来，别的后台功能可以共用浮窗。 */
    agent.director = director;
    var api = {
      version: modules.READER_AGENT_VERSION, ready: true, carrier: env.carrier,
      agent: Object.assign(agent, { open: ui.open, close: ui.close }),
      director: director, jobs: jobs, skills: runtime, knowledge: skills, packUi: packDock, prompt: prompt,
      memory: memory, kit: kit, llm: llm, vfs: vfs, updates: updates, mcp: mcp, companion: companion, net: net,
      dispose: function () {
        try { if (jobFloat) jobFloat.dispose(); } catch (error) { /* ignore */ }
        try { if (spoiler) spoiler.dispose(); } catch (error) { /* ignore */ }
        try { if (packDock) packDock.dispose(); } catch (error) { /* ignore */ }
        try { if (director) director.dispose(); } catch (error) { /* ignore */ }
        removeSkillEntries(); runtime.dispose();
        try { ui.dispose(); } catch (error) { /* ignore */ }
        try { memory.dispose(); } catch (error) { /* ignore */ }
        try { if (prompt) prompt.dispose(); } catch (error) { /* ignore */ }
      }
    };
    instance = api;
    publish(host, api);
    runtime.start().catch(function (error) { env.console.warn('[ReaderIII] Skill 初始化', error); });

    /* 比我们早加载的插件可以把登记动作排进 __ReaderIIIQueue，这里统一执行。 */
    var queue = Array.isArray(host.__ReaderIIIQueue) ? host.__ReaderIIIQueue.splice(0) : [];
    host.__ReaderIIIQueue = { push: function (task) { try { task(api); } catch (error) { env.console.warn('[ReaderIII] 插件登记失败', error); } } };
    queue.forEach(function (task) { host.__ReaderIIIQueue.push(task); });
    try { host.dispatchEvent(new host.CustomEvent('reader-iii:ready', { detail: { version: api.version } })); } catch (error) { /* ignore */ }
    env.console.info('[ReaderIII] 夜梦助手就绪', api.version, env.carrier);
    return api;
  }

  modules.bootReaderIII = boot;
  /* 正在运行的实例（还没启动或启动失败时是 null）。入口脚本在 window.ReaderIII 被别的脚本拿掉时靠它找回，不会因此再启动一次。 */
  modules.runningReaderIII = function () { return instance; };
  if (root.__READER_III_NO_AUTOBOOT__ !== true) {
    try { boot(); } catch (error) { (root.console || console).error('[ReaderIII] 启动失败', error); }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
