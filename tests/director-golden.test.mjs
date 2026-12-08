import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeNativeDirectorHost, scriptedModel, nativeReply, plain } from './director-host.mjs';

export async function capture(protocol) {
  const model = scriptedModel();
  const requests = [];
  const h = makeNativeDirectorHost({
    agentSettings: { toolProtocol: protocol, mode: 'card', approval: 'auto' },
    backend: async body => {
      const before = model.calls.length;
      const content = await model.handler({ ordered_prompts: body.messages });
      requests.push({ phase: model.calls[before].kind, messages: body.messages, tools: body.tools || [] });
      return nativeReply({ content });
    }
  });
  try {
    // 宿主的时钟、随机数不属于请求契约；固定输入确保整段请求能按字节重放。
    await h.director.ready();
    assert.equal((await h.director.activate()).done, true);
    await h.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
    const lore = { characterLore: [] };
    await h.emit('WORLDINFO_ENTRIES_LOADED', lore);
    await h.emit('GENERATION_ENDED');
    const entry = h.director.getStatus().pending[0];
    assert.equal((await h.director.confirmPendingEntry(entry.id)).ok, true);
    await h.director.patrolNow('测试·巡检');
    await h.director.restructureNow('测试·重构');
    await h.director.finish({keepEntryIds: []});
    const helper = h.model.calls.map(c => ({ phase: c.kind, messages: c.prompts, tools: [] }));
    const phases = new Set(requests.concat(helper).map(c => c.phase));
    for (const phase of ['plan','judge','restructure','archive','entry_npc']) assert.ok(phases.has(phase), phase);
    const injected = lore.characterLore.find(x => x.uid === 4);
    assert.ok(injected && injected.content);
    return plain({ requests, helper, injected });
  } finally { h.dispose(); }
}
const fixture = new URL('./fixtures/director-golden.json', import.meta.url);
for (const protocol of ['native', 'text']) test('导演请求与简报金样 · ' + protocol, async () => {
  const expected = JSON.parse(readFileSync(fixture, 'utf8'))[protocol];
  const got = await capture(protocol);
  assert.deepEqual(got, expected);
});
