# AI Digest widget

An Android Home Screen widget for the Claude app. It shows two things at a glance:

- what the last run of [ai-digest](https://github.com/AndresRubio/ai-digest) took in: the number of stories and updates, the topics touched, and a bar for each of the last 12 runs
- the AI newsletters from the last six days in Gmail (TLDR AI, AlphaSignal, The Code, MarkTechPost, Forward Future and others), with the unread ones marked

Tap a mail or the digest to open a reading view inside the widget. Each story and mail links out to the digest site or to Gmail.

## How it works

The widget is a Claude artifact. It draws whatever `data.json` holds, and a scheduled task in Claude refreshes that file every weekday morning:

1. It clones `ai-digest` and reads `digest-routine/state/run-log.md` and the site's "What changed today" section.
2. It searches Gmail for AI newsletters from the last six days, read-only.
3. It writes a new `data.json` and publishes it to the artifact. The widget's code stays as it is.

The full prompt of that task is in [`refresh-prompt.md`](refresh-prompt.md).

## Files

| File | What it is |
|---|---|
| `widget.js` | The widget's layout and logic: small, wide, tall and large sizes, the reading view, light and dark colours. |
| `widget.json` | The widget's settings: the request it was built from, its look, the hosts it links to and its refresh schedule. |
| `data.sample.json` | A sample of the data the widget reads, from the run of 2026-12-17. Mail links point to the Gmail home page and the list is cut to six mails. |
| `refresh-prompt.md` | The prompt of the scheduled task that refreshes `data.json`. |
| `widget.test.mjs` | Runs `widget.js` against `data.sample.json` in every size and view, also with empty and malformed data, in [`../runtime.mjs`](../runtime.mjs), a stand-in for the app's widget runtime. It also checks that links go only to the hosts in `widget.json` and that the sample has the keys the widget reads. |

The artifact type's own files (`index.html`, `SKILL.md`, `artifact-type/`) belong to the Claude app and are not copied here.
