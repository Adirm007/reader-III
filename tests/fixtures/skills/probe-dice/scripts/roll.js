const text = String(input.text || '');
let sum = 0;
for (const ch of text) sum = (sum * 31 + ch.charCodeAt(0)) % 997;
return { roll: sum % 20 + 1, stop: text.includes('测试·禁止') };
