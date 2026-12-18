// AI Digest: what the last ai-digest run took in, and the AI newsletters in Gmail. A weekday scheduled task writes data.json.
// A tap on a mail or on the digest opens a reading view inside the widget.
const M = Modifier, { Normal, SemiBold, Bold } = FontWeight;
const K = { ground: ColorProvider("#5B34A8", "#2F1B5C"), ink: ColorProvider("#FFFFFF", "#FFFFFF"), soft: ColorProvider("#CEC2E5", "#C6C1D3"), muted: ColorProvider("#C7BAE1", "#AAA2BC"), box: ColorProvider("#472983", "#42306B"), line: ColorProvider("#9981C9", "#7E729A"), accent: ColorProvider("#D8F57A", "#D8F57A"), onAccent: ColorProvider("#2F1B5C", "#2F1B5C"), track: ColorProvider("#7757B7", "#524278") };
const SITE = "https://andresrubio.github.io/ai-digest/", MAIL = "https://mail.google.com/";
const TOPICS = [["Agents", "Agents"], ["Apps", "Applications"], ["Robots", "Embodied AI and robotics"], ["Evals", "Evals and benchmarks"], ["Business", "Industry and business"], ["Infra", "Infrastructure"], ["Models", "Model releases"], ["Papers", "Research papers"], ["Safety", "Safety and policy"], ["Tools", "Tools and developer experience"], ["Training", "Training and RL"]];

// SYSTEM
const edge = ctx => (ctx.width < 150 || ctx.height < 130 ? 16 : 20);
const say = (text, size, weight, color, m = M, more) => Text(String(text), m, { fontSize: size, fontWeight: weight, color, letterSpacing: 0, maxLines: 1, overflow: TextOverflow.Ellipsis, ...(more?.maxLines > 1 && size < 20 ? { lineHeight: size * 1.3 } : {}), ...more });
const heroSize = (value, room, most = 34) => [48, 34, 28].find(s => s <= most && [...String(value)].reduce((w, c) => w + (/[a-z .,:]/.test(c) ? 0.52 : c > "⹿" ? 1 : 0.6), 0) * s <= room * 0.92) ?? 20;
const text = v => (typeof v === "string" ? v.trim() : "");
const num = v => (typeof v === "number" && isFinite(v) ? Math.max(0, Math.round(v)) : 0);
const clauses = t => String(t).split(/(?<=[.;!?])\s+/).map(c => c.trim()).filter(c => c);   // a long text read as its own sentences, each whole

// DATES
const DAY = 86400000;
const dayAt = (year, month, day) => Date.UTC(year, month - 1, day) / DAY;
const FORMATS = new Map(), formatOf = (locale, options) => { const key = locale + JSON.stringify(options); if (!FORMATS.has(key)) FORMATS.set(key, new Intl.DateTimeFormat(locale, options)); return FORMATS.get(key); };
const dayOf = (when, zone) => {
  if (typeof when === "string" && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?$/.test(when)) return dayAt(+when.slice(0, 4), +when.slice(5, 7), +when.slice(8, 10));
  if (typeof when === "number" && Math.abs(when) < 1e7) return when;
  const date = new Date(typeof when === "number" && when >= 1e9 && when < 4e9 ? when * 1000 : when ?? NaN), p = {};
  if (isNaN(date)) return NaN;
  for (const { type, value } of formatOf("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date)) p[type] = +value;
  return dayAt(p.year, p.month, p.day);
};
const partsOf = day => { const d = new Date(day * DAY); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, n: d.getUTCDate(), weekday: d.getUTCDay() }; };
const sayDay = (day, locale, options = { weekday: "short", month: "short", day: "numeric" }) => formatOf(locale, { ...options, timeZone: "UTC" }).format(new Date(day * DAY));
const count = (n, one, many = one + "s") => n + " " + (+n === 1 ? one : many);
const midnights = (now, n = 3) => Array.from({ length: n }, (_, i) => { const d = new Date(now); return { at: new Date(d.getFullYear(), d.getMonth(), d.getDate() + i + 1).getTime() + 1000, state: {} }; });

widget = {
  initialState: { at: 0, day: "", stories: 0, updates: 0, topics: [], runs: [], page: "", today: [], mails: [], view: {}, open: {} },
  refreshMinutes: 720,
  async load(ctx) {
    const d = storage.get("data", null), s = ctx.state, ok = d && typeof d === "object";
    const at = ok && typeof d.at === "string" ? Date.parse(d.at) : NaN;
    s.at = isNaN(at) ? 0 : at;
    s.day = ok ? text(d.day) : "";
    s.stories = ok ? num(d.stories) : 0;
    s.updates = ok ? num(d.updates) : 0;
    s.topics = (ok && Array.isArray(d.topics) ? d.topics : []).filter(i => Number.isInteger(i) && i >= 0 && i < TOPICS.length);
    s.runs = (ok && Array.isArray(d.runs) ? d.runs : []).filter(r => r && typeof r.n === "number").slice(-12).map(r => ({ day: text(r.day), n: num(r.n) }));
    s.page = ok && text(d.page).startsWith(SITE) ? text(d.page) : "";
    s.today = (ok && Array.isArray(d.today) ? d.today : []).filter(t => t && text(t.text)).slice(0, 11).map(t => ({
      topic: Number.isInteger(t.topic) && t.topic >= 0 && t.topic < TOPICS.length ? t.topic : -1, text: text(t.text), url: text(t.url).startsWith(SITE) ? text(t.url) : null }));
    const seen = new Set();
    s.mails = (ok && Array.isArray(d.mails) ? d.mails : []).filter(m => m && text(m.subject)).slice(0, 30).map((m, i) => {
      let id = text(m.id) || "m" + i; while (seen.has(id)) id += "+"; seen.add(id);
      const url = text(m.url), t = Date.parse(m.at);
      return { id, from: text(m.from), subject: text(m.subject), short: text(m.short) || text(m.subject), summary: text(m.summary), at: isNaN(t) ? 0 : t, unread: m.unread === true, url: url.startsWith(MAIL) ? url : null };
    });
    if (!s.view || typeof s.view !== "object") s.view = {};
    if (!s.open || typeof s.open !== "object") s.open = {};
  },
  leftOut: { wide: ["show"], tall: ["show"], large: ["show"] },
  actions: {
    show(ctx, a) { ctx.state.view = { ...(ctx.state.view || {}), [ctx.size]: a?.view === "mail" ? "mail" : "digest" }; },
    open(ctx, a) { ctx.state.open = { ...(ctx.state.open || {}), [ctx.size]: a?.id ? { id: String(a.id) } : { today: true } }; },
    close(ctx) { ctx.state.open = { ...(ctx.state.open || {}), [ctx.size]: null }; },
  },
  timeline(ctx) { return midnights(ctx.now); },
  render(ctx) {
    const s = ctx.state, W = ctx.width, H = ctx.height, E = edge(ctx), fs = ctx.fontScale, zone = ctx.timeZone;
    const small = ctx.size === "small", large = ctx.size === "large", wide = ctx.size === "wide", flat = H < 160;
    const lh = z => z * 1.17 * fs, lit = new Set(s.topics), n = s.mails.length, unread = s.mails.filter(m => m.unread).length;
    const today = dayOf(ctx.now, zone), dataDay = s.at ? dayOf(s.at, zone) : today, runDay = s.day ? dayOf(s.day, zone) : NaN;
    let missed = 0; for (let d = dataDay + 1; d < today && missed < 3; d++) { const w = partsOf(d).weekday; if (w > 0 && w < 6) missed++; }
    const old = s.at > 0 && missed >= 2, age = count(today - dataDay, "day") + " old";
    const when = isNaN(runDay) ? "" : runDay === today ? "today" : runDay === today - 1 ? "yesterday" : sayDay(runDay, ctx.locale, { weekday: "short", day: "numeric" });
    const page = s.page || SITE;
    // Lines that a text takes at size z in room dp, with room for word wrap.
    const lines = (v, z, room, most = 10) => { const c = 0.58 * z * fs, len = String(v).length * c; return len <= room * 0.95 ? 1 : Math.min(most, Math.max(1, Math.ceil(len / Math.max(c * 6, room - 3 * c)))); };
    const tall = (v, z, room, most) => lines(v, z, room, most) * (z * 1.3 * fs);
    const root = body => Surface({ color: K.ground, contentColor: K.ink }, body);
    const pad = M.fillMaxSize().padding({ horizontal: E, top: E, bottom: 8 });
    const clock = t => (dayOf(t, zone) === today ? formatOf(ctx.locale, { hour: "numeric", minute: "2-digit", hourCycle: ctx.units.hours === 12 ? "h12" : "h23", timeZone: zone }).format(new Date(t)) : sayDay(dayOf(t, zone), ctx.locale, { weekday: "short" }));

    // Head: the run's stories as the hero, its updates and day 4 under it.
    const full = s.at ? count(s.stories, "story", "stories") : "No run yet";
    const sub = !s.at ? "Weekdays at 9:14" : old ? age : "+" + count(s.updates, "update") + " · " + when;
    const headTap = s.today.length ? action("open", { today: true }) : openUrl(page);
    const label = (words, icon = true) => Row({ verticalAlignment: Alignment.CenterVertically, horizontalArrangement: Arrangement.spacedBy(6) }, icon ? Icon("library", M.size(20), { tint: K.ink }) : null, say(words, 15, Normal, K.soft));
    const heroZ = room => (s.at ? heroSize(full, room, 34) : 20);
    const heroOnly = room => say(full, heroZ(room), Bold, K.ink, M, { maxLines: 2 });
    const heroOnlyH = room => lines(full, heroZ(room), room, 2) * lh(heroZ(room));
    const subText = say(sub, 13, Normal, K.soft, M.padding({ top: 4 }), { maxLines: 3 });
    const subH = room => 4 + tall(sub, 13, room, 3);

    // The keys: 11 topics, lit when the run touched them.
    const names = TOPICS.filter((_, i) => lit.has(i)).map(t => t[1]).join(", ");
    const keysSays = names ? "Touched: " + names : "No topic touched";
    const capWords = lit.size + " of 11 topics";
    const dots = w => Dots(M.width(w).semantics({ contentDescription: keysSays }), { data: TOPICS.map((_, i) => (lit.has(i) ? 1 : 0)), columns: 11, gap: 0.3, shape: "rounded", color: K.accent });
    const capText = say(capWords, 13, Normal, K.soft, M.padding({ top: 4 }), { maxLines: 2 });
    const capH = room => 4 + tall(capWords, 13, room, 2);

    // History: stories per run, the newest lit.
    const bars = h => { const max = Math.max(1, ...s.runs.map(r => r.n)), last = s.runs.length - 1;
      return Row(M.fillMaxWidth().height(h).semantics({ contentDescription: "Stories in the last " + s.runs.length + " runs: " + s.runs.map(r => r.n).join(", ") }), { verticalAlignment: Alignment.Bottom, horizontalArrangement: Arrangement.spacedBy(4) },
        s.runs.map((r, i) => Box(M.weight(1).height(Math.max(6, r.n / max * h)).background(i === last ? K.accent : K.line, RoundedCornerShape(3))))); };

    // READING VIEW: a mail's summary, or the run's stories by topic. Back at the top start, Open at the top end.
    const opened = (s.open || {})[ctx.size], mail = opened?.id ? s.mails.find(x => x.id === opened.id) : null;
    if (mail || (opened?.today && s.today.length)) {
      const w = W - 2 * E, z = w >= 200 ? 15 : 13, side = W >= 250 && H < 200, link = mail ? mail.url : page, narrow = !side && w < 170;
      // A sentence too long for the room is read in pieces of whole words, each a row of the list.
      const room = side ? H - 24 - 40 : H - E - 8 - 50, per = Math.max(8, Math.floor((side ? w - 52 : w) / (0.62 * z * fs))), most = per * Math.max(1, Math.floor(room / (z * 1.3 * fs)) - 1);
      const pieces = t => clauses(t).flatMap(c => c.length <= most ? [c] : c.match(new RegExp("\\S.{0," + (most - 1) + "}(?=\\s|$)|\\S{1," + most + "}", "g")) ?? []);
      const disc = (icon, says, onClick, fill, ink) => FilledIconButton(M.size(40), { onClick, colors: IconButtonDefaults.filledIconButtonColors({ containerColor: fill, contentColor: ink }) }, Icon(icon, M.size(20), { bold: true, contentDescription: says }));
      const back = disc("arrowLeft", "Back", action("close"), K.box, K.ink);
      const go = link ? disc("arrowUpRight", mail ? "Open in Gmail" : "Open the digest", openUrl(link), K.accent, K.onAccent) : Box(M.size(40));
      const title = mail ? mail.from || "Mail" : full + (when && !old ? " · " + when : old ? " · " + age : "");
      const items = [
        side || narrow ? item({ key: "h" }, say(title, w < 120 ? 13 : 15, SemiBold, K.ink, M.fillMaxWidth().padding({ bottom: 6 }), { maxLines: 4 })) : null,
        ...(mail
        ? [...pieces(mail.subject).map((c, i) => item({ key: "s" + i }, say(c, z, SemiBold, K.ink, M.fillMaxWidth().padding({ bottom: 4 }), { maxLines: 12 }))),
           item({ key: "m" }, say([mail.at ? clock(mail.at) : "", mail.unread ? "unread" : ""].filter(v => v).join(" · ") || "Mail", 13, Normal, K.soft, M.fillMaxWidth().padding({ bottom: 8 }), { maxLines: 2 })),
           ...pieces(mail.summary || "No summary for this mail.").map((c, i) => item({ key: "c" + i }, say(c, z, Normal, K.ink, M.fillMaxWidth().padding({ bottom: 6 }), { maxLines: 12 })))]
        : s.today.flatMap((t, i) => [
           item({ key: "t" + i }, Row(M.fillMaxWidth().heightIn({ min: 36 }).clickable(openUrl(t.url)).padding({ top: i ? 6 : 0 }), { verticalAlignment: Alignment.CenterVertically },
             say(t.topic >= 0 ? TOPICS[t.topic][1] : "Story", 13, SemiBold, K.accent, M.weight(1), { maxLines: 3 }))),
           ...pieces(t.text).map((c, j) => item({ key: "t" + i + "." + j }, say(c, z, Normal, K.ink, M.fillMaxWidth().padding({ bottom: 4 }), { maxLines: 12 })))]))].filter(x => x);
      const reader = m => LazyColumn(m, items);
      if (side) return root(Row(M.fillMaxSize().padding({ horizontal: E, vertical: H < 110 ? 8 : 12 }), { horizontalArrangement: Arrangement.spacedBy(12) },
        Column(M.fillMaxHeight(), back, Spacer(M.weight(1)), go), reader(M.weight(1).fillMaxHeight())));
      return root(Column(pad,
        Row(M.fillMaxWidth(), { verticalAlignment: Alignment.CenterVertically, horizontalArrangement: Arrangement.spacedBy(8) }, back, narrow ? Spacer(M.weight(1)) : say(title, 15, SemiBold, K.ink, M.weight(1), { maxLines: 2 }), go),
        Spacer(M.height(10)), reader(M.weight(1).fillMaxWidth())));
    }

    // Mail rows: each text whole; the rows that fit share the list by their heights, the rest scrolls. A tap opens the mail's summary.
    const list = (m, room, width, mode) => {   // mode: "short" (short title), "mail" (subject and sender), "full" (subject, sender and time)
      if (!n) return Box(m.background(K.box, RoundedCornerShape(16)).padding(12), { contentAlignment: Alignment.Center },
        say(s.at ? "No AI mail" : "Mail comes soon", 13, Normal, K.soft, M, { maxLines: 2, textAlign: TextAlign.Center }));
      const cols = width >= 520 ? 2 : 1, rw = (width - (cols - 1) * 12) / cols - 14;
      const title = x => (mode === "short" ? x.short : x.subject), meta = x => mode === "short" ? null : mode === "mail" ? x.from || "Mail" : [x.from || "Mail", x.at ? clock(x.at) : ""].filter(v => v).join(" · ");
      const ph = s.mails.map(x => tall(title(x), 13, rw) + (meta(x) ? 4 + tall(meta(x), 13, rw, 3) : 0) + 12);
      const gh = Array.from({ length: Math.ceil(n / cols) }, (_, r) => Math.max(...ph.slice(r * cols, r * cols + cols)));
      let k = 1; while (k < gh.length && gh.slice(0, k + 1).reduce((a, b) => a + b, 0) <= room) k++;
      const share = gh.slice(0, k).reduce((a, b) => a + b, 0);
      const row = (i, x) => Row(M.fillMaxWidth().fillParentMaxHeight(gh[Math.floor(i / cols)] / share).clickable(action("open", { id: x.id })).padding({ vertical: 6 }), { verticalAlignment: Alignment.CenterVertically },
        Box(M.width(14), { contentAlignment: Alignment.CenterStart }, x.unread ? Box(M.size(8).background(K.accent, CircleShape).semantics({ contentDescription: "Unread" })) : null),
        Column(M.weight(1), { verticalArrangement: Arrangement.spacedBy(4) },
          say(title(x), 13, x.unread ? SemiBold : Normal, K.ink, M, { maxLines: 10 }),
          meta(x) ? say(meta(x), 13, Normal, K.soft, M, { maxLines: 3 }) : null));
      return cols > 1 ? LazyVerticalGrid(m, { columns: GridCells.Fixed(cols), horizontalArrangement: Arrangement.spacedBy(12) }, itemsIndexed(s.mails, { key: (i, x) => x.id }, row))
        : LazyColumn(m, itemsIndexed(s.mails, { key: (i, x) => x.id }, row), mode === "full" && s.today.length ? [
            item({ key: "today" }, say("Stories" + (when ? " · " + when : ""), 15, SemiBold, K.ink, M.fillMaxWidth().padding({ top: 14, bottom: 4 }))),
            ...s.today.map((t, i) => item({ key: "today" + i }, Column(M.fillMaxWidth().clickable(openUrl(t.url)).padding({ vertical: 6 }), { verticalArrangement: Arrangement.spacedBy(4) },
              say(t.topic >= 0 ? TOPICS[t.topic][1] : "Story", 13, SemiBold, K.accent, M, { maxLines: 2 }), say(t.text, 13, Normal, K.ink, M, { maxLines: 12 }))))] : null);
    };
    const mailWords = !n ? "AI mail" : W < 250 ? count(unread, "unread mail") : count(n, "mail") + " · " + unread + " unread";
    const mailHead = say(mailWords, 15, SemiBold, K.ink, M, { maxLines: 2 });

    // Compact cells: the digest, and a button at the foot that turns the view to the mail and back.
    const compact = small || (wide && W < 320) || (ctx.size === "tall" && W < 160 && H < 400);
    if (compact) {
      const w = W - 2 * E, toMail = !(n && (s.view || {})[ctx.size] === "mail");
      const disc = () => n ? FilledIconButton(M.size(40), { onClick: action("show", { view: toMail ? "mail" : "digest" }), colors: IconButtonDefaults.filledIconButtonColors({ containerColor: K.accent, contentColor: K.onAccent }) },
        Icon(toMail ? "email" : "arrowLeft", M.size(20), { bold: true, contentDescription: toMail ? count(n, "mail") : "Back to the digest" })) : null;
      const toggle = () => n ? Button(M.fillMaxWidth().height(40), { onClick: action("show", { view: toMail ? "mail" : "digest" }), shape: CircleShape, colors: ButtonDefaults.buttonColors({ containerColor: K.accent, contentColor: K.onAccent }), contentPadding: PaddingValues({ horizontal: 12 }) },
        w >= 130 ? [Icon(toMail ? "email" : "arrowLeft", M.size(20), { bold: true }), Spacer(M.width(6))] : null, say(toMail ? count(n, "mail") : "Digest", 15, SemiBold, K.onAccent))
        : say(s.at ? "No AI mail" : "Mail comes soon", 13, Normal, K.soft, M, { maxLines: 2 });
      const z = s.at ? 28 : 20, word = s.at ? String(s.stories) : "No run yet";
      if (wide && flat) {
        const half = w - 16 - 48;
        return root(Row(M.fillMaxSize().padding({ horizontal: E, vertical: 12 }), { verticalAlignment: Alignment.CenterVertically, horizontalArrangement: Arrangement.spacedBy(16) },
          toMail ? Column(M.weight(1).clickable(headTap), { verticalArrangement: Arrangement.spacedBy(4) }, say(full, s.at ? heroSize(full, half, 28) : 20, Bold, K.ink, M, { maxLines: 2 }), dots(Math.min(half, 132)))
            : list(M.weight(1).fillMaxHeight(), H - 24, half, "short"),
          Box(M.width(48), { contentAlignment: Alignment.Center }, n ? disc() : null)));
      }
      const body = !toMail
        ? [H >= 190 ? say(unread + " unread", 15, SemiBold, K.ink) : null, H >= 190 ? Spacer(M.height(6)) : null, list(M.weight(1).fillMaxWidth(), H - E - 8 - (H >= 190 ? lh(15) + 6 : 0) - 8 - 44, w, "short")]
        : wide
          ? [Row(M.fillMaxWidth().weight(1), { horizontalArrangement: Arrangement.spacedBy(16) },
              Column(M.weight(1).clickable(headTap), say(old ? age : "AI digest", 15, Normal, K.soft), Spacer(M.height(4)), heroOnly((w - 16) / 2)),
              Column(M.weight(1), { verticalArrangement: Arrangement.Bottom }, dots(Math.min((w - 16) / 2, 132)), capText))]
          : [Column(M.fillMaxWidth().clickable(headTap), say(old ? age : s.at ? "AI stories" : "AI digest", 15, Normal, K.soft, M, { maxLines: 2 }),
              Spacer(M.height(4)), say(word, z, Bold, K.ink, M, { maxLines: 2 }), Spacer(M.height(6)), dots(w), small ? null : capText, small ? null : subText), Spacer(M.weight(1))];
      return root(Column(pad, body, Spacer(M.height(8)), toggle(), Spacer(M.height(4))));
    }

    if (wide) {
      const inner = W - 2 * E - 16, lw = Math.max(120, Math.min(200, inner * 0.4)), rw = inner - lw, dw = Math.min(lw, 144);
      if (flat) return root(Row(M.fillMaxSize().padding({ horizontal: E, vertical: 12 }), { verticalAlignment: Alignment.CenterVertically, horizontalArrangement: Arrangement.spacedBy(16) },
        Column(M.width(lw).clickable(headTap), { verticalArrangement: Arrangement.spacedBy(4) }, say(full, s.at ? heroSize(full, lw, 28) : 20, Bold, K.ink, M, { maxLines: 2 }), dots(Math.min(lw, 132))),
        list(M.weight(1).fillMaxHeight(), H - 24, rw, "short")));
      const avail = H - E - 12, base = lh(15) + 4 + heroOnlyH(lw) + dw / 11;
      const withSub = base + subH(lw) + capH(lw) <= avail || old, withCap = base + (withSub ? subH(lw) : 0) + capH(lw) <= avail;
      return root(Row(M.fillMaxSize().padding({ start: E, end: E, top: E, bottom: 12 }), { horizontalArrangement: Arrangement.spacedBy(16) },
        Column(M.width(lw).fillMaxHeight().clickable(headTap),
          label("AI digest", lw >= 130), Spacer(M.height(4)), heroOnly(lw), withSub ? subText : null, Spacer(M.weight(1)), dots(dw), withCap ? capText : null),
        list(M.weight(1).fillMaxHeight(), avail, rw, rw >= 260 ? "full" : rw >= 200 ? "mail" : "short")));
    }

    // tall and large: the head, the keys and the history, then the mail.
    const w = W - 2 * E;
    if (!large) {
      const dw = Math.min(w, 176), head = E + lh(15) + 4 + heroOnlyH(w) + subH(w) + 12 + dw / 11 + capH(w) + 14 + tall(mailWords, 15, w, 2) + 6;
      return root(Column(pad,
        Column(M.fillMaxWidth().clickable(headTap), label("AI digest", w >= 110), Spacer(M.height(4)), heroOnly(w), subText, Spacer(M.height(12)), dots(dw), capText),
        Spacer(M.height(14)), mailHead, Spacer(M.height(6)),
        list(M.weight(1).fillMaxWidth(), H - head - 8, w, "short")));
    }
    const bw = Math.min(220, w * 0.46), lw = w - bw - 16, dw = Math.min(bw, 11 * 16);
    const right = lh(13) + 6 + 36 + 10 + dw / 11 + capH(bw), left = lh(15) + 4 + heroOnlyH(lw) + subH(lw);
    const head = E + Math.max(left, right) + 14 + tall(mailWords, 15, w, 2) + 6;
    return root(Column(pad,
      Row(M.fillMaxWidth(), { horizontalArrangement: Arrangement.spacedBy(16) },
        Column(M.weight(1).clickable(headTap), label("AI digest"), Spacer(M.height(4)), heroOnly(lw), subText),
        Column(M.width(bw), say("Stories per run", 13, Normal, K.soft), Spacer(M.height(6)), bars(36), Spacer(M.height(10)), dots(dw), capText)),
      Spacer(M.height(14)),
      Row(M.fillMaxWidth(), { verticalAlignment: Alignment.CenterVertically, horizontalArrangement: Arrangement.spacedBy(8) }, Box(M.weight(1), mailHead),
        s.today.length ? OutlinedButton(M.height(32), { onClick: headTap, shape: CircleShape, border: BorderStroke(1, K.line), colors: ButtonDefaults.outlinedButtonColors({ contentColor: K.ink }), contentPadding: PaddingValues({ horizontal: 12 }) }, say("Stories", 13, SemiBold, K.ink)) : null),
      Spacer(M.height(6)),
      list(M.weight(1).fillMaxWidth(), H - head - 8, w, "full")));
  },
};
