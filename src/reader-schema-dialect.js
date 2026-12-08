(function (root) {
  'use strict';

  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  /*
   * 结构化输出（json_schema）与原生工具声明（tools[].function.parameters）按落地的上游方言收窄。
   *
   * Reader-III 只写标准 JSON Schema。各家上游只认其中一部分，多一个它不认的写法，整次请求就 400：
   *   gemini     酒馆把 json_schema 原样放进 Gemini / Vertex 的 responseSchema，工具参数原样放进 function_declarations。
   *              两处都是 OpenAPI 子集：enum 只收非空字符串，对象必须列出属性，数组必须写 items，
   *              没有 additionalProperties、const、类型数组和 null 类型（改用 nullable）。
   *   anthropic  酒馆给 Claude 的 json_schema 按模型走强制工具或结构化输出；后者不收数值、长度约束，
   *              minItems 只能是 0 或 1，对象只能封闭。这里按严的一边收；工具的 input_schema 什么都收，不动。
   *   openai     其余原样发；json_schema 不满足 OpenAI strict 子集时显式 strict:false（酒馆默认 strict:true，会被拒）。
   * OpenAI 兼容的反代、聚合按模型转发，Gemini / Claude 模型的 schema 照样落进上面两种方言，所以也按模型名判断。
   *
   * 收窄只放宽、不收紧：方言写不出的约束挪进 description，模型照样看得到，结果仍由调用方自己校验。
   * 有两种写法要在回包后复原，收窄时记成复原计划（plan），网关解析回复时套上：
   *   text  写不出的开放对象、任意值、没有 items 的数组改成「JSON 文本」字符串，回包解析回原值；
   *   fill  只有唯一取值、方言又写不出的必填属性（如 version:1、只能是 {} 的对象）不让模型生成，回包补回。
   * 复原对本来就合规范的回复不起作用，所以没收窄的通道、没按 schema 输出的回复套上也无妨。
   */
  var PROFILES = {
    gemini: {
      stringEnums: true,
      nullable: true,
      closed: false,
      keep: function (key, value, kind) {
        if (kind === 'number' || kind === 'integer') return (key === 'minimum' || key === 'maximum') && typeof value === 'number' && isFinite(value);
        if (kind === 'array') return (key === 'minItems' || key === 'maxItems') && isCount(value);
        return false;
      }
    },
    anthropic: {
      stringEnums: false,
      nullable: false,
      closed: true,
      keep: function (key, value, kind) { return kind === 'array' && key === 'minItems' && (value === 0 || value === 1); }
    }
  };
  /* 结构关键字逐个处理，注解直接丢；其余都算约束：方言收就留下，不收就写进说明。 */
  var STRUCTURE = ['type', 'nullable', 'description', 'title', 'enum', 'const', 'properties', 'required', 'additionalProperties',
    'items', 'prefixItems', 'anyOf', 'oneOf', 'allOf', '$ref', '$defs', 'definitions'];
  var ANNOTATION = /^(?:\$schema|\$id|\$anchor|\$comment|default|examples?|deprecated|readOnly|writeOnly|contentMediaType|contentEncoding|propertyOrdering)$/;
  var STRICT_KEYS = /^(?:type|description|title|properties|required|additionalProperties|items|enum|const|anyOf|\$ref|\$defs|definitions|minimum|maximum|exclusiveMinimum|exclusiveMaximum|multipleOf|minItems|maxItems|pattern|format)$/;
  var NOTE_LIMIT = 600;

  function isObj(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function has(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
  function str(value) { return typeof value === 'string' ? value.trim() : ''; }
  function isCount(value) { return typeof value === 'number' && value >= 0 && Math.floor(value) === value; }
  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function parseJson(text) { try { return JSON.parse(text); } catch (error) { return undefined; } }

  function brief(value) {
    var text = JSON.stringify(value);
    return text.length > NOTE_LIMIT ? text.slice(0, NOTE_LIMIT - 1) + '…' : text;
  }

  function annotate(description, note) {
    if (!note) return description;
    return description ? description + '（' + note + '）' : note;
  }

  /* 请求最终落到哪种方言。target 是酒馆聊天补全的请求体，或同形的 { chat_completion_source, model, custom_api_format, opencode_api_format }。 */
  function dialectOf(target) {
    var t = isObj(target) ? target : {};
    var source = str(t.chat_completion_source).toLowerCase();
    var format = str(source === 'custom' ? t.custom_api_format : source === 'opencode' ? t.opencode_api_format : '').toLowerCase();
    var model = str(t.model);
    if (source === 'makersuite' || /^gemini/.test(format)) return 'gemini';
    if (source === 'claude' || format === 'claude_messages') return 'anthropic';
    if (source === 'vertexai') return /(?:^|\/)claude-/i.test(model) ? 'anthropic' : 'gemini';
    if (/gemini/i.test(model)) return 'gemini';
    if (/claude/i.test(model)) return 'anthropic';
    return 'openai';
  }

  /* 展开成统一形状再按方言处理：$ref 内联（外部、递归引用当任意值），allOf 合并，oneOf 视同 anyOf，const 视同单值 enum，类型数组拆成 nullable 加 anyOf。 */
  function expand(input, cx, trail) {
    var node = isObj(input) ? Object.assign({}, input) : {};
    var seen = trail.slice();
    while (typeof node.$ref === 'string') {
      var match = /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(node.$ref);
      var name = match ? match[1].replace(/~1/g, '/').replace(/~0/g, '~') : '';
      delete node.$ref;
      if (!name || seen.indexOf(name) >= 0 || !isObj(cx.defs[name])) {
        var any = {};
        if (typeof node.description === 'string') any.description = node.description;
        return { node: any, trail: seen };
      }
      seen.push(name);
      node = Object.assign({}, cx.defs[name], node);
    }
    if (Array.isArray(node.allOf)) {
      var parts = node.allOf;
      delete node.allOf;
      parts.forEach(function (part) { node = merge(node, expand(part, cx, seen).node); });
    }
    if (Array.isArray(node.oneOf)) {
      if (!Array.isArray(node.anyOf)) node.anyOf = node.oneOf;
      delete node.oneOf;
    }
    if (has(node, 'const')) { node.enum = [node.const]; delete node.const; }
    if (Array.isArray(node.type) || node.type === 'null') {
      var types = [].concat(node.type).filter(function (type) { return typeof type === 'string'; });
      delete node.type;
      if (types.indexOf('null') >= 0) node.nullable = true;
      types = types.filter(function (type) { return type !== 'null'; });
      if (types.length === 1) node.type = types[0];
      else if (types.length > 1) { if (!Array.isArray(node.anyOf)) node.anyOf = types.map(function (type) { return { type: type }; }); }
      else if (!Array.isArray(node.enum)) { node.enum = [null]; delete node.nullable; }
    }
    return { node: node, trail: seen };
  }

  /* allOf 的宽松合并：属性与必填取并集，其余关键字先到先得。 */
  function merge(base, extra) {
    var out = Object.assign({}, extra, base);
    if (isObj(base.properties) && isObj(extra.properties)) {
      out.properties = Object.assign({}, base.properties);
      Object.keys(extra.properties).forEach(function (key) { if (!has(out.properties, key)) out.properties[key] = extra.properties[key]; });
    }
    if (Array.isArray(base.required) && Array.isArray(extra.required)) {
      out.required = base.required.concat(extra.required.filter(function (key) { return base.required.indexOf(key) < 0; }));
    }
    return out;
  }

  function kindOf(node) {
    if (Array.isArray(node.enum) && node.enum.length) return 'enum';
    var type = typeof node.type === 'string' ? node.type : '';
    if (/^(?:string|number|integer|boolean|object|array)$/.test(type)) return type;
    if (Array.isArray(node.anyOf) && node.anyOf.length) return 'anyOf';
    if (isObj(node.properties) || node.additionalProperties !== undefined || node.patternProperties !== undefined) return 'object';
    if (node.items !== undefined || node.prefixItems !== undefined) return 'array';
    return 'any';
  }

  /* 一组标量同属一种 JSON 类型时给出类型名；整数在声明不是 number 时记作 integer。 */
  function familyType(values, declared) {
    if (!values.length) return '';
    if (values.every(function (value) { return typeof value === 'string'; })) return 'string';
    if (values.every(function (value) { return typeof value === 'boolean'; })) return 'boolean';
    if (!values.every(function (value) { return typeof value === 'number'; })) return '';
    return declared !== 'number' && values.every(function (value) { return Math.floor(value) === value; }) ? 'integer' : 'number';
  }

  /* 收窄一个节点。返回 { schema, plan }，或 { fill: 值 }（唯一取值，由上层对象决定省掉后补回，还是改写成 JSON 文本）。 */
  function lowerNode(input, cx, trail) {
    var expanded = expand(input, cx, trail);
    var node = expanded.node, profile = cx.profile, kind = kindOf(node);
    var kept = {}, dropped = {};
    Object.keys(node).forEach(function (key) {
      if (ANNOTATION.test(key) || (STRUCTURE.indexOf(key) >= 0 && !(key === 'anyOf' && kind !== 'anyOf'))) return;
      if (profile.keep(key, node[key], kind)) kept[key] = node[key];
      else dropped[key] = node[key];
    });
    var result = kind === 'enum' ? lowerEnum(node, profile)
      : kind === 'anyOf' ? lowerAnyOf(node, cx, expanded.trail)
      : kind === 'object' ? lowerObject(node, cx, expanded.trail)
      : kind === 'array' ? lowerArray(node, cx, expanded.trail)
      : kind === 'any' ? { text: true }
      : { schema: { type: kind } };
    return finish(result, node, kept, dropped, profile);
  }

  function finish(result, node, kept, dropped, profile) {
    if (has(result, 'fill')) return result;
    var description = str(node.description) || str(node.title);
    if (result.text) {
      var shape = Object.assign({}, node);
      delete shape.description;
      delete shape.title;
      var structure = Object.keys(shape).length ? '，结构 ' + brief(shape) : '';
      return { schema: { type: 'string', description: annotate(description, '写成 JSON 文本' + structure) }, plan: { text: true } };
    }
    var schema = Object.assign(result.schema, kept);
    var notes = Object.assign({}, dropped, result.dropped);
    var own = str(schema.description);
    var text = annotate(description && own && description !== own ? description + '；' + own : description || own,
      Object.keys(notes).length ? '约束 ' + brief(notes) : '');
    if (text) schema.description = text;
    else delete schema.description;
    if (node.nullable === true || result.nullable) {
      if (profile.nullable) schema.nullable = true;
      else if (!result.keepsNull) schema = { anyOf: [schema, { type: 'null' }] };
    }
    return { schema: schema, plan: result.plan || null };
  }

  function lowerEnum(node, profile) {
    var values = [];
    node.enum.forEach(function (value) {
      var key = JSON.stringify(value);
      if (!values.some(function (seen) { return JSON.stringify(seen) === key; })) values.push(value);
    });
    if (values.some(function (value) { return value !== null && typeof value === 'object'; })) return { text: true };
    var hasNull = values.indexOf(null) >= 0;
    var rest = values.filter(function (value) { return value !== null; });
    if (!profile.stringEnums) {
      if (!rest.length) return { schema: { type: 'null' }, keepsNull: true };
      var schema = { enum: values };
      var type = familyType(rest, node.type);
      if (type && !hasNull) schema.type = type;
      return { schema: schema, keepsNull: hasNull };
    }
    var nullable = hasNull || node.nullable === true;
    if (!rest.length) return { fill: null };
    if (rest.every(function (value) { return typeof value === 'string' && value !== ''; })) return { schema: { type: 'string', enum: rest }, nullable: nullable };
    if (rest.length === 1 && !nullable) return { fill: rest[0] };
    /* 数字、布尔、空字符串或混合取值：按类型写，取值清单进说明。 */
    var branches = [];
    var strings = rest.filter(function (value) { return typeof value === 'string'; });
    var numbers = rest.filter(function (value) { return typeof value === 'number'; });
    if (strings.length) branches.push(strings.indexOf('') < 0 ? { type: 'string', enum: strings } : { type: 'string' });
    if (numbers.length) {
      branches.push({ type: familyType(numbers, node.type), minimum: Math.min.apply(null, numbers), maximum: Math.max.apply(null, numbers) });
    }
    if (rest.some(function (value) { return typeof value === 'boolean'; })) branches.push({ type: 'boolean' });
    return { schema: branches.length === 1 ? branches[0] : { anyOf: branches }, nullable: nullable, dropped: { enum: values } };
  }

  function lowerAnyOf(node, cx, trail) {
    var nullable = false, branches = [];
    for (var index = 0; index < node.anyOf.length; index += 1) {
      var branch = expand(node.anyOf[index], cx, trail).node;
      if (cx.profile.nullable && Array.isArray(branch.enum) && branch.enum.length && branch.enum.every(function (value) { return value === null; })) {
        nullable = true;
        continue;
      }
      var lowered = lowerNode(node.anyOf[index], cx, trail);
      /* 分支里有要复原的写法时，回包认不出走的是哪一支：整个节点改写成 JSON 文本。 */
      if (has(lowered, 'fill') || lowered.plan) return { text: true };
      branches.push(lowered.schema);
    }
    if (!branches.length) return nullable ? { fill: null } : { text: true };
    return { schema: branches.length === 1 ? branches[0] : { anyOf: branches }, nullable: nullable };
  }

  function lowerObject(node, cx, trail) {
    var properties = isObj(node.properties) ? node.properties : {};
    var required = Array.isArray(node.required) ? node.required : [];
    var open = node.additionalProperties !== false || node.patternProperties !== undefined;
    var schema = { type: 'object', properties: {} }, steps = {}, fills = {}, planned = false;
    Object.keys(properties).forEach(function (key) {
      if (!key) return;
      var child = lowerNode(properties[key], cx, trail);
      if (has(child, 'fill')) {
        if (required.indexOf(key) >= 0) { steps[key] = { fill: child.fill }; fills[key] = child.fill; planned = true; }
        return;
      }
      schema.properties[key] = child.schema;
      if (child.plan) { steps[key] = child.plan; planned = true; }
    });
    var keys = Object.keys(schema.properties);
    /* 列不出属性的对象：开放的改写成 JSON 文本；封闭的只剩一种取值，补回即可。 */
    if (!keys.length) return open ? { text: true } : { fill: fills };
    var need = required.filter(function (key, index) { return keys.indexOf(key) >= 0 && required.indexOf(key) === index; });
    if (need.length) schema.required = need;
    if (cx.profile.closed) schema.additionalProperties = false;
    return {
      schema: schema,
      plan: planned ? { props: steps } : null,
      dropped: isObj(node.additionalProperties) ? { additionalProperties: node.additionalProperties } : null
    };
  }

  function lowerArray(node, cx, trail) {
    if (node.prefixItems !== undefined || Array.isArray(node.items) || (node.items !== true && !isObj(node.items))) return { text: true };
    var child = lowerNode(node.items, cx, trail);
    if (has(child, 'fill')) return { text: true };
    return { schema: { type: 'array', items: child.schema }, plan: child.plan ? { items: child.plan } : null };
  }

  /* 根必须是列得出属性的对象（responseSchema 与 function_declarations.parameters 都如此）；写不出时 schema 为 null。 */
  function lowerRoot(schema, profile) {
    var defs = {};
    if (isObj(schema)) {
      if (isObj(schema.definitions)) Object.assign(defs, schema.definitions);
      if (isObj(schema.$defs)) Object.assign(defs, schema.$defs);
    }
    var result = lowerNode(schema, { profile: profile, defs: defs }, []);
    return result.schema && result.schema.type === 'object' ? result : { schema: null, plan: null };
  }

  /* OpenAI strict 子集：根是对象，每个对象都封闭且属性全部必填，只用它认的关键字。拿不准一律算不满足，退回非 strict 照样能用。 */
  function strictCompatible(schema) {
    return isObj(schema) && schema.type === 'object' && strictNode(schema, 0);
  }

  function strictNode(node, depth) {
    if (!isObj(node) || depth > 10 || Object.keys(node).some(function (key) { return !STRICT_KEYS.test(key); })) return false;
    var children = [];
    if ([].concat(node.type).indexOf('object') >= 0 || node.properties !== undefined) {
      if (!isObj(node.properties) || node.additionalProperties !== false) return false;
      var required = Array.isArray(node.required) ? node.required : [];
      var keys = Object.keys(node.properties);
      if (keys.some(function (key) { return required.indexOf(key) < 0; })) return false;
      keys.forEach(function (key) { children.push(node.properties[key]); });
    } else if (node.additionalProperties !== undefined || node.required !== undefined) return false;
    if (node.items !== undefined) children.push(node.items);
    [node.anyOf, node.$defs, node.definitions].forEach(function (group) {
      if (Array.isArray(group)) children = children.concat(group);
      else if (isObj(group)) children = children.concat(Object.keys(group).map(function (key) { return group[key]; }));
    });
    return children.every(function (child) { return strictNode(child, depth + 1); });
  }

  /* json_schema 信封 { name, description, value, strict? } → 发给该方言的副本与复原计划；envelope 为 null 表示这家写不出，整个不带。 */
  function fitEnvelope(envelope, dialect) {
    var out = Object.assign({}, envelope), plan = null;
    if (PROFILES[dialect]) {
      var lowered = lowerRoot(envelope.value, PROFILES[dialect]);
      if (!lowered.schema) return { envelope: null, plan: null };
      out.value = lowered.schema;
      plan = lowered.plan;
    }
    out.strict = envelope.strict !== false && strictCompatible(out.value);
    return { envelope: out, plan: plan };
  }

  /*
   * 就地改写请求体里的 json_schema 与 tools，返回复原计划 { json, tools: { 工具名: 计划 } }。
   * 工具声明只在 Gemini 方言下改写：函数只留 name / description / parameters，没有参数的不带 parameters。
   */
  function fit(body, target) {
    var plans = { json: null, tools: null };
    if (!isObj(body)) return plans;
    var dialect = dialectOf(target || body);
    if (isObj(body.json_schema)) {
      var fitted = fitEnvelope(body.json_schema, dialect);
      if (fitted.envelope) body.json_schema = fitted.envelope;
      else delete body.json_schema;
      plans.json = fitted.plan;
    }
    if (dialect === 'gemini' && Array.isArray(body.tools)) {
      var toolPlans = {}, planned = false;
      body.tools = body.tools.map(function (tool) {
        if (!isObj(tool) || tool.type !== 'function' || !isObj(tool.function)) return tool;
        var fn = tool.function, declared = { name: fn.name };
        if (fn.description !== undefined) declared.description = fn.description;
        var lowered = fn.parameters === undefined ? null : lowerRoot(fn.parameters, PROFILES.gemini);
        if (lowered && lowered.schema) declared.parameters = lowered.schema;
        if (lowered && lowered.plan) { toolPlans[fn.name] = lowered.plan; planned = true; }
        return Object.assign({}, tool, { function: declared });
      });
      if (planned) plans.tools = toolPlans;
    }
    return plans;
  }

  /* 按复原计划把「JSON 文本」解回原值、补回没让模型生成的常量。值对不上计划时原样留给调用方校验。 */
  function revive(value, plan) {
    if (!plan) return value;
    if (plan.text) {
      if (typeof value !== 'string') return value;
      var parsed = parseJson(value);
      return parsed === undefined ? value : parsed;
    }
    if (plan.items) return Array.isArray(value) ? value.map(function (item) { return revive(item, plan.items); }) : value;
    if (!plan.props || !isObj(value)) return value;
    var out = Object.assign({}, value);
    Object.keys(plan.props).forEach(function (key) {
      var step = plan.props[key];
      if (has(step, 'fill')) { if (!has(out, key)) out[key] = clone(step.fill); }
      else if (has(out, key)) out[key] = revive(out[key], step);
    });
    return out;
  }

  /* 结构化输出的回复文本；不是 JSON 对象时原样返回。 */
  function reviveText(text, plan) {
    if (!plan || typeof text !== 'string') return text;
    var source = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var parsed = parseJson(source);
    if (parsed === undefined) {
      var start = source.indexOf('{'), end = source.lastIndexOf('}');
      if (start >= 0 && end > start) parsed = parseJson(source.slice(start, end + 1));
    }
    return isObj(parsed) ? JSON.stringify(revive(parsed, plan)) : text;
  }

  /* 工具调用的 arguments（JSON 文本）。 */
  function reviveArgs(text, plan) {
    if (!plan) return text;
    var parsed = typeof text === 'string' ? parseJson(text.trim() || '{}') : text;
    return isObj(parsed) ? JSON.stringify(revive(parsed, plan)) : text;
  }

  modules.schemaDialect = {
    dialectOf: dialectOf,
    lower: function (schema, dialect) { return PROFILES[dialect] ? lowerRoot(schema, PROFILES[dialect]) : { schema: schema, plan: null }; },
    fit: fit,
    fitEnvelope: fitEnvelope,
    strictCompatible: strictCompatible,
    revive: revive,
    reviveText: reviveText,
    reviveArgs: reviveArgs
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
