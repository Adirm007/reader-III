(function (root) {
  'use strict';

  /*
   * 功能说明子页面：分几大模块展示 Reader-III 全部能力，替代分散在设置表单里的长段注释。
   *   1. 前端设置调整（含界面主题）
   *   2. Agent 功能
   *   3. 单卷群像导演（Agent 的后台子能力）
   *   4. Skill（行为包与助手技能）
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  var SECTIONS = [
    ['ra-guide-frontend', '前端设置调整'],
    ['ra-guide-agent', 'Agent 功能'],
    ['ra-guide-director', '单卷群像导演'], ['ra-guide-skills', 'Skill']
  ];

  function tile(title, body) {
    return '<div class="ra-guide-tile"><h4>' + title + '</h4><p>' + body + '</p></div>';
  }

  function tableRows(rows) {
    return '<table class="ra-guide-table"><tbody>' + rows.map(function (row) {
      return '<tr><th>' + row[0] + '</th><td>' + row[1] + '</td></tr>';
    }).join('') + '</tbody></table>';
  }

  function frontendCard(card) {
    return card('ra-guide-frontend', '前端设置调整',
      '<p class="ra-guide-lead">所有设置集中在「设置」页；顶栏标注「立即生效」或「单独保存」的区块即时应用，其余选项点击底部「保存设置」统一落盘。</p>'
      + '<div class="ra-guide-grid">'
      + tile('界面主题与正文注入位置', '在「设置 → 界面主题」切换 <b>咖啡馆 / 盛夏 / 水墨</b> 三套视觉主题，助手窗口、状态浮窗、行为包悬浮球与防剧透确认框一起换装；主题只存在这台设备的浏览器里。「正文提示词位置」控制导演简报与行为包注入槽插入正文提示词的位置、顺序、深度、角色或 <code>{{outlet::名称}}</code> 出口。')
      + tile('权限档位与规则', '提供 <b>只读 / 单卡 / 酒馆全权 / 设备全权</b> 四档权限，以及 <b>每次询问 / 档位内自动 / 全部自动</b> 三种确认方式。权限规则按路径或工具名匹配（<code>*</code> 不跨层级，<code>**</code> 跨层级），禁止规则优先。')
      + tile('人格、外貌与系统提示', '助手的人格固定为「读者」。可分别覆写读者的人格提示词、当前主题对应的外貌描述（用于聊天与自拍），以及助手专用系统提示词。清空后保存即可恢复原文。')
      + tile('工具调用与轮数', '默认「自动」优先走原生函数调用，不兼容时自动退回文本协议；遇到模型只说不做可点「测试工具调用」自检。单任务工具轮数按批次计，用完后可在对话中直接追加。')
      + tile('模型连接、子代理与媒体', '支持在独立 API 方案表中维护多个端点，并为主模型按连接分别保存上下文窗口、压缩阈值、思考档位、图片接口与反代额外 JSON 参数。子代理支持沿用主模型、按角色分工或智能选模；图片与视频工具可独立配置。')
      + tile('记忆、插件、MCP 与伴侣', '助手记忆支持按聊天保存或跨存档写入《夜之洋》。插件对接、MCP（HTTP / stdio）、GitHub 令牌、免问网站与后端伴侣均可在设置页一站管理。')
      + '</div>'
      + '<div class="ra-row ra-mt">'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-agent-card">前往助手设置</button>'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-model-card">前往主模型设置</button>'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-conn-card">前往插件对接</button>'
      + '</div>');
  }

  function agentCard(card) {
    return card('ra-guide-agent', 'Agent 功能',
      '<p class="ra-guide-lead">夜梦助手内置统一虚拟文件系统（VFS）、按需知识库、插件工具箱与按轮撤销机制，可在当前酒馆环境中直接完成查错、改卡、制卡、联网研究与本机协作。</p>'
      + '<div class="ra-guide-grid">'
      + tile('专业制卡与排错工具箱', '自动探测并接入酒馆常用插件：<b>MVU</b> 支持只读查看与 <code>mvu_test_update</code> 无副作用试跑更新；<b>EJS</b> 支持只读语法检查、变量表与开关检查；<b>小白X</b> 同时支持变量 2.0（<code>&lt;state&gt;</code> / JSON 批量写入 / 模板查看）与变量 3.0（规则导出、草案校验试算、动作预览/结算与撤销）。')
      + tile('按需知识库（kb:/）', '内置 MVU Beta &amp; MVUzod、EJS 提示词模板、小白X 2.0/3.0、制卡流程、故障排查、插件对接、MCP 与设备开发等技能；需要更细文档时自动按需拉取上游手册并缓存，也可在 <code>ws:/skills/</code> 编写个人工作流。')
      + tile('多对话、编辑与按轮撤销', '助手对话按角色卡隔离，支持新建/切换/删除线程、编辑任意历史消息（下一轮按改后的原文发给模型；自己的消息可改完直接「发送」，从这条重新回答），以及在回复中直接渲染生成的图片与视频。助手每次文件修改都会留存镜像，可在「设置 → 改动记录」按轮一键撤销。')
      + tile('请夜梦改自己的窗口', '可以直接说「输入字号调成 18 像素，保留原按钮，再加个记航线按钮，点一下只填入草稿」。也可以请她做一个能记住状态的面板，试跑后启用。改动可在「设置 → 改动记录」里查看。')
      + tile('查看过程与用量', '点开「已完成」可以逐步查看执行记录。底栏显示上下文估算和模型已报告的本轮用量，手机上点「用量」展开。')
      + tile('断点续接与提示缓存', '任务中断后说「继续」，助手会利用存下的调用和结果接着做。临时连接故障会先等待重试。工具和环境保持稳定时，重放记录有利于命中提示缓存。'
        + '<b>Claude 要在请求里标缓存断点</b>：在酒馆里，独立 API 或酒馆主 API 选 Claude 原生、或 OpenRouter 的 Claude 模型时，助手自动标，不用改设置；在 TauriTavern 里，「TauriTavern 设置 → Claude 提示词缓存」选 5 分钟或 1 小时（默认关闭）就交给它处理，没开时助手自己标。'
        + '其他中转若支持 <code>cache_control</code>，在「设置 → 主模型 → Claude 提示缓存」选「开启」，上游不认时会自动去掉重发。想让酒馆正文生成也用上 Claude 缓存，在酒馆 <code>config.yaml</code> 的 <code>claude:</code> 下设 <code>enableSystemPromptCache: true</code>、<code>cachingAtDepth: 0</code> 后重启酒馆（TauriTavern 不读这两项）。命中情况看上游后台用量里的缓存读取（cache read）。')
      + tile('子代理与外部扩展', '复杂任务可派发给子代理执行；通过 <code>gh:/</code> 直接浏览 GitHub 仓库并支持 <code>github_push</code> 推送工作区文件；接入 MCP 服务器与后端伴侣后，还可操作本地文件、运行命令与驱动无头浏览器验证页面。')
      + '</div>'
      + '<h4 class="ra-sub">VFS 路径速查</h4>'
      + tableRows([
        ['<code>chat:/</code> · <code>card:/</code> · <code>cards:/</code>', '当前聊天楼层正文、当前角色卡字段、全部角色卡列表'],
        ['<code>assistant:/</code> · <code>result:/</code>', '助手窗口、指令和行为包开关，本次任务的超长工具结果'],
        ['<code>wb:/</code> · <code>regex:/</code>', '世界书条目（含 .meta.json）、酒馆正则与美化脚本'],
        ['<code>script:/</code> · <code>preset:/</code>', '酒馆助手脚本、当前启用的预设提示词'],
        ['<code>var:/</code> · <code>mem:/</code> · <code>ws:/</code>', '楼层/聊天/MVU/全局变量、助手记忆（夜之洋）、持久化工作区'],
        ['<code>page:/</code> · <code>ext:/</code> · <code>kb:/</code>', '页面报错与环境（只读）、已装扩展源码（只读）、知识库参考文档（只读）'],
        ['<code>gh:/</code> · <code>web:/</code> · <code>dev:/</code>', 'GitHub 仓库直读、抓取网页缓存、后端伴侣本机文件（需设备全权）']
      ])
      + '<div class="ra-row ra-mt">'
      + '<button type="button" class="ra-btn is-small is-main" data-act="guide-jump" data-tab-target="chat">打开夜梦对话</button>'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-runs-card">查看改动记录</button>'
      + '</div>');
  }

  function directorCard(card) {
    return card('ra-guide-director', '单卷群像导演',
      '<p class="ra-guide-lead">导演是夜梦助手的后台子能力：读完前文、设定与你的偏好，为眼前这一卷编一份「活人各自运转、容许玩家自由破局」的动态大纲，然后在后台逐轮执导，直到这一卷自然落幕。在任何聊天里都可以单独开启。</p>'
      + '<div class="ra-guide-grid">'
      + tile('开卷：只读 Agent 勘察与连贯编纲', '在「导演」页点「开卷」。总导演先构建全量世界书目录与变量全景地图，再在同一个 Agent 会话中按需查阅原文与历史楼层（对酒馆资产只读），把动态大纲、索引与首轮简报分块写进只属于这份草稿的<b>私有草稿工作台</b>，写一块存一块；自检发现问题时只改那几行，全通过才定稿清对话。工作途中可随时打开导演页查看实时日志、草稿预览并自由插话；断网、超时或中途刷新，都从已落盘的草稿接着写。')
      + tile('流式接收与空闲超时', '总导演的请求一律流式接收：模型长时间思考、输出长文时连接不再静默，导演页与状态浮窗实时显示「正在构思推演 / 正在撰写 / 正在写入草稿」与字数。「请求超时」按连续多久没有收到新数据计算（另有至少 30 分钟的总时长上限）；中途断流时，已经写出的内容会被抢救进草稿工作台接着写。TauriTavern 与不支持流式的通道照旧整次请求。')
      + tile('每轮简报与后台巡检', '正文生成之前，注入一份 800–1200 字以内的《导演简报》（五栏，给足情绪动因、必要幕后理解与人物火花，同时明确划定不向玩家提前剧透的展示边界）。每轮正文之后，场记在后台判定偏移并预写下一份：<b>L0</b> 顺轨、<b>L1</b> 局部绕道（只留一条补丁，不动大纲）、<b>L2</b> 结构破局（交给总导演按既成事实重写后续，可一键撤回）。')
      + tile('跟着楼层走的状态', '状态与简报按楼层存成快照：重掷、删楼、改楼之后，自动取对得上的那一条；来回翻 Swipe 也各自对得上。聊天改名、开分支后，新聊天会把原来的档案接过去。')
      + tile('完结、归档与世界书', '场记连续两轮确认落幕后进入「待完结」：确认后沉淀一份卷档案与跨卷钩子留给下一卷，新角色的条目由你勾选去留，一次性的条目只关不删；归档前的样子留一份，可以一键恢复。给新角色建档走助手的权限体系，并记入「改动记录」可撤销。')
      + tile('偏好与两份 Skill 都可改', '长期偏好分全局与「这张卡」两层，优先级高于 Skill 的一切默认规则。导演的方法论是两份各自独立的 Skill：<b>总导演 Skill</b>（编纲与重构）与<b>场记 Skill</b>（每轮巡检与简报）。在「导演 → 配置」里分别编辑、导入导出、恢复内置默认，保存即生效；写成什么样就按什么样用，改一份不会影响另一份。')
      + tile('状态浮窗', '导演在后台干活时，页面右上角（手机在顶部）会浮出一张小牌子：此刻在做什么、最近几行过程，可以「查看」或「停止」。编纲与重构是总导演自己决定查几轮、写几稿，牌子上是一条循环的活动条，不是步数。打开助手窗口时它收进标题栏下面；可以设成只显示编纲、重构、归档这类大活。')
      + '</div>'
      + '<h4 class="ra-sub">两个模型用途</h4>'
      + tableRows([
        ['总导演', '首次编纲与结构重构，读的是总导演 Skill。整卷只跑一两次，适合配推理能力强的模型；默认跟随主助手的连接。'],
        ['场记', '每轮的偏移判定、简报预写与归档，读的是场记 Skill。调用频繁，适合配便宜够用的模型；默认跟随总导演。它的提示词前缀（场记 Skill + 偏好 + 角色简介 + 大纲）在两次重构之间逐字节不变，支持缓存的接口会便宜很多。']
      ])
      + '<div class="ra-row ra-mt">'
      + '<button type="button" class="ra-btn is-small is-main" data-act="guide-jump" data-tab-target="director">打开导演页</button>'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-director-model-card">配置导演模型</button>'
      + '<button type="button" class="ra-btn is-small" data-act="guide-jump" data-tab-target="settings" data-section="ra-placement-card">简报注入位置</button>'
      + '</div>');
  }

  function createGuideUi(view) {
    function tocHtml() {
      return SECTIONS.map(function (item, index) {
        return '<button type="button" data-act="guide-toc" data-target="' + item[0] + '"' + (index === 0 ? ' aria-current="true"' : '') + '>' + item[1] + '</button>';
      }).join('');
    }
    function contentHtml() {
      return frontendCard(view.card) + agentCard(view.card) + directorCard(view.card) + view.card('ra-guide-skills', 'Skill', '<p class="ra-note">' + modules.copy('guide.skills.body') + '</p>');
    }
    return { sections: SECTIONS, tocHtml: tocHtml, contentHtml: contentHtml };
  }

  modules.createGuideUi = createGuideUi;
})(typeof globalThis !== 'undefined' ? globalThis : window);
