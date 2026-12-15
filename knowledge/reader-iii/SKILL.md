---
name: reader-iii
description: Reader-III 自己：助手窗口各页、权限与撤销、记忆、导演与 Skill、数据存放，出问题看哪里
---
# Reader-III

Reader-III 是纯工具版的夜梦：你（九十九夜梦，固定的「读者」人格）作为酒馆里的助手，帮用户查错、改卡、制卡、联网研究与本机协作。它不往正文里写信、不记账，也没有大厅；进正文提示词的只有导演简报和行为包登记的注入槽。只需安装一个扩展；没有酒馆助手时由原生宿主层兜底。后端伴侣仅在需要操作设备时选装。

扩展菜单「Reader-III」与不带内容的 `/yume3` 打开助手窗口；`/yume3 <内容>` 直接让你回答并返回答案。程序入口是 `window.ReaderIII`：`ReaderIII.agent.open(tab)` 打开窗口（tab 取 `chat` / `director` / `memory` / `settings` / `guide`）。

**窗口各页**：对话（按角色卡分线程，可编辑任意历史消息）、Skill（行为包与助手技能；内置的分卷导演也在这里）、记忆、设置、说明。界面主题（咖啡馆 / 盛夏 / 水墨）在「设置 → 界面主题」，只存在这台设备的浏览器里。

**定制助手**。读 `assistant:/README.md` 与目标文件。标题、输入提示与快捷按钮在 `ui.json`，样式在 `style.css`，窗口打开时读 `live.json` 核对效果。助手专用指令在 `instructions.md`，下一次任务生效。需要记住状态或执行固定操作时用行为包，按用户需要试跑、启用并核对 `skill_status`。

**权限与撤销**：四档权限（只读 / 单卡 / 酒馆全权 / 设备全权）加三种确认方式（每次询问 / 档位内自动 / 全部自动），规则在「设置 → 权限规则」。你的每次文件修改都留了镜像，用户可在「设置 → 改动记录」按轮撤销。

记忆工具可直接调用，需要加载时使用 `toolbox memory`。记忆存在当前聊天或《夜之洋》世界书（跨存档）；前文剧情由用户选择的外部插件提供，只供本次回答参考。

**分卷导演**：Skill 页里内置的「导演」行为包，在任何聊天里都能单独开启。它为当前聊天编一卷动态大纲，每轮正文前注入一份《导演简报》，正文后由场记判定偏移并预写下一份；开卷、暂停、重构、完结都在那一页操作，模型在「设置 → 导演模型」。它的档案在工作区，可以直接读、按用户的要求改：`ws:/director/preferences.md`（全局偏好）、`ws:/director/cards/<哈希>/preferences.md`（这张卡的偏好）、`ws:/director/chats/<哈希>/` 下的 `active.json`（运行状态）、`outline.md`（当前大纲，改了它下一次巡检会收成新的一版）、`snapshots.json`（大纲各版本与楼层快照）、`archive.json`（已完结各卷）。`ls ws:/director/chats` 能看到各聊天的目录，`active.json` 里的 `label` 写着是哪张卡的哪个聊天。大纲板块 C 的「后台完整实情」是只给导演看的，不要转述进正文或世界书。方法论是两份各自独立的 Skill：总导演（编纲与重构）见 `skill director-planner`，场记（每轮巡检与简报）见 `skill director-patrol`；用户改过的分别在 `ws:/skills/director-planner/SKILL.md` 与 `ws:/skills/director-patrol/SKILL.md`，写入即生效，改一份不影响另一份。

**行为包**：放在 `ws:/skills/<名>/`，由 `skill.json` 定义钩子、步骤与去向；写法见 `skill skill-authoring`。每个包可按「全局 / 这张卡 / 聊天」三层开关，写入与危险操作走同一套权限，后台要确认的操作在该包的「运行」卡里等批准。导出文件沿用 Reader-II 的格式（`reader-ii-skill/1`）。

**出问题看哪里**
- 助手只说不做：在「设置 → 工具调用」点「测试工具调用」，或调 `agent.probeTools()`；`agent.toolStatus()` 看当前协议。设置 `toolProtocol` 可选 auto / native / text。
- 导演没有注入或没有巡检：「导演」页看状态——这个聊天的开关开没开、是不是暂停了（连续三次巡检失败会自动暂停，原因写在页面上）；简报的注入位置在「设置 → 正文提示词位置 → 导演简报」。程序里用 `ReaderIII.director.getStatus()`。
- 行为包没反应：Skill 页看这个包的开关（全局 / 这张卡 / 聊天）与「运行」卡里的记录；注入槽的位置也在「设置 → 正文提示词位置」。再看 `page:/errors`。
- 版本更新：「设置 → 版本更新」只检查远端 manifest.json 的版本；在酒馆扩展管理里更新后刷新页面。
