import assert from 'node:assert/strict';

/*
 * Gemini / Vertex 的 responseSchema 与 function_declarations.parameters 收得下的形状：OpenAPI 子集，按真会 400 的规则写。
 * enum 只收非空字符串（报错原文：enum[0] (TYPE_STRING)），对象必须列出属性，数组必须写 items，没有 additionalProperties、
 * const、类型数组和 null 类型。
 */
const ALLOWED = new Set(['type', 'description', 'nullable', 'enum', 'properties', 'required', 'items', 'minItems', 'maxItems', 'minimum', 'maximum', 'anyOf']);
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array']);

export function assertGeminiSchema(node, at = '$') {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), at + ' 必须是对象');
  for (const key of Object.keys(node)) assert.ok(ALLOWED.has(key), at + ' 带了 Gemini 不认的 ' + key);
  if (node.anyOf !== undefined) {
    assert.ok(Array.isArray(node.anyOf) && node.anyOf.length > 1, at + '.anyOf 至少两支');
    assert.equal(node.type, undefined, at + ' 的 anyOf 不和 type 并用');
    node.anyOf.forEach((branch, index) => assertGeminiSchema(branch, `${at}.anyOf[${index}]`));
    return;
  }
  assert.ok(TYPES.has(node.type), at + ' 的 type 不合法：' + JSON.stringify(node.type));
  if (node.enum !== undefined) {
    assert.equal(node.type, 'string', at + ' 的 enum 只能用在 string 上');
    assert.ok(node.enum.length && node.enum.every((value) => typeof value === 'string' && value !== ''), at + ' 的 enum 只收非空字符串');
  }
  if (node.minimum !== undefined || node.maximum !== undefined) assert.ok(node.type === 'number' || node.type === 'integer', at + ' 的数值范围用在了 ' + node.type);
  if (node.minItems !== undefined || node.maxItems !== undefined) assert.equal(node.type, 'array', at + ' 的条数范围用在了 ' + node.type);
  if (node.type === 'object') {
    const keys = Object.keys(node.properties || {});
    assert.ok(keys.length, at + ' 是没列属性的对象');
    assert.ok(keys.every(Boolean), at + ' 有空键名');
    for (const key of node.required || []) assert.ok(keys.includes(key), at + ' 的 required 引用了不存在的 ' + key);
    keys.forEach((key) => assertGeminiSchema(node.properties[key], `${at}.${key}`));
  } else {
    assert.equal(node.properties, undefined, at + ' 不是对象却带 properties');
    assert.equal(node.required, undefined, at + ' 不是对象却带 required');
  }
  if (node.type === 'array') assertGeminiSchema(node.items, at + '[]');
  else assert.equal(node.items, undefined, at + ' 不是数组却带 items');
}
