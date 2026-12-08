(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var own = Function.call.bind(Object.prototype.hasOwnProperty);
  function key(value) {
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error('属性名需要字符串或数字');
    if (['__proto__', 'constructor', 'prototype'].includes(String(value))) throw new Error('不可访问属性 ' + value);
    return String(value);
  }
  function prop(value, name) {
    var k = key(name);
    if (value == null || !own(value, k)) return undefined;
    var desc = Object.getOwnPropertyDescriptor(Object(value), k);
    if (!own(desc, 'value') || typeof desc.value === 'function') throw new Error('属性不是数据：' + k);
    return desc.value;
  }
  function string(value) {
    if (value == null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  var functions = Object.assign(Object.create(null), {
    len: function (v) { return v == null ? 0 : typeof v === 'object' ? Object.keys(v).length : String(v).length; },
    clip: function (v, n) { return string(v).slice(0, Math.max(0, n)); },
    join: function (v, sep) { return v.map(string).join(sep == null ? '' : sep); },
    split: function (v, sep) { return string(v).split(sep); },
    lines: function (v) { return string(v).split(/\r?\n/); },
    json: JSON.stringify, parse_json: JSON.parse,
    lower: function (v) { return string(v).toLowerCase(); }, upper: function (v) { return string(v).toUpperCase(); },
    trim: function (v) { return string(v).trim(); },
    replace: function (v, pattern, replacement, flags) { return string(v).replace(new RegExp(pattern, flags || 'g'), replacement); },
    match: function (v, pattern, flags) { return string(v).match(new RegExp(pattern, flags || '')) || []; },
    now: Date.now, date: function (time) { return new Date(time == null ? Date.now() : time).toISOString(); },
    floor: Math.floor, hash: function (v) { return modules.hashText(string(v)); }
  });
  var precedence = { '??': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '===': 4, '!==': 4, in: 5, '<': 5, '<=': 5, '>': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };
  function parse(source) {
    var s = String(source), i = 0, token, value;
    function fail(why) { throw new Error('表达式 ' + (i + 1) + '：' + why); }
    function advance() {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i >= s.length) { token = 'end'; return; }
      var c = s[i], m;
      if (c === '"' || c === "'") {
        i++; value = ''; token = 'literal';
        while (i < s.length && s[i] !== c) {
          var ch = s[i++];
          if (ch !== '\\') { value += ch; continue; }
          var esc = s[i++], escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
          if (esc === 'u') {
            var hex = s.slice(i, i + 4);
            if (!/^[\da-f]{4}$/i.test(hex)) fail('Unicode 转义错误');
            value += String.fromCharCode(parseInt(hex, 16)); i += 4;
          } else if (own(escapes, esc)) value += escapes[esc];
          else if (['"', "'", '\\', '/'].includes(esc)) value += esc;
          else fail('转义错误');
        }
        if (s[i++] !== c) fail('字符串未闭合');
        return;
      }
      m = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (m) { i += m[0].length; value = Number(m[0]); token = 'literal'; return; }
      m = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(s.slice(i));
      if (m) { i += m[0].length; value = m[0]; token = value === 'in' ? 'in' : 'name'; return; }
      m = /^(?:===|!==|==|!=|<=|>=|\?\?|&&|\|\||[+*%/!<>?:().,\[\]{}-])/.exec(s.slice(i));
      if (!m) fail('未知字符 ' + c);
      i += m[0].length; token = m[0];
    }
    function eat(t) { if (token !== t) fail('缺少 ' + t); advance(); }
    function atom() {
      var node, v = value;
      if (token === '!' || token === '-' || token === '+') { var op = token; advance(); return ['unary', op, atom()]; }
      if (token === '(') { advance(); node = expr(0); eat(')'); }
      else if (token === 'literal') { advance(); node = ['value', v]; }
      else if (token === 'name') {
        advance();
        node = ['true', 'false', 'null'].includes(v) ? ['value', v === 'null' ? null : v === 'true'] : ['name', key(v)];
      } else if (token === '[') {
        advance(); var items = [];
        if (token !== ']') do { items.push(expr(0)); if (token !== ',') break; advance(); } while (true);
        eat(']'); node = ['array', items];
      } else fail('缺少值');
      while (['.', '[', '('].includes(token)) {
        if (token === '.') { advance(); if (token !== 'name') fail('缺少属性名'); node = ['get', node, ['value', key(value)]]; advance(); }
        else if (token === '[') { advance(); node = ['get', node, expr(0)]; eat(']'); }
        else {
          var name = node[0] === 'name' ? node[1] : node[0] === 'get' && node[1][0] === 'name' && node[2][0] === 'value' ? node[1][1] + '.' + node[2][1] : '';
          if (!own(functions, name) && !['files.exists', 'ledger.unprocessed'].includes(name)) fail('未知函数 ' + name);
          advance(); var args = [];
          if (token !== ')') do { args.push(expr(0)); if (token !== ',') break; advance(); } while (true);
          eat(')'); node = ['call', name, args];
        }
      }
      return node;
    }
    function expr(min) {
      var left = atom();
      while (own(precedence, token) && precedence[token] >= min) {
        var op = token, rank = precedence[op]; advance(); left = ['binary', op, left, expr(rank + 1)];
      }
      if (!min && token === '?') { advance(); var yes = expr(0); eat(':'); left = ['ternary', left, yes, expr(0)]; }
      return left;
    }
    advance(); var node = expr(0);
    if (token !== 'end') fail('多余的 ' + token);
    return node;
  }
  function lift(value, next) { return value instanceof Promise ? value.then(next) : next(value); }
  function list(values, next) { return values.some(function (v) { return v instanceof Promise; }) ? Promise.all(values).then(next) : next(values); }
  function evaluate(source, ctx, api) {
    function walk(n) {
      switch (n[0]) {
        case 'name': return prop(ctx, n[1]);
        case 'value': return n[1];
        case 'array': return list(n[1].map(walk), function (v) { return v; });
        case 'get': return list([walk(n[1]), walk(n[2])], function (v) { return prop(v[0], v[1]); });
        case 'unary': return lift(walk(n[2]), function (v) { return n[1] === '!' ? !v : n[1] === '-' ? -v : +v; });
        case 'ternary': return lift(walk(n[1]), function (v) { return walk(v ? n[2] : n[3]); });
        case 'call':
          var fn = own(functions, n[1]) ? functions[n[1]] : api && own(api, n[1]) && api[n[1]];
          if (typeof fn !== 'function') throw new Error('函数不可用：' + n[1]);
          return list(n[2].map(walk), function (vs) { return fn.apply(undefined, vs); });
        case 'binary':
          return lift(walk(n[2]), function (a) {
            if (n[1] === '&&') return a && walk(n[3]);
            if (n[1] === '||') return a || walk(n[3]);
            if (n[1] === '??') return a == null ? walk(n[3]) : a;
            return lift(walk(n[3]), function (b) {
              switch (n[1]) {
                case '==': case '===': return a === b;
                case '!=': case '!==': return a !== b;
                case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b;
                case '>': return a > b; case '<': return a < b; case '>=': return a >= b; case '<=': return a <= b;
                case 'in': return Array.isArray(b) ? b.includes(a) : b != null && own(b, key(a));
              }
            });
          });
      }
    }
    return walk(parse(source));
  }
  function template(source, cb) {
    var out = [], buffer = '', i = 0;
    while (i < source.length) {
      if (source.slice(i, i + 3) === '$${') { buffer += '${'; i += 3; continue; }
      if (source.slice(i, i + 2) !== '${') { buffer += source[i++]; continue; }
      if (buffer) { out.push(buffer); buffer = ''; }
      var start = i += 2, quote = '', level = 1;
      for (; i < source.length; i++) {
        var c = source[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === '{') level++;
        else if (c === '}' && --level === 0) break;
      }
      if (level) throw new Error('模板表达式未闭合');
      out.push(cb(source.slice(start, i))); i++;
    }
    if (buffer) out.push(buffer);
    return out.length === 1 ? out[0] : list(out, function (parts) { return parts.map(string).join(''); });
  }
  function render(value, ctx, api) {
    if (typeof value === 'string') return template(value, function (s) { return evaluate(s, ctx, api); });
    if (value == null || typeof value !== 'object') return value;
    var names = Object.keys(value), out = Array.isArray(value) ? [] : Object.create(null);
    return list(names.map(function (name) { return render(prop(value, name), ctx, api); }), function (items) {
      names.forEach(function (name, i) { out[key(name)] = items[i]; }); return out;
    });
  }
  modules.skillExpr = { evaluate: evaluate, render: render, parse: parse, template: template, key: key, string: string, functions: Object.keys(functions).concat(['files.exists', 'ledger.unprocessed']) };
})(typeof globalThis !== 'undefined' ? globalThis : window);
