// What every widget folder needs: its own files and a row in the root README.md,
// as scripts/check-skills.py asks of each skill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = path => fileURLToPath(new URL(path, import.meta.url));
const readme = readFileSync(here("../README.md"), "utf8");
const widgets = readdirSync(here("."), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);

test("each widget has its files and a row in the root README", () => {
  assert.ok(widgets.length, "no widget folder under widgets/");
  const missing = [];
  for (const name of widgets) {
    for (const file of ["README.md", "widget.js", "widget.json", "data.sample.json", "widget.test.mjs"]) {
      if (!existsSync(here(`${name}/${file}`))) missing.push(`widgets/${name}/${file}`);
    }
    if (!readme.includes(`](widgets/${name}/README.md)`)) missing.push(`a README.md row linking widgets/${name}/README.md`);
  }
  assert.deepEqual(missing, []);
});
