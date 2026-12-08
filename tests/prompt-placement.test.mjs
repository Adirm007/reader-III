import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../src/reader-prompt-placement.js', import.meta.url), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
function setup() {
  const local = new Map();
  const host = vm.createContext({ localStorage: { getItem: key => local.get(key), setItem: (key, value) => local.set(key, value) } });
  vm.runInContext(code, host);
  return host.__ReaderIIIModules.readerPromptPlacement;
}

test('Reader-III 自己没有固定的正文段；导演简报默认 @D 深度 1，保存与账号内其他设置共存', () => {
  const placement = setup();
  let saved = 0;
  const ctx = { extensionSettings: { reader_iii: { agent: { mode: 'card' } } }, saveSettingsDebounced() { saved++; } };
  assert.deepEqual(Array.from(placement.sections), []);
  const config = placement.placements(ctx);
  assert.deepEqual(Array.from(placement.slots, s => [s.key, config[s.key].position, config[s.key].depth, config[s.key].order, config[s.key].role]), [
    ['director', 4, 1, 300, 0]
  ]);
  Object.assign(config.director, { position: '0', role: '2', depth: '9999', order: '0' });
  placement.save(ctx, config);
  assert.equal(saved, 1);
  assert.deepEqual(ctx.extensionSettings.reader_iii.agent, { mode: 'card' });
  assert.deepEqual(plain(placement.placements(ctx).director), { enabled: true, position: 0, depth: 9999, order: 0, role: 2, outletName: '' });
  assert.equal(placement.placements({ extensionSettings: {} }).director.position, 4);
  placement.save(null, config);
  assert.equal(placement.placements(null).director.role, 2);
  assert.equal(placement.placements({ extensionSettings: {} }).director.position, 4);
});

test('注入槽的临时条目带位置、顺序、角色和深度；行为包登记的槽跟在导演之后；宏出口要有有效名字', () => {
  const placement = setup();
  const pack = placement.register('demo-slot', { label: '演示槽', position: 1, order: 50 });
  assert.ok(pack.uid >= 5);
  assert.equal(placement.register('director'), placement.slots[0]);
  const config = placement.placements(null);
  Object.assign(config.director, { order: 554, depth: 6, role: 1, outletName: '导演' });
  for (const [position] of placement.positions) {
    config.director.position = position;
    const entries = placement.entries(config, { director: '简报', 'demo-slot': '槽内容' });
    assert.equal(entries.length, 2);
    assert.equal(new Set(entries.map(e => e.world + '.' + e.uid)).size, 2);
    const brief = entries[0];
    assert.deepEqual([brief.position, brief.order, brief.role, brief.depth, brief.outletName], [position, 554, 1, 6, '导演']);
    assert.equal(brief.content, '简报');
    assert.ok(brief.constant && brief.ignoreBudget && brief.preventRecursion);
    assert.deepEqual([entries[1].comment, entries[1].content, entries[1].position, entries[1].order], ['演示槽', '槽内容', 1, 50]);
  }
  config.director.position = 7;
  for (const name of ['', '__proto__']) {
    config.director.outletName = name;
    assert.equal(placement.entries(config, { director: '简报' }).length, 0);
  }
  config['demo-slot'].enabled = false;
  assert.equal(placement.entries(config, { 'demo-slot': '槽内容' }).length, 0);
  placement.unregister('demo-slot');
  placement.unregister('director');
  assert.deepEqual(Array.from(placement.slots, s => s.key), ['director']);
});

test('损坏或缺失的设置以单个字段为单位恢复', () => {
  const placement = setup();
  const broken = placement.placements({ extensionSettings: { reader_iii: { storyPromptPlacement: {
    director: { position: -9, depth: '', order: null, role: 3, outletName: null },
  } } } });
  assert.deepEqual([broken.director.position, broken.director.depth, broken.director.order, broken.director.role, broken.director.outletName], [4, 1, 300, 0, '']);
  const outlet = placement.placements({ extensionSettings: { reader_iii: { storyPromptPlacement: {
    director: { position: 7, outletName: ' 简报  ', depth: 10000, order: 17 },
  } } } });
  assert.deepEqual([outlet.director.position, outlet.director.outletName, outlet.director.depth, outlet.director.order], [7, '简报', 1, 17]);
});
