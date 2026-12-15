---
name: skill-authoring
description: 编写、修改与调试 Reader-III Skill 行为包：ws:/skills/<名>/ 目录布局、skill.json 清单规范、钩子与步骤去向、表达式模板、校验试跑与排错
---

# 编写与调试 Reader-III Skill

目标：替用户设计、编写、修改并调试 Skill 行为包（自动化流程）或助手技能（按需查阅的纯知识）。

## 1. 目录布局与两种形态

工作区 `ws:/skills/<name>/` 同时承载纯知识与行为包，`<name>` 须满足 `/^[a-z0-9][a-z0-9-]{1,47}$/`，且与清单和 frontmatter 中的 `name` 一致：

- **纯知识（助手技能）**：目录内有 `SKILL.md` 且**没有** `skill.json`。同目录下的其他相对路径文件自动挂为 `kb:/<name>/<路径>` 参考文件。
- **行为包**：目录内有 `skill.json`（`schema: "reader-ii-skill/1"`）。其 `SKILL.md` 仍会登记进【知识】目录，简介优先取 `skill.json` 的 `description`。
- 行为包允许的文件路径只有：`skill.json`、`SKILL.md`、`prompts/*.md`、`scripts/*.js`、`data/*`（首次运行时复制到 `scope` 对应的存储目录），以及可选的自定义前端 `ui/*`（`.html`/`.css`/`.svg`/`.json`/`.js`/`.md`/`.txt`，见第 9 节）。
- 运行时数据存放在 `ws:/skills-data/<name>/`（`global/`、`cards/<卡哈希>/`、`chats/<聊天哈希>/`，后者含 `state.json`、`ledger.json`、`slots.json`、`checkpoints/`、`runs/`）。

## 2. 标准工作流

1. **查看现有工具**。已有 `skill_list`、`skill_validate`、`skill_status`、`skill_run` 时直接用。需要加载时，调用 `toolbox` 打开 `skills` 工具箱，可与读取资料同批进行。
2. **先核对现状**：修改已有包时先 `read` `ws:/skills/<name>/skill.json` 与相关文件；需要参考其他包时先 `skill_list`。
3. **按顺序写文件**。先写 `prompts/*.md`、`scripts/*.js`、`data/*`、`ui/*` 和 `SKILL.md`，最后写 `skill.json`，让重载时依赖文件已齐。写入前也可用 `skill_validate` 预检 JSON。
4. **核对校验报告**。写完清单时，工具会附上最新校验结果。`ok` 为 `false` 时，文件仍已保存，按 `errors` 中的 `path` 和 `message` 定点修正，核对最新报告。
5. **试跑与交付**。新包用 `defaults.enabled: false`，先用 `skill_run` 的 `dryRun: true` 试跑。用户要直接用时，写 `assistant:/packs/<名>.json` 为 `{"enabled":true}` 开启当前聊天，需要显示面板时加 `"shown":true`，再用 `skill_status` 核对启用状态和面板。用户要草稿或试跑时保持原开关。新增主窗口按钮、调整界面和工作指令可读 `assistant:/README.md`。

## 3. `skill.json` 顶层字段

- `schema`（必填）：固定 `"reader-ii-skill/1"`。
- `name`（必填）：小写字母、数字、连字符，与目录名一致。
- `title`、`version`、`author`、`description`：字符串，选填。
- `defaults`：`{ "enabled": false }`（默认 `false`）。
- `scope`：`"chat"`（默认）| `"card"` | `"global"`，决定 `state.json` 与 `data/*` 初始化落点。
- `anchors`：`"drop"` | `"keep"` | `"recompute"`（或 `{ "orphan": … }`），控制删楼/改楼/Swipe 后孤儿产出与台账的处理策略。
- `models`：`{ "<角色>": { "follow": "agent" | "director" | "tavern" | "default" | "<同包角色>" } }`，不可成环；模型用途记为 `skill/<name>/<角色>`。
- `settings[]`：`{ key, type, label, default, min, max, options, hint, perChat }`。`type` 取 `number` / `text` / `textarea` / `switch` / `select` / `path` / `model`；`perChat: true` 存入聊天变量。
- `slots[]`：`{ key, label, position, depth, order, role }`。登记为动态槽位 `<name>/<key>`（`position` 0–7，`role` 0–2）。
- `markers[]`：`{ id, pattern, fingerprint, prompt }`。`fingerprint` 取 `ignore`（算楼层指纹前整块剥离）或 `keep`；`prompt` 取 `strip`（发正文前剥离）或 `keep`。
- `permissions[]`：`{ effect, scope, path, tool }`。`effect` 取 `read` / `note` / `write` / `danger` / `net`；`scope` 取 `workspace` / `chat` / `card` / `tavern` / `device` / `external`。用于界面展示、权限自检与一键生成免问规则。
- `hooks[]`：自动触发流程；`actions[]`：`{ id, label, confirm, input, steps }` 手动动作；`exports[]`：`{ id, input, output, steps }` 供其他包用 `call` 调用。

## 4. 钩子时机与字段（`hooks[]`）

常见 `on` 与默认 `mode`：

| `on` | 默认 `mode` | 说明 |
|---|---|---|
| `user_message` | `blocking` | 用户发言落地前（`MESSAGE_SENT`）；`trigger.floor` 为用户楼，可用 `edit_input` |
| `before_prompt` | `blocking` | 生成拦截器；`prompt.length` 为副本楼数，可用 `rewrite_prompt` / `stop_generation` |
| `before_generation` | `blocking` | 槽位渲染前；唯一支持 `mode: "instant"`（硬上限默认 3 s、最多 10 s）的时机 |
| `after_reply` | `background` | 收楼后（自动按楼层指纹或回合去重，跳过流式中断半截） |
| `message_changed` | `background` | Swipe、编辑、更新或删楼后（先跑孤儿治理再派发） |
| `chat_open` | `background` | 切换聊天或首次就绪 |
| `greeting` | `background` | 首条开场白（`first_message`） |
| `schedule` | `background` | 按收楼次数（`every` / `per`）或定时（`intervalMs`，10–86400000 ms） |
| `event` | `background` | 监听酒馆事件或窗口 CustomEvent（必填 `event`，`target` 取 `tavern` / `window`） |
| `manual` | `background` | 仅手动触发 |

常用钩子字段：`id`（必填）、`types`（默认正文类生成；`quiet`/`impersonate`/`first_message` 须显式列出）、`per`（`message` / `round`）、`every`、`debounceMs`、`order`、`after`（`name`、`name/id` 或 `id`）、`when`（不成立时不挂任务牌、不留运行记录）、`concurrency`（`skip` 默认 / `queue` / `restart`）、`timeoutMs`（1–600000）、`onTimeout`（`release` / `release_last` / `abort_generation`）、`cache`（`inputs` / `none`）、`failLimit`（默认 3，连败后自动暂停）、`parallel`、`level`（`major` / `minor`）、`label`、`rearm`、`hold`。运行时会自动过滤辅助帧与自写回环。

## 5. 步骤与去向（`steps[]`）

通用字段：`id`（必填标识符，结果挂到 `steps.<id>`）、`type`、`label`、`when`、`onError`（`fail` 默认 / `skip` / `retry:N`）、`timeoutMs`。

### 采集、计算与控制

| `type` | 关键参数 | 返回结果 |
|---|---|---|
| `collect` | `select`（`trigger` 默认 / `last` / `range`(`from`,`to`) / `since_marker`(`marker`) / `unprocessed` / `all`）、`count`、`skipLast`、`roles`、`clean`、`clip`、`includeHidden`、`includeSwipes` | `{ floors, text }` |
| `read` | `path` 或 `paths[]`、`pointer`、`head`、`tail`、`clip`、`optional` | `{ files, text }` |
| `search` | `pattern`、`path`（默认 `wb:/`）或 `source: "memory_search"`（`limit`） | 命中列表 |
| `llm` | `model`（默认 `main`）、`system[]`、`user[]`、`output`（`"text"` / `{ format:"json", schema }` / `{ format:"tags", names, required }`）、`maxTokens`、`retries`（默认 1）、`stream`、`cacheMs` | 文本 / JSON / `{ 标签: 正文 }` |
| `agent` | 同 `llm`，另加 `tools`（`"readonly"` / `"workspace"` / 工具名数组）、`maxRounds`、`workspace[]`（私有工作台槽位）、`protocol`（`"auto"` / `"text"`） | 解析后的交付结果（断点交付后自动清除） |
| `script` | `file`（`scripts/*.js`）或 `code`、`input`（模板）、`target`（`"sandbox"` 默认 / `"page"`） | 脚本 `return` 值（沙箱无网络/无 DOM，须可 JSON 化） |
| `tool` | `name`、`args` | 工具结果正文（走共享执行器与权限） |
| `call` | `skill`、`export` / `action`、`input` | 被调方末步结果（深度 ≤ 3，禁成环） |
| `branch` | `if`、`then[]`、`else[]` | 执行分支末步结果 |
| `each` | `over`、`as`（默认 `item`）、`steps[]`、`limit`、`concurrency` | 结果数组 |
| `set` | `path`（`vars.*` 或 `state.*`）、`value`、`anchored`（state 入台账，可随孤儿回退） | 写入的值 |
| `confirm` | `label`、`data` | background 进待批准；blocking 按超时策略放行 |

### 去向

| `type` | 关键参数 | 说明 |
|---|---|---|
| `inject` | `slot`、`text`、`ttl`、`sanitize`（默认 true）、`allowMacros` | 按楼层指纹存进槽位；`ttl` 为可注入次数 |
| `write` | `path`、`pointer`、`text`/`value`、`mode`（`replace` / `append` / `jsonl` / `json_merge` / `segment`）、`sources`、`segmentId` | `ws:/` 不进改动记录；`segment` 写锚定段并记入台账 |
| `patch_message` | `floor`（默认触发楼）、`op`（`append` / `prepend` / `replace`(`pattern`,`flags`) / `upsert_block` / `remove_block`(`marker`)）、`text` | 仅改当前 Swipe；写前核对原正文，有变则作废并重排 |
| `edit_input` | `text` | 仅用于 `user_message` 钩子，经 `chat:/` 持久保存 |
| `rewrite_prompt` | `op`（`hide` / `replace` / `insert`）、`from` / `to` / `floor`（支持负数）、`filter`（可用 `item`,`floor`）、`at` / `role` / `name` / `text` | 仅改 `before_prompt` 的本次请求副本，不动聊天记录 |
| `set_var` | `path`（须以 `var:/` 开头）、`pointer`、`value` | 经 `var:/` 写入变量 |
| `worldbook` | `book`、`key`、`name`、`content`、`template` / `templateId` + `reply`（四标签）、`kind`（`npc`/`temp_event`）、`meta`、`mount`、`policy`（`preview` 默认 / `auto` / `off`）、`op`（`create`/`disable`/`restore`）、`books`/`keys`/`keep` | 带去重标记 `extra.reader_iii_skill`，支持模板建档与批量停用/恢复 |
| `notify` | `text`、`target: "toast"` | 写运行记录与任务牌日志，可选弹 toast |
| `emit` | `event`、`data` | 派发窗口 CustomEvent `reader-iii-skill` |
| `slash` | `command` | 经 `slash_run` 执行（酒馆全权、不可撤销） |
| `mark` / `reset` | `sources` | 台账标记已处理 / 清空台账 |
| `stop_generation` | — | 仅用于 `blocking` 钩子，中止本次正文生成 |

## 6. 提示词、模板与上下文变量

- **提示词部件（`system[]` / `user[]`）**：支持字符串模板、`@skill`（本包 `SKILL.md` 去 frontmatter 正文）、`@knowledge:<名>`（缺时警告跳过，`required: true` 报错）、`@file:prompts/x.md`、`{ label, text }`（`text` 为空整块跳过）。固定指令放 `system[]` 以复用前缀缓存，动态输入放 `user[]`。提示词和注入正文按目标、依据、交付格式正向表述，结构约束交给 schema 与步骤契约。
- **模板与表达式**：`${表达式}` 求值；整串仅一个表达式时保留原类型（对象/数组/数字/布尔）；`$${` 输出字面 `${`。支持 `.` `[]` 算术 比较 逻辑 `?:` `??` `in`，禁止原型键。内置函数：`len`、`clip`、`join`、`split`、`lines`、`json`、`parse_json`、`lower`、`upper`、`trim`、`replace`、`match`、`now`、`date`、`floor`、`hash`、`files.exists`、`ledger.unprocessed`。
- **插入动态值**。清单和提示词使用行为包的模板语法，例如主角名写作 `${user.name}`。
- **上下文变量**：`trigger`（`on`,`type`,`floor`,`userInput`,`userFloor`,`ai`,`hash`,`swipe`,`group`,`speaker`,`round`,`event`,`data`）、`chat`（`key`,`hash`,`name`）、`card`（`hash`,`name`）、`user`（`name`）、`settings`、`state`、`vars`、`steps`、`input`、`prompt`（`length`）、`storage`（`root`,`global`,`card`,`chat`,`run`）、`skill`（`name`,`title`,`body`）、`now`。
- **`agent` 步骤私有工作台**：声明 `workspace: ["notes", ...]` 后模型获得 `draft_read`/`draft_write`/`draft_edit`/`draft_check`。工作台仅用于跨轮次与跨断点暂存草稿，**最终交付仍从模型的最终回复解析**，不会自动把槽位拼进结果，须在提示词里写清。

## 7. 关键避坑清单

1. **改楼必须配 `markers`**：用 `patch_message` 往楼层追加自定义块时，在顶层 `markers` 登记对应正则并设 `fingerprint: "ignore"`、`prompt: "strip"`，防止破坏导演指纹或把标记送进下一轮正文模型。
2. **楼层派生用台账 + `anchors`**：做摘要、记忆或按楼层累计状态时，用 `collect`（`select: "unprocessed"`）+ `write`（`mode: "segment"`, `sources`）+ `mark`（或 `set` 的 `anchored: true`），并设 `anchors: "drop"` 或 `"recompute"`，删楼、改楼、Swipe 才能自动对齐。
3. **如实声明 `permissions`**：凡写入聊天、世界书、变量或调用 `slash`、`script target=page` 的包，都在 `permissions[]` 列出，便于用户审阅与一键生成免问规则。
4. **控制阻塞开销**：`before_prompt` / `before_generation` 会阻塞正文出字，非必要优先用 `after_reply` 后台预算 + `inject` 存槽位；阻塞钩子善用 `cache: "inputs"` 与 `onTimeout: "release_last"`。
5. **逐条保存回复正文**。对同一聊天用 `after_reply`、`per: "message"`、`concurrency: "queue"` 和下列步骤。重放不重复追加。另在 `message_changed` 的 `MESSAGE_SWIPED` 或 `MESSAGE_EDITED` 事件使用相同步骤，只更新已有记录。保留历史时使用 `anchors: "keep"`。按回复定位会自动生成标识和来源，省略 `segmentId` 与 `sources`。

```json
{"id":"save","type":"write","path":"${storage.chat}/log.jsonl","mode":"segment","by":"reply","value":"${trigger.ai}"}
```

需要重开补记时，在同一包的 `chat_open` 钩子中另放下面这一步。用户明确开启当前聊天后，以启用时的末楼作为起点。补记只保存可见的回复正文，无法定位起点时保留现状。暂停后恢复从新的起点开始。浏览器关闭期间没有执行机会，常驻运行需要相应的后端。

```json
{"id":"catchup","type":"write","path":"${storage.chat}/log.jsonl","mode":"segment","by":"reply","catchUp":true}
```

## 8. 最小行为包示例

`ws:/skills/scene-memo/SKILL.md`：

```markdown
---
name: scene-memo
description: 每轮收楼后提炼一句现场备忘，供下轮生成前注入
---
你负责从最新一轮剧情中提炼不超过 80 字的现场备忘（地点、在场人物、未完动作），只输出纯文本，不加标题。
```

`ws:/skills/scene-memo/skill.json`：

```json
{
  "schema": "reader-ii-skill/1",
  "name": "scene-memo",
  "title": "现场备忘",
  "version": "1",
  "description": "每轮收楼后提炼一句现场备忘，供下轮生成前注入",
  "defaults": { "enabled": false },
  "scope": "chat",
  "anchors": "drop",
  "models": { "main": { "follow": "agent" } },
  "slots": [{ "key": "memo", "label": "现场备忘", "position": 4, "depth": 1, "order": 180 }],
  "hooks": [
    {
      "id": "update",
      "on": "after_reply",
      "mode": "background",
      "per": "round",
      "steps": [
        { "id": "recent", "type": "collect", "select": "last", "count": 2 },
        { "id": "note", "type": "llm", "model": "main", "system": ["@skill"], "user": ["${steps.recent.text}"], "output": "text", "maxTokens": 256 },
        { "id": "put", "type": "inject", "slot": "memo", "text": "${steps.note}" }
      ]
    }
  ],
  "actions": []
}
```

## 9. 前端（可选）：悬浮球与面板

每个行为包都自带**默认前端**：用户在「Skill」页打开该包的「面板显隐」后，屏幕边上出现一枚悬浮球，点开是面板，默认排布列出启用状态、最近运行、`state.json` 的内容与手动动作按钮。**用户没有提出界面要求时，不要写任何前端文件**，专心把功能做对，默认前端就够用。

只有用户明确想要自己的外观（“把面板做成……的样子”“换个图标”）时，才在 `ws:/skills/<name>/ui/` 下写这些文件（都可选，写哪几个看需求）：

- `ui/ui.json`：选项。`title` 面板标题（≤40 字）；`icon` 球上显示的 1–4 个字符（没有 `ball.svg` 时用）；`accent` 默认排布的点缀色 `#rrggbb`；`frame` 取 `"card"`（默认：宿主提供标题栏与收起/关闭按钮）或 `"bare"`（不要标题栏，角上只留一个收起钮）；`width` 面板宽 240–560；`height` 面板正文最高 120–900；`data` 交给前端的存储文件（相对 `scope` 存储目录，最多 8 个，默认 `["state.json"]`；状态里有不该给用户看的东西时，改成只列一个公开文件）；`show: true` 包启用后默认显示悬浮球（用户仍可关）。只改颜色、标题、图标时写它就够，不必写 HTML。
- `ui/ball.svg`：悬浮球图案（约 64×64 的视框，按圆形裁切；当图片显示，SVG 里的脚本不执行）。
- `ui/panel.html`：替换默认排布的面板正文，HTML 片段或完整文档均可；`ui/panel.css` 是附加样式。它运行在**沙箱 iframe** 里：可用内联 `<style>`、`<script>`、SVG 与 data URI；外链脚本、样式、图片、字体与一切网络请求都会被拦下，也碰不到酒馆页面、存储和别的包；页面若试图跳转到别处会被当场停用。`alert`/`confirm`/表单提交在沙箱里不可用。

iframe 里有全局对象 `ReaderPack`：

- `ReaderPack.on(fn)`：数据每次变化回调 `fn(state)`，注册时若已有数据会立刻回调一次；也可以监听 `window` 的 `readerpack` 事件（`event.detail` 即数据）。
- `ReaderPack.state`：最近一份数据。通用包的结构是 `{ pack:{name,title,version,description}, status:{enabled,paused,running,lastRun}, state, data:{"<文件>":内容}, actions:[{id,label,confirm,input}], chat:{name,user,char}, theme, ready }`；`state` 即 `data["state.json"]`，`.json` 文件已解析成对象；新聊天里可能还是空的，要画好空态。
- `ReaderPack.act(id, input)`：运行本包 `actions[]` 里的动作，返回 Promise（成功给结果，失败给 Error）。清单里 `confirm: true` 的动作由宿主先弹二次确认；动作照常走运行时的权限、确认与改动记录；同一时间只跑一个。
- `ReaderPack.fold()`：收起成悬浮球；`ReaderPack.openSkill()`：打开本包的「Skill」页。iframe 高度随 `<body>` 内容自动调整，超出时面板内滚动。

写完后用 `skill_status` 核对 `panel` 的显隐与实际可见性，并查看 `frontend` 中的动作和状态。模型收到的状态只保留一份 `frontend.state`，面板仍能读取相同的 `data["state.json"]`。写 `assistant:/packs/<名>.json` 为 `{"enabled":true,"shown":true}` 可在当前聊天启用并显示面板。内置代码包也可换用同名目录下的 `ui/` 文件，单卷群像导演使用自己的页面。
