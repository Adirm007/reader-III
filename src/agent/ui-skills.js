(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var DIRECTOR = 'volume-director';
  var SELECTION = 'reader_iii_skill_view_v1';
  var FORMAT = 'reader-ii-skill-bundle/1';
  var CARDS = [['status', '状态'], ['run', '运行'], ['flow', '流程'], ['config', '配置'], ['files', '文件'], ['data', '数据']];
  /* 切换条上的「助手技能」：夜梦助手对话时按需调取的知识（skills.js）。值不是合法的 Skill 名，不会与行为包撞名。 */
  var KB = '@assistant';
  var KIND = { user: '自定义', override: '覆盖内置', behavior: '行为包', builtin: '内置', plugin: '插件' };
  function createSkillsUi(env, api, jobs, view) {
    var $ = view.$, esc = view.esc, card = view.card, models = view.models, director = view.director;
    var selected = DIRECTOR, visible = false, creating = false, token = 0, importBundle = null;
    var dirty = {}, stops = [], arm = {}, cachedRuns = [], cachedData = {}, activeChat = '', refreshTimer = null;
    var kb = view.knowledge || null, kbEdit = null;
    var gate = view.spoiler || null;
    var c = modules.createPanelControls(view, 'data-k', '', restoreArmed);
    try { selected = env.storage.getItem(SELECTION) || DIRECTOR; } catch (_) { /* 存储可能关闭 */ }
    function button(id, label, data, kind, disabled) {
      return c.button('skill-' + id, esc(label), kind || 'is-small', disabled, data === undefined ? '' : ' data-value="' + esc(data) + '"');
    }
    function badge(label, style) { return '<span class="ra-badge' + (style ? ' ' + style : '') + '">' + esc(label) + '</span>'; }
    function copy(key) { return modules.copy(key); }
    function note(key) { return '<p class="ra-note">' + copy(key) + '</p>'; }
    function pre(data) {
      return '<pre class="rd-pre">' + esc(typeof data === 'string' ? data : JSON.stringify(data, null, 2)) + '</pre>';
    }
    function field(label, key, value, multiline) {
      return '<label class="ra-field-stack"><span>' + esc(label) + '</span>' + (multiline
        ? '<textarea data-k="' + esc(key) + '">' + esc(value) + '</textarea>' : '<input data-k="' + esc(key) + '" value="' + esc(value) + '">') + '</label>';
    }
    function value(key, scope) {
      var el = Array.from((scope || $('[data-pane="director"]')).querySelectorAll('[data-k]')).find(function (item) { return item.dataset.k === key; });
      return el ? el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value : undefined;
    }
    function say(text, bad) {
      var node = $('#rk-note');
      if (node) { node.textContent = text || ''; node.classList.toggle('is-bad', !!bad); node.parentNode.hidden = !text; }
    }
    function armKey(el) { return [selected, el.dataset.act, el.dataset.value || ''].join('/'); }
    function restoreArmed(node) {
      Array.from(node.querySelectorAll('[data-act]')).forEach(function (el) {
        if (arm[armKey(el)] > Date.now()) { el.dataset.armed = '1'; el.textContent = '再点一次'; }
      });
    }
    function armed(el) {
      var key = armKey(el);
      if (arm[key] > Date.now()) { delete arm[key]; return true; }
      var label = el.textContent;
      arm[key] = Date.now() + 3000;
      el.dataset.armed = '1'; el.textContent = '再点一次';
      setTimeout(function () {
        if (!(arm[key] <= Date.now())) return;
        delete arm[key];
        var pane = $('[data-pane="director"]');
        if (pane) Array.from(pane.querySelectorAll('[data-armed]')).filter(function (item) { return armKey(item) === key; })
          .forEach(function (item) { item.removeAttribute('data-armed'); item.textContent = label; });
      }, 3050);
      return false;
    }
    function choices() {
      return [{ name: DIRECTOR, title: '导演' }].concat(api.list().filter(function (row) { return row.name !== DIRECTOR; }));
    }
    function selector() {
      var node = $('#rk-skill-select'), rows = choices();
      if (kb) rows.splice(1, 0, { name: KB, title: '助手技能' });
      if (!creating && !rows.some(function (row) { return row.name === selected; })) selected = DIRECTOR;
      var html = rows.map(function (row) { return c.option(row.name, (row.title || row.name) + (row.error || row.errors && row.errors.length ? ' · 错误' : ''), selected); }).join('');
      if (node.innerHTML !== html) node.innerHTML = html;
      node.value = selected;
    }
    function show(name, options) {
      visible = true;
      if (name) select(name);
      else paint();
      if (options && options.section) focusSection(options.section);
      if (!stops.length) {
        stops.push(api.on('change', schedule));
        /* 解锁、重新上锁（换了聊天）：「数据」卡跟着重画。 */
        if (gate && typeof gate.onChange === 'function') stops.push(gate.onChange(function () { schedule(); }));
        if (jobs) stops.push(jobs.onChange(function (job) { if (job.owner === selected) schedule(); }));
        var d = dock();
        if (d && typeof d.on === 'function') stops.push(d.on(schedule));
        /* 知识库重新登记了某一份（助手自己写的、别处改的）：列表当场跟上；正在看、还没改过的那一份重新读。 */
        if (kb && kb.on) stops.push(kb.on(function (name) {
          if (kbEdit && kbEdit.mode === 'edit' && (!name || name === kbEdit.name)) kbEdit.stale = true;
          if (selected === KB) schedule();
        }));
      }
    }
    /* 直达某一张卡：滚到它，并短暂高亮。 */
    function focusSection(id) {
      setTimeout(function () {
        var node = $('#rk-' + id + '-card');
        if (!node) return;
        try { node.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (_) { node.scrollIntoView(); }
        node.setAttribute('data-flash', '1');
        setTimeout(function () { node.removeAttribute('data-flash'); }, 1800);
      }, 120);
    }
    function dock() { try { return view.packUi ? view.packUi() : null; } catch (_) { return null; } }
    /* 「面板显隐」：每个行为包都有一枚可开关的悬浮球（ui-packs.js）。开着却没出现时，把原因写在开关旁边。 */
    function panelRow() {
      var d = dock();
      if (!d || selected === DIRECTOR) return '';
      var on = d.shown(selected), why = on ? d.why(selected) : '';
      var hint = !on ? '打开后在屏幕边上显示一枚悬浮球，点开即是面板' : why ? '当前不显示：' + why : '悬浮球在屏幕边上，点开即是面板';
      return '<div class="ra-row">' + c.switchField('ui-panel', on, '面板显隐', esc(hint)) + (d.custom(selected) ? badge('自定义前端', 'is-ok') : '') + '</div>';
    }
    function schedule() {
      if (!visible || refreshTimer) return;
      refreshTimer = setTimeout(function () {
        refreshTimer = null;
        if (visible) paint();
      }, 60);
    }
    function hide() { visible = false; if (director) director.hide(); ++token; }
    function select(name) {
      if (creating || selected !== name) {
        selected = name; dirty = {}; arm = {}; cachedRuns = []; cachedData = {}; activeChat = ''; kbEdit = null;
        var pane = $('#rk-detail');
        if (pane) pane.innerHTML = '';
        say('');
      }
      creating = false; importBundle = null;
      try { env.storage.setItem(SELECTION, selected); } catch (_) { /* 存储可能关闭 */ }
      if (visible) paint();
    }
    function chain(steps) {
      return (steps || []).map(function (step) {
        return esc(step.label || step.id || step.type) + (step.then ? ' (' + chain(step.then) + ')' : '') + (step.else ? ' / ' + chain(step.else) : '') + (step.steps ? ' (' + chain(step.steps) + ')' : '');
      }).join(' → ');
    }
    function flow(manifest) {
      return (manifest.hooks || []).concat(manifest.actions || [], manifest.exports || []).map(function (hook) {
        return '<div class="ra-kv"><b>' + esc(hook.on || hook.id) + '</b><span>' + chain(hook.steps) + '</span></div>';
      }).join('') || note('ui.skills.empty');
    }
    /* 声明的权限按现有规则逐条判一遍：只报告现在会放行、会问还是会拒，并给「生成免问规则」入口。 */
    function permissions() {
      var rows = [];
      try { rows = api.preflight ? api.preflight(selected) : []; } catch (_) { rows = []; }
      if (!rows.length) return '';
      var label = { allow: ['放行', 'is-ok'], ask: ['询问', 'is-warn'], deny: ['拒绝', 'is-bad'] };
      return '<div class="ra-list">' + rows.map(function (row) {
        var p = row.permission || {}, l = label[row.decision] || [String(row.decision), ''];
        return '<div class="ra-kv"><b>' + esc([p.effect, p.scope].filter(Boolean).join(' · ') || '权限') + '</b><span>' + esc(p.path || p.tool || '') + ' ' + badge(l[0], l[1]) + '</span></div>';
      }).join('') + '</div>' + (rows.some(function (row) { return row.decision === 'ask'; }) ? '<div class="rd-acts">' + button('allow-rules', '生成免问规则') + '</div>' : '');
    }
    function status(pkg, s) {
      var m = pkg.manifest || {}, levels = s.levels || {}, entries = m.actions || [];
      var stalled = (s.pausedHooks || []).length > 0, halted = !!s.paused || stalled;
      return '<div class="ra-row"><b>' + esc(m.title || selected) + '</b>' + esc(m.version || '') + ' ' + badge(pkg.source || 'ws')
        + badge(pkg.error || pkg.errors && pkg.errors.length ? '错误' : s.paused ? '已暂停' : s.enabled ? '已启用' : '已关闭', s.enabled ? 'is-ok' : '') + '</div>'
        + (pkg.error ? pre(pkg.error) : '') + (m.description ? '<p class="ra-note">' + esc(m.description) + '</p>' : '')
        + (cachedRuns[0] ? '<div class="ra-kv"><b>最近运行</b><span>' + esc(runLabel(cachedRuns[0])) + '</span></div>' : '')
        + (stalled ? '<div class="ra-kv"><b>自动暂停</b><span>' + esc(s.pausedHooks.join('、')) + '</span></div>' : '')
        + panelRow()
        + '<div class="ra-row">' + c.switchField('global', !!levels.global, '全局') + c.switchField('card', levels.card == null ? !!levels.global : !!levels.card, '这张卡')
        + (levels.card == null ? '' : button('inherit-card', '卡层跟随'))
        + c.selectField('chat', '聊天', [['follow', '跟随'], ['on', '开'], ['off', '关']], levels.chat == null ? 'follow' : levels.chat ? 'on' : 'off') + '</div>'
        + '<div class="rd-acts">' + entries.map(function (item) { return button('run', item.label || item.id, item.id); }).join('')
        + button('dry', '试运行', undefined, 'is-small', !entries.length && !(m.hooks || []).length)
        + button('pause', halted ? '恢复' : '暂停', halted ? '' : '1') + '</div>' + permissions() + '<div id="rk-action-input"></div>';
    }
    function runLabel(run) {
      var at = run.startedAt || run.time || run.at;
      return [run.action || run.hook || run.id, run.status || run.state, at && new Date(at).toLocaleString()].filter(Boolean).join(' · ');
    }
    function runHtml() {
      var live = jobs ? jobs.list().filter(function (job) { return job.owner === selected && job.state === 'running'; }) : [];
      var approvals = api.approvals.list().filter(function (item) { return item.skill === selected || item.name === selected; });
      return live.map(function (job) {
        // 待批准项就列在下面：任务牌上的「批准」入口（给浮窗用的）在这一页不重复出现。
        return '<div class="rd-agent"><b>' + esc(job.title) + '</b><span>' + esc(job.stage) + ' ' + esc(job.detail) + '</span></div>'
          + (job.lines.length ? '<div class="ra-log">' + esc(job.lines.join('\n')) + '</div>' : '') + '<div class="rd-acts">'
          + (job.actions || []).filter(function (item) { return item.id !== 'approve'; }).map(function (item) { return button('job', item.label, JSON.stringify([job.id, item.id])); }).join('')
          + (job.canCancel ? button('stop', '停止', job.id) : '') + '</div>';
      }).join('') + approvals.map(function (item) {
        // 标题优先用步骤的 label / 工具自己的 describe（都是现成的控件级文字），没有才退回工具名或步骤 id。
        var detail = item.preview || item.args || '';
        var empty = !detail || typeof detail === 'object' && !Object.keys(detail).length;
        return '<div class="ra-item"><div class="ra-item-main"><b>' + esc(item.description || item.tool || item.name || item.title || '待批准') + '</b><p>' + esc(item.path || item.target || '') + '</p>'
          + (empty ? '' : pre(detail)) + '<div class="rd-acts">' + button('approve', '批准', item.id) + (item.confirmEach ? '' : button('always', '以后允许', item.id))
          + button('reject', '拒绝', item.id) + '</div></div></div>';
      }).join('') + cachedRuns.map(function (run, i) {
        return c.fold('run-' + i, esc(runLabel(run)), pre(run));
      }).join('') + (!live.length && !approvals.length && !cachedRuns.length ? note('ui.skills.empty') : '');
    }
    function options(items) {
      return (items || []).map(function (x) {
        if (Array.isArray(x)) return x;
        return x && typeof x === 'object' ? [x.value, x.label || x.value] : [x, x];
      });
    }
    function config(m, s) {
      var html = (m.settings || []).map(function (f) {
        var k = 'param.' + f.key, val = (s.settings || {})[f.key];
        if (val === undefined) val = f.default;
        var label = esc(f.label || f.key);
        var control = f.type === 'switch' ? c.switchField(esc(k), val, label) : f.type === 'number'
          ? '<label class="ra-num"><span>' + label + '</span><input type="number" data-k="' + esc(k) + '" value="' + esc(val) + '"'
            + (f.min == null ? '' : ' min="' + esc(f.min) + '"') + (f.max == null ? '' : ' max="' + esc(f.max) + '"') + ' step="any"></label>'
          : f.type === 'select' ? c.selectField(esc(k), label, options(f.options), val)
          : field(f.label || f.key, k, val, f.type === 'textarea');
        return control + (f.hint ? '<span class="ra-hint">' + esc(f.hint) + '</span>' : '');
      }).join('');
      return '<div class="ra-stack">' + html + models.skillRoles(selected, m.models || {}) + '<div class="rd-acts">'
        + button('config', '保存') + button('placement', '槽位位置') + '</div></div>';
    }
    function filesHtml(pkg) {
      var files = pkg.files || {};
      return note('ui.skills.files') + Object.keys(files).sort(function (a, b) {
        return (a === 'skill.json' ? -2 : a === 'SKILL.md' ? -1 : 0) - (b === 'skill.json' ? -2 : b === 'SKILL.md' ? -1 : 0) || a.localeCompare(b);
      }).map(function (path, i) {
        return c.fold('file-' + i, esc(path), '<div class="rd-skill-head"><code>' + esc(path) + '</code></div><textarea class="rd-editor rd-skill" data-k="file" data-path="' + esc(path) + '" spellcheck="false">' + esc(files[path]) + '</textarea>'
          + (['SKILL.md', 'skill.json'].includes(path) ? '' : button('drop-file', '移除文件', path)));
      }).join('') + '<div class="ra-row">' + field('文件路径', 'new-file', '') + button('add-file', '添加文件') + '</div>'
        + '<div class="rd-acts">' + button('save', '保存') + button('validate', '校验') + button('export', '导出') + button('import', '导入')
        + (pkg.source === 'override' || pkg.overridden ? button('restore', '恢复内置') : '') + button('delete', '删除', undefined, 'is-small is-bad')
        + '</div><div id="rk-errors" role="status"></div>';
    }
    /*
     * 「数据」卡。防剧透（ui-spoiler.js，与导演页共用一个确认框）：
     *   · 导演包（名字是 volume-director，或存储根在 ws:/director）解锁前只列文件名。
     * 解锁只对当前聊天、这次页面会话有效。
     */
    var DIRECTOR_NOTE = '导演为这一卷写好的后续大纲、简报与新角色都在这里。看过之后，故事里的意外就没有了。';
    function opened() { return !gate || gate.unlocked(); }
    function directorPackage(pkg) {
      var storage = pkg && pkg.manifest && pkg.manifest.storage, base = String(storage && storage.root || '');
      return selected === DIRECTOR || /^ws:\/director(?:\/|$)/.test(base);
    }
    function dataHtml(pkg) {
      var names = Object.keys(cachedData), html;
      if (directorPackage(pkg) && !opened()) {
        html = (names.length ? '<ul class="ra-list">' + names.map(function (path) { return '<li><code>' + esc(path) + '</code></li>'; }).join('') + '</ul>' : '')
          + '<div class="rd-locked"><p>导演的档案写着接下来要发生的事，解锁前只列文件名。</p>' + button('spoiler', '查看（会剧透）') + '</div>';
      } else html = names.map(function (path, i) { return c.fold('data-' + i, esc(path), pre(cachedData[path])); }).join('');
      return html + '<div class="rd-acts">' + button('clear', '清空聊天数据') + '</div>';
    }
    function kv(label, text) { return '<div class="ra-kv"><b>' + esc(label) + '</b><span>' + esc(text).replace(/\n/g, '<br>') + '</span></div>'; }
    var CAST_STATE = { pending: '待建档', writing: '写入中', failed: '没写成' };
    function renderDetails(pkg, s) {
      var pane = $('#rk-detail');
      if (!$('#rk-status-card')) pane.innerHTML = CARDS.map(function (item) {
        return card('rk-' + item[0] + '-card', item[1], '<div id="rk-' + item[0] + '-body"></div>');
      }).join('');
      var m = pkg.manifest || {};
      if (!dirty.action) c.replaceBlock('rk-status-body', status(pkg, s), true);
      c.replaceBlock('rk-run-body', runHtml(), true);
      var runsBody = $('#rk-run-body'), liveAgent = jobs && jobs.list().find(function (job) {
        var spec = (m.actions || []).concat(m.hooks || []).find(function (entry) { return entry.id === job.kind; });
        return job.owner === selected && job.state === 'running' && spec && hasAgent(spec.steps);
      });
      var inbox = $('#rk-inbox');
      if (liveAgent && (!inbox || inbox.dataset.job !== liveAgent.id)) {
        if (inbox) inbox.remove();
        runsBody.insertAdjacentHTML('afterend', '<div id="rk-inbox" data-job="' + esc(liveAgent.id) + '">' + field('插话', 'inbox', '', true) + button('feedback', '发送', liveAgent.id) + '</div>');
      } else if (!liveAgent && inbox) inbox.remove();
      c.replaceBlock('rk-flow-body', flow(m), true);
      if (!dirty.config) c.replaceBlock('rk-config-body', config(m, s), true);
      if (!dirty.files) c.replaceBlock('rk-files-body', filesHtml(pkg), true);
      c.replaceBlock('rk-data-body', dataHtml(pkg), true);
    }
    function hasAgent(steps) {
      return (steps || []).some(function (s) { return s.type === 'agent' || hasAgent(s.steps) || hasAgent(s.then) || hasAgent(s.else); });
    }
    function paint() {
      if (!visible || !$('#rk-detail')) return;
      selector();
      var isDirector = !creating && selected === DIRECTOR;
      $('#rk-director').hidden = !isDirector;
      $('#rk-detail').hidden = isDirector;
      var oldBar = $('[data-pane="director"] .rd-bar');
      if (!isDirector && oldBar) oldBar.hidden = true;
      if (isDirector) {
        if (director) director.show();
      } else {
        if (director) director.hide();
        if (creating) { if (!$('#rk-new-card')) newForm(); return; }
        if (selected === KB) { if (kb) paintKb(); view.syncFloat(); return; }
        var pkg = api.get(selected), s = api.status(selected) || {};
        if (!pkg) return;
        var chat = view.chatKey();
        if (activeChat !== chat) { activeChat = chat; cachedRuns = []; cachedData = {}; dirty.config = false; }
        renderDetails(pkg, s);
        var serial = ++token;
        Promise.all([api.runs(selected), api.data(selected)]).then(function (parts) {
          if (serial !== token || !visible || creating || selected === DIRECTOR) return;
          cachedRuns = parts[0] || []; cachedData = parts[1] || {};
          renderDetails(api.get(selected) || pkg, api.status(selected) || s);
        }).catch(function (e) { if (serial === token) say(String(e.message || e), true); });
      }
      view.syncFloat();
    }
    function newForm() {
      var starts = [['', '空白骨架']].concat(choices().map(function (x) { return [x.name, '复制 · ' + (x.title || x.name)]; }));
      $('#rk-detail').innerHTML = card('rk-new-card', '新建 Skill', note('ui.skills.new') + '<div class="ra-stack">' + field('名称', 'name', '')
        + field('标题', 'title', '') + c.selectField('base', '起点', starts, '') + '<div id="rk-import-review"></div><div class="rd-acts">'
        + button('create', '创建', undefined, 'is-small is-main') + button('import', '导入文件') + button('cancel', '取消') + '</div></div>');
    }
    /* 导入的是行为包（带 skill.json）：进「新建 Skill」，先看权限与高危步骤再创建。 */
    function reviewImport(bundle) {
      var review = api.validate(bundle);
      errors(review);
      creating = true; importBundle = bundle; ++token; paint(); newForm();
      $('[data-k="name"]').value = review.manifest.name;
      $('[data-k="title"]').value = review.manifest.title || '';
      $('#rk-import-review').innerHTML = '<div class="ra-kv"><b>权限</b>' + pre(review.manifest.permissions || []) + '</div><div class="ra-kv"><b>高危步骤</b>' + pre(review.risks || []) + '</div>';
    }
    /* ---------- 助手技能：夜梦助手对话时按需调取的知识 ---------- */
    function refRows(refs) {
      return refs.map(function (ref) {
        return '<div class="rd-skill-head"><code>' + esc(ref.path) + '</code>' + (ref.from ? '<span>' + esc(ref.from) + '</span>' : '') + '</div>';
      }).join('');
    }
    function kbRow(row) {
      var acts = row.kind === 'behavior' ? button('kb-open', '打开', row.name)
        : (row.kind === 'plugin' ? '' : button('kb-edit', '编辑', row.name)) + button('kb-export', '导出', row.name)
          + (row.kind === 'override' ? button('kb-delete', '恢复内置', row.name) : row.kind === 'user' ? button('kb-delete', '删除', row.name, 'is-small is-bad') : '');
      return '<div class="ra-item" data-kb="' + esc(row.name) + '"><div class="ra-item-main"><b>' + esc(row.name) + '</b> ' + badge(KIND[row.kind] || row.kind)
        + '<p class="ra-note">' + esc(row.summary) + '</p>'
        + (row.refs.length ? c.fold('kb-refs-' + row.name, '参考文件 · ' + row.refs.length, refRows(row.refs)) : '') + '</div>'
        + '<div class="ra-row">' + c.switchField('kb-on:' + esc(row.name), row.enabled, '启用') + acts + '</div></div>';
    }
    function kbEditor() {
      if (!kbEdit || !kbEdit.data) return '';
      var d = kbEdit.data, editing = kbEdit.mode === 'edit';
      var pending = Object.keys(kbEdit.files || {}).sort().map(function (path) { return { path: path, from: '' }; });
      var refs = editing ? d.refs : pending;
      return card('rk-kb-edit-card', editing ? '编辑 · ' + esc(d.name) : '新建助手技能', note(kbEdit.mode === 'import' ? 'ui.skills.assistant-import' : 'ui.skills.assistant-edit')
        + (editing ? '<div class="rd-skill-head"><code>' + esc('ws:/skills/' + d.name + '/SKILL.md') + '</code>' + badge(KIND[d.kind] || d.kind) + '</div>' : '')
        + '<div class="ra-stack">' + (editing ? '' : field('名称', 'kb-name', d.name)) + field('一句话说明', 'kb-description', d.description)
        + '<label class="ra-field-stack"><span>正文</span><textarea class="rd-editor rd-skill" data-k="kb-body" spellcheck="false">' + esc(d.body) + '</textarea></label>'
        + (refs.length ? c.fold('kb-edit-refs', '参考文件 · ' + refs.length, refRows(refs)) : '')
        + '<div class="rd-acts">' + button('kb-save', '保存', undefined, 'is-small is-main') + button('kb-cancel', '取消') + '</div></div>');
    }
    function paintKb() {
      if (!$('#rk-kb-card')) {
        $('#rk-detail').innerHTML = '<div id="rk-kb-edit"></div>' + card('rk-kb-card', '助手技能', note('ui.skills.assistant')
          + '<div id="rk-kb-list"></div><div class="rd-acts">' + button('kb-import', '导入') + '</div>');
      }
      c.replaceBlock('rk-kb-list', kb.list().map(kbRow).join(''), true);
      if (kbEdit && kbEdit.stale && !dirty.kb) { kbEdit.stale = false; kbLoad(kbEdit.name, true); }
      if (!dirty.kb) kbRender(false);
    }
    /* 编辑块：重画时内容没变就不动它（焦点、光标留着）；force 是用户自己点的打开 / 取消，先清空再画，丢掉没保存的字。 */
    function kbRender(force) {
      if (force) c.replaceBlock('rk-kb-edit', '', true);
      c.replaceBlock('rk-kb-edit', kbEditor(), true);
    }
    /* 打开编辑：读这一份的原文。quiet 是热重载时的重读，读不到（被删了）就收起编辑块。 */
    function kbLoad(name, quiet) {
      var serial = ++token;
      return kb.detail(name).then(function (data) {
        if (serial !== token || selected !== KB || quiet && dirty.kb) return;
        kbEdit = { mode: 'edit', name: name, data: data };
        dirty.kb = false;
        kbRender(!quiet);
        if (!quiet) kbFocus();
      }, function (e) {
        if (serial !== token) return;
        if (quiet) { kbEdit = null; dirty.kb = false; kbRender(true); }
        say(String(e.message || e), true);
      });
    }
    function kbFocus() {
      var scroll = $('#rk-detail'), box = $('#rk-kb-edit-card [data-k="kb-name"]') || $('#rk-kb-edit-card [data-k="kb-body"]');
      if (scroll) scroll.scrollTop = 0;
      if (box) box.focus();
    }
    function kbOpen(state) {
      kbEdit = state; dirty.kb = false; say('');
      kbRender(true);
      kbFocus();
    }
    async function kbAct(action, el) {
      var id = el.dataset.value, scope = $('#rk-kb-edit-card');
      if (!kb) return;
      if (action === 'skill-kb-new') { kbOpen({ mode: 'new', name: '', data: { name: '', description: '', body: '', refs: [] } }); return; }
      if (action === 'skill-kb-cancel') { kbOpen(null); return; }
      if (action === 'skill-kb-edit') { await kbLoad(id); return; }
      if (action === 'skill-kb-open') { select(id); return; }
      if (action === 'skill-kb-export') { view.download(id + '.skill.json', JSON.stringify(await kb.exportBundle(id), null, 2)); return; }
      if (action === 'skill-kb-delete') {
        if (!armed(el)) return;
        await kb.remove(id);
        if (kbEdit && kbEdit.name === id) kbOpen(null);
      } else if (action === 'skill-kb-import') {
        var raw = await view.pickFile('.json,.md,application/json,text/markdown');
        if (!raw) return;
        var bundle;
        try { bundle = JSON.parse(raw); } catch (_) { bundle = { format: kb.format, files: { 'SKILL.md': raw } }; }
        if (bundle && bundle.files && typeof bundle.files === 'object' && typeof bundle.files['skill.json'] === 'string') { reviewImport(bundle); return; }
        var check = kb.checkBundle(bundle);
        if (!check.ok) throw new Error(check.errors.join('\n'));
        var extra = Object.assign({}, check.files);
        delete extra['SKILL.md'];
        kbOpen({ mode: 'import', name: check.name, original: check.files['SKILL.md'], files: extra,
          data: { name: check.name, description: check.description, body: check.body, refs: [] } });
        return;
      } else if (action === 'skill-kb-save') {
        if (!kbEdit || !scope) return;
        var name = kbEdit.mode === 'edit' ? kbEdit.name : String(value('kb-name', scope) || '').trim();
        if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(name)) throw new Error('name：格式无效');
        var taken = kbEdit.mode === 'edit' ? null : kb.list().filter(function (row) { return row.name === name; })[0];
        if (taken && taken.kind === 'behavior') throw new Error('已有同名行为包：' + name);
        if (taken && !armed(el)) return;
        await kb.save(name, { description: value('kb-description', scope), body: value('kb-body', scope) },
          kbEdit.mode === 'import' ? { files: kbEdit.files, original: kbEdit.original, replace: true } : {});
        kbOpen(null);
      }
      say('已完成'); paint();
    }
    function formFiles() {
      var files = Object.create(null);
      Array.from($('#rk-files-body').querySelectorAll('[data-k="file"]')).forEach(function (el) { files[el.dataset.path] = el.value; });
      return { format: FORMAT, files: files };
    }
    function errors(report) {
      if (!report.ok) throw new Error((report.errors || []).map(function (e) {
        return typeof e === 'string' ? e : e.path + ' ' + e.message;
      }).join('\n') || '校验失败');
    }
    function change(target) {
      if (target.id === 'rk-skill-select') { select(target.value); return true; }
      if (!target.closest('[data-pane="director"],#ra-skills-card') || !target.closest('#rk-detail,#ra-skills-card')) return false;
      var k = target.dataset.k;
      try {
        if (kb && k && k.indexOf('kb-on:') === 0) { kb.setEnabled(k.slice(6), target.checked); schedule(); }
        else if (k === 'ui-panel') {
          var d = dock();
          if (d) {
            var r = d.setShown(selected, target.checked);
            say(!r.shown ? '已关闭面板。' : r.visible ? '已打开：关掉助手窗口后，屏幕边上的悬浮球点开即是面板。' : '已打开，但当前聊天不显示：' + (r.why || '条件还不满足'), r.shown && !r.visible);
          }
          schedule();
        }
        else if (k === 'global' || k === 'card' || k === 'chat') {
          var v = k === 'chat' ? target.value === 'follow' ? null : target.value === 'on' : target.checked;
          Promise.resolve(api.enable(selected, k, v)).then(schedule).catch(function (e) { say(e.message, true); schedule(); });
        } else if (target.closest('[data-editor]')) { models.change(target); dirty.config = true; }
        else input(target);
      } catch (e) { say(e.message, true); }
      return true;
    }
    function input(target) {
      if (!target.closest('#rk-detail')) return false;
      if (target.closest('#rk-config-card')) dirty.config = true;
      if (target.closest('#rk-files-card')) dirty.files = true;
      if (target.closest('#rk-kb-edit-card')) dirty.kb = true;
      return true;
    }
    function getAction(id) {
      var m = api.get(selected).manifest;
      return (m.actions || []).concat(m.hooks || []).find(function (x) { return x.id === id; });
    }
    function launch(id, dry, input) {
      api.run(selected, id, input || {}, { dryRun: dry }).then(function () { schedule(); }, function (e) { say(e.message, true); schedule(); });
    }
    function actionForm(id, dry) {
      var m = api.get(selected).manifest;
      var choices = (m.actions || []).concat(m.hooks || []);
      var item = getAction(id) || choices[0];
      if (!item) throw new Error('没有钩子或动作');
      if (!dry && !item.input && !item.confirm) { launch(item.id, false); return; }
      dirty.action = true;
      $('#rk-action-input').innerHTML = '<div class="ra-stack">'
        + (dry ? c.selectField('target', '试运行', choices.map(function (x) { return [x.id, x.label || x.id]; }), item.id) : '')
        + field('参数 JSON', 'args', '{}', true) + '<div class="rd-acts">' + button(dry ? 'dry-submit' : 'run-submit', '执行', item.id)
        + button('run-cancel', '取消') + '</div></div>';
    }
    function resetAction() { dirty.action = false; $('#rk-action-input').innerHTML = ''; }
    async function act(action, el) {
      var id = el.dataset.value, m, bundle, name, scope;
      if (action === 'skill-settings') {
        scope = $('#ra-skills-card');
        if (scope.querySelector(':invalid')) { scope.querySelector(':invalid').reportValidity(); return; }
        await api.saveSettings({ paused: value('paused', scope), concurrency: value('concurrency', scope), timeoutMs: value('timeoutMs', scope), floatMode: value('floatMode', scope) });
        view.syncFloat(); view.toast('已保存'); return;
      }
      if (action.indexOf('skill-kb-') === 0) { await kbAct(action, el); return; }
      if (action === 'skill-new' && selected === KB && !creating && kb) { await kbAct('skill-kb-new', el); return; }
      if (action === 'skill-new') { creating = true; importBundle = null; ++token; paint(); newForm(); say(''); return; }
      if (action === 'skill-cancel') { select(selected); return; }
      if (action === 'skill-import') {
        var raw = await view.pickFile();
        if (!raw) return;
        reviewImport(JSON.parse(raw));
        return;
      }
      if (action === 'skill-create') {
        name = value('name').trim();
        var title = value('title').trim() || name, base = value('base');
        if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(name)) throw new Error('name：格式无效');
        if (api.get(name) && !armed(el)) return;
        if (importBundle || base) {
          bundle = importBundle || await api.export(base);
          m = JSON.parse(bundle.files['skill.json']); m.name = name; m.title = title; m.defaults = Object.assign({}, m.defaults, { enabled: false });
          bundle = { format: FORMAT, files: Object.assign({}, bundle.files, { 'skill.json': JSON.stringify(m, null, 2),
            'SKILL.md': String(bundle.files['SKILL.md'] || '').replace(/^(---\r?\n(?:[\s\S]*?\n)?)name:[^\n]*/i, function (all, before) { return before + 'name: ' + name; }) }) };
        } else {
          bundle = modules.skillSchema.skeleton(name, title);
        }
        errors(api.validate(bundle, name)); await api.install(bundle, { name: name, overwrite: !!api.get(name) }); select(name); return;
      }
      if (action === 'skill-spoiler') {
        if (gate && await gate.ask({ title: '查看会剧透的内容', note: DIRECTOR_NOTE })) paint();
        return;
      }
      if (action === 'skill-delete' || action === 'skill-restore' || action === 'skill-clear') {
        if (!armed(el)) return;
        if (action === 'skill-clear') await api.clearData(selected);
        else { await api.remove(selected); select(action === 'skill-restore' ? selected : DIRECTOR); }
      } else if (action === 'skill-pause') await api.pause(selected, !!id);
      else if (action === 'skill-inherit-card') await api.enable(selected, 'card', null);
      else if (action === 'skill-allow-rules') api.allowDeclared(selected);
      else if (action === 'skill-placement') { view.placement(); return; }
      else if (action === 'skill-model-fetch') { await models.fetchSkillModels(el); return; }
      else if (action === 'skill-run' || action === 'skill-dry') { actionForm(id, action === 'skill-dry'); return; }
      else if (action === 'skill-run-cancel') { resetAction(); return; }
      else if (action === 'skill-run-submit' || action === 'skill-dry-submit') {
        var isDry = action === 'skill-dry-submit', target = isDry ? value('target') : id, args = JSON.parse(value('args') || '{}');
        resetAction(); launch(target, isDry, args); return;
      } else if (action === 'skill-feedback') {
        var text = value('inbox');
        if (text && api.feedback(id, text)) $('#rk-inbox textarea').value = '';
      } else if (action === 'skill-job') { var a = JSON.parse(id); jobs.act(a[0], a[1]); }
      else if (action === 'skill-stop') jobs.cancel(id);
      else if (action === 'skill-approve' || action === 'skill-always') await api.approvals.approve(id, action === 'skill-always');
      else if (action === 'skill-reject') await api.approvals.reject(id);
      else if (action === 'skill-save' || action === 'skill-validate') {
        bundle = formFiles(); errors(api.validate(bundle, selected));
        if (action === 'skill-save') { await api.install(bundle, { name: selected, overwrite: true, editing: true }); dirty.files = false; }
        $('#rk-errors').textContent = action === 'skill-save' ? '已保存' : '校验通过';
      } else if (action === 'skill-drop-file') {
        if (!armed(el)) return;
        el.closest('details').remove(); dirty.files = true; return;
      } else if (action === 'skill-add-file') {
        var path = value('new-file').trim();
        if (!/^(?:prompts\/.+\.md|scripts\/.+\.js|data\/.+)$/.test(path) || path.split('/').some(function (part) { return !part || part === '.' || part === '..'; })) throw new Error('文件路径无效：' + path);
        var editing = formFiles();
        if (Object.prototype.hasOwnProperty.call(editing.files, path)) throw new Error('文件已存在：' + path);
        editing.files[path] = ''; dirty.files = true;
        c.replaceBlock('rk-files-body', filesHtml(Object.assign({}, api.get(selected), { files: editing.files })), false);
        var node = Array.from($('#rk-files-body').querySelectorAll('[data-path]')).find(function (item) { return item.dataset.path === path; });
        node.closest('details').open = true; node.focus(); return;
      } else if (action === 'skill-config') {
        scope = $('#rk-config-body');
        if (scope.querySelector(':invalid')) { scope.querySelector(':invalid').reportValidity(); return; }
        var local = {}, shared = {};
        (api.get(selected).manifest.settings || []).forEach(function (f) { (f.perChat ? local : shared)[f.key] = value('param.' + f.key, scope); });
        Array.from(scope.querySelectorAll('[data-editor]')).forEach(models.saveSkillRole);
        if (Object.keys(shared).length) await api.configure(selected, shared);
        if (Object.keys(local).length) await api.configure(selected, local, { perChat: true });
        dirty.config = false;
      } else if (action === 'skill-export') {
        bundle = await api.export(selected); view.download(selected + '.skill.json', JSON.stringify(bundle, null, 2)); return;
      }
      say('已完成'); paint();
    }
    function action(name, el) {
      act(name, el).catch(function (e) {
        var error = String(e.message || e);
        if (el.closest('#ra-skills-card')) view.toast(error, true);
        else {
          if (el.closest('#rk-files-card') && $('#rk-errors')) $('#rk-errors').textContent = error;
          say(error, true);
        }
      });
    }
    function settingsCard() {
      var s = api.getSettings();
      return card('ra-skills-card', 'Skill 运行', '<div class="ra-stack">'
        + c.switchField('paused', s.paused, '全局暂停') + '<div class="ra-row">'
        + c.numberField('concurrency', '后台并发', s.concurrency, 1, 100) + c.numberField('timeoutMs', '阻塞毫秒', s.timeoutMs, 1, 600000)
        + c.selectField('floatMode', '浮窗', [['all', '全部'], ['major', '主要']], s.floatMode)
        + '</div><div class="rd-acts">' + button('settings', '保存') + '</div></div>', '单独保存');
    }
    return { show: show, hide: hide, select: select, action: action, input: input, change: change, settingsCard: settingsCard,
      owner: function () { return creating || selected === KB ? '' : selected === DIRECTOR ? 'director' : selected; },
      dispose: function () { hide(); if (refreshTimer) clearTimeout(refreshTimer); stops.forEach(function (stop) { if (stop) stop(); }); } };
  }
  modules.createSkillsUi = createSkillsUi;
})(typeof globalThis !== 'undefined' ? globalThis : window);
