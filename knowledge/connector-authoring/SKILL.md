---
name: connector-authoring
description: 给没有预置对接的插件写对接：找接口、起草 connector.json、试调、启用
---
# 给一个插件写对接

目标：让你能调用某个插件公开的函数（读它的记忆 / 状态，或让它做事）。

先查看设置页的「插件对接」目录，或通过 `await agent.discoverConnectors()` 和 `agent.scanConnectors()` 检查现有接口（这里的 `agent` 是 `window.ReaderIII.agent`）。能用现有对接时，已接入的直接使用；已发现的让用户点「接入」。用户想合并多份记忆时，在「助手 → 剧情记忆来源」勾选相应来源并保存。只有插件没有现成对接时才需要编写描述。

1. **找接口**
   - 插件自己的文档：请用户给链接（`web` 工具箱抓取），或看 `ext:/<扩展>/manifest.json` → 入口文件 → README / API 文档。
   - 在源码里找它挂到全局的对象：`grep "window\.\w+ *=|globalThis\.\w+ *=" ext:/<扩展>/<入口文件>`。
   - 看现场：`run_js target=page`，例如 `return Object.keys(window.SomePlugin)`，确认对象真的存在、函数名对得上。
2. **起草**：写到 `ws:/plugins/<id>/connector.json`

```json
{
  "id": "someplugin",
  "title": "某插件",
  "summary": "一句话说明它能提供什么",
  "detect": "window.SomePlugin",
  "brief": "SomePlugin.getSummary",
  "tools": [
    { "name": "someplugin_get", "summary": "读取某项数据", "effect": "read",
      "call": "SomePlugin.get", "params": [{ "name": "key", "type": "string", "required": true }] }
  ]
}
```

   - `detect` / `call` / `brief` 是宿主窗口上的全局路径；调用时按 `params` 的顺序传参。
   - `effect`：只读填 `read`，会改东西填 `write`，删除类填 `danger`。`brief` 可省略。用户在「让助手了解当前剧情」里选中这个来源后，助手会读取它返回的当前聊天资料。这个函数应只读取已生成的数据。
   - 这是声明式的，不含代码；需要转换数据才能用的接口，请用户自己写扩展并调用 `ReaderIII.agent.registerTool`（见开发者指南）。
3. **校验**：用 `agent.validateConnector(manifest)` 检查声明。验证摘要时，可在当前聊天读取一次已生成的摘要，核对返回格式。写入类工具留到用户需要执行具体操作时调用。
4. **启用**：把这份 JSON 加进设置（需要「酒馆全权」，会请用户确认）：

```js
const agent = window.ReaderIII.agent;
return agent.importConnector(/* 已核对的声明对象 */);
```

   之后它的工具在与 id 同名的工具箱里，用 `toolbox` 打开。
5. **告诉用户**：接了哪些函数、哪些会改数据、对接文件放在哪。
