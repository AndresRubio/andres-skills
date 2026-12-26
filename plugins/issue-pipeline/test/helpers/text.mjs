// Finds the part of a document that a test checks. Each lookup throws when the part is missing: an
// empty string in its place would let every assert.doesNotMatch on it pass.
import assert from 'node:assert/strict';

// The text after the first `marker`, up to the next one.
export function after(text, marker) {
  const found = text.split(marker)[1];
  assert.notEqual(found, undefined, `no "${marker}" in the text`);
  return found;
}

// What `pattern` matches: its first group when it has one, else the whole match.
export function find(text, pattern) {
  const match = text.match(pattern);
  const found = match?.length > 1 ? match[1] : match?.[0];
  assert.notEqual(found, undefined, `nothing matches ${pattern}`);
  return found;
}

// The text under `## <heading>`, up to the next ## heading.
export function section(text, heading) {
  assert.ok(text.includes(`## ${heading}`), `no "## ${heading}" section in the text`);
  return after(text, `## ${heading}`).split('\n## ')[0];
}

// A top-level numbered step, up to the next one, a heading, or the end of the text.
export function step(text, n) {
  const match = text.match(new RegExp(`^${n}\\. [\\s\\S]*?(?=^\\d+\\. |^#|(?![\\s\\S]))`, 'm'));
  assert.ok(match, `no step ${n} in the text`);
  return match[0];
}
