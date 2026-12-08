import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const registry = 'src/agent/skill-copy.js';
const sandbox = {};
vm.runInNewContext(fs.readFileSync(path.join(root, registry), 'utf8'), sandbox);
const slots = sandbox.__ReaderIIIModules.SKILL_COPY;
const uses = new Map(Object.keys(slots).map(key => [key, new Set()]));
const errors = [];
const namespaces = /^(?:ui|guide|readme|docs|prompt|tool|kb|slash)\./;
const excluded = new Set(['.git','dist','node_modules','tests','companion']);
function walk(dir) {
  for (const item of fs.readdirSync(path.join(root, dir), {withFileTypes:true})) {
    const file = [dir, item.name].filter(Boolean).join('/');
    if (excluded.has(item.name) || item.name.startsWith('交接-')) continue;
    if (item.isDirectory()) { walk(file); continue; }
    if (!/\.(?:js|mjs|md|json|html)$/.test(file) || file === registry || file === 'tools/copy-slots.mjs') continue;
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const where = file + ':' + (i + 1);
      const record = key => { if (uses.has(key)) uses.get(key).add(where); else errors.push(where + ' · ' + key); };
      for (const m of line.matchAll(/⟦待写:([\w.-]+)⟧/g)) record(m[1]);
      for (const m of line.matchAll(/[\"']([a-z][\w.-]+)[\"']/g)) {
        if (namespaces.test(m[1]) && !m[1].endsWith('.') && (uses.has(m[1]) || /(?:copy|note|promptText)\(/.test(line))) record(m[1]);
      }
      if (file.endsWith('agent-loop.js')) for (const m of line.matchAll(/\bnote\('(\w+)'/g)) record('prompt.agent.' + m[1]);
      // 从工具定义的实际参数表展开动态拼接的键；删除定义后，对应登记会成为未使用项。
      if (file === 'src/agent/skill-entries.js' || file === 'src/agent/agent-loop.js') {
        const tool = /\b(?:def|add)\('(draft_\w+|skill_\w+)',\s*\[/.exec(line);
        if (tool) {
          record('tool.' + tool[1] + '.summary');
          const parameters = file.endsWith('skill-entries.js')
            ? [...line.matchAll(/\['(\w+)','(?:string|boolean|json|number)'/g)].map(m => m[1])
            : [...line.slice(line.indexOf('['), line.indexOf(']')).matchAll(/'(\w+)'/g)].map(m => m[1]);
          for (const parameter of parameters) record('tool.' + tool[1] + '.param.' + parameter);
        }
      }
    });
  }
}
walk('');
const out = ['# Skill 待写文案清单', '', '| Key | 使用位置 | 受众 | 用途 | 字数上限 | 变量 | 格式 | 静态前缀 | 参考 |', '|---|---|---|---|---|---|---|---|---|'];
let remaining = 0;
for (const [key, sites] of uses) {
  const row = slots[key];
  if (!sites.size) process.stderr.write('警告：未找到引用 ' + key + '\n');
  if (row.text.includes('⟦待写:')) remaining++;
  const cells = [key, [...sites].join('、') || row.where, row.for, row.purpose, row.limit ?? '不限', row.vars.join('、') || '无', row.format, row.staticPrefix ? '是' : '否', row.ref];
  out.push('| ' + cells.map(x => String(x).replace(/\|/g, '\\|')).join(' | ') + ' |');
}
out.push('', '已登记 ' + uses.size + ' 项，待填写 ' + remaining + ' 项。', '');
if (process.argv.includes('--out')) fs.writeFileSync(path.resolve(root, process.argv[process.argv.indexOf('--out')+1]), out.join('\n'));
else process.stdout.write(out.join('\n'));
if (errors.length) process.stderr.write('未登记：\n' + errors.join('\n') + '\n');
if (errors.length || process.argv.includes('--strict') && remaining) process.exitCode = 1;
