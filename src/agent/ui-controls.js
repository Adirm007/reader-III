(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};

  modules.createPanelControls = function (view, attr, numberPrefix, restored) {
    var esc = view.esc, $ = view.$;
    var kept = Object.create(null);
    function icon(name) { return view.icon ? view.icon(name) : ''; }
    function option(value, label, current) {
      return '<option value="' + esc(value) + '"' + (String(current) === String(value) ? ' selected' : '') + '>' + esc(label) + '</option>';
    }
    function numberField(key, label, value, minimum, maximum, step) {
      return '<label class="ra-num"><span>' + label + '</span><input type="number" inputmode="numeric" ' + attr + '="' + numberPrefix + key + '" value="' + esc(value) + '" min="' + minimum + '" max="' + maximum + '" step="' + (step || 1) + '"></label>';
    }
    function selectField(key, label, options, value) {
      return '<label class="ra-num"><span>' + label + '</span><select ' + attr + '="' + key + '">' + options.map(function (item) { return option(item[0], item[1], value); }).join('') + '</select></label>';
    }
    function switchField(key, checked, label, hint) {
      return '<label class="ra-check"><input type="checkbox" ' + attr + '="' + key + '"' + (checked ? ' checked' : '') + '><span class="ra-switch" aria-hidden="true"></span><span>' + label
        + (hint ? '<span class="ra-hint">' + hint + '</span>' : '') + '</span></label>';
    }
    function button(act, label, kind, disabled, extra) {
      return '<button type="button" class="ra-btn' + (kind ? ' ' + kind : '') + '" data-act="' + act + '"' + (disabled ? ' disabled' : '') + (extra || '') + '>' + label + '</button>';
    }
    function fold(id, title, body, openByDefault) {
      return '<details class="ra-fold" data-fold="' + id + '"' + (openByDefault ? ' open' : '') + '><summary>' + icon('chevron') + title + '</summary><div class="ra-fold-body">' + body + '</div></details>';
    }
    /*
     * 换掉一块的内容：折叠面板开没开照原样留着。
     * sticky 为 true 的块，内容与上一次画的一样就不动它：总导演每查一轮资料页面都会被叫来重画，
     * 草稿预览里正往下翻的位置、展开着的折叠面板不该因此被打回原样。
     */
    function replaceBlock(id, html, sticky) {
      var node = $('#' + id);
      if (!node) return null;
      if (sticky) {
        var last = kept[id];
        if (last && last.node === node && last.html === html) return node;
        kept[id] = { node: node, html: html };
      }
      var opened = {};
      if (typeof node.querySelectorAll === 'function') {
        Array.prototype.forEach.call(node.querySelectorAll('details[data-fold]'), function (item) { opened[item.getAttribute('data-fold')] = item.open; });
      }
      node.innerHTML = html;
      if (typeof node.querySelectorAll === 'function') {
        Array.prototype.forEach.call(node.querySelectorAll('details[data-fold]'), function (item) {
          var key = item.getAttribute('data-fold');
          if (opened[key] !== undefined) item.open = opened[key];
        });
      }
      if (restored) restored(node);
      return node;
    }

    return { option: option, numberField: numberField, selectField: selectField, switchField: switchField,
      fold: fold, button: button, replaceBlock: replaceBlock };
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
