// Telegram-бот PlayPos.
// Владелец площадки входит логином и паролем из админ-панели (те же, что для активации программы)
// и смотрит отчёты: день, вчера, 7 дней, смены, кто сейчас на площадке. Данные присылает программа клиента.
// Администратор PlayPos входит почтой и паролем админ-панели: клиенты, подписки, заявки с сайта.
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { db } from "./db.js";

const TZ = "Asia/Tashkent";
const DAY = 86400000;
const STALE_MS = 30 * 60 * 1000; // данные старше 30 минут — программа не на связи

export const botToken = () => process.env.TELEGRAM_BOT_TOKEN || "";
// Секрет вебхука выводится из токена: Telegram присылает его в заголовке, чужие запросы отклоняются
export const webhookSecret = () => crypto.createHash("sha256").update("playpos-tg:" + botToken()).digest("hex").slice(0, 48);

export async function tg(method, data) {
  const r = await fetch(`https://api.telegram.org/bot${botToken()}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  return r.json().catch(() => ({}));
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (x) => Math.round(Number(x || 0)).toLocaleString("ru-RU").replace(/\s/g, " ") + " сум";
const dayKey = (t) => new Date(t).toLocaleDateString("sv-SE", { timeZone: TZ });
const dmy = (t) => new Date(t).toLocaleDateString("ru-RU", { timeZone: TZ, day: "2-digit", month: "2-digit" });
const hm = (t) => new Date(t).toLocaleTimeString("ru-RU", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });

const B = {
  today: "📊 Сегодня", yesterday: "📅 Вчера", week: "🗓 7 дней", shifts: "🧾 Смены", floor: "👧 Сейчас на площадке",
  clients: "👥 Клиенты", leads: "📨 Заявки", logout: "🚪 Выйти",
};
const kb = (rows) => ({ keyboard: rows.map((r) => r.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true });
const CLIENT_KB = kb([[B.today, B.yesterday], [B.week, B.shifts], [B.floor, B.logout]]);
const ADMIN_KB = kb([[B.clients, B.leads], [B.logout]]);
const NO_KB = { remove_keyboard: true };

const say = (chat, text, markup) => tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });

/* ---------- Отчёты клиента ---------- */
function freshness(c) {
  if (!c.report_at) return "";
  const age = Date.now() - new Date(c.report_at).getTime();
  const line = `\n\n🕒 Данные на ${dmy(c.report_at)} ${hm(c.report_at)}`;
  return age > STALE_MS ? line + "\n⚠️ Программа на площадке сейчас не на связи — свежие продажи появятся, когда на кассовом компьютере будет интернет." : line;
}

function sumDays(rep, keys) {
  const t = { kids: 0, visits: 0, bills: 0, cash: 0, card: 0, discount: 0, refunds: 0, expenses: 0 };
  for (const k of keys) for (const f of Object.keys(t)) t[f] += Number(rep.days?.[k]?.[f] || 0);
  return t;
}

function periodText(c, period) {
  const rep = c.report;
  const now = Date.now();
  const keys = period === "today" ? [dayKey(now)] : period === "yesterday" ? [dayKey(now - DAY)] : [...Array(7)].map((_, i) => dayKey(now - i * DAY));
  const t = sumDays(rep, keys);
  const title = { today: `Сегодня, ${dmy(now)}`, yesterday: `Вчера, ${dmy(now - DAY)}`, week: `7 дней (${dmy(now - 6 * DAY)} – ${dmy(now)})` }[period];
  let s = `<b>${esc(rep.venue)}</b>\n📊 <b>${title}</b>\n\n`;
  s += `👧 Детей: <b>${t.kids}</b>${t.visits !== t.kids ? ` (посещений ${t.visits})` : ""}\n`;
  s += `💰 Выручка: <b>${money(t.cash + t.card)}</b>\n   💵 Наличные: ${money(t.cash)}\n   💳 Карта: ${money(t.card)}\n`;
  s += `🧾 Оплаченных счетов: ${t.bills}\n`;
  if (t.discount) s += `🎁 Скидки: −${money(t.discount)}\n`;
  if (t.refunds) s += `↩️ Возвраты: −${money(t.refunds)}\n`;
  if (t.expenses) s += `📤 Расходы: −${money(t.expenses)}\n`;
  if (period === "today") {
    s += `\n🎠 Сейчас на площадке: <b>${rep.floor?.kids ?? 0}</b>`;
    if (rep.cashiersToday?.length) s += `\n\n👤 <b>По кассирам</b>\n` + rep.cashiersToday.map((x) => `${esc(x.name)}: ${money(x.cash + x.card)} (💵 ${money(x.cash)} · 💳 ${money(x.card)})`).join("\n");
  }
  if (period === "week") {
    s += `\n<b>По дням</b>\n` + keys.map((k) => {
      const d = sumDays(rep, [k]);
      return `${k.slice(8, 10)}.${k.slice(5, 7)}: 👧 ${d.kids} · ${money(d.cash + d.card)}`;
    }).join("\n");
  }
  return s + freshness(c);
}

function shiftsText(c) {
  const list = c.report.shifts || [];
  if (!list.length) return `<b>${esc(c.report.venue)}</b>\nСмен пока нет.` + freshness(c);
  return `<b>${esc(c.report.venue)}</b>\n🧾 <b>Последние смены</b>\n\n` + list.slice(0, 5).map((x) => {
    let s = `<b>Смена №${x.no}</b> · ${esc(x.cashier)}\n${dmy(x.opened)} ${hm(x.opened)} – ${x.closed ? `${dmy(x.closed)} ${hm(x.closed)}` : "открыта"}\n`;
    s += `👧 ${x.kids} · 💰 ${money(x.cash + x.card)} (💵 ${money(x.cash)} · 💳 ${money(x.card)})\n`;
    s += x.closed ? `Касса: ожидалось ${money(x.expected)}, факт ${money(x.counted)} ${x.diff === 0 ? "✅" : `⚠️ ${x.diff > 0 ? "+" : ""}${money(x.diff)}`}` : `В кассе сейчас должно быть ${money(x.expected)}`;
    return s;
  }).join("\n\n") + freshness(c);
}

/* ---------- Администратор PlayPos ---------- */
function clientState(c) {
  if (!c.active) return "⛔ отключён";
  if (c.lifetime) return "✅ бессрочно";
  if (!c.paid_until) return "—";
  const left = Math.ceil((new Date(c.paid_until).getTime() - Date.now()) / DAY);
  return left <= 0 ? `🔴 истёк ${dmy(c.paid_until)}` : left <= 7 ? `🟠 до ${dmy(c.paid_until)} (${left} дн.)` : `✅ до ${dmy(c.paid_until)}`;
}
async function clientsText() {
  const cs = await db()`select venue, login, active, lifetime, paid_until, last_seen_at, report from clients order by created_at desc limit 40`;
  if (!cs.length) return "Клиентов пока нет.";
  const today = dayKey(Date.now());
  return `👥 <b>Клиенты PlayPos</b> (${cs.length})\n\n` + cs.map((c) => {
    const d = c.report?.days?.[today];
    return `<b>${esc(c.venue)}</b> · ${esc(c.login)}\n${clientState(c)}${c.last_seen_at ? ` · на связи ${dmy(c.last_seen_at)} ${hm(c.last_seen_at)}` : " · программа не активирована"}` +
      (d ? `\nСегодня: 👧 ${d.kids || 0} · ${money((d.cash || 0) + (d.card || 0))}` : "");
  }).join("\n\n");
}
async function leadsText() {
  const ls = await db()`select name, phone, venue, message, done, created_at from leads order by created_at desc limit 10`;
  if (!ls.length) return "Заявок пока нет.";
  return `📨 <b>Последние заявки</b>\n\n` + ls.map((l) => `${l.done ? "✔️" : "🆕"} <b>${esc(l.name)}</b> · ${esc(l.phone)}${l.venue ? `\n${esc(l.venue)}` : ""}${l.message ? `\n«${esc(l.message)}»` : ""}\n${dmy(l.created_at)} ${hm(l.created_at)}`).join("\n\n");
}

// Новая заявка с сайта — сразу сообщение всем администраторам, вошедшим в бота
export async function notifyLead(lead) {
  if (!botToken()) return;
  const chats = await db()`select chat_id from tg_chats where admin_id is not null`;
  const text = `📨 <b>Новая заявка с сайта</b>\n${esc(lead.name)} · ${esc(lead.phone)}${lead.venue ? `\n${esc(lead.venue)}` : ""}${lead.message ? `\n«${esc(lead.message)}»` : ""}`;
  await Promise.all(chats.map((c) => say(c.chat_id, text).catch(() => {})));
}

/* ---------- Вход ---------- */
async function attemptsLocked(key) {
  const [a] = await db()`select locked_until from login_attempts where key = ${key}`;
  return a?.locked_until && new Date(a.locked_until) > new Date();
}
async function attemptFailed(key) {
  await db()`insert into login_attempts (key, fails) values (${key}, 1)
    on conflict (key) do update set fails = case when login_attempts.fails + 1 >= 5 then 0 else login_attempts.fails + 1 end,
      locked_until = case when login_attempts.fails + 1 >= 5 then now() + interval '10 minutes' else null end`;
}

async function tryLogin(chat, login, password) {
  const key = "tg:" + login.toLowerCase();
  if ((await attemptsLocked(key)) || (await attemptsLocked("tgchat:" + chat))) return { error: "Слишком много попыток. Подождите 10 минут." };
  if (login.includes("@")) {
    const [a] = await db()`select id, pass_hash from platform_admins where lower(email) = ${login.toLowerCase()}`;
    if (a && (await bcrypt.compare(password, a.pass_hash))) return { admin: a.id };
  } else {
    const [c] = await db()`select id, pass_hash from clients where lower(login) = ${login.toLowerCase()}`;
    if (c && (await bcrypt.compare(password, c.pass_hash))) return { client: c.id };
  }
  await attemptFailed(key); await attemptFailed("tgchat:" + chat);
  return { error: "Неверный логин или пароль." };
}

const WELCOME = "👋 Это бот <b>PlayPos</b> — отчёты вашей детской площадки: выручка, наличные и карта, сколько детей пришло, смены кассиров.\n\nВведите <b>логин</b> — тот же, что для активации программы PlayPos.";

/* ---------- Обработка сообщения ---------- */
export async function handleUpdate(update) {
  const m = update.message;
  if (!m || !m.chat || m.chat.type !== "private" || typeof m.text !== "string") return;
  const chat = m.chat.id, text = m.text.trim().slice(0, 200);
  const sql = db();
  let [st] = await sql`select * from tg_chats where chat_id = ${chat}`;
  if (!st) [st] = await sql`insert into tg_chats (chat_id) values (${chat}) returning *`;

  if (text === B.logout || text === "/logout") {
    await sql`update tg_chats set client_id = null, admin_id = null, step = 'login', pending_login = null, updated_at = now() where chat_id = ${chat}`;
    return say(chat, "Вы вышли. Чтобы войти снова, введите логин.", NO_KB);
  }
  if (text === "/start" && !st.client_id && !st.admin_id) {
    await sql`update tg_chats set step = 'login', pending_login = null, updated_at = now() where chat_id = ${chat}`;
    return say(chat, WELCOME, NO_KB);
  }

  // Вход: логин → пароль (сообщение с паролем бот сразу удаляет из переписки)
  if (!st.client_id && !st.admin_id) {
    if (st.step === "password" && st.pending_login) {
      tg("deleteMessage", { chat_id: chat, message_id: m.message_id }).catch(() => {});
      const r = await tryLogin(chat, st.pending_login, m.text);
      if (r.error) {
        await sql`update tg_chats set step = 'login', pending_login = null, updated_at = now() where chat_id = ${chat}`;
        return say(chat, `❌ ${r.error}\nВведите логин ещё раз.`);
      }
      await sql`update tg_chats set client_id = ${r.client || null}, admin_id = ${r.admin || null}, step = null, pending_login = null, updated_at = now() where chat_id = ${chat}`;
      await sql`delete from login_attempts where key = ${"tg:" + st.pending_login.toLowerCase()}`;
      if (r.admin) return say(chat, "✅ Вы вошли как <b>администратор PlayPos</b>.\nНовые заявки с сайта будут приходить сюда.", ADMIN_KB);
      const [c] = await sql`select * from clients where id = ${r.client}`;
      await say(chat, `✅ Вы вошли: <b>${esc(c.venue)}</b>.\nВыберите отчёт кнопками ниже.`, CLIENT_KB);
      return c.report ? say(chat, periodText(c, "today")) : say(chat, "Программа PlayPos на площадке ещё не прислала данные. Откройте её на кассовом компьютере с интернетом — отчёты появятся в течение 10 минут.");
    }
    if (text.startsWith("/")) return say(chat, WELCOME, NO_KB);
    await sql`update tg_chats set step = 'password', pending_login = ${text.slice(0, 120)}, updated_at = now() where chat_id = ${chat}`;
    return say(chat, `Логин: <b>${esc(text.slice(0, 120))}</b>\nТеперь введите <b>пароль</b> (сообщение с паролем бот сразу удалит).`);
  }

  if (st.admin_id) {
    if (text === B.leads) return say(chat, await leadsText(), ADMIN_KB);
    return say(chat, await clientsText(), ADMIN_KB);
  }

  const [c] = await sql`select * from clients where id = ${st.client_id}`;
  if (!c) {
    await sql`update tg_chats set client_id = null, step = 'login' where chat_id = ${chat}`;
    return say(chat, "Аккаунт не найден. Введите логин.", NO_KB);
  }
  if (!c.report) return say(chat, "Программа PlayPos на площадке ещё не прислала данные. Откройте её на кассовом компьютере с интернетом — отчёты появятся в течение 10 минут.", CLIENT_KB);
  const warn = c.active ? "" : "⛔ Доступ к PlayPos отключён. Обратитесь в PlayPos.\n\n";
  if (text === B.yesterday) return say(chat, warn + periodText(c, "yesterday"), CLIENT_KB);
  if (text === B.week) return say(chat, warn + periodText(c, "week"), CLIENT_KB);
  if (text === B.shifts) return say(chat, warn + shiftsText(c), CLIENT_KB);
  if (text === B.floor) return say(chat, `<b>${esc(c.report.venue)}</b>\n🎠 Сейчас на площадке: <b>${c.report.floor?.kids ?? 0}</b> детей${(c.report.floor?.visits ?? 0) !== (c.report.floor?.kids ?? 0) ? ` (посещений ${c.report.floor.visits})` : ""}` + freshness(c), CLIENT_KB);
  return say(chat, warn + periodText(c, "today"), CLIENT_KB);
}
