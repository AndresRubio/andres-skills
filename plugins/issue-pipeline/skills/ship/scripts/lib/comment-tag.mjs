// The hidden JSON tag that ends a pipeline comment, and the cleaning of model-written text around it.

// Text a model wrote, made safe for a comment: one line, and no comment opener, so it cannot start a
// second tag that a parser would take for the real one.
export const cleanLine = (text) => String(text).replace(/[\r\n]+/g, ' ').replace(/<!--/g, '<!-\u200b-');

// `-->` inside a value is escaped, so nothing in the data closes the comment early.
export const hiddenTag = (name, data) => `<!-- ${name} ${JSON.stringify(data).replace(/-->/g, '--\\u003e')} -->`;

// The data of the tag that ends the text, or null. Linear: the last opener, closed by ` -->` at the very
// end, with no regex to backtrack.
export function readHiddenTag(name, body) {
  const text = String(body).trimEnd();
  const open = `<!-- ${name} `;
  const start = text.lastIndexOf(open);
  if (start === -1 || !text.endsWith(' -->')) return null;
  const json = text.slice(start + open.length, text.length - 4);
  if (!json.startsWith('{') || !json.endsWith('}')) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
