(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var own = Function.call.bind(Object.prototype.hasOwnProperty);
  function obj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function str(v) { return modules.skillExpr.string(v); }
  function copy(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function abort() { var e = new Error('已停止'); e.name = 'AbortError'; throw e; }
  function check(ops) { if (ops.signal && ops.signal.aborted) abort(); if (ops.check) ops.check(); }
  function log(ops,row) { if (ops.log) ops.log(row); }
  function setPath(target, path, value) {
    var keys = path.split('.').map(modules.skillExpr.key);
    keys.forEach(function (k, i) {
      if (!k) throw new Error('空路径分量');
      if (i === keys.length - 1) target[k] = value;
      else { if (!own(target,k)) target[k] = Object.create(null); if (!obj(target[k]) && !Array.isArray(target[k])) throw new Error('路径冲突 ' + k); target = target[k]; }
    });
  }
  function merge(a,b) {
    if (!obj(a) || !obj(b)) return copy(b);
    var out = Object.assign(Object.create(null),a);
    Object.keys(b).forEach(function (k) { modules.skillExpr.key(k); out[k]=merge(out[k],b[k]); }); return out;
  }
  function validateResult(v,s,p) {
    if (!s || typeof s !== 'object') return;
    var type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    var allow = [].concat(s.type || []);
    if (allow.length && !allow.includes(type) && !(Number.isInteger(v) && allow.includes('integer'))) throw new Error(p+' 类型 '+type);
    if (s.enum && !s.enum.some(function (it) { return JSON.stringify(it) === JSON.stringify(v); })) throw new Error(p+' 枚举不匹配');
    if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) throw new Error(p+' 常量不匹配');
    if (obj(v)) {
      (s.required || []).forEach(function (k) { if (!own(v,k)) throw new Error(p+'.'+k+' 缺失'); });
      Object.keys(v).forEach(function (k) {
        if (s.properties && own(s.properties,k)) validateResult(v[k],s.properties[k],p+'.'+k);
        else if (s.additionalProperties === false) throw new Error(p+'.'+k+' 多余字段');
        else if (obj(s.additionalProperties)) validateResult(v[k],s.additionalProperties,p+'.'+k);
      });
    }
    if (Array.isArray(v)) { if (v.length < s.minItems || v.length > s.maxItems) throw new Error(p+' 项数越界'); v.forEach(function(it,i){validateResult(it,s.items,p+'['+i+']');}); }
    if (typeof v === 'string' && (v.length < s.minLength || v.length > s.maxLength || (s.pattern && !new RegExp(s.pattern).test(v)))) throw new Error(p+' 文本不合约定');
    if (typeof v === 'number' && (v < s.minimum || v > s.maximum)) throw new Error(p+' 数值越界');
  }
  function parseOutput(raw,output) {
    var config = obj(output) ? output : { format:output || 'text' };
    if (config.format === 'json') {
      var v;
      try { v=JSON.parse(raw); } catch (e) { var result=modules.agentKernel.extractJson(raw); if(!result.ok) throw new Error(result.error || 'JSON 无效'); v=result.value; }
      validateResult(v,config.schema,'$'); return v;
    }
    if (config.format === 'tags') {
      var tags = Object.create(null), required = config.required || [], names = config.names || config.tags || required;
      names.forEach(function (k) {
        if (!/^[\w-]+$/.test(k)) throw new Error('无效标签 '+k);
        var open = '<'+k+'>', close = '</'+k+'>', at = raw.indexOf(open), end = raw.indexOf(close, at + open.length);
        if (at >= 0 && end < 0) throw new Error('标签未闭合 '+k);
        if (at >= 0) tags[k]=raw.slice(at+open.length,end).trim();
        if (required.includes(k) && !tags[k]) throw new Error('缺少标签 '+k);
      });
      return tags;
    }
    return raw;
  }

  function createSkillSteps(deps) {
    var agent=deps.agent, registry=deps.registry, vfs=deps.vfs, llm=deps.llm, kit=deps.kit;
    var executor = modules.createToolExecutor({vfs:vfs, journal:deps.journal, registry:registry, permissions:agent.permissions,
      settings:agent.getSettings, unbound:function(){ return false; }, check:function(chat,signal){ if ((signal && signal.aborted) || chat !== kit.chatKey()) abort(); }});
    function view() { return modules.skillTurns.createChatView(kit.rawChat(),kit.cleanText); }
    function exprFns(ctx,ops) {
      return {'files.exists':function(path){return read(path,ctx,ops).then(function(t){return t !== null;});},
        'ledger.unprocessed':function(){return modules.skillTurns.unprocessed(view(),ops.ledger || []);}};
    }
    function evalExpr(s,ctx,ops) { return typeof s === 'string' ? modules.skillExpr.evaluate(s,ctx,exprFns(ctx,ops)) : s; }
    function render(s,ctx,ops) { return modules.skillExpr.render(s,ctx,exprFns(ctx,ops)); }
    async function execute(def,args,ctx,ops,raw) {
      ops = ops || {}; check(ops);
      var access=executor.access(def,args,{}).request, owner=ctx.skill && ctx.skill.name;
      var preview=ops.dryRun && access.effect !== 'read';
      var state = {seen:Object.create(null), opts:{confirm:ops.confirm}, skill:owner, raw:raw, emit:function(){},
        run:access.scope === 'workspace' ? null : ops.journalRun, chatKey:kit.chatKey(), check:function(){check(ops);}, ownWrite:ops.ownWrite, preview:preview,
        toolCtx:{signal:ops.signal,run:access.scope === 'workspace' ? null : ops.journalRun,resultCap:agent.getSettings().resultCap,userText:'',
          callSkill:ops.call,onUsage:ops.onUsage,
          canReadRule:function(book,entry){var p='wb:/'+modules.vfsEnc(book)+(entry===undefined?'':'/'+modules.vfsEnc(entry));return agent.permissions.evaluate({effect:'read',scope:'card',tool:'read',path:p,skill:owner}).decision==='allow';}}};
      if (access.effect !== 'read') log(ops,{type:'write',tool:def.name,path:access.path,preview:!!preview});
      var res=await executor.execute(def,args,def.name,state);
      if (res.status === 'error' || res.status === 'denied') { var e=new Error(res.body); if(res.status==='denied')e.name='PermissionError';throw e; }
      return res.status === 'preview' ? {preview:true,path:access.path} : raw ? res.value : res.body;
    }
    function vfsOp(name,path,effect,ctx,ops,args,fn) {
      var parsed=vfs.parse(path);
      var scope=vfs.scope(parsed.canonical,effect === 'read' ? 'read' : 'write');
      // 只走现有权限体系：不在它之外另加「逐次确认」。危险操作默认就会问，用户开了 yolo 或 allow 规则就放行。
      var def={name:name,toolset:'core',effect:effect,scope:scope,paths:function(){return [parsed.canonical];},run:fn};
      return execute(def,Object.assign({path:parsed.canonical},args),ctx,ops,true);
    }
    function read(path,ctx,ops) { return vfsOp('read',path,'read',ctx,ops,{},function(a){return vfs.readText(a.path);}); }
    function write(path,text,ctx,ops,guard,expected) {
      return vfsOp('write',path,'write',ctx,ops,{content:str(text)},function(a,tc){
        return vfs.write(a.path,a.content,tc.run,function(){check(ops);if(guard)guard();},expected);
      });
    }
    function remove(path,ctx,ops) { return vfsOp('remove',path,'danger',ctx,ops,{},function(a,tc){return vfs.remove(a.path,tc.run,function(){check(ops);});}); }
    async function tool(name,args,ctx,ops) {
      var def=registry.find(name); if (!def) throw new Error('未知工具 '+name);
      var coerced=modules.agentProtocol.coerce(def,args || {}); if(coerced.error) throw new Error(coerced.error);
      if(name==='skill_run' && ops.dryRun) coerced.args.dryRun=true;
      // 工具自己声明的 effect / scope / confirmEach 原样交给执行器，与夜梦助手调用同一个工具时的判定一致。
      return execute(def,coerced.args,ctx,ops,false);
    }
    function marker(id,ctx,ops) {
      var m=(ops.manifest && ops.manifest.markers || ctx.skill.markers || []).find(function(x){return x.id===id;});
      if(!m)throw new Error('未知 marker '+id);
      return new RegExp(modules.skillExpr.render(m.pattern,ctx),'g');
    }
    async function collect(s,ctx,ops) {
      var v=view(), raw=kit.rawChat(), list=s.includeHidden ? raw.map(function(_,i){return i;}) : v.visible.slice();
      if (s.roles) list=list.filter(function(i){return s.roles.includes(v.role(i) || 'system');});
      if (s.skipLast>0) list=list.slice(0,-s.skipLast);
      switch(s.select || 'trigger') {
        case 'trigger': list=list.filter(function(i){return i===ctx.trigger.floor;});break;
        case 'range': list=list.filter(function(i){return i >= (s.from == null ? 0 : s.from) && i <= (s.to == null ? Infinity : s.to);});break;
        case 'unprocessed': var unprocessed=new Set(modules.skillTurns.unprocessed(v,ops.ledger || []));list=list.filter(function(i){return unprocessed.has(i);});break;
        case 'since_marker': var last=-1,match=marker(s.marker,ctx,ops);list.forEach(function(i){match.lastIndex=0;if(match.test(raw[i].mes))last=i;});list=list.filter(function(i){return i>last;});break;
      }
      var count=s.count==null && s.select==='last' ? 1 : s.count;
      if(count!=null) list=count>0?list.slice(-count):[];
      var floors=[];
      for(var i of list) {
        var body=await read('chat:/'+i,ctx,ops);
        if(body===null)continue;
        var f={floor:i,role:v.role(i)||'system',name:raw[i].name || '',text:s.clean===false?body:modules.skillTurns.stripMarkers(body,'fingerprint'),hash:v.contentHash(i)};
        if(s.clean!==false && kit.cleanText) f.text=kit.cleanText(f.text);
        if(s.clip!=null) f.text=f.text.slice(0,s.clip);
        if(s.includeSwipes) f.swipes=(raw[i].swipes || []).slice();
        floors.push(f);
      }
      return {floors:floors,text:modules.directorCore.floorsText(floors,ctx.user && ctx.user.name)};
    }
    async function parts(parts,ctx,ops) {
      var out=[];
      for(var item of parts || []) {
        var spec=obj(item)?item:{text:item}, value=await render(spec.text,ctx,ops);
        if(value==='@skill') value=modules.directorCore.skillBody(ctx.skill.body || ops.files && ops.files['SKILL.md'] || '');
        else if(typeof value==='string' && value.startsWith('@knowledge:')) {
          var kn=value.slice(11);
          value=await read('kb:/'+modules.vfsEnc(kn)+'/SKILL.md',ctx,ops);
          if(value==null) {log(ops,{type:'missing_knowledge',name:kn});if(spec.required)throw new Error('未找到知识 '+kn);continue;}
          value=modules.directorCore.skillBody(value);
        } else if(typeof value==='string' && value.startsWith('@file:')) {
          var p=value.slice(6); if(!p.startsWith('prompts/') || !modules.skillSchema.validFile(p) || !own(ops.files || {},p)) throw new Error('未找到文件 '+p);
          value=await render(ops.files[p],ctx,ops);
        }
        var text=modules.directorCore.expandUser(str(value).trim(),ctx.user && ctx.user.name);
        if(text)out.push((spec.label ? str(await render(spec.label,ctx,ops))+'\n':'')+text);
      }
      return out.join('\n\n');
    }
    async function model(s,ctx,ops) {
      var out=s.output || s.delivery || {format:'text'}, format=typeof out==='string'?out:out.format;
      var sys=await parts(s.system,ctx,ops), usr=await parts(s.user,ctx,ops);
      var kind='skill/'+ctx.skill.name+'/'+(s.model || 'main'), name=ctx.user && ctx.user.name;
      if(s.type==='agent') {
        // Agent 的收尾由同一份交付契约校验，契约正文集中走占位登记。
        sys+='\n\n'+modules.promptText('prompt.agent.contract',{data:JSON.stringify(out)},name);
      }
      if(format==='tags' || format==='json') {
        var data=format==='tags'?{tags:out.names || out.tags,required:out.required || []}:{schema:out.schema || {}};
        sys+='\n\n'+(format==='tags'?modules.promptText('prompt.contract.tags', data, name):modules.promptText('prompt.contract.json',data,name))+'\n'+JSON.stringify(data);
      }
      var info=llm.resolveTaskModel?await llm.resolveTaskModel(kind,{signal:ops.signal}):null, max=s.maxTokens||2048;
      var windowSize=info && info.contextWindow || 32768, kernel=modules.agentKernel, budget=windowSize-max-20-kernel.tokenEstimate(sys);
      if(budget<0)throw new Error('静态提示词超过模型窗口');
      var messages=[{role:'system',content:sys},{role:'user',content:kernel.clipToTokens(usr,budget,false)}];
      function request(m,tools){ log(ops,{type:'request',model:info && info.model || kind,kind:kind,prefixHash:modules.hashText(sys),tokens:m.reduce(function(n,x){return n+kernel.messageSize(x);},0),messages:copy(m),tools:copy(tools || [])}); }
      function response(raw){log(ops,{type:'reply',raw:raw});}
      if(s.type==='agent') {
        var defs=registry.tools().filter(function(def) {
          if(Array.isArray(s.tools))return s.tools.includes(def.name);
          return ['ls','read','grep','skill'].includes(def.name) || s.tools==='workspace' && ['write','edit','remove'].includes(def.name);
        }).map(function(def) {
          return Object.assign({},def,{run:function(args) {
            var access=executor.access(def,args,{}).request;
            if(!Array.isArray(s.tools) && access.effect!=='read' && access.scope!=='workspace')throw new Error('超出工具预设 '+access.scope);
            return tool(def.name,args,ctx,ops);
          }});
        });
        var answer=await (ops.ownRequest || function(fn){return fn();})(function(){return modules.runSkillAgent({llm:llm,kind:kind,messages:messages,tools:defs,maxRounds:s.maxRounds,maxTokens:max,
          timeoutMs:s.timeoutMs,contextWindow:windowSize,protocol:s.protocol,signal:ops.signal,workspace:s.workspace || [],checkpoint:ops.savedCheckpoint,
          inbox:ops.inbox,onCheckpoint:ops.checkpoint,onRequestController:ops.onRequestController,guard:function(){check(ops);},onStream:ops.onStream,onUsage:ops.onUsage,stream:s.stream,
          parseDelivery:function(raw){return parseOutput(raw,out);},onRequest:request,onReply:response,
          note:function(key,data){return modules.promptText('prompt.agent.'+key,{data:JSON.stringify(data || {})},name);}});});
        if(ops.clearCheckpoint)await ops.clearCheckpoint();
        return answer.parsed;
      }
      for(var i=0;i<=(s.retries===undefined?1:s.retries);i++) {
        check(ops);request(messages);
        var raw=str(await (ops.ownRequest || function(fn){return fn();})(function(){return llm.chatTask({kind:kind,messages:messages,maxTokens:max,timeoutMs:s.timeoutMs,retries:0,cacheMs:s.cacheMs || 0,signal:ops.signal,
          stream:s.stream,onStream:ops.onStream,onUsage:ops.onUsage,generationId:'reader-skill-'+(ops.runId || ctx.skill.name)});}));
        check(ops);response(raw);
        try{return parseOutput(raw,out);}catch(e){if(i>=(s.retries===undefined?1:s.retries))throw e;
          messages=messages.concat([{role:'assistant',content:raw},{role:'user',content:modules.promptText('prompt.retry.format',{error:e.message},name)+'\n'+e.message}]);}
      }
    }
    function anchors(s,ctx,ops) {
      var list=s.sources || (ops.anchor ? [ops.anchor] : [ctx.trigger.floor]);
      if(!Array.isArray(list))list=[list]; var v=ops.view || view();
      return list.map(function(f){return modules.skillTurns.anchorOf(v,Number(obj(f)?f.floor:f));}).filter(function(a){return a && a.floor>=0;});
    }
    var saveReply=modules.createReplySegments(kit,write);
    async function saveMark(kind,refs,extra,ctx,ops) {
      if(!refs.length || ops.dryRun)return;
      var record=Object.assign({},refs[refs.length-1],{kind:kind,anchors:refs},extra);
      var id=JSON.stringify([record.kind,record.floor,record.contentHash,record.tailHash,record.path,record.segmentId]);
      var before=ops.ledger || [];
      var next=before.filter(function(r){return JSON.stringify([r.kind,r.floor,r.contentHash,r.tailHash,r.path,r.segmentId])!==id;}).concat(record);
      if(ops.saveLedger)await ops.saveLedger(next);
      before.splice(0,before.length,...next);
    }
    async function fileStep(s,ctx,ops) {
      var path=s.path + (s.pointer?'#'+s.pointer:''), val=s.text!==undefined?s.text:s.value!==undefined?s.value:s.content;
      var mode=s.mode || 'replace', old=mode==='replace'?null:await read(path,ctx,ops), value;
      if(mode==='segment' && s.by==='reply')return saveReply(path,old,s,str(val),ctx,ops);
      if(mode==='append')value=(old || '')+str(val);
      else if(mode==='jsonl')value=(old?old.replace(/\n?$/,'\n'):'')+JSON.stringify(val)+'\n';
      else if(mode==='json_merge')value=JSON.stringify(merge(old?JSON.parse(old):{},val));
      else if(mode==='segment'){
        var refs=anchors(s,ctx,ops), id=s.segmentId || modules.hashText(JSON.stringify(refs));
        var rows=(old || '').split(/\r?\n/).filter(Boolean).map(function(x){return JSON.parse(x);});
        var segment={id:id,anchors:refs,text:str(val)}, at=rows.findIndex(function(r){return r.id===id;});
        if(at>=0)rows[at]=segment;else rows.push(segment);
        value=rows.map(function(r){return JSON.stringify(r);}).join('\n')+'\n';
      }else value=str(val);
      var result=await write(path,value,ctx,ops);
      if(mode==='segment') await saveMark('segment',refs,{path:path,segmentId:id},ctx,ops);
      return result;
    }
    async function patch(s,ctx,ops) {
      var floor=Number(s.floor===undefined?ctx.trigger.floor:s.floor), path='chat:/'+floor;
      var before=await read(path,ctx,ops); if(before===null)throw new Error('未找到楼层 '+floor);
      var previous=ops.floorSnapshot[floor];
      if(!previous)throw new Error('楼层超出运行开始时的范围 '+floor);
      function guard() {
        var m=kit.rawChat()[floor];
        if(!m || (m.swipe_id || 0)!==previous.swipe || m.mes!==previous.text)
          throw Object.assign(new Error('第 '+floor+' 楼在运行途中被改写'),{name:'StaleFloorError',floor:floor});
      }
      guard();
      var val=str(s.text!==undefined?s.text:s.value), next, op=s.op || 'append';
      if(s.type==='edit_input') {
        if(!kit.rawChat()[floor].is_user || ctx.trigger.hook!=='user_message' && ctx.trigger.on!=='user_message')throw new Error('当前没有 user_message 用户楼');
        next=val;
      } else if(op==='prepend')next=val+before;
      else if(op==='append')next=before+val;
      else if(op==='replace')next=before.replace(new RegExp(s.pattern,s.flags || 'g'),val);
      else {
        var regex=marker(s.marker,ctx,ops), found=false;
        next=before.replace(regex,function(){if(op==='remove_block'||found)return '';found=true;return val;});
        if(op==='upsert_block' && !found)next+=val;
      }
      if(before===next)return {floor:floor,changed:false};
      await write(path,next,ctx,ops,guard); if(!ops.dryRun){previous.text=next;if(ops.markOwn)ops.markOwn(floor,next);}
      return {floor:floor,changed:true,text:next};
    }
    /*
     * worldbook 去向：与导演建档共用 director-wb.js 的世界书治理（createWorldbookGovernance）。
     * 记号 extra.reader_iii_skill = { v, skill, chatKey, key }；policy：preview 落笔前进待批准 ｜ auto 照权限直接写 ｜ none / off 不写。
     * op：create（默认）｜ disable 批量停用这个 Skill 在这个聊天里建的条目（keys 只停这几条，keep 里的留着）｜ restore 把停用的重新启用。
     * templateId：用模板库的模板（触发、位置、概率等输出设置取模板的）；reply：模型按四个 <reader_*> 标签写的回复，解析出条目名、正文与关键词。
     * 写入与启停都经共享执行器（权限、待批准、改动记录与夜梦助手调用同一个工具时一致）；读书前先过读权限。
     */
    async function worldbook(s,ctx,ops) {
      var policy=s.policy || 'preview'; if(policy==='off' || policy==='none')return {skipped:true};
      var op=s.op || 'create', key=str(s.key || s.name), tag={v:1,skill:ctx.skill.name,chatKey:ctx.chat.key,key:key}, lib=modules.directorWorldbook;
      var gov=modules.createWorldbookGovernance(kit,{vfs:vfs,journal:deps.journal || null,markerKey:'reader_iii_skill',
        permit:function(){return {decision:'allow'};},
        canRead:function(book){return vfsOp('ls','wb:/'+modules.vfsEnc(book),'read',ctx,ops,{},function(){return null;});},
        rename:function(name,taken){var n=1,proposed=name;while(taken[proposed])proposed=name+' ('+(++n)+')';return proposed;},
        titles:{write:function(name){return ctx.skill.name+' · '+name;}},
        put:function(path,content,meta){
          // 条目和元信息一起确认，防止拒绝第二步时留下半个条目。
          var both={name:'worldbook',toolset:'core',effect:'write',scope:vfs.scope(path,'write'),paths:function(){return [path,path+'.meta.json'];},run:async function(args,tc){
            var guard=function(){check(ops);}; guard();
            if(await vfs.readText(path)!==null)throw new Error('世界书条目已出现 '+path);
            await vfs.write(path,content,tc.run,guard);
            try{await vfs.write(path+'.meta.json',JSON.stringify(meta),tc.run,guard);}catch(e){
              guard();await vfs.remove(path,tc.run,guard);throw e;
            }
            return {path:path};
          }};
          return execute(both,{path:path,entry:meta,content:content},ctx,ops,true);
        },
        toggle:function(item,enabled){return write('wb:/'+modules.vfsEnc(item.book)+'/'+modules.vfsEnc(item.name+'#'+item.uid)+'.meta.json',JSON.stringify({enabled:enabled}),ctx,ops);}
      });
      var preview=policy==='preview' && !ops.dryRun ? async function(path){return !!ops.confirm && ['allow','always'].includes(await ops.confirm({name:'worldbook',path:path,args:s}));} : null;
      if(op==='disable' || op==='restore') {
        var books=[].concat(s.books || s.book || s.worldbook || []).map(str).filter(Boolean);
        if(!books.length)throw new Error('世界书为空');
        var only=s.keys==null?null:[].concat(s.keys).map(str), keep=[].concat(s.keep || []).map(str);
        var rows=await gov.listMarked(books,function(mark){return mark.skill===tag.skill && mark.chatKey===tag.chatKey && (!only || only.includes(mark.key)) && !keep.includes(mark.key);});
        rows=rows.filter(function(row){return op==='disable'?row.enabled:!row.enabled;});
        if(rows.length && preview && !await preview('wb:/'+modules.vfsEnc(rows[0].book)))throw new Error('世界书操作被拒绝');
        if(op==='restore')return {restored:await gov.restore(rows,{run:ops.journalRun,strict:true})};
        var res=await gov.triage(rows,{confirmed:true,run:ops.journalRun,strict:true});
        return {changed:res.changed.length,items:res.changed,notes:res.notes};
      }
      var template=null, entry;
      if(s.templateId!=null) {
        template=gov.pickTemplate(str(s.templateId));
        if(!template)throw new Error('没有可用的条目模板 '+s.templateId);
        var kind=s.kind==='temp_event'?'temp_event':'npc';
        var parsed=s.reply!=null?lib.parseEntryReply(s.reply,s.name || key,kind)
          :{entryName:lib.sanitizeName(s.name || key),content:str(s.content===undefined?s.text:s.content),primary:[],secondary:[]};
        entry=merge(lib.fromTemplate(template,parsed,[key],'reader_iii_skill',tag),s.meta || {});
      } else {
        entry=merge(s.template || {}, s.meta || {});
        entry.name=str(s.name || key); entry.content=str(s.content===undefined?s.text:s.content);
      }
      delete entry.uid;
      entry.extra=Object.assign({},entry.extra,{reader_iii_skill:tag});
      var book=s.book || s.worldbook || template && template.output.targetWorldbook;
      if(!book || !key)throw new Error('世界书或条目标识为空');
      return gov.writeEntry({book:book,entry:entry,match:{skill:tag.skill,chatKey:tag.chatKey,key:key},confirmed:true,
        mount:s.mount===true && !ops.dryRun,run:ops.journalRun,preview:preview});
    }
    async function rewrite(s,ctx,ops) {
      var list=ops.promptChat;
      if(!Array.isArray(list))throw new Error('当前没有提示词副本');
      function at(v,d){var x=v==null?d:Math.trunc(Number(v));if(!Number.isFinite(x))throw new Error('rewrite_prompt 下标无效 '+v);return x<0?list.length+x:x;}
      var lo=s.floor===undefined?at(s.from,0):at(s.floor), hi=s.floor===undefined?at(s.to,list.length-1):at(s.floor), changed=0;
      if(s.op==='insert'){var entry={mes:str(s.text),is_user:s.role==='user',is_system:s.role==='system',name:s.name || ''};list.splice(Math.max(0,Math.min(list.length,at(s.at,list.length))),0,entry);return 1;}
      for(var i=list.length-1;i>=0;i--)if(i>=lo && i<=hi) {
        if(s.filter && !(await evalExpr(s.filter,Object.assign({},ctx,{item:list[i],floor:i}),ops)))continue;
        if(s.op==='hide')list.splice(i,1);
        else {var k=own(list[i],'mes')?'mes':'content';list[i]=Object.assign({},list[i]);list[i][k]=str(s.text);}
        changed++;
      }
      return changed;
    }
    async function step(def,ctx,ops) {
      var type=def.type, expr=modules.skillExpr, k=modules.agentKernel;
      if(type==='branch')return run(await evalExpr(def.if,ctx,ops)?def.then:def.else || [],ctx,ops);
      if(type==='each') {
        var items=typeof def.over==='string' && !def.over.includes('$'+'{') ? await evalExpr(def.over,ctx,ops):await render(def.over,ctx,ops);
        if(!Array.isArray(items))throw new Error('each.over 需要数组');
        return k.mapLimit(items.slice(0,def.limit==null?items.length:def.limit),def.concurrency || 1,function(item,index){
          var c=Object.assign({},ctx,{steps:Object.assign({},ctx.steps),index:index});
          c[expr.key(def.as || 'item')]=item;return run(def.steps,c,ops);
        });
      }
      if(type==='llm' || type==='agent')return model(def,ctx,ops);
      // 脚本正文属于作者代码，模板只应用到 JSON 输入，避免把正文数据当作程序。
      var d=Object.assign({},def); delete d.code; if(type==='script')delete d.file;
      var s=await render(d,ctx,ops), val=s.text===undefined?s.value:s.text;
      switch(type) {
        case 'collect': return collect(s,ctx,ops);
        case 'read':
          var files=await Promise.all([].concat(s.paths || s.path).map(async function(path) {
            var text=await read(path+(s.pointer?'#'+s.pointer:''),ctx,ops);if(text===null&&!s.optional)throw new Error('未找到 '+path);
            if(text!=null){if(s.head!=null)text=text.split('\n').slice(0,s.head).join('\n');if(s.tail!=null)text=s.tail?text.split('\n').slice(-s.tail).join('\n'):'';if(s.clip!=null)text=text.slice(0,s.clip);}
            return {path:path,text:text};
          }));return {files:files,text:files.map(function(f){return f.text || '';}).join('\n')};
        case 'search':
          if(s.source==='memory_search')return tool('memory_search',{query:s.pattern,limit:s.limit},ctx,ops);
          var at=s.path || 'wb:/';return vfsOp('grep',at,'read',ctx,ops,{pattern:s.pattern},function(){return vfs.grep(at,s.pattern,Object.assign({},s,{signal:ops.signal}));});
        case 'tool': return tool(s.name,s.args,ctx,ops);
        case 'script':
          var code=def.file && own(ops.files || {},def.file)?ops.files[def.file]:def.code;
          if(typeof code!=='string')throw new Error('缺少脚本 '+(def.file || ''));
          var body='const input = JSON.parse('+JSON.stringify(JSON.stringify(s.input || {}))+');\n'+code;
          if(s.target==='page')return tool('run_js',{target:'page',code:body},ctx,ops);
          return execute({name:'run_js',scope:'workspace',toolset:'core',effect:'read',run:async function(){
            var result=await modules.runSandboxedScript(deps.env, 'return JSON.stringify(await (async()=>{'+body+'\n})());', s.timeoutMs || 15000);
            return result.result==='undefined'?null:JSON.parse(result.result);
          }},{target:'sandbox'},ctx,ops,true);
        case 'call': return ops.call(s.skill,s.action || s.export || s.entry,s.input);
        case 'set':
          var m=/^(vars|state)\.(.+)$/.exec(s.path);if(!m)throw new Error('无效变量路径 '+s.path);
          if(m[1]==='vars'){setPath(ctx.vars,m[2],val);return val;}
          var next=copy(ctx.state);setPath(next,m[2],val);
          if(!ops.dryRun){await ops.writeState(next);if(s.anchored)await saveMark('state',anchors(s,ctx,ops),{path:m[2],value:val},ctx,ops);}
          ctx.state=next;return val;
        case 'confirm':
          if(ops.dryRun)return {preview:true};
          if(ops.blocking) { log(ops,{type:'release',id:s.id}); ops.release(); check(ops); }
          var answer=await ops.confirm({name:s.id,args:s.data || {},description:s.label || s.id});
          if(!['allow','always'].includes(answer))throw new Error('已拒绝 '+s.id);
          return true;
        case 'inject':
          var content=str(val);
          if(!s.allowMacros && s.sanitize!==false)content=modules.directorCore.neutralizeMacros(modules.directorCore.expandUser(content,ctx.user && ctx.user.name));
          log(ops,{type:'inject',slot:s.slot,text:content});if(!ops.dryRun)await ops.inject(s.slot,content,Object.assign({},s,{anchors:anchors(s,ctx,ops)}));return content;
        case 'write': return fileStep(s,ctx,ops);
        case 'edit_input':case 'patch_message':return patch(s,ctx,ops);
        case 'rewrite_prompt': return rewrite(s,ctx,ops);
        case 'set_var':
          if(!s.path.startsWith('var:/'))throw new Error('无效变量路径 '+s.path);
          return write(s.path+(s.pointer?'#'+s.pointer:''),str(val),ctx,ops);
        case 'worldbook':return worldbook(s,ctx,ops);
        case 'notify':log(ops,{type:'notify',text:str(val)});if(!ops.dryRun && s.target==='toast' && deps.env.host.toastr && typeof deps.env.host.toastr.info==='function')deps.env.host.toastr.info(str(val));return val;
        case 'emit':log(ops,{type:'emit',event:s.event,data:s.data});if(!ops.dryRun)await ops.emit(s.event,s.data);return s.data;
        case 'slash':return tool('slash_run',{command:s.command},ctx,ops);
        case 'mark':var refs=anchors(s,ctx,ops);for(var ref of refs)await saveMark('mark',[ref],{},ctx,ops);return refs;
        case 'reset':if(!ops.dryRun){await ops.saveLedger([]);ops.ledger.splice(0);}return [];
        case 'stop_generation':if(!ops.blocking)throw new Error('stop_generation 需要 blocking 钩子');if(!ops.dryRun)await ops.stopGeneration();return true;
      }
      throw new Error('未知步骤 '+type);
    }
    async function run(steps,ctx,ops) {
      var result;ctx.vars=ctx.vars || Object.create(null);ctx.steps=ctx.steps || Object.create(null);ctx.state=ctx.state || {};
      if(!ops.floorSnapshot && steps.length) ops.floorSnapshot=kit.rawChat().map(function(m){return m?{swipe:m.swipe_id || 0,text:m.mes}:null;});
      for(var i=0;i<steps.length;i++) {
        check(ops);var s=steps[i],id=modules.skillExpr.key(s.id);
        if(s.when!==undefined && !await evalExpr(s.when,ctx,ops))continue;
        var start=Date.now(),retries=Number((/^retry:(\d+)$/.exec(s.onError || '') || [])[1]) || 0;
        for(var attempt=0;;attempt++) {
          var ctl=typeof AbortController==='function'?new AbortController():null, timer=null, deadline=null;
          var stop=function(){if(ctl)ctl.abort();};
          if(ops.signal)ops.signal.addEventListener('abort',stop,{once:true});
          var local=Object.assign({},ops,{signal:ctl?ctl.signal:ops.signal});
          try {
            var task=step(s,ctx,local);
            if(s.timeoutMs) deadline=new Promise(function(_,reject){timer=setTimeout(function(){stop();reject(new Error('步骤超时 '+id));},s.timeoutMs);});
            result=await (deadline?Promise.race([task,deadline]):task);check(local);
            ctx.steps[id]=result;log(ops,{type:'step',id:id,elapsed:Date.now()-start,result:result});break;
          } catch(e) {
            if(e.name==='AbortError' || e.name==='StaleFloorError' || e.name==='PermissionError')throw e;
            if(attempt<retries){await new Promise(function(resolve){setTimeout(resolve,Math.min(5000,125*Math.pow(2,attempt)));});continue;}
            log(ops,{type:'error',id:id,error:e.message,elapsed:Date.now()-start});
            if(s.onError!=='skip')throw e;break;
          } finally {clearTimeout(timer);if(ops.signal)ops.signal.removeEventListener('abort',stop);}
        }
        if(i && i%32===0)await new Promise(function(resolve){setTimeout(resolve,0);});
      }
      return result;
    }
    return {run:run,read:read,write:write,remove:remove,parseOutput:parseOutput};
  }
  modules.createSkillSteps=createSkillSteps;
})(typeof globalThis !== 'undefined' ? globalThis : window);
