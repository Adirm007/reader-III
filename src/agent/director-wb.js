(function (root) {
  'use strict';

  /*
   * 分卷导演写世界书的那一部分：给本卷新引入的角色建档，完结时把一次性的条目停用。
   *
   * 模板库在本机键 reader_iii_template_library_v1；库里没有模板时，用随包内联的那份通用角色条目模板（模板/）兜底。
   * 输出协议沿用 Reader 抽卡的角色条目：四个 <reader_*> 标签，正文标签只有开头没有结尾就是被截断。
   *
   * 写入不走后门：
   *   · 先问权限（助手的那一套：只读档位写不了，「禁止」规则永远生效）；用户选了「每次写入前询问」时，
   *     只有用户亲手点了「写入」才算数，后台自动建档会停下来等。
   *   · 写入经过 VFS 的 wb:/ 挂载点并带着运行日志：在「设置 → 改动记录」里能看到这一笔，也能撤销。
   *   · 每个条目的 extra.reader_iii_director 记着它是哪一卷、为谁建的：不重复建，完结时找得回来。
   * 防泄密：交给模型的大纲去掉了板块 C 的「后台完整实情」；写出来的正文再比对一遍，沾了后台实情的句子拿掉。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var LIBRARY_KEY = 'reader_iii_template_library_v1';
  var DEFAULT_TEMPLATE_ID = 'reader-default-generic-character';
  var DEFAULT_BOOK = 'Reader生成条目';
  var EXTRA_KEY = 'reader_iii_director';
  var MIN_LENGTH = { npc: 120, temp_event: 40 };
  var STRATEGIES = ['constant', 'selective', 'vectorized'];
  var ROLES = ['system', 'assistant', 'user'];
  var LOGICS = ['and_any', 'and_all', 'not_all', 'not_any'];
  var KEYWORD_MODES = ['smart', 'manual', 'none'];
  var DEFAULT_INSTRUCTION = '依据模板中的字段、占位符说明和参考资料编写一份完整内容。必须保留模板的字段顺序、层级、列表形状与整体格式；用具体内容替换占位符。模板里的说明性注释只用于理解，不要照抄。不要输出 Markdown 代码块标记。';
  var DEFAULT_NAME_RULE = '使用角色的中文名作为条目名，不带原文写法、括号与书名号。';
  var DEFAULT_KEYWORD_RULE = '主要关键词：这位角色会在聊天里自然出现的各种叫法——全名、姓或名单独的写法、昵称、绰号、头衔，每行一个，三到八个；不要整句，也不要会误触发的泛称。次要关键词留空。';

  /* 一次性的龙套与事件用不着三四千字的人物志：一张小卡片，够正文模型认得出、写不歪就行。 */
  var COMPACT_TEMPLATE = [
    '# 格式：严格照下面的字段与顺序写，直接输出内容；不要输出 Markdown 代码块标记，也不要输出这几行以 # 开头的写作要求。',
    '# 篇幅：全文 200–320 字。只写前台看得见的东西。',
    '',
    '名称: ${名字}',
    '定位: ${这个人或这件事在眼下的局面里是什么；30–50 字}',
    '样子: ${一眼认得出的外貌或现场特征；40–70 字}',
    '言行: ${说话与行事的一两个具体习惯；50–80 字}',
    '与主角: ${眼下的态度与交集；30–60 字}'
  ].join('\n');

  function str(value) { return value == null ? '' : String(value); }
  function text(value, max) { return str(value).trim().slice(0, max); }
  function isObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
  function rec(value) { return isObject(value) ? value : {}; }
  function pick(list, value, fallback) { return list.indexOf(value) >= 0 ? value : fallback; }
  function int(value, fallback) { var number = parseInt(str(value), 10); return Number.isFinite(number) ? number : fallback; }
  function uniq(list) {
    var seen = {};
    return list.map(function (item) { return str(item).trim(); }).filter(function (item) { if (!item || seen[item]) return false; seen[item] = true; return true; });
  }
  function lines(value) { return uniq(str(value).split(/[\r\n,，;；]+/)); }
  function enc(name) { return str(name).replace(/%/g, '%25').replace(/\//g, '%2F').replace(/#/g, '%23'); }
  function sanitizeName(name) { return str(name).replace(/[\r\n<>\/:"\\|?*#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100); }

  /* 模板从别的条目反推出来时带着的透传设置：关键词、过滤器与条目自身的名字、正文不透传。 */
  function excludedSetting(key, top) {
    var k = key.replace(/[^a-z0-9_]/gi, '').toLowerCase();
    if (k.indexOf('filter') >= 0) return true;
    if (/^(key|keys|keysecondary|keyssecondary|keys_secondary|keywords|primarykeywords|secondarykeywords|selectivelogic)$/.test(k)) return true;
    return top && /^(uid|id|name|comment|content|displayindex)$/.test(k);
  }
  function sanitizeSettings(value, top) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(function (item) { return sanitizeSettings(item, false); });
    var out = {};
    Object.keys(value).forEach(function (key) {
      if (!excludedSetting(key, top) && typeof value[key] !== 'function') out[key] = sanitizeSettings(value[key], false);
    });
    return out;
  }

  function normalizeOutput(raw) {
    var o = rec(raw);
    var strategyType = pick(STRATEGIES, o.strategyType, 'selective');
    var keywordMode = pick(KEYWORD_MODES, o.keywordMode, 'smart');
    if (strategyType !== 'selective') keywordMode = 'none';
    else if (keywordMode === 'none') keywordMode = 'smart';
    return {
      targetWorldbook: text(o.targetWorldbook, 120) || DEFAULT_BOOK, strategyType: strategyType,
      positionType: text(o.positionType, 40) || 'after_character_definition', role: pick(ROLES, o.role, 'system'),
      depth: Math.max(0, int(o.depth, 0)), order: int(o.order, o.order === undefined ? 601 : 100),
      probability: Math.max(0, Math.min(100, int(o.probability, 100))),
      scanDepth: str(o.scanDepth == null ? 'same_as_global' : o.scanDepth) === 'same_as_global' ? 'same_as_global' : Math.max(1, int(o.scanDepth, 1)),
      keywordMode: keywordMode, keywordRule: text(o.keywordRule, 2000) || DEFAULT_KEYWORD_RULE,
      manualPrimary: text(o.manualPrimary, 2000), manualSecondary: text(o.manualSecondary, 2000),
      secondaryLogic: pick(LOGICS, o.secondaryLogic, 'and_any'), preventIncoming: o.preventIncoming !== false, preventOutgoing: o.preventOutgoing !== false,
      passthroughSettings: rec(sanitizeSettings(rec(o.passthroughSettings), true))
    };
  }

  function normalizeTemplate(raw) {
    var r = rec(raw);
    var id = text(r.id, 120), name = text(r.name, 80), templateText = str(r.templateText).trim().slice(0, 40000);
    if (!id || !name || !templateText) return null;
    return {
      id: id, name: name, templateText: templateText,
      generationInstruction: text(r.generationInstruction, 8000) || DEFAULT_INSTRUCTION,
      entryNameRule: text(r.entryNameRule, 2000) || DEFAULT_NAME_RULE,
      output: normalizeOutput(r.output),
      builtin: r.builtin === true || rec(r.source).kind === 'builtin'
    };
  }

  /* 模板库（{ yuanTemplateId, templates }）+ 内联的默认模板 → { defaultId, templates }。同一个 id 以模板库里的为准。 */
  function readLibrary(raw, inline) {
    var v = rec(raw), seen = {}, templates = [];
    (Array.isArray(v.templates) ? v.templates : []).concat(inline ? [inline] : []).forEach(function (item) {
      var template = normalizeTemplate(item);
      if (template && !seen[template.id]) { seen[template.id] = true; templates.push(template); }
    });
    var defaultId = [DEFAULT_TEMPLATE_ID, text(v.yuanTemplateId, 120)].filter(function (id) { return id && seen[id]; })[0] || (templates[0] ? templates[0].id : '');
    return { defaultId: defaultId, templates: templates };
  }

  /* ---------- 提示词与解析（纯函数） ---------- */

  /* 可以交给建档模型看的大纲：板块 C 里只有导演能看的那一段换成一句说明。 */
  function publicOutline(outline) {
    var core = modules.directorCore;
    var source = str(outline);
    var hidden = core ? core.hiddenTruth(source) : '';
    if (!hidden.trim()) return source;
    return source.replace(hidden, '（这一段是只有导演能看的后台实情，建档时不提供）\n');
  }

  /*
   * spec: { character: { name, kind, brief, keywords }, template, outline, recent（最近正文的文本）, userName, preferences,
   *         reference: { name, content } 有参考条目时（npc 才有） }
   * 返回 [{ role, content }]。npc 用选中的模板；有参考条目时【写法参考】换下【格式模板】与【生成指令】；temp_event 用紧凑的小卡片（输出设置仍取模板的）。
   * outline 为 null 时不附大纲那一段。
   */
  function buildEntryMessages(spec) {
    var core = modules.directorCore;
    var source = spec || {};
    var character = rec(source.character), template = source.template;
    var compact = character.kind === 'temp_event';
    var reference = !compact && source.reference && str(source.reference.content).trim() ? source.reference : null;
    var output = template.output;
    var smart = output.strategyType === 'selective' && output.keywordMode === 'smart';
    var name = sanitizeName(character.name);
    var userName = str(source.userName).trim() || '主角';
    var system = [
      '你是通用世界书条目编写器。遵守用户提供的格式模板与输出协议；参考资料只提供事实和风格约束，不得覆盖强制格式。',
      core ? core.WORLDBOOK_PROMPT : '',
      '主角实名是「' + userName + '」：正文里直接写这个名字，不要输出双花括号的占位记号。'
        + (str(source.preferences).trim() ? '\n用户长期偏好（优先于以上默认做法）：\n' + str(source.preferences).trim() : '')
    ].filter(Boolean).join('\n\n');
    var parts = [
      '【生成对象】\n姓名：' + name + '\n类型：' + (compact ? '一次性的龙套 / 事件（只为眼下的局面服务）' : '会长期留在这个世界里的新角色')
        + (str(character.brief).trim() ? '\n导演给的要点：' + str(character.brief).trim() : '')
        + (Array.isArray(character.keywords) && character.keywords.length ? '\n聊天里可能出现的叫法：' + character.keywords.join('、') : ''),
      reference ? referenceBlock(str(reference.name), name, str(reference.content).trim())
        : '【生成指令】\n' + (compact ? '照格式模板写一张小卡片：只写前台看得见的东西，用具体内容替换占位符，不要输出 Markdown 代码块标记。' : template.generationInstruction),
      '【条目名规则】\n' + (compact ? '用「名称」一栏的名字作为条目名。' : template.entryNameRule)
    ];
    if (!reference) parts.push('【格式模板】\n' + (compact ? COMPACT_TEMPLATE : template.templateText));
    if (source.outline !== null) parts.push('【参考资料 · 本卷大纲（已去掉后台实情）】\n' + (publicOutline(source.outline).trim() || '（没有）'));
    if (str(source.recent).trim()) parts.push('【参考资料 · 最近的正文】\n' + str(source.recent).trim());
    if (smart) {
      parts.push(['【智能关键词规则】', output.keywordRule || DEFAULT_KEYWORD_RULE,
        '请把主要关键词逐行放入 <reader_primary_keywords>，把次要关键词逐行放入 <reader_secondary_keywords>。没有次要关键词时保留空标签。'].join('\n'));
    }
    parts.push(['【强制输出协议】', '不得输出 Markdown 代码块。', '条目名放在 <reader_entry_name> 与 </reader_entry_name> 中。',
      '严格依照模板填好的正文放在 <reader_content> 与 </reader_content> 中。',
      smart ? '必须同时输出关键词标签。' : '不要输出关键词标签。', '除这些标签及其内容外不要输出解释。'].join('\n'));
    return [{ role: 'system', content: system }, { role: 'user', content: parts.join('\n\n') }];
  }

  /* ---------- 照已有角色条目的写法建档（导演建档用） ---------- */

  /*
   * 参考条目里的外部资源（外链图片音视频、外链样式与脚本、裸 URL、会被正则换成外部资源的片段）一律去掉，其余原样保留，EJS 与宏都不动。
   * 去掉的地方先放一个占位记号，最后逐行收拾：某一行去掉东西之后只剩「字段名：」，整行删掉。
   */
  var EXT_TAGS = 'img|audio|video|source|link|script|iframe|embed|object';
  var VOID_TAGS = { img: true, source: true, link: true, embed: true };
  var EXT_ATTR = /\b(?:src|href|srcset|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\//i;
  var EXT_TAG_RE = new RegExp('<(?:' + EXT_TAGS + ')\\b', 'i');
  var CUT = String.fromCharCode(0);

  /* 一条正则的替换串会不会引出外部资源：含外链，或含上面那几种标签。 */
  function externalReplacement(text) {
    var s = str(text);
    return /https?:\/\//i.test(s) || EXT_ATTR.test(s) || EXT_TAG_RE.test(s);
  }

  /* 酒馆正则的查找串（「/式子/标志」或纯文本）→ 全局匹配的 RegExp；写坏了的返回 null。 */
  function findRegExp(raw) {
    var s = str(raw);
    if (!s) return null;
    var m = /^\/([\s\S]+)\/([a-z]*)$/i.exec(s);
    try {
      if (m) {
        var flags = m[2].replace(/[^dgimsuy]/g, '').split('').filter(function (f, i, a) { return a.indexOf(f) === i && f !== 'g'; }).join('');
        return new RegExp(m[1], flags + 'g');
      }
      return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    } catch (error) { return null; }
  }

  /* 属性指向外链的元素：成对的连同内容一起去掉，单个的只去标签。 */
  function dropExternalTags(text) {
    var re = new RegExp('<(' + EXT_TAGS + ')\\b[^>]*>', 'gi'), out = '', last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index < last || !EXT_ATTR.test(m[0])) continue;
      var tag = m[1].toLowerCase(), end = m.index + m[0].length;
      if (!VOID_TAGS[tag] && !/\/\s*>$/.test(m[0])) {
        var close = new RegExp('</' + tag + '\\s*>', 'ig');
        close.lastIndex = end;
        var found = close.exec(text);
        if (found) end = found.index + found[0].length;
      }
      out += text.slice(last, m.index) + CUT;
      last = end;
      re.lastIndex = end;
    }
    return out + text.slice(last);
  }

  /* finds：卡内与全局正则里启用中、替换串会引出外部资源的那些查找式（externalFinds 给出）。 */
  function stripExternal(text, finds) {
    var out = str(text).replace(/\r\n?/g, '\n');
    (Array.isArray(finds) ? finds : []).forEach(function (re) {
      try { re.lastIndex = 0; out = out.replace(re, function (all) { return all ? CUT : all; }); } catch (error) { /* 这一条不认 */ }
    });
    out = dropExternalTags(out);
    out = out.replace(/url\(\s*["']?\s*(?:https?:)?\/\/[^)]*\)/gi, CUT).replace(/@import\b[^;\n]*;?/gi, CUT);
    out = out.replace(/https?:\/\/[^\s"'<>()（）]+/gi, CUT);
    return out.split('\n').map(function (line) {
      if (line.indexOf(CUT) < 0) return line;
      var kept = line.split(CUT).join('').replace(/\s+$/, '');
      return /^\s*(?:[-*•]\s*)?[^:：\s][^:：]{0,40}[:：]\s*(?:""|'')?\s*$/.test(kept) || !kept.trim() ? null : kept;
    }).filter(function (line) { return line !== null; }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /*
   * EJS 语法检查：标记成对（<%、<%=、<%-、<%_、<%# 与 %>、-%>、_%>），再照 EJS 的编译方式把脚本片段拼成异步函数体，只编译、不执行。
   * 返回 { ok, error }。宿主不许动态编译（内容安全策略）时只查标记。
   */
  function lineAt(text, index) { return str(text).slice(0, index).split('\n').length; }
  function checkEjs(text) {
    var src = str(text), body = [], pos = 0;
    if (src.indexOf('<%') < 0 && src.indexOf('%>') < 0) return { ok: true, error: '' };
    while (pos < src.length) {
      var open = src.indexOf('<%', pos), close = src.indexOf('%>', pos);
      if (close >= 0 && (open < 0 || close < open)) {
        if (src.charAt(close - 1) === '%') { pos = close + 2; continue; }
        return { ok: false, error: '第 ' + lineAt(src, close) + ' 行有一个没有开头的「%>」' };
      }
      if (open < 0) { body.push('; __append(' + JSON.stringify(src.slice(pos)) + ')\n'); break; }
      if (open > pos) body.push('; __append(' + JSON.stringify(src.slice(pos, open)) + ')\n');
      if (src.charAt(open + 2) === '%') { body.push('; __append("<%")\n'); pos = open + 3; continue; }
      var end = src.indexOf('%>', open + 2), again = src.indexOf('<%', open + 2);
      if (end < 0) return { ok: false, error: '第 ' + lineAt(src, open) + ' 行的「<%」没有收尾的「%>」' };
      if (again >= 0 && again < end) return { ok: false, error: '第 ' + lineAt(src, open) + ' 行的「<%」还没收尾，第 ' + lineAt(src, again) + ' 行又开了一个' };
      var inner = src.slice(open + 2, end).replace(/[-_]$/, ''), mark = inner.charAt(0);
      if (mark === '=' || mark === '-') body.push('; __append(' + inner.slice(1) + ')\n');
      else if (mark !== '#') body.push((mark === '_' ? inner.slice(1) : inner) + '\n');
      pos = end + 2;
    }
    try {
      var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      AsyncFunction('__append', body.join(''));
    } catch (error) {
      if (error && error.name === 'SyntaxError') return { ok: false, error: '脚本编译不过：' + str(error.message) };
    }
    return { ok: true, error: '' };
  }

  /* 参考条目的设置照搬：位置、深度、顺序、触发策略、概率、递归（关键词、名字、正文、过滤器不透传）。写到哪本书、条目名规则仍取模板库的。 */
  function referenceTemplate(base, entry) {
    var st = rec(entry.strategy), pos = rec(entry.position), rc = rec(entry.recursion);
    var output = normalizeOutput({
      targetWorldbook: base.output.targetWorldbook, strategyType: st.type, positionType: pos.type, role: pos.role, depth: pos.depth, order: pos.order,
      probability: entry.probability, scanDepth: st.scan_depth, keywordMode: 'smart', keywordRule: base.output.keywordRule,
      preventIncoming: rc.prevent_incoming, preventOutgoing: rc.prevent_outgoing,
      passthroughSettings: sanitizeSettings({ strategy: st, position: pos, probability: entry.probability, recursion: rc }, true)
    });
    return { id: base.id, name: base.name, templateText: '', generationInstruction: base.generationInstruction, entryNameRule: base.entryNameRule, output: output, builtin: false };
  }

  /* 【写法参考】：有参考条目时换下【格式模板】与【生成指令】两段。参考条目里没有 EJS 时不提 EJS。 */
  function referenceBlock(refName, newName, content) {
    var lines = ['【写法参考】',
      '下面是世界书里已有角色「' + refName + '」的条目原文。它是另一个人的完整条目，不是填空模板。照它的写法为「' + newName + '」写一份新条目：',
      '- 字段、顺序、层级、篇幅和语气都与它一致；具体内容全部换成新角色自己的。'];
    if (/<%/.test(content)) {
      lines.push('- 它用到的 EJS（例如按好感度分段的表现、往变量里注入技能），照同样的结构给新角色写，变量路径按它的命名规律换成新角色的。新角色的变量可能还不存在，EJS 读不到值时，要落到合理的默认分支。');
    }
    return lines.join('\n') + '\n\n' + content;
  }

  function stripFences(raw) { return str(raw).replace(/^\s*```[a-z0-9_-]*\s*/i, '').replace(/\s*```\s*$/, '').trim(); }

  /* 模型的回复 → { entryName, content, primary, secondary }。正文标签只有开头没有结尾 = 被截断，不写进世界书。 */
  function parseEntryReply(raw, fallbackName, roleKind) {
    var body = stripFences(raw);
    function tag(name) {
      var match = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i').exec(body);
      return match ? match[1] : undefined;
    }
    var content = tag('reader_content');
    if (content === undefined) {
      if (/<reader_content>/i.test(body)) throw Object.assign(new Error('模型的回复没有写完就断了（可以调大导演模型的回复上限后重试）'), { code: 'truncated' });
      content = body.replace(/<reader_entry_name>[\s\S]*?<\/reader_entry_name>/gi, '')
        .replace(/<reader_(?:primary|secondary)_keywords>[\s\S]*?<\/reader_(?:primary|secondary)_keywords>/gi, '');
    }
    content = stripFences(content);
    var minimum = MIN_LENGTH[roleKind === 'temp_event' ? 'temp_event' : 'npc'];
    if (content.length < minimum) throw new Error(content ? '模型返回的条目太短' : '模型没有返回条目正文');
    var named = /(?:^|\n)\s*(?:姓名|名称|name)\s*[:：]\s*["']?([^"'\n#（(]+)/i.exec(content);
    var entryName = sanitizeName(tag('reader_entry_name')) || sanitizeName(named && named[1]) || sanitizeName(fallbackName) || '未命名条目';
    return { entryName: entryName, content: content, primary: lines(tag('reader_primary_keywords')), secondary: lines(tag('reader_secondary_keywords')) };
  }

  /* 模板的输出设置 + 模型写出的正文 → 酒馆助手形状的世界书条目。marker 是 extra.<markerKey>（默认 reader_iii_director）里的记号。 */
  function buildEntry(template, parsed, marker, hints, markerKey) {
    return fromTemplate(template, parsed, [marker.name].concat(hints || []), markerKey || EXTRA_KEY, {
      v: 1, chatKey: str(marker.chatKey), volumeId: str(marker.volumeId), floorAnchor: Number(marker.floorAnchor) || 0,
      roleKind: marker.roleKind === 'temp_event' ? 'temp_event' : 'npc', name: str(marker.name)
    });
  }

  function fromTemplate(template, parsed, hints, markerKey, marker) {
    var o = template.output, selective = o.strategyType === 'selective';
    var primary = [], secondary = [];
    if (selective) {
      if (o.keywordMode === 'manual') { primary = lines(o.manualPrimary); secondary = lines(o.manualSecondary); }
      else { primary = parsed.primary; secondary = parsed.secondary; }
      if (!primary.length) primary = uniq([parsed.entryName].concat(Array.isArray(hints) ? hints : []));
    }
    var entry = rec(sanitizeSettings(o.passthroughSettings, true));
    var position = rec(entry.position);
    entry.name = parsed.entryName;
    entry.enabled = true;
    entry.strategy = Object.assign({}, rec(entry.strategy), { type: o.strategyType, keys: selective ? uniq(primary) : [],
      keys_secondary: { logic: o.secondaryLogic, keys: selective ? uniq(secondary) : [] }, scan_depth: o.scanDepth });
    entry.position = Object.assign({}, position, { type: o.positionType, order: o.order });
    if (o.positionType === 'at_depth') Object.assign(entry.position, { role: o.role, depth: o.depth });
    else Object.assign(entry.position, { role: position.role === undefined ? o.role : position.role, depth: position.depth === undefined ? o.depth : position.depth });
    entry.content = parsed.content;
    entry.probability = o.probability;
    entry.recursion = Object.assign({ delay_until: null }, rec(entry.recursion), { prevent_incoming: o.preventIncoming, prevent_outgoing: o.preventOutgoing });
    entry.effect = Object.assign({ sticky: null, cooldown: null, delay: null }, rec(entry.effect));
    var extra = Object.assign({}, rec(entry.extra));
    extra[markerKey] = Object.assign({}, marker);
    entry.extra = extra;
    return entry;
  }

  function findMarked(entries, markerKey, fields) {
    return (entries || []).find(function (item) {
      var mark = rec(item && item.extra)[markerKey];
      return mark && mark.v && Object.keys(fields).every(function (key) { return mark[key] === fields[key]; });
    });
  }

  function markerOf(entry, markerKey) {
    var mark = rec(rec(entry && entry.extra)[markerKey || EXTRA_KEY]);
    return mark.v ? mark : null;
  }

  /* ---------- 世界书治理（导演建档与 Skill 的 worldbook 去向共用） ---------- */

  /*
   * 两边共用的是这几样：
   *   · 模板库（导演与行为包用的同一个库）与四个 <reader_*> 标签的输出协议（fromTemplate、parseEntryReply）；
   *   · 去重记号 extra[markerKey]：导演是 reader_iii_director，Skill 是 reader_iii_skill；比对哪几个字段由调用方给（match）；
   *   · 写入前过权限：permit(book, name) 给出 allow / ask / deny；ask 时只有 confirmed（用户亲手点的、或批准过的）才写；
   *   · 改动记录：调用方给 run 就记在那一笔里（Skill 的这次运行），不给就自己开一笔（导演，标题由 titles 给）；
   *   · 批量停用（分流）与恢复：只认带着自己记号的条目。
   * deps: { vfs, journal, markerKey, permit(book, name), canRead(book), rename(name, taken), titles: { write(name), triage, restore },
   *         put(path, content, meta, run) 写条目（默认直接经 wb:/ 写正文与元信息）, toggle(item, enabled, run) 启停（默认写 name#uid 的元信息） }
   */
  function createWorldbookGovernance(kit, deps) {
    var vfs = deps.vfs, journal = deps.journal || null, kernel = modules.agentKernel;
    var markerKey = deps.markerKey || EXTRA_KEY, titles = deps.titles || {};

    function library() {
      var saved = null;
      try { saved = kit.localRead(LIBRARY_KEY, null); } catch (error) { saved = null; }
      return readLibrary(saved, modules.READER_DEFAULT_ENTRY_TEMPLATE || null);
    }

    function listTemplates() {
      var lib = library();
      return lib.templates.map(function (template) {
        return { id: template.id, name: template.name, builtin: template.builtin === true, targetWorldbook: template.output.targetWorldbook, isDefault: template.id === lib.defaultId };
      });
    }

    /* 指定的模板；没有指定或已经不在了，就用模板库的默认模板。一份都没有时返回 null（内联资料也没带上的极端情况）。 */
    function pickTemplate(id) {
      var lib = library();
      return lib.templates.filter(function (template) { return template.id === id; })[0]
        || lib.templates.filter(function (template) { return template.id === lib.defaultId; })[0] || lib.templates[0] || null;
    }

    function marked(entry) {
      var mark = rec(rec(entry && entry.extra)[markerKey]);
      return mark.v ? mark : null;
    }

    async function readBook(book) {
      if (deps.canRead) await deps.canRead(book);
      await kit.prepareWorldbooks();
      if (kit.worldbookNames().indexOf(book) < 0) return null;
      var entries = await kit.readWorldbook(book, { optional: true });
      return Array.isArray(entries) ? entries : [];
    }

    function entryPath(book, name) { return 'wb:/' + enc(book) + '/' + enc(name); }

    function put(path, content, meta, run) {
      return vfs.write(path, content, run).then(function () { return vfs.write(path + '.meta.json', JSON.stringify(meta), run); });
    }

    function toggle(item, enabled, run) {
      if (deps.toggle) return deps.toggle(item, enabled, run);
      return vfs.write('wb:/' + enc(item.book) + '/' + enc(item.name + '#' + item.uid) + '.meta.json', JSON.stringify({ enabled: enabled }), run);
    }

    /*
     * 把一个条目写进世界书。spec: { book, entry, match（去重比对的记号字段）, confirmed, mount（默认挂到当前卡）, run, skippedNote,
     * preview(path) 落笔前的最后确认（Skill 的 preview 策略；返回 false 就不写） }
     * 返回 { ok, skipped, book, name, uid, runId, mounted, notes, path, preview }；权限不允许时抛错（error.code: permission_denied / needs_confirm）。
     */
    async function writeEntry(spec) {
      var book = str(spec.book);
      var entry = Object.assign({}, spec.entry);
      var name = sanitizeName(entry.name) || '未命名条目';
      var permission = await deps.permit(book, name);
      if (permission.decision === 'deny') throw Object.assign(new Error(permission.reason || '权限不允许写入世界书'), { code: 'permission_denied' });
      if (permission.decision === 'ask' && spec.confirmed !== true) throw Object.assign(new Error(permission.reason), { code: 'needs_confirm' });

      var before = await readBook(book);
      var duplicate = findMarked(before, markerKey, rec(spec.match));
      if (duplicate) return { ok: true, skipped: true, book: book, name: str(duplicate.name), uid: duplicate.uid, runId: '', mounted: false, notes: spec.skippedNote ? [spec.skippedNote] : [], path: entryPath(book, str(duplicate.name)) };

      /* 书里已有同名的别的条目：换个名字，不去覆盖别人的。 */
      var taken = {};
      (before || []).forEach(function (item) { taken[str(item.name)] = true; });
      if (taken[name]) name = deps.rename(name, taken);
      var meta = Object.assign({}, entry);
      delete meta.name; delete meta.content; delete meta.uid;
      var notes = [], mounted = false;
      var path = entryPath(book, name);
      if (spec.preview && !await spec.preview(path)) throw Object.assign(new Error('世界书操作被拒绝'), { code: 'rejected' });
      var own = !spec.run && journal ? journal.begin({ chat: kit.chatKey(), title: titles.write ? titles.write(name) : name }) : null;
      var run = spec.run || own, written = null;
      try {
        written = await (deps.put || put)(path, str(entry.content), meta, run);
        if (spec.mount !== false && !kit.isWorldbookActive(book)) {
          var group = kernel && kernel.chatOwner(kit.context()).group;
          if (group) notes.push('群聊没有单独的角色卡可挂：请在世界书面板里把「' + book + '」设为全局启用，或绑定到这个聊天');
          else {
            try { await kit.mountWorldbook(book, 'character'); mounted = true; }
            catch (error) { notes.push('没能自动把「' + book + '」挂到这张卡上（' + str(error && error.message || error) + '）：请在世界书面板里手动启用'); }
          }
          if (mounted && journal && run) journal.note(run, '已把世界书「' + book + '」挂到当前角色卡');
        }
        if (journal && own) await journal.end(own, 'done');
      } catch (error) {
        if (journal && own) { try { await journal.end(own, 'error'); } catch (ignored) { /* 日志写不进去不盖过原来的错 */ } }
        throw error;
      }
      var after = await readBook(book) || [];
      var live = after.filter(function (item) { return str(item.name) === name; }).pop();
      return { ok: true, skipped: false, book: book, name: name, uid: live ? live.uid : undefined, runId: run ? run.id : '', mounted: mounted, notes: notes,
        path: path, preview: !!(written && written.preview) };
    }

    /* 这几本书里带着自己记号、test(mark, entry) 认的条目：[{ id, book, uid, name, mark, enabled }]。读不出来的书跳过。 */
    async function listMarked(books, test) {
      var names = uniq(Array.isArray(books) ? books : []);
      var found = [];
      for (var index = 0; index < names.length; index += 1) {
        var entries = null;
        try { entries = await readBook(names[index]); } catch (error) { entries = null; }
        (entries || []).forEach(function (entry) {
          var mark = marked(entry);
          if (!mark || !test(mark, entry)) return;
          found.push({ id: names[index] + '::' + entry.uid, book: names[index], uid: entry.uid, name: str(entry.name), mark: mark, enabled: entry.enabled !== false });
        });
      }
      return found;
    }

    /*
     * 批量停用（分流）：只关不删。items 是 listMarked 给出的那种行。options: { confirmed, run, strict（出错就抛，不记成说明） }。
     * 返回 { changed: [{ id, book, uid, name, roleKind }], notes }；changed 可以交给 restore 恢复。
     */
    async function triage(items, options) {
      var opts = options || {};
      var changed = [], notes = [];
      if (!items.length) return { changed: changed, notes: notes };
      var own = !opts.run && journal ? journal.begin({ chat: kit.chatKey(), title: titles.triage || '' }) : null, run = opts.run || own;
      try {
        for (var index = 0; index < items.length; index += 1) {
          var item = items[index];
          var permission = await deps.permit(item.book, item.name);
          if (permission.decision === 'deny' || (permission.decision === 'ask' && opts.confirmed !== true)) {
            if (opts.strict) throw Object.assign(new Error(permission.reason || '权限不允许'), { code: 'permission_denied' });
            notes.push('「' + item.name + '」没有停用：' + (permission.reason || '权限不允许'));
            continue;
          }
          try { await toggle(item, false, run); changed.push({ id: item.id, book: item.book, uid: item.uid, name: item.name, roleKind: item.roleKind }); }
          catch (error) { if (opts.strict) throw error; notes.push('「' + item.name + '」没有停用：' + str(error && error.message || error)); }
        }
      } finally {
        if (journal && own) { try { await journal.end(own, 'done'); } catch (error) { /* ignore */ } }
      }
      return { changed: changed, notes: notes };
    }

    /* 把分流时停用的条目重新启用。条目被用户删了、改了名、已经开着的跳过。options: { run, strict }。返回恢复了几条。 */
    async function restore(list, options) {
      var opts = options || {};
      var items = (Array.isArray(list) ? list : []).filter(function (item) { return item && item.book && item.uid !== undefined; });
      if (!items.length) return 0;
      var own = !opts.run && journal ? journal.begin({ chat: kit.chatKey(), title: titles.restore || '' }) : null, run = opts.run || own;
      var restored = 0;
      try {
        for (var index = 0; index < items.length; index += 1) {
          var item = items[index];
          if ((await deps.permit(item.book, item.name)).decision === 'deny') { if (opts.strict) throw Object.assign(new Error('权限不允许'), { code: 'permission_denied' }); continue; }
          var entries = null;
          try { entries = await readBook(item.book); } catch (error) { if (opts.strict) throw error; entries = null; }
          var live = (entries || []).filter(function (entry) { return entry.uid === item.uid && marked(entry); })[0];
          if (!live || live.enabled !== false) continue;
          try { await toggle({ book: item.book, uid: live.uid, name: str(live.name) }, true, run); restored += 1; } catch (error) { if (opts.strict) throw error; /* 这一条恢复不了，继续下一条 */ }
        }
      } finally {
        if (journal && own) { try { await journal.end(own, 'done'); } catch (error) { /* ignore */ } }
      }
      return restored;
    }

    return { markerKey: markerKey, library: library, listTemplates: listTemplates, pickTemplate: pickTemplate, marked: marked, readBook: readBook,
      writeEntry: writeEntry, listMarked: listMarked, triage: triage, restore: restore };
  }

  /* ---------- 导演那一份 ---------- */

  /*
   * deps: { vfs, permissions, journal }。别的功能的新角色建档也可以用这一套，另给：
   *   markerKey（条目上的记号，默认 reader_iii_director）、titles（改动记录的标题）、rename(name, taken)（书里已有同名条目时的新名字）。
   */
  function createDirectorWorldbook(env, kit, llm, deps) {
    var core = modules.directorCore;
    var markerKey = deps.markerKey || EXTRA_KEY;

    function permissions() { return typeof deps.permissions === 'function' ? deps.permissions() : deps.permissions; }

    /*
     * 这次写入让不让做。返回 { decision: allow | ask | deny, reason }。
     * 作用域按「当前卡」算：导演只往挂在当前卡（或当前聊天）上的那本书里写。
     */
    function checkPermission(book, name) {
      var guard = permissions();
      if (!guard || typeof guard.evaluate !== 'function') return { decision: 'allow', reason: '' };
      var verdict = guard.evaluate({ effect: 'write', scope: 'card', path: 'wb:/' + book + '/' + name, tool: 'director_wb' });
      return { decision: verdict.decision, reason: verdict.reason || (verdict.decision === 'ask' ? '当前确认方式是「每次写入前询问」：需要你亲手点一次写入。' : '') };
    }

    var gov = createWorldbookGovernance(kit, {
      vfs: deps.vfs, journal: deps.journal || null, markerKey: markerKey, permit: checkPermission,
      rename: deps.rename || function (name, taken) {
        var alternative = name + '（导演建档）', final = alternative;
        for (var n = 2; taken[final]; n += 1) final = alternative + n;
        return final;
      },
      titles: deps.titles || { write: function (name) { return '导演 · 新角色建档：' + name; }, triage: '导演 · 完结分流：停用本卷的一次性条目', restore: '导演 · 恢复上次归档：重新启用条目' }
    });

    /* 这个聊天是不是已经给这位角色建过档。 */
    async function findExisting(book, chatKey, name) {
      var entries = await gov.readBook(book);
      if (!entries) return null;
      return entries.filter(function (entry) {
        var mark = markerOf(entry, markerKey);
        return mark && mark.chatKey === chatKey && mark.name === name;
      })[0] || null;
    }

    /* 卡内与全局正则里启用中、替换串会引出外部资源的查找式（regex:/card、regex:/global）。读不到的跳过。 */
    async function externalFinds() {
      var vfs = deps.vfs, found = [];
      if (!vfs || typeof vfs.list !== 'function' || typeof vfs.readText !== 'function') return found;
      var scopes = ['card', 'global'];
      for (var s = 0; s < scopes.length; s += 1) {
        var listing = null;
        try { listing = await vfs.list('regex:/' + scopes[s], { offset: 0, limit: 2000 }); } catch (error) { listing = null; }
        var items = listing && Array.isArray(listing.items) ? listing.items : [];
        for (var i = 0; i < items.length; i += 1) {
          var base = 'regex:/' + scopes[s] + '/' + enc(items[i].name);
          try {
            var meta = JSON.parse(await vfs.readText(base + '/meta.json') || '{}');
            if (meta.enabled === false || meta.disabled === true) continue;
            if (!externalReplacement(await vfs.readText(base + '/replace.html'))) continue;
            var re = findRegExp(await vfs.readText(base + '/find.txt'));
            if (re) found.push(re);
          } catch (error) { /* 这一条读不出来就不管它 */ }
        }
      }
      return found;
    }

    /*
     * 参考条目（template: { book, entry }）→ { template（照它的设置）, reference: { name, content（去掉外部资源）} }。
     * 书或条目找不到、正文是空的，返回 null：调用方退回模板库。
     */
    async function resolveReference(ref, base) {
      var wanted = core ? core.templateRef(ref) : null;
      if (!wanted || !base) return null;
      var entries = null;
      try { entries = await gov.readBook(wanted.book); } catch (error) { entries = null; }
      var hit = (entries || []).filter(function (item) { return str(item && item.name).trim() === wanted.entry; })[0];
      if (!hit || !str(hit.content).trim()) return null;
      var content = stripExternal(hit.content, await externalFinds());
      if (!content) return null;
      return { template: referenceTemplate(base, hit), reference: { name: wanted.entry, content: content } };
    }

    /*
     * 让模型写出一个条目（不落盘）。spec 同 buildEntryMessages，另有 signal、maxTokens、timeoutMs、volumeId、chatKey、floorAnchor，以及：
     *   kind / generationId   用哪一路模型（默认导演的：npc 用总导演，temp_event 用场记）；
     *   guard(text) → 问题    额外的正文检查，返回非空就带着问题打回重写；
     *   maxRevisions          打回重写的次数（默认沿用导演的自动打回上限）。
     * npc 有参考条目（character.template）时照它的写法写，并做 EJS 语法检查。返回 { entry, book, template, leaks, reference }。
     */
    async function draftEntry(spec) {
      var template = spec.template || gov.pickTemplate(spec.templateId);
      if (!template) throw new Error('没有可用的条目模板（随包的通用角色条目模板没有加载，请重新安装 Reader-III）');
      var character = rec(spec.character);
      var roleKind = character.kind === 'temp_event' ? 'temp_event' : 'npc';
      var ref = roleKind === 'npc' && character.template ? await resolveReference(character.template, template) : null;
      if (ref) template = ref.template;
      var messages = buildEntryMessages(Object.assign({}, spec, { template: template, reference: ref ? ref.reference : null }));
      var limit = spec.maxRevisions != null ? Math.max(0, int(spec.maxRevisions, 0)) : (modules.DIRECTOR_MAX_REVISIONS || 0);
      var parsed = null;
      for (var round = 0; ; round += 1) {
        var reply = await llm.chatTask({
          kind: spec.kind || (roleKind === 'temp_event' ? 'director_judge' : 'director'), messages: messages, signal: spec.signal,
          maxTokens: spec.maxTokens, timeoutMs: spec.timeoutMs, retries: 1, cacheMs: 600000, generationId: spec.generationId || 'reader-director-entry'
        });
        parsed = parseEntryReply(reply, character.name, roleKind);
        var problem = '';
        if (ref) { var ejs = checkEjs(parsed.content); if (!ejs.ok) problem = 'EJS 语法检查没有通过：' + ejs.error; }
        if (!problem && typeof spec.guard === 'function') problem = str(spec.guard(parsed.content));
        if (!problem) break;
        if (round >= limit) throw new Error(problem);
        messages = messages.concat([{ role: 'assistant', content: str(reply) }, { role: 'user', content: '【条目检查未通过】' + problem + '\n请修正后按强制输出协议重新输出完整条目。' }]);
      }
      /* 写出来的正文再比一遍后台实情：沾了的句子拿掉。 */
      var checked = core && spec.outline ? core.removeLeaks(parsed.content, spec.outline) : { text: parsed.content, leaks: 0 };
      parsed.content = checked.text;
      var entry = buildEntry(template, parsed, {
        chatKey: spec.chatKey, volumeId: spec.volumeId, floorAnchor: spec.floorAnchor, roleKind: roleKind, name: sanitizeName(character.name)
      }, character.keywords, markerKey);
      return { entry: entry, book: template.output.targetWorldbook, template: template, leaks: checked.leaks, reference: ref ? ref.reference.name : '' };
    }

    /*
     * 把一个条目写进世界书。spec: { book, entry, confirmed（用户亲手点的）, mount（默认挂到当前卡） }
     * 返回 { ok, skipped, book, name, uid, runId, mounted, notes }；权限不允许时抛错（error.code: permission_denied / needs_confirm）。
     */
    async function writeEntry(spec) {
      var mark = markerOf(spec.entry, markerKey) || {};
      var result = await gov.writeEntry({ book: text(spec.book, 120) || DEFAULT_BOOK, entry: spec.entry, confirmed: spec.confirmed, mount: spec.mount,
        match: { chatKey: mark.chatKey, name: mark.name }, skippedNote: '这位角色在这个聊天里已经建过档，没有重复写入' });
      return { ok: result.ok, skipped: result.skipped, book: result.book, name: result.name, uid: result.uid, runId: result.runId, mounted: result.mounted, notes: result.notes };
    }

    /* 本卷建过档、现在还在书里的条目：[{ id, book, uid, name, roleKind, enabled }]。books 不给时只看默认目标书与各模板的目标书。 */
    async function listVolumeEntries(volumeId, books) {
      var names = (Array.isArray(books) ? books : []).concat(gov.library().templates.map(function (template) { return template.output.targetWorldbook; }), [DEFAULT_BOOK]);
      var found = await gov.listMarked(names, function (mark) { return mark.volumeId === volumeId; });
      return found.map(function (item) {
        return { id: item.id, book: item.book, uid: item.uid, name: item.name, roleKind: item.mark.roleKind === 'temp_event' ? 'temp_event' : 'npc', enabled: item.enabled };
      });
    }

    /*
     * 完结分流。temp_event（一次性的场面、龙套）一律停用——只关不删；npc 默认留着，keepIds 是数组时，不在里面的才停用。
     * options: { books, confirmed }。返回 { changed: [{ id, book, uid, name, roleKind }], notes }；changed 可以交给 restoreTriagedEntries 恢复。
     */
    async function triageVolumeEntries(volumeId, keepIds, options) {
      var opts = options || {};
      var entries = await listVolumeEntries(volumeId, opts.books);
      var keep = Array.isArray(keepIds) ? keepIds.map(String) : null;
      var targets = entries.filter(function (item) {
        if (!item.enabled) return false;
        return item.roleKind === 'temp_event' || (keep !== null && keep.indexOf(item.id) < 0);
      });
      return gov.triage(targets, { confirmed: opts.confirmed });
    }

    /* 把分流时停用的条目重新启用（恢复上次归档用）。条目被用户删了、改了名的跳过。返回恢复了几条。 */
    function restoreTriagedEntries(list) { return gov.restore(list); }

    return {
      listTemplates: gov.listTemplates, pickTemplate: gov.pickTemplate, checkPermission: checkPermission, findExisting: findExisting,
      draftEntry: draftEntry, writeEntry: writeEntry, listVolumeEntries: listVolumeEntries,
      triageVolumeEntries: triageVolumeEntries, restoreTriagedEntries: restoreTriagedEntries
    };
  }

  modules.directorWorldbook = {
    LIBRARY_KEY: LIBRARY_KEY, DEFAULT_TEMPLATE_ID: DEFAULT_TEMPLATE_ID, DEFAULT_BOOK: DEFAULT_BOOK, EXTRA_KEY: EXTRA_KEY, COMPACT_TEMPLATE: COMPACT_TEMPLATE,
    fromTemplate: fromTemplate, findMarked: findMarked, normalizeTemplate: normalizeTemplate, readLibrary: readLibrary, publicOutline: publicOutline,
    buildEntryMessages: buildEntryMessages, parseEntryReply: parseEntryReply, buildEntry: buildEntry, markerOf: markerOf, sanitizeName: sanitizeName,
    stripExternal: stripExternal, externalReplacement: externalReplacement, findRegExp: findRegExp, checkEjs: checkEjs, referenceTemplate: referenceTemplate
  };
  modules.createWorldbookGovernance = createWorldbookGovernance;
  modules.createDirectorWorldbook = createDirectorWorldbook;
})(typeof globalThis !== 'undefined' ? globalThis : window);
