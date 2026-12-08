// 构建与入口：模块清单、随包默认资料、酒馆入口（菜单、/yume3、生成拦截器）、本机存储键，以及源码里不再有已移除的部分。
// 运行：node --test tests/build.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXT_MODULES, DEFAULTS_MODULE, defaultsModule, loadGenericTemplate, GENERIC_TEMPLATE_ID } from '../build.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const sources = () => fs.readdirSync(path.join(root, 'src'), { recursive: true })
  .map(String).filter(name => name.endsWith('.js')).map(name => 'src/' + name.split(path.sep).join('/')).sort();

test('酒馆入口和主包使用同一发布版本作为缓存键', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const script = read('index.js');
  const base = 'https://host.test/scripts/extensions/third-party/reader-III/';
  assert.equal(manifest.js, 'index.js?v=' + manifest.version);
  for (const file of ['package.json', 'companion/package.json']) assert.equal(JSON.parse(read(file)).version, manifest.version, file);
  for (const version of [manifest.version, '9.9.9-preview.9']) {
    const entry = new URL('index.js?v=' + version, base);
    const appended = [];
    const window = { requestIdleCallback(callback) { callback(); } };
    const document = {
      getElementById: () => null, querySelector: () => null,
      createElement: () => ({ dataset: {}, addEventListener() {} }),
      head: { appendChild: node => appended.push(node) },
    };
    vm.runInNewContext(script.replaceAll('import.meta.url', JSON.stringify(entry.href)), { URL, window, document, console });
    assert.equal(appended[0].src, base + 'dist/reader-iii.ext.js?v=' + version);
    assert.equal(window.__ReaderIIIBase, base);
  }
});

test('入口：扩展菜单与不带内容的 /yume3 打开助手对话页，带内容时让助手回答', async () => {
  const opened = [], asked = [], commands = [];
  let item = null;
  const ctx = {
    SlashCommandParser: { addCommandObject: command => commands.push(command) },
    SlashCommand: { fromProps: props => props },
  };
  const window = {
    SillyTavern: { getContext: () => ctx },
    requestIdleCallback() {},
    ReaderIII: { ready: true, agent: { open: tab => opened.push(tab), run: async (text) => { asked.push(text); return { answer: '答：' + text }; } } },
  };
  const menu = { appendChild: node => { item = node; } };
  const document = {
    getElementById: id => (id === 'extensionsMenu' ? menu : null),
    createElement: () => {
      const node = { listeners: {}, setAttribute() {}, addEventListener(type, fn) { node.listeners[type] = fn; } };
      return node;
    },
  };
  vm.runInNewContext(read('index.js').replaceAll('import.meta.url', JSON.stringify('https://host.test/index.js')), { URL, window, document, console });
  assert.equal(item.id, 'reader-iii-menu');
  assert.match(item.innerHTML, /<span>Reader-III<\/span>/);
  assert.equal(await item.listeners.click(), true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, 'yume3');
  assert.equal(await commands[0].callback({}, '  '), '');
  assert.deepEqual(opened, ['chat', 'chat']);
  assert.equal(await commands[0].callback({}, ' 你好 '), '答：你好');
  assert.deepEqual(asked, ['你好']);
  /* 别的脚本拿掉了 window.ReaderIII：菜单从主包取回正在运行的实例并挂回去，不重新加载主包。 */
  const api = window.ReaderIII;
  delete window.ReaderIII;
  window.__ReaderIIIModules = { runningReaderIII: () => api };
  assert.equal(await item.listeners.click(), true);
  assert.equal(window.ReaderIII, api);
  assert.deepEqual(opened, ['chat', 'chat', 'chat']);
});

test('宿主登记的 generate_interceptor 在懒加载前就可调用，主包就绪后转给正文注入槽', async () => {
  const manifest = JSON.parse(read('manifest.json'));
  const window = { requestIdleCallback() {} };
  const document = { getElementById: () => null };
  const code = read('index.js').replaceAll('import.meta.url', JSON.stringify('https://host.test/index.js'));
  vm.runInNewContext(code, { window, document, URL, console });
  assert.equal(manifest.generate_interceptor, 'readerIIISkillInterceptor');
  assert.equal(typeof window[manifest.generate_interceptor], 'function');
  await window[manifest.generate_interceptor]([], 1024, () => assert.fail(), 'normal');
  const args = [];
  window.ReaderIII = { ready: true, agent: { open() {} }, prompt: { intercept: (...a) => args.push(...a) } };
  await window[manifest.generate_interceptor](['x'], 8192, null, 'swipe');
  assert.deepEqual(args, [['x'], 8192, null, 'swipe']);
  /* window.ReaderIII 被拿掉后照样转给正在运行的实例 */
  const api = window.ReaderIII;
  delete window.ReaderIII;
  window.__ReaderIIIModules = { runningReaderIII: () => api };
  await window[manifest.generate_interceptor](['y'], 4096, null, 'normal');
  assert.deepEqual(args.slice(4), [['y'], 4096, null, 'normal']);
  assert.equal(window.ReaderIII, api);
});

test('模块清单：src 下每个文件都打进主包，清单里没有不存在的文件', () => {
  const listed = EXT_MODULES.filter(file => file !== DEFAULTS_MODULE);
  assert.equal(new Set(listed).size, listed.length, '模块清单里有重复');
  assert.deepEqual([...listed].sort(), sources());
});

test('源码里不再有读者核心、大厅、黑幕、语义适配与多人格', () => {
  const removed = /ReaderCore|__ReaderIIICore|loadReaderIII|\blobby\b|大厅|kuromaku|黑幕|语义适配|语义槽|七槽|adapt_variables|reader_state|unbind_slot|轻信|AGENT_PERSONAS|personas\.js/;
  for (const file of [...sources(), 'index.js', 'build.mjs']) {
    const text = read(file);
    const hit = removed.exec(text);
    assert.equal(hit, null, `${file}：${hit && text.slice(Math.max(0, hit.index - 40), hit.index + 40)}`);
    /* 本机存储一律经 modules.localKey 取 Reader-III 自己的键 */
    assert.doesNotMatch(text, /\.(?:getItem|setItem|removeItem)\(\s*['"]dream_/, file);
  }
});

test('reader-env.js：只用 Reader-III 自己的本机键，不从原版读者或 Reader-II 抄数据；网关读写新键', () => {
  const ctx = vm.createContext({ console });
  for (const file of ['src/reader-env.js', 'src/reader-llm-gateway.js']) vm.runInContext(read(file), ctx, { filename: file });
  const M = ctx.__ReaderIIIModules, K = M.localKey, store = new Map();
  ctx.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  };
  const plans = JSON.stringify({ version: 2, presets: [{ id: 'p1', name: '别处的方案', apiurl: 'https://api.example.com/v1', key: 'test-key', model: 'm-old', source: 'openai' }], defaultId: 'p1', routes: {} });
  const others = { dream_visual_theme: 'ink', dream_independent_api_v2: plans, reader_ii_visual_theme: 'summer', reader_ii_independent_api_v2: plans };
  for (const [key, value] of Object.entries(others)) store.set(key, value);
  assert.ok(M.LOCAL_KEYS.every(entry => entry[2] === false && /^reader_iii_/.test(entry[1])));
  assert.equal(K('dream_visual_theme'), 'reader_iii_visual_theme');
  assert.equal(K('dream_independent_api_v2'), 'reader_iii_independent_api_v2');
  assert.throws(() => K('dream_font_size'), /本机存储键表里没有 dream_font_size/);
  const env = M.createEnv(ctx);
  assert.equal(env.storage, ctx.localStorage);
  assert.deepEqual([...M.migrateLocalKeys(ctx.localStorage)], []);
  for (const entry of M.LOCAL_KEYS) assert.ok(!store.has(entry[1]), entry[1]);
  /* 网关：存的时候只写新键，别的扩展的键不动 */
  const llm = M.createLlmGateway(env);
  assert.equal(llm.presetKey, 'reader_iii_independent_api_v2');
  llm.saveSettings({ enabled: true, apiurl: 'https://api.example.com/v1', key: 'test-key', model: 'm-new', source: 'openai' });
  assert.equal(JSON.parse(store.get(K('dream_independent_api_v2'))).presets[0].model, 'm-new');
  for (const [key, value] of Object.entries(others)) assert.equal(store.get(key), value, '别的扩展的键不动：' + key);
});

test('随包默认资料：导演两份 Skill、Skill 编写指南与通用角色条目模板', () => {
  const sandbox = vm.createContext({});
  vm.runInContext(defaultsModule(), sandbox);
  const M = sandbox.__ReaderIIIModules;
  assert.deepEqual(Object.keys(M.READER_BUILTIN_SKILLS).sort(), ['director-patrol', 'director-planner']);
  assert.match(M.SKILL_AUTHORING, /^---\nname: skill-authoring\n/);
  const { text, settings } = loadGenericTemplate();
  assert.equal(M.READER_DEFAULT_ENTRY_TEMPLATE.id, GENERIC_TEMPLATE_ID);
  assert.equal(M.READER_DEFAULT_ENTRY_TEMPLATE.templateText, text);
  assert.equal(M.READER_DEFAULT_ENTRY_TEMPLATE.output.targetWorldbook, settings.output.targetWorldbook);
  assert.equal(M.READER_DEFAULT_ENTRY_TEMPLATE.builtin, true);
  assert.match(read('src/agent/director-wb.js'), new RegExp(`DEFAULT_TEMPLATE_ID = '${GENERIC_TEMPLATE_ID}'`));
});
