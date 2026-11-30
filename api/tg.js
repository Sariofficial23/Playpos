// Telegram-бот PlayPos: сюда Telegram присылает сообщения (вебхук).
// Подключение после добавления TELEGRAM_BOT_TOKEN в Vercel: открыть /api/tg?setup=<SETUP_TOKEN> один раз.
import crypto from "node:crypto";
import { ensureSchema } from "../lib/db.js";
import { botToken, webhookSecret, tg, handleUpdate } from "../lib/tg.js";

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 200000) throw new Error("big"); }
  return raw ? JSON.parse(raw) : {};
}

export default async function handler(req, res) {
  try {
    if (!botToken()) return send(res, 503, { error: "Бот не настроен: добавьте TELEGRAM_BOT_TOKEN в Vercel" });
    const url = new URL(req.url, "http://x");
    // Подключение вебхука — только с кодом установки
    if (req.method === "GET" && url.searchParams.has("setup")) {
      const token = process.env.SETUP_TOKEN || "";
      if (token.length < 8 || !same(url.searchParams.get("setup") || "", token)) return send(res, 403, { error: "Неверный код установки" });
      await ensureSchema();
      const hook = await tg("setWebhook", { url: `https://${req.headers.host}/api/tg`, secret_token: webhookSecret(), allowed_updates: ["message"], drop_pending_updates: true });
      await tg("setMyCommands", { commands: [{ command: "start", description: "Войти / начать" }, { command: "logout", description: "Выйти" }] });
      const me = await tg("getMe", {});
      return send(res, hook.ok ? 200 : 502, { ok: !!hook.ok, bot: me.result ? "@" + me.result.username : null, telegram: hook.description || null });
    }
    if (req.method !== "POST") return send(res, 405, { error: "Только POST" });
    if (!same(String(req.headers["x-telegram-bot-api-secret-token"] || ""), webhookSecret())) return send(res, 403, { error: "Запрос отклонён" });
    const update = await readBody(req);
    await ensureSchema();
    await handleUpdate(update);
    send(res, 200, { ok: true });
  } catch (e) {
    console.error("tg error", e?.message);
    send(res, 200, { ok: false }); // Telegram не должен повторять одно и то же сообщение бесконечно
  }
}
