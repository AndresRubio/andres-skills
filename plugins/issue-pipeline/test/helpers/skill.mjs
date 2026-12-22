// Shared by the tests that read the ship skill: where it lives and how to read it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_DIR = fileURLToPath(new URL('../../skills/ship/', import.meta.url));
export const read = (rel) => readFileSync(path.join(SKILL_DIR, rel), 'utf8');
export const headings = (text) => [...text.matchAll(/^#{2,4} (.+)$/gm)].map((m) => m[1].trim());

// Every .md file under the skill, except under scripts/.
export function markdownFiles(dir = SKILL_DIR) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === 'scripts' ? [] : markdownFiles(full);
    return name.endsWith('.md') ? [full] : [];
  });
}
