#!/usr/bin/env node
/*
 * Reader-III 构建。只用 Node 标准库。
 *
 *   node build.mjs            构建扩展包，写进 dist/
 *   node build.mjs --check    只做检查，不写文件
 *
 * 浏览器里的功能都在 dist/reader-iii.ext.js（由 index.js 在酒馆就绪后加载）：
 *   运行环境与模型网关、正文注入槽（导演简报与行为包登记的槽位）、记忆、夜梦助手（Agent 内核）、分卷导演、Skill 与面板。
 *   随包内联的默认资料（reader-defaults）：导演两份 Skill（总导演 / 场记）的内置正文、Skill 编写指南与通用角色条目模板，离线时也读得到。
 * dist/reader-iii-companion.zip 单独供用户下载；发布清单记录两个文件的 SHA-256。
 * 版本号只有一个来源：manifest.json 的 version（语义化版本），构建把它写进 modules.BUILD_VERSION。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { companionZip } from './build/companion-zip.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

/* 随包默认资料由构建生成，不是源文件。 */
export const DEFAULTS_MODULE = 'reader-defaults';
const GENERATED_MODULES = new Set([DEFAULTS_MODULE]);

/* 顺序即依赖顺序：后面的模块在加载期会用到前面的。 */
export const CORE_MODULES = [
  'src/reader-env.js', 'src/reader-host-kit.js', 'src/reader-native-host.js', 'src/reader-llm-stream.js', 'src/reader-agent-transport.js',
  'src/reader-media.js', 'src/reader-task-models.js', 'src/reader-schema-dialect.js', 'src/reader-llm-gateway.js',
  /* 正文注入槽：导演简报与行为包登记的槽位 */
  'src/reader-prompt-placement.js', 'src/reader-prompt.js',
];
export const AGENT_MODULES = [
  'src/reader-memory.js',
  'src/agent/kernel.js', 'src/agent/jobs.js', 'src/agent/store.js', 'src/agent/protocol.js', 'src/agent/permissions.js', 'src/agent/vfs.js', 'src/agent/providers.js', 'src/agent/tools.js',
  'src/agent/net.js', 'src/agent/web.js', 'src/agent/device.js', 'src/agent/mcp.js', 'src/agent/connectors.js', DEFAULTS_MODULE, 'src/agent/skills.js',
  'src/agent/legacy-tools.js', 'src/agent/persona.js', 'src/agent/tool-exec.js', 'src/agent/assistant-space.js', 'src/agent/outcome-task.js', 'src/agent/outcome-packs.js', 'src/agent/outcome-replies.js', 'src/agent/outcomes.js', 'src/agent/agent.js', 'src/agent/updates.js',
  /* 分卷导演（助手的子能力，在任何聊天里都能单独开启）：纯逻辑 → 世界书建档 → 运行器。 */
  'src/agent/turns.js', 'src/agent/director-core.js', 'src/agent/director-wb.js', 'src/agent/agent-loop.js', 'src/agent/director.js', 'src/agent/director-skill.js',
  'src/agent/skill-copy.js', 'src/agent/skill-expr.js', 'src/agent/skill-schema.js',
  'src/agent/skill-packages.js', 'src/agent/skill-events.js', 'src/agent/skill-scheduler.js', 'src/agent/skill-replies.js', 'src/agent/skill-steps.js', 'src/agent/skill-runtime.js', 'src/agent/skill-entries.js',
  'src/agent/ui-theme.js', 'src/agent/ui-net.js', 'src/agent/ui-connectors.js', 'src/agent/ui-models.js', 'src/agent/ui-guide.js',
  'src/agent/ui-float.js', 'src/agent/ui-controls.js', 'src/agent/ui-spoiler.js', 'src/agent/ui-director.js', 'src/agent/ui-skills.js', 'src/agent/ui.js',
  'src/agent/ui-packs.js', 'src/agent/boot.js',
];
export const EXT_MODULES = [...CORE_MODULES, ...AGENT_MODULES];

function syntax(code, filename) {
  try { new vm.Script(code, { filename }); }
  catch (error) { throw new Error(`${filename} 语法错误：${error.message}`); }
  return code;
}

const banner = (version, what) => `/*! Reader-III ${version} · ${what} · https://github.com/Adirm007/reader-III · 许可见 LICENSE */\n`;

/* 版本号写进模块表：ReaderIII.version 与检查更新都取它。 */
export function versionModule(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`manifest.json 的版本号不是语义化版本：${version}`);
  return `(function (root) { (root.__ReaderIIIModules = root.__ReaderIIIModules || {}).BUILD_VERSION = ${JSON.stringify(version)}; })(typeof globalThis !== 'undefined' ? globalThis : window);\n`;
}

const partMarker = (kind, name) => `/* ==== Reader-III ${kind}：${name} ==== */`;

/* 把值写成能嵌进脚本的字面量：'<' 与行分隔符转义，嵌进 <script> 也不会提前结束。 */
const UNSAFE_CHARS = new RegExp('[<' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
export function jsLiteral(value) {
  return JSON.stringify(value).replace(UNSAFE_CHARS, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

/* ---------- 随包默认资料（reader-defaults） ---------- */

/*
 * 内联进扩展包的内置知识正文：名字 → 仓库里的文件。只收「功能本身要读」的那几份，
 * 其余内置知识仍按需从扩展目录取（src/agent/skills.js）。有了内联，离线、被墙、单文件加载时功能照常。
 * 导演的方法论是两份物理独立的 Skill，各管各的角色（名字与 src/agent/director-core.js 的 SKILL_NAMES 一致）：
 *   director-planner  总导演：编纲与结构重构
 *   director-patrol   场记：每轮巡检与简报
 * 运行时拿到的是「去掉 frontmatter 之后的原文」，不按标题切段，所以这里不核对标题，只核对两份都在、都有正文。
 */
export const INLINE_SKILLS = {
  'director-planner': 'knowledge/director-planner/SKILL.md',
  'director-patrol': 'knowledge/director-patrol/SKILL.md',
};

/* 一份内置 Skill 去掉 frontmatter 之后的正文（与 director-core.js 的 skillBody 同一口径）。 */
const skillBody = (text) => String(text).replace(/^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, '').trim();

/* 读一份要内联的内置 Skill：文件非空、frontmatter 里的名字与登记的一致、去掉 frontmatter 之后还有正文。 */
export function inlineSkill(name, text, file = name) {
  const source = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!source.trim()) throw new Error(`${file} 是空的`);
  const declared = /^---\n[\s\S]*?\n---/.exec(source);
  const named = declared && /^name:[ \t]*(.+)$/m.exec(declared[0]);
  if (!named || named[1].trim().replace(/^["']|["']$/g, '') !== name) throw new Error(`${file} 的 frontmatter 里应当写 name: ${name}`);
  if (!skillBody(source)) throw new Error(`${file} 只有 frontmatter，没有正文`);
  return source;
}

/* 通用角色条目模板（模板/）：导演给新角色建档、行为包按模板建档时，模板库里没有模板就用它。id 与 src/agent/director-wb.js 的 DEFAULT_TEMPLATE_ID 一致。 */
export const GENERIC_TEMPLATE_ID = 'reader-default-generic-character';
export function loadGenericTemplate(dir = '模板') {
  const strip = text => text.replace(/^\uFEFF/, '');
  const text = strip(read(join(dir, '通用角色条目模板.txt'))).trim();
  const settings = JSON.parse(strip(read(join(dir, '通用角色条目模板.设置.json'))));
  if (!text) throw new Error('通用角色条目模板.txt 是空的');
  if (!settings || settings.id !== GENERIC_TEMPLATE_ID) throw new Error(`通用角色条目模板.设置.json 的 id 应为 ${GENERIC_TEMPLATE_ID}`);
  for (const key of ['name', 'generationInstruction', 'entryNameRule']) {
    if (typeof settings[key] !== 'string' || !settings[key].trim()) throw new Error('通用角色条目模板.设置.json 缺少 ' + key);
  }
  if (!settings.output || typeof settings.output !== 'object' || !String(settings.output.targetWorldbook ?? '').trim()) {
    throw new Error('通用角色条目模板.设置.json 的 output 没有写目标世界书');
  }
  return { text, settings };
}

export function inlineDefaults() {
  const skills = {};
  for (const [name, file] of Object.entries(INLINE_SKILLS)) skills[name] = inlineSkill(name, read(file), file);
  /* 形状照模板库里的一条模板。 */
  const { text, settings } = loadGenericTemplate();
  const template = {
    id: settings.id, name: settings.name, templateText: text, generationInstruction: settings.generationInstruction,
    entryNameRule: settings.entryNameRule, output: settings.output, builtin: true,
  };
  return { skills, template };
}

/* 同一个进程里只生成一次（测试会反复打包）。 */
let defaultsCode = null;
export function defaultsModule(defaults) {
  if (!defaults && defaultsCode) return defaultsCode;
  const value = defaults || inlineDefaults();
  /* jsLiteral 把 '<' 转义掉：正文里即使写了 </script，嵌进页面也不会提前结束脚本。 */
  const code = [
    '(function (root) {',
    "  'use strict';",
    '  /* 构建生成（node build.mjs），不要手改：随包内联的默认资料。源头是 ' + Object.values(INLINE_SKILLS).join('、') + '、knowledge/skill-authoring/SKILL.md 与 模板/通用角色条目模板.*。 */',
    '  var modules = root.__ReaderIIIModules = root.__ReaderIIIModules || {};',
    '  modules.READER_BUILTIN_SKILLS = ' + jsLiteral(value.skills) + ';',
    '  modules.SKILL_AUTHORING = ' + jsLiteral(inlineSkill('skill-authoring', read('knowledge/skill-authoring/SKILL.md'))) + ';',
    '  modules.READER_DEFAULT_ENTRY_TEMPLATE = ' + jsLiteral(value.template) + ';',
    "})(typeof globalThis !== 'undefined' ? globalThis : window);",
  ].join('\n');
  /* 内联之后跑一遍读回来：每份正文都得与源文件一字不差（转义出了岔子的话，在这里就拦住，不带进产物）。 */
  const sandbox = vm.createContext({});
  vm.runInContext(syntax(code, DEFAULTS_MODULE), sandbox);
  const inlined = sandbox.__ReaderIIIModules;
  for (const [name, text] of Object.entries(value.skills)) {
    if (inlined.READER_BUILTIN_SKILLS[name] !== text) throw new Error(`内置 Skill「${name}」内联之后与源文件不一致`);
  }
  if (JSON.stringify(inlined.READER_DEFAULT_ENTRY_TEMPLATE) !== JSON.stringify(value.template)) throw new Error('通用角色条目模板内联之后与源文件不一致');
  if (!defaults) defaultsCode = code;
  return code;
}

/* 把模块按顺序拼起来；各模块之间加分号。generated 可以给出生成模块的替身（测试用）。 */
export function bundle(files, generated) {
  return files.map((file) => {
    let source;
    if (GENERATED_MODULES.has(file)) source = generated && typeof generated[file] === 'string' ? generated[file] : defaultsModule();
    else source = read(file);
    syntax(source, file);
    return `${partMarker('模块', file)}\n${source.trim()}\n;`;
  }).join('\n');
}

export function extBundle(version) {
  return syntax(banner(version, '扩展包（夜梦助手 + 分卷导演 + Skill + 记忆 + 正文注入槽）') + versionModule(version) + bundle(EXT_MODULES) + '\n', 'dist/reader-iii.ext.js');
}

const json = (value) => JSON.stringify(value, null, 2) + '\n';
const kb = (text) => `${(Buffer.byteLength(text) / 1024).toFixed(1)} KB`;

/* ---------- 发布清单 ---------- */
export const MANIFEST_FILE = 'dist/reader-iii.manifest.json';
/* 与运行时相同：UTF-8，换行统一为 LF 后算 SHA-256。 */
export const textHash = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');

export function releaseManifest({ version, outputs }) {
  const files = {};
  for (const [file, data] of outputs) {
    files[file] = { sha256: Buffer.isBuffer(data) ? createHash('sha256').update(data).digest('hex') : textHash(data), bytes: Buffer.byteLength(data) };
  }
  return { format: 2, name: 'reader-iii', version, hash: 'SHA-256（文本使用 UTF-8 与 LF，ZIP 按原始字节）', files };
}

/* 源码和 ZIP 内的伴侣都使用 manifest.json 指定的版本。 */
export const PACKAGE_FILES = ['package.json', 'companion/package.json'];

export function syncPackageVersions(version, check = false) {
  const changed = [];
  for (const file of PACKAGE_FILES) {
    const data = JSON.parse(read(file));
    if (data.version === version) continue;
    if (check) throw new Error(`${file} 的版本号（${data.version}）与 manifest.json（${version}）不一致：先跑一次 node build.mjs`);
    data.version = version;
    writeFileSync(join(ROOT, file), JSON.stringify(data, null, 2) + '\n');
    changed.push(file);
  }
  return changed;
}

function main() {
  const manifest = JSON.parse(read('manifest.json'));
  const check = process.argv.includes('--check');
  for (const file of syncPackageVersions(manifest.version, check)) console.log(`${file}  版本号同步为 ${manifest.version}`);
  const outputs = [
    ['dist/reader-iii.ext.js', extBundle(manifest.version), `${EXT_MODULES.length} 个模块`],
    ['dist/reader-iii-companion.zip', companionZip(ROOT), '后端伴侣安装包'],
  ];
  const release = releaseManifest({ version: manifest.version, outputs });
  outputs.push([MANIFEST_FILE, json(release), '发布清单']);
  const entry = 'index.js?v=' + manifest.version;
  if (manifest.js !== entry) {
    if (check) throw new Error('manifest.json 的入口与版本不一致，请先运行 node build.mjs');
    manifest.js = entry;
    writeFileSync(join(ROOT, 'manifest.json'), json(manifest));
  }
  if (!check) {
    mkdirSync(join(ROOT, 'dist'), { recursive: true });
    for (const [file, text] of outputs) writeFileSync(join(ROOT, file), text);
  }
  for (const [file, text, note] of outputs) console.log(`${file}  ${kb(text)}  (${note})`);
  console.log(check ? `检查通过（没有写文件），版本 ${manifest.version}` : `版本 ${manifest.version}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
