(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var slots = Object.create(null);
  var TEXT = {
    'ui.skills.empty': '暂无可展示的内容。有进行中的任务、待批准操作、运行记录，或包内定义了钩子、动作与导出时，会显示在这里。',
    'ui.skills.new': '新建行为包可从空白骨架起步、复制现有 Skill 改写，或点「导入文件」载入 .skill.json 包。导入前会列出声明权限与高危步骤供核对，导入的包默认不启用；名称仅支持小写字母、数字与连字符，重名时再点一次「创建」即可覆盖。',
    'ui.skills.files': 'skill.json 定义钩子、步骤、设置、模型与槽位；SKILL.md 写说明（也供夜梦助手查阅）；prompts/*.md 放提示词，scripts/*.js 放脚本，data/* 放初始数据，ui/* 放可选的自定义前端（悬浮球与面板）。点「保存」立即校验并热重载，错误按字段路径列在下方。',
    'ui.skills.assistant': '这里列的是夜梦助手对话时按需查阅的知识。来源分为内置、自定义、覆盖内置、行为包与插件；停用后不进【知识】目录，skill 与 kb:/ 也无法读取（导演自己读的两份不受影响）。可编辑、导出、删除自定义项或恢复内置；顶部「新建」可新建助手技能，底部「导入」支持知识包与单个 SKILL.md。',
    'ui.skills.assistant-edit': '名称用作目录标识（小写字母、数字与连字符，编辑时不可改）；一句话说明会出现在【知识】目录，决定助手何时调取；正文即助手调用 skill 时读到的内容。编辑内置项会存成工作区覆盖（原联网参考文件与其余 frontmatter 键保留），删掉即恢复内置；重名时需再点一次「保存」。',
    'ui.skills.assistant-import': '导入内容已从 frontmatter 预填，可先过目并修改，点「保存」后才会写入工作区。知识包附带的参考文件列在下方，保存时会一并写入同一目录。',
    'guide.skills.body': 'Skill 页把「行为包」与「助手技能」收在同一处管理。行为包存放在工作区 ws:/skills/<名>/，由 skill.json 定义钩子、步骤与去向，可在发消息、生成前、收楼后、消息变动、切聊天、定时或自定义事件时自动执行，也能由手动动作、斜杠命令 /skill3 或助手工具触发；步骤支持采集楼层、读写文件、检索、调模型、运行带私有工作台的 Agent、执行沙箱/页面脚本、写变量、注入动态槽位（位置在「设置 → 正文提示词位置」调整）以及按模板向世界书建档。每个行为包可按「全局 / 这张卡 / 聊天」三层独立开关，写入与危险操作一律走夜梦助手现有权限体系，后台需确认的操作会进入该包的「运行」卡等待批准，并记入「改动记录」可撤销；运行参数（全局暂停、后台并发、阻塞超时与浮窗模式）在「设置 → Skill 运行」配置。单卷群像导演本身即作为内置行为包 volume-director 运行。切换条中的「助手技能」管理夜梦助手对话时按需查阅的 SKILL.md 知识，支持逐项启停（停用后不进【知识】目录，skill 与 kb:/ 均读不到；导演自带的两份不受影响）、覆盖编辑、恢复内置以及单文件导入导出；修改工作区文件后会自动校验并热重载。',
    'readme.skills': '在「夜梦助手 → Skill」页可管理行为包与助手技能。行为包存于 `ws:/skills/<名>/`，用 `skill.json` 在生成前、收楼后、消息变动等时机编排模型、脚本、槽位注入与世界书读写，支持三层开关、试运行与热重载（单卷群像导演即内置包）。同页「助手技能」管理夜梦按需查阅的知识，支持启停、编辑与导入导出，也可用 `/skill3` 命令操作。',
    'docs.skills': 'Skill 运行时将声明式行为包（工作区 `ws:/skills/<name>/skill.json`）与代码型包（扩展通过 `ReaderIII.skills.register()` 注册，内置 `volume-director` 导演即此类）纳入同一套加载、调度、槽位注入、权限与看板体系。它与第 3 节的「知识（助手技能）」共用 `ws:/skills/<name>/` 名字空间：含 `skill.json` 的目录作为行为包由运行时接管（其 `SKILL.md` 仍登记进知识目录，简介优先取 `skill.json` 的 `description`）；不含 `skill.json` 的目录则是纯知识，同目录下的其余文件自动挂为 `kb:/<name>/…` 参考文件。\n\n'
      + '运行时由三层组成：**事件总线**订阅酒馆与窗口事件，自动滤掉预演（`dryRun`）、正文生成中嵌套的 `quiet` 等辅助帧、Skill 自身写入或模型请求引发的回环事件以及流式中断的半截楼层；**调度器**对钩子执行 `when` 预判（不成立时不挂任务牌、不留运行记录）、去抖合并、同包单飞、全局后台并发上限、连续失败自动暂停，以及阻塞钩子的硬超时放行与手动「放行」；**步骤引擎**顺序解释声明式步骤（采集、读取、检索、模型/Agent、沙箱或页面脚本、工具、跨包调用与分支循环）并落到各去向（动态槽位、VFS 文件、改楼、提示词副本改写、变量、世界书等）。涉及楼层派生产出（槽位、台账段落、`anchored` 状态）时，一律锚定到楼层内容与前文指纹，删楼、改楼或 Swipe 后按包声明的 `anchors` 策略自动清理或重算。\n\n'
      + '安全边界完全复用夜梦助手现有的权限档位、确认方式、规则与改动记录，不在权限体系之外另设特例：只读操作按规则放行，写入、危险或联网操作经共享执行器（`tool-exec.js`）判定；后台钩子遇到 `ask` 决策时挂起并进入该 Skill 的「运行」待批准队列，批准「以后允许」则自动生成仅对该包生效的 `allow` 规则。下表按模块列出完整的技术参考。',
    'kb.skill-authoring.body': '正文以 knowledge/skill-authoring/SKILL.md 为准（构建时内联至 modules.SKILL_AUTHORING）。',
    'kb.skill-authoring.summary': '编写、修改与调试 Reader-III Skill 行为包：ws:/skills/<名>/ 目录布局、skill.json 清单规范、钩子与步骤去向、表达式模板、校验试跑与排错',
    'kb.volume-director.summary': '内置单卷群像导演行为包：开卷勘察并编撰单卷动态大纲，每轮正文前注入《导演简报》，收楼后由场记判定 L0/L1/L2 偏移并在破局时重构后续；支持开卷、巡检、重构、暂停、恢复与完结归档。',
    'slash.skill': '管理并运行 Reader-III Skill 行为包。用法：/skill3 list（列出已加载的行为包）；/skill3 run <名> [动作] [输入]（运行指定动作或首个入口）；/skill3 on <名> 或 off <名>（开关当前聊天的启用状态）；/skill3 status <名>（查看启用层级与最近运行状态）。',
    'prompt.contract.tags': '## 输出格式约束\n请只输出约定的 XML 风格标签块，每个标签必须用 `<标签名>…</标签名>` 完整闭合；必填标签（required）不可缺失或留空，标签之外不要附加寒暄、解释或代码围栏。本次允许与必填的标签清单见下方 JSON：',
    'prompt.contract.json': '## 输出格式约束\n请只输出一个合法 JSON 值：不要使用代码围栏，不要在前后添加任何多余说明。字段名、类型、枚举值、取值范围及必填项须严格符合下方 JSON Schema：',
    'prompt.retry.format': '上一轮输出未通过格式校验，请直接按约定格式修正并重新输出完整结果，不要道歉或解释原因。具体错误如下：',
    'prompt.skill.report': '已自动重载刚修改的 Skill 并完成校验（结果见下）；若 ok 为 false，请按 errors 路径继续修正：',
    'prompt.agent.contract': '## 工具使用与交付契约\n需要查阅、核实资料或操作环境时，请直接发起工具调用，不要只口头描述计划而不行动，也不要在未查证时臆断。收集到足够依据后，停止调用工具并直接输出最终结果；最终回复须完整满足本次输出约定：\n${data}',
    'prompt.agent.workspace': '## 私有草稿工作台\n本次会话配有仅供当前运行与断点使用的私有工作台（不改动酒馆或工作区文件）：可用 draft_read 查看槽位总览或正文，draft_write 写入或追加（长内容建议分次 append，每次写入立即随断点保存），draft_edit 精确局部替换，draft_check 查看各槽位字数。工作台仅用于跨轮次暂存笔记或草稿，最终仍须在回复里按交付约定输出完整结果。可用槽位见下：',
    'prompt.agent.resume': '（继续）',
    'prompt.agent.salvage': '【系统提示 · 断流续写】你上一条回复在传输途中断开，已收到的半截内容已接在上方历史中（字数与原因见下）。请紧接中断处继续完成剩余内容，不要从头重复已经写出的部分；若配有工作台，也可先将内容写入工作台再完成最终交付。',
    'prompt.agent.final': '【系统提示 · 最终交付】本次会话已停止提供工具调用（reason 为 no_progress 表示重复或无效调用被拦截，step_limit 表示工具轮数已用完；下方附当前工作台槽位概况）。请不要再尝试调用工具，立即基于已查到的全部资料与工作台内容，直接按输出约定给出完整最终结果。',
    'prompt.agent.retry': '【交付质检未通过】刚才提交的最终交付不符合输出约定（具体错误见下）。请直接针对错误修正并按约定格式重新输出完整结果；若需要核实资料，可先调用工具再重新交付。',
    'prompt.agent.compact': '【工作台进度 · 上下文已压缩】较早的对话与工具调用记录已因窗口限制被压缩折叠，但私有工作台里的内容保持完好（各槽位当前字数见下）。需要核对时请用 draft_read 查看，直接从当前进度继续推进，不要从头重写已完成的内容。',
    'prompt.agent.fold_draft': '（此前提交的一版交付稿因未通过质检已被折叠以节省上下文，具体问题见下方打回提示。）',
    'prompt.agent.fold_result': '…（较早的工具结果已截短以节省上下文，如需完整内容可再次调用对应读取工具。）',
    'prompt.agent.fold_batch': '（已折叠一轮较早的工具调用与结果以节省上下文；若涉及工作台写入，工作台里的最新内容不受影响，可用 draft_read 查看。被折叠的工具列表见下：）',
    'prompt.agent.continue': '（较早的交互记录已折叠，请基于上下文已有资料继续推进当前任务。）',
    'prompt.agent.blind': '（系统提示：本次会话已配备可用工具，你可以直接调用工具查阅或核实所需资料。请立即发起实际工具调用，不要推说看不了或没有工具。）',
    'prompt.agent.stalled': '（系统提示：上一条回复没有发出任何工具调用。如需继续查证或操作，请立即发起工具调用；若已有足够依据，请直接按输出约定交付最终结果。）',
    'prompt.agent.denied': '未执行：你调用了本次会话未开放的工具。只能调用已声明的可用工具，被拒工具名与可用工具清单见下：',
    'prompt.agent.grace_denied': '未执行：常规工具轮数已用完，当前收尾阶段只允许调用私有工作台工具（draft_read / draft_write / draft_edit / draft_check），其他工具不再执行。请基于已有资料尽快完成整理并按约定交付。',
    'prompt.agent.reused': '未重复执行：完全相同的调用结果已在上文对话记录中（若含 draft:true 表示此后工作台未曾改动），请直接复用已有结果，避免无效空转。对应调用见下：',
    'prompt.agent.truncated': '（上一条回复中有一个工具调用块未写完，未能执行。请重新发起该调用——若写入文本过长，可改用 draft_write 的 append 模式分块写入；或直接基于现有资料交付结果。）',
    'prompt.agent.grace': '【系统提示 · 进入收尾轮】常规工具轮数已用完，因私有工作台已有内容，现额外提供若干轮收尾：期间仅允许调用工作台工具（draft_read / draft_write / draft_edit / draft_check），其余工具不再执行。请用它们完成整理，随后在最终回复中按输出约定交付完整结果。剩余轮数与槽位概况见下：',
    'tool.skill_list.summary': '列出当前已加载的全部 Skill 行为包（含内置与工作区包），返回包名、标题、来源、动作 id 列表与加载错误。需要了解已有行为包或检查加载异常时调用。',
    'tool.skill_status.summary': '查询指定 Skill 行为包的运行状态：全局/卡/聊天三层启用情况、暂停状态、因连续失败自动暂停的钩子、生效设置、最近一次运行记录，以及前端面板此刻收到的数据（frontend）。',
    'tool.skill_status.param.name': '要查询的 Skill 行为包名称（小写字母、数字与连字符，如 volume-director）。',
    'tool.skill_validate.summary': '按 reader-ii-skill/1 规范静态校验一个 Skill 行为包或清单对象，返回 ok、字段级 errors 与高危步骤 risks；适合写入工作区前的预检，不会改动文件。',
    'tool.skill_validate.param.bundle': '待校验的 JSON 对象：完整包（含 format 与 files）或单个 skill.json 清单对象。',
    'tool.skill_run.summary': '手动触发指定 Skill 行为包的某个动作、导出或钩子并返回最终结果。仅在用户要求运行或测试时调用；未明确要改写酒馆数据时先设 dryRun=true 试跑。',
    'tool.skill_run.param.name': '要运行的 Skill 行为包名称（须先已加载且无清单错误）。',
    'tool.skill_run.param.action': '要触发的动作、导出或钩子 id；留空时默认执行该包定义的第一个入口。',
    'tool.skill_run.param.input': '传给本次运行的输入数据（JSON 值，在步骤模板中通过 input 访问）；无需输入时可省略。',
    'tool.skill_run.param.dryRun': '布尔值；true 时仅试运行并记录写入预览，不实际落盘、注入或改动外部数据，默认 false。',
    'tool.draft_read.summary': '查看本次运行的私有工作台（仅临时草稿，不读写酒馆或工作区文件）。不传 file 返回全部槽位的名称与字数总览；传 file 返回该槽位的完整正文。',
    'tool.draft_read.param.file': '要读取的槽位名；留空则返回全部槽位总览。可选槽位见下：',
    'tool.draft_write.summary': '向私有工作台指定槽位写入文本并随断点保存（不改动酒馆或工作区文件）。支持整份覆盖或末尾追加，长文本建议分次追加。',
    'tool.draft_write.param.file': '要写入的槽位名（须为本次声明的槽位之一）。可选槽位见下：',
    'tool.draft_write.param.content': '要写入槽位的文本内容。',
    'tool.draft_write.param.mode': '写入模式：replace（默认，整份覆盖）或 append（直接接在现有内容末尾追加）。',
    'tool.draft_edit.summary': '精确替换私有工作台指定槽位中的一段原文并随断点保存。适合局部修订，old 须与原文完全一致且默认唯一匹配。',
    'tool.draft_edit.param.file': '要修改的槽位名。可选槽位见下：',
    'tool.draft_edit.param.old': '要被替换的原文片段，须与槽位内现有文本完全一致。',
    'tool.draft_edit.param.new': '替换成的新文本；省略或传空字符串即删除匹配片段。',
    'tool.draft_edit.param.all': '布尔值；true 时替换槽位内全部匹配处，默认 false（要求原文唯一匹配）。',
    'tool.draft_check.summary': '查看私有工作台全部槽位的当前字数统计（JSON 列表），用于核对已写入进度。'
  };
  function slot(key, audience, where, purpose, limit, vars, prefix, ref) {
    slots[key] = { text: Object.prototype.hasOwnProperty.call(TEXT, key) ? TEXT[key] : '⟦待写:' + key + '⟧', for: audience, where: where, purpose: purpose,
      limit: limit, vars: vars || [], format: '纯文本；变量按 \u0024{变量名} 代入；不用酒馆宏或 EJS', staticPrefix: !!prefix, ref: ref };
  }
  slot('ui.skills.empty', 'user', 'Skill 运行卡片', '没有运行记录时的说明', 100, [], false, 'ui-director.js');
  slot('ui.skills.new', 'user', '新建 Skill', '空白骨架与复制入口说明', 180, [], false, 'ui-director.js');
  slot('ui.skills.files', 'user', 'Skill 文件卡片', '包文件编辑与校验的说明', 180, [], false, 'ui-director.js');
  slot('ui.skills.assistant', 'user', 'Skill 页「助手技能」卡片', '这一块列的是夜梦助手对话时按需调取的知识：来源标记的含义、启用开关（停用的不进【知识】目录，skill 与 kb:/ 也读不到）、编辑、恢复内置、导入导出', 180, [], false, 'src/agent/skills.js');
  slot('ui.skills.assistant-edit', 'user', 'Skill 页「新建 / 编辑助手技能」卡片', '名称、一句话说明（进【知识】目录的那一句）与正文（skill 读到的内容）各写什么；编辑内置的会存成工作区里的覆盖，删掉即恢复内置', 180, [], false, 'knowledge/*/SKILL.md');
  slot('ui.skills.assistant-import', 'user', 'Skill 页「导入助手技能」卡片（预填后待保存）', '导入的内容先在这里过目、可改，点保存才写进工作区；参考文件一并写入', 120, [], false, 'src/agent/skills.js');
  slot('guide.skills.body', 'user', 'ui-guide.js', '说明页 Skill 章节', null, [], false, 'docs/开发者指南.md');
  slot('readme.skills', 'user', 'README.md', '项目首页的 Skill 简介', 200, [], false, 'docs/开发者指南.md');
  slot('docs.skills', 'user', 'docs/开发者指南.md', '运行时技术参考前的导读', null, [], false, '同文件接口表');
  slot('kb.skill-authoring.body', 'model', 'knowledge/skill-authoring/SKILL.md', '让助手按接口参考编写行为包', null, [], true, 'docs/开发者指南.md');
  slot('kb.skill-authoring.summary', 'model', 'knowledge/skill-authoring/SKILL.md', '知识目录的一句话简介', 120, [], true, 'docs/开发者指南.md');
  slot('kb.volume-director.summary', 'model', '内置行为清单', '内置包说明', 120, [], true, 'knowledge/director-planner/SKILL.md');
  slot('slash.skill', 'user', '酒馆 /skill3', '斜杠命令帮助', 200, [], false, 'docs/开发者指南.md');
  slot('prompt.contract.tags', 'model', '步骤 system', '标签输出约束，标签清单由程序附上', 300, ['tags', 'required'], true, 'director-core.js JUDGE_CONTRACT');
  slot('prompt.contract.json', 'model', '步骤 system', 'JSON 输出约束，schema 由程序附上', 300, ['schema'], true, 'director-core.js JUDGE_CONTRACT');
  slot('prompt.retry.format', 'model', '模型重试消息', '告知上一轮的格式错误', 200, ['error'], false, 'director-core.js');
  slot('prompt.skill.report', 'model', 'tool-exec.js：写入 ws:/skills/<名>/ 之后的工具结果末尾（后面紧跟程序生成的校验结果 JSON）', '告诉助手后面是这个包重载后的校验结果，有错要接着改', 80, [], false, 'src/agent/tools.js 里既有工具结果的说法');
  var notes = { contract: '工具交付契约', workspace: '私有工作台说明', resume: '断点续跑', salvage: '断流抢救', final: '收尾轮', retry: '交付质检反馈', compact: '上下文压缩',
    fold_draft: '上下文压缩：被打回的旧稿折叠成的那一句', fold_result: '上下文压缩：截短的较早工具结果末尾', fold_batch: '上下文压缩：折叠掉的一轮工具调用',
    continue: '上下文压缩：折叠之后请它接着推进', blind: '模型推说看不了时的提醒', stalled: '回复没有发出工具调用时的提醒',
    denied: '调用了没登记的工具', grace_denied: '收尾轮里调用了工作台以外的工具', reused: '重复调用、结果已在上文时的提醒',
    truncated: '工具块没写完时的提醒', grace: '轮数用完、工作台已有内容时进入收尾轮' };
  Object.keys(notes).forEach(function (id) {
    slot('prompt.agent.' + id, 'model', 'agent-loop.js', notes[id], 400, ['data'], id === 'contract' || id === 'workspace', 'director-core.js');
  });
  var params = { skill_list: [], skill_status: ['name'], skill_validate: ['bundle'], skill_run: ['name','action','input','dryRun'],
    draft_read: ['file'], draft_write: ['file','content','mode'], draft_edit: ['file','old','new','all'], draft_check: [] };
  Object.keys(params).forEach(function (name) {
    slot('tool.' + name + '.summary', 'model', '夜梦助手工具箱', name + ' 工具用途与调用条件', 180, [], true, 'src/agent/tools.js');
    params[name].forEach(function (param) {
      slot('tool.' + name + '.param.' + param, 'model', '夜梦助手工具参数', name + '.' + param + ' 类型与含义', 120, [], true, 'docs/开发者指南.md');
    });
  });
  function substitute(key, vars) {
    var row = modules.SKILL_COPY[key];
    if (!row) throw new Error('未登记的文案 ' + key);
    return row.text.replace(/\$\{([\w]+)\}/g, function (all, field) {
      return vars && Object.prototype.hasOwnProperty.call(vars, field) ? String(vars[field]) : all;
    });
  }
  function copy(key, vars) {
    return substitute(key, vars).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function promptText(key, vars, userName) {
    var core = modules.directorCore;
    var text = substitute(key, vars);
    return core.neutralizeMacros(core.expandUser(text, userName || vars && vars.user));
  }
  modules.SKILL_COPY = slots;
  modules.copy = copy;
  modules.promptText = promptText;
})(typeof globalThis !== 'undefined' ? globalThis : window);
