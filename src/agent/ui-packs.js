(function (root) {
  'use strict';

  /*
   * 行为包的前端宿主：每个行为包都可以有一枚悬浮球，点开是它的面板。
   *   - 球贴在屏幕边上，可拖，松手吸边；点一下展开面板，再点（或面板上的「收起」、Esc）收回。位置与展开状态按包记住。
   *   - 面板正文按优先级取：
   *       ① 自定义前端 ws:/skills/<名>/ui/panel.html（用户要求时由夜梦助手写）——放进不带同源权限的沙箱 iframe，经 postMessage 取数据、请求动作；
   *       ② 代码型包登记的原生渲染（register）；
   *       ③ 默认排布：启用状态、最近运行、state.json（或 ui.json 指定的文件）与手动动作按钮——包里不写任何前端文件也有。
   *   - 显隐：Skill 页每个行为包的「面板显隐」开关（账号级，存 extension_settings.reader_iii.packUi）；
   *     包在当前聊天没启用时不显示。
   * 自定义前端只在沙箱里跑：碰不到酒馆页面、存储与密钥；CSP 拦下外链与网络；页面想跳走就当场停用。
   * 它请求的动作一律回到宿主走运行时（权限、确认、改动记录照旧），清单里标了 confirm 的先由宿主二次确认，同一时间只跑一个。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var ROOT_ID = 'reader-iii-pack-dock';
  var PREFS_KEY = 'reader_iii_pack_ui_v1';
  var DIRECTOR = 'volume-director';
  var UI_FILES = ['ui.json', 'panel.html', 'panel.css', 'ball.svg'];
  var MAX_UI = 262144, MAX_BALL = 65536, MAX_INPUT = 20000;
  var CSP = "default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'";
  var FRAME_BASE = 'html,body{margin:0;padding:0;background:transparent}body{display:flow-root;font:13px/1.6 -apple-system,"PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif;color:#2b211a;overflow-wrap:anywhere}';
  /* iframe 里的 ReaderPack：收数据、请求动作、收起；按 <body> 的高度自报尺寸。 */
  var BRIDGE = [
    '(function(){',
    'var state=null,subs=[],seq=0,wait={};',
    'function post(m){m.__readerPack=1;try{parent.postMessage(m,"*");return true;}catch(e){return false;}}',
    'function emit(){subs.slice().forEach(function(fn){try{fn(state);}catch(e){console.error(e);}});try{window.dispatchEvent(new CustomEvent("readerpack",{detail:state}));}catch(e){}}',
    'var api=window.ReaderPack={state:null,',
    'on:function(fn){if(typeof fn!=="function")return function(){};subs.push(fn);if(state){try{fn(state);}catch(e){console.error(e);}}return function(){subs=subs.filter(function(x){return x!==fn;});};},',
    'act:function(id,input){return new Promise(function(yes,no){var k=++seq;wait[k]=[yes,no];if(!post({type:"action",id:k,action:String(id),input:input==null?{}:input})){delete wait[k];no(new Error("输入无法传递"));}});},',
    'fold:function(){post({type:"fold"});},',
    'openSkill:function(){post({type:"open-skill"});}};',
    'window.addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||d.__readerPack!==1)return;',
    'if(d.type==="state"){state=d.state;api.state=state;emit();}',
    'else if(d.type==="result"&&wait[d.id]){var w=wait[d.id];delete wait[d.id];if(d.ok)w[0](d.result);else w[1](new Error(d.error||"动作失败"));}});',
    'var last=-1;function size(){var b=document.body;if(!b)return;var h=Math.ceil(b.getBoundingClientRect().height);if(h!==last){last=h;post({type:"size",height:h});}}',
    'function start(){if(window.ResizeObserver&&document.body)new ResizeObserver(size).observe(document.body);size();}',
    'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();',
    'window.addEventListener("load",size);post({type:"ready"});',
    '})();'
  ].join('\n');
  var RUN_STATE = { done: '完成', failed: '失败', stopped: '已停止', cancelled: '已取消', running: '进行中', release: '已放行', held: '已撤下', chat: '聊天已切换' };
  var ICON_FOLD = '<svg class="ra-ico" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 9h8"/></svg>';
  var ICON_CLOSE = '<svg class="ra-ico" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : null; }
  function clamp(value, lo, hi) { return Math.max(lo, Math.min(hi, value)); }
  function brief(value, max) {
    var limit = max || 160, text;
    if (value == null) return '—';
    if (typeof value === 'string') text = value;
    else if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    else if (Array.isArray(value) && value.every(function (v) { return v == null || typeof v !== 'object'; })) text = value.join('、');
    else { try { text = JSON.stringify(value); } catch (_) { text = String(value); } }
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  }

  /* 自定义前端的整页：CSP 与桥放在最前；片段就包一层完整文档。 */
  function frameDoc(html, css) {
    var head = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + CSP + '">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"><style>' + FRAME_BASE + '</style>'
      + (css ? '<style>' + String(css) + '</style>' : '') + '<script>' + BRIDGE + '</' + 'script>';
    var text = String(html || '');
    if (/<head[\s>]/i.test(text)) return text.replace(/<head(\s[^>]*)?>/i, function (tag) { return tag + head; });
    if (/<html[\s>]/i.test(text)) return text.replace(/<html(\s[^>]*)?>/i, function (tag) { return tag + '<head>' + head + '</head>'; });
    return '<!doctype html><html><head>' + head + '</head><body>' + text + '</body></html>';
  }

  function createPackDock(env, kit, deps) {
    deps = deps || {};
    var doc = env.document, host = env.host, theme = modules.readerTheme;
    var natives = new Map(), generics = new Map(), units = new Map(), uiCache = new Map(), dataCache = new Map();
    var listeners = new Set(), stops = [], fresh = Object.create(null), warned = Object.create(null);
    var rootEl = null, disposed = false, timer = null, poll = null, lastNotice = '', uiSeq = 0;

    function warn(label, error) {
      if (warned[label]) return;
      warned[label] = true;
      try { env.console.warn('[ReaderIII] 行为包前端 · ' + label, error); } catch (_) { /* 没有控制台 */ }
    }
    function viewport() { return { w: host.innerWidth || 1024, h: host.innerHeight || 768 }; }
    function narrow() { return viewport().w < 640; }
    function ballSize() { return narrow() ? 46 : 52; }
    function chatKey() { try { return String(kit.chatKey ? kit.chatKey() || '' : ''); } catch (_) { return ''; } }
    function rt() { return deps.runtime || null; }
    function item(name) { try { return rt() ? rt().get(name) : null; } catch (_) { return null; } }
    function status(name) { try { return rt() ? rt().status(name) : null; } catch (_) { return null; } }
    function rtPaused() { try { return !!(rt() && rt().getSettings().paused); } catch (_) { return false; } }
    function running(name) {
      try { return !!(deps.jobs && deps.jobs.list().some(function (job) { return job.owner === name && job.state === 'running'; })); } catch (_) { return false; }
    }
    function themeName() { try { return theme ? theme.name(env, kit) : 'cafe'; } catch (_) { return 'cafe'; } }

    /* ---------- 通用包的偏好：开关、吸在哪一边、纵向位置、是否展开 ---------- */
    function allPrefs() {
      var ctx = kit.context(), bag = ctx && ctx.extensionSettings && ctx.extensionSettings.reader_iii;
      return object(bag && bag.packUi) || object(kit.localRead(PREFS_KEY, {})) || {};
    }
    function genericPrefs(name) { return Object.assign({ on: null, side: 'right', y: null, open: false }, object(allPrefs()[name]) || {}); }
    function saveGenericPrefs(name, patch) {
      var all = Object.assign({}, allPrefs()), ctx = kit.context();
      all[name] = Object.assign(genericPrefs(name), patch);
      kit.localWrite(PREFS_KEY, all);
      if (ctx && ctx.extensionSettings) {
        ctx.extensionSettings.reader_iii = Object.assign({}, ctx.extensionSettings.reader_iii, { packUi: all });
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
      }
    }
    function prefsOf(p) { try { return p.prefs() || {}; } catch (_) { return {}; } }
    function savePrefsOf(p, patch) { try { p.savePrefs(patch); } catch (error) { warn('保存位置 ' + p.name, error); } }

    /* ---------- 前端文件（ws:/skills/<名>/ui/）：内置包没有 skill.json 也能放，改了就重读 ---------- */
    function uiOf(name) { return uiCache.get(name) || null; }
    function uiConf(name) { var c = uiOf(name); return c && c.conf || {}; }
    function folderOf(p) { return p.folder || 'ws:/skills/' + p.name + '/ui'; }
    function loadUi(p) {
      var name = p.name, current = uiOf(name);
      if (current && !current.stale) return current.promise || Promise.resolve(current);
      if (!deps.vfs) { var none = { loaded: true, conf: {}, version: 0 }; uiCache.set(name, none); return Promise.resolve(none); }
      var entry = Object.assign({ conf: {}, version: 0 }, current, { stale: false, loading: true });
      var folder = folderOf(p);
      uiCache.set(name, entry);
      entry.promise = Promise.all(UI_FILES.map(function (file) {
        return Promise.resolve().then(function () { return deps.vfs.readText(folder + '/' + file); }).catch(function () { return null; });
      })).then(function (parts) {
        if (disposed || uiCache.get(name) !== entry) return entry;
        var conf = {}, problems = [];
        if (parts[0] != null && String(parts[0]).trim()) {
          try { conf = JSON.parse(parts[0]); } catch (error) { problems.push('ui/ui.json 不是合法 JSON：' + error.message); }
          if (!problems.length && modules.skillSchema && typeof modules.skillSchema.validateUi === 'function') {
            problems = modules.skillSchema.validateUi(conf).map(function (e) { return e.path + ' ' + e.message; });
          }
        }
        var html = typeof parts[1] === 'string' && parts[1].trim() ? parts[1].slice(0, MAX_UI) : null;
        var css = typeof parts[2] === 'string' && parts[2].trim() ? parts[2].slice(0, MAX_UI) : null;
        var ball = typeof parts[3] === 'string' && /<svg[\s>]/i.test(parts[3]) && parts[3].length <= MAX_BALL ? parts[3] : null;
        var same = entry.html === html && entry.css === css;
        Object.assign(entry, { loading: false, loaded: true, conf: problems.length ? {} : object(conf) || {}, html: html, css: css, ball: ball,
          error: problems.join('\n'), version: same && entry.version ? entry.version : ++uiSeq });
        var data = dataCache.get(name);
        if (data) data.stale = true;   /* ui.json 的 data 列表可能变了 */
        schedule(); tell();
        return entry;
      }).catch(function (error) {
        warn('读取前端 ' + name, error);
        entry.loading = false; entry.loaded = true;
        return entry;
      });
      return entry.promise;
    }

    /* ---------- 通用包交给前端的数据：scope 存储目录里的 state.json（或 ui.json 的 data 列表） ---------- */
    function loadData(name) {
      var key = chatKey(), have = dataCache.get(name);
      if (have && have.key === key && !have.stale) return have.promise || Promise.resolve(have);
      var entry = { key: key, data: have && have.key === key ? have.data : {}, loading: true };
      dataCache.set(name, entry);
      var it = item(name), r = rt();
      if (!it || !r || typeof r.storage !== 'function' || !deps.vfs) { entry.loading = false; entry.promise = Promise.resolve(entry); return entry.promise; }
      var store = r.storage(name), base = store[it.manifest && it.manifest.scope || 'chat'] || store.chat;
      var conf = uiConf(name), files = Array.isArray(conf.data) && conf.data.length ? conf.data.slice(0, 8) : ['state.json'];
      entry.promise = Promise.all(files.map(function (file) {
        return Promise.resolve().then(function () { return deps.vfs.readText(base + '/' + file); }).catch(function () { return null; });
      })).then(function (texts) {
        if (disposed || dataCache.get(name) !== entry) return entry;
        var data = {};
        files.forEach(function (file, i) {
          var text = texts[i];
          if (text == null) return;
          if (/\.json$/i.test(file)) { try { data[file] = JSON.parse(text); return; } catch (_) { /* 当文本给 */ } }
          data[file] = String(text).slice(0, MAX_INPUT);
        });
        entry.data = data; entry.loading = false;
        schedule();
        return entry;
      }).catch(function (error) {
        warn('读取数据 ' + name, error);
        entry.loading = false;
        return entry;
      });
      return entry.promise;
    }
    function dataOf(name) { var c = dataCache.get(name); return c && c.key === chatKey() ? c : null; }

    /* ---------- 通用包：默认排布 ---------- */
    function generic(name) {
      var have = generics.get(name);
      if (have) return have;
      var p = {
        name: name, generic: true, order: 10,
        shown: function () { var pr = genericPrefs(name); return pr.on === true || pr.on == null && uiConf(name).show === true; },
        setShown: function (on) { saveGenericPrefs(name, on ? { on: true } : { on: false, open: false }); },
        prefs: function () { return genericPrefs(name); },
        savePrefs: function (patch) { saveGenericPrefs(name, patch); },
        visibility: function () {
          if (!p.shown()) return { visible: false, why: '' };
          var it = item(name), st = status(name);
          if (!it) return { visible: false, why: '没有这个行为包' };
          if (it.error) return { visible: false, why: '行为包清单有错误，先在 Skill 页修好' };
          if (!st || !st.enabled) return { visible: false, why: '这个行为包在当前聊天没有启用' };
          return { visible: true, why: '' };
        },
        look: function () {
          var it = item(name) || { manifest: {} }, st = status(name) || {}, conf = uiConf(name), ui = uiOf(name) || {};
          var title = conf.title || it.title || name, glyph = conf.icon || Array.from(String(title).trim())[0] || '◇';
          var paused = !!st.paused || rtPaused(), busy = running(name);
          return { skin: themeName(), title: title, badge: paused ? '已暂停' : busy ? '运行中' : '', dim: paused, busy: busy,
            ball: ui.ball ? '<img alt="" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ui.ball) + '">' : '<span class="rp-glyph">' + esc(glyph) + '</span>',
            label: title + ' · 行为包面板', accent: conf.accent || '' };
        },
        view: function () { return genericView(name); },
        act: function (id, input) { return rt().run(name, id, input || {}); }
      };
      generics.set(name, p);
      return p;
    }
    function genericView(name) {
      var it = item(name) || { manifest: {} }, m = it.manifest || {}, st = status(name) || {}, conf = uiConf(name), cache = dataOf(name), names = {};
      try { names = kit.names() || {}; } catch (_) { names = {}; }
      var recent = st.recent || null, data = cache ? cache.data : {};
      return {
        pack: { name: name, title: conf.title || it.title || name, version: m.version || '', description: m.description || '' },
        status: { enabled: !!st.enabled, paused: !!st.paused || rtPaused(), running: running(name), pausedHooks: st.pausedHooks || [],
          lastRun: recent ? { id: recent.hook || recent.action || '', status: recent.status || '', at: recent.startedAt || 0, error: recent.error || '' } : null },
        state: object(data['state.json']) || null,
        data: data,
        actions: (m.actions || []).map(function (a) { return { id: a.id, label: a.label || a.id, confirm: !!a.confirm, input: a.input != null }; }),
        chat: { name: names.chat || '', user: names.user || '', char: names.char || '' },
        theme: themeName(),
        ready: !!(cache && !cache.loading)
      };
    }
    function dataCard(file, value) {
      var title = file === 'state.json' ? '状态' : file.replace(/\.[^.\/]+$/, ''), inner;
      if (object(value)) {
        var keys = Object.keys(value);
        inner = keys.length ? '<dl class="rp-kv">' + keys.slice(0, 24).map(function (k) { return '<dt>' + esc(k) + '</dt><dd>' + esc(brief(value[k])) + '</dd>'; }).join('') + '</dl>'
          + (keys.length > 24 ? '<p class="rp-more">… 另有 ' + (keys.length - 24) + ' 项</p>' : '') : '<p class="rp-empty">（空）</p>';
      } else if (Array.isArray(value)) {
        inner = value.length ? '<ol class="rp-list">' + value.slice(0, 20).map(function (v) { return '<li>' + esc(brief(v)) + '</li>'; }).join('') + '</ol>'
          + (value.length > 20 ? '<p class="rp-more">… 另有 ' + (value.length - 20) + ' 项</p>' : '') : '<p class="rp-empty">（空）</p>';
      } else inner = '<pre class="rp-pre">' + esc(String(value).slice(0, 1600)) + '</pre>';
      return '<section class="rp-card"><h5>' + esc(title) + '</h5>' + inner + '</section>';
    }
    function confirmCard(text) {
      return '<div class="rp-confirm" role="alertdialog"><p>' + esc(text) + '</p><div class="rp-acts"><button type="button" class="rp-btn is-main" data-k="rp-yes">确定</button>'
        + '<button type="button" class="rp-btn" data-k="rp-no">取消</button></div></div>';
    }
    function defaultBody(u) {
      var name = u.name, it = item(name) || { manifest: {} }, m = it.manifest || {}, st = status(name) || {}, cache = dataOf(name), out = [];
      var paused = !!st.paused || rtPaused(), busy = running(name) || !!u.busy;
      var state = !st.enabled ? 'off' : paused ? 'paused' : busy ? 'busy' : 'on';
      var recent = st.recent, when = '';
      if (recent && recent.startedAt) { try { when = new Date(recent.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { when = ''; } }
      out.push('<div class="rp-status" data-state="' + state + '"><i></i><span>' + ({ off: '当前聊天未启用', paused: '已暂停', busy: '运行中', on: '已启用' })[state] + '</span>'
        + (recent ? '<small>最近：' + esc([recent.hook || recent.action || '', RUN_STATE[recent.status] || recent.status || '', when].filter(Boolean).join(' · ')) + '</small>' : '') + '</div>');
      if (m.description) out.push('<p class="rp-desc">' + esc(m.description) + '</p>');
      if (!cache || cache.loading && !Object.keys(cache.data || {}).length) out.push('<p class="rp-empty">读取数据…</p>');
      else {
        var files = Object.keys(cache.data || {});
        if (!files.length) out.push('<p class="rp-empty">这个聊天里还没有数据，运行一次之后会出现在这里。</p>');
        files.forEach(function (file) { out.push(dataCard(file, cache.data[file])); });
      }
      if (u.feedback) out.push('<div class="rp-card rp-feedback' + (u.feedback.bad ? ' is-bad' : '') + '"><p>' + esc(u.feedback.text) + '</p></div>');
      if (u.form) {
        out.push('<div class="rp-card rp-form"><label><span>「' + esc(u.form.label) + '」的输入（JSON）</span><textarea data-f="input" rows="4" spellcheck="false">{}</textarea></label>'
          + '<div class="rp-acts"><button type="button" class="rp-btn is-main" data-k="rp-form-run"' + (busy ? ' disabled' : '') + '>运行</button>'
          + '<button type="button" class="rp-btn" data-k="rp-form-cancel">取消</button></div></div>');
      }
      if (u.confirm) out.push(confirmCard(u.confirm.text));
      var acts = m.actions || [];
      if (acts.length) {
        out.push('<div class="rp-acts">' + acts.map(function (a) {
          return '<button type="button" class="rp-btn" data-k="rp-act" data-id="' + esc(a.id) + '"' + (u.busy || u.confirm || !st.enabled ? ' disabled' : '') + '>'
            + esc(u.busy === a.id ? (a.label || a.id) + '…' : a.label || a.id) + '</button>';
        }).join('') + '</div>');
      }
      out.push('<div class="rp-foot"><button type="button" class="rp-link" data-k="rp-open-skill">在 Skill 页打开</button></div>');
      return out.join('');
    }
    function actionOf(name, id) {
      var it = item(name);
      return ((it && it.manifest && it.manifest.actions) || []).filter(function (a) { return a.id === id; })[0] || null;
    }
    function runDefault(u, a, input) {
      u.busy = a.id; u.feedback = null; sync();
      var label = a.label || a.id;
      Promise.resolve().then(function () { return rt().run(u.name, a.id, input || {}); }).then(function (result) {
        u.feedback = { text: '「' + label + '」已完成' + (result != null && result !== '' ? '：' + brief(result, 240) : ''), bad: false };
      }, function (error) {
        u.feedback = { text: '「' + label + '」没有完成：' + String(error && error.message || error), bad: true };
      }).then(function () { var c = dataCache.get(u.name); if (c) c.stale = true; u.busy = ''; sync(); });
    }
    function confirmOrRun(u, a, input) {
      if (a.confirm) { u.confirm = { text: '确定执行「' + (a.label || a.id) + '」吗？', yes: function () { runDefault(u, a, input); } }; sync(); return; }
      runDefault(u, a, input);
    }
    function defaultClick(u, k, target) {
      if (k === 'rp-form-cancel') { u.form = null; sync(); return; }
      if (k === 'rp-form-run') {
        var a0 = u.form && actionOf(u.name, u.form.id), box = u.panel.querySelector('[data-f="input"]'), input;
        if (!a0) { u.form = null; sync(); return; }
        try { input = JSON.parse(box && box.value.trim() ? box.value : '{}'); }
        catch (error) { u.feedback = { text: '输入不是合法 JSON：' + error.message, bad: true }; sync(); return; }
        u.form = null;
        confirmOrRun(u, a0, input);
        return;
      }
      var a = actionOf(u.name, target.getAttribute('data-id'));
      if (!a || u.busy) return;
      if (a.input != null) {
        u.form = { id: a.id, label: a.label || a.id }; u.feedback = null; sync();
        var field = u.panel.querySelector('[data-f="input"]');
        if (field) { try { field.focus(); } catch (_) { /* ignore */ } }
        return;
      }
      confirmOrRun(u, a, {});
    }

    /* ---------- 名单：登记的原生前端 + 运行时里的其余行为包（导演有自己的页，不在这里） ---------- */
    function providers() {
      var list = Array.from(natives.values()), names = new Set(), all = [];
      try { all = rt() ? rt().list() || [] : []; } catch (_) { all = []; }
      all.forEach(function (it) {
        if (!it || !it.name || it.name === DIRECTOR || natives.has(it.name)) return;
        names.add(it.name);
        list.push(generic(it.name));
      });
      generics.forEach(function (_p, name) { if (!names.has(name)) generics.delete(name); });
      return list.sort(function (a, b) { return (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name)); });
    }
    function providerOf(name) {
      if (natives.has(name)) return natives.get(name);
      return name && name !== DIRECTOR && item(name) ? generic(name) : null;
    }

    /* ---------- DOM ---------- */
    function ensureRoot() {
      if (rootEl && rootEl.isConnected) return rootEl;
      if (!doc || !doc.body) return null;
      var stale = doc.getElementById(ROOT_ID); if (stale) stale.remove();
      if (theme) theme.ensure(doc);
      rootEl = doc.createElement('div');
      rootEl.id = ROOT_ID;
      doc.body.appendChild(rootEl);
      return rootEl;
    }
    function ensureUnit(p) {
      var u = units.get(p.name);
      if (u && u.el.isConnected && u.provider === p) return u;
      if (u) removeUnit(u);
      var box = ensureRoot();
      if (!box) return null;
      var el = doc.createElement('div');
      if (typeof el.querySelector !== 'function') return null;
      el.className = 'rp-pack';
      el.setAttribute('data-pack', p.name);
      el.innerHTML = '<button type="button" class="rp-ball" aria-expanded="false"></button>'
        + '<section class="rp-panel" role="dialog" tabindex="-1" hidden><header class="rp-head"></header><div class="rp-body"></div></section>';
      box.appendChild(el);
      u = { name: p.name, provider: p, el: el, ball: el.querySelector('.rp-ball'), panel: el.querySelector('.rp-panel'), head: el.querySelector('.rp-head'),
        body: el.querySelector('.rp-body'), ballSig: '', headSig: '', bodySig: '', overSig: '', mode: '', frame: null, frameKey: '', frameState: '',
        frameReady: false, blocked: 0, busy: '', confirm: null, feedback: null, form: null, index: 0, pos: null, panelPos: null };
      wire(u);
      units.set(p.name, u);
      return u;
    }
    function removeUnit(u) {
      if (units.get(u.name) === u) units.delete(u.name);
      if (u.confirm && u.confirm.no) { try { u.confirm.no(); } catch (_) { /* ignore */ } }
      u.confirm = null; u.frame = null;
      try { u.el.remove(); } catch (_) { /* ignore */ }
    }
    function attr(el, name, value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }
    /* 换内容时留住输入框里没提交的字、焦点与滚动位置。 */
    function swapHtml(box, html) {
      var keep = {}, active = doc.activeElement, focusKey = null, sel = null, scroll = box.scrollTop;
      Array.prototype.forEach.call(box.querySelectorAll('[data-f]'), function (el) { keep[el.getAttribute('data-f')] = el.value; });
      if (active && box.contains(active) && active.getAttribute && active.getAttribute('data-f')) {
        focusKey = active.getAttribute('data-f');
        try { sel = [active.selectionStart, active.selectionEnd]; } catch (_) { sel = null; }
      }
      box.innerHTML = html;
      Object.keys(keep).forEach(function (k) {
        var el = box.querySelector('[data-f="' + k + '"]');
        if (el && keep[k] != null) el.value = keep[k];
      });
      if (focusKey) {
        var field = box.querySelector('[data-f="' + focusKey + '"]');
        if (field) { try { field.focus({ preventScroll: true }); if (sel && sel[0] != null) field.setSelectionRange(sel[0], sel[1]); } catch (_) { /* ignore */ } }
      }
      box.scrollTop = scroll;
    }
    /*
     * 原生前端里每秒都在变的几个字（计时、流式进度）：provider.live() 给 { 键: 文字 }，填进 [data-live="键"]，就地改字、不动骨架。
     * 整块重画会让动画从头来、把正被按住的按钮换掉（按下与松开落在两个节点上，这一下点击就丢了）。
     */
    function patchLive(box, p) {
      var map = null;
      try { map = p.live(); } catch (error) { warn('前端实时字段 ' + p.name, error); return; }
      if (!map || typeof map !== 'object') return;
      Array.prototype.forEach.call(box.querySelectorAll('[data-live]'), function (el) {
        var value = map[el.getAttribute('data-live')], text = value == null ? '' : String(value);
        if (el.textContent !== text) el.textContent = text;
      });
    }
    function headHtml(look) {
      return (look.icon ? '<span class="rp-head-icon" aria-hidden="true">' + look.icon + '</span>' : '')
        + '<span class="rp-heading"><span class="rp-title">' + esc(look.title || '') + '</span>' + (look.badge ? '<span class="rp-badge">' + esc(look.badge) + '</span>' : '') + '</span>'
        + '<span class="rp-sp"></span>'
        + '<button type="button" class="rp-icon" data-k="rp-fold" aria-label="收起" title="收起成悬浮球">' + ICON_FOLD + '</button>'
        + '<button type="button" class="rp-icon" data-k="rp-close" aria-label="关闭面板" title="关闭面板（在 Skill 页「面板显隐」可重新打开）">' + ICON_CLOSE + '</button>';
    }

    function paint(u) {
      var p = u.provider, look = p.look() || {}, open = !!prefsOf(p).open, ui = uiOf(p.name) || {}, conf = ui.conf || {};
      u.look = look;
      attr(u.el, 'data-skin', look.skin || 'cafe');
      attr(u.el, 'data-phase', look.phase || '');
      attr(u.el, 'data-open', open ? '1' : '0');
      if (look.accent && /^#[0-9a-fA-F]{6}$/.test(look.accent)) { u.el.style.setProperty('--rt-accent', look.accent); attr(u.el, 'data-accent', '1'); }
      else if (u.el.hasAttribute('data-accent')) { u.el.style.removeProperty('--rt-accent'); u.el.removeAttribute('data-accent'); }
      var ballSig = JSON.stringify([look.ball, look.ballBadge, !!look.badgeNeg]);
      if (ballSig !== u.ballSig) {
        u.ballSig = ballSig;
        u.ball.innerHTML = (look.ball || '') + (look.ballBadge != null && look.ballBadge !== ''
          ? '<span class="rp-ball-badge"' + (look.badgeNeg ? ' data-neg="1"' : '') + '>' + esc(look.ballBadge) + '</span>' : '');
      }
      attr(u.ball, 'aria-label', (look.label || look.title || p.name) + (open ? '（面板已展开）' : '（点开面板）'));
      attr(u.ball, 'title', look.title || p.name);
      attr(u.ball, 'aria-expanded', open ? 'true' : 'false');
      attr(u.ball, 'data-dim', look.dim ? '1' : '0');
      attr(u.ball, 'data-busy', look.busy ? '1' : '0');
      attr(u.ball, 'data-fresh', (fresh[p.name] || 0) > Date.now() ? '1' : '0');
      placeBall(u);
      if (!open) {
        if (!u.panel.hidden) { u.panel.hidden = true; u.panelPos = null; }
        return;
      }
      var opening = u.panel.hidden;
      u.panel.hidden = false;
      var custom = !!ui.html && u.blocked !== ui.version, bare = custom && conf.frame === 'bare';
      var headSig = JSON.stringify([look.title, look.badge, look.icon, bare]);
      if (headSig !== u.headSig) { u.headSig = headSig; u.head.hidden = bare; u.head.innerHTML = bare ? '' : headHtml(look); }
      var mode = custom ? 'frame' : p.body ? 'native' : 'default';
      if (u.mode !== mode) { u.mode = mode; u.bodySig = ''; u.overSig = ''; u.frame = null; u.frameKey = ''; u.body.innerHTML = ''; attr(u.body, 'data-mode', mode); }
      attr(u.el, 'data-frame', mode === 'frame' ? '1' : '0');
      if (p.generic) { var dc = dataOf(p.name); if (!dc || dc.stale) loadData(p.name); }
      if (mode === 'frame') paintFrame(u, ui, look, bare);
      else {
        var notes = (ui.error ? '<div class="rp-note is-bad">' + esc(ui.error) + '</div>' : '')
          + (ui.html && u.blocked === ui.version ? '<div class="rp-note is-bad">自定义前端试图离开沙箱页面，已停用；改好 ui/panel.html 后会自动重新加载。</div>' : '');
        var html = notes + (mode === 'native' ? p.body({ panel: u.panel }) : defaultBody(u));
        if (html !== u.bodySig) { swapHtml(u.body, html); u.bodySig = html; }
        if (mode === 'native' && typeof p.live === 'function') patchLive(u.body, p);
      }
      placePanel(u);
      if (opening) { try { u.panel.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
    }
    function paintFrame(u, ui, look, bare) {
      var key = String(ui.version);
      if (u.frameKey !== key || !u.frame || !u.frame.isConnected) {
        u.frameKey = key; u.frameReady = false; u.frameState = ''; u.overSig = '';
        u.body.innerHTML = '<div class="rp-note is-bad rp-uierr" hidden></div>'
          + '<iframe class="rp-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" title="' + esc((look.title || u.name) + ' · 自定义面板') + '" srcdoc="' + esc(frameDoc(ui.html, ui.css)) + '"></iframe>'
          + '<div class="rp-over"></div>' + (bare ? '<button type="button" class="rp-bare" data-k="rp-fold" aria-label="收起" title="收起成悬浮球">' + ICON_FOLD + '</button>' : '');
        var frame = u.frame = u.body.querySelector('iframe'), loads = 0, version = ui.version;
        /* 第一次 load 是我们给的 srcdoc；再来一次就是页面自己跳走了（可能在往外送数据）：当场停用。 */
        frame.addEventListener('load', function () {
          loads += 1;
          if (loads > 1 && u.frame === frame) { u.blocked = version; u.mode = ''; try { frame.remove(); } catch (_) { /* ignore */ } u.frame = null; schedule(); }
        });
      }
      var err = u.body.querySelector('.rp-uierr');
      if (err) { err.hidden = !ui.error; err.textContent = ui.error || ''; }
      var over = u.body.querySelector('.rp-over'), overHtml = u.confirm ? confirmCard(u.confirm.text) : '';
      if (over && overHtml !== u.overSig) { over.innerHTML = overHtml; u.overSig = overHtml; }
      pushState(u);
    }
    function pushState(u) {
      if (!u.frame || !u.frameReady || !u.frame.contentWindow) return;
      var text = 'null';
      try { text = JSON.stringify(u.provider.view ? u.provider.view() : null) || 'null'; } catch (error) { warn('前端数据 ' + u.name, error); }
      if (text === u.frameState) return;
      u.frameState = text;
      try { u.frame.contentWindow.postMessage({ __readerPack: 1, type: 'state', state: JSON.parse(text) }, '*'); } catch (error) { warn('推送数据 ' + u.name, error); }
    }

    /* ---------- 位置 ---------- */
    function ballPos(u) {
      var pr = prefsOf(u.provider), vp = viewport(), size = ballSize(), top0 = 56, bottom = narrow() ? 108 : 24;
      var y = typeof pr.y === 'number' && isFinite(pr.y) ? pr.y : Math.round(vp.h * 0.4) + (u.index || 0) * (size + 14);
      return { x: pr.side === 'left' ? 8 : vp.w - size - 8, y: clamp(y, top0, Math.max(top0, vp.h - size - bottom)), size: size };
    }
    function placeBall(u) {
      if (u.drag && u.drag.moved) return;
      var pos = u.pos = ballPos(u);
      u.ball.style.left = pos.x + 'px';
      u.ball.style.top = pos.y + 'px';
    }
    function placePanel(u) {
      if (u.panel.hidden) return;
      var vp = viewport(), conf = (uiOf(u.name) || {}).conf || {}, look = u.look || {}, pos = u.pos || ballPos(u);
      var w = Math.min(conf.width || look.width || 336, vp.w - 16), x, y, room, top0 = 48, bottom = vp.w < 640 ? 108 : 16;
      u.panel.style.width = w + 'px';
      if (u.panelPos) { x = clamp(u.panelPos.x, 4, Math.max(4, vp.w - w - 4)); y = clamp(u.panelPos.y, 4, Math.max(4, vp.h - 80)); }
      else if (vp.w < 640) {
        x = Math.round((vp.w - w) / 2);
        y = pos.y < vp.h / 2 ? pos.y + pos.size + 10 : top0;
      } else {
        x = pos.x + pos.size / 2 > vp.w / 2 ? pos.x - w - 12 : pos.x + pos.size + 12;
        x = clamp(x, 8, Math.max(8, vp.w - w - 8));
        y = clamp(pos.y - 18, top0, Math.max(top0, vp.h - (u.panel.offsetHeight || 320) - bottom));
      }
      room = vp.h - y - bottom;
      u.panel.style.maxHeight = Math.max(160, Math.min(room, 680)) + 'px';
      u.panel.style.left = x + 'px';
      u.panel.style.top = y + 'px';
      u.panel.style.transformOrigin = (pos.x > x ? 'right' : 'left') + ' top';
    }

    /* ---------- 交互 ---------- */
    function setOpen(u, open) {
      var p = u.provider;
      if (!open) {
        if (u.confirm && u.confirm.no) { try { u.confirm.no(); } catch (_) { /* ignore */ } }
        u.confirm = null; u.form = null;
        if (p.fold) { try { p.fold(); } catch (_) { /* ignore */ } }
      }
      u.panelPos = null;
      savePrefsOf(p, { open: !!open });
      sync();
    }
    function answer(u, yes) {
      var c = u.confirm;
      u.confirm = null;
      if (c) { if (yes) c.yes(); else if (c.no) c.no(); }
      sync();
    }
    function onBallDown(u, e) {
      if (e.button != null && e.button !== 0) return;
      var pos = u.pos || ballPos(u);
      u.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: pos.x, y: pos.y, cx: pos.x, cy: pos.y, moved: false };
      try { u.ball.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    }
    function onBallMove(u, e) {
      var d = u.drag;
      if (!d || d.id !== e.pointerId) return;
      var dx = e.clientX - d.sx, dy = e.clientY - d.sy;
      if (!d.moved) {
        if (Math.abs(dx) + Math.abs(dy) < 6) return;
        d.moved = true;
        u.ball.setAttribute('data-dragging', '1');
      }
      var vp = viewport(), size = ballSize();
      d.cx = clamp(d.x + dx, 2, vp.w - size - 2);
      d.cy = clamp(d.y + dy, 2, vp.h - size - 2);
      u.ball.style.left = d.cx + 'px';
      u.ball.style.top = d.cy + 'px';
      if (!u.panel.hidden && !u.panelPos) { u.pos = { x: d.cx, y: d.cy, size: size }; placePanel(u); }
      e.preventDefault();
    }
    function onBallUp(u, e) {
      var d = u.drag;
      if (!d || d.id !== e.pointerId) return;
      u.drag = null;
      try { u.ball.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      if (!d.moved) return;
      u.ball.removeAttribute('data-dragging');
      u.dragEnd = Date.now();
      var vp = viewport(), size = ballSize();
      u.pos = null;
      savePrefsOf(u.provider, { side: d.cx + size / 2 < vp.w / 2 ? 'left' : 'right', y: Math.round(d.cy) });
      sync();
    }
    function onHeadDown(u, e) {
      if (narrow() || e.button != null && e.button !== 0 || e.target && e.target.closest && e.target.closest('button')) return;
      var r = u.panel.getBoundingClientRect();
      u.pdrag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
      try { u.head.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      e.preventDefault();
    }
    function onHeadMove(u, e) {
      var d = u.pdrag;
      if (!d || d.id !== e.pointerId) return;
      var vp = viewport(), w = u.panel.offsetWidth;
      u.panelPos = { x: clamp(e.clientX - d.dx, 4, Math.max(4, vp.w - w - 4)), y: clamp(e.clientY - d.dy, 4, Math.max(4, vp.h - 80)) };
      u.panel.style.left = u.panelPos.x + 'px';
      u.panel.style.top = u.panelPos.y + 'px';
    }
    function onHeadUp(u, e) {
      if (!u.pdrag || u.pdrag.id !== e.pointerId) return;
      u.pdrag = null;
      try { u.head.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    }
    function onPanelClick(u, e) {
      e.stopPropagation();
      var t = e.target && e.target.closest ? e.target.closest('[data-k]') : null;
      if (!t || t.disabled || !u.panel.contains(t)) return;
      var k = t.getAttribute('data-k');
      if (k === 'rp-fold') { setOpen(u, false); try { u.ball.focus(); } catch (_) { /* ignore */ } return; }
      if (k === 'rp-close') { try { u.provider.setShown(false); } catch (error) { warn('关闭 ' + u.name, error); } sync(); tell(); return; }
      if (k === 'rp-open-skill') { if (deps.open) deps.open(u.name); return; }
      if (k === 'rp-yes' || k === 'rp-no') { answer(u, k === 'rp-yes'); return; }
      if (k === 'rp-act' || k === 'rp-form-run' || k === 'rp-form-cancel') { if (u.provider.generic) defaultClick(u, k, t); return; }
      if (u.provider.click) { try { u.provider.click(k, t, { panel: u.panel }); } catch (error) { warn('点击 ' + u.name, error); } }
    }
    function wire(u) {
      u.ball.addEventListener('pointerdown', function (e) { onBallDown(u, e); });
      u.ball.addEventListener('pointermove', function (e) { onBallMove(u, e); });
      u.ball.addEventListener('pointerup', function (e) { onBallUp(u, e); });
      u.ball.addEventListener('pointercancel', function (e) { onBallUp(u, e); });
      u.ball.addEventListener('click', function (e) {
        e.stopPropagation();
        if (Date.now() - (u.dragEnd || 0) < 400) return;
        setOpen(u, !prefsOf(u.provider).open);
      });
      u.panel.addEventListener('click', function (e) { onPanelClick(u, e); });
      u.panel.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        setOpen(u, false);
        try { u.ball.focus(); } catch (_) { /* ignore */ }
      });
      u.head.addEventListener('pointerdown', function (e) { onHeadDown(u, e); });
      u.head.addEventListener('pointermove', function (e) { onHeadMove(u, e); });
      u.head.addEventListener('pointerup', function (e) { onHeadUp(u, e); });
      u.head.addEventListener('pointercancel', function (e) { onHeadUp(u, e); });
    }

    /* ---------- 沙箱前端发来的消息 ---------- */
    function reply(u, id, ok, value) {
      if (!u.frame || !u.frame.contentWindow) return;
      var payload = { __readerPack: 1, type: 'result', id: id, ok: !!ok };
      if (ok) { try { payload.result = value === undefined ? null : JSON.parse(JSON.stringify(value)); } catch (_) { payload.result = null; } }
      else payload.error = String(value && value.message || value || '动作失败');
      try { u.frame.contentWindow.postMessage(payload, '*'); } catch (_) { /* iframe 已经没了 */ }
    }
    function frameAction(u, id, action, input) {
      var p = u.provider, list = [], clean;
      try { list = ((p.view && p.view()) || {}).actions || []; } catch (_) { list = []; }
      var spec = list.filter(function (a) { return a && a.id === action; })[0];
      if (!spec || typeof p.act !== 'function') return reply(u, id, false, '没有这个动作：' + action);
      if (u.busy || u.confirm) return reply(u, id, false, '上一个动作还在进行');
      try { clean = JSON.parse(JSON.stringify(input == null ? {} : input)); } catch (_) { return reply(u, id, false, '输入无法传递'); }
      if (JSON.stringify(clean).length > MAX_INPUT) return reply(u, id, false, '输入过大');
      var go = function () {
        u.busy = action; schedule();
        Promise.resolve().then(function () { return p.act(action, clean); })
          .then(function (result) { reply(u, id, true, result); }, function (error) { reply(u, id, false, error); })
          .then(function () { u.busy = ''; var c = dataCache.get(p.name); if (c) c.stale = true; schedule(); });
      };
      if (spec.confirm) {
        u.confirm = { text: typeof spec.confirm === 'string' ? spec.confirm : '确定执行「' + (spec.label || action) + '」吗？', yes: go, no: function () { reply(u, id, false, '已取消'); } };
        sync();
        return;
      }
      go();
    }
    function onMessage(event) {
      var d = event && event.data;
      if (!d || d.__readerPack !== 1 || typeof d.type !== 'string') return;
      var u = null;
      units.forEach(function (x) { if (x.frame && x.frame.contentWindow === event.source) u = x; });
      if (!u) return;
      if (d.type === 'ready') { u.frameReady = true; u.frameState = ''; pushState(u); }
      else if (d.type === 'size') {
        var h = Number(d.height), max = ((uiOf(u.name) || {}).conf || {}).height || 900;
        if (isFinite(h) && u.frame) { u.frame.style.height = Math.round(clamp(h, 40, max)) + 'px'; placePanel(u); }
      } else if (d.type === 'fold') setOpen(u, false);
      else if (d.type === 'open-skill') { if (deps.open) deps.open(u.name); }
      else if (d.type === 'action') frameAction(u, d.id, String(d.action || ''), d.input);
    }

    /* ---------- 同步 ---------- */
    function tell() { listeners.forEach(function (fn) { try { fn(); } catch (_) { /* 界面自己的错 */ } }); }
    function schedule() {
      if (disposed || timer) return;
      timer = setTimeout(sync, 30);
    }
    function sync() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (disposed) return;
      var seen = new Set(), index = 0, notice = [];
      providers().forEach(function (p) {
        var vis;
        try { if (!uiOf(p.name) || uiOf(p.name).stale) loadUi(p); vis = p.visibility() || {}; }
        catch (error) { warn('显隐 ' + p.name, error); vis = {}; }
        notice.push(p.name + ':' + (vis.visible ? 1 : 0) + ':' + (vis.why || ''));
        if (!vis.visible) return;
        try {
          var u = ensureUnit(p);
          if (!u) return;
          seen.add(p.name);
          u.index = index++;
          paint(u);
        } catch (error) { warn('绘制 ' + p.name, error); }
      });
      units.forEach(function (u, name) { if (!seen.has(name)) removeUnit(u); });
      var sig = notice.join('|');
      if (sig !== lastNotice) { lastNotice = sig; tell(); }
    }
    function onWrite(event) {
      if (!event || event.mount !== 'ws' || !event.segs || event.segs.length < 2) return;
      var top = event.segs[0], name = event.segs[1], entry;
      if (top === 'skills' && (event.segs[2] === 'ui' || event.segs[2] === 'skill.json')) { entry = uiCache.get(name); if (entry) entry.stale = true; schedule(); }
      else if (top === 'skills-data') { entry = dataCache.get(name); if (entry) entry.stale = true; schedule(); }
    }
    function onResize() { units.forEach(function (u) { u.panelPos = null; }); schedule(); }

    if (kit && typeof kit.on === 'function') ['CHAT_CHANGED', 'SETTINGS_UPDATED'].forEach(function (name) {
      var s = kit.on(name, function () {
        if (name === 'CHAT_CHANGED') {
          dataCache.clear();
          units.forEach(function (u) { if (u.confirm && u.confirm.no) { try { u.confirm.no(); } catch (_) { /* ignore */ } } u.confirm = null; u.form = null; u.feedback = null; });
        }
        setTimeout(schedule, 40);
      });
      if (s) stops.push(s);
    });
    try { if (rt() && typeof rt().on === 'function') stops.push(rt().on('change', schedule)); } catch (error) { warn('订阅运行时', error); }
    try { if (deps.jobs && typeof deps.jobs.onChange === 'function') stops.push(deps.jobs.onChange(schedule)); } catch (error) { warn('订阅看板', error); }
    try { if (deps.vfs && typeof deps.vfs.onWrite === 'function') stops.push(deps.vfs.onWrite(onWrite)); } catch (error) { warn('订阅工作区', error); }
    try { host.addEventListener('resize', onResize); host.addEventListener('message', onMessage); } catch (_) { /* 没有窗口 */ }
    /* 人格这类聊天变量改了不发事件：隔一会儿对一次显隐（只在签名变化时动 DOM）。 */
    var every = typeof setInterval === 'function' ? setInterval : host.setInterval;
    poll = typeof every === 'function' ? every(function () { if (!disposed) sync(); }, 1500) : null;
    if (poll && poll.unref) poll.unref();
    schedule();

    return {
      /* 原生前端：{ name, order, folder?, shown(), setShown(on), visibility() → { visible, why }, prefs(), savePrefs(patch), look(), body(ctx)?, click(k, el, ctx)?,
         fold()?, view()?, act(id, input)?, subscribe(fn)? }。返回注销函数。 */
      register: function (p) {
        if (!p || !p.name) throw new Error('前端缺少 name');
        natives.set(p.name, p);
        var off = null;
        try { off = typeof p.subscribe === 'function' ? p.subscribe(schedule) : null; } catch (_) { off = null; }
        schedule();
        return function () {
          if (natives.get(p.name) === p) natives.delete(p.name);
          if (typeof off === 'function') { try { off(); } catch (_) { /* ignore */ } }
          var u = units.get(p.name);
          if (u && u.provider === p) removeUnit(u);
          schedule();
        };
      },
      refresh: function (_name, now) { if (now) sync(); else schedule(); },
      sync: sync,
      shown: function (name) { var p = providerOf(name); try { return !!(p && p.shown()); } catch (_) { return false; } },
      /* 这个包的悬浮球此刻是不是真的在页面上（打开了「面板显隐」、这个聊天里也该出现）。状态浮窗用它避免重复挂牌。 */
      onScreen: function (name) { return units.has(name); },
      setShown: function (name, on) {
        var p = providerOf(name);
        if (!p) throw new Error('没有这个行为包：' + name);
        p.setShown(!!on);
        if (on) { fresh[name] = Date.now() + 2800; loadUi(p); }
        sync();
        var vis = {};
        try { vis = p.visibility() || {}; } catch (_) { vis = {}; }
        tell();
        return { shown: !!on, visible: !!vis.visible, why: vis.why || '' };
      },
      why: function (name) {
        var p = providerOf(name);
        if (!p) return '';
        try { var v = p.visibility() || {}; return v.visible ? '' : v.why || ''; } catch (_) { return ''; }
      },
      visible: function (name) { return units.has(name); },
      custom: function (name) { var c = uiOf(name); return !!(c && c.html); },
      /* 前端此刻收到的数据（ReaderPack.state）；给 skill_status 与排错用。 */
      view: async function (name) {
        var p = providerOf(name);
        if (!p) return null;
        try {
          await loadUi(p);
          if (p.generic) await loadData(name);
          var value = p.view ? p.view() : null;
          return value == null ? null : JSON.parse(JSON.stringify(value));
        } catch (_) { return null; }
      },
      on: function (fn) { listeners.add(fn); return function () { listeners.delete(fn); }; },
      dispose: function () {
        disposed = true;
        clearTimeout(timer);
        if (poll != null) { try { (typeof clearInterval === 'function' ? clearInterval : host.clearInterval)(poll); } catch (_) { /* ignore */ } }
        stops.forEach(function (s) { try { if (typeof s === 'function') s(); else if (s && s.stop) s.stop(); } catch (_) { /* ignore */ } });
        stops = [];
        try { host.removeEventListener('resize', onResize); host.removeEventListener('message', onMessage); } catch (_) { /* ignore */ }
        Array.from(units.values()).forEach(removeUnit);
        if (rootEl) { try { rootEl.remove(); } catch (_) { /* ignore */ } }
        rootEl = null;
        natives.clear(); generics.clear(); listeners.clear();
      }
    };
  }

  modules.createPackDock = createPackDock;
  modules.packFrameDoc = frameDoc;
})(typeof globalThis !== 'undefined' ? globalThis : window);
