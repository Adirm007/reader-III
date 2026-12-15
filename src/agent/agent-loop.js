(function (root) {
  'use strict';
  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};
  var protocol = modules.agentProtocol;
  function str(value) { return value == null ? '' : String(value); }

  // 一次请求要么恢复重试，要么交付，要么把整组调用与结果一起写入断点。
  async function drive(adapter) {
    for (;;) {
      await adapter.prepare();
      var turn = await adapter.request();
      if (!turn) continue;
      var result = await adapter.accept(turn);
      if (result) return result.value;
      if (result === false) await adapter.tools(turn);
    }
  }

  async function request(llm, mode, reqMessages, tools, forced, common) {
    if (mode === 'native') {
      var reply = await llm.chatTaskTools(Object.assign({ messages: reqMessages, tools: tools.map(protocol.toolSchema), toolChoice: forced ? 'none' : 'auto' }, common));
      var calls = (reply.toolCalls || []).map(function (item) {
        var parsed = protocol.nativeArgs(item.arguments);
        return { id: item.id, name: item.name, args: parsed.args || {}, malformed: parsed.error || '' };
      });
      if (calls.length) return { style: 'native', text: str(reply.text), prose: str(reply.text).trim(), calls: calls, truncated: false, message: reply.message, reasoning: str(reply.reasoning) };
      var fallbackParsed = protocol.parse(str(reply.text));
      return { style: 'text', text: str(reply.text), prose: fallbackParsed.prose, calls: fallbackParsed.calls, truncated: fallbackParsed.truncated, reasoning: str(reply.reasoning) };
    }
    var raw = str(await llm.chatTask(Object.assign({ messages: plainMessages(reqMessages) }, common)));
    /* 文本协议下模型可能在工具块之后自己编出 <action_result>（文本补全通道尤其常见）：从那里截断，只认它自己发出的调用。 */
    var fake = raw.search(/<(?:action_result|tool_result|tool_response)\b/i);
    if (fake > 0) raw = raw.slice(0, fake).trimEnd();
    var parsedText = protocol.parse(raw);
    return { style: 'text', text: raw, prose: parsedText.prose, calls: parsedText.calls, truncated: parsedText.truncated, reasoning: '' };
  }

  function flattenForText(messages) {
    var output = [];
    messages.forEach(function (msg) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        var blocks = msg.tool_calls.map(function (call) {
          var parsed = protocol.nativeArgs(call.function && call.function.arguments);
          return protocol.callBlock(call.function && call.function.name || '?', parsed.args || {});
        });
        output.push({ role: 'assistant', content: (msg.content ? msg.content + '\n' : '') + blocks.join('\n') });
      } else if (msg.role === 'tool') {
        var block = protocol.resultBlock(msg.toolName || 'tool', msg.toolStatus || 'ok', msg.content);
        var last = output[output.length - 1];
        if (last && last.role === 'user' && last.toolResult) last.content += '\n' + block;
        else output.push({ role: 'user', content: block, toolResult: true });
      } else if (msg.role === 'user') {
        var prev = output[output.length - 1];
        if (prev && prev.role === 'user') {
          prev.content = str(prev.content) + '\n\n---\n\n' + str(msg.content);
          if (msg.userNote) prev.userNote = true;
        } else {
          output.push(Object.assign({}, msg));
        }
      } else {
        output.push(Object.assign({}, msg));
      }
    });
    return output;
  }

  function plainMessages(messages) {
    return messages.map(function (msg) { return { role: msg.role === 'tool' ? 'user' : msg.role, content: str(msg.content) }; });
  }

  function cleanTraceMessage(msg) {
    var out = { role: msg.role, content: str(msg.content) };
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      out.tool_calls = modules.clone(msg.tool_calls);
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) out.reasoning_content = msg.reasoning_content;
    } else if (msg.role === 'tool') {
      out.tool_call_id = str(msg.tool_call_id);
      out.toolResult = true;
      if (msg.toolName) out.toolName = str(msg.toolName);
      if (msg.toolStatus) out.toolStatus = str(msg.toolStatus);
    } else if (msg.toolResult) {
      out.toolResult = true;
    }
    if (msg.userNote) out.userNote = true;
    if (msg.compressed) out.compressed = true;
    return out;
  }

  /*
   * 断点消息序列合法性清洗：
   * - 剔除 system（始终由 runDirectorAgent 按当前 Skill/偏好/协议动态组装在 [0]）。
   * - 丢弃任何未闭合的 assistant(tool_calls)（缺少全部对应 tool 回复）或孤立的 role: 'tool'。
   */
  function sanitizeCheckpointMessages(list) {
    var src = (Array.isArray(list) ? list : []).filter(function (item) {
      return modules.isObject(item) && ['user', 'assistant', 'tool'].indexOf(item.role) >= 0;
    });
    var out = [];
    for (var i = 0; i < src.length; i += 1) {
      var cur = src[i];
      if (cur.role === 'tool') continue; /* 孤立 tool 消息直接跳过 */
      if (cur.role === 'assistant' && Array.isArray(cur.tool_calls) && cur.tool_calls.length) {
        var needIds = cur.tool_calls.map(function (tc) { return str(tc && tc.id); }).filter(Boolean);
        var replies = [];
        var j = i + 1;
        while (j < src.length && src[j].role === 'tool') {
          replies.push(src[j]);
          j += 1;
        }
        var got = Object.create(null);
        replies.forEach(function (r) { if (r.tool_call_id) got[str(r.tool_call_id)] = true; });
        var complete = needIds.length > 0 && needIds.every(function (id) { return got[id]; });
        if (complete) {
          out.push(cleanTraceMessage(cur));
          replies.forEach(function (r) { out.push(cleanTraceMessage(r)); });
        }
        i = j - 1;
        continue;
      }
      out.push(cleanTraceMessage(cur));
    }
    return out;
  }

  /*
   * 统一消息序列规范化（加载断点、插话、发送请求前共用）：
   * - 去除孤立 tool 与未闭合 tool_calls；
   * - 合并因清理或异常产生的相邻 user 消息及相邻普通 assistant 消息；
   * - 保证普通 assistant 消息非空；
   * - 文本模式下自动扁平化并消除 tool → user 相邻冲突。
   */
  function normalizeConversationMessages(list, mode, emptyReply) {
    var cleaned = sanitizeCheckpointMessages(list);
    if (mode === 'text') cleaned = flattenForText(cleaned);
    var merged = [];
    for (var i = 0; i < cleaned.length; i += 1) {
      var cur = cleanTraceMessage(cleaned[i]);
      var hasCalls = cur.role === 'assistant' && Array.isArray(cur.tool_calls) && cur.tool_calls.length > 0;
      if (cur.role === 'assistant' && !hasCalls && !cur.content.trim()) {
        cur.content = emptyReply;
      }
      var prev = merged[merged.length - 1];
      if (cur.role === 'user' && prev && prev.role === 'user') {
        prev.content = str(prev.content) + '\n\n---\n\n' + str(cur.content);
        if (cur.userNote) prev.userNote = true;
        if (!cur.toolResult) prev.toolResult = false;
        continue;
      }
      if (cur.role === 'assistant' && !hasCalls && prev && prev.role === 'assistant' && !(Array.isArray(prev.tool_calls) && prev.tool_calls.length)) {
        prev.content = str(prev.content) + '\n\n' + str(cur.content);
        continue;
      }
      merged.push(cur);
    }
    return merged;
  }

  /*
   * 向会话末尾安全追加用户消息（插话、自动质检打回或系统收尾提示）：
   * - 末尾已是 user 时合并，杜绝相邻两条 user；
   * - protect !== false 时标记 userNote，保护用户插话与打回反馈不被压缩截断。
   */
  function appendUserTurn(messages, text, protect) {
    var content = str(text).trim();
    if (!content) return messages;
    var keepNote = protect !== false;
    var last = messages[messages.length - 1];
    if (last && last.role === 'user') {
      last.content = str(last.content) + '\n\n---\n\n' + content;
      if (keepNote) last.userNote = true;
    } else {
      var entryMsg = { role: 'user', content: content };
      if (keepNote) entryMsg.userNote = true;
      messages.push(entryMsg);
    }
    return messages;
  }

  /*
   * 原生调用写回历史前的清洗：参数不是合法 JSON 的调用（多半被长度截断）把 arguments 换成 "{}"。
   * 这条调用的结果本来就是「参数不合法，请重发」；把半截 JSON 原样发回上游，严格的接口会因此拒收整段历史，
   * 而那类 400 又容易被当成「不支持原生工具」触发降级。
   */
  function echoedCallMessage(message, calls) {
    var out = Object.assign({}, message);
    if (!Array.isArray(out.tool_calls)) return out;
    var bad = Object.create(null);
    (calls || []).forEach(function (call) { if (call && call.malformed && call.id) bad[call.id] = true; });
    out.tool_calls = out.tool_calls.map(function (tc) {
      if (!tc || !bad[tc.id] || !modules.isObject(tc.function)) return tc;
      return Object.assign({}, tc, { function: Object.assign({}, tc.function, { arguments: '{}' }) });
    });
    return out;
  }

  /* ---------- 通用 Agent 循环（导演的编纲、重构与 Skill 的 agent 步骤共用） ---------- */

  var SEQUENCE_ERROR_RE = /tool_use_id|tool_result|must be a response to a preceeding|preceding message|function call turn|turn order|expected.*role|alternate.*user.*assistant|missing.*tool_result|without.*tool_calls/i;
  var CONTEXT_OVERFLOW_RE = /context_(?:length|window)_exceeded|context (?:window|limit)|maximum context length|maximum number of tokens|too many tokens|prompt is too long|输入超过.{0,8}上下文/i;
  /* 模型推说「看不了 / 没有工具」的说法：只是识别，提醒它的那句话由调用方给。 */
  var BLIND_CLAIM = /(?:我|当前(?:对话|环境|模式|状态)?)(?:目前|现在|暂时)?(?:无法|不能|看不了|看不到|没有权限|没有工具|无权)(?:直接)?(?:查看|读取|访问|查阅|获取).{0,24}(?:世界书|变量|原文|历史|楼层|结构|工具)/;

  function message(error) { return str(error && error.message || error); }

  function estimateRequest(messages, tools, mode, sizer) {
    var toolSize = mode === 'native' && protocol ? sizer.tools(tools, protocol.toolSchema) : 0;
    return sizer.messages(messages, toolSize ? toolSize + 16 : 8);
  }

  /*
   * 上下文超限滞回压缩：
   * - 正常未超窗时一字不动以吃满前缀缓存；
   * - 超窗时一次性压缩到 70% 目标预算（滞回），避免随后每轮都改写中段破坏前缀缓存；
   * - 优先折叠已被打回重写的历史整稿（最大头），其次截短较早工具结果并标记 compressed: true（绝不截断 userNote），
   *   仍超目标时整组折叠最早工具批次（绝不留孤立 tool，绝不制造相邻 user）。
   * h: { notes: { foldedDraft(), compressedTail(), collapsed(names | null), continueNudge() }, isRejection(text), log(key, data) }
   */
  function fitContext(messages, tools, mode, windowSize, maxTokens, sizer, h) {
    var win = Math.max(4096, Number(windowSize) || 32768);
    var outCap = Math.min(maxTokens, Math.max(512, Math.floor(win / 3)));
    var reserve = Math.max(128, Math.ceil(win * 0.04));
    var inputBudget = Math.max(1024, win - outCap - reserve);
    if (estimateRequest(messages, tools, mode, sizer) <= inputBudget) return { messages: messages, maxTokens: outCap, changed: false };

    var baseUsed = estimateRequest(messages.slice(0, 2), tools, mode, sizer);
    var targetBudget = Math.min(inputBudget, Math.max(baseUsed + 1024, Math.floor(inputBudget * 0.7)));
    var next = messages.map(function (item) { return Object.assign({}, item); });
    var changed = false;

    /* 1. 优先折叠已被打回重写的旧草稿（后面紧跟打回提示，且非最后两条消息）。 */
    var foldedDrafts = 0;
    for (var d = 2; d < next.length - 2; d += 1) {
      var m = next[d], afterM = next[d + 1];
      if (m.role === 'assistant' && !(Array.isArray(m.tool_calls) && m.tool_calls.length) && !m.compressed
        && str(m.content).length > 800 && afterM && afterM.role === 'user' && h.isRejection(str(afterM.content))) {
        m.content = h.notes.foldedDraft();
        m.compressed = true;
        foldedDrafts += 1;
        changed = true;
        if (estimateRequest(next, tools, mode, sizer) <= targetBudget) break;
      }
    }
    if (foldedDrafts) h.log('fold_drafts', { count: foldedDrafts });
    if (estimateRequest(next, tools, mode, sizer) <= targetBudget) return { messages: next, maxTokens: outCap, changed: changed };

    /* 2. 截短倒数 4 条之前的较早工具结果，并显式打标 compressed: true 防止续传回填进 seen 缓存。 */
    var toolIndices = [];
    for (var i = 2; i < next.length; i += 1) {
      if ((next[i].role === 'tool' || next[i].toolResult) && !next[i].userNote) toolIndices.push(i);
    }
    var keepTail = Math.max(0, toolIndices.length - 4);
    var trimmed = false;
    for (var k = 0; k < keepTail; k += 1) {
      var idx = toolIndices[k];
      if (!next[idx].compressed && str(next[idx].content).length > 420) {
        next[idx].content = str(next[idx].content).slice(0, 320) + h.notes.compressedTail();
        next[idx].compressed = true;
        trimmed = true;
        changed = true;
        if (estimateRequest(next, tools, mode, sizer) <= targetBudget) break;
      }
    }
    if (trimmed) h.log('fold_results', {});
    if (estimateRequest(next, tools, mode, sizer) <= inputBudget) return { messages: next, maxTokens: outCap, changed: changed };

    /* 3. 仍超过硬上限 inputBudget 才破坏性整批折叠最老的工具交互（从第 2 条之后找，保住 System、初始目录地图与 userNote）。 */
    var collapsed = false;
    for (var guard = 0; guard < 32 && estimateRequest(next, tools, mode, sizer) > inputBudget; guard += 1) {
      var start = -1, end = -1, names = null;
      for (var p = 2; p < next.length - 2; p += 1) {
        var cur = next[p];
        if (cur.role === 'assistant' && Array.isArray(cur.tool_calls) && cur.tool_calls.length) {
          var stop = p + 1;
          while (stop < next.length && next[stop].role === 'tool') stop += 1;
          if (stop < next.length) {
            start = p; end = stop;
            names = cur.tool_calls.map(function (c) { return c.function && c.function.name || 'tool'; });
            break;
          }
        } else if (cur.role === 'assistant' && next[p + 1] && next[p + 1].role === 'user' && next[p + 1].toolResult && !next[p + 1].userNote) {
          if (p + 2 < next.length) {
            start = p; end = p + 2;
            names = null;
            break;
          }
        }
      }
      if (start < 0) break;
      var after = next[end];
      var label = h.notes.collapsed(names);
      var replacement = after && after.role === 'user'
        ? [{ role: 'assistant', content: label, compressed: true }]
        : [
            { role: 'assistant', content: label, compressed: true },
            { role: 'user', content: h.notes.continueNudge() }
          ];
      next.splice.apply(next, [start, end - start].concat(replacement));
      collapsed = true;
      changed = true;
    }
    if (collapsed) h.log('fold_batches', {});
    var finalUsed = estimateRequest(next, tools, mode, sizer);
    if (finalUsed > inputBudget) {
      var remaining = win - reserve - finalUsed;
      if (remaining >= 256) outCap = Math.min(outCap, remaining);
    }
    return { messages: next, maxTokens: outCap, changed: changed };
  }

  /* 断流后能不能自动接着写：超时、断网、上游 5xx、流里报错、写到长度上限。鉴权、风控、额度这类报错停下来。 */
  function continuable(error) {
    if (!error) return false;
    if (error.code === 'provider_stop') return /^(?:max_tokens|length)$/i.test(str(error.stopReason)) || /max_tokens|length/i.test(message(error));
    if (error.name === 'TimeoutError' || error.code === 'timeout' || error.code === 'stream_error') return true;
    return /\b(?:408|409|425|429|500|502|503|504|520|522|524|529|530)\b|timeout|timed out|超时|overloaded|temporarily|ECONNRESET|socket|network|网络|fetch failed|Failed to fetch|tunnel|中断/i.test(message(error));
  }

  /*
   * 一个工具循环会话。机制都在这里：发送前规范化、超窗滞回压缩、断点、inbox 实时插话（只打断在途请求，不截断本地工具）、
   * 流式进度与断流抢救（够长就抢救，能续的在同一会话自动接着写一次）、协议降级（记进调用方给的记忆）、空转拦截、
   * 轮数用尽后的收尾轮与最后一问、可选的交付质检打回。给模型看的字一律由调用方的 notes 给，任务牌上的字由 log / stage 给。
   *
   * o: {
   *   llm, kind, generationId, timeoutMs, retries, cacheMs, stream, maxTokens, modelWindow, resultCap, parallel,
   *   cfg: { maxSteps, toolProtocol },  proto: { mode, key, fallback, reason }（调用方选好的协议）, rememberTextOnly(key),
   *   tools（draft: true 的是工作台工具，由 workspace 执行；其余带 run）, makeSystem(mode), baseMessages（[0] 由 makeSystem 重建）,
   *   initial: { rounds, stepRounds, toolCalls, draftOps }, onCheckpoint(cp), inbox[], onInbox(batch),
   *   workspace: { get, set, hasContent(ws), hasOutline(ws), rev(ws), read/write/edit(ws, args), check(ws) } | null,
   *   partial: { get, set } | null, absorb(held) → { workspace?, saved?, assistant, note } | null（断流抢救）,
   *   guard(), aborted(), stopped() → 要抛的错, isAbort(error), requestSignal() → { signal, cleanup }, taskSignal(),
   *   stage(label, detail), waitingStage(state), onStream(progress, mode), onStreamDone(), permit(def, args) → 拒绝理由 | '',
   *   describe(name, args), blindClaim, isRejection(text), cutReason(error, interjected),
   *   notes: { empty, interjection, compact, foldedDraft, compressedTail, collapsed, continueNudge, blind, stalled, denied, graceDenied,
   *            reused, draftReused, resultPrefix, truncated, textTail, finale, grace, retry },
   *   errors: { lengthLimit(detail, salvage), noDelivery(rounds) }, log(key, data),
   *   deliver(text) → 解析后的交付（抛错就带着 notes.retry 打回）, maxRevisions, onRequest(messages, tools, kind), onReply(text)
   * }
   */
  async function runAgentLoop(o) {
    var llm = o.llm, kernel = modules.agentKernel, notes = o.notes, cfg = o.cfg;
    var space = o.workspace || null, pending = o.partial || null, inbox = o.inbox || [];
    var tools = o.tools;
    var toolsByName = Object.create(null);
    tools.forEach(function (def) { toolsByName[def.name] = def; });
    var toolNames = tools.map(function (def) { return def.name; });
    var proto = o.proto;
    function log(key, data) { if (o.log) o.log(key, data || {}); }
    function isAbort(error) { return o.isAbort ? o.isAbort(error) : !!error && error.name === 'AbortError'; }
    function normalize(list, mode) { return normalizeConversationMessages(list, mode, notes.empty()); }
    if (cfg.toolProtocol === 'native' && proto.mode === 'text' && proto.reason) log('protocol', { reason: proto.reason });
    var bodyMsgs = normalize(o.baseMessages.slice(1), proto.mode);
    var messages = [{ role: 'system', content: o.makeSystem(proto.mode) }].concat(bodyMsgs);
    var sizer = kernel.createSizer();
    var windowSize = Number(o.modelWindow) > 0 ? Number(o.modelWindow) : 32768;
    var init = o.initial || {};
    var rounds = Math.max(0, Math.trunc(Number(init.rounds) || 0));
    var stepRounds = Math.max(0, Math.trunc(Number(init.stepRounds) || 0));
    var toolCount = Math.max(0, Math.trunc(Number(init.toolCalls) || 0));
    var draftOps = Math.max(0, Math.trunc(Number(init.draftOps) || 0));
    var localRounds = 0, forced = '', finalTries = 0, nudged = false, retryWindow = 0, seqRetried = false, revisions = 0;
    /* 工具轮数用完时，工作台里已经有稿子：再给几轮只限工作台工具的收尾（grace 是剩下的轮数；null = 还没进收尾）。 */
    var GRACE_ROUNDS = Math.min(6, Math.max(3, Math.ceil(cfg.maxSteps / 4)));
    var grace = null;
    /* 断流抢救之后自动接着写，一次会话最多一次；再断就停下来留着断点。 */
    var autoContinues = 0;
    var lastCheck = null;
    var seen = Object.create(null);
    var lastIdleBatch = '', idleRepeats = 0, idleStreak = 0;
    var streamSerial = 0;
    var fitHooks = { notes: notes, isRejection: o.isRejection || function () { return false; }, log: log };

    function ws() { return space ? space.get() : null; }
    function hasDraft() { return !!space && space.hasContent(ws()); }
    function hasOutline() { return !!space && space.hasOutline(ws()); }
    /* 工作台改过之后，之前 draft_read 的结果都过期了：不能再让模型「复用已读」。 */
    function forgetDraftReads() {
      Object.keys(seen).forEach(function (key) { if (key.indexOf('draft_read:') === 0) delete seen[key]; });
      lastCheck = null;
    }

    function rebuildSeenFromMessages() {
      seen = Object.create(null);
      for (var si = 1; si < messages.length; si += 1) {
        var sm = messages[si];
        if (sm.role === 'assistant' && Array.isArray(sm.tool_calls)) {
          var byId = Object.create(null);
          sm.tool_calls.forEach(function (tc) {
            var n = tc && tc.function && str(tc.function.name).trim();
            var def = n && toolsByName[n];
            /* 工作台工具的旧结果不从历史里回填：之后可能又改过，续传后让模型重新 draft_read。 */
            if (!def || def.draft) return;
            var parsedArg = protocol.nativeArgs(tc.function.arguments);
            if (parsedArg.error) return;
            var coercedArg = protocol.coerce(def, parsedArg.args || {});
            if (!coercedArg.error) byId[tc.id] = def.name + ':' + JSON.stringify(coercedArg.args);
          });
          for (var sj = si + 1; sj < messages.length && messages[sj].role === 'tool'; sj += 1) {
            var tm = messages[sj];
            var sig = byId[tm.tool_call_id];
            /* 被压缩过的旧工具结果绝不回填进 seen，确保模型按提示重新 read 时能拿到全文。 */
            if (sig && !tm.compressed && tm.toolStatus !== 'error' && tm.toolStatus !== 'denied') {
              seen[sig] = { content: str(tm.content), inContext: true };
            }
          }
        }
      }
    }
    rebuildSeenFromMessages();

    function snapshotMessages() {
      return messages.slice(1).map(cleanTraceMessage);
    }

    /* 把会话落成断点（工作台与半稿由调用方一起写进去）。 */
    async function checkpoint() {
      if (typeof o.onCheckpoint !== 'function') return;
      await o.onCheckpoint({
        messages: snapshotMessages(),
        protocol: proto.mode,
        protocolKey: proto.key,
        protocolFallback: proto.fallback === true,
        rounds: rounds,
        stepRounds: stepRounds,
        toolCalls: toolCount,
        draftOps: draftOps
      });
    }

    function result(text) {
      return { text: str(text), protocol: proto.mode, protocolKey: proto.key, protocolFallback: proto.fallback === true, rounds: rounds, stepRounds: stepRounds,
        toolCalls: toolCount, draftOps: draftOps, messages: snapshotMessages() };
    }

    function waitingStage() {
      return o.waitingStage ? str(o.waitingStage({ forced: forced, grace: grace, toolCount: toolCount })) : '';
    }

    /* 每次请求一个新的进度回调；请求结束（streamDone）之后晚到的进度一律不认。 */
    function streamWatcher() {
      var serial = ++streamSerial;
      return function (progress) {
        if (serial !== streamSerial || o.aborted() || !progress) return;
        if (o.onStream) o.onStream(progress, proto.mode);
      };
    }
    function streamDone() {
      streamSerial += 1;
      if (o.onStreamDone) o.onStreamDone();
    }

    async function drainInbox() {
      if (!inbox.length) return false;
      var batch = inbox.splice(0, inbox.length);
      var texts = batch.map(function (item) { return str(typeof item === 'string' ? item : item && item.text).trim(); }).filter(Boolean);
      if (!texts.length) return false;
      if (typeof o.onInbox === 'function') await o.onInbox(batch);
      var merged = texts.length === 1 ? texts[0] : texts.map(function (t, i) { return (i + 1) + '. ' + t; }).join('\n');
      appendUserTurn(messages, notes.interjection(merged, hasDraft()), true);
      forced = '';
      grace = null;
      idleRepeats = 0;
      lastIdleBatch = '';
      idleStreak = 0;
      localRounds = 0;
      nudged = false;
      if (stepRounds >= cfg.maxSteps) stepRounds = 0;
      log('inbox', { text: merged });
      await checkpoint();
      return true;
    }

    async function switchToText(reason, remember) {
      if (remember && proto.key && o.rememberTextOnly) o.rememberTextOnly(proto.key);
      proto = { mode: 'text', via: '', key: proto.key, reason: reason, fallback: true };
      var norm = normalize(messages.slice(1), 'text');
      messages = [{ role: 'system', content: o.makeSystem('text') }].concat(norm);
      log('text_fallback', {});
      await checkpoint();
    }

    /*
     * 断流抢救：流式回复中途断开（超时、断网、暂停、插话、切聊天）时，已经吐出的可见正文够长、而且不是断在工具调用里，
     * 就先记成 partial（同步，调用方的收尾会一起落盘）；absorbPartial 再交给调用方接进会话（导演拆进工作台）、接上续写提示。
     * 文本协议下只认工具块之外的正文：断在 <action> 里的半截调用丢掉，不污染消息序列。
     */
    function salvageable(error) {
      if (!pending || !o.absorb || !error || error.hasToolCalls) return '';
      var text = str(error.partialText);
      if (!text.trim()) return '';
      if (proto.mode === 'text') {
        var parsed = protocol.parse(text.replace(/<(?:action_result|tool_result|tool_response)\b[\s\S]*$/i, ''));
        if (parsed.calls.length) return '';
        text = parsed.prose;
      }
      var min = modules.llmStream ? modules.llmStream.SALVAGE_MIN : 200;
      return text.trim().length >= min ? text : '';
    }
    function cutReason(error) {
      if (o.cutReason) return o.cutReason(error, inbox.length > 0);
      if (!error) return '';
      if (error.name === 'AbortError') return inbox.length ? 'interjected' : 'aborted';
      if (error.code === 'provider_stop') return 'length';
      if (error.name === 'TimeoutError' || error.code === 'timeout') return 'idle';
      return message(error).replace(/\s+/g, ' ').slice(0, 80);
    }
    function keepPartial(error) {
      var text = salvageable(error);
      if (text) pending.set({ text: text, reason: cutReason(error), at: Date.now() });
      return text;
    }
    async function absorbPartial() {
      var held = pending ? pending.get() : null;
      if (!held || !str(held.text).trim() || !o.absorb) return false;
      var out = o.absorb(held);
      if (space && out.workspace !== undefined) space.set(out.workspace);
      pending.set(null);
      forgetDraftReads();
      messages.push({ role: 'assistant', content: out.assistant });
      appendUserTurn(messages, out.note, true);
      log('salvaged', { length: str(held.text).length, saved: out.saved || [] });
      await checkpoint();
      return true;
    }

    async function askOnce(reqMessages, maxTokens, reqSignal) {
      var common = {
        kind: o.kind, maxTokens: maxTokens, timeoutMs: o.timeoutMs, signal: reqSignal, retries: o.retries, cacheMs: o.cacheMs,
        generationId: o.generationId, onUsage: o.onUsage,
        stream: o.stream !== false, onStream: streamWatcher(), allowEmpty: hasOutline()
      };
      try {
        return await request(llm, proto.mode, reqMessages, tools, forced, common);
      } finally {
        streamDone();
      }
    }

    /*
     * 工作台工具：只读写 workspace 指向的那份草稿，不过权限判定、不进改动记录。写入改了内容就立刻 checkpoint 存盘，
     * 并让之前的 draft_read 结果失效。没改动的写入、草稿没变时的重复预检算空转（reused）。
     */
    async function execDraftTool(def, rawArgs) {
      var coerced = protocol.coerce(def, rawArgs);
      if (coerced.error) return { name: def.name, args: rawArgs, status: 'error', body: coerced.error, ok: false, reused: false, draft: true };
      var args = coerced.args;
      var label = o.describe(def.name, args);
      var signature = def.name === 'draft_read' ? def.name + ':' + JSON.stringify(args) : '';
      if (signature && seen[signature] && seen[signature].inContext) {
        log('reused', { label: label });
        return { name: def.name, args: args, signature: signature, status: 'ok', ok: true, reused: true, draft: true, body: notes.draftReused(label) };
      }
      o.stage(label, label);
      o.guard();
      if (o.aborted()) throw o.stopped();
      var current = space.get();
      var out;
      if (def.name === 'draft_read') out = space.read(current, args);
      else if (def.name === 'draft_write') out = space.write(current, args);
      else if (def.name === 'draft_edit') out = space.edit(current, args);
      else if (lastCheck && lastCheck.rev === space.rev(current)) out = { ok: true, text: lastCheck.text, reused: true };
      else {
        var report = space.check(current);
        lastCheck = { rev: space.rev(current), text: report.text };
        out = { ok: true, text: report.text };
      }
      if (!out.ok) {
        log('tool_error', { label: label, error: str(out.error).slice(0, 120) });
        return { name: def.name, args: args, status: 'error', body: str(out.error), ok: false, reused: false, draft: true };
      }
      var writes = def.name === 'draft_write' || def.name === 'draft_edit';
      if (writes && out.changed) {
        space.set(out.ws);
        draftOps += 1;
        forgetDraftReads();
        await checkpoint();
      }
      log(writes && !out.changed ? 'draft_same' : 'draft_ok', { label: label });
      return { name: def.name, args: args, signature: signature, status: 'ok', body: str(out.text), ok: true, draft: true, wrote: writes && out.changed === true,
        reused: writes ? out.changed !== true : out.reused === true };
    }

    async function execTool(call, taskSignal) {
      var name = str(call.name).trim();
      var rawArgs = modules.isObject(call.args) ? call.args : {};
      var def = call.malformed ? null : toolsByName[name];
      if (!def) {
        var reason = call.malformed || notes.denied(name, toolNames);
        if (!call.malformed) log('blocked', { name: name });
        return { name: name || '?', args: rawArgs, status: 'denied', body: reason, ok: false, reused: false };
      }
      if (def.draft) return execDraftTool(def, rawArgs);
      if (grace !== null) {
        var closing = notes.graceDenied();
        log('grace_blocked', { label: o.describe(def.name, rawArgs) });
        return { name: def.name, args: rawArgs, status: 'denied', body: closing, ok: false, reused: false };
      }
      var coerced = protocol.coerce(def, rawArgs);
      if (coerced.error) {
        return { name: def.name, args: rawArgs, status: 'error', body: coerced.error, ok: false, reused: false };
      }
      var args = coerced.args;
      var label = o.describe(def.name, args);
      var permError = o.permit ? o.permit(def, args) : '';
      if (permError) {
        log('tool_error', { label: label, error: permError });
        return { name: def.name, args: args, status: 'denied', body: permError, ok: false, reused: false };
      }
      var signature = def.name + ':' + JSON.stringify(args);
      if (Object.prototype.hasOwnProperty.call(seen, signature) && seen[signature] && seen[signature].inContext) {
        log('reused', { label: label });
        return { name: def.name, args: args, signature: signature, status: 'ok', body: notes.reused(label), ok: true, reused: true };
      }
      /* 任务牌上直接写正在查的那一项，日志里再留一行。 */
      o.stage(label, label);
      log('tool_start', { label: label });
      try {
        /* 只读工具仅响应任务级中止，不被插话打断；且不在执行阶段提前写 seen/toolCount，待整批原子落入会话后再提交。 */
        var value = await def.run(args, { signal: taskSignal, resultCap: o.resultCap });
        o.guard();
        if (o.aborted()) throw o.stopped();
        var body = protocol.serialize(value, o.resultCap);
        if (modules.isObject(value) && value.ok === false) {
          var note = str(value.error || value.reason || value.note || body).replace(/\s+/g, ' ').slice(0, 160);
          log('tool_error', { label: label, error: note });
          return { name: def.name, args: args, signature: signature, status: 'error', body: body, ok: false, reused: false };
        }
        log('tool_ok', { label: label, length: body.length });
        return { name: def.name, args: args, signature: signature, status: 'ok', body: body, ok: true, reused: false };
      } catch (error) {
        if (isAbort(error) || (taskSignal && taskSignal.aborted) || o.aborted()) throw error;
        var errMsg = message(error).slice(0, 400);
        log('tool_error', { label: label, error: errMsg.slice(0, 120) });
        return { name: def.name, args: args, signature: signature, status: 'error', body: errMsg, ok: false, reused: false };
      }
    }

    function canRunParallel(calls) {
      if (!Array.isArray(calls) || calls.length < 2) return false;
      var batchSeen = Object.create(null);
      for (var i = 0; i < calls.length; i += 1) {
        var c = calls[i];
        var def = c && !c.malformed ? toolsByName[str(c.name).trim()] : null;
        if (!def || def.parallel !== true) return false;
        var coerced = protocol.coerce(def, c.args || {});
        if (coerced.error) return false;
        var sig = def.name + ':' + JSON.stringify(coerced.args);
        if (batchSeen[sig]) return false;
        batchSeen[sig] = true;
      }
      return true;
    }

    /* 交付：没有 deliver 就原样交回；有就解析，解析不过关带着 notes.retry 在同一会话打回（最多 maxRevisions 次）。 */
    async function deliver(text) {
      if (!o.deliver) return { value: result(text) };
      try {
        var parsed = await o.deliver(text);
        return { value: Object.assign(result(text), { parsed: parsed }) };
      } catch (error) {
        if (++revisions > (o.maxRevisions == null ? 1 : o.maxRevisions)) throw error;
        messages.push({ role: 'assistant', content: str(text) });
        appendUserTurn(messages, notes.retry(error), true);
        await checkpoint();
        return null;
      }
    }

    var fitted;
    return drive({
      prepare: async function () {
        o.guard();
        if (o.aborted()) throw o.stopped();
        /* 上一次断流留下的半稿（续传开头、或这一轮被插话打断）：先抢救，接上续写提示。 */
        if (pending && pending.get()) await absorbPartial();
        await drainInbox();
        /* 发送前统一规范化消息序列，杜绝相邻同角色或残缺工具块触发 400。 */
        messages = [messages[0]].concat(normalize(messages.slice(1), proto.mode));
        fitted = fitContext(messages, tools, proto.mode, windowSize, o.maxTokens, sizer, fitHooks);
        if (fitted.changed) {
          messages = fitted.messages;
          rebuildSeenFromMessages();
          /* 较早的记录（可能包括写工作台的那几轮）被折叠了：告诉它工作台里现在有什么，别从头重写。 */
          var compactNote = space ? notes.compact(ws()) : '';
          if (compactNote) appendUserTurn(messages, compactNote, false);
        }
        o.stage(waitingStage(), '');
      },
      request: async function () {
        var req = o.requestSignal();
        var turn;
        try {
          if (o.onRequest) await o.onRequest(modules.clone(messages), proto.mode === 'native' ? tools.map(protocol.toolSchema) : [], o.kind);
          turn = await askOnce(messages, fitted.maxTokens, req.signal);
        } catch (error) {
          req.cleanup();
          var salvage = keepPartial(error);
          o.guard();
          /* 单请求被实时插话打断（任务本身未被取消）：留在同一会话消费 inbox 继续（已经写出的半稿先抢救）。 */
          if ((isAbort(error) || (req.signal && req.signal.aborted)) && !o.aborted() && inbox.length > 0) {
            return null;
          }
          if (isAbort(error) || o.aborted() || (error && error.code === 'model_changed')) throw error;
          var detail = message(error);
          /* 流式断开，但已经写出了一大段：抢救之后在同一会话里接着写（每次会话最多自动一次）。 */
          if (salvage && autoContinues < 1 && continuable(error)) {
            autoContinues += 1;
            log('auto_continue', { detail: detail, length: salvage.length });
            return null;
          }
          if (error && error.code === 'provider_stop') {
            if (/max_tokens|length/i.test(detail)) throw new Error(o.errors.lengthLimit(detail, salvage));
            throw error;
          }
          if (retryWindow < 3 && CONTEXT_OVERFLOW_RE.test(detail)) {
            retryWindow += 1;
            var reported = kernel.reportedWindow(detail);
            var est = estimateRequest(messages, tools, proto.mode, sizer) + fitted.maxTokens;
            windowSize = reported && reported < windowSize ? reported : Math.max(4096, Math.floor(Math.min(windowSize, est) * 0.7));
            log('window', { size: windowSize });
            return null;
          }
          if (!seqRetried && SEQUENCE_ERROR_RE.test(detail)) {
            seqRetried = true;
            messages = [messages[0]].concat(normalize(messages.slice(1), proto.mode));
            log('sequence', {});
            await checkpoint();
            return null;
          }
          /* 仅对明确由网关识别的 no_native_tools 才降级为文本协议；风控/鉴权/5xx 上游故障一律直报并完整保留原生断点。 */
          if (proto.mode === 'native' && cfg.toolProtocol !== 'text' && error && error.code === 'no_native_tools') {
            await switchToText(detail.slice(0, 200), true);
            return null;
          }
          if (salvage) log('kept_partial', { length: salvage.length });
          throw error;
        }
        req.cleanup();
        o.guard();
        if (o.aborted()) throw o.stopped();
        if (o.onReply) await o.onReply(turn.text);
        return turn;
      },
      accept: async function (turn) {
        if (!turn.calls.length && !turn.truncated) {
          var said = turn.prose || str(turn.text).trim();
          if (inbox.length > 0) {
            /* 回复刚回来就收到了用户插话：保留刚才模型说的话并把插话接上去继续。 */
            if (said) messages.push({ role: 'assistant', content: said });
            return null;
          }
          /*
           * 工作台里已经有大纲：这一句（甚至空回复）就是交付确认，交给调用方合成与质检。
           * 不再套「只说不做」「推说看不了」的检测——收尾的那句会被误判，甚至触发协议降级。
           */
          var drafted = hasOutline();
          if (!drafted && !forced && !nudged && localRounds === 0 && o.blindClaim && o.blindClaim.test(said)) {
            nudged = true;
            messages.push({ role: 'assistant', content: said });
            appendUserTurn(messages, notes.blind(), false);
            await checkpoint();
            return null;
          }
          if (!drafted && !forced && !nudged && localRounds === 0 && protocol.stalled(said, turn.reasoning)) {
            nudged = true;
            messages.push({ role: 'assistant', content: said });
            appendUserTurn(messages, notes.stalled(), false);
            await checkpoint();
            return null;
          }
          if (!drafted && !forced && nudged && localRounds === 0 && proto.mode === 'native' && cfg.toolProtocol === 'auto' && protocol.stalled(said, turn.reasoning)) {
            await switchToText('stalled', false);
            return null;
          }
          return deliver(said);
        }

        if (forced) {
          if (turn.prose || hasOutline()) return deliver(turn.prose);
          if (finalTries < 1) {
            finalTries += 1;
            var fallbackReq = o.requestSignal();
            var fallbackText;
            try {
              fallbackText = str(await llm.chatTask({
                kind: o.kind,
                messages: plainMessages(messages).concat([{ role: 'user', content: notes.finale(forced, ws()) }]),
                maxTokens: fitted.maxTokens, timeoutMs: o.timeoutMs, signal: fallbackReq.signal, retries: 0, cacheMs: o.cacheMs,
                generationId: o.generationId, onUsage: o.onUsage, stream: o.stream !== false, onStream: streamWatcher(), allowEmpty: hasOutline()
              }));
            } catch (fbErr) {
              fallbackReq.cleanup();
              streamDone();
              keepPartial(fbErr);
              if ((isAbort(fbErr) || (fallbackReq.signal && fallbackReq.signal.aborted)) && !o.aborted() && inbox.length > 0) return null;
              throw fbErr;
            }
            fallbackReq.cleanup();
            streamDone();
            o.guard();
            var cleanFinal = protocol.parse(fallbackText).prose || fallbackText.trim();
            return deliver(cleanFinal);
          }
          throw new Error(o.errors.noDelivery(rounds));
        }

        return false;
      },
      tools: async function (turn) {
        rounds += 1;
        stepRounds += 1;
        localRounds += 1;
        var native = turn.style === 'native';
        var callMessage = native
          ? echoedCallMessage(turn.message, turn.calls)
          : { role: 'assistant', content: turn.text };

        var taskSignal = o.taskSignal();
        var outcomes = [];
        try {
          outcomes = canRunParallel(turn.calls)
            ? await kernel.mapLimit(turn.calls, o.parallel || 4, function (call) { o.guard(); return execTool(call, taskSignal); })
            : [];
          if (!outcomes.length) {
            for (var cIdx = 0; cIdx < turn.calls.length; cIdx += 1) {
              o.guard();
              outcomes.push(await execTool(turn.calls[cIdx], taskSignal));
            }
          }
        } catch (toolErr) {
          rounds = Math.max(0, rounds - 1);
          stepRounds = Math.max(0, stepRounds - 1);
          rebuildSeenFromMessages();
          throw toolErr;
        }
        o.guard();
        if (o.aborted()) throw o.stopped();

        /* 工具全部执行完毕后再把整组 call + result + seen 缓存与计数原子提交并落盘，杜绝半截断点与缓存锁死。 */
        messages.push(callMessage);
        var textBlocks = [];
        /* 同一批里工作台被改过：这一批的 draft_read 结果可能是改之前读的，不进 seen。 */
        var batchWrote = outcomes.some(function (item) { return item && item.wrote; });
        for (var oIdx = 0; oIdx < outcomes.length; oIdx += 1) {
          var callItem = turn.calls[oIdx];
          var outcome = outcomes[oIdx];
          if (outcome.ok && !outcome.reused && outcome.signature && !(outcome.draft && batchWrote)) {
            seen[outcome.signature] = { content: outcome.body, inContext: true };
          }
          if (outcome.ok && !outcome.reused && outcome.signature && !outcome.draft) toolCount += 1;
          if (native) {
            messages.push({
              role: 'tool', tool_call_id: callItem.id, toolResult: true, toolName: callItem.name || '?', toolStatus: outcome.status,
              content: notes.resultPrefix(outcome.status) + outcome.body
            });
          } else {
            textBlocks.push(protocol.resultBlock(callItem.name || '?', outcome.status, outcome.body));
          }
        }

        var allIdle = outcomes.length > 0 ? outcomes.every(function (item) { return !item.ok || item.reused; }) : !!turn.truncated;
        if (allIdle) {
          var batchSig = outcomes.length
            ? JSON.stringify(outcomes.map(function (item) { return [item.name, item.args, item.status]; }))
            : '__truncated__';
          idleRepeats = batchSig === lastIdleBatch ? idleRepeats + 1 : 1;
          lastIdleBatch = batchSig;
          idleStreak += 1;
        } else {
          idleRepeats = 0;
          lastIdleBatch = '';
          idleStreak = 0;
        }

        var tail = '';
        if (idleRepeats >= 2 || idleStreak >= 3) {
          forced = 'no_progress';
          tail = notes.finale('no_progress', ws());
          log('no_progress', {});
        } else if (stepRounds >= cfg.maxSteps) {
          if (grace === null && hasDraft()) {
            grace = GRACE_ROUNDS;
            tail = notes.grace(ws(), GRACE_ROUNDS);
            log('grace', { max: cfg.maxSteps, rounds: GRACE_ROUNDS });
          } else if (grace !== null && grace > 1) {
            grace -= 1;
          } else {
            forced = 'step_limit';
            tail = notes.finale('step_limit', ws());
            log('step_limit', { max: cfg.maxSteps, draft: hasDraft() });
          }
        } else if (turn.truncated) {
          tail = notes.truncated();
        } else if (!native) {
          tail = notes.textTail(!!space);
        }

        if (native) {
          /* 原生模式不把系统收尾提示拼进 tool 正文，保持 tool 消息纯净、不污染 seen 缓存。 */
          if (tail) appendUserTurn(messages, tail, false);
        } else {
          messages.push({ role: 'user', content: (textBlocks.length ? textBlocks.join('\n') + '\n' : '') + tail, toolResult: true });
        }
        await checkpoint();
      }
    });
  }

  /* ---------- Skill 的 agent 步骤 ---------- */

  var textOnly = new Map();

  /* 工作台一个版本里各槽位的正文（槽位 → 字符串）。 */
  function slotFiles(ws) {
    var out = {}, files = ws && ws.files ? ws.files : {};
    Object.keys(files).forEach(function (name) { out[name] = str(files[name]); });
    return out;
  }

  /* Skill 的私有工作台：包声明的几个槽位，只活在这次会话与它的断点里；工具说明全走占位登记。 */
  function slotWorkspace(slots, stored) {
    var names = (slots || []).map(function (s) { return str(typeof s === 'string' ? s : s.name || s.key || s.file); }).filter(Boolean);
    var allowed = new Set(names), current = { rev: 0, files: Object.create(null) };
    names.forEach(function (name) {
      if (stored && Object.prototype.hasOwnProperty.call(stored, name)) current.files[name] = str(stored[name]);
    });
    function bad(file) { return allowed.has(file) ? '' : '未知槽位 ' + file; }
    function next(ws, file, text) {
      var files = Object.assign(Object.create(null), ws.files);
      files[file] = text;
      return { rev: ws.rev + 1, files: files };
    }
    function summary(ws) { return names.map(function (file) { return { file: file, length: str((ws || current).files[file]).length }; }); }
    function def(name, fields, parallel, required) {
      return { name: name, summary: modules.promptText('tool.' + name + '.summary'), effect: 'read', draft: true, parallel: parallel,
        params: fields.map(function (field) {
          return { name: field, type: field === 'all' ? 'boolean' : 'string', required: required.indexOf(field) >= 0,
            desc: modules.promptText('tool.' + name + '.param.' + field) + (field === 'file' ? '\n' + JSON.stringify(names) : '') };
        }) };
    }
    var tools = !names.length ? [] : [
      def('draft_read', ['file'], true, []),
      def('draft_write', ['file', 'content', 'mode'], false, ['file', 'content']),
      def('draft_edit', ['file', 'old', 'new', 'all'], false, ['file', 'old']),
      def('draft_check', [], true, [])
    ];
    return {
      names: names, tools: tools, summary: summary,
      files: function () { return Object.assign({}, current.files); },
      get: function () { return current; },
      set: function (ws) { current = ws; },
      hasContent: function (ws) { return names.some(function (file) { return !!str(ws.files[file]).trim(); }); },
      hasOutline: function () { return false; },
      rev: function (ws) { return ws && ws.rev; },
      read: function (ws, a) {
        if (!a.file) return { ok: true, text: JSON.stringify(summary(ws)) };
        if (bad(a.file)) return { ok: false, error: bad(a.file) };
        return { ok: true, text: str(ws.files[a.file]) };
      },
      write: function (ws, a) {
        if (bad(a.file)) return { ok: false, error: bad(a.file) };
        if (a.mode && ['replace', 'append'].indexOf(a.mode) < 0) return { ok: false, error: '未知写入方式 ' + a.mode };
        var old = str(ws.files[a.file]), text = (a.mode === 'append' ? old : '') + str(a.content);
        return { ok: true, changed: text !== old, ws: text !== old ? next(ws, a.file, text) : ws, text: JSON.stringify({ file: a.file, length: text.length }) };
      },
      edit: function (ws, a) {
        if (bad(a.file)) return { ok: false, error: bad(a.file) };
        var body = str(ws.files[a.file]), old = str(a.old);
        if (!old) return { ok: false, error: '原文为空' };
        var count = body.split(old).length - 1;
        if (!count) return { ok: false, error: '找不到原文' };
        if (count > 1 && a.all !== true) return { ok: false, error: '原文出现 ' + count + ' 处' };
        var text = a.all === true ? body.split(old).join(str(a.new)) : body.replace(old, function () { return str(a.new); });
        return { ok: true, changed: text !== body, ws: text !== body ? next(ws, a.file, text) : ws,
          text: JSON.stringify({ file: a.file, length: text.length, replaced: a.all === true ? count : 1 }) };
      },
      check: function (ws) { return { text: JSON.stringify(summary(ws)) }; }
    };
  }

  /*
   * Skill 的 agent 步骤：同一个 runAgentLoop。给模型看的字只用 skill-copy.js 里登记的 prompt.agent.* 占位（程序数据以 JSON 附在后面），
   * 任务牌上不写说明文字（事件只进运行记录）。断点里多存工作台与半稿。
   * 三个可选项（不传时与原来一样）：
   *   check(files)                draft_check 的报告由调用方给（files 是槽位 → 正文），模型写稿途中就看得到交付质检的结果；
   *   parseDelivery(text, files)  交付解析时一并拿到工作台各槽位；
   *   maxRevisions                交付解析不过关时在同一会话打回的次数，默认 1。
   */
  async function runSkillAgent(o) {
    var cp = o.checkpoint || {}, kind = o.kind, model = o.llm;
    var support = typeof model.taskToolSupport === 'function' ? model.taskToolSupport(kind) : { native: !!model.chatTaskTools };
    var key = support.key || kind, want = o.protocol || 'auto';
    var fallback = !!(textOnly.get(key) || (cp.protocolKey === key && (cp.protocolFallback || cp.fallback)));
    var mode = want !== 'text' && support.native && !fallback ? 'native' : 'text';
    var space = slotWorkspace(o.workspace, cp.workspace);
    if (typeof o.check === 'function') {
      space.check = function (ws) {
        var report = o.check(slotFiles(ws));
        return { text: typeof report === 'string' ? report : JSON.stringify(report) };
      };
    }
    var held = typeof cp.partial === 'string' ? (cp.partial ? { text: cp.partial, reason: '', at: 0 } : null) : cp.partial || null;
    var signal = o.signal, system = o.messages[0], history = Array.isArray(cp.messages) ? cp.messages : o.messages.slice(1);
    var tools = (o.tools || []).concat(space.tools);
    var maxRounds = Math.max(1, Number(o.maxRounds) || 32);
    var windowSize = Math.max(1, Number(o.contextWindow) || 32768);
    function note(id, data) {
      var values = data || {};
      return (o.note ? o.note(id, values) : modules.promptText('prompt.agent.' + id, values)) + (Object.keys(values).length ? '\n' + JSON.stringify(values) : '');
    }
    var retryMark = str(modules.SKILL_COPY && modules.SKILL_COPY['prompt.agent.retry'] && modules.SKILL_COPY['prompt.agent.retry'].text).split('$' + '{')[0].trim();
    function abortError() { return Object.assign(new Error('已停止'), { name: 'AbortError' }); }
    var out = await runAgentLoop({
      llm: model, kind: kind, generationId: o.generationId, timeoutMs: o.timeoutMs, retries: 0, cacheMs: o.cacheMs, stream: o.stream, onUsage: o.onUsage,
      maxTokens: Math.min(o.maxTokens || 2048, Math.max(1, windowSize - 1)), modelWindow: windowSize, resultCap: Math.max(1, o.resultCap || 9000), parallel: 4,
      cfg: { maxSteps: maxRounds, toolProtocol: want }, proto: { mode: mode, via: '', key: key, reason: '', fallback: fallback },
      rememberTextOnly: function (k) { textOnly.set(k, true); },
      tools: tools,
      makeSystem: function (m) {
        var head = str(system.content);
        if (space.names.length) head += '\n' + note('workspace', { slots: space.names });
        if (m === 'text' && tools.length) head += '\n' + protocol.TEXT_FORMAT + '\n' + JSON.stringify(tools.map(protocol.toolSchema));
        return head;
      },
      baseMessages: [system].concat(history),
      initial: { rounds: cp.rounds, stepRounds: cp.stepRounds != null ? cp.stepRounds : cp.rounds, toolCalls: cp.toolCalls, draftOps: cp.draftOps },
      onCheckpoint: o.onCheckpoint ? function (c) { return o.onCheckpoint(Object.assign(c, { workspace: space.files(), partial: held })); } : null,
      inbox: o.inbox || [],
      workspace: space.names.length ? space : null,
      partial: { get: function () { return held; }, set: function (value) { held = value && str(value.text).trim() ? value : null; } },
      absorb: function (h) { return { assistant: str(h.text), note: note('salvage', { length: str(h.text).length, reason: h.reason || '' }) }; },
      guard: function () { if (o.guard) o.guard(); if (signal && signal.aborted) throw abortError(); },
      aborted: function () { return !!(signal && signal.aborted); },
      stopped: abortError,
      requestSignal: function () {
        var controller = typeof root.AbortController === 'function' ? new root.AbortController() : null;
        var stop = function () { if (controller) controller.abort(); };
        if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
        if (o.onRequestController) o.onRequestController(controller);
        return { signal: controller ? controller.signal : signal, cleanup: function () {
          if (signal) signal.removeEventListener('abort', stop);
          if (o.onRequestController) o.onRequestController(null);
        } };
      },
      taskSignal: function () { return signal; },
      stage: function () {},
      onStream: o.onStream ? function (progress) { o.onStream(progress); } : null,
      describe: function (name, args) { return name + ' ' + JSON.stringify(args || {}); },
      blindClaim: BLIND_CLAIM,
      isRejection: function (text) { return !!retryMark && text.indexOf(retryMark) >= 0; },
      notes: {
        empty: function () { return note('resume'); },
        interjection: function (merged) { return merged; },
        compact: function (ws) { return note('compact', { slots: space.summary(ws) }); },
        foldedDraft: function () { return note('fold_draft'); },
        compressedTail: function () { return '\n' + note('fold_result'); },
        collapsed: function (names) { return note('fold_batch', { tools: names || [] }); },
        continueNudge: function () { return note('continue'); },
        blind: function () { return note('blind'); },
        stalled: function () { return note('stalled'); },
        denied: function (name, names) { return note('denied', { tool: name, tools: names }); },
        graceDenied: function () { return note('grace_denied'); },
        reused: function (label) { return note('reused', { call: label }); },
        draftReused: function (label) { return note('reused', { call: label, draft: true }); },
        resultPrefix: function () { return ''; },
        truncated: function () { return note('truncated'); },
        textTail: function () { return ''; },
        finale: function (why, ws) { return note('final', { reason: why, slots: space.summary(ws) }); },
        grace: function (ws, n) { return note('grace', { rounds: n, slots: space.summary(ws) }); },
        retry: function (error) { return note('retry', { error: str(error && error.message || error) }); }
      },
      errors: {
        lengthLimit: function (detail) { return '输出达到长度上限 ' + detail; },
        noDelivery: function (r) { return '工具轮数已用完 ' + r; }
      },
      log: o.log || null,
      deliver: o.parseDelivery ? function (text) { return o.parseDelivery(text, space.files()); } : null,
      maxRevisions: o.maxRevisions == null ? 1 : Math.max(0, Math.trunc(Number(o.maxRevisions) || 0)),
      onRequest: o.onRequest, onReply: o.onReply
    });
    return Object.assign(out, { workspace: space.files(), partial: held, fallback: out.protocolFallback,
      parsed: Object.prototype.hasOwnProperty.call(out, 'parsed') ? out.parsed : out.text });
  }

  modules.runSkillAgent = runSkillAgent;
  modules.agentLoop = {
    drive: drive, request: request, normalizeConversationMessages: normalizeConversationMessages,
    plainMessages: plainMessages, cleanTraceMessage: cleanTraceMessage, sanitizeCheckpointMessages: sanitizeCheckpointMessages,
    appendUserTurn: appendUserTurn, echoedCallMessage: echoedCallMessage,
    run: runAgentLoop, fitContext: fitContext, estimateRequest: estimateRequest, continuable: continuable, BLIND_CLAIM: BLIND_CLAIM,
    slotWorkspace: slotWorkspace
  };
})(globalThis);
