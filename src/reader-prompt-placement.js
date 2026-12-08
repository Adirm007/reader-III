(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var localKey = 'reader_iii_story_prompt_placement_v1';
  var world = 'reader-iii://story-prompts';
  /*
   * 注入槽的位置设置。Reader-III 自己不往正文放提示词，所以没有固定的段（sections 为空）；
   * 槽位全是可选的：分卷导演的简报（见 agent/director.js），以及行为包运行时登记的注入槽（register）。
   * 导演简报默认 @D 深度 1、系统角色：离最新一楼最近，正文模型不容易忘。只在导演在这个聊天里执导、且手里有简报时才有内容。
   */
  var sections = [];
  var optional = [
    { key: 'director', label: '导演简报（分卷导演）', uid: 4, position: 4, depth: 1, order: 300, optional: true }
  ];
  var slots = sections.concat(optional);
  var uidKey = 'reader_iii_skill_slot_uids_v1';
  var identities;
  function uidFor(key) {
    if (!identities) {
      identities = Object.create(null);
      try {
        var saved = JSON.parse(root.localStorage.getItem(uidKey));
        Object.keys(saved || {}).forEach(function (id) {
          if (Number.isSafeInteger(saved[id]) && saved[id] >= 5) identities[id] = saved[id];
        });
      } catch (error) { /* 存储不可用时在本次会话里保留编号 */ }
    }
    if (identities[key]) return identities[key];
    var hash = 2166136261;
    for (var i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    var uid = 5 + (hash >>> 0) % 0x3ffffff0;
    var occupied = new Set(Object.values(identities));
    while (occupied.has(uid)) uid++;
    identities[key] = uid;
    try { root.localStorage.setItem(uidKey, JSON.stringify(identities)); } catch (error) { /* 仍可在本次会话使用 */ }
    return uid;
  }

  function register(key, defaults) {
    if (!validKey(key) || sections.some(function (s) { return s.key === key; })) return null;
    if (key === 'director') return optional[0];
    var index = slots.findIndex(function (s) { return s.key === key; });
    var d = defaults || {};
    var section = { key: key, uid: uidFor(key), optional: true, label: String(d.label || key),
      position: integer(d.position, 4, 7), depth: integer(d.depth, 1, 9999),
      order: integer(d.order, 100, 9999), role: integer(d.role, 0, 2) };
    if (index < 0) slots.push(section);
    else slots[index] = section;
    return section;
  }

  function unregister(key) {
    if (key === 'director') return;
    var index = slots.findIndex(function (s) { return s.optional && s.key === key; });
    if (index >= 0) slots.splice(index, 1);
  }

  function validKey(key) {
    return typeof key === 'string' && !!key.trim() && !Object.prototype.hasOwnProperty.call(Object.prototype, key);
  }

  var positions = [
    [0, '角色定义之前'], [1, '角色定义之后'], [5, '示例消息之前'], [6, '示例消息之后'],
    [2, '作者注释之前'], [3, '作者注释之后'], [4, '聊天内指定深度'], [7, '宏出口（Outlet）']
  ];

  function integer(value, fallback, max) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
    var n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
  }

  function normalize(values) {
    var result = {};
    Object.keys(values || {}).forEach(function (key) {
      if (validKey(key) && values[key] && typeof values[key] === 'object') result[key] = Object.assign({}, values[key]);
    });
    slots.forEach(function (section) {
      var v = values && values[section.key] || {};
      result[section.key] = {
        enabled: v.enabled !== false,
        position: integer(v.position, section.position, 7),
        order: integer(v.order, section.order, 9999),
        depth: integer(v.depth, section.depth, 9999),
        role: integer(v.role, section.role || 0, 2),
        outletName: typeof v.outletName === 'string' ? v.outletName.trim() : ''
      };
    });
    return result;
  }

  function placements(ctx) {
    if (ctx && ctx.extensionSettings) {
      var settings = ctx.extensionSettings.reader_iii;
      return normalize(settings && settings.storyPromptPlacement);
    }
    try { return normalize(JSON.parse(root.localStorage.getItem(localKey))); }
    catch (error) { return normalize(); }
  }

  function save(ctx, value) {
    var next = normalize(Object.assign(placements(ctx), value));
    if (ctx && ctx.extensionSettings) {
      ctx.extensionSettings.reader_iii = Object.assign({}, ctx.extensionSettings.reader_iii, { storyPromptPlacement: next });
      if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    } else {
      root.localStorage.setItem(localKey, JSON.stringify(next));
    }
  }

  // world-info.js uses an ordinary object to collect outlets by name.
  function validOutlet(name) { return !!name && name !== '__proto__'; }

  function entries(config, output) {
    var result = [];
    slots.forEach(function (section) {
      var v = config[section.key];
      var content = output[section.key];
      if (!v || !v.enabled || !content || (v.position === 7 && !validOutlet(v.outletName))) return;
      result.push({
        world: world, uid: section.uid, comment: section.label, content: content,
        constant: true, disable: false, key: [], keysecondary: [], triggers: [],
        excludeRecursion: true, preventRecursion: true, ignoreBudget: true, useProbability: false,
        position: v.position, depth: v.depth, order: v.order, role: v.role, outletName: v.outletName
      });
    });
    return result;
  }

  modules.readerPromptPlacement = {
    world: world, register: register, unregister: unregister, sections: sections, slots: slots, positions: positions, placements: placements, save: save, entries: entries, validOutlet: validOutlet
  };
})(globalThis);
