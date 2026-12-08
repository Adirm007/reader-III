(function (root) {
  'use strict';

  /*
   * 防剧透确认框（导演页与 Skill 页共用）。会剧透的内容（导演的草稿、简报、大纲、快照、待建档角色与后面几幕的幕名）
   * 先只留一个「查看（会剧透）」入口；点了弹这个框，用户要一字不差地输入确认句（首尾空白不算），「查看」才会亮。
   * 确认后，当前聊天在这次页面会话里一直解锁；刷新页面或换聊天就重新上锁（解锁状态只在内存里，按聊天键记）。
   * 框是一个独立的 <dialog>，用 showModal() 进浏览器顶层：在助手窗口里（它本身也是模态框）与在页面上的行为包面板上都点得到。
   */
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var PHRASE = '我确认要查看，哪怕被剧透，为我揭示吧';
  var DIALOG_ID = 'reader-iii-spoiler';

  function matches(text) { return String(text == null ? '' : text).trim() === PHRASE; }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  /* options: { theme }（readerTheme：给框挂上与助手窗口一样的主题）。 */
  function createSpoilerGate(env, kit, options) {
    var o = options || {};
    var host = env && env.host || root, doc = env && env.document || host.document;
    var unlockedChat = '', listeners = [], stops = [], pending = null;

    function chatKey() {
      try { return kit && typeof kit.chatKey === 'function' ? String(kit.chatKey() || '') : ''; } catch (_) { return ''; }
    }
    function emit() {
      var now = unlocked();
      listeners.slice().forEach(function (fn) { try { fn(now); } catch (_) { /* 界面自己的错 */ } });
    }
    /* 当前聊天解锁了没有。聊天已经换了（哪怕换回来之前没有收到事件），一律当作重新上锁。 */
    function unlocked() {
      var key = chatKey();
      if (unlockedChat && unlockedChat !== key) unlockedChat = '';
      return !!key && unlockedChat === key;
    }
    function unlock(text) {
      var key = chatKey();
      if (!key || !matches(text)) return false;
      unlockedChat = key;
      emit();
      return true;
    }
    function lock() {
      var was = !!unlockedChat;
      unlockedChat = '';
      if (pending) pending.finish(false);
      if (was) emit();
    }

    function themeName() {
      try { return o.theme && typeof o.theme.name === 'function' ? o.theme.name(env, kit) : 'cafe'; } catch (_) { return 'cafe'; }
    }

    /*
     * 弹框问一次。ask({ title, note }) → Promise<boolean>：确认了是 true（并解锁当前聊天），取消、关掉、换了聊天是 false。
     * 已经解锁时直接给 true；同时只开一个框，第二次调用拿到同一个结果。
     */
    function ask(spec) {
      if (unlocked()) return Promise.resolve(true);
      if (pending) return pending.promise;
      if (!doc || typeof doc.createElement !== 'function' || !doc.body) return Promise.resolve(false);
      var s = spec || {};
      var key = chatKey();
      if (!key) return Promise.resolve(false);
      try { if (o.theme && typeof o.theme.ensure === 'function') o.theme.ensure(doc); } catch (_) { /* 没有主题也能用 */ }
      var stale = doc.getElementById(DIALOG_ID);
      if (stale) stale.remove();
      var dialog = doc.createElement('dialog');
      dialog.id = DIALOG_ID;
      dialog.setAttribute('data-theme', themeName());
      dialog.setAttribute('aria-labelledby', 'rs-title');
      dialog.innerHTML = '<div class="rs-card" role="document"><h3 id="rs-title">' + esc(s.title || '查看会剧透的内容') + '</h3>'
        + (s.note ? '<p class="rs-note">' + esc(s.note) + '</p>' : '')
        + '<p class="rs-ask">要查看，请一字不差地输入下面这句话：</p><p class="rs-phrase">' + esc(PHRASE) + '</p>'
        + '<input class="rs-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="确认句">'
        + '<div class="rs-acts"><button type="button" class="rs-btn is-main" data-rs="ok" disabled>查看</button><button type="button" class="rs-btn" data-rs="cancel">取消</button></div></div>';
      var input = dialog.querySelector('.rs-input'), ok = dialog.querySelector('[data-rs="ok"]');
      var resolveIt = null;
      var promise = new Promise(function (resolve) { resolveIt = resolve; });
      var state = pending = {
        promise: promise,
        finish: function (yes) {
          if (pending !== state) return;
          pending = null;
          try { if (dialog.open) dialog.close(); } catch (_) { /* 已关 */ }
          dialog.remove();
          resolveIt(!!yes);
        }
      };
      function sync() { ok.disabled = !matches(input.value); }
      function confirm() {
        if (chatKey() !== key || !unlock(input.value)) { sync(); return; }
        state.finish(true);
      }
      input.addEventListener('input', sync);
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); confirm(); }
      });
      ok.addEventListener('click', confirm);
      dialog.querySelector('[data-rs="cancel"]').addEventListener('click', function () { state.finish(false); });
      /* Esc：浏览器发 cancel，自己收尾，不让它只关框不回话。 */
      dialog.addEventListener('cancel', function (event) { event.preventDefault(); state.finish(false); });
      dialog.addEventListener('close', function () { state.finish(false); });
      doc.body.appendChild(dialog);
      try { dialog.showModal(); } catch (_) { dialog.setAttribute('open', ''); }
      try { input.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
      return promise;
    }

    if (kit && typeof kit.on === 'function') {
      try { var stop = kit.on('CHAT_CHANGED', function () { lock(); }); if (stop) stops.push(stop); } catch (_) { /* 没有事件就靠 unlocked() 里比聊天键 */ }
    }

    return {
      PHRASE: PHRASE, matches: matches, unlocked: unlocked, unlock: unlock, lock: lock, ask: ask,
      onChange: function (fn) {
        listeners.push(fn);
        return function () { listeners = listeners.filter(function (item) { return item !== fn; }); };
      },
      dispose: function () {
        lock();
        listeners = [];
        stops.splice(0).forEach(function (s) { try { if (typeof s === 'function') s(); else if (s && s.stop) s.stop(); } catch (_) { /* ignore */ } });
      }
    };
  }

  modules.SPOILER_PHRASE = PHRASE;
  modules.createSpoilerGate = createSpoilerGate;
})(typeof globalThis !== 'undefined' ? globalThis : window);
