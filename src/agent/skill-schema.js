(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var nameRE = /^[a-z0-9][a-z0-9-]{1,47}$/, idRE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
  var modes = { user_message: 'blocking', before_prompt: 'blocking', before_generation: 'blocking', after_reply: 'background',
    message_changed: 'background', chat_open: 'background', greeting: 'background', schedule: 'background', event: 'background', manual: 'background' };
  var types = 'collect read search llm agent script tool call branch each set confirm inject write patch_message edit_input rewrite_prompt set_var worldbook notify emit slash mark reset stop_generation'.split(' ');
  var own = Function.call.bind(Object.prototype.hasOwnProperty);
  function object(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
  function safe(k) { return !['__proto__','prototype','constructor'].includes(k); }
  function validFile(p) {
    return typeof p === 'string' && !/[\\:%#?\x00-\x1f]/.test(p) && p.split('/').every(function (part) { return part && !['.', '..'].includes(part) && safe(part); }) &&
      (p === 'skill.json' || p === 'SKILL.md' || /^prompts\/.+\.md$|^scripts\/.+\.js$|^data\/.+|^ui\/.+\.(html|css|svg|json|js|md|txt)$/.test(p));
  }
  /* 可选的前端选项 ui/ui.json（悬浮球与面板，见 ui-packs.js）。返回错误列表，路径以 ui/ui.json 开头。 */
  function validateUi(input) {
    var errors = [], c = input;
    function err(k, msg) { errors.push(problem('ui/ui.json' + (k ? '.' + k : ''), msg)); }
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch (e) { err('', String(e.message)); return errors; } }
    if (!object(c)) { err('', '需要对象'); return errors; }
    ['title', 'icon'].forEach(function (k) { if (c[k] !== undefined && typeof c[k] !== 'string') err(k, '需要字符串'); });
    if (typeof c.title === 'string' && c.title.length > 40) err('title', '不超过 40 字');
    if (typeof c.icon === 'string' && (!c.icon.trim() || Array.from(c.icon).length > 4)) err('icon', '需要 1 至 4 个字符');
    if (c.frame !== undefined && !['card', 'bare'].includes(c.frame)) err('frame', '取 card 或 bare');
    if (c.show !== undefined && typeof c.show !== 'boolean') err('show', '需要布尔值');
    if (c.accent !== undefined && !(typeof c.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.accent))) err('accent', '需要 #rrggbb');
    if (c.width !== undefined && !(Number.isInteger(c.width) && c.width >= 240 && c.width <= 560)) err('width', '需要 240 至 560 的整数');
    if (c.height !== undefined && !(Number.isInteger(c.height) && c.height >= 120 && c.height <= 900)) err('height', '需要 120 至 900 的整数');
    if (c.data !== undefined) {
      if (!Array.isArray(c.data) || c.data.length > 8) err('data', '需要不超过 8 项的数组');
      else c.data.forEach(function (path, i) { if (typeof path !== 'string' || !validFile('data/' + path)) err('data[' + i + ']', '无效路径'); });
    }
    return errors;
  }
  function problem(path, message) { return { path: path, message: message }; }
  function validate(input, expectedName) {
    var errors = [], risks = [], m;
    function err(path, msg) { errors.push(problem(path, msg)); }
    try { m = JSON.parse(typeof input === 'string' ? input : JSON.stringify(input)); }
    catch (e) { err('skill.json', String(e.message)); }
    if (!object(m)) { if (!errors.length) err('skill.json','需要对象'); return { ok:false, manifest:null, errors:errors, risks:risks }; }
    function choice(v, list, p) { if (v !== undefined && !list.includes(v)) err(p,'未知值 ' + String(v)); }
    function num(v, p, min, max) { if (v !== undefined && (!Number.isInteger(v) || v < min || v > max)) err(p,'需要 ' + min + ' 至 ' + max + ' 的整数'); }
    function text(v, p) { if (v !== undefined && typeof v !== 'string') err(p,'需要字符串'); }
    function bool(v, p) { if (v !== undefined && typeof v !== 'boolean') err(p,'需要布尔值'); }
    function array(v, p) { if (v !== undefined && !Array.isArray(v)) err(p,'需要数组'); return Array.isArray(v) ? v : []; }
    function ident(v, p) { if (typeof v !== 'string' || !idRE.test(v) || !safe(v)) err(p,'无效标识符 ' + String(v)); }
    function required(row, field, p) { if (row[field] === undefined || row[field] === '') err(p + '.' + field,'缺少值'); }
    function rows(v, p, field, fn) {
      var seen = new Set();
      array(v,p).forEach(function (row,i) {
        var at = p + '[' + i + ']';
        if (!object(row)) { err(at,'需要对象'); return; }
        if (field) { ident(row[field],at + '.' + field); if (seen.has(row[field])) err(at + '.' + field,'重复值 ' + row[field]); seen.add(row[field]); }
        fn(row,at);
      });
    }
    function expr(v,p) {
      if (v === undefined || typeof v === 'boolean') return;
      try { modules.skillExpr.parse(v); } catch (e) { err(p,e.message); }
    }
    function scan(v,p) {
      if (!v || typeof v !== 'object') return;
      Object.keys(v).forEach(function (k) { if (!safe(k)) err(p + '.' + k,'不可访问的键'); else scan(v[k],p + '.' + k); });
    }
    scan(m,'skill.json');
    if (m.schema !== 'reader-ii-skill/1') err('schema','需要 reader-ii-skill/1');
    if (typeof m.name !== 'string' || !nameRE.test(m.name) || !safe(m.name)) err('name','无效包名');
    if (expectedName && m.name !== expectedName) err('name','与目录名 ' + expectedName + ' 不一致');
    ['title','version','author','description'].forEach(function (k) { text(m[k],k); });
    if (m.defaults !== undefined && !object(m.defaults)) err('defaults','需要对象');
    m.defaults = object(m.defaults) ? m.defaults : { enabled:false };
    bool(m.defaults.enabled,'defaults.enabled'); choice(m.scope,['chat','card','global'],'scope'); m.scope = m.scope || 'chat';
    if (m.anchors !== undefined) choice(object(m.anchors) ? m.anchors.orphan : m.anchors,['drop','keep','recompute'],'anchors');
    if (m.models !== undefined && !object(m.models)) err('models','需要对象');
    m.models = object(m.models) ? m.models : {};
    Object.keys(m.models).forEach(function (k) {
      var p = 'models.' + k, v = m.models[k], seen = new Set([k]); ident(k,p);
      if (!object(v)) { err(p,'需要对象'); return; }
      var follow = v.follow;
      while (follow !== undefined && !['agent','director','director_judge','tavern','default'].includes(follow)) {
        if (!own(m.models,follow)) { err(p + '.follow','未知角色 ' + follow); break; }
        if (seen.has(follow)) { err(p + '.follow','角色循环 ' + follow); break; }
        seen.add(follow); follow = m.models[follow] && m.models[follow].follow;
      }
    });
    rows(m.settings,'settings','key',function (r,p) {
      required(r,'type',p); choice(r.type,['number','text','textarea','switch','select','path','model'],p+'.type');
      ['label','hint'].forEach(function (k) { text(r[k],p+'.'+k); }); bool(r.perChat,p+'.perChat');
      if (r.type === 'select' && !array(r.options,p+'.options').length) err(p+'.options','选项为空');
      if (r.type === 'switch') bool(r.default,p+'.default');
      if (r.type === 'number') {
        ['min','max','default'].forEach(function (k) { if (r[k] !== undefined && !Number.isFinite(r[k])) err(p+'.'+k,'需要数字'); });
        if (r.min > r.max || r.default < r.min || r.default > r.max) err(p+'.default','超出范围');
      }
    });
    rows(m.slots,'slots','key',function (r,p) { text(r.label,p+'.label'); num(r.position,p+'.position',0,7); num(r.depth,p+'.depth',0,9999); num(r.order,p+'.order',0,9999); num(r.role,p+'.role',0,2); });
    rows(m.markers,'markers','id',function (r,p) {
      if (typeof r.pattern !== 'string' || !r.pattern) err(p+'.pattern','缺少正则');
      else try { new RegExp(r.pattern); } catch (e) { err(p+'.pattern',e.message); }
      choice(r.fingerprint,['ignore','keep'],p+'.fingerprint'); choice(r.prompt,['strip','keep'],p+'.prompt');
    });
    rows(m.permissions,'permissions',null,function (r,p) {
      choice(r.effect,['read','note','write','danger','net'],p+'.effect');
      choice(r.scope,['workspace','chat','card','tavern','device','external'],p+'.scope');
      text(r.path,p+'.path'); text(r.tool,p+'.tool'); risks.push({ path:p, permission:r });
    });
    function steps(v,p) {
      if (v === undefined) err(p,'缺少步骤数组');
      rows(v,p,'id',function (r,at) {
        required(r,'type',at); choice(r.type,types,at+'.type'); expr(r.when,at+'.when');
        if (r.onError !== undefined && !/^(fail|skip|retry:\d+)$/.test(r.onError)) err(at+'.onError','无效策略');
        num(r.timeoutMs,at+'.timeoutMs',1,600000);
        var fields = { write:['path'], tool:['name'], call:['skill'], set:['path'], set_var:['path'], inject:['slot'], branch:['if'], each:['over'], emit:['event'], slash:['command'], search:['pattern'] };
        (fields[r.type] || []).forEach(function (field) { required(r,field,at); });
        if (r.type === 'read' && !r.path && !r.paths) err(at+'.path','缺少路径');
        if (r.type === 'branch') { expr(r.if,at+'.if'); steps(r.then,at+'.then'); if (r.else) steps(r.else,at+'.else'); }
        if (r.type === 'each') { steps(r.steps,at+'.steps'); if (r.as) ident(r.as,at+'.as'); num(r.concurrency,at+'.concurrency',1,1000); }
        var options = {collect:['select','trigger last range since_marker unprocessed all'], write:['mode','replace append jsonl json_merge segment'], patch_message:['op','append prepend replace upsert_block remove_block'],
          script:['target','sandbox page'], rewrite_prompt:['op','hide replace insert'], worldbook:['policy','preview auto off none']};
        if (options[r.type]) { var opt=options[r.type]; choice(r[opt[0]],opt[1].split(' '),at+'.'+opt[0]); }
        if (r.type === 'write' && (r.by !== undefined || r.catchUp !== undefined)) {
          if (r.mode !== 'segment' || r.by !== 'reply') err(at+'.by','逐条记录需要 mode=segment 和 by=reply');
          if (r.segmentId !== undefined || r.sources !== undefined) err(at+'.by','按回复定位时由宿主确定来源与记录标识');
          bool(r.catchUp,at+'.catchUp');
          if (r.catchUp && (r.text != null || r.value != null || r.content != null)) err(at+'.catchUp','补记直接使用回复正文');
        }
        if (r.type === 'script' && !r.code && !r.file) err(at+'.file','缺少代码或文件');
        if (r.file && r.type === 'script' && (!validFile(r.file) || !r.file.startsWith('scripts/'))) err(at+'.file','无效脚本路径');
        if (r.type === 'llm' || r.type === 'agent') {
          ['system','user'].forEach(function (k) { array(r[k],at+'.'+k); });
          var output = r.output || r.delivery;
          choice(object(output) ? output.format : output,['tags','json','text'],at+'.output');
          if (object(output) && output.format === 'tags') array(output.names || output.tags,at+'.output.names').forEach(function (name,i) { if (!/^[\w-]+$/.test(name)) err(at+'.output.names['+i+']','无效标签'); });
        }
        if (r.type === 'slash' || (r.type === 'script' && r.target === 'page') || r.type === 'tool' || r.type === 'agent') risks.push({ path:at, type:r.type, target:r.target || r.name || r.tools });
      });
    }
    rows(m.hooks,'hooks','id',function (r,p) {
      required(r,'on',p); choice(r.on,Object.keys(modes),p+'.on'); choice(r.mode,['background','blocking','instant'],p+'.mode'); r.mode = r.mode || modes[r.on];
      choice(r.per,['message','round'],p+'.per'); choice(r.concurrency,['skip','queue','restart'],p+'.concurrency');
      choice(r.onTimeout,['release','release_last','abort_generation'],p+'.onTimeout'); choice(r.cache,['inputs','none'],p+'.cache');
      if (r.types !== undefined) array(r.types,p+'.types').forEach(function (t,i) { text(t,p+'.types['+i+']'); });
      ['every','failLimit'].forEach(function (k) { num(r[k],p+'.'+k,1,Number.MAX_SAFE_INTEGER); });
      num(r.debounceMs,p+'.debounceMs',0,2147483647); num(r.timeoutMs,p+'.timeoutMs',1,600000);
      if (r.after !== undefined) array(r.after,p+'.after').forEach(function (id,i) { text(id,p+'.after['+i+']'); });
      ['rearm','hold'].forEach(function (k) { if (r[k] !== undefined) array(r[k],p+'.'+k).forEach(function (name,i) { text(name,p+'.'+k+'['+i+']'); }); });
      if (r.on === 'event') { if (typeof r.event !== 'string' || !r.event) err(p+'.event','缺少值'); choice(r.target,['tavern','window'],p+'.target'); }
      else if (r.event !== undefined) err(p+'.event','只用于 on=event');
      if (r.intervalMs !== undefined) { if (r.on !== 'schedule') err(p+'.intervalMs','只用于 on=schedule'); num(r.intervalMs,p+'.intervalMs',10,86400000); }
      bool(r.parallel,p+'.parallel'); choice(r.level,['major','minor'],p+'.level'); text(r.label,p+'.label');
      if (r.mode === 'instant' && !['before_generation'].includes(r.on)) err(p+'.mode','instant 只用于 before_generation');
      expr(r.when,p+'.when'); steps(r.steps,p+'.steps');
    });
    ['actions','exports'].forEach(function (k) { rows(m[k],k,'id',function (r,p) {
      text(r.label,p+'.label'); bool(r.confirm,p+'.confirm');
      if (r.input !== undefined && !object(r.input) && !Array.isArray(r.input)) err(p+'.input','需要对象或数组');
      if (k === 'exports' && r.output !== undefined && !object(r.output)) err(p+'.output','需要对象');
      steps(r.steps,p+'.steps');
    }); });
    ['hooks','actions','exports','settings','slots','markers','permissions'].forEach(function (k) { m[k] = Array.isArray(m[k]) ? m[k] : []; });
    return { ok:!errors.length, manifest:m, errors:errors, risks:risks };
  }
  function validateBundle(bundle, name) {
    if (typeof bundle === 'string') try { bundle = JSON.parse(bundle); } catch (e) { return { ok:false, errors:[problem('bundle',e.message)], risks:[] }; }
    if (!object(bundle) || bundle.format !== 'reader-ii-skill-bundle/1' || !object(bundle.files))
      return { ok:false, errors:[problem('bundle','包格式无效')], risks:[] };
    var result = validate(bundle.files['skill.json'],name); result.files = Object.create(null);
    Object.keys(bundle.files).forEach(function (k) {
      if (!validFile(k) || typeof bundle.files[k] !== 'string') result.errors.push(problem('files.' + k,'无效路径或内容'));
      else result.files[k] = bundle.files[k];
    });
    if (result.files['ui/ui.json'] !== undefined) validateUi(result.files['ui/ui.json']).forEach(function (e) { result.errors.push(e); });
    // 自定义前端在沙箱 iframe 里跑，导入别人的包时列进待审风险。
    if (result.files['ui/panel.html'] !== undefined) result.risks.push({ path:'ui/panel.html', type:'frontend', target:'sandbox' });
    result.ok = !result.errors.length; return result;
  }
  function skeleton(name,title) {
    return { format:'reader-ii-skill-bundle/1', files:{ 'SKILL.md':'---\nname: '+name+'\ndescription: ""\n---\n',
      'skill.json':JSON.stringify({schema:'reader-ii-skill/1',name:name,title:title || name,description:'',version:'1',defaults:{enabled:false},hooks:[],actions:[]},null,2) } };
  }
  modules.skillSchema = { validate:validate, validateBundle:validateBundle, validFile:validFile, validateUi:validateUi, skeleton:skeleton, hooks:Object.keys(modes), types:types };
})(typeof globalThis !== 'undefined' ? globalThis : window);
