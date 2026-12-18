// A stand-in for the Claude app's widget runtime, for the widgets' tests. It runs a
// widget.js with a stand-in for each runtime name the widgets here call, taken from
// their code rather than from the app, and records what the widget draws instead of
// drawing it:
//   texts     every string passed to Text()
//   links     every url passed to openUrl()
//   problems  a NaN, infinite or negative number passed to a Modifier or a text style
// It knows only the runtime names the widgets here use. Any other name resolves as it
// would in Node: the language's built-ins (Math, Intl, Date) work, a typo fails with a
// ReferenceError, and so do Node's own globals in NODE_ONLY, which no phone has. Web
// globals that Node also has, such as fetch, console and setTimeout, still resolve here.
// Add a name to RUNTIME when a widget starts to use a real one.
import { readFileSync } from "node:fs";

const RUNTIME = new Set([
  "Alignment", "Arrangement", "BorderStroke", "Box", "Button", "ButtonDefaults", "CircleShape",
  "ColorProvider", "Column", "Dots", "FilledIconButton", "FontWeight", "GridCells", "Icon",
  "IconButtonDefaults", "LazyColumn", "LazyVerticalGrid", "Modifier", "OutlinedButton",
  "PaddingValues", "RoundedCornerShape", "Row", "Spacer", "Surface", "Text", "TextAlign",
  "TextOverflow", "action", "item", "itemsIndexed", "openUrl", "storage",
]);
const NODE_ONLY = new Set(["Buffer", "clearImmediate", "global", "process", "require", "setImmediate"]);

const badNumbers = (where, values, problems) => {
  const walk = v => {
    if (typeof v === "number" && (!Number.isFinite(v) || v < 0)) problems.push(`${where}: ${v}`);
    else if (v && typeof v === "object" && !Array.isArray(v)) Object.values(v).forEach(walk);
  };
  values.forEach(walk);
};

// Loads widgetPath with `stored` as what storage.get("data") returns, and gives back the
// widget object with the lists above.
export function loadWidget(widgetPath, stored) {
  const texts = [], links = [], problems = [];
  // Any runtime name resolves to a node that takes any call or property, so Modifier
  // chains and Arrangement.spacedBy(8) work. A few names are watched on the way.
  const node = name => new Proxy(function () {}, {
    get: (_, key) => (typeof key === "symbol" ? undefined : node(`${name}.${key}`)),
    apply(_, __, args) {
      if (name.startsWith("Modifier.")) badNumbers(name, args, problems);
      if (name === "Text") { texts.push(args[0]); badNumbers("Text style", [args[2] ?? {}], problems); }
      if (name === "openUrl") links.push(args[0]);
      // A lazy list may draw only the rows in view; here every row is drawn.
      if (name === "itemsIndexed") { const [list, opts, row] = args; list.forEach((x, i) => { opts?.key?.(i, x); row(i, x); }); }
      return node(`${name}()`);
    },
  });
  const storage = { get: (key, fallback) => (key === "data" ? stored : fallback) };
  let widget;
  const scope = new Proxy({}, {
    has: (_, key) => key === "widget" || RUNTIME.has(key) || NODE_ONLY.has(key),
    get(_, key) {
      if (NODE_ONLY.has(key)) throw new ReferenceError(`${key} is not defined`);
      return key === "widget" ? widget : key === "storage" ? storage : typeof key === "symbol" ? undefined : node(key);
    },
    set(_, key, value) {
      if (key !== "widget") throw new TypeError(`a widget may not assign the runtime name ${key}`);
      widget = value;
      return true;
    },
  });
  // widget.js is a script that assigns the global `widget`, so it runs in sloppy mode
  // inside `with`, which is how the runtime names above reach it.
  new Function("scope", `with (scope) {\n${readFileSync(widgetPath, "utf8")}\n}`)(scope);
  if (!widget) throw new Error(`${widgetPath} assigned no widget`);
  return { widget, texts, links, problems };
}
