// arc-tg v2 — Arc on Telegram (Supabase Edge Function, Deno). Verify JWT = OFF.
//
// What it does
//   • Reminders (from pg_cron): skips anyone who has already done it today; habit reminders get
//     ✓ Done / Skip buttons; weigh-in reminders invite a typed reply. Optional app push (ALSO_PUSH).
//   • Missed weigh-in nudge (from pg_cron, mode "weighin-check").
//   • Bot chat (Telegram webhook): tap-to-log buttons, type-to-log, /today, /help.
//
// Secrets: TG_BOT_TOKEN, TG_CHAT_PRAVIN, TG_CHAT_SWETHA, ARC_CRON_KEY, ALSO_PUSH ("on" | "off"),
//          ARC_APP_URL (the app's address, used by the "Open Arc" button)
// Built in: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//
// Calls with header x-arc-key = ARC_CRON_KEY:
//   reminder : {"persons":["pravin"],"title":"Whey protein","body":"..."}
//   nudge    : {"mode":"weighin-check","persons":["pravin"]}
//   setup    : {"mode":"setup"}         -> connects the bot chat to this function (run once)
//   status   : {"mode":"webhook-info"}  -> shows whether Telegram can reach this function
//   polling  : {"mode":"use-polling"}   -> switch off the webhook so "poll" can collect messages
//   poll     : {"mode":"poll","wait":15} -> collect and answer new chat messages (run by pg_cron)
// Telegram webhook calls (if used) carry header X-Telegram-Bot-Api-Secret-Token = ARC_CRON_KEY.

const TG = Deno.env.get("TG_BOT_TOKEN") ?? "";
const KEY = Deno.env.get("ARC_CRON_KEY") ?? "";
const ALSO_PUSH = (Deno.env.get("ALSO_PUSH") ?? "on").trim().toLowerCase() === "on";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP_URL = (Deno.env.get("ARC_APP_URL") ?? "https://pravingthub.github.io/Habits/").trim();
const CHATS: Record<string, string | undefined> = {
  pravin: Deno.env.get("TG_CHAT_PRAVIN")?.trim(),
  swetha: Deno.env.get("TG_CHAT_SWETHA")?.trim(),
};
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const DOW = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const OPEN_ROW = [{ text: "Open Arc", url: APP_URL }];

// ───────── small helpers ─────────
function json(o: unknown, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
}
export function esc(s: string) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
const n0 = (v: number) => Math.round(v).toLocaleString("en-IN");
const kgf = (v: number) => (Math.round(v * 10) / 10).toFixed(1);

// IST calendar (Arc stores ym as "YYYY-M", 1-based, not zero-padded)
export function ist(nowMs = Date.now()) {
  const d = new Date(nowMs + 330 * 60000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  const hm = String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
  return { y, m, day, ym: `${y}-${m}`, hm, dow: d.getUTCDay(), label: `${DOW[d.getUTCDay()]} ${day} ${MON[m - 1]}` };
}
// Same week window as the app: Monday-based, clipped to the month
export function weekWindow(y: number, m: number, day: number) {
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const dow = (new Date(Date.UTC(y, m - 1, day)).getUTCDay() + 6) % 7;
  const start = Math.max(1, day - dow);
  return [start, Math.min(dim, start + 6)];
}

// ───────── database (REST, service role) ─────────
async function db(path: string, init: RequestInit = {}) {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}
async function sel<T = any>(path: string): Promise<T[]> {
  const r = await db(path);
  if (!r.ok) throw new Error(`${path.split("?")[0]} read ${r.status}`);
  return r.json();
}
async function upsert(table: string, row: unknown, onConflict: string) {
  const r = await db(`${table}?on_conflict=${onConflict}`, {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error(`${table} write ${r.status} ${await r.text()}`);
}
async function insert(table: string, rows: unknown[]) {
  const r = await db(table, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
  if (!r.ok) throw new Error(`${table} write ${r.status} ${await r.text()}`);
}
async function remove(path: string) {
  const r = await db(path, { method: "DELETE" });
  if (!r.ok) throw new Error(`${path.split("?")[0]} delete ${r.status}`);
}
const q = (v: string) => encodeURIComponent(v);

type Habit = { id: string; label: string; week: number; sort: number };
async function habitsOf(who: string): Promise<Habit[]> {
  const rows = await sel<Habit>(`habits?select=id,label,week,sort&person=eq.${q(who)}&order=sort.asc`);
  return rows.map((h) => ({ ...h, week: h.week || 0 }));
}
async function goalsOf(who: string) {
  const g = (await sel(`goals?select=target,water,steps&person=eq.${q(who)}`))[0] ?? {};
  return { weight: g.target ?? 75, water: g.water ?? 3000, steps: g.steps ?? 8000 };
}

// ───────── telegram ─────────
async function tg(method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false, description: "HTTP " + r.status }));
}
async function sendTo(chat: string, html: string, rows: unknown[][] = [OPEN_ROW]) {
  return tg("sendMessage", { chat_id: chat, text: html, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: rows } });
}
function personOfChat(chatId: number | string): string | null {
  const c = String(chatId);
  for (const [who, id] of Object.entries(CHATS)) if (id && id === c) return who;
  return null;
}

// ───────── matching text to a habit ─────────
const STOP = new Set(["with","your","time","today","take","have","the","and","for","now","log","reminder","daily",
  "session","done","skip","did","just","got","this","that","min","mins","minutes","at"]);
const words = (s: string) => (String(s).toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !STOP.has(w));
const near = (a: string, b: string) => a === b || (a.length >= 3 && b.startsWith(a)) || (b.length >= 3 && a.startsWith(b));
export function matchHabit<H extends { label: string }>(text: string, habits: H[]): H | null {
  const t = words(text);
  if (!t.length) return null;
  let best: H | null = null, score = 0;
  for (const h of habits) {
    const l = words(h.label);
    const s = l.filter((w) => t.some((x) => near(w, x))).length;
    if (s > score) { score = s; best = h; }
  }
  return best;
}

// ───────── parsing what someone types ─────────
export type Parsed =
  | { k: "today" } | { k: "help" } | { k: "start" }
  | { k: "weight"; kg: number }
  | { k: "water"; ml: number }
  | { k: "steps"; count: number }
  | { k: "meal"; meal: string; items: string[] }
  | { k: "habit"; state: "done" | "skip"; name: string }
  | { k: "unknown" };
export function parseText(raw: string): Parsed {
  const s = String(raw ?? "").trim().replace(/\s+/g, " ");
  const low = s.toLowerCase();
  if (/^\/start\b/.test(low)) return { k: "start" };
  if (/^\/?help\b/.test(low)) return { k: "help" };
  if (/^\/?today\b/.test(low)) return { k: "today" };
  let m = low.match(/^(?:w|wt|weight)?\s*:?\s*(\d{2,3}(?:[.,]\d{1,2})?)\s*(?:kg|kgs)?$/);
  if (m) { const kg = parseFloat(m[1].replace(",", ".")); if (kg >= 30 && kg <= 250) return { k: "weight", kg: Math.round(kg * 10) / 10 }; }
  m = low.match(/^water\s*:?\s*([+-]?\d+(?:[.,]\d+)?)\s*(ml|l|ltr|litre|liter|litres|liters)?$/);
  if (m) {
    let v = parseFloat(m[1].replace(",", "."));
    const unit = m[2] ?? (Math.abs(v) < 10 ? "l" : "ml");
    if (unit !== "ml") v *= 1000;
    if (Math.abs(v) >= 50 && Math.abs(v) <= 6000) return { k: "water", ml: Math.round(v) };
  }
  m = low.match(/^steps?\s*:?\s*(\d[\d,]*)$/);
  if (m) { const c = parseInt(m[1].replace(/,/g, ""), 10); if (c > 0 && c < 100000) return { k: "steps", count: c }; }
  m = s.match(/^(breakfast|brunch|lunch|dinner|supper|morning snack|evening snack|snack|meal|ate)\s*[:\-–]?\s*(.+)$/i);
  if (m) {
    const items = m[2].split(/\s*[,+;]\s*|\s+&\s+/).map((x) => x.trim()).filter(Boolean).slice(0, 12);
    if (items.length) return { k: "meal", meal: m[1].toLowerCase(), items };
  }
  m = s.match(/^(done|did|skip|skipped|rest)\s+(.+)$/i);
  if (m) return { k: "habit", state: /^(skip|skipped|rest)$/i.test(m[1]) ? "skip" : "done", name: m[2] };
  return { k: "unknown" };
}

const HELP = [
  "<b>Arc on Telegram</b>",
  "Type any of these:",
  "<code>79.4</code> — today's weight",
  "<code>water 500</code> — add water (ml, or <code>water 1.5l</code>)",
  "<code>steps 9200</code> — today's steps",
  "<code>lunch: idli, sambar</code> — meal (also breakfast, snack, dinner)",
  "<code>done whey</code> / <code>skip whey</code> — tick a habit",
  "<code>/today</code> — where you stand today",
  "",
  "Habit reminders come with ✓ Done / Skip buttons.",
].join("\n");

// ───────── /today ─────────
async function todayText(who: string, now = ist()) {
  const [hab, goals, wt, wat, stp, meals] = await Promise.all([
    habitsOf(who), goalsOf(who),
    sel(`weights?select=kg&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`),
    sel(`water?select=ml&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`),
    sel(`steps?select=count&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`),
    sel(`meals?select=at,item,sort&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}&order=sort.asc`),
  ]);
  const ids = hab.map((h) => h.id);
  const [w0, w1] = weekWindow(now.y, now.m, now.day);
  const logs = ids.length
    ? await sel<{ habit_id: string; day: number; state: string }>(`logs?select=habit_id,day,state&ym=eq.${q(now.ym)}&day=gte.${w0}&day=lte.${w1}&habit_id=in.(${ids.map(q).join(",")})`)
    : [];
  const L: string[] = [`<b>Today · ${now.label}</b>`, ""];
  L.push(wt[0] ? `⚖️ Weight: <b>${kgf(+wt[0].kg)} kg</b>` : "⚖️ Weight: not logged — reply with it, e.g. <code>79.4</code>");
  const ml = wat[0]?.ml ?? 0;
  L.push(`💧 Water: <b>${n0(ml)}</b> / ${n0(goals.water)} ml${ml >= goals.water ? " ✓" : ""}`);
  const sc = stp[0]?.count;
  L.push(sc != null ? `👟 Steps: <b>${n0(sc)}</b> / ${n0(goals.steps)}${sc >= goals.steps ? " ✓" : ""}` : "👟 Steps: not logged");
  const done: string[] = [], rest: string[] = [], pending: string[] = [], weekly: string[] = [];
  for (const h of hab) {
    const todayLog = logs.find((l) => l.habit_id === h.id && l.day === now.day);
    if (h.week > 0) {
      const n = logs.filter((l) => l.habit_id === h.id && l.state !== "skip").length;
      weekly.push(`${esc(h.label)} ${n}/${h.week}${todayLog?.state === "done" ? " (today ✓)" : ""}`);
    } else if (!todayLog) pending.push(esc(h.label));
    else if (todayLog.state === "skip") rest.push(esc(h.label));
    else done.push(esc(h.label));
  }
  if (hab.length) {
    L.push("");
    if (done.length) L.push(`✅ Done: ${done.join(", ")}`);
    if (pending.length) L.push(`⏳ Pending: ${pending.join(", ")}`);
    if (rest.length) L.push(`💤 Rest day: ${rest.join(", ")}`);
    if (weekly.length) L.push(`🔁 This week: ${weekly.join(" · ")}`);
    if (!pending.length && !done.length && !rest.length && !weekly.length) L.push("No habits set up.");
    else if (!pending.length) L.push("All daily habits covered 🎉");
  }
  L.push("");
  if (meals.length) {
    const byAt: Record<string, string[]> = {};
    for (const mm of meals) (byAt[mm.at || "—"] ??= []).push(esc(mm.item));
    L.push("🍽 Meals:");
    for (const at of Object.keys(byAt).sort()) L.push(`  ${at}  ${byAt[at].join(", ")}`);
  } else L.push("🍽 Meals: none logged");
  return L.join("\n");
}

// ───────── handling a typed message ─────────
async function handleMessage(who: string, chat: string, text: string) {
  const p = parseText(text);
  const now = ist();
  const day = `${now.day} ${MON[now.m - 1]}`;
  switch (p.k) {
    case "start":
    case "help":
      return sendTo(chat, HELP);
    case "today":
      return sendTo(chat, await todayText(who, now));
    case "weight": {
      const prev = await sel(`weights?select=ym,day,kg&person=eq.${q(who)}&order=ym.desc,day.desc&limit=40`);
      await upsert("weights", { person: who, ym: now.ym, day: now.day, kg: p.kg }, "person,ym,day");
      const before = prev
        .filter((r: any) => !(r.ym === now.ym && r.day === now.day))
        .map((r: any) => { const [y, m] = String(r.ym).split("-").map(Number); return { t: Date.UTC(y, m - 1, r.day), kg: +r.kg, m, d: r.day }; })
        .sort((a: any, b: any) => b.t - a.t)[0];
      let tail = "";
      if (before) { const diff = p.kg - before.kg; tail = `\nPrevious: ${kgf(before.kg)} kg on ${before.d} ${MON[before.m - 1]} (${diff > 0 ? "+" : diff < 0 ? "−" : "±"}${kgf(Math.abs(diff))})`; }
      return sendTo(chat, `⚖️ <b>${kgf(p.kg)} kg</b> saved for ${day}.${tail}`);
    }
    case "water": {
      const cur = (await sel(`water?select=ml&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`))[0]?.ml ?? 0;
      const total = Math.max(0, cur + p.ml);
      if (total > 0) await upsert("water", { person: who, ym: now.ym, day: now.day, ml: total }, "person,ym,day");
      else await remove(`water?person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`);
      const g = (await goalsOf(who)).water;
      return sendTo(chat, `💧 ${p.ml > 0 ? "+" : "−"}${n0(Math.abs(p.ml))} ml → <b>${n0(total)}</b> / ${n0(g)} ml${total >= g ? " ✓" : ""}`);
    }
    case "steps": {
      await upsert("steps", { person: who, ym: now.ym, day: now.day, count: p.count }, "person,ym,day");
      const g = (await goalsOf(who)).steps;
      return sendTo(chat, `👟 <b>${n0(p.count)}</b> steps saved for ${day}${p.count >= g ? " — goal reached ✓" : ` (goal ${n0(g)})`}.`);
    }
    case "meal": {
      const existing = await sel(`meals?select=sort&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}&order=sort.desc&limit=1`);
      let srt = (existing[0]?.sort ?? 0) + 1;
      const rows = p.items.map((item) => ({ id: crypto.randomUUID().replace(/-/g, "").slice(0, 8), person: who, ym: now.ym, day: now.day, at: now.hm, item, sort: srt++ }));
      await insert("meals", rows);
      const name = p.meal[0].toUpperCase() + p.meal.slice(1);
      return sendTo(chat, `🍽 ${esc(name)} saved at ${now.hm}: ${p.items.map(esc).join(", ")}`);
    }
    case "habit": {
      const hab = await habitsOf(who);
      const h = matchHabit(p.name, hab);
      if (!h) return sendTo(chat, `Couldn't find a habit matching “${esc(p.name)}”. Your habits: ${hab.map((x) => esc(x.label)).join(", ") || "none"}.`);
      await upsert("logs", { habit_id: h.id, ym: now.ym, day: now.day, state: p.state }, "habit_id,ym,day");
      return sendTo(chat, `${p.state === "done" ? "✅" : "💤"} <b>${esc(h.label)}</b> marked ${p.state === "done" ? "done" : "as rest day"} for ${day}.`,
        [[{ text: "↩ Undo", callback_data: `h|${h.id}|${now.ym}|${now.day}|u` }], OPEN_ROW]);
    }
    default:
      return sendTo(chat, "I didn't catch that.\n\n" + HELP);
  }
}

// ───────── handling a button tap ─────────
async function handleCallback(who: string, cb: any) {
  const [tag, hid, ym, dayS, act] = String(cb.data ?? "").split("|");
  const chat = String(cb.message?.chat?.id ?? "");
  const mid = cb.message?.message_id;
  if (tag !== "h" || !hid || !ym || !dayS) return tg("answerCallbackQuery", { callback_query_id: cb.id });
  const owner = (await sel(`habits?select=person,label&id=eq.${q(hid)}`))[0];
  if (!owner || owner.person !== who) return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Not your habit." });
  const day = Number(dayS);
  const title = esc(String(cb.message?.text ?? owner.label).split("\n")[0]);
  const mm = Number(ym.split("-")[1]);
  const when = `${day} ${MON[mm - 1] ?? ""}`;
  if (act === "u") {
    await remove(`logs?habit_id=eq.${q(hid)}&ym=eq.${q(ym)}&day=eq.${day}`);
    await tg("editMessageText", {
      chat_id: chat, message_id: mid, parse_mode: "HTML", text: `<b>${title}</b>\n↩ Undone — not logged for ${when}.`,
      reply_markup: { inline_keyboard: [[{ text: "✓ Done", callback_data: `h|${hid}|${ym}|${day}|d` }, { text: "Skip", callback_data: `h|${hid}|${ym}|${day}|s` }], OPEN_ROW] },
    });
    return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Undone" });
  }
  const st = act === "s" ? "skip" : "done";
  await upsert("logs", { habit_id: hid, ym, day, state: st }, "habit_id,ym,day");
  await tg("editMessageText", {
    chat_id: chat, message_id: mid, parse_mode: "HTML",
    text: `<b>${title}</b>\n${st === "done" ? "✅ Done" : "💤 Skipped (rest day)"} — logged in Arc for ${when}.`,
    reply_markup: { inline_keyboard: [[{ text: "↩ Undo", callback_data: `h|${hid}|${ym}|${day}|u` }], OPEN_ROW] },
  });
  return tg("answerCallbackQuery", { callback_query_id: cb.id, text: st === "done" ? "Logged ✓" : "Skipped" });
}

// ───────── reminders from pg_cron ─────────
async function reminder(p: Record<string, unknown>, apikey: string) {
  const asked = (Array.isArray(p.persons) ? (p.persons as string[]) : []).filter((x) => x in CHATS);
  const title = String(p.title ?? "Arc"), body = String(p.body ?? "");
  const now = ist();
  const isWeigh = /weigh/i.test(title);
  const results = await Promise.all(asked.map(async (who) => {
    let habit: Habit | null = null;
    try {
      if (isWeigh) {
        const w = await sel(`weights?select=kg&person=eq.${q(who)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`);
        if (w.length) return { who, skipped: "already weighed in" };
      } else {
        habit = matchHabit(`${title} ${body}`, await habitsOf(who));
        if (habit) {
          const l = await sel(`logs?select=state&habit_id=eq.${q(habit.id)}&ym=eq.${q(now.ym)}&day=eq.${now.day}`);
          if (l.length) return { who, skipped: `${habit.label} already ${l[0].state}` };
        }
      }
    } catch (_) { /* if the check fails, remind anyway */ }
    const chat = CHATS[who];
    if (!TG || !chat) return { who, telegram: "no chat id", push: true };
    let html = `<b>${esc(title)}</b>` + (body ? `\n${esc(body)}` : "");
    const rows: unknown[][] = [];
    if (habit) rows.push([{ text: "✓ Done", callback_data: `h|${habit.id}|${now.ym}|${now.day}|d` }, { text: "Skip", callback_data: `h|${habit.id}|${now.ym}|${now.day}|s` }]);
    if (isWeigh) html += `\n<i>Reply with your weight, e.g. 79.4</i>`;
    rows.push(OPEN_ROW);
    const r = await sendTo(chat, html, rows);
    return { who, telegram: r.ok ? "sent" : r.description, habit: habit?.label ?? null, push: true };
  }));
  const pushPersons = results.filter((r: any) => r.push).map((r) => r.who);
  let push: unknown = "off";
  if (ALSO_PUSH && pushPersons.length) {
    try {
      const r = await fetch(`${SB_URL}/functions/v1/arc-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey, "x-arc-key": KEY },
        body: JSON.stringify({ ...p, persons: pushPersons }),
      });
      push = r.status;
    } catch (e) { push = String(e); }
  } else if (ALSO_PUSH) push = "nobody pending";
  return { results, push };
}

// ───────── missed weigh-in nudge ─────────
type Row = { ym: string; day: number; kg: number };
export function lastWeigh(rows: Row[]) {
  let best: { t: number; kg: number } | null = null;
  for (const r of rows) {
    const [y, m] = String(r.ym).split("-").map(Number);
    if (!y || !m || !r.day || r.kg == null) continue;
    const t = Date.UTC(y, m - 1, Number(r.day));
    if (!best || t > best.t) best = { t, kg: Number(r.kg) };
  }
  return best;
}
export function nudgeText(rows: Row[], nowMs: number): string | null {
  const n = ist(nowMs);
  const todayT = Date.UTC(n.y, n.m - 1, n.day);
  const last = lastWeigh(rows);
  if (!last) return "No weigh-in logged in the last few weeks. Step on the scale and reply with your weight.";
  const days = Math.round((todayT - last.t) / 86400000);
  if (days <= 0) return null;
  const ld = new Date(last.t);
  const when = days === 1 ? "yesterday" : `on ${ld.getUTCDate()} ${MON[ld.getUTCMonth()]}`;
  const lead = days === 1 ? "No weigh-in yet today." : `No weigh-in for ${days} days.`;
  return `${lead} Last: ${last.kg} kg ${when}.`;
}
function recentYms(y: number, m: number, k = 3) {
  const out: string[] = [];
  for (let i = 0; i < k; i++) { out.push(`${y}-${m}`); m--; if (m === 0) { m = 12; y--; } }
  return out;
}
async function weighinCheck(persons: string[]) {
  const n = ist();
  const yms = recentYms(n.y, n.m);
  const results = [];
  for (const who of persons) {
    const chat = CHATS[who];
    if (!chat) { results.push({ who, skipped: "no chat id" }); continue; }
    try {
      const rows = await sel<Row>(`weights?select=ym,day,kg&person=eq.${q(who)}&ym=in.(${yms.map((x) => `"${x}"`).join(",")})`);
      const txt = nudgeText(rows, Date.now());
      if (!txt) { results.push({ who, skipped: "weighed in today" }); continue; }
      const r = await sendTo(chat, `<b>Weigh-in missed</b>\n${esc(txt)}\n<i>Reply with your weight, e.g. 79.4</i>`);
      results.push({ who, ok: !!r.ok, error: r.ok ? undefined : r.description });
    } catch (e) { results.push({ who, ok: false, error: String(e) }); }
  }
  return { mode: "weighin-check", results };
}

// ───────── one incoming Telegram update (from webhook or polling) ─────────
async function handleUpdate(u: any) {
  try {
    if (u.callback_query) {
      const who = personOfChat(u.callback_query.message?.chat?.id ?? u.callback_query.from?.id);
      if (who) await handleCallback(who, u.callback_query);
      else await tg("answerCallbackQuery", { callback_query_id: u.callback_query.id });
    } else if (u.message?.text) {
      const chat = String(u.message.chat.id);
      const who = personOfChat(chat);
      if (who) await handleMessage(who, chat, u.message.text);
    }
  } catch (e) {
    console.error("update error", e);
    const chat = u?.message?.chat?.id ?? u?.callback_query?.message?.chat?.id;
    if (chat && personOfChat(chat)) await sendTo(String(chat), "⚠️ Couldn't save that. Try again in a minute, or use the app.").catch(() => {});
    if (u?.callback_query?.id) await tg("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Couldn't save — try again" }).catch(() => {});
  }
}

// Collect messages by asking Telegram (long poll). Updates are confirmed before they are
// handled, so a retry can never log the same water or weight twice.
async function poll(wait: number) {
  const r = await tg("getUpdates", { timeout: Math.max(0, Math.min(25, wait)), allowed_updates: ["message", "callback_query"] });
  if (!r.ok) return { ok: false, error: r.description };
  const ups: any[] = r.result ?? [];
  if (!ups.length) return { ok: true, handled: 0 };
  await tg("getUpdates", { offset: ups[ups.length - 1].update_id + 1, timeout: 0, limit: 1 });
  for (const u of ups) await handleUpdate(u);
  return { ok: true, handled: ups.length };
}

// ───────── entry point ─────────
Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // 1) Telegram webhook
  const tgSecret = req.headers.get("x-telegram-bot-api-secret-token");
  if (tgSecret !== null) {
    if (!KEY || tgSecret !== KEY) return json({ error: "unauthorized" }, 401);
    try { await handleUpdate(JSON.parse(await req.text())); } catch (e) { console.error("webhook body", e); }
    return json({ ok: true }); // always 200 so Telegram doesn't retry
  }

  // 2) Calls from pg_cron / SQL editor
  if (!KEY || req.headers.get("x-arc-key") !== KEY) return json({ error: "unauthorized" }, 401);
  let p: Record<string, unknown> = {};
  try { p = await req.json(); } catch { /* empty body */ }
  const apikey = req.headers.get("apikey") ?? "";

  if (p.mode === "setup") {
    const url = `${SB_URL}/functions/v1/arc-tg${apikey ? `?apikey=${encodeURIComponent(apikey)}` : ""}`;
    const hook = await tg("setWebhook", { url, secret_token: KEY, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
    const cmds = await tg("setMyCommands", { commands: [{ command: "today", description: "Where you stand today" }, { command: "help", description: "What you can type" }] });
    return json({ setWebhook: hook, setMyCommands: cmds, info: await tg("getWebhookInfo", {}) });
  }
  if (p.mode === "webhook-info") return json(await tg("getWebhookInfo", {}));
  if (p.mode === "use-polling") return json({ deleteWebhook: await tg("deleteWebhook", { drop_pending_updates: false }), info: await tg("getWebhookInfo", {}) });
  if (p.mode === "poll") return json(await poll(Number(p.wait ?? 15)));
  if (p.mode === "weighin-check") {
    const asked = (Array.isArray(p.persons) ? (p.persons as string[]) : []).filter((x) => x in CHATS);
    return json(await weighinCheck(asked.length ? asked : ["pravin", "swetha"]));
  }
  return json(await reminder(p, apikey));
});
