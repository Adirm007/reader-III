(function (root) {
  'use strict';

  /*
   * Reader-III 统一 LLM 网关。
   * - 方案与路由：「设置 → 模型连接」的本机键（Reader-III 自己的，见 reader-env.js 的 LOCAL_KEYS）里的 presets / defaultId / routes。
   *   单方案格式的 reader_iii_llm_settings_v1 只在 v2 尚不存在时作为迁移来源读取。
   * - 助手、导演与 Skill 的聊天补全使用自己的消息与工具声明，经当前酒馆连接或选定的独立 API 发出。
   *   普通生成与旧宿主保留 generateRaw 等既有接口。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var LEGACY_KEY = 'reader_iii_llm_settings_v1';
  var PRESET_KEY = modules.localKey('dream_independent_api_v2');
  var PANEL_PRESET_ID = 'readerii';
  var TRANSIENT = /\b(?:408|409|425|429|500|502|503|504|520|522|524|529|530)\b|timeout|timed out|超时|overloaded|temporarily|ECONNRESET|network|fetch failed|Failed to fetch|tunnel|未返回可用文本|empty/i;

  function contentText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(function (part) {
      if (typeof part === 'string') return part;
      if (part && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') return part.text;
      return '';
    }).join('');
  }

  function responseText(result) {
    if (typeof result === 'string') return result;
    if (!result || typeof result !== 'object') return '';
    if (typeof result.content === 'string') return result.content;
    var blockText = contentText(result.content);
    if (blockText) return blockText;
    if (typeof result.text === 'string') return result.text;
    if (typeof result.response === 'string') return result.response;
    if (Array.isArray(result.choices) && result.choices[0]) {
      var choice = result.choices[0];
      return contentText(choice.text) || contentText(choice.message && choice.message.content);
    }
    return '';
  }

  function normalizeSettings(input) {
    var source = modules.isObject(input) ? input : {};
    return {
      enabled: source.enabled === true,
      apiurl: String(source.apiurl || '').trim().slice(0, 2048),
      key: String(source.key || '').trim().slice(0, 8192),
      model: String(source.model || '').trim().slice(0, 300),
      source: /^[A-Za-z0-9_-]{1,64}$/.test(String(source.source || 'openai')) ? String(source.source || 'openai') : 'openai'
    };
  }

  function validateEndpoint(settings, requireModel) {
    if (!/^https?:\/\/[^\s]+$/i.test(settings.apiurl)) throw new Error('独立 API 地址必须是完整的 HTTP(S) URL');
    if (requireModel && !settings.model) throw new Error('请填写模型名，或拉取列表后选择模型');
  }

  function usablePreset(preset) {
    return !!(preset && /^https?:\/\//i.test(String(preset.apiurl || '')) && String(preset.model || '').trim());
  }

  function cleanPreset(input) {
    if (!modules.isObject(input)) return null;
    var id = String(input.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!id) return null;
    var preset = {
      id: id,
      name: String(input.name || '').trim().slice(0, 40),
      apiurl: String(input.apiurl || '').trim().slice(0, 500),
      key: String(input.key || '').trim().slice(0, 500),
      model: String(input.model || '').trim().slice(0, 200),
      source: String(input.source || 'openai').trim().slice(0, 40) || 'openai'
    };
    if (!preset.name) preset.name = preset.model || '未命名方案';
    return preset;
  }

  function tokenLimit(value) {
    var number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : 0;
  }

  function metadataLimit(record) {
    if (!record) return 0;
    var limits = [record.context_length, record.contextLength, record.context_window, record.contextWindow, record.max_context_length, record.max_model_len,
      record.max_input_tokens, record.inputTokenLimit, record.input_token_limit, record.top_provider && record.top_provider.context_length,
      record.limits && record.limits.context_window, record.limit && record.limit.context, record.metadata && record.metadata.context_length];
    for (var i = 0; i < limits.length; i++) if (tokenLimit(limits[i])) return tokenLimit(limits[i]);
    return 0;
  }

  function parseGeminiModel(model) {
    var id = String(model || '').trim().toLowerCase();
    var match = /(?:^|[\/:\[\]()\s_-])gemini-(\d+)(?:\.(\d+))?-([a-z0-9._-]+)/.exec(id);
    if (!match) return null;
    var major = Number(match[1]), minor = Number(match[2] || 0), name = match[3];
    var isImage = /(?:^|-)image(?:-|$)/.test(name);
    var family = function (prefix) { return name === prefix || name.indexOf(prefix + '-') === 0; };
    return { major: major, minor: minor, name: name, isImage: isImage, family: family };
  }

  function geminiThinkingSpec(model) {
    var g = parseGeminiModel(model);
    if (!g || g.isImage) return null;
    if (g.major === 2 && g.minor === 5) {
      if (g.family('flash-lite') || g.family('flash')) return { canDisable: true, efforts: ['none', 'minimal', 'low', 'medium', 'high'] };
      if (g.family('pro')) return { canDisable: false, efforts: ['minimal', 'low', 'medium', 'high'] };
      return null;
    }
    if (g.major === 3) {
      if (g.minor === 0 && g.family('pro')) return { canDisable: false, efforts: ['low', 'high'] };
      if (g.family('pro') || ((g.minor === 7 || g.minor === 8) && g.family('flash'))) return { canDisable: false, efforts: ['low', 'medium', 'high'] };
      if (g.family('flash-lite') || g.family('flash')) return { canDisable: false, efforts: ['minimal', 'low', 'medium', 'high'] };
      return null;
    }
    if (g.major >= 4) {
      if (g.family('argon') || g.family('carbon')) return { canDisable: false, efforts: ['low', 'medium', 'high'] };
      return { canDisable: false, efforts: ['low', 'medium', 'high', 'xhigh'] };
    }
    return null;
  }

  function geminiWireEffort(model, effort) {
    var spec = geminiThinkingSpec(model);
    if (!spec) {
      if (effort === 'none') throw new Error('此 Gemini 模型不支持关闭思考，请选择最低或低档位');
      return effort === 'max' ? 'high' : effort;
    }
    if (effort === 'none') {
      if (!spec.canDisable) throw new Error('此 Gemini 模型不支持关闭思考，请选择最低或低档位');
      return 'none';
    }
    if (spec.efforts.indexOf(effort) >= 0) return effort;
    if (effort === 'minimal') return spec.efforts.indexOf('minimal') >= 0 ? 'minimal' : 'low';
    if (effort === 'medium') return spec.efforts.indexOf('medium') >= 0 ? 'medium' : 'low';
    if (effort === 'xhigh' || effort === 'max') return spec.efforts.indexOf('xhigh') >= 0 ? 'xhigh' : 'high';
    return effort;
  }

  function compatibleEffort(model, effort) {
    if (geminiThinkingSpec(model)) return geminiWireEffort(model, effort);
    if (effort === 'max' && /^(?:.*\/)?(?:gpt-|o[1-9]|codex)/i.test(model)) {
      return /^(?:.*\/)?gpt-(?:5\.6|6(?:\.\d+)?)(?:-|$)/i.test(model) ? 'max' : 'xhigh';
    }
    return effort;
  }

  function catalogWindow(model) {
    var id = String(model || '').toLowerCase().split('/').pop().replace(/-(?:\d{4}-\d\d-\d\d|\d{8})$/, '');
    if (/^gpt-4\.1(?:-(?:mini|nano))?$/.test(id)) return 1047576;
    if (/^gpt-4o(?:-mini)?$/.test(id)) return 128000;
    if (/^(?:o3(?:-mini)?|o4-mini)$/.test(id)) return 200000;
    if (/^gpt-5(?:[.]1|[.]2)?(?:-(?:mini|nano|codex|codex-max))?$/.test(id)) return 400000;
    if (/^(?:gpt-5\.3-codex|gpt-5\.4-(?:nano|mini))$/.test(id)) return 400000;
    if (/^gpt-5\.(?:4|5)(?:-pro)?$/.test(id)) return 1050000;
    if (/^claude-(?:(?:opus|sonnet)-4[-.]6|opus-4[-.][78]|(?:opus|sonnet)-5(?:[-.]5)?|haiku-5[-.]5|(?:fable|mythos)-5(?:[-.][12])?)$/.test(id)) return 1000000;
    if (/^claude-(?:(?:opus|sonnet|haiku)-4(?:[-.]1|[-.]5)?|3[-.][57]-sonnet)$/.test(id)) return 200000;
    if (/^gemini-2\.5-flash-image(?:-preview)?$/.test(id)) return 32768;
    if (geminiThinkingSpec(id)) return 1048576;
    return 0;
  }

  function tokenProfileKey(route, source, endpoint, model) {
    // Endpoint URLs may contain a credential in their path. Persist only an opaque identifier.
    return [route || '', source, modules.hashText(endpoint), model].join('|');
  }

  function imageModel(model) {
    return /^(?:gpt-image(?:-[\w.-]+)?|chatgpt-image-latest|dall-e-[23])$/i.test(String(model || '').split('/').pop());
  }

  function imageChatModel(model) {
    return /(?:^|\/)gemini-[\w.-]*image(?:-[\w.-]+)?$/i.test(String(model || ''));
  }

  function outputModalities(record) {
    var modalities = record && (record.output_modalities || record.architecture && record.architecture.output_modalities);
    return Array.isArray(modalities) ? modalities.filter(function (item) { return item === 'text' || item === 'image'; }) : [];
  }

  function generationEndpoint(record) {
    return !!(record && Array.isArray(record.endpoints) && record.endpoints.some(function (url) { return /\/images\/generations$/.test(url); }) &&
      !record.endpoints.some(function (url) { return /\/chat\/completions$/.test(url); }));
  }

  function findRecord(data, model) {
    var records = Array.isArray(data) ? data : data && (data.data || data.models);
    return Array.isArray(records) && records.find(function (record) {
      return record && String(record.id || record.name || '').replace(/^models\//, '') === String(model).replace(/^models\//, '');
    });
  }

  function createLlmGateway(env) {
    var memory = normalizeSettings({});
    var sequence = 0;
    var modelCache = new Map();
    var hostChatModule, hostTextModule;

    function modelProfile(route, options) {
      var api = resolveApi(route), ctx = nativeContext() || {};
      var text = !api && ctx.mainApi === 'textgenerationwebui';
      var settings = text ? ctx.textCompletionSettings || hostTextModule && hostTextModule.textgenerationwebui_settings || {}
        : ctx.chatCompletionSettings || hostChatModule && hostChatModule.oai_settings || {};
      var source = String(api ? api.source : text ? settings.type || ctx.mainApi : settings.chat_completion_source || ctx.mainApi || 'main');
      var model = String(api ? api.model : settings[(source === 'makersuite' ? 'google' : source) + '_model'] || '');
      if (!api && text && hostTextModule && hostTextModule.getTextGenModel) { try { model = String(hostTextModule.getTextGenModel(settings) || ''); } catch (error) { /* 使用上方配置字段兜底 */ } }
      if (!api && !text && hostChatModule && hostChatModule.getChatCompletionModel) { try { model = String(hostChatModule.getChatCompletionModel(settings) || ''); } catch (error) { /* 使用上方配置字段兜底 */ } }
      var endpoint = String(api ? api.apiurl : settings.custom_url && source === 'custom' ? settings.custom_url : settings.reverse_proxy || '');
      if (text && hostTextModule && hostTextModule.getTextGenServer && settings.type) { try { endpoint = String(hostTextModule.getTextGenServer(settings.type) || ''); } catch (error) { /* 使用上方配置字段兜底 */ } }
      var connection = (api ? api.presetId || 'legacy' : 'main') + '|' + endpoint;
      var key = tokenProfileKey(route, (api ? 'preset/' : 'main/') + source, connection, model);
      var cached = modelCache.get(key);
      if (cached && (cached.expires <= Date.now() || api && cached.account !== modules.hashText(api.key || ''))) cached = null;
      var record = !api && !text && hostChatModule && findRecord(hostChatModule.model_list, model);
      var modalities = record ? outputModalities(record) : cached && cached.modalities || [];
      var hostLimit = !api && (tokenLimit(text ? ctx.maxContext : settings.openai_max_context) || tokenLimit(ctx.maxContext));
      var size = tokenLimit(options && options.contextWindow), origin = 'override';
      if (!size) { size = metadataLimit(record) || cached && cached.size; origin = 'metadata'; }
      if (!size && !text) { size = catalogWindow(model); origin = 'catalog'; }
      if (!size) { size = hostLimit; origin = 'host'; }
      if (!size) { size = 32768; origin = 'fallback'; }
      return { model: model, source: source, contextWindow: size, origin: origin, profileKey: key,
        imageGenerationOnly: imageModel(model) || generationEndpoint(record) || !!(cached && cached.imageEndpoint),
        imageChatModel: imageChatModel(model) || modalities.indexOf('image') >= 0, outputModalities: modalities.slice() };
    }

    function assertModelRoute(request) {
      if (request.profileKey && modelProfile(request.route).profileKey !== request.profileKey) {
        var error = new Error('模型连接已切换，请在新模型上重新发送');
        error.code = 'model_changed';
        throw error;
      }
    }

    async function resolveModelCapabilities(route, options) {
      var signal = options && options.signal;
      if (signal && signal.aborted) throw abortError();
      var api = resolveApi(route), ctx = nativeContext() || {};
      if (!api && env.hostImport) {
        try {
          if (ctx.mainApi === 'openai' && !hostChatModule) hostChatModule = await env.hostImport('/scripts/openai.js');
          if (ctx.mainApi === 'textgenerationwebui' && !hostTextModule) hostTextModule = await env.hostImport('/scripts/textgen-settings.js');
        } catch (_) { /* Older hosts still expose the active settings in their context. */ }
      }
      var profile = modelProfile(route, options);
      if (!api || profile.origin === 'override') return profile;
      var cached = modelCache.get(profile.profileKey), fetcher = hostFetch();
      var account = modules.hashText(api.key || '');
      if (!fetcher || cached && cached.account === account && cached.expires > Date.now()) return profile;
      var record = null, controller = typeof AbortController === 'function' ? new AbortController() : null;
      var cancel = function () { if (controller) controller.abort(); };
      var timer = controller && setTimeout(cancel, 3500);
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      try {
        var response;
        var metadataSignal = controller ? controller.signal : signal;
        if (ctx.getRequestHeaders) {
          var config = { chat_completion_source: api.source, reverse_proxy: api.apiurl, proxy_password: api.key || '' };
          if (api.source === 'custom') {
            config.custom_url = api.apiurl;
            config.custom_include_headers = 'Authorization: ' + JSON.stringify(api.key ? 'Bearer ' + api.key : '');
          }
          response = await fetcher('/api/backends/chat-completions/status', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, ctx.getRequestHeaders()), body: JSON.stringify(config), signal: metadataSignal });
        } else if (['openai', 'custom'].indexOf(api.source) >= 0) {
          response = await fetcher(api.apiurl.replace(/\/+$/, '') + '/models', { headers: api.key ? { Authorization: 'Bearer ' + api.key } : {}, signal: metadataSignal, redirect: 'error' });
        }
        if (response && response.ok) record = findRecord(await response.json(), api.model);
      } catch (_) { /* Some proxies expose model IDs only, or omit discovery entirely. */ }
      finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', cancel);
      }
      if (signal && signal.aborted) throw abortError();
      modelCache.set(profile.profileKey, { size: metadataLimit(record), account: account, modalities: outputModalities(record),
        imageEndpoint: generationEndpoint(record), expires: Date.now() + (record ? 300000 : 60000) });
      return modelProfile(route, options);
    }

    function resolveFunction(name) {
      if (env && typeof env.resolveFunction === 'function') {
        var resolved = env.resolveFunction(name);
        if (typeof resolved === 'function') return resolved;
      }
      return env && typeof env[name] === 'function' ? env[name] : null;
    }

    function storage() {
      if (env && env.storage) return env.storage;
      try { return env && env.host && env.host.localStorage || root.localStorage || null; }
      catch (error) { return null; }
    }

    function readJson(key) {
      var target = storage();
      if (!target || typeof target.getItem !== 'function') return null;
      try {
        var raw = target.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch (error) { return null; }
    }

    function writeJson(key, value) {
      var target = storage();
      if (!target || typeof target.setItem !== 'function') return false;
      try { target.setItem(key, JSON.stringify(value)); return true; }
      catch (error) { return false; }
    }

    /* v2 方案表；不存在时返回 null（此时才看旧版单方案）。 */
    function readPresetState() {
      var raw = readJson(PRESET_KEY);
      if (!modules.isObject(raw) || !Array.isArray(raw.presets)) return null;
      var presets = [];
      var seen = Object.create(null);
      raw.presets.forEach(function (item) {
        var preset = cleanPreset(item);
        if (!preset || seen[preset.id] || presets.length >= 30) return;
        seen[preset.id] = true;
        presets.push(preset);
      });
      var routes = {};
      if (modules.isObject(raw.routes)) Object.keys(raw.routes).forEach(function (key) {
        var value = raw.routes[key];
        if (/^[A-Za-z0-9_]{1,40}$/.test(key) && (value === 'tavern' || value === 'default' || seen[value])) routes[key] = value;
      });
      return { version: 2, presets: presets, defaultId: seen[raw.defaultId] ? String(raw.defaultId) : '', routes: routes };
    }

    function legacySettings() {
      var raw = readJson(LEGACY_KEY);
      if (raw) memory = normalizeSettings(raw);
      return modules.clone(memory);
    }

    function presetApi(preset) {
      if (!usablePreset(preset)) return null;
      var api = { apiurl: preset.apiurl, model: preset.model, source: preset.source || 'openai' };
      if (preset.key) api.key = preset.key;
      Object.defineProperty(api, 'presetId', { value: preset.id });
      return api;
    }

    function connectionState() {
      var raw = readJson(PRESET_KEY);
      if (modules.isObject(raw) && Array.isArray(raw.presets)) return raw;
      // Creating a route must preserve the former single-preset default even before anything has migrated the v1 table.
      var previous = readJson(LEGACY_KEY) || readJson(modules.localKey('dream_independent_api_v1')) || legacySettings();
      var preset = previous.apiurl ? cleanPreset(Object.assign({}, previous, { id: PANEL_PRESET_ID, name: '默认方案' })) : null;
      return { version: 2, routes: {}, presets: preset ? [preset] : [], defaultId: usablePreset(preset) && previous.enabled !== false ? preset.id : '' };
    }

    function dedicatedId(state) {
      var shared = function (id) {
        return state.defaultId === id || Object.keys(state.routes || {}).some(function (route) { return route !== 'agent' && state.routes[route] === id; });
      };
      var existing = state.presets.filter(function (item) {
        return item && /^readerii-agent(?:-\d+)?$/.test(item.id) && item.name === '夜梦助手专用' && !shared(item.id);
      });
      if (existing.length) return (existing.find(function (item) { return state.routes && state.routes.agent === item.id; }) || existing[0]).id;
      for (var n = 1; n <= state.presets.length + 1; n++) {
        var id = 'readerii-agent' + (n === 1 ? '' : '-' + n);
        if (!state.presets.some(function (item) { return item && item.id === id; })) return id;
      }
    }

    function getAgentConnection() {
      var state = connectionState(), id = dedicatedId(state);
      var dedicated = state.presets.find(function (item) { return item && item.id === id; });
      var presets = state.presets.filter(usablePreset).map(function (item) {
        return { id: item.id, name: item.name || item.model, model: item.model };
      });
      return {
        selected: state.routes && state.routes.agent || 'default', presets: presets, dedicatedId: id,
        dedicated: dedicated ? { apiurl: dedicated.apiurl, model: dedicated.model, source: dedicated.source || 'openai', hasKey: !!dedicated.key } : null
      };
    }

    function saveAgentConnection(input) {
      if (!modules.isObject(input)) throw new Error('请选择助手连接');
      var state = connectionState(), selected = String(input.selected || '');
      if (modules.isObject(input.dedicated)) {
        var next = input.dedicated;
        selected = dedicatedId(state);
        var index = state.presets.findIndex(function (item) { return item && item.id === selected; });
        var old = state.presets[index];
        var apiurl = String(next.apiurl || '').trim().replace(/\/+$/, ''), key = String(next.key || '').trim();
        var model = String(next.model || '').trim(), source = String(next.source || 'openai');
        validateEndpoint({ apiurl: apiurl, model: model }, true);
        if (apiurl.length > 500 || key.length > 500 || model.length > 200 || !/^[a-zA-Z0-9_-]{1,40}$/.test(source)) throw new Error('连接信息超出方案表支持的长度或格式');
        if (!key && !next.clearKey && old && old.apiurl.replace(/\/+$/, '') === apiurl) key = old.key || '';
        var preset = { id: selected, name: '夜梦助手专用', apiurl: apiurl, model: model, source: source, key: key };
        if (index >= 0) state.presets[index] = preset;
        else {
          if (state.presets.length >= 30) throw new Error('方案表已满，请选择已有方案');
          state.presets.push(preset);
        }
      } else if (selected !== 'default' && selected !== 'tavern' && !state.presets.some(function (item) { return usablePreset(item) && item.id === selected; })) {
        throw new Error('选择的方案已不存在或缺少模型、地址');
      }
      state.routes = Object.assign({}, state.routes || {}, { agent: selected });
      if (!writeJson(PRESET_KEY, state)) throw new Error('无法保存助手模型连接，请检查本机存储');
      return getAgentConnection();
    }

    /* 返回 custom_api 配置；null 表示走酒馆当前插头。 */
    function resolveApi(route) {
      var state = readPresetState();
      if (state) {
        var selected = route && state.routes[route] || 'default';
        if (selected === 'tavern') return null;
        var id = selected === 'default' ? state.defaultId : selected;
        for (var index = 0; index < state.presets.length; index += 1) {
          if (state.presets[index].id === id) return presetApi(state.presets[index]);
        }
        return null;
      }
      var legacy = legacySettings();
      if (!legacy.enabled) return null;
      try { validateEndpoint(legacy, true); } catch (error) { return null; }
      return { apiurl: legacy.apiurl, key: legacy.key, model: legacy.model, source: legacy.source || 'openai' };
    }

    /* 单方案接口（readSettings / saveSettings，给程序调用）读写的是「默认方案」。 */
    function readSettings() {
      var state = readPresetState();
      if (!state) return legacySettings();
      var preset = null;
      state.presets.forEach(function (item) { if (item.id === state.defaultId) preset = item; });
      if (!preset) {
        state.presets.forEach(function (item) { if (item.id === PANEL_PRESET_ID) preset = item; });
        return normalizeSettings(preset ? { enabled: false, apiurl: preset.apiurl, key: preset.key, model: preset.model, source: preset.source } : {});
      }
      return normalizeSettings({ enabled: true, apiurl: preset.apiurl, key: preset.key, model: preset.model, source: preset.source });
    }

    function saveSettings(input) {
      var next = normalizeSettings(input);
      if (next.enabled) validateEndpoint(next, true);
      memory = next;
      writeJson(LEGACY_KEY, next);
      var state = readPresetState() || { version: 2, presets: [], defaultId: '', routes: {} };
      var target = null;
      state.presets.forEach(function (item) {
        if (item.id === (next.enabled && state.defaultId ? state.defaultId : PANEL_PRESET_ID)) target = item;
      });
      if (next.apiurl) {
        if (!target) {
          target = { id: PANEL_PRESET_ID, name: '默认方案', apiurl: '', key: '', model: '', source: 'openai' };
          state.presets.push(target);
        }
        target.apiurl = next.apiurl;
        target.key = next.key;
        target.model = next.model;
        target.source = next.source;
        if (!target.name) target.name = next.model || '默认方案';
      }
      if (next.enabled && target) state.defaultId = target.id;
      else if (!next.enabled) state.defaultId = '';
      if (state.presets.length || readJson(PRESET_KEY)) writeJson(PRESET_KEY, state);
      return modules.clone(next);
    }

    function backendSummary(route) {
      var api = resolveApi(route);
      return api
        ? { mode: 'custom', label: '独立 API', model: api.model, apiurl: api.apiurl }
        : { mode: 'main', label: '酒馆主 API', model: '', apiurl: '' };
    }

    async function listModels(input) {
      var candidate = normalizeSettings(Object.assign({}, readSettings(), input || {}, { enabled: true }));
      validateEndpoint(candidate, false);
      var getModelList = resolveFunction('getModelList');
      if (!getModelList) throw new Error('当前酒馆助手未提供 getModelList，仍可手动填写模型名');
      var result = await getModelList({ apiurl: candidate.apiurl, key: candidate.key });
      if (!Array.isArray(result)) throw new Error('模型列表返回格式无效');
      var seen = Object.create(null);
      return result.map(function (item) { return String(typeof item === 'string' ? item : item && (item.id || item.name) || '').trim(); }).filter(function (item) {
        if (!item || seen[item]) return false;
        seen[item] = true;
        return true;
      }).slice(0, 500);
    }

    function stop(generationId) {
      var stopById = resolveFunction('stopGenerationById');
      if (stopById && generationId) {
        try { stopById(String(generationId)); } catch (error) { /* best-effort */ }
      }
    }

    function abortError() {
      var error = new Error('已取消');
      error.name = 'AbortError';
      return error;
    }

    function delay(ms, signal) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { cleanup(); resolve(); }, ms);
        function onAbort() { cleanup(); reject(abortError()); }
        function cleanup() { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); }
        if (signal) {
          if (signal.aborted) { cleanup(); reject(abortError()); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }

    function timeoutError(text) {
      var error = new Error(text);
      error.name = 'TimeoutError';
      error.code = 'timeout';
      return error;
    }

    /*
     * 流式失败（超时、断网、中止、流里报错）时把已经收到的正文挂在错误上：
     *   partialText（去掉思考块的可见正文）、hasToolCalls（断在工具调用里：半截的调用没法用）、
     *   streamStats（收到的字节、正文与思考的字数、耗时）、streamed: true。上层据此决定要不要抢救半稿。
     */
    function withPartial(error, collector) {
      if (!collector || !collector.received()) return error;
      var out = error instanceof Error ? error : new Error(String(error && error.message || error || '模型请求失败'));
      try {
        var partial = collector.partial();
        out.partialText = partial.text;
        out.hasToolCalls = partial.hasToolCalls;
        out.streamStats = collector.stats();
        out.streamed = true;
      } catch (ignored) { /* 错误对象不可写时原样抛出 */ }
      return out;
    }

    /* 流式已经吐出了实质正文：从头重试会把它丢掉，交给调用方抢救（总导演把半稿落进草稿工作台接着写）。 */
    function keepsPartial(error) {
      var min = modules.llmStream ? modules.llmStream.SALVAGE_MIN : 200;
      return !!(error && error.streamed && !error.hasToolCalls && String(error.partialText || '').trim().length >= min);
    }

    /*
     * 一次请求。超时与取消都会通知酒馆停止对应生成，并中止在途的网络请求（run 拿到的 signal 是这一次请求自己的）。
     * watch.collector（流式接收器）：timeoutMs 改按「连续多久没有新数据」计——思考、正文、工具参数、保活注释都会重置计时；
     * 另设一道绝对上限 max(6 × timeoutMs, 30 分钟)，防止异常的代理只发空心跳把连接永远挂住。
     */
    function raceOnce(run, generationId, timeoutMs, signal, watch) {
      var Controller = env && env.host && env.host.AbortController || root.AbortController;
      var inner = typeof Controller === 'function' ? new Controller() : null;
      var collector = watch && watch.collector || null;
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = null, hardTimer = null;
        function finish(fn, value) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (hardTimer) clearTimeout(hardTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (collector) collector.onActivity = null;
          fn(value);
        }
        function cut(error) {
          if (settled) return;
          stop(generationId);
          finish(reject, withPartial(error, collector));
          if (inner) { try { inner.abort(); } catch (ignored) { /* 请求已经结束 */ } }
        }
        function onAbort() { cut(abortError()); }
        function onIdle() {
          cut(timeoutError(collector ? '模型响应超时（连续 ' + Math.round(timeoutMs / 1000) + ' 秒没有收到新数据）' : '模型响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）'));
        }
        if (signal) {
          if (signal.aborted) { reject(abortError()); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
        if (timeoutMs > 0) {
          timer = setTimeout(onIdle, timeoutMs);
          if (collector) {
            collector.onActivity = function () {
              if (settled) return;
              clearTimeout(timer);
              timer = setTimeout(onIdle, timeoutMs);
            };
            var hardMs = Math.max(timeoutMs * 6, 30 * 60 * 1000);
            hardTimer = setTimeout(function () {
              cut(timeoutError('模型响应超时（流式输出超过 ' + Math.round(hardMs / 60000) + ' 分钟的总时长上限）'));
            }, hardMs);
          }
        }
        Promise.resolve().then(function () { return run(inner ? inner.signal : signal); }).then(function (value) { finish(resolve, value); }, function (error) {
          finish(reject, withPartial(error, collector));
        });
      });
    }

    function normalizeMessages(input) {
      var output = [];
      (Array.isArray(input) ? input : []).forEach(function (item) {
        if (!item || typeof item.content !== 'string' || !item.content.trim()) return;
        var role = item.role === 'system' || item.role === 'assistant' ? item.role : 'user';
        var last = output[output.length - 1];
        /* 相邻同角色合并：部分后端要求 user / assistant 严格交替。 */
        if (last && last.role === role && role !== 'system') last.content += '\n\n' + item.content;
        else output.push({ role: role, content: item.content });
      });
      return output;
    }

    function nativeContext() {
      try { return env && env.host && env.host.SillyTavern && typeof env.host.SillyTavern.getContext === 'function' ? env.host.SillyTavern.getContext() : null; }
      catch (error) { return null; }
    }

    function isolatedRoute(request) {
      return request.route === 'agent' || request.route === 'memory';
    }

    // 有些模型把思考放在正文开头；只读取标签之后的正文，保留正文里的引用与代码。
    function visibleText(value) {
      var text = String(value || '');
      var first;
      while ((first = text.match(/^\s*<(think|think_nya)>/i))) {
        var closer = new RegExp('<\\/' + first[1] + '\\s*>', 'i');
        var rest = text.slice(first[0].length);
        var end = closer.exec(rest);
        if (!end) return '';
        text = rest.slice(end.index + end[0].length).replace(/^\s*<!--\s*<\/think>\s*-->/i, '').trimStart();
      }
      return text;
    }

    /* 宿主的文本补全参数构造器会展开正文停止词、负面提示和 DRY 分隔符里的宏。
     * 助手只借用已选的连接、模型和数值采样参数，仍由酒馆后端处理鉴权。 */
    async function isolatedTextCompletion(ctx, textApi, messages, request) {
      var script = await env.hostImport('/script.js');
      var settings = textApi.textgenerationwebui_settings;
      var type = settings.type;
      var limit = request.maxTokens || script.amount_gen;
      var body = {
        api_type: type, api_server: textApi.getTextGenServer(type), model: request.modelOverride || textApi.getTextGenModel(settings),
        prompt: messages.map(function (message) { return message.role + ': ' + message.content; }).join('\n\n') + '\n\nassistant:',
        stream: false, max_tokens: limit, max_new_tokens: limit, temperature: settings.temp, top_p: settings.top_p,
        top_k: settings.top_k, min_p: settings.min_p, repetition_penalty: settings.rep_pen,
        presence_penalty: settings.presence_pen, frequency_penalty: settings.freq_pen, include_reasoning: settings.include_reasoning
      };
      if (settings.seed >= 0) body.seed = settings.seed;
      /*
       * 消息是按「角色: 正文」平铺的，模型写完这一轮就该停：不能接着替 user / system 往下编
       * （文本协议下它会顺手编出工具结果）。只用这两条固定的轮次边界，不沿用正文预设的停止词。
       */
      body.stop = ['\n\nuser:', '\n\nsystem:'];
      if (type === 'koboldcpp') body.stop_sequence = body.stop.slice();
      if (type === 'ollama' || type === 'llamacpp') {
        body.num_ctx = tokenLimit(request.contextWindow) || script.max_context;
        body.repeat_penalty = settings.rep_pen;
        body.repeat_last_n = settings.rep_pen_range;
        if (type === 'ollama') body.num_predict = limit;
        else body.n_predict = limit;
      }
      if (type === 'openrouter') {
        body.provider = settings.openrouter_providers;
        body.quantizations = settings.openrouter_quantizations;
        body.allow_fallbacks = settings.openrouter_allow_fallbacks;
      }
      if (request.jsonSchema && (type === 'tabby' || type === 'llamacpp')) body.json_schema = request.jsonSchema.value;
      if (request.jsonSchema && type === 'aphrodite') body.guided_json = request.jsonSchema.value;
      var response = await hostFetch()('/api/backends/text-completions/generate', {
        method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(body), signal: request.signal
      });
      if (!response.ok) throw new Error('文本补全返回 HTTP ' + response.status + '：' + await readFailure(response));
      return script.extractMessageFromData(JSON.parse(await response.text()), ctx.mainApi);
    }

    /* 这一次请求用的流式接收器：调用方要了 stream，而且流式模块在场。每次尝试各用一个新的。 */
    function streamCollector(request) {
      if (request.stream !== true || !modules.llmStream || typeof modules.llmStream.createCollector !== 'function') return null;
      return modules.llmStream.createCollector({ onProgress: typeof request.onStream === 'function' ? request.onStream : null });
    }

    function reportUsage(request, result) {
      if (typeof request.onUsage !== 'function') return;
      try { request.onUsage(result && (result.usage || result.usageMetadata) || null); }
      catch (_) { /* 用量显示不参与重试决策 */ }
    }

    /*
     * 多轮消息生成。request:
     *   messages [{role, content}]  route  maxTokens  temperature  timeoutMs  retries  signal  jsonSchema
     *   stream      true：能流式的通道（酒馆后端、直连）边收边读，timeoutMs 改为空闲超时；别的通道照旧整份返回
     *   onStream    流式进度回调（节流过的）：{ phase, textChars, reasoningChars, toolName, toolChars, … }
     *   onUsage     每次收到响应回调用量原文；上游未提供时传 null
     *   allowEmpty  空回复不算失败（总导演的草稿工作台已经写好时，最后一句确认可以是空的）
     * 返回文本；空回复与瞬时错误按 retries 重试。流式已经吐出实质正文后断开的，不从头重试，错误上带着 partialText。
     */
    async function chat(input, rich) {
      var request = Object.assign({}, input || {});
      assertModelRoute(request);
      if (!rich) request.textOnly = true;
      var messages = normalizeMessages(request.messages);
      if (!messages.length) throw new Error('Reader LLM 调用缺少消息');
      var api = Object.prototype.hasOwnProperty.call(request, 'api') ? request.api : resolveApi(request.route);
      if (rich && wantsImageEndpoint(request, api)) return generateImages(api, messages, request);
      var generateRaw = resolveFunction('generateRaw');
      var retries = Math.max(0, Math.min(5, request.retries === undefined ? 2 : Math.trunc(Number(request.retries) || 0)));
      var timeoutMs = Math.max(0, Number(request.timeoutMs === undefined ? 180000 : request.timeoutMs) || 0);
      var lastError = null;
      for (var attempt = 0; attempt <= retries; attempt += 1) {
        if (request.signal && request.signal.aborted) throw abortError();
        var generationId = String(request.generationId || 'reader-llm') + '-' + Date.now().toString(36) + '-' + (++sequence).toString(36);
        var collector = streamCollector(request);
        var plans = {};
        try {
          var result = await raceOnce(async function (signal) {
            var live = Object.assign({}, request, { signal: signal, streamCollector: collector, schemaFit: plans });
            if (isolatedRoute(request)) {
              var ctx = nativeContext();
              if (ctx && typeof ctx.getRequestHeaders === 'function' && (api || ctx.mainApi === 'openai')) {
                var options = Object.assign({}, live, { timeoutMs: timeoutMs, tools: undefined, toolChoice: undefined });
                return api ? backendRequest(api, messages, options) : mainRequest(messages, options);
              }
              if (api && hostFetch()) return directRequest(api, messages, live);
              if (ctx && ctx.mainApi === 'textgenerationwebui' && typeof ctx.getRequestHeaders === 'function' && env.hostImport && hostFetch()) {
                var textApi = await env.hostImport('/scripts/textgen-settings.js').catch(function () { return null; });
                if (textApi && textApi.textgenerationwebui_settings && typeof textApi.getTextGenModel === 'function' && typeof textApi.getTextGenServer === 'function') {
                  return isolatedTextCompletion(ctx, textApi, messages, live);
                }
              }
            }
            if (!generateRaw) {
              /* 没有酒馆助手：独立 API 经酒馆后端代发（同源，不受跨域限制）；没有酒馆后端时才由浏览器直连。否则走酒馆原生的 generateRaw。 */
              if (api) {
                var plain = { maxTokens: request.maxTokens, temperature: request.temperature, signal: signal, streamCollector: collector };
                var backendCtx = nativeContext();
                if (backendCtx && typeof backendCtx.getRequestHeaders === 'function' && hostFetch()) {
                  return backendRequest(api, messages, plain);
                }
                return directRequest(api, messages, live);
              }
              var native = nativeContext();
              if (native && typeof native.generateRaw === 'function') {
                return native.generateRaw({ prompt: messages, responseLength: Number(request.maxTokens) > 0 ? Math.trunc(Number(request.maxTokens)) : undefined });
              }
              if (isolatedRoute(request)) throw new Error('当前连接只有带正文预设的生成接口。请更新酒馆或配置独立 API 后重试。');
              var quiet = resolveFunction('generateQuietPrompt');
              if (!quiet) throw new Error('当前环境没有可用的 Reader LLM 生成接口');
              return quiet(messages.map(function (message) {
                return (message.role === 'system' ? '' : message.role === 'assistant' ? 'Assistant: ' : 'User: ') + message.content;
              }).join('\n\n'));
            }
            var config = {
              generation_id: generationId,
              should_stream: false,
              should_silence: request.shouldSilence !== false,
              max_chat_history: 0,
              ordered_prompts: messages
            };
            if (request.jsonSchema) config.json_schema = modules.clone(request.jsonSchema);
            fitSchemas(config, plans, schemaTarget(api, request));
            if (api) {
              config.custom_api = Object.assign({}, api);
              if (Number(request.maxTokens) > 0) config.custom_api.max_tokens = Math.trunc(Number(request.maxTokens));
              if (typeof request.temperature === 'number' && Number.isFinite(request.temperature)) config.custom_api.temperature = request.temperature;
            }
            return generateRaw(config);
          }, generationId, timeoutMs, request.signal, collector ? { collector: collector } : null);
          reportUsage(request, result);
          if (isolatedRoute(request) || rich) {
            if (request.checkProviderStop && result && typeof result === 'object') {
              var firstChoice = result.choices && result.choices[0], providerMessage = firstChoice && firstChoice.message;
              var reason = result.promptFeedback && result.promptFeedback.blockReason || result.stop_reason ||
                firstChoice && firstChoice.finish_reason || result.candidates && result.candidates[0] && result.candidates[0].finishReason;
              if (providerMessage && providerMessage.refusal || /^(?:refusal|content_filter|safety|blocklist|prohibited_content|recitation|image_safety|spii)$/i.test(reason || '')) {
                throw Object.assign(new Error('模型停止生成（' + (reason || 'refusal') + '）'), { code:'provider_stop' });
              }
            }
            var parsed = parseToolResponse(result, !!rich && !request.textOnly);
            if (parsed.toolCalls.length) throw new Error('模型为文本请求返回了未声明的工具调用，本次没有执行');
            if (rich && (parsed.text.trim() || parsed.images.length)) return parsed;
            if (!parsed.text.trim()) {
              if (request.allowEmpty === true) return rich ? parsed : '';
              throw new Error('LLM 未返回可用文本');
            }
            return revivedText(parsed.text, plans);
          }
          var text = responseText(result);
          if (!text.trim()) {
            if (request.allowEmpty === true) return '';
            throw new Error('LLM 未返回可用文本');
          }
          return revivedText(text, plans);
        } catch (error) {
          lastError = error;
          if (error && error.name === 'AbortError') throw error;
          if (keepsPartial(error)) throw error;
          var message = String(error && error.message || error);
          if (attempt >= retries || !TRANSIENT.test(message)) throw error;
          await delay(1200 * (attempt + 1), request.signal);
        }
      }
      throw lastError || new Error('LLM 调用失败');
    }

    /* ---------- 原生函数调用（夜梦助手用） ---------- */
    /*
     * 为什么要有这一条路：文本协议的工具块要靠模型把一段 XML 原样写进正文。可不少模型（Kimi、Qwen、DeepSeek 等）把
     * 「开始调用工具」训练成一个专用记号，服务端见到它就按原生工具调用处理；请求里没声明 tools 时，这段输出直接被丢掉，
     * 正文停在「我现在就去做」那一句（2026-11-16 的真机日志：finish_reason 是 stop，思考里写着「然后输出工具块」，正文里没有）。
     * 所以助手优先走原生函数调用：tools 随请求声明，tool_calls 从响应里取；不支持的通道与模型再退回文本协议。
     *
     * 三条通道，都不依赖酒馆助手：
     *   backend  独立 API 方案：经酒馆后端 /api/backends/chat-completions/generate 代发（同源，不受跨域限制；TauriTavern 同样实现了它）
     *   openai   酒馆主 API（聊天补全）：用酒馆自己的 sendOpenAIRequest，沿用当前连接与预设，只在请求发出前补上 tools
     *   direct   没有酒馆后端（测试、独立页面）：浏览器直连独立 API
     */
    function hostFetch() {
      try { if (env && env.host && typeof env.host.fetch === 'function') return env.host.fetch.bind(env.host); } catch (error) { /* ignore */ }
      return typeof root.fetch === 'function' ? root.fetch.bind(root) : null;
    }

    function toolSupport(route, options) {
      var opts = modules.isObject(options) ? options : null;
      var api = opts && Object.prototype.hasOwnProperty.call(opts, 'api') ? opts.api : resolveApi(route);
      var ctx = nativeContext();
      if (api) {
        if (!hostFetch()) return { native: false, via: '', reason: '当前环境发不出网络请求' };
        var model = String(opts && opts.modelOverride || api.model || '');
        return ctx && typeof ctx.getRequestHeaders === 'function' ? { native: true, via: 'backend', model: model } : { native: true, via: 'direct', model: model };
      }
      if (!ctx) return { native: false, via: '', reason: '没有酒馆环境' };
      var main = String(ctx.mainApi || '');
      if (main && main !== 'openai') return { native: false, via: '', reason: '酒馆主 API 是文本补全类型（' + main + '），没有原生函数调用' };
      if (!env || typeof env.hostImport !== 'function') return { native: false, via: '', reason: '当前载体不能调用酒馆的聊天补全接口' };
      return { native: true, via: 'openai', model: String(opts && opts.modelOverride || '') };
    }

    function unsupportedError(message) {
      var error = new Error(message);
      error.code = 'no_native_tools';
      return error;
    }

    /*
     * 明确指向「接口/模型不接受原生 tools / function calling 参数」的报错：换文本协议能解决，重试解决不了。
     * 先排除上下文超限（如 OpenAI 报错中常见的 "in the functions"）、工具消息序列错位（tool_use/tool_result/turn order）
     * 以及内容风控/配额/鉴权错误，防止把可压缩、可修复或上游故障的 400 误判成不支持原生工具。
     */
    var NOT_UNSUPPORTED_DETAIL = /context_(?:length|window)_exceeded|context (?:window|limit)|maximum context length|maximum number of tokens|too many tokens|prompt is too long|token limit|输入超过.{0,8}上下文|tool_use_id|tool_result|must be a response to a preceeding|preceding message|function call turn|turn order|expected.*role|alternate.*user.*assistant|missing.*tool_result|without.*tool_calls|content_filter|content policy|safety|moderation|prohibited|harmful|refusal|insufficient_quota|quota|billing|rate[_ ]?limit|api[_ ]?key|unauthorized|authentication/i;
    var UNSUPPORTED_TOOL_DETAIL = /(?:not\s+support|unsupported|does not support|doesn't support|cannot use|not\s+enabled|not\s+permitted|not\s+implemented|disabled|disallowed|unknown (?:field|parameter|argument)|unrecognized|extra[_ ]?(?:fields|inputs)|additional properties|unexpected|不支持|未启用|无法识别).{0,80}(?:tools?\b|tool_choice|function[_ ]?call|functions?\b)|(?:tools?\b|tool_choice|function[_ ]?call|functions?\b).{0,80}(?:not\s+support|unsupported|not\s+enabled|not\s+permitted|not\s+implemented|disabled|disallowed|not allowed|forbidden|extra[_ ]?(?:fields|inputs)|unknown|unrecognized|invalid|not available|不支持|未启用|无法识别)/i;

    function looksUnsupported(status, text) {
      if ([400, 404, 405, 415, 422, 501].indexOf(Number(status)) < 0) return false;
      var detail = String(text || '');
      if (!detail || NOT_UNSUPPORTED_DETAIL.test(detail)) return false;
      return UNSUPPORTED_TOOL_DETAIL.test(detail);
    }

    function argumentText(value) {
      if (typeof value === 'string') return value;
      try { return JSON.stringify(value == null ? {} : value); } catch (error) { return '{}'; }
    }

    function addImage(images, url) {
      if (typeof url !== 'string') return false;
      if (!/^https?:\/\/[^\s/]+(?:[/?#][^\s]*)?$/i.test(url) && !/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(url)) return false;
      if (!images.some(function (item) { return item.url === url; })) images.push({ url: url });
      return true;
    }

    function responseImages(data, message, parts) {
      var images = [];
      function add(url) { return addImage(images, url); }
      function inline(mime, bytes) { if (typeof bytes === 'string' && bytes) add('data:' + mime + ';base64,' + bytes); }
      function imageBlock(part) {
        if (!part || part.thought) return;
        var blob = part.inlineData || part.inline_data;
        if (blob) inline(blob.mimeType || blob.mime_type, blob.data);
        var ref = part.image_url;
        if (ref) add(typeof ref === 'string' ? ref : ref.url);
        if (part.type === 'image' && part.source) {
          if (part.source.type === 'base64') inline(part.source.media_type, part.source.data);
          else if (part.source.type === 'url') add(part.source.url);
        }
      }
      [message && message.images, message && message.content, data.content, parts].forEach(function (blocks) {
        if (Array.isArray(blocks)) blocks.forEach(imageBlock);
      });
      if (Array.isArray(data.data)) data.data.forEach(function (item) {
        if (!item) return;
        if (item.b64_json) inline('image/' + (item.output_format || data.output_format || 'png').replace(/^jpg$/, 'jpeg'), item.b64_json);
        else add(item.url);
      });
      if (Array.isArray(data.output)) data.output.forEach(function (item) {
        if (item && item.type === 'image_generation_call') inline('image/' + (item.output_format || 'png'), item.result);
      });
      return images;
    }

    function collectMarkdownImages(reply) {
      if (reply.text.indexOf('![') < 0) return;
      var fenced = false;
      reply.text = reply.text.split('\n').filter(function (line) {
        if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return true; }
        if (fenced) return true;
        var match = /^\s*!\[[^\]]*\]\(([^\s)]+)\)\s*$/.exec(line);
        return !match || !addImage(reply.images, match[1]);
      }).join('\n').trim();
    }

    /*
     * 把各家的响应规整成 { text, toolCalls: [{ id, name, arguments(JSON 文本) }], reasoning, finish, message }。
     * message 是下一轮要原样带回去的 assistant 消息（OpenAI 形状；酒馆后端会替 Claude、Gemini 转换）。
     */
    function parseToolResponse(data, markdownImages) {
      var out = { text: '', images: [], toolCalls: [], reasoning: '', finish: '', message: null };
      if (!modules.isObject(data)) {
        out.text = typeof data === 'string' ? visibleText(data) : '';
        if (markdownImages) collectMarkdownImages(out);
        return out;
      }
      var choice = Array.isArray(data.choices) ? data.choices[0] : null;
      var message = choice && modules.isObject(choice.message) ? choice.message
        : Array.isArray(data.tool_calls) || modules.isObject(data.function_call) || Array.isArray(data.images) ? data : null;
      out.finish = String(choice && choice.finish_reason || data.finish_reason || data.stop_reason || '');
      var wire = [];
      function push(id, name, args, extra) {
        if (!name) return;
        var call = { id: String(id || 'call_' + (++sequence).toString(36) + Date.now().toString(36)), name: String(name), arguments: argumentText(args) };
        out.toolCalls.push(call);
        wire.push(Object.assign({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }, extra || {}));
      }
      if (message) {
        out.text = contentText(message.content);
        out.reasoning = String(message.reasoning_content || message.reasoning || '');
        (Array.isArray(message.tool_calls) ? message.tool_calls : []).forEach(function (item) {
          if (!item) return;
          var fn = modules.isObject(item.function) ? item.function : item;
          var extra = {};
          /* Gemini 的思考签名等附带字段要原样带回，否则下一轮会被拒。 */
          ['signature', 'thought_signature', 'thoughtSignature', 'extra_content'].forEach(function (key) { if (item[key] !== undefined) extra[key] = item[key]; });
          push(item.id, fn.name, fn.arguments, extra);
        });
        /* 更早的 function_call 写法（一次只有一个）。 */
        if (!out.toolCalls.length && modules.isObject(message.function_call)) push('', message.function_call.name, message.function_call.arguments);
      }
      /* Claude：content 是块数组，tool_use 块就是调用。 */
      var blocks = Array.isArray(data.content) ? data.content : null;
      if (blocks && !out.toolCalls.length) {
        if (!out.text) out.text = contentText(blocks);
        blocks.forEach(function (block) { if (block && block.type === 'tool_use') push(block.id, block.name, block.input); });
      }
      /* Gemini：酒馆后端同时给出 choices 与 responseContent；functionCall 在 parts 里。 */
      var candidate = Array.isArray(data.candidates) && data.candidates[0] && data.candidates[0].content;
      var parts = modules.isObject(data.responseContent) && Array.isArray(data.responseContent.parts) ? data.responseContent.parts
        : candidate && Array.isArray(candidate.parts) ? candidate.parts : null;
      out.images = responseImages(data, message, parts);
      if (parts && !out.toolCalls.length) {
        if (!out.text) out.text = parts.filter(function (part) { return part && typeof part.text === 'string' && !part.thought; }).map(function (part) { return part.text; }).join('');
        parts.forEach(function (part) {
          if (!part || !modules.isObject(part.functionCall)) return;
          var signature = part.thoughtSignature || part.thought_signature || part.functionCall.thoughtSignature;
          push('', part.functionCall.name, part.functionCall.args, signature ? { signature: signature } : null);
        });
      }
      if (!out.text && !out.toolCalls.length) out.text = responseText(data);
      out.text = visibleText(out.text);
      if (markdownImages) collectMarkdownImages(out);
      out.message = { role: 'assistant', content: out.text };
      if (wire.length) out.message.tool_calls = wire;
      /* 思考型模型在同一轮的多步调用里要把思考原样带回（DeepSeek、Kimi 等）；对方没给这个字段时不带，免得严格的接口拒收。 */
      if (wire.length && message && typeof message.reasoning_content === 'string' && message.reasoning_content) out.message.reasoning_content = message.reasoning_content;
      return out;
    }

    function wireMessages(input) {
      var output = [];
      (Array.isArray(input) ? input : []).forEach(function (item) {
        if (!item || typeof item.role !== 'string') return;
        var role = ['system', 'assistant', 'tool'].indexOf(item.role) >= 0 ? item.role : 'user';
        var message = { role: role, content: typeof item.content === 'string' ? item.content : contentText(item.content) };
        if (role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length) {
          message.tool_calls = modules.clone(item.tool_calls);
          if (typeof item.reasoning_content === 'string' && item.reasoning_content) message.reasoning_content = item.reasoning_content;
        } else if (role === 'tool') {
          message.tool_call_id = String(item.tool_call_id || '');
        } else if (!message.content.trim()) return;
        output.push(message);
      });
      return output;
    }

    async function readFailure(response) {
      var text = '';
      try { text = String(await response.text()); } catch (error) { text = ''; }
      var detail = text;
      try {
        var parsed = JSON.parse(text);
        detail = String(parsed && (parsed.error && (parsed.error.message || parsed.error) || parsed.message) || text);
      } catch (error) { /* 不是 JSON 就原样给出 */ }
      return detail.replace(/\s+/g, ' ').slice(0, 400);
    }

    function requestBody(api, messages, request) {
      var body = { model: api.model, messages: messages, stream: false };
      if (Number(request.maxTokens) > 0) body.max_tokens = Math.trunc(Number(request.maxTokens));
      if (typeof request.temperature === 'number' && Number.isFinite(request.temperature)) body.temperature = request.temperature;
      if (['openai', 'custom'].indexOf(api.source || 'openai') >= 0 && /^(?:openai\/)?(?:o[1-4](?:-|$)|gpt-[56](?:[.-]|$))/i.test(body.model)) {
        if (body.max_tokens !== undefined) body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
        delete body.temperature;
      }
      if (Array.isArray(request.tools) && request.tools.length) {
        body.tools = request.tools;
        body.tool_choice = request.toolChoice || 'auto';
      }
      return body;
    }

    // These are upstream model parameters. Transport, credentials, history and tool permissions belong to the gateway.
    function modelParameters(request) {
      var parameters = request.modelParameters;
      if (parameters == null) return {};
      if (!modules.isObject(parameters)) throw new Error('模型附加参数必须是 JSON 对象');
      var reserved = /^(?:__proto__|prototype|constructor|model|messages|prompt|input|instructions|tools?|tool_choice|functions?|function_call|stream|reverse_proxy|proxy_password|chat_completion_source|custom_.*|headers|authorization|api[_-]?key|secret_id|max(?:_completion)?_tokens)$/i;
      Object.keys(parameters).forEach(function (key) {
        if (reserved.test(key)) throw new Error('附加参数不能覆盖请求字段 ' + key);
      });
      return modules.clone(parameters);
    }

    function wantsImageEndpoint(request, api) {
      return !request.textOnly && (request.imageMode === 'generation' ||
        request.imageMode !== 'chat' && (api && imageModel(api.model) || modelProfile(request.route).imageGenerationOnly));
    }

    async function generateImages(api, messages, request) {
      var ctx = nativeContext() || {}, settings = ctx.chatCompletionSettings || hostChatModule && hostChatModule.oai_settings || {};
      var model = api ? api.model : request.modelOverride || modelProfile(request.route).model;
      var lastUser = messages.slice().reverse().find(function (item) { return item.role === 'user'; });
      if (!lastUser) throw new Error('图像生成需要用户提示词');
      var headers = { 'Content-Type': 'application/json' }, url;
      if (api && ['openai', 'custom'].indexOf(api.source || 'openai') >= 0) {
        url = api.apiurl.replace(/\/+$/, '') + '/images/generations';
        if (api.key) headers.Authorization = 'Bearer ' + api.key;
      } else if (!api && settings.chat_completion_source === 'openai' && !settings.reverse_proxy && ctx.getRequestHeaders) {
        url = '/api/openai/generate-image';
        Object.assign(headers, ctx.getRequestHeaders());
      } else {
        throw new Error('此图片端点需要使用独立 API 的 OpenAI 兼容方案，或酒馆的官方 OpenAI 连接');
      }
      var fetcher = hostFetch();
      if (!fetcher) throw new Error('当前环境无法请求图片接口');
      var body = Object.assign({ model: model, prompt: lastUser.content, n: 1 }, modelParameters(request));
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var stopImage = function () { if (controller) controller.abort(); };
      var signal = request.signal;
      if (signal && signal.aborted) throw abortError();
      if (signal) signal.addEventListener('abort', stopImage, { once: true });
      var timeout = request.timeoutMs === undefined ? 180000 : Number(request.timeoutMs);
      var timer = timeout > 0 && controller && setTimeout(stopImage, timeout);
      try {
        var response = await fetcher(url, { method: 'POST', headers: headers, body: JSON.stringify(body), signal: controller ? controller.signal : signal, redirect: 'error' });
        if (!response.ok) throw new Error('图片接口返回 HTTP ' + response.status + '：' + await readFailure(response));
        var parsed = parseToolResponse(await response.json());
        if (!parsed.images.length) throw new Error('图片接口未返回可显示的图片');
        parsed.via = 'images';
        return parsed;
      } catch (error) {
        if (controller && controller.signal.aborted && !(signal && signal.aborted)) throw new Error('图片生成超时');
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', stopImage);
      }
    }

    function requestedEffort(request) {
      var effort = request.reasoningEffort;
      if (!effort || effort === 'auto') return '';
      if (!/^(none|minimal|low|medium|high|xhigh|max)$/.test(effort)) throw new Error('未知的思考档位');
      return effort;
    }

    function imageChat(request, model) {
      return !request.textOnly && (request.imageMode === 'chat' || imageChatModel(model) || modelProfile(request.route).imageChatModel);
    }

    function isTauriHost() {
      var abi = env && env.host && env.host.__TAURITAVERN__;
      return !!(abi && abi.invoke && typeof abi.invoke.safeInvoke === 'function');
    }

    function parseCustomBody(raw, yaml) {
      if (!raw) return {};
      if (modules.isObject(raw)) return modules.clone(raw);
      var parsed;
      try { parsed = JSON.parse(raw); }
      catch (_) {
        if (!yaml || !yaml.parse) throw new Error('当前宿主无法合并自定义端点已有的 YAML 请求参数');
        parsed = yaml.parse(raw) || {};
      }
      if (Array.isArray(parsed)) parsed = Object.assign.apply(Object, [{}].concat(parsed));
      return modules.isObject(parsed) ? parsed : {};
    }

    function applyNativeProviderEffort(body, isClaude, effort, tauri) {
      if (!effort) {
        if (tauri) delete body.reasoning_effort;
        else body.reasoning_effort = 'auto';
        return;
      }
      if (effort === 'none') {
        if (isClaude) {
          if (/(?:^|\/)claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|mythos-preview)/i.test(body.model)) throw new Error('此 Claude 模型强制启用思考，请选择思考档位');
          if (tauri) delete body.reasoning_effort;
          else body.reasoning_effort = 'auto';
          body.include_reasoning = false;
          return;
        }
        var spec = geminiThinkingSpec(body.model);
        if (!spec || !spec.canDisable) throw new Error('此 Gemini 模型不支持关闭思考，请选择最低或低档位');
        body.reasoning_effort = tauri ? 'minimal' : 'min';
        body.include_reasoning = false;
        return;
      }
      if (tauri) {
        var parsed = !isClaude && parseGeminiModel(body.model);
        body.reasoning_effort = isClaude || (parsed && parsed.major === 2 && parsed.minor === 5)
          ? effort : geminiThinkingSpec(body.model) ? geminiWireEffort(body.model, effort) : effort;
        return;
      }
      body.reasoning_effort = effort === 'minimal' ? 'min' : effort === 'xhigh' ? 'max' : effort;
    }

    // Chat Completions compatible proxies receive the wire value even for model aliases unknown to SillyTavern.
    function compatibleParameters(model, request) {
      var options = modelParameters(request), effort = requestedEffort(request);
      if (effort && options.reasoning_effort === undefined && options.reasoning === undefined) {
        options.reasoning_effort = compatibleEffort(model, effort);
      }
      if (request.textOnly) delete options.modalities;
      else if (imageChat(request, model) && !options.modalities) {
        var modalities = modelProfile(request.route).outputModalities;
        options.modalities = modalities.indexOf('image') >= 0 ? modalities : ['image', 'text'];
      }
      return options;
    }

    function applyBackendParameters(body, request, independent, yaml) {
      var source = body.chat_completion_source, effort = requestedEffort(request);
      var extra = modelParameters(request), wantsImages = imageChat(request, body.model);
      var tauri = isTauriHost();
      if (request.textOnly) delete body.request_images;
      var customFormat = source === 'custom' ? String(body.custom_api_format || '').trim().toLowerCase() : '';
      var opencodeFormat = source === 'opencode' ? String(body.opencode_api_format || '').trim().toLowerCase() : '';
      var openaiResponses = source === 'openai' && String(body.openai_api_format || '').trim().toLowerCase() === 'openai_responses';
      var isCompatibleProxy = (source === 'custom' && (!customFormat || customFormat === 'openai_compat'))
        || (source === 'openai' && body.reverse_proxy && !openaiResponses);
      if (isCompatibleProxy) {
        var options = compatibleParameters(body.model, request);
        var hasCustomBody = !independent && body.custom_include_body;
        var previous = null, sanitized = false;
        if (hasCustomBody && Object.keys(options).length) {
          previous = parseCustomBody(body.custom_include_body, yaml);
        } else if (hasCustomBody && !effort) {
          var rawText = modules.isObject(body.custom_include_body) ? JSON.stringify(body.custom_include_body) : String(body.custom_include_body);
          if (/reasoning_effort/i.test(rawText)) {
            try { previous = parseCustomBody(body.custom_include_body, yaml); } catch (_) { previous = null; }
          }
        }
        if (previous && !effort && options.reasoning_effort === undefined && typeof previous.reasoning_effort === 'string') {
          var rawEffort = previous.reasoning_effort.trim().toLowerCase();
          if (!rawEffort || rawEffort === 'auto') { delete previous.reasoning_effort; sanitized = true; }
          else if (rawEffort === 'min' || rawEffort === 'minimum') { previous.reasoning_effort = compatibleEffort(body.model, 'minimal'); sanitized = true; }
          else if (rawEffort === 'maximum') { previous.reasoning_effort = compatibleEffort(body.model, 'max'); sanitized = true; }
        }
        if (!effort) delete body.reasoning_effort;
        if (!Object.keys(options).length && !sanitized) return;
        if (source === 'openai') {
          body.chat_completion_source = 'custom';
          body.custom_url = body.reverse_proxy;
          // The custom backend may have a different saved secret. Override its Authorization even for keyless proxies.
          body.custom_include_headers = 'Authorization: ' + JSON.stringify(body.proxy_password ? 'Bearer ' + body.proxy_password : '');
        }
        body.custom_include_body = JSON.stringify(Object.assign({}, previous || {}, options));
        delete body.reasoning_effort; // Some hosts would rewrite the supplied value a second time.
        return;
      }
      if (source === 'custom') {
        if (Object.keys(extra).length) {
          var prevCustom = !independent && body.custom_include_body ? parseCustomBody(body.custom_include_body, yaml) : {};
          body.custom_include_body = JSON.stringify(Object.assign({}, prevCustom, extra));
        }
        if (wantsImages && customFormat === 'gemini_generate_content') body.request_images = true;
        if (!effort) { delete body.reasoning_effort; return; }
        if (customFormat === 'gemini_generate_content') {
          if (effort === 'none') {
            var gSpec = geminiThinkingSpec(body.model);
            if (!gSpec || !gSpec.canDisable) throw new Error('此 Gemini 模型不支持关闭思考，请选择最低或低档位');
            body.reasoning_effort = 'minimal';
            body.include_reasoning = false;
          } else body.reasoning_effort = geminiWireEffort(body.model, effort);
        } else if (customFormat === 'gemini_interactions') {
          body.reasoning_effort = geminiWireEffort(body.model, effort);
        } else if (customFormat === 'claude_messages') {
          if (effort === 'none') {
            if (/(?:^|\/)claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|mythos-preview)/i.test(body.model)) throw new Error('此 Claude 模型强制启用思考，请选择思考档位');
            delete body.reasoning_effort;
            body.include_reasoning = false;
          } else body.reasoning_effort = effort === 'minimal' ? 'low' : effort;
        } else {
          body.reasoning_effort = compatibleEffort(body.model, effort);
        }
        return;
      }
      if (Object.keys(extra).length) throw new Error('此连接不转发自定义模型参数，请选择 OpenAI 兼容反代或自定义端点');
      var isGoogle = source === 'makersuite' || source === 'vertexai' || (source === 'opencode' && opencodeFormat === 'gemini');
      var isVertexClaude = source === 'vertexai' && /(?:^|\/)claude-/i.test(body.model);
      if (wantsImages && isGoogle && !isVertexClaude) body.request_images = true;
      if (source === 'claude' || isGoogle) {
        applyNativeProviderEffort(body, source === 'claude' || isVertexClaude, effort, tauri);
        return;
      }
      if (!effort) { delete body.reasoning_effort; return; }
      if (source === 'opencode' && opencodeFormat === 'claude_messages') {
        if (effort === 'none') {
          if (/(?:^|\/)claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|mythos-preview)/i.test(body.model)) throw new Error('此 Claude 模型强制启用思考，请选择思考档位');
          delete body.reasoning_effort;
          body.include_reasoning = false;
        } else body.reasoning_effort = effort === 'minimal' ? 'low' : effort;
        return;
      }
      if (geminiThinkingSpec(body.model)) {
        body.reasoning_effort = geminiWireEffort(body.model, effort);
        return;
      }
      if (source === 'openai' || source === 'openrouter') {
        body.reasoning_effort = effort === 'max' && !/^(?:.*\/)?(?:claude-|gpt-(?:5\.6|6(?:\.\d+)?)(?:-|$))/i.test(body.model)
          ? 'xhigh' : effort;
        return;
      }
      body.reasoning_effort = effort;
    }

    /* 独立 API 经酒馆后端代发：与酒馆助手的 custom_api 同一种写法（reverse_proxy + proxy_password）。 */
    async function backendRequest(api, messages, request) {
      var ctx = nativeContext();
      var fetcher = hostFetch();
      var source = String(api.source || 'openai');
      var body = Object.assign(requestBody(api, messages, request), {
        type: 'quiet', chat_completion_source: source, reverse_proxy: api.apiurl, proxy_password: api.key || '', include_reasoning: true
      });
      if (source === 'custom') {
        body.custom_url = api.apiurl;
        body.custom_include_headers = 'Authorization: ' + JSON.stringify(api.key ? 'Bearer ' + api.key : '');
      }
      applyBackendParameters(body, request, true);
      if (request.jsonSchema) body.json_schema = modules.clone(request.jsonSchema);
      fitSchemas(body, request.schemaFit);
      return sendCacheMarked(body, request, function (sent) { return sendBackendBody(ctx, fetcher, sent, request, '独立 API'); });
    }

    /*
     * json_schema 与工具声明发出前按落地的上游方言收窄（reader-schema-dialect.js）：Gemini / Vertex 只认 OpenAPI 子集，
     * Claude 的结构化输出不收数值与长度约束，OpenAI 的 strict 只收封闭且属性全必填的对象。
     * 复原计划记在这次尝试的 sink 上，解析回复时据此把「JSON 文本」解回原值、补回没让模型生成的常量。
     * target 省略时按请求体本身判断；交给酒馆助手代发的配置没有来源字段，由 schemaTarget 按同一条连接给出。
     */
    function fitSchemas(body, sink, target) {
      var dialect = modules.schemaDialect;
      if (!dialect) return;
      var plans = dialect.fit(body, target || body);
      if (sink) { sink.json = plans.json; sink.tools = plans.tools; }
    }

    function schemaTarget(api, request) {
      if (api) return { chat_completion_source: api.source || 'openai', model: request.modelOverride || api.model };
      var ctx = nativeContext() || {};
      if (ctx.mainApi && ctx.mainApi !== 'openai') return {};
      var settings = ctx.chatCompletionSettings || hostChatModule && hostChatModule.oai_settings || {};
      var source = String(settings.chat_completion_source || '');
      return {
        chat_completion_source: source, custom_api_format: settings.custom_api_format, opencode_api_format: settings.opencode_api_format,
        model: request.modelOverride || settings[(source === 'makersuite' ? 'google' : source) + '_model'] || ''
      };
    }

    function revivedText(text, plans) {
      var dialect = modules.schemaDialect;
      return dialect && plans && plans.json ? dialect.reviveText(text, plans.json) : text;
    }

    function reviveToolCalls(parsed, plans) {
      var dialect = modules.schemaDialect;
      if (!dialect || !plans || !plans.tools) return;
      parsed.toolCalls.forEach(function (call) {
        if (plans.tools[call.name]) call.arguments = dialect.reviveArgs(call.arguments, plans.tools[call.name]);
      });
    }

    /*
     * 这份请求体流式时回来的是哪一种 SSE（reader-llm-stream.js 认得 openai / anthropic / gemini 三种）。
     * 认不准的来源返回空串，照旧整份请求：Responses API、Cohere 等事件格式不同，拼不回响应就是白断一次。
     */
    function streamFormat(body) {
      var source = String(body.chat_completion_source || 'openai').toLowerCase();
      var custom = String(body.custom_api_format || '').trim().toLowerCase();
      var opencode = String(body.opencode_api_format || '').trim().toLowerCase();
      if (source === 'claude') return 'anthropic';
      if (source === 'makersuite') return 'gemini';
      if (source === 'vertexai') return /(?:^|\/)claude-/i.test(String(body.model || '')) ? '' : 'gemini';
      if (source === 'custom') return !custom || custom === 'openai_compat' ? 'openai' : custom === 'claude_messages' ? 'anthropic' : custom === 'gemini_generate_content' ? 'gemini' : '';
      if (source === 'opencode') return !opencode || /^openai(?:_compat)?$/.test(opencode) ? 'openai' : opencode === 'claude_messages' ? 'anthropic' : opencode === 'gemini' ? 'gemini' : '';
      if (source === 'openai') return String(body.openai_api_format || '').trim().toLowerCase() === 'openai_responses' ? '' : 'openai';
      if (source === 'cohere') return '';
      return 'openai';
    }

    /* 上游明确不接受 stream 参数的连接（按来源、地址与模型记），这一次会话里不再试流式。 */
    var noStream = Object.create(null);
    function streamKey(body, url) {
      return [body.chat_completion_source || 'direct', url || body.custom_url || body.reverse_proxy || '', body.model || ''].join('|');
    }
    /* 流式请求被拒、报错里点名了 stream：多半是这个接口（或它跟工具一起时）不支持流式，换非流式能解决。 */
    function streamRejected(error) {
      if (error && error.streamRejected === true) return true;
      var status = Number(error && error.status);
      if ([400, 404, 405, 415, 422, 501].indexOf(status) < 0) return false;
      var detail = String(error && error.message || error || '');
      return /\bstream(?:ing)?\b/i.test(detail) && !NOT_UNSUPPORTED_DETAIL.test(detail);
    }

    /*
     * ---------- Claude 提示缓存断点 ----------
     * Claude 不会自己缓存，要在请求里用 cache_control 标出「到这里为止可以缓存」（最多 4 处）。前缀每轮都相同的多轮请求
     * （夜梦助手的工具循环）才值得标：调用方带 request.promptCache（'auto' | 'on' | 'off'）。一次性的请求不标——
     * 写缓存比普通输入贵 25%，读不回来就是白付。2026-12-01 对照 SillyTavern 1.19.1 与 TauriTavern main 的源码：
     *
     * - 酒馆原生 claude 来源：把 OpenAI 形状的消息转成 Claude 的块时，文本块是重建的（上面的 cache_control 会丢），
     *   别的类型的块原样保留。所以断点打在 tool_result 块上：最后一段连续的工具结果改写成一条 user 消息、每个结果一块
     *   tool_result（酒馆自己转出来也是这个样子），最后一块带断点。工具循环里这就是请求的末尾。TauriTavern 的转换同样原样保留这种块。
     * - OpenRouter 上的 Claude、以及用户在模型参数里设了「开」的 OpenAI 兼容中转 / 直连：消息原样转发，
     *   cache_control 写在 content 块上：系统提示一处、最后一条消息一处。
     * - 酒馆 config.yaml 的 claude.enableSystemPromptCache / cachingAtDepth 另会加断点（工具一处，系统提示一处，按深度两处）。
     *   cachingAtDepth 为 0 时它按深度打的位置正好落在我们这一处上，不会叠加；万一合计超过 4 处被上游拒收，下面会去掉我们的断点重发一次。
     * - TauriTavern 有自己的「Claude 提示词缓存」（TauriTavern 设置里，默认关）：开着时请求里只要没有 cache_control，
     *   它就自己打（系统提示、历史开头、与上一次请求的公共前缀、末尾），比这里打得细；一见到 cache_control 就整个让开。
     *   所以自动模式下，它开着就交给它，没开才由我们来打。
     * 带断点的请求被上游拒收时，去掉断点重发一次（见 sendCacheMarked）。酒馆把上游的报错藏起来了：原生 claude 来源一律回
     * 不带原因的 500（{ error: true }），OpenRouter、自定义来源只剩状态文字（Bad Request）。所以只要是服务端拒收（不是超时、
     * 断网、过载），就不带断点再试；这样成了两次、或者报错里直接点了 cache_control，这个连接本次会话就不再标。
     */
    var CACHE_MARK = { type: 'ephemeral' };
    var CACHE_REJECTED = /cache[_ ]?control|prompt[_ ]?cach/i;
    var noCacheMarks = Object.create(null), cacheStrikes = Object.create(null);
    var tauriCache = { at: 0, on: false, pending: null };

    function looksClaude(model) {
      return /(?:^|[\/:])claude[-_.]/i.test(String(model || ''));
    }

    /* TauriTavern 的「Claude 提示词缓存」开着没有：读它自己的设置（与它的设置页同一个命令），一分钟内不重读；读不到当作没开。 */
    function tauriPromptCacheOn() {
      if (Date.now() - tauriCache.at < 60000) return Promise.resolve(tauriCache.on);
      if (tauriCache.pending) return tauriCache.pending;
      var abi = env.host && env.host.__TAURITAVERN__;
      tauriCache.pending = Promise.resolve().then(function () { return abi.invoke.safeInvoke('get_tauritavern_settings'); })
        .then(function (settings) {
          var ttl = settings && settings.models && settings.models.claude && settings.models.claude.prompt_cache_ttl;
          return ttl === '5m' || ttl === '1h';
        }, function () { return false; })
        .then(function (on) {
          tauriCache = { at: Date.now(), on: on, pending: null };
          return on;
        });
      return tauriCache.pending;
    }

    /* 这次请求怎么标：'blocks'（claude 原生来源，标在 tool_result 块上）、'parts'（OpenAI 形状的 content 块）或 ''（不标）。 */
    async function cacheMarkStyle(body, request, direct) {
      var mode = request.promptCache;
      if (mode !== 'auto' && mode !== 'on') return '';
      var source = direct ? 'direct' : String(body.chat_completion_source || 'openai');
      var format = source === 'custom' ? String(body.custom_api_format || '').trim().toLowerCase() : '';
      /* 自定义端点按 Claude Messages 格式发（TauriTavern）：与原生来源一样转换；端点支不支持缓存不知道，只在设了「开」时标。 */
      var style = source === 'claude' || (mode === 'on' && format === 'claude_messages') ? 'blocks'
        : source === 'openrouter' && (mode === 'on' || looksClaude(body.model)) ? 'parts'
          : mode === 'on' && ['direct', 'custom', 'openai'].indexOf(source) >= 0 && (!format || format === 'openai_compat') ? 'parts'
            : '';
      if (!style || mode !== 'auto' || (source !== 'claude' && source !== 'openrouter') || !isTauriHost()) return style;
      return await tauriPromptCacheOn() ? '' : style;
    }

    function markedText(message) {
      var text = typeof message.content === 'string' ? message.content : contentText(message.content);
      return text ? Object.assign({}, message, { content: [{ type: 'text', text: text, cache_control: Object.assign({}, CACHE_MARK) }] }) : null;
    }

    /* 返回加了断点的新消息列表（原列表不动，被拒时拿它重发）；没有能标的地方返回 null。 */
    function cacheMarkedMessages(messages, style) {
      if (!Array.isArray(messages) || !messages.length) return null;
      if (style === 'blocks') {
        var end = -1;
        for (var i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i] && messages[i].role === 'tool') { end = i; break; }
        }
        if (end < 0) return null;
        var start = end;
        while (start > 0 && messages[start - 1] && messages[start - 1].role === 'tool') start -= 1;
        var blocks = messages.slice(start, end + 1).map(function (message) {
          return { type: 'tool_result', tool_use_id: String(message.tool_call_id || ''), content: typeof message.content === 'string' ? message.content : contentText(message.content) };
        });
        blocks[blocks.length - 1].cache_control = Object.assign({}, CACHE_MARK);
        return messages.slice(0, start).concat([{ role: 'user', content: blocks }], messages.slice(end + 1));
      }
      var out = messages.slice(), marks = 0;
      var system = out.findIndex(function (message) { return message && message.role === 'system'; });
      var head = system >= 0 ? markedText(out[system]) : null;
      if (head) { out[system] = head; marks += 1; }
      for (var at = out.length - 1; at > system; at -= 1) {
        var message = out[at];
        if (!message || (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length)) continue;
        var tail = markedText(message);
        if (tail) { out[at] = tail; marks += 1; }
        break;
      }
      return marks ? out : null;
    }

    /* 可能是断点惹的拒收：服务端回了错（含酒馆不带原因的 500 和只剩状态文字的报错），又不是超时、断网、限流、过载。 */
    function cacheMarkSuspect(error) {
      if (!error || error.name === 'AbortError' || error.name === 'TimeoutError' || error.partialText) return false;
      if (['no_native_tools', 'provider_stop', 'model_changed', 'insufficient_quota', 'timeout', 'stream_error'].indexOf(error.code) >= 0) return false;
      var detail = String(error.message || '');
      if (CACHE_REJECTED.test(detail)) return true;
      var status = Number(error.status) || 0;
      if ([408, 429, 502, 503, 504, 520, 522, 524, 529].indexOf(status) >= 0) return false;
      if (/timeout|timed out|超时|network|fetch failed|Failed to fetch|Load failed|ECONN|socket hang up|overloaded|temporarily|Too Many Requests|Service Unavailable|Bad Gateway|Gateway Time-?out|未返回可用文本/i.test(detail)) return false;
      return status === 400 || status === 422 || status === 500 || /Bad Request|Unprocessable|invalid/i.test(detail);
    }

    /* 带着断点发出去：send(body) 发一次。url 只有直连时才给。被拒收时不带断点重发一次（见上面的说明）。 */
    async function sendCacheMarked(body, request, send, url) {
      var style = await cacheMarkStyle(body, request, !!url);
      var key = style ? streamKey(body, url || '') + '|' + style : '';
      var messages = style && !noCacheMarks[key] ? cacheMarkedMessages(body.messages, style) : null;
      if (!messages) return send(body);
      var result;
      try {
        result = await send(Object.assign({}, body, { messages: messages }));
      } catch (error) {
        if (!cacheMarkSuspect(error)) throw error;
        var plain = await send(body);
        cacheStrikes[key] = (cacheStrikes[key] || 0) + 1;
        if (CACHE_REJECTED.test(String(error.message || '')) || cacheStrikes[key] >= 2) noCacheMarks[key] = true;
        return plain;
      }
      cacheStrikes[key] = 0;
      return result;
    }

    async function sendBackendBody(ctx, fetcher, body, request, label) {
      var data;
      var viaTransport = isolatedRoute(request) && modules.hasAgentCompletionTransport && modules.hasAgentCompletionTransport(env);
      var collector = request.streamCollector || null;
      if (collector && (!streamFormat(body) || noStream[streamKey(body)])) collector = null;
      /* TauriTavern 的宿主 ABI 一次性返回整份 JSON：保持非流式。 */
      if (collector && viaTransport && !(modules.agentCompletionStreams && modules.agentCompletionStreams(env))) collector = null;
      body.stream = !!collector;
      try {
        if (viaTransport) {
          try { data = await modules.sendAgentCompletion(env, body, request.signal, collector ? 0 : request.timeoutMs, collector ? { collector: collector } : undefined); }
          catch (error) {
            if (collector && !collector.received() && streamRejected(error)) throw Object.assign(error, { streamRejected: true });
            var detail = String(error && error.message || error || '').slice(0, 300);
            if (body.tools && looksUnsupported(error && error.status, detail)) throw unsupportedError('当前连接不接受原生函数调用（' + detail + '）');
            throw error;
          }
        } else {
          data = await fetchBackendBody(ctx, fetcher, body, request, label, collector);
        }
      } catch (error) {
        /* 上游不接受 stream 参数：记下这条连接，立刻按非流式重发一次（不算重试）。 */
        if (collector && !collector.received() && streamRejected(error)) {
          noStream[streamKey(body)] = true;
          body.stream = false;
          return sendBackendBody(ctx, fetcher, body, Object.assign({}, request, { streamCollector: null }), label);
        }
        throw error;
      }
      if (data && data.quota_error) throw Object.assign(new Error(label + ' 配额不足'), { code:'insufficient_quota', status:429 });
      if (data && data.error) {
        var message = String(modules.isObject(data.error) ? data.error.message || JSON.stringify(data.error) : data.message || data.response || '接口报错').slice(0, 400);
        if (body.tools && looksUnsupported(400, message)) throw unsupportedError('这个接口不接受原生函数调用（' + message + '）');
        throw Object.assign(new Error(label + ' 报错：' + message), {
          code: data.error.code || data.error.type || 'provider_error',
          status: Number(data.error.status || data.status) || undefined
        });
      }
      return data;
    }

    /* 流式响应体：有读取器就边收边喂给接收器，没有就整段读完再喂（接收器认得出它是不是 SSE）。 */
    function readStream(response, collector) {
      var Decoder = env && env.host && env.host.TextDecoder || root.TextDecoder;
      return modules.llmStream.readResponse(response, collector, Decoder);
    }

    async function fetchBackendBody(ctx, fetcher, body, request, label, collector) {
      var headers = Object.assign({ 'Content-Type': 'application/json' }, ctx.getRequestHeaders() || {});
      var response = await fetcher('/api/backends/chat-completions/generate', { method: 'POST', headers: headers, body: JSON.stringify(body), signal: request.signal, cache: 'no-cache' });
      if (!response.ok) {
        var detail = await readFailure(response);
        var failure = Object.assign(new Error(label + ' 返回 HTTP ' + response.status + '：' + detail), { status: response.status });
        if (collector && streamRejected(failure)) throw Object.assign(failure, { streamRejected: true });
        if (body.tools && looksUnsupported(response.status, detail)) throw unsupportedError('这个接口不接受原生函数调用（HTTP ' + response.status + '：' + detail + '）');
        throw failure;
      }
      if (collector) return readStream(response, collector);
      /* 展示用预设可以改写 Response 实例的 json()，把调用消费为正文；助手需要同一次响应的协议数据。 */
      return isolatedRoute(request) || body.tools ? JSON.parse(await response.text()) : response.json();
    }

    async function directRequest(api, messages, request) {
      var fetcher = hostFetch();
      if (!fetcher) throw new Error('当前环境不能直连独立 API');
      var headers = { 'Content-Type': 'application/json' };
      if (api.key) headers.Authorization = 'Bearer ' + api.key;
      var url = String(api.apiurl).replace(/\/+$/, '') + '/chat/completions';
      var body = requestBody(api, messages, request);
      Object.assign(body, compatibleParameters(api.model, request));
      fitSchemas(body, request.schemaFit, { model: body.model });
      var collector = request.streamCollector && !noStream[streamKey(body, url)] ? request.streamCollector : null;
      body.stream = !!collector;
      return sendCacheMarked(body, request, async function (sent) {
        var response = await fetcher(url, { method: 'POST', headers: headers, body: JSON.stringify(sent), signal: request.signal });
        if (!response.ok) {
          var detail = await readFailure(response);
          var failure = Object.assign(new Error('独立 API 返回 HTTP ' + response.status + '：' + detail), { status: response.status });
          /* 上游不接受 stream 参数：记下这条连接，立刻按非流式重发一次（不算重试）。 */
          if (collector && streamRejected(failure)) {
            noStream[streamKey(body, url)] = true;
            return directRequest(api, messages, Object.assign({}, request, { streamCollector: null }));
          }
          if (sent.tools && looksUnsupported(response.status, detail)) throw unsupportedError('这个接口不接受原生函数调用（HTTP ' + response.status + '：' + detail + '）');
          throw failure;
        }
        if (collector) return readStream(response, collector);
        return sent.tools ? JSON.parse(await response.text()) : response.json();
      }, url);
    }

    /* 优先用宿主构建连接参数并单独发送。旧版宿主沿用其生成接口，只在自己的请求中声明工具。 */
    var openaiModule = null;
    async function mainRequest(messages, request) {
      var ctx = nativeContext();
      if (!ctx) throw unsupportedError('拿不到酒馆的连接设置');
      if (!openaiModule) openaiModule = env.hostImport('/scripts/openai.js').catch(function (error) { openaiModule = null; throw error; });
      var api;
      try { api = await openaiModule; } catch (error) { throw unsupportedError('载入酒馆的聊天补全模块失败：' + String(error && error.message || error).slice(0, 160)); }
      if (!api) throw unsupportedError('这个版本的酒馆没有可用的聊天补全接口');
      var types = ctx.eventTypes || ctx.event_types || {};
      var eventName = types.CHAT_COMPLETION_SETTINGS_READY || 'chat_completion_settings_ready';
      function setAgentTools(data) {
        if (request.modelOverride) data.model = request.modelOverride;
        data.stream = false;
        data.include_reasoning = true;
        if (Number(request.maxTokens) > 0) {
          var outputField = data.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
          data[outputField] = Math.trunc(request.maxTokens);
        }
        if (Array.isArray(request.tools) && request.tools.length) {
          data.tools = request.tools;
          data.tool_choice = request.toolChoice || 'auto';
        } else {
          delete data.tools;
          delete data.tool_choice;
        }
        delete data.functions;
        delete data.function_call;
      }
      var settings = ctx.chatCompletionSettings || api.oai_settings;
      hostChatModule = api;
      var yaml = env.host && env.host.YAML;
      if (!yaml && settings && settings.chat_completion_source === 'custom' && settings.custom_include_body &&
          (requestedEffort(request) || Object.keys(modelParameters(request)).length || imageChat(request, settings.custom_model)
            || /reasoning_effort/i.test(String(settings.custom_include_body)))) {
        try { yaml = (await env.hostImport('/lib.js')).yaml; } catch (_) { /* JSON presets do not need a YAML parser. */ }
      }
      var isolated = isolatedRoute(request);
      var canPrepare = typeof api.createGenerationParameters === 'function' && typeof api.getChatCompletionModel === 'function';
      if (canPrepare) {
        var fetcher = hostFetch();
        var model = request.modelOverride || api.getChatCompletionModel(settings);
        var prepared = await api.createGenerationParameters(settings, model, 'quiet', messages, { allowToolCalls: false, jsonSchema: request.jsonSchema || null });
        var body = prepared.generate_data;
        assertModelRoute(request);
        setAgentTools(body);
        applyBackendParameters(body, request, false, yaml);
        if (isolated) delete body.stop;
        if (request.jsonSchema) body.json_schema = modules.clone(request.jsonSchema);
        if (!isolated && ctx.eventSource && ctx.eventSource.emit) await ctx.eventSource.emit(eventName, body);
        body.stream = false;
        fitSchemas(body, request.schemaFit);
        var completion = await sendCacheMarked(body, request, function (sent) { return sendBackendBody(ctx, fetcher, sent, request, '酒馆主 API'); });
        var choice = completion && completion.choices && completion.choices[0];
        var stopReason = completion && completion.stop_reason || choice && choice.finish_reason;
        if (['refusal', 'content_filter', 'max_tokens', 'length', 'model_context_window_exceeded'].indexOf(stopReason) !== -1) {
          var stopped = new Error('模型已停止生成（' + stopReason + '），本批工具未执行。');
          stopped.code = 'provider_stop';
          stopped.stopReason = stopReason;
          /* 写到长度上限被截断：已经写出的正文带在错误上，调用方可以把它抢救下来接着写，而不是整篇重来。 */
          if (stopReason === 'max_tokens' || stopReason === 'length') {
            var cutReply = parseToolResponse(completion);
            stopped.partialText = cutReply.text;
            stopped.hasToolCalls = cutReply.toolCalls.length > 0;
          }
          throw stopped;
        }
        return completion;
      }
      if (!ctx.eventSource || typeof api.sendOpenAIRequest !== 'function') throw unsupportedError('这个版本的酒馆没有可用的聊天补全接口');
      var first = messages[0];
      var injected = false;
      var inject = function (data) {
        if (injected || !data || !Array.isArray(data.messages) || data.messages[0] !== first) return;
        injected = true;
        assertModelRoute(request);
        data.messages = messages;
        setAgentTools(data);
        applyBackendParameters(data, request, false, yaml);
        fitSchemas(data, request.schemaFit);
      };
      ctx.eventSource.on(eventName, inject);
      try {
        var data = await api.sendOpenAIRequest('quiet', messages, request.signal);
        if (!injected && Array.isArray(request.tools) && request.tools.length) throw unsupportedError('酒馆没有给出补充请求参数的机会，工具没能带上');
        return data;
      } catch (error) {
        if (error && (error.code === 'no_native_tools' || error.name === 'AbortError')) throw error;
        var message = String(error && error.message || error);
        if (looksUnsupported(400, message)) throw unsupportedError('当前连接不接受原生函数调用（' + message.slice(0, 300) + '）');
        throw error;
      } finally {
        try { ctx.eventSource.removeListener(eventName, inject); } catch (error) { /* ignore */ }
      }
    }

    /*
     * 带工具的一次请求。request:
     *   messages  OpenAI 形状，可含 assistant.tool_calls 与 role: 'tool'
     *   tools     [{ type: 'function', function: { name, description, parameters } }]；toolChoice: 'auto' | 'required' | 'none'
     *   route  maxTokens  temperature  timeoutMs  retries  signal
     *   stream / onStream / allowEmpty  同 chat()：流式接收（timeoutMs 改为空闲超时）、进度回调、允许空回复
     * 返回 parseToolResponse 的结果，另带 via（走了哪条通道；流式时还有 stream 统计）。通道或接口不支持时抛 code === 'no_native_tools' 的错误。
     */
    async function chatTools(input) {
      var request = modules.isObject(input) ? Object.assign({}, input) : {};
      assertModelRoute(request);
      var messages = wireMessages(request.messages);
      if (!messages.length) throw new Error('Reader LLM 调用缺少消息');
      var api = Object.prototype.hasOwnProperty.call(request, 'api') ? request.api : resolveApi(request.route);
      if (api && request.modelOverride && api.model !== request.modelOverride) {
        api = Object.assign({}, api, { model: request.modelOverride });
      }
      if (wantsImageEndpoint(request, api)) return generateImages(api, messages, request);
      var support = toolSupport(request.route, { api: api, modelOverride: request.modelOverride });
      if (!support.native) throw unsupportedError(support.reason || '当前通道没有原生函数调用');
      var retries = Math.max(0, Math.min(5, request.retries === undefined ? 2 : Math.trunc(Number(request.retries) || 0)));
      var timeoutMs = Math.max(0, Number(request.timeoutMs === undefined ? 180000 : request.timeoutMs) || 0);
      var lastError = null;
      for (var attempt = 0; attempt <= retries; attempt += 1) {
        if (request.signal && request.signal.aborted) throw abortError();
        var collector = streamCollector(request);
        var plans = {};
        try {
          var data = await raceOnce(function (signal) {
            var live = Object.assign({ timeoutMs: timeoutMs }, request, { signal: signal, streamCollector: collector, schemaFit: plans });
            if (support.via === 'backend') return backendRequest(api, messages, live);
            if (support.via === 'direct') return directRequest(api, messages, live);
            return mainRequest(messages, live);
          }, '', timeoutMs, request.signal, collector ? { collector: collector } : null);
          reportUsage(request, data);
          if (request.checkProviderStop && data && typeof data === 'object') {
            var firstChoice = data.choices && data.choices[0], providerMessage = firstChoice && firstChoice.message;
            var reason = data.promptFeedback && data.promptFeedback.blockReason || data.stop_reason ||
              firstChoice && firstChoice.finish_reason || data.candidates && data.candidates[0] && data.candidates[0].finishReason;
            if (providerMessage && providerMessage.refusal || /^(?:refusal|content_filter|safety|blocklist|prohibited_content|recitation|image_safety|spii)$/i.test(reason || '')) {
              throw Object.assign(new Error('模型停止生成（' + (reason || 'refusal') + '）'), { code: 'provider_stop' });
            }
          }
          var parsed = parseToolResponse(data, !request.textOnly);
          reviveToolCalls(parsed, plans);
          if (!parsed.text.trim() && !parsed.images.length && !parsed.toolCalls.length && !/^(?:tool_calls|function_call|tool_use)$/.test(parsed.finish) && request.allowEmpty !== true) throw new Error('LLM 未返回可用文本');
          parsed.via = support.via;
          if (collector && collector.received()) parsed.stream = collector.stats();
          return parsed;
        } catch (error) {
          lastError = error;
          if (error && (error.name === 'AbortError' || error.code === 'no_native_tools' || error.code === 'provider_stop')) throw error;
          if (keepsPartial(error)) throw error;
          var message = String(error && error.message || error);
          if (attempt >= retries || !TRANSIENT.test(message)) throw error;
          await delay(1200 * (attempt + 1), request.signal);
        }
      }
      throw lastError || new Error('LLM 调用失败');
    }

    /* 单轮生成（ReaderIII.llm.generate，给插件与脚本用）；request.route 指定「独立 API」里的调用类型。 */
    async function generate(input) {
      var request = modules.isObject(input) ? input : {};
      var userInput = String(request.userInput == null ? request.user_input || '' : request.userInput);
      var system = String(request.system || request.systemPrompt || '');
      if (!userInput.trim()) throw new Error('Reader LLM 调用缺少用户提示词');
      var api = resolveApi(request.route);
      var ctx = nativeContext();
      if (isolatedRoute(request) && (api || ctx && ctx.mainApi)) {
        return chat(Object.assign({}, request, { api: api, messages: [
          { role: 'system', content: system }, { role: 'user', content: userInput }
        ] }));
      }
      var config = {
        user_input: userInput,
        max_chat_history: request.maxChatHistory === 'all' ? 'all' : Math.max(0, Number(request.maxChatHistory) || 0),
        should_stream: request.shouldStream === true,
        should_silence: request.shouldSilence !== false
      };
      if (request.generationId) config.generation_id = String(request.generationId);
      if (request.jsonSchema) config.json_schema = modules.clone(request.jsonSchema);
      var plans = {};
      fitSchemas(config, plans, schemaTarget(api, request));

      var result;
      if (!api && request.usePreset === true && !isolatedRoute(request)) {
        var generateWithPreset = resolveFunction('generate');
        if (!generateWithPreset) throw new Error('当前酒馆助手未提供 generate');
        if (request.overrides) config.overrides = modules.clone(request.overrides);
        if (system) config.injects = [{ role: 'system', content: system, position: 'in_chat', depth: 0, should_scan: false }];
        result = await generateWithPreset(config);
      } else {
        var generateRaw = resolveFunction('generateRaw');
        if (!generateRaw) {
          if (api) throw new Error('独立 API 需要酒馆助手 generateRaw 接口');
          if (isolatedRoute(request)) throw new Error('当前连接只有带正文预设的生成接口。请更新酒馆或配置独立 API 后重试。');
          var quiet = resolveFunction('generateQuietPrompt');
          if (!quiet) throw new Error('当前环境没有可用的 Reader LLM 生成接口');
          result = await quiet((system ? system + '\n\n' : '') + userInput);
        } else {
          config.ordered_prompts = system ? [{ role: 'system', content: system }, 'user_input'] : ['user_input'];
          if (api) config.custom_api = api;
          result = await generateRaw(config);
        }
      }
      var text = responseText(result);
      if (!text.trim()) throw new Error('LLM 未返回可用文本');
      return revivedText(text, plans);
    }

    var gateway = {
      storageKey: LEGACY_KEY,
      presetKey: PRESET_KEY,
      getSettings: readSettings,
      saveSettings: saveSettings,
      getAgentConnection: getAgentConnection,
      saveAgentConnection: saveAgentConnection,
      getBackendSummary: backendSummary,
      getModelCapabilities: modelProfile,
      resolveModelCapabilities: resolveModelCapabilities,
      resolveApi: resolveApi,
      listModels: listModels,
      generate: generate,
      chat: chat,
      chatReply: function (request) { return chat(request, true); },
      chatTools: chatTools,
      toolSupport: toolSupport,
      parseToolResponse: parseToolResponse,
      visibleText: visibleText,
      stop: stop,
      responseText: responseText
    };
    if (modules.createTaskGateway) Object.assign(gateway, modules.createTaskGateway({
      env: env, gateway: gateway, state: connectionState, read: readJson, write: writeJson, presetKey: PRESET_KEY,
      presetApi: presetApi, usablePreset: usablePreset, validateEndpoint: validateEndpoint, context: nativeContext, fetcher: hostFetch,
      metadataLimit: metadataLimit, catalogWindow: catalogWindow, imageModel: imageModel, imageChatModel: imageChatModel,
      geminiThinkingSpec: geminiThinkingSpec,
      parseReply: parseToolResponse, requestImages: generateImages, readFailure: readFailure, delay: delay, abortError: abortError
    }));
    return gateway;
  }

  modules.normalizeReaderLlmSettings = normalizeSettings;
  modules.createLlmGateway = createLlmGateway;
})(typeof globalThis !== 'undefined' ? globalThis : window);
