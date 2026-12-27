import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
if (existsSync(".env")) process.loadEnvFile();
const {
  BOT_TOKEN,
  CHANNEL_ID,
  CHANNEL_URL,
  DB_PATH = "bot.db",
  PORT = 3000,
} = process.env;
const demo = !BOT_TOKEN && !CHANNEL_ID;
if (!demo && (!BOT_TOKEN || !CHANNEL_ID))
  throw Error("Set BOT_TOKEN and CHANNEL_ID");
const html = readFileSync(new URL("../index.html", import.meta.url));
const db = new DatabaseSync(DB_PATH);
db.exec(
  "CREATE TABLE IF NOT EXISTS awards(user INTEGER, channel TEXT, points INTEGER, PRIMARY KEY(user,channel))",
);
const reward = 10;
async function telegram(method, params) {
  const res = await fetch(
    "https://api.telegram.org/bot" + BOT_TOKEN + "/" + method,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CHANNEL_ID, ...params }),
      signal: AbortSignal.timeout(8000),
    },
  );
  const data = await res.json();
  if (!data.ok)
    throw Object.assign(Error("Telegram unavailable"), {
      code: data.error_code,
    });
  return data.result;
}
function identify(raw) {
  const p = new URLSearchParams(raw);
  const hash = Buffer.from(p.get("hash") || "", "hex");
  p.delete("hash");
  p.sort();
  const key = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const sig = createHmac("sha256", key)
    .update([...p].map(([k, v]) => k + "=" + v).join("\n"))
    .digest();
  const age = Date.now() / 1000 - Number(p.get("auth_date"));
  if (
    hash.length !== 32 ||
    !timingSafeEqual(hash, sig) ||
    !(age >= -30 && age < 86400)
  )
    return;
  return JSON.parse(p.get("user")).id;
}
let channel;
const inviteMode = process.env.INVITE_MODE;
db.exec(
  "CREATE TABLE IF NOT EXISTS invites(channel TEXT, mode TEXT, link TEXT, PRIMARY KEY(channel, mode))",
);
let creating;
async function invite(chat) {
  if (chat.username) return "https://t.me/" + chat.username;
  if (CHANNEL_URL) return CHANNEL_URL;
  if (!["request", "direct"].includes(inviteMode)) return null;
  const id = String(chat.id);
  const existing = db
    .prepare("SELECT link FROM invites WHERE channel=? AND mode=?")
    .get(id, inviteMode);
  if (existing) return existing.link;
  creating ??= telegram("createChatInviteLink", {
    name: "ВзаимоБот",
    creates_join_request: inviteMode === "request",
  })
    .then((result) => {
      db.prepare("INSERT OR REPLACE INTO invites VALUES(?,?,?)").run(
        id,
        inviteMode,
        result.invite_link,
      );
      console.log("Telegram invite ready:", inviteMode);
      return result.invite_link;
    })
    .finally(() => {
      creating = undefined;
    });
  return creating;
}
export const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  res.setHeader("Cache-Control", "no-store");
  function send(body, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
  try {
    if (path === "/" || path === "/index.html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(html);
    }
    if (path === "/health") return send({ ok: true });
    if (
      !["/state", "/check-subscription"].includes(path) ||
      req.method !== "POST"
    )
      return send({}, 404);
    if (demo) return send({ demo: true });
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 16384) return send({}, 413);
    }
    const user = identify(JSON.parse(body).initData);
    if (!Number.isSafeInteger(user)) return send({ error: "auth" }, 401);
    channel ??= await telegram("getChat");
    const link = await invite(channel).catch(() => null);
    if (link && !/^https:\/\/t\.me\/[+\w-]+$/.test(link))
      return send({ error: "link" }, 503);
    const id = String(channel.id);
    let subscribed;
    if (path === "/check-subscription") {
      const m = await telegram("getChatMember", { user_id: user });
      subscribed =
        ["creator", "administrator", "member"].includes(m.status) ||
        m.is_member === true;
      if (subscribed)
        db.prepare("INSERT OR IGNORE INTO awards VALUES(?,?,?)").run(
          user,
          id,
          reward,
        );
    }
    const rows = db.prepare("SELECT * FROM awards WHERE user=?").all(user);
    send({
      history: rows,
      channel: id,
      ok: true,
      subscribed,
      user,
      name: channel.title,
      link,
      approval: !channel.username && !CHANNEL_URL && inviteMode === "request",
      reward,
      done: rows.some((r) => r.channel === id),
      balance: rows.reduce((s, r) => s + r.points, 0),
      count: rows.length,
    });
  } catch {
    send({ error: "check_failed" }, 502);
  }
});
server.listen(PORT);

// Log only operational status, never tokens, private URLs or user data.
async function verifyConnection() {
  let step = "bot";
  try {
    const bot = await telegram("getMe");
    console.log("Telegram bot match:", bot.username === "vzaimobot_dev_bot");
    step = "channel";
    const chat = await telegram("getChat");
    console.log(
      "Telegram channel:",
      chat.type,
      chat.username ? "public" : "private",
    );
    step = "permissions";
    const member = await telegram("getChatMember", { user_id: bot.id });
    console.log("Telegram permissions:", member.status);
    step = "invite";
    console.log(
      "Telegram invite permission:",
      Boolean(member.can_invite_users),
    );
    if (member.can_invite_users) await invite(chat);
  } catch (error) {
    console.warn("Telegram check failed:", step, error.code || "network");
  }
}
if (!demo && PORT !== "0") void verifyConnection();
