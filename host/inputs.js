// Claude Code 2.1.323 refuses browser tool input that arrives as JSON text where a number, array or object belongs
// ("tabId": "123", "actions": "[...]") and says how to rewrite it. Other MCP clients can still send such input, and
// a string where a number belongs used to end as a misleading "not in Claude's tab group" error. The wording
// follows the CLI's "came in quotes, as a string of JSON text, and not as ..."; its closing advice is ours.
import { TOOLS } from './tools.js';

const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema.properties]));
const WANT = { number: 'a number', integer: 'a number', array: 'an array', object: 'an object' };

const isJson = (kind, v) => {
  if (typeof v !== 'string') return false;
  if (kind === 'a number') return /^\s*-?\d+(\.\d+)?\s*$/.test(v);
  try {
    const j = JSON.parse(v);
    return kind === 'an array' ? Array.isArray(j) : j !== null && typeof j === 'object' && !Array.isArray(j);
  } catch { return false; }
};

// The first value of `input` that is JSON text instead of what `props` (a tool's schema) declares, as { path, want }.
const find = (props, input, prefix) => {
  for (const [key, schema] of Object.entries(props ?? {})) {
    const want = WANT[schema?.type];
    if (want && isJson(want, input?.[key])) return { path: prefix + key, want };
  }
};

export function jsonTextProblem(name, input) {
  let hit;
  if (typeof input === 'string') hit = isJson('an object', input) ? { path: 'arguments', want: 'an object' } : undefined;
  else {
    hit = find(SCHEMAS.get(name), input, '');
    if (!hit && name === 'browser_batch' && Array.isArray(input?.actions)) {
      for (const [i, a] of input.actions.entries()) {
        hit = isJson('an object', a?.input) ? { path: `actions[${i}].input`, want: 'an object' } : find(SCHEMAS.get(a?.name), a?.input, `actions[${i}].input.`);
        if (hit) break;
      }
    }
  }
  if (!hit) return null;
  const how = hit.want === 'a number' ? 'a bare number, for example 123' : `${hit.want} itself, with no quotes and no backslash escapes`;
  return `The "${name}" tool did not run: "${hit.path}" came in quotes, as a string of JSON text, and not as ${hit.want}. Send it as ${how}, then make the call again.`;
}
