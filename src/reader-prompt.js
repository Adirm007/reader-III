(function (root) {
  'use strict';

  /*
   * 正文提示词的注入槽。Reader-III 不往正文里放自己的提示词，这里只管别的功能登记的槽位：
   *  · 分卷导演的《本轮导演简报》（agent/director.js 登记 director）；
   *  · 行为包的注入槽（agent/skill-runtime.js 按包登记），以及它们的 before_generation / before_prompt 钩子与正文标记的清理。
   * 每次正文生成时把有内容的槽位渲染为临时世界书条目（位置由 reader-prompt-placement.js 保存），预设漏掉位置时在最终请求中补全；
   * 没有世界书事件的旧版酒馆退回 setExtensionPrompt。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  /*
   * 导演简报不是模板渲染出来的，而是由导演登记的提供者给出一段现成的文本；只要导演在执导，这一槽就注入。
   * 文本在交到这里之前已经解析过主角名、失活了其余宏，所以世界书通道与最终请求的兜底拿到的是同一份，比对得上。
   */
  var DIRECTOR_SLOT = { id: 'reader_iii_director', template: 'director', position: 1, depth: 1 };

  function createPromptRuntime(api, env) {
    var host = env.host;
    var log = env.console || console;
    var kit = api && api.kit || modules.createHostKit(env);
    var stops = [];
    var disposed = false;
    var placement = modules.readerPromptPlacement;
    var turn = null;
    var providers = new Map();
    var touched = new Map();

    function skills() { return host.ReaderIII && host.ReaderIII.skills; }
    function hasHook(on) { var rt = skills(); return !!(rt && rt.hasHook && rt.hasHook(on)); }
    function stripMarkers(text) { return modules.skillTurns ? modules.skillTurns.stripMarkers(text, 'prompt') : text; }
    function hasMarkers() { return !!(modules.skillTurns && modules.skillTurns.hasMarkers('prompt')); }
    function optionalOn(key) {
      var provider = providers.get(key);
      try { return !disposed && !!provider && provider.active() === true; } catch (error) { return false; }
    }
    function anyOptional() {
      for (var key of providers.keys()) if (optionalOn(key)) return true;
      return false;
    }
    function slotInfo(key) {
      if (key === 'director') return DIRECTOR_SLOT;
      return { id: 'reader_iii_skill_' + encodeURIComponent(key), template: key, position: 1, depth: 1 };
    }
    function skillHook(t, name, args) {
      if (!current(t) || !hasHook(name)) return Promise.resolve();
      if (!t.hooks[name]) {
        t.hooks[name] = Promise.resolve().then(function () {
          if (current(t)) return skills().dispatch(name, Object.assign({ type: t.type, turn: t }, args));
        }).catch(function (error) { log.warn('[ReaderIII] ' + name, error); });
      }
      return t.hooks[name];
    }

    function context() { try { return env.context() || null; } catch (error) { return null; } }
    function engaged() { return anyOptional() || hasMarkers() || hasHook('before_generation') || hasHook('before_prompt'); }

    /* 渲染各个槽位，返回 { 槽名: 文本 }：导演在执导时带 director，运行中的行为包带各自的槽。 */
    async function render(generationType, ownerTurn) {
      var output = {};
      if (ownerTurn) await skillHook(ownerTurn, 'before_generation');
      for (var entry of providers) {
        var key = entry[0], provider = entry[1];
        if (!optionalOn(key)) continue;
        try {
          var brief = String(await provider.brief(generationType, ownerTurn) || '').trim();
          if (brief && providers.get(key) === provider && optionalOn(key)) output[key] = brief;
        } catch (error) { log.error('[ReaderIII] ' + key, error); }
      }
      return output;
    }

    function setPrompt(id, text, position, depth, role) {
      var ctx = context();
      if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return false;
      ctx.setExtensionPrompt(id, text || '', text ? position : -1, depth, false, role || 0);
      return true;
    }

    function legacyInject(config, output) {
      var ctx = context() || {};
      var canPlaceInChat = ctx.mainApi === 'openai' && (hasEvent('GENERATE_AFTER_DATA') || hasEvent('CHAT_COMPLETION_SETTINGS_READY'));
      // The old extension-prompt API has no example, author's-note or after-character slot.
      function legacyPosition(p) { return p.position === 4 ? 1 : p.position === 0 ? 2 : 0; }
      providers.forEach(function (_provider, key) {
        var slot = slotInfo(key), d = config[key];
        var brief = d && d.enabled && d.position !== 7 && !(canPlaceInChat && d.position !== 0 && d.position !== 4) ? output[key] || '' : '';
        if (d && (brief || touched.has(key))) {
          setPrompt(slot.id, brief, legacyPosition(d), d.depth, d.role);
          if (brief) touched.set(key, slot);
          else touched.delete(key);
        }
      });
    }

    async function inject() {
      var output = await render();
      if (!hasEvent('WORLDINFO_ENTRIES_LOADED')) legacyInject(placement.placements(context()), output);
      return output;
    }

    function clear() {
      if (turn) turn.listeners.forEach(function (remove) { remove(); });
      turn = null;
      clearExtensionPrompts();
    }

    function clearExtensionPrompts() {
      touched.forEach(function (slot) { setPrompt(slot.id, '', slot.position, slot.depth); });
      touched.clear();
    }

    function eventType(name) {
      var ctx = context();
      var types = ctx && (ctx.eventTypes || ctx.event_types) || env.tavern_events || {};
      return types[name];
    }
    function hasEvent(name) { return !!(context() && context().eventSource && eventType(name)); }
    function subscribe(name, handler, last) {
      var ctx = context();
      var source = ctx && ctx.eventSource;
      var event = eventType(name);
      if (!source || !event) return;
      if (last && typeof source.makeLast === 'function') source.makeLast(event, handler);
      else source.on(event, handler);
      return function () { source.removeListener(event, handler); };
    }
    function listen(name, handler, last) {
      var remove = subscribe(name, handler, last);
      if (remove) stops.push(remove);
    }

    function isStory(type) { return modules.isSkillStoryType ? modules.isSkillStoryType(type) : !type || ['normal', 'regenerate', 'swipe', 'continue', 'group_chat', 'group'].indexOf(type) >= 0; }
    function current(t) { return t && t === turn && !t.auxiliary.length && engaged() && t.key === kit.chatKey(); }

    // Cache only inside this generation. ST deletes the old floor / adds the new user message
    // between GENERATION_AFTER_COMMANDS and the actual world-info scan.
    async function contents(t) {
      if (!t.pending) {
        var request = render(t.type, t).then(function (out) {
          if (t.pending === request) t.output = out;
          return out;
        });
        t.pending = request;
      }
      return t.pending;
    }

    // A preset can await Generate('quiet') or a token-count preview inside a story hook.
    // Neither request owns the story templates. ST previews finish at GENERATE_AFTER_DATA
    // without raising ENDED, and the stop button can emit ENDED for a nested quiet request.
    function pauseForAuxiliary(type, dryRun, started) {
      if (!turn || (!dryRun && isStory(type))) return false;
      var frames = turn.auxiliary;
      var top = frames[frames.length - 1];
      if (!started && top && top.started && top.type === type && top.dryRun === !!dryRun) {
        top.started = false;
      } else {
        if (turn.legacy && !frames.length) clearExtensionPrompts();
        frames.push({ type: type, dryRun: !!dryRun, started: started });
      }
      return true;
    }

    function resumeAfterAuxiliary(t) {
      t.auxiliary.pop();
      if (current(t) && t.legacy && t.output) legacyInject(t.config, t.output);
    }

    function finishLegacyPreview(dryRun) {
      if (!turn || !dryRun || hasEvent('GENERATE_AFTER_DATA')) return;
      var frame = turn.auxiliary[turn.auxiliary.length - 1];
      if (frame && frame.dryRun) resumeAfterAuxiliary(turn);
    }

    async function refreshLegacy() {
      var t = turn;
      if (!current(t) || !t.legacy) return;
      t.pending = t.output = null;
      var output = await contents(t);
      if (current(t) && t.output === output) legacyInject(t.config, output);
    }

    // Activated entries contain ST's own macro-expanded text. The prompt builder then
    // applies WORLD_INFO regex (including per-preset scripts) at the entry's depth.
    var regexEngine;
    listen('WORLD_INFO_ACTIVATED', async function (entries) {
      var t = turn;
      if (!current(t) || !Array.isArray(entries)) return;
      var own = entries.filter(function (entry) { return entry && entry.world === placement.world; });
      if (!own.length) return;
      if (!regexEngine && typeof env.hostImport === 'function') {
        regexEngine = env.hostImport('/scripts/extensions/regex/engine.js').catch(function () { return null; });
      }
      var engine = await regexEngine;
      if (!current(t)) return;
      var disabled = ((context() || {}).extensionSettings || {}).disabledExtensions || [];
      var rules = !disabled.includes('regex') && engine && typeof engine.getRegexScripts === 'function' && engine.regex_placement
        ? engine.getRegexScripts({ allowedOnly: true }).filter(function (rule) {
          return !rule.disabled && rule.promptOnly && Array.isArray(rule.placement) && rule.placement.includes(engine.regex_placement.WORLD_INFO);
        }) : [];
      t.worldEntries = {};
      own.forEach(function (entry) {
        var section = (placement.slots || placement.sections).find(function (item) { return item.uid === entry.uid; });
        if (!section) return;
        var depth = entry.position === 4 ? entry.depth : null;
        var applicable = rules.filter(function (rule) {
          return depth == null || !((rule.minDepth != null && depth < rule.minDepth)
            || (rule.maxDepth != null && rule.maxDepth >= 0 && depth > rule.maxDepth));
        });
        var dynamic = applicable.some(function (rule) { return regexUsesMacros(rule, entry.content); });
        t.worldEntries[section.key] = { entry: entry, engine: engine, rules: applicable, dynamic: dynamic };
      });
    });

    function regexUsesMacros(rule, text) {
      var replacement = String(rule.replaceString || '').replace(/{{match}}/gi, '$0');
      return (Number(rule.substituteRegex) > 0 && String(rule.findRegex).includes('{{')) || replacement.includes('{{')
        || (rule.trimStrings || []).some(function (s) { return String(s).includes('{{'); })
        || (text.includes('{{') && /\$(?:\d+|<)/.test(replacement));
    }

    function applyWithoutMacros(found) {
      var engine = found.engine;
      if (typeof engine.runRegexScript !== 'function') return null;
      var text = found.entry.content;
      for (var i = 0; i < found.rules.length; i += 1) {
        var rule = found.rules[i];
        if (!regexUsesMacros(rule, text)) {
          text = engine.runRegexScript(rule, text);
          continue;
        }
        if (Number(rule.substituteRegex) > 0 && String(rule.findRegex).includes('{{')) return null;
        // Use ST's regex parser and execution limits, with a literal replacement confined
        // to this probe. A preset's unrelated macro regex must not silence this section.
        var marker = 'ReaderIII_regex_probe';
        while (text.includes(marker)) marker += '_';
        var probe = Object.assign({}, rule, { replaceString: marker, trimStrings: [] });
        if (engine.runRegexScript(probe, text) !== text) return null;
      }
      return text;
    }

    function worldText(t, key, original) {
      var found = t.worldEntries && t.worldEntries[key];
      if (!found) return original;
      if (found.text !== undefined) return found.text;
      // Replaying a regex containing macros could write a variable twice or reroll a value.
      // Retain the native output; only restore a version that was actually observed.
      var entry = found.entry, engine = found.engine;
      found.text = entry.content;
      if (engine && typeof engine.getRegexedString === 'function' && engine.regex_placement) {
        try {
          found.text = found.dynamic ? applyWithoutMacros(found) : engine.getRegexedString(entry.content, engine.regex_placement.WORLD_INFO, {
            depth: entry.position === 4 ? entry.depth : null, isMarkdown: false, isPrompt: true
          });
        } catch (error) { if (found.dynamic) found.text = null; log.warn('[ReaderIII] 无法取得世界书正则处理后的文本', error); }
      }
      return found.text;
    }

    function messageText(msg) {
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content;
      if (!Array.isArray(msg.content)) return '';
      return msg.content.filter(function (part) { return part && typeof part.text === 'string'; }).map(function (part) { return part.text; }).join('\n');
    }
    function normalized(text) { return text.replace(/\s+/g, ' ').trim(); }
    function containsBlock(delivered, block) {
      return delivered.includes(normalized(block)) || delivered.includes(normalized(JSON.stringify(block).slice(1, -1)));
    }
    function absent(t, output, text) {
      var delivered = normalized(text);
      return Array.from(providers.keys(), slotInfo).map(function (slot) {
        var block = output[slot.template];
        var p = t.config[slot.template];
        /* 各槽位看各自的开关：这一轮中途停掉的槽不再补回去。 */
        if (!block || !p || !p.enabled || p.position === 7 || !optionalOn(slot.template)) return null;
        var found = t.worldEntries && t.worldEntries[slot.template];
        if (found && found.dynamic && found.entry.content && containsBlock(delivered, found.entry.content)) found.text = found.entry.content;
        if (containsBlock(delivered, block)) return null;
        var processed = worldText(t, slot.template, block);
        if (!processed || (processed !== block && containsBlock(delivered, processed))) return null;
        return { p: p, text: processed };
      }).filter(Boolean);
    }

    function insertionIndex(messages, p) {
      if (p.position === 0) return 0;
      var firstExample = -1, lastExample = -1, history = [];
      var end = messages.length;
      // Keep a trailing assistant prefill as the final message.
      if (end && messages[end - 1].role === 'assistant' && !messages[end - 1].tool_calls) end -= 1;
      for (var i = 0; i < end; i += 1) {
        var msg = messages[i];
        if (msg && /^example_(?:user|assistant)$/i.test(msg.name || '')) {
          if (firstExample < 0) firstExample = i;
          lastExample = i;
        } else if (msg && (msg.role === 'user' || msg.role === 'assistant') && !msg.tool_calls && !msg.function_call) {
          history.push(i);
        }
      }
      if (p.position === 5 && firstExample >= 0) return firstExample;
      if (p.position === 6 && lastExample >= 0) return lastExample + 1;
      var first = history.length ? history[0] : end;
      if (p.position === 1 || p.position === 5 || p.position === 6) return firstExample >= 0 ? Math.min(first, firstExample) : first;
      var depth = p.depth;
      if (p.position === 2 || p.position === 3) {
        var metadata = (context() || {}).chatMetadata || {};
        var note = metadata.note_prompt;
        if (note) for (var n = 0; n < end; n += 1) {
          if (messageText(messages[n]).includes(note) && messages[n].role !== 'tool' && !messages[n].tool_calls) return n + (p.position === 3 ? 1 : 0);
        }
        depth = metadata.note_depth == null ? 4 : Number(metadata.note_depth);
      }
      return depth > 0 && history.length ? history[Math.max(0, history.length - depth)] : end;
    }

    function ensureChat(t, output, messages) {
      var missing = absent(t, output, messages.map(messageText).join('\n'));
      var groups = new Map();
      missing.forEach(function (item) {
        var index = insertionIndex(messages, item.p);
        if (!groups.has(index)) groups.set(index, []);
        groups.get(index).push(item);
      });
      Array.from(groups.keys()).sort(function (a, b) { return b - a; }).forEach(function (index) {
        var rows = groups.get(index).sort(function (a, b) { return a.p.order - b.p.order; }).map(function (item) {
          return { role: item.p.position === 4 ? ['system', 'user', 'assistant'][item.p.role] : 'system', content: item.text };
        });
        messages.splice(index, 0, ...rows);
      });
    }

    async function ensureRequest(data, field, dryRun) {
      var t = turn;
      if (!current(t) || !data || dryRun || !isStory(data.type) || (data.type && t.type && data.type !== t.type)) return;
      var value = data[field];
      if (!Array.isArray(value) && typeof value !== 'string') return;
      var output = await contents(t);
      if (!current(t)) return;
      if (Array.isArray(value)) ensureChat(t, output, value);
      else {
        // A flattened text-completion prompt no longer has role/depth anchors. Keep its
        // generation suffix intact if a preset discarded a world-info slot.
        var missing = absent(t, output, value).sort(function (a, b) { return a.p.order - b.p.order; });
        if (missing.length) {
          // NovelAI Erato requires this pair at the very start of its input.
          var eratoStart = '<|startoftext|><|reserved_special_token81|>';
          var offset = field === 'input' && value.startsWith(eratoStart) ? eratoStart.length : 0;
          // ST may already have wrapped the story in the selected instruct template's system turn.
          var power = (context() || {}).powerUserSettings;
          var instruct = power && power.instruct;
          if (instruct && instruct.enabled && typeof instruct.story_string_prefix === 'string' && instruct.story_string_prefix) {
            var storyPrefix = instruct.story_string_prefix.replace(/{{name}}/gi, 'System') + (instruct.wrap ? '\n' : '');
            if (value.startsWith(storyPrefix, offset)) offset += storyPrefix.length;
          }
          var insert = missing.map(function (item) { return item.text; }).join('\n\n');
          data[field] = value.slice(0, offset) + insert + '\n\n' + value.slice(offset);
        }
      }
    }

    function onGenerateData(data, dryRun) {
      var t = turn;
      if (t && t.auxiliary.length) {
        var frame = t.auxiliary[t.auxiliary.length - 1];
        if (frame.dryRun === !!dryRun) {
          if (!dryRun) t.auxiliaryEnds += 1;
          resumeAfterAuxiliary(t);
        }
        return;
      }
      // ST sends NovelAI's input directly, while Kobold, TextGen and chat assembly use prompt.
      var field = data && data.prompt == null && typeof data.input === 'string' ? 'input' : 'prompt';
      if (current(t) && !dryRun && data && (!data.type || data.type === t.type)) {
        t.auxiliaryEnds = 0;
        t.submitted = typeof data[field] === 'string' || !hasEvent('CHAT_COMPLETION_SETTINGS_READY');
      }
      return ensureRequest(data, field, dryRun);
    }
    function onSettingsReady(data) {
      // generateRaw / assistant side calls can fire this event while a story is running.
      // ST stamps the request type on the outgoing payload (raw/connection tests use quiet).
      if (data && typeof data.type === 'string') {
        if (turn && turn.type === data.type) {
          // A quiet request can fail before either its data or its UI end event. The typed
          // send is unambiguous: a token-count dry run never sends a provider request.
          turn.auxiliary.length = 0;
          turn.auxiliaryEnds = 0;
          turn.submitted = true;
        }
        return ensureRequest(data, 'messages', false);
      }
    }
    function startTurn(type) {
      var t = turn = { key: kit.chatKey(), hooks: Object.create(null), type: type || 'normal', config: placement.placements(context()),
        listeners: [], auxiliary: [], auxiliaryEnds: 0, legacy: !hasEvent('WORLDINFO_ENTRIES_LOADED') };
      // A newly selected preset can install its own makeLast handlers after startup.
      t.listeners = [subscribe('GENERATE_AFTER_DATA', onGenerateData, true),
        subscribe('CHAT_COMPLETION_SETTINGS_READY', onSettingsReady, true)].filter(Boolean);
      return t;
    }

    async function intercept(chat, contextSize, abort, type) {
      if (!isStory(type) || !engaged() || !Array.isArray(chat)) return;
      // 懒加载首次启动时，宿主可能已经发过 AFTER_COMMANDS。
      var t = turn || startTurn(type);
      if (!current(t) || t.type !== (type || 'normal')) return;
      if (hasMarkers()) chat.forEach(function (msg) {
        if (msg && typeof msg.mes === 'string') msg.mes = stripMarkers(msg.mes);
      });
      return skillHook(t, 'before_prompt', { chat: chat, contextSize: contextSize, abort: abort });
    }
    listen('GENERATION_STARTED', function (type, _options, dryRun) { pauseForAuxiliary(type, dryRun, true); });
    listen('GENERATION_AFTER_COMMANDS', async function (type, _options, dryRun) {
      if (pauseForAuxiliary(type, dryRun, false) || dryRun) return;
      clear();
      if (!isStory(type) || !engaged()) return;
      var t = startTurn(type);
      if (t.legacy) {
        var chat = (context() || {}).chat || [];
        var awaitingDeletion = type === 'regenerate' && hasEvent('MESSAGE_DELETED') && chat.length && !chat[chat.length - 1].is_user;
        var awaitingInput = hasHook('before_generation') && (!type || type === 'normal') && hasEvent('MESSAGE_SENT');
        if (!awaitingDeletion && !awaitingInput) await refreshLegacy();
      }
    }, true);
    // ST writes the user's input or deletes the rejected answer after AFTER_COMMANDS.
    // Older hosts take their extension-prompt snapshot after these message events.
    listen('MESSAGE_SENT', refreshLegacy);
    listen('MESSAGE_DELETED', refreshLegacy);
    listen('WORLDINFO_ENTRIES_LOADED', async function (data) {
      var t = turn;
      if (!current(t) || !data || !Array.isArray(data.characterLore)) return;
      var out = await contents(t);
      if (!current(t)) return;
      placement.entries(t.config, out).forEach(function (entry) {
        entry.triggers = [t.type === 'group_chat' || t.type === 'group' ? 'normal' : t.type];
        if (!data.characterLore.some(function (old) { return old.world === entry.world && old.uid === entry.uid; })) data.characterLore.push(entry);
      });
    });
    listen('GENERATION_ENDED', function () {
      if (turn && !turn.submitted && turn.auxiliaryEnds) { turn.auxiliaryEnds -= 1; return; }
      if (turn && turn.auxiliary.length) { resumeAfterAuxiliary(turn); return; }
      clear();
    });
    listen('GENERATION_STOPPED', clear);
    listen('CHAT_CHANGED', clear);
    listen('CHAT_COMPLETION_PROMPT_READY', function (data) {
      if (!data || !Array.isArray(data.chat)) return;
      if (!engaged()) return;
      finishLegacyPreview(data.dryRun);
      /* 行为包在正文里留的标记：发给模型前摘掉。 */
      if (hasMarkers() && !!current(turn) && !data.dryRun) data.chat.forEach(function (message) {
        if (!message || message.role === 'tool' || message.role === 'function') return;
        if (typeof message.content === 'string') message.content = stripMarkers(message.content);
        else if (Array.isArray(message.content)) message.content.forEach(function (part) { if (part && typeof part.text === 'string') part.text = stripMarkers(part.text); });
      });
      if (!hasEvent('GENERATE_AFTER_DATA') && !hasEvent('CHAT_COMPLETION_SETTINGS_READY')) return ensureRequest(data, 'chat', data.dryRun);
    });
    listen('GENERATE_AFTER_COMBINE_PROMPTS', function (data) {
      if (!data || typeof data.prompt !== 'string') return;
      if (!engaged()) return;
      finishLegacyPreview(data.dryRun);
      if (hasMarkers() && current(turn) && !data.dryRun) data.prompt = stripMarkers(data.prompt);
      if (!hasEvent('GENERATE_AFTER_DATA')) return ensureRequest(data, 'prompt', data.dryRun);
    });

    return {
      render: render,
      inject: inject,
      clear: clear,
      intercept: intercept,
      registerSlot: function (key, provider) {
        if (!/^[a-z0-9][a-z0-9_.\/-]*$/i.test(key)) return false;
        if (!provider || typeof provider.active !== 'function' || typeof provider.brief !== 'function') {
          var slot = touched.get(key);
          if (slot) setPrompt(slot.id, '', slot.position, slot.depth);
          touched.delete(key);
          providers.delete(key);
          placement.unregister(key);
          return false;
        }
        if (!placement.register(key, provider)) return false;
        providers.set(key, provider);
        return true;
      },
      dispose: function () {
        disposed = true;
        providers.forEach(function (_provider, key) { placement.unregister(key); });
        clear();
        stops.splice(0).forEach(function (stop) { try { stop(); } catch (error) { /* ignore */ } });
      }
    };
  }

  modules.createPromptRuntime = createPromptRuntime;
})(typeof globalThis !== 'undefined' ? globalThis : window);
