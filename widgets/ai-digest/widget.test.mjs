// Runs widget.js against data.sample.json in the stand-in runtime (../runtime.mjs).
// node --test 'widgets/**/*.test.mjs'
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadWidget } from "../runtime.mjs";

const here = file => fileURLToPath(new URL(file, import.meta.url));
const WIDGET = here("widget.js");
const sample = JSON.parse(readFileSync(here("data.sample.json"), "utf8"));
const settings = JSON.parse(readFileSync(here("widget.json"), "utf8"));

// Widths and heights in dp, from the smallest cell of each size to a tablet's.
const SIZES = {
  small: [[110, 110], [150, 150], [180, 180]],
  wide: [[250, 110], [300, 140], [350, 180], [420, 200], [560, 200]],
  tall: [[140, 300], [180, 360], [200, 420]],
  large: [[300, 300], [350, 400], [420, 500], [560, 600]],
};
// The sample is from Thursday 17 December. By Tuesday the 22nd two weekday runs are missed.
const THURSDAY = Date.parse("2026-12-17T09:30:00+01:00");
const MONDAY = Date.parse("2026-12-21T09:30:00+01:00");
const TUESDAY = Date.parse("2026-12-22T09:30:00+01:00");

const DATA = {
  sample,
  "no data yet": null,
  "wrong types": { at: 5, day: 7, stories: "x", topics: [99, -1, 1.5, "2"], runs: [null, { n: "3" }, { day: 1, n: -4 }], page: "https://example.com/", today: [{}, { text: "  x  ", topic: 42, url: "javascript:alert(1)" }], mails: "x" },
  "odd mails": { ...sample, mails: [null, { subject: "a" }, { subject: "b", id: "same" }, { subject: "c", id: "same", at: "never", url: "https://example.com/" }, { subject: " ", id: "blank" }] },
};

async function draw(data, { size, width, height, now = THURSDAY, fontScale = 1, locale = "en-US", hours = 24, state = {} }) {
  const run = loadWidget(WIDGET, data);
  const ctx = { size, width, height, fontScale, now, locale, timeZone: "Europe/Madrid", units: { hours }, state: structuredClone(run.widget.initialState) };
  await run.widget.load(ctx);
  Object.assign(ctx.state, state);
  run.widget.render(ctx);
  run.widget.timeline(ctx);
  return run;
}

test("every size, view and state of the data draws without an error or a bad number", async () => {
  const failures = [];
  for (const [label, data] of Object.entries(DATA)) {
    for (const [size, cells] of Object.entries(SIZES)) {
      const views = [{}, { view: { [size]: "mail" } }, { open: { [size]: { today: true } } }, { open: { [size]: { id: sample.mails[0].id } } }, { open: { [size]: { id: "gone" } } }];
      for (const [width, height] of cells) {
        for (const now of [THURSDAY, TUESDAY]) {
          for (const [fontScale, locale, hours] of [[1, "en-US", 12], [1.3, "es-ES", 24]]) {
            for (const state of views) {
              const where = `${label}, ${size} ${width}x${height}, ${new Date(now).toISOString().slice(0, 10)}, font ${fontScale}, ${JSON.stringify(state)}`;
              try {
                const run = await draw(data, { size, width, height, now, fontScale, locale, hours, state });
                const junk = run.texts.filter(t => /undefined|NaN|\[object/.test(t));
                if (run.problems.length || junk.length) failures.push(`${where}: ${[...new Set([...run.problems, ...junk])].join("; ")}`);
              } catch (error) {
                failures.push(`${where}: ${error.message}`);
              }
            }
          }
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("the large size shows the sample run and its mail", async () => {
  const { texts } = await draw(sample, { size: "large", width: 350, height: 400 });
  for (const words of ["28 stories", "+2 updates · today", `${sample.topics.length} of 11 topics`, "6 mails · 6 unread", "Stories per run"]) assert.ok(texts.includes(words), `no "${words}" in ${JSON.stringify(texts)}`);
  for (const mail of sample.mails) assert.ok(texts.includes(mail.subject), `no row for "${mail.subject}"`);
});

test("a tap on a mail shows its summary, a tap on the head shows the stories by topic", async () => {
  const mail = sample.mails[2];
  const opened = await draw(sample, { size: "large", width: 350, height: 400, state: { open: { large: { id: mail.id } } } });
  assert.ok(opened.texts.includes(mail.from));
  // The reading view draws a summary one sentence per row.
  for (const sentence of mail.summary.split(/(?<=[.;!?])\s+/)) assert.ok(opened.texts.includes(sentence), `no row for "${sentence}"`);
  const stories = await draw(sample, { size: "tall", width: 180, height: 360, state: { open: { tall: { today: true } } } });
  for (const topic of ["Agents", "Model releases", "Tools and developer experience"]) assert.ok(stories.texts.includes(topic), `no "${topic}" heading`);
});

test("the data shows its age once two weekday runs are missed", async () => {
  const monday = await draw(sample, { size: "large", width: 350, height: 400, now: MONDAY });
  assert.ok(!monday.texts.some(t => / days? old/.test(t)), "a weekend is no missed run");
  const tuesday = await draw(sample, { size: "large", width: 350, height: 400, now: TUESDAY });
  assert.ok(tuesday.texts.includes("5 days old"));
});

// The widget turns a link it doesn't trust into null. What the app does with a null link
// is not tested here; this test skips them.
test("links go only to the hosts widget.json names, whatever the data holds", async () => {
  const strays = [], seen = new Set();
  for (const [label, data] of Object.entries(DATA)) {
    for (const [size, cells] of Object.entries(SIZES)) {
      const [width, height] = cells.at(-1);
      for (const state of [{}, { view: { [size]: "mail" } }, { open: { [size]: { today: true } } }, { open: { [size]: { id: sample.mails[0].id } } }]) {
        const { links } = await draw(data, { size, width, height, state });
        for (const url of links.filter(link => link != null)) {
          const host = URL.canParse(url) && new URL(url).protocol === "https:" ? new URL(url).hostname : null;
          if (!settings.hosts.includes(host)) strays.push(`${label}, ${size}: ${url}`);
          else if (label === "sample") seen.add(host);
        }
      }
    }
  }
  assert.deepEqual(strays, []);
  assert.deepEqual([...seen].sort(), [...settings.hosts].sort(), "the sample links to every host widget.json names");
});

test("the sample has the keys the widget reads and fits the refresh task's size limit", () => {
  const { widget } = loadWidget(WIDGET, null);
  const read = Object.keys(widget.initialState).filter(key => key !== "view" && key !== "open");
  assert.deepEqual(Object.keys(sample).sort(), read.sort());
  assert.ok(readFileSync(here("data.sample.json")).length < 16000);
});
