// A stand-in for the Claude app's widget runtime, for the widgets' tests. Like the app, it
// runs widget.js in strict mode with no Node and no eval or new Function, here in a vm
// context of its own. It provides only the runtime names and members listed below, and
// records what the widget draws instead of drawing it:
//   texts     every string passed to Text()
//   links     every url passed to openUrl() (null means no tap)
//   problems  a NaN, infinite or negative number passed to a Modifier or a text style
// Any other name or member throws, as it does on the phone. The lists hold what the
// widgets here use, each name accepted on 2026-12-18 by check.mjs, the app's own widget
// checker in the android-widget-builder skill. Add a name only once that checker accepts
// it. Arguments are not checked: a wrong type or a missing parameter passes here.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const CALLS = [
  "BorderStroke", "Box", "Button", "ColorProvider", "Column", "Dots", "FilledIconButton", "Icon",
  "LazyColumn", "LazyVerticalGrid", "OutlinedButton", "PaddingValues", "RoundedCornerShape", "Row",
  "Spacer", "Surface", "Text", "action", "item", "itemsIndexed", "openUrl",
];
const VALUES = ["CircleShape"];
const MEMBERS = {
  Modifier: ["background", "clickable", "fillMaxHeight", "fillMaxSize", "fillMaxWidth", "fillParentMaxHeight", "height", "heightIn", "padding", "semantics", "size", "weight", "width"],
  Alignment: ["Bottom", "Center", "CenterStart", "CenterVertically"],
  Arrangement: ["Bottom", "spacedBy"],
  ButtonDefaults: ["buttonColors", "outlinedButtonColors"],
  FontWeight: ["Bold", "Normal", "SemiBold"],
  GridCells: ["Fixed"],
  IconButtonDefaults: ["filledIconButtonColors"],
  TextAlign: ["Center"],
  TextOverflow: ["Ellipsis"],
};

const plain = v => v && typeof v === "object" && Object.getPrototypeOf(v)?.constructor?.name === "Object";
const badNumbers = (where, values, problems) => {
  const walk = v => {
    if (typeof v === "number" && (!Number.isFinite(v) || v < 0)) problems.push(`${where}: ${v}`);
    else if (plain(v)) Object.values(v).forEach(walk);
  };
  values.forEach(walk);
};

// Loads widgetPath with `stored` as what storage.get("data") returns, and gives back the
// widget object with the lists above.
export function loadWidget(widgetPath, stored) {
  const texts = [], links = [], problems = [];
  // What a call returns: a value the widget hands on and never looks into.
  const made = name => Object.freeze({ made: name });
  // A Modifier, and every chain that grows from it, takes only Modifier's members.
  const modifier = new Proxy({}, {
    get(_, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (!MEMBERS.Modifier.includes(key)) throw new TypeError(`Modifier.${key} is not a function`);
      return (...args) => { badNumbers(`Modifier.${key}`, args, problems); return modifier; };
    },
  });
  const call = name => (...args) => {
    if (name === "Text") {
      texts.push(args.find(a => typeof a === "string"));
      badNumbers("Text style", args.filter(plain), problems);
    }
    if (name === "openUrl") links.push(args[0]);
    // The app may draw only the rows in view; here every row is drawn.
    if (name === "itemsIndexed") { const [list, opts, row] = args; list.forEach((x, i) => { opts?.key?.(i, x); row(i, x); }); }
    return made(name);
  };
  const member = (owner, key) => {
    const value = (...args) => made(`${owner}.${key}()`);
    return Object.freeze(Object.assign(value, { made: `${owner}.${key}` }));
  };
  const host = { storage: { get: (key, fallback) => (key === "data" ? stored : fallback) }, widget: undefined, Modifier: modifier };
  for (const name of CALLS) host[name] = call(name);
  for (const name of VALUES) host[name] = made(name);
  for (const [owner, keys] of Object.entries(MEMBERS)) {
    if (owner === "Modifier") continue;
    host[owner] = new Proxy(Object.fromEntries(keys.map(key => [key, member(owner, key)])), {
      get(target, key) {
        if (typeof key === "symbol" || key === "then") return undefined;
        if (!(key in target)) throw new TypeError(`${owner}.${key} is not defined`);
        return target[key];
      },
    });
  }
  const context = vm.createContext(host, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(`"use strict";\n${readFileSync(widgetPath, "utf8")}`, context, { filename: widgetPath });
  if (!context.widget) throw new Error(`${widgetPath} assigned no widget`);
  return { widget: context.widget, texts, links, problems };
}
