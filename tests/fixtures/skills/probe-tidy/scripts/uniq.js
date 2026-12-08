const lines = String(input.text || '').split('\n').filter(Boolean);
const kept = [...new Set(lines)];
return { changed: kept.length !== lines.length, text: kept.join('\n') + '\n' };
