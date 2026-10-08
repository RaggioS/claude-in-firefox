// Saved browser prompts ("shortcuts"), one Markdown file each in ~/.claude-in-firefox/shortcuts/<command>.md,
// with an optional front matter line `description: ...`. Firefox has no side panel agent, so executing one
// hands its prompt back to Claude Code.
import fs from 'node:fs';
import path from 'node:path';
import { CIF_DIR } from './paths.js';

export const SHORTCUTS_DIR = path.join(CIF_DIR, 'shortcuts');

export function listShortcuts(dir = SHORTCUTS_DIR) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[\w-]{1,60}\.md$/.test(n)).sort().slice(0, 100); } catch { return []; }
  return names.map((n) => {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, n), 'utf8').slice(0, 50000); } catch {}
    let description = '';
    const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
    if (fm) {
      description = /^description:\s*(.*)$/m.exec(fm[1])?.[1]?.trim() ?? '';
      text = text.slice(fm[0].length);
    }
    const command = n.slice(0, -3);
    return { id: command, command, description, prompt: text.trim(), isWorkflow: false };
  });
}
