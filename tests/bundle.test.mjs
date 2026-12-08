// 单一扩展的回归：入口懒加载与重试、打包顺序与发布清单、版本检查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EXT_MODULES, CORE_MODULES, AGENT_MODULES, extBundle, releaseManifest, textHash } from '../build.mjs';
import { companionZip } from '../build/companion-zip.mjs';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function modules(files = []) {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout });
  for (const file of files) vm.runInContext(read(file), ctx, { filename: file });
  return { ctx, m: ctx.__ReaderIIIModules };
}

test('菜单入口与空闲预加载共用请求，主包下载失败后能从原入口重试', async () => {
  const scripts = [], warnings = [];
  let shortcut, idle, opens = 0;
  const window = {
    requestIdleCallback: task => { idle = task; },
    toastr: { warning: message => warnings.push(message) },
  };
  const menu = { appendChild: node => { shortcut = node.click; } };
  const document = {
    getElementById: id => id === 'extensionsMenu' ? menu : null,
    querySelector: () => scripts.find(node => !node.removed),
    head: { appendChild: node => scripts.push(node) },
    createElement: () => ({
      dataset: {}, setAttribute() {}, remove() { this.removed = true; },
      addEventListener(name, listener) { this[name] = listener; },
    }),
  };
  const code = read('index.js').replace('import.meta.url', JSON.stringify('https://example.test/reader-III/index.js?v=test'));
  vm.runInNewContext(code, { document, window, URL, console: { warn() {} } });
  idle();
  const firstClick = shortcut();
  assert.equal(scripts.length, 1);
  scripts[0].error();
  assert.equal(await firstClick, false);
  assert.match(warnings[0], /主包.*重试/);
  assert.ok(scripts[0].removed);
  const secondClick = shortcut();
  assert.equal(scripts.length, 2);
  assert.equal(scripts[1].src, 'https://example.test/reader-III/dist/reader-iii.ext.js?v=test');
  window.ReaderIII = { ready: true, agent: { open: (tab) => { assert.equal(tab, 'chat'); opens++; } } };
  scripts[1].load();
  assert.equal(await secondClick, true);
  assert.equal(await shortcut(), true);
  assert.equal(opens, 2);
  assert.equal(scripts.length, 2);
});

test('主包加载完却没有就绪的助手时报错，下次点击重新加载', async () => {
  const scripts = [], warnings = [];
  let shortcut;
  const window = { requestIdleCallback() {}, toastr: { warning: message => warnings.push(message) } };
  const document = {
    getElementById: id => id === 'extensionsMenu' ? { appendChild: node => { shortcut = node.click; } } : null,
    querySelector: () => scripts.find(node => !node.removed),
    head: { appendChild: node => scripts.push(node) },
    createElement: () => ({ dataset: {}, setAttribute() {}, remove() { this.removed = true; }, addEventListener(name, listener) { this[name] = listener; } }),
  };
  vm.runInNewContext(read('index.js').replace('import.meta.url', JSON.stringify('https://example.test/reader-III/index.js')), { document, window, URL, console: { warn() {} } });
  const click = shortcut();
  scripts[0].load();
  assert.equal(await click, false);
  assert.match(warnings[0], /主包没有初始化成功/);
  shortcut();
  assert.equal(scripts.length, 2);
});

test('扩展按依赖顺序打包，发布清单分别校验扩展文本与伴侣 ZIP 原始字节', () => {
  assert.deepEqual(EXT_MODULES, [...CORE_MODULES, ...AGENT_MODULES]);
  assert.equal(new Set(EXT_MODULES).size, EXT_MODULES.length);
  for (const name of ['src/reader-native-host.js', 'src/reader-prompt.js', 'src/reader-memory.js', 'src/agent/persona.js', 'src/agent/agent.js', 'src/agent/updates.js', 'src/agent/ui-theme.js', 'src/agent/boot.js']) assert.ok(EXT_MODULES.includes(name), name);
  assert.equal(EXT_MODULES.at(-1), 'src/agent/boot.js');
  assert.ok(EXT_MODULES.indexOf('src/agent/persona.js') < EXT_MODULES.indexOf('src/agent/agent.js'));
  const code = extBundle('1.0.0-alpha.1');
  assert.match(code, /^\/\*! Reader-III 1\.0\.0-alpha\.1 /);
  assert.match(code, /BUILD_VERSION = "1\.0\.0-alpha\.1"/);
  let last = -1;
  for (const file of EXT_MODULES) {
    const marker = `/* ==== Reader-III 模块：${file} ==== */`;
    const at = code.indexOf(marker);
    assert.ok(at > last, file);
    assert.equal(code.indexOf(marker, at + marker.length), -1, '模块不能重复：' + file);
    last = at;
  }
  const zip = companionZip(fileURLToPath(new URL('..', import.meta.url)));
  const manifest = releaseManifest({ version: '1.0.0-alpha.1', outputs: [['dist/reader-iii.ext.js', code], ['dist/reader-iii-companion.zip', zip]] });
  assert.equal(manifest.format, 2);
  assert.equal(manifest.name, 'reader-iii');
  assert.deepEqual(Object.keys(manifest.files), ['dist/reader-iii.ext.js', 'dist/reader-iii-companion.zip']);
  assert.deepEqual(manifest.files['dist/reader-iii.ext.js'], { sha256: textHash(code), bytes: Buffer.byteLength(code) });
  assert.deepEqual(manifest.files['dist/reader-iii-companion.zip'], { sha256: createHash('sha256').update(zip).digest('hex'), bytes: zip.length });
});

test('版本比较处理预发布、数字段与 build metadata，拒绝坏版本', () => {
  const { m } = modules(['src/agent/updates.js']);
  const cmp = m.compareReaderVersions;
  const versions = ['4.0.0-alpha.1', '4.0.0-alpha.2', '4.0.0-alpha.10', '4.0.0-beta.1', '4.0.0', '4.0.1', '4.1.0'];
  for (let i = 1; i < versions.length; i++) { assert.equal(cmp(versions[i - 1], versions[i]), -1); assert.equal(cmp(versions[i], versions[i - 1]), 1); }
  assert.equal(cmp('v4.1.0+abc', '4.1.0+def'), 0);
  assert.throws(() => cmp('bad', '4.1.0'), /版本号格式不对/);
});

test('checkRemote 假 fetch：顺序回退、三种版本结果、全部失败与设置持久化', async () => {
  const { m } = modules(['src/agent/updates.js']);
  m.BUILD_VERSION = '4.1.0-alpha.1'; m.isObject = (x) => x && typeof x === 'object';
  const ctx = { extensionSettings: {}, saveSettingsDebounced() {} }, seen = [];
  let response = '{"version":"4.1.0"}';
  const updater = m.createUpdater({ host: { fetch: async (url, opts) => { seen.push([url, opts.cache]); if (url.includes('bad.test')) throw new Error('offline'); return { ok: true, text: async () => response }; } } }, { context: () => ctx, localRead: () => ({}), localWrite() {} });
  updater.saveSettings({ remotes: ['https://bad.test', 'https://ok.test/'] });
  for (const [version, status] of [['4.1.0', 'newer'], ['4.1.0-alpha.1', 'same'], ['4.0.0', 'older']]) {
    response = JSON.stringify({ version });
    const result = await updater.checkRemote();
    assert.equal(result.ok, true); assert.equal(result.status, status); assert.equal(result.latest, version); assert.equal(result.current, '4.1.0-alpha.1');
    assert.equal(result.source, 'https://ok.test/'); assert.equal(result.errors.length, 1);
    assert.equal(updater.getSettings().lastCheck.status, status);
  }
  assert.deepEqual(seen.slice(0, 2), [['https://bad.test/manifest.json', 'no-store'], ['https://ok.test/manifest.json', 'no-store']]);
  for (const body of ['not json', '{}', '{"version":"broken"}']) {
    response = body; const result = await updater.checkRemote();
    assert.equal(result.ok, false); assert.equal(result.status, 'failed'); assert.equal(result.errors.length, 2);
    assert.equal(updater.getSettings().lastCheck.status, 'older', '失败不能冒充成功');
  }
  assert.throws(() => updater.saveSettings({ remotes: ['file:///tmp/x'] }), /http\(s\)/);
});
