(function (root) {
  'use strict';

  /*
   * 工具调用的两种协议。
   *
   * 一、原生函数调用（优先）：工具随请求声明（tools），模型的调用从响应的 tool_calls 里取，结果用 role: 'tool' 的消息交还。
   *    这里只负责把工具定义转成 JSON Schema、把参数从 JSON 文本解出来；请求由 reader-llm-gateway.js 的 chatTools 发。
   *
   * 二、文本协议（兜底，给没有原生函数调用的通道与模型）：
   *
   *   <action name="read">
   *   <param name="path">wb:/某本书/某个条目</param>
   *   </action>
   *
   * 参数值原样书写，长文本、引号、换行都不需要转义；值里本身带有结束标签时用 <![CDATA[ … ]]> 包起来。
   * 没写完的块（多半被长度截断）不执行，请模型重发。
   *
   * 标签为什么不叫 tool_call：不少模型把 <tool_call> 一类的写法训练成了专用记号，服务端见到就当原生调用处理，
   * 请求没声明 tools 时整段被丢掉，正文只剩「我这就去做」（4.0.0-alpha.2 的真机故障）。解析时旧写法照样认：
   * <tool_call>/<arg>、<invoke>/<parameter>、块内 JSON。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  var BLOCK = 'action|tool_call|invoke|use_tool';
  var PARAM = 'param|arg|parameter';
  var RESULT = 'action_result|tool_result|tool_response';
  var PARAM_OPEN_RE = new RegExp('<(' + PARAM + ')\\b([^>]*)>', 'gi');
  var RESULT_RE = new RegExp('<\\/?(?:' + RESULT + ')\\b[^>]*>', 'gi');

  /* ---------- 工具块解析 ---------- */
  function attribute(source, name) {
    var match = String(source || '').match(new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))'));
    return match ? (match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3]) : '';
  }

  function trimValue(value) {
    var output = String(value);
    var cdata = output.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cdata) return cdata[1];
    return output.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  }

  /* 逐个读参数：值以 CDATA 开头时读到它的结束记号为止（里面可以有任何结束标签），否则读到同名的结束标签。 */
  function readParams(body) {
    var args = {};
    var found = false;
    PARAM_OPEN_RE.lastIndex = 0;
    var match;
    while ((match = PARAM_OPEN_RE.exec(body))) {
      var key = attribute(match[2], 'name');
      var start = PARAM_OPEN_RE.lastIndex;
      var close = new RegExp('<\\/' + match[1] + '\\s*>', 'i');
      var rest = body.slice(start);
      var cdata = rest.match(/^\s*<!\[CDATA\[/);
      var value, end;
      if (cdata) {
        var stop = rest.indexOf(']]>', cdata[0].length);
        if (stop < 0) break;
        value = rest.slice(cdata[0].length, stop);
        var tail = rest.slice(stop + 3).match(close);
        end = start + stop + 3 + (tail ? tail.index + tail[0].length : 0);
      } else {
        var hit = rest.match(close);
        if (!hit) break;
        value = trimValue(rest.slice(0, hit.index));
        end = start + hit.index + hit[0].length;
      }
      if (key) { args[key] = value; found = true; }
      PARAM_OPEN_RE.lastIndex = end;
    }
    return found ? args : null;
  }

  /* 找出正文里的工具块。结束标签要在 CDATA 之外才算数；最后一个块没有结束标签时记为 open（没写完）。 */
  function scanBlocks(text) {
    var blocks = [];
    var opener = new RegExp('<(' + BLOCK + ')\\b([^>]*)>', 'gi');
    var match;
    while ((match = opener.exec(text))) {
      var bodyStart = opener.lastIndex;
      var closer = new RegExp('<\\/' + match[1] + '\\s*>', 'gi');
      var index = bodyStart;
      var close = null;
      while (index <= text.length) {
        closer.lastIndex = index;
        close = closer.exec(text);
        if (!close) break;
        var cdata = text.indexOf('<![CDATA[', index);
        if (cdata < 0 || cdata > close.index) break;
        var stop = text.indexOf(']]>', cdata + 9);
        if (stop < 0) { close = null; break; }
        index = stop + 3;
      }
      if (!close) { blocks.push({ start: match.index, open: true }); break; }
      var end = close.index + close[0].length;
      blocks.push({ start: match.index, end: end, attrs: match[2], body: text.slice(bodyStart, close.index), raw: text.slice(match.index, end) });
      opener.lastIndex = end;
    }
    return blocks;
  }

  function parseToolCalls(input) {
    var text = String(input || '').replace(/<\/?function_calls\s*>/gi, '');
    var calls = [];
    var prose = '';
    var cursor = 0;
    var truncated = false;
    scanBlocks(text).forEach(function (block) {
      prose += text.slice(cursor, block.start);
      /* 没写完的工具块（多半是输出被长度截断）：不执行，交给模型重发。 */
      if (block.open) { truncated = true; cursor = text.length; return; }
      cursor = block.end;
      prose += '\n';
      var call = { name: attribute(block.attrs, 'name'), args: {}, raw: block.raw };
      var params = readParams(block.body);
      if (params) call.args = params;
      else {
        var json = block.body.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
        if (json[0] === '{') {
          try {
            var parsed = JSON.parse(json);
            if (modules.isObject(parsed)) {
              var inner = modules.isObject(parsed.arguments) ? parsed.arguments : modules.isObject(parsed.args) ? parsed.args : modules.isObject(parsed.parameters) ? parsed.parameters : null;
              if (!call.name && typeof (parsed.name || parsed.tool) === 'string') call.name = parsed.name || parsed.tool;
              var source = inner || (call.name && !parsed.name && !parsed.tool ? parsed : {});
              Object.keys(source).forEach(function (key) { call.args[key] = source[key]; });
              call.json = true;
            }
          } catch (error) { call.malformed = '工具块里的 JSON 无法解析'; }
        }
      }
      if (!call.name) call.malformed = '工具块缺少 name';
      calls.push(call);
    });
    prose += text.slice(cursor);
    prose = prose.replace(RESULT_RE, '').replace(/\n{3,}/g, '\n\n').trim();
    return { calls: calls, prose: prose, truncated: truncated };
  }

  /* 把原样文本的参数按工具声明的类型转换；返回 { args } 或 { error }。 */
  function coerceArgs(definition, raw) {
    var args = {};
    var params = definition.params || [];
    for (var index = 0; index < params.length; index += 1) {
      var param = params[index];
      var value = raw[param.name];
      if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '' && param.type !== 'string')) {
        if (param.required) return { error: '缺少必填参数 ' + param.name + '（' + (param.desc || param.type) + '）' };
        continue;
      }
      if (param.type === 'number') {
        var number = typeof value === 'number' ? value : Number(String(value).trim());
        if (!Number.isFinite(number)) return { error: '参数 ' + param.name + ' 需要数字' };
        args[param.name] = number;
      } else if (param.type === 'boolean') {
        args[param.name] = value === true || /^(?:true|1|yes|on|是|开|开启)$/i.test(String(value).trim());
      } else if (param.type === 'json') {
        if (typeof value !== 'string') { args[param.name] = value; continue; }
        var textValue = value.trim();
        try { args[param.name] = JSON.parse(textValue); }
        catch (error) {
          /* 模型常把字符串数组写成逗号或换行分隔的清单。 */
          if (!/^[\[{]/.test(textValue)) {
            var list = textValue.split(/\s*[,，、\n]\s*/).filter(Boolean);
            args[param.name] = list.length > 1 ? list : textValue;
          } else return { error: '参数 ' + param.name + ' 需要合法的 JSON' };
        }
      } else {
        args[param.name] = typeof value === 'string' ? value : JSON.stringify(value);
        if (param.required && !param.allowEmpty && !String(args[param.name]).trim()) return { error: '缺少必填参数 ' + param.name };
      }
    }
    return { args: args };
  }

  function serializeResult(value, cap, overflow) {
    var body;
    if (typeof value === 'string') body = value;
    else {
      try { body = JSON.stringify(value === undefined ? { ok: true } : value, null, 1); }
      catch (error) { body = String(value); }
    }
    if (body.length <= cap) return body;
    if (overflow) {
      var json = value !== null && typeof value === 'object' && /^[\[{]/.test(body);
      var path = overflow(body, json);
      var fields = json && !Array.isArray(value) ? Object.keys(value).slice(0, 16).join('、').slice(0, 180) : '';
      var hint = '\n…（本任务内可 read 或 grep 全文 ' + path + '，共 ' + body.length + ' 字。'
        + (json ? '可加 #/字段 定位。' : '') + (fields ? '顶层字段 ' + fields + '。' : '') + '）';
      var end = Math.max(0, Math.min(cap - hint.length, 2400));
      if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
      return body.slice(0, end) + hint;
    }
    return body.slice(0, cap) + '\n…（结果共 ' + body.length + ' 字，已截断。需要其余部分请用该工具的 offset / limit / path 等参数分段读取）';
  }

  function resultBlock(name, status, body) {
    return '<action_result name="' + name + '" status="' + status + '">\n' + body + '\n</action_result>';
  }

  /* 把一次调用写成文本协议的块（原生的对话记录改走文本协议时用）。 */
  function callBlock(name, args) {
    var source = modules.isObject(args) ? args : {};
    var lines = Object.keys(source).map(function (key) {
      var value = source[key];
      var text = typeof value === 'string' ? value : JSON.stringify(value);
      return '<param name="' + key + '">' + (/<\/(?:param|action)\s*>/i.test(text) ? '<![CDATA[' + text + ']]>' : text) + '</param>';
    });
    return '<action name="' + name + '">\n' + lines.join('\n') + (lines.length ? '\n' : '') + '</action>';
  }

  /* 写给模型看的文本协议说明。 */
  var TEXT_FORMAT = [
    '【工具调用格式】',
    '调用工具时在回复中输出以下块（可先附一句简短说明，同轮可并列多个块）：',
    '<action name="工具名">',
    '<param name="参数名">参数值</param>',
    '</action>',
    '- 参数值按原文直接书写（多行直接换行，json 类型填合法 JSON）；若参数值包含 </param> 或 </action>，用 <![CDATA[ … ]]> 包裹整个值。',
    '- 输出工具块后即结束本轮回复，等待系统通过 <action_result> 返回结果再推进下一步。',
    '- 需要执行操作时直接在本轮写出工具块；纯对话回复时直接面向用户作答。'
  ].join('\n');

  /* ---------- 原生函数调用 ---------- */
  var JSON_TYPES = { string: 'string', number: 'number', boolean: 'boolean' };

  /* 工具定义 → OpenAI 的 function 声明。json 类型的参数可以用 param.schema 给出确切的结构；没给的按字符串声明（内容写 JSON 文本）。 */
  function toolSchema(def) {
    var properties = {};
    var required = [];
    (def.params || []).forEach(function (param) {
      var schema;
      if (param.type === 'json') schema = modules.isObject(param.schema) ? modules.clone(param.schema) : { type: 'string' };
      else schema = { type: JSON_TYPES[param.type] || 'string' };
      var note = param.desc || '';
      if (param.type === 'json' && !modules.isObject(param.schema)) note = (note ? note + '；' : '') + '写成 JSON 文本';
      if (note) schema.description = note;
      properties[param.name] = schema;
      if (param.required) required.push(param.name);
    });
    var effect = typeof def.effect === 'function' ? '' : def.effect === 'write' ? '［写入］' : def.effect === 'danger' ? '［危险］' : '';
    var parameters = { type: 'object', properties: properties };
    if (required.length) parameters.required = required;
    return { type: 'function', function: { name: def.name, description: (effect + String(def.summary || '')).slice(0, 1000), parameters: parameters } };
  }

  /* tool_calls[].function.arguments（JSON 文本）→ { args } 或 { error }。 */
  function nativeArgs(text) {
    if (modules.isObject(text)) return { args: text };
    var source = String(text == null ? '' : text).trim();
    if (!source) return { args: {} };
    try {
      var parsed = JSON.parse(source);
      if (modules.isObject(parsed)) return { args: parsed };
      return { error: '工具参数应当是一个 JSON 对象' };
    } catch (error) {
      return { error: '工具参数不是合法的 JSON（多半被长度截断了）。请重新调用；内容很长时拆成几次。' };
    }
  }

  /*
   * 「只说不做」：回复里没有任何调用，却是一句「我这就去做」。常见原因是工具块被上游吞掉，或模型把说明当成了执行。
   * 只在这一轮还没有调用过任何工具时判断；在向用户提问的不算（那是正常的收尾）。
   */
  var NOW_MARK = /(?:现在|这就|马上|立刻|立即|即刻|随即)[^。！？!?\n]{0,16}(?:开始|执行|动手|着手|读取|查看|检查|核对|定位|调用|处理|去做|来做|做|办|读|查)|稍等|请稍候|稍候片刻|等我一下/;
  var WILL_MARK = /(?:我会先|我将先|我先|让我先|我来先|首先我|我这就|我去|我来)[^。！？!?\n]{0,24}(?:读取|查看|检查|核对|定位|调用|处理|转换|适配|整理|搜索|检索|列出|打开|修改|写入|确认|看看|看一下|读一下|查一下)/;
  var EN_MARK = /\b(?:let me|i(?:'| wi)ll|i am going to|i'm going to|starting now|right away)\b/i;
  var REASON_MARK = /tool[\s_-]?call|call (?:the )?tool|then tool|use (?:the )?tool|function call|工具块|调用工具|工具调用|发起调用/i;

  function stalled(text, reasoning) {
    var body = String(text || '').trim();
    if (!body || body.length > 420) return false;
    if (/[？?]\s*$/.test(body)) return false;
    if (REASON_MARK.test(String(reasoning || ''))) return true;
    if (NOW_MARK.test(body) || EN_MARK.test(body)) return true;
    return body.length <= 240 && !/[？?]/.test(body) && WILL_MARK.test(body);
  }

  /* 仅在明确交付操作结果时核对证据。教学、转述、文案创作和正常问答照常交付。 */
  var DELIVERED = /(?:已(?:经)?|成功)[^。！？\n，,]{0,54}?(?:改为|改成|改好|修改|更新|写入|写好|保存|删除|新建|创建|添加|安装|启用|关闭|开启|生效|可用|部署|调整|替换|设为|设置好|应用|配置好|全部完成)|(?:改|写|装|设置|调整|配置)好了|\b(?:i(?:'ve| have)?|successfully) (?:updated|changed|saved|installed|enabled|deleted|created)\b/i;
  var INCOMPLETE = /未能|没有|未获|未执行|尚未|未成功|无法|失败|未通过|拒绝|未生效|待确认|未保存|还需|保持原样|未写入|未修改|could not|failed to/i;
  var EDIT_REQUEST = /改为|改成|修改|调整|更新|添加|写入|保存|删除|新建|创建|安装|启用|禁用|关闭|开启|替换|设为|应用到|\b(?:change|update|save|remove|install|enable|delete)\b/i;
  var DISCUSSION = /怎么|如何|示例|假设|如果|能否|能不能|是否|讲解|解释|翻译|改写|润色|模拟|只说|只需回复|不要操作|这句话|这段话|文案|[?？]$|\b(?:how|example|translate|explain)\b/i;
  var EDIT_TARGET = /世界书|行为包|卡片|角色卡|预设|楼层|记忆|变量|快捷|按钮|面板|界面|主题|助手|正则|脚本|配置|文件|设置|插件|\w+:\/|(?:把|将).{1,48}改[成为]|\b(?:file|setting|theme|plugin)\b/i;
  var DONE_ONLY = /^(?:好的?[，,。！\s]*)?(?:已经?|全部|都)?(?:完成了?|搞定了?|弄好了?|处理好了?|done|all set)[。.!！\s]*$/i;

  var PANEL_SHOWN = /(?:面板|悬浮球|浮窗).{0,12}(?:已(?:经)?(?:显示|可见|挂载)|成功显示)|已(?:经)?显示(?:了)?(?:面板|悬浮球|浮窗)/;

  /* 清单校验只证明能加载。核对明确的启用、显示声明时再查一次运行时，不额外请求模型。 */
  function packIssue(text, writes, packs, stateOf, all) {
    var show = PANEL_SHOWN.test(text);
    var enable = /(?:已(?:经)?|成功)[^。！？\n，,]{0,30}启用(?!后|时)|\b(?:have |successfully )?enabled\b/i.test(text);
    if (!stateOf || !(show || enable)) return null;
    var names = new Set(packs.keys());
    writes.forEach(function (s) {
      var m = s.ok && s.args && /^assistant:\/?packs\/([a-z0-9-]+)\.json(?:#|$)/.exec(s.args.path);
      if (m) names.add(m[1]);
    });
    /* 有多个包且只提到其中一项时，按点名的包核对。 */
    for (var name of names) {
      if (names.size > 1 && !all && !text.includes(name)) continue;
      var state = stateOf(name);
      if (!state) continue;
      var hint = '通过 assistant:/packs/' + name + '.json 设置 enabled 和 shown，按需用 skill_status 核对。';
      if (!state.enabled) return { reason: '行为包 ' + name + ' 已保存，当前聊天尚未启用。', hint: hint };
      var panel = state.panel;
      if (show && !(panel && panel.shown && panel.visible && !panel.why)) {
        return { reason: '行为包 ' + name + ' 已启用，面板入口尚未显示。' + (panel && panel.why || ''), hint: hint };
      }
    }
    return null;
  }

  // 有明确任务时逐句辨认，尾随的「还需要别的吗」不抵销前面的交付声明。
  function claimsChange(text) {
    return text.replace(/"[^"\n]*"|『[^』]*』|\x60[^\x60\n]*\x60/g, '').split(/[。；;！!\n]+/).some(function (sentence) {
      if (/^(?:如果|假如|假设|若是?|等到|只有|举例|例如)/.test(sentence.trim())) return false;
      return sentence.split(/[，,]/).some(function (part) {
        part = part.trim();
        if (!part || INCOMPLETE.test(part) || /[？?]|还没|没能|尚不能|并未|还未|有待|是否|能否|能不能|吗$/.test(part)) return false;
        return DONE_ONLY.test(part) || DELIVERED.test(part) || PANEL_SHOWN.test(part) ||
          /搞定|弄妥了?|整好了?|全(?:部)?完成|直接点|已经?就绪|都好(?:了|啦)|已(?:经)?(?:按要求处理|显示|试跑|完成)|可以用了/.test(part);
      });
    });
  }

  function deliveryIssue(input, answer, steps, packState, proof, hasGoal) {
    var text = String(answer || '').replace(/```[\s\S]*?```|「[^」]*」|“[^”]*”/g, '').trim();
    var done = DONE_ONLY.test(text);
    if (hasGoal || proof) {
      if (!claimsChange(text)) return null;
    } else if ((!done && !DELIVERED.test(text) && !PANEL_SHOWN.test(text)) || INCOMPLETE.test(text)) return null;
    // 一句明确的委托即使没有产生写工具回执，也要用宿主事实核实交付声明。
    var writes = steps.filter(function (s) { return ['write','danger','note'].includes(s.tier); });
    if (hasGoal && !proof && !writes.length) {
      if (steps.some(function (s) { return s.denied; })) return { denied: true, reason: '操作未获准，修改未执行。' };
      return { inspect: true };
    }
    if (proof && proof.issues.length) {
      if (steps.some(function (s) { return s.denied; })) return { denied: true, reason: '已保留此前的结果。你拒绝的修改未执行。' };
      if (steps.some(function (s) { return s.conflict; })) return { reported: true, reason: proof.issues.join(' ') };
      return { reported: true, reason: '尚未全部完成。' + proof.issues.join('、').replace(/[。]+$/, '') + '。' };
    }
    /* 清单和资源可分次写入。按包名看最后一次重载，按具体目标看最后一次操作。 */
    var packs = new Map(), targets = new Map();
    writes.forEach(function (step) {
      var a = step.args || {};
      (step.validation || []).forEach(function (row) { packs.set(row.skill, row); });
      targets.set(a.path || (step.name === 'skill_run' ? step.name + '/' + a.name + '/' + a.action : step.name), step);
    });
    var bad = Array.from(packs.values()).find(function (row) { return !row.ok; });
    var failed = Array.from(targets.values()).filter(function (step) { return !step.ok && !step.saved; });
    var denied = failed.some(function (s) { return s.denied; });
    var all = done || /全部|全都|均已|都已|都(?:改|写|装|设置|调整|配置)好了|一并|\ball\b/i.test(text);
    if (bad && (all || /行为包|面板|技能|skill|可用/i.test(text))) {
      return { denied: denied, reason: bad.skill + ' 文件已保存，行为包校验未通过。' + (bad.errors || []).map(function (e) { return e.path + ' ' + e.message; }).join('，').slice(0, 220) };
    }
    var success = writes.some(function (s) { return s.ok; });
    if (failed.length) {
      var last = failed[failed.length - 1];
      if (success) {
        var named = failed.find(function (s) { return s.args && s.args.path && text.includes(s.args.path); });
        if (!all && !named) return null;
        last = named || last;
      }
      var prefix = success ? '部分操作已完成。' : '';
      var path = (last.args || {}).path || last.name;
      if (last.denied) return { denied: true, reason: prefix + '对 ' + path + ' 的修改未执行。' };
      var detail = String(last.summary || '');
      return { denied: denied, reason: prefix + '以下修改尚未核实。' + (detail.includes(path) ? detail : path + ' ' + detail) };
    }
    if (writes.length) return packIssue(text, writes, packs, packState, all);
    if (steps.some(function (s) { return s.tier === 'net' && s.ok; })) return null;
    var task = String(input || '').trim();
    if (!EDIT_REQUEST.test(task) || DISCUSSION.test(task) || !EDIT_TARGET.test(task)) return null;
    return { reason: '本轮还没有执行写入，修改尚未核实。' };
  }

  modules.agentProtocol = {
    parse: parseToolCalls, coerce: coerceArgs, serialize: serializeResult, resultBlock: resultBlock, callBlock: callBlock,
    toolSchema: toolSchema, nativeArgs: nativeArgs, stalled: stalled, deliveryIssue: deliveryIssue, TEXT_FORMAT: TEXT_FORMAT
  };
  modules.parseAgentToolCalls = parseToolCalls;
  modules.coerceAgentArgs = coerceArgs;
})(typeof globalThis !== 'undefined' ? globalThis : window);
