import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { randomInt, createHmac, timingSafeEqual } from "node:crypto";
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
      body: JSON.stringify(
        method === "getChat"
          ? { chat_id: CHANNEL_ID, ...params }
          : params || {},
      ),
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
db.exec(`
CREATE TABLE IF NOT EXISTS channels(id TEXT PRIMARY KEY, owner INTEGER, title TEXT, handle TEXT);
CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY, owner INTEGER, channel TEXT, price INTEGER, qty INTEGER, paid INTEGER DEFAULT 0, closed INTEGER DEFAULT 0, nonce TEXT, UNIQUE(owner,nonce));
CREATE UNIQUE INDEX IF NOT EXISTS active_channel ON campaigns(channel) WHERE closed=0 AND paid<qty;
CREATE TABLE IF NOT EXISTS starts(user INTEGER, campaign INTEGER, PRIMARY KEY(user,campaign));
CREATE INDEX IF NOT EXISTS campaign_owner ON campaigns(owner);
`);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);
function requireThat(ok, message) {
  if (!ok) throw Object.assign(Error(message), { public: true });
}
function transaction(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function balance(user) {
  return (
    one("SELECT coalesce(sum(points),0) AS n FROM awards WHERE user=?", user)
      .n -
    one(
      "SELECT coalesce(sum(price * CASE WHEN closed THEN paid ELSE qty END),0) AS n FROM campaigns WHERE owner=?",
      user,
    ).n
  );
}
const member = (id, user) =>
  telegram("getChatMember", { chat_id: id, user_id: user });
const admin = (m) => ["creator", "administrator"].includes(m.status);
const joined = (m) => admin(m) || m.status === "member" || m.is_member === true;
let me, seed;
async function verify(id, user) {
  const chat = await telegram("getChat", { chat_id: id });
  requireThat(
    chat.type === "channel" && chat.username,
    "Нужен публичный Telegram-канал с именем @username.",
  );
  const chatId = String(chat.id);
  requireThat(
    chatId !== String(seed.id),
    "Этот канал уже продвигается в стартовом задании.",
  );
  me ??= await telegram("getMe");
  requireThat(
    admin(await member(chatId, me.id)),
    "Добавьте @vzaimobot_dev_bot в администраторы канала.",
  );
  requireThat(
    admin(await member(chatId, user)),
    "Добавить канал может только его владелец или администратор.",
  );
  return chat;
}
const active = "closed=0 AND paid<qty";
function snapshot(user) {
  const history = all(
    "SELECT a.channel,a.points,h.title FROM awards a LEFT JOIN channels h ON h.id=a.channel WHERE a.user=?",
    user,
  );
  const channels = all("SELECT * FROM channels WHERE owner=?", user);
  const campaigns = all(
    "SELECT c.*, h.title FROM campaigns c JOIN channels h ON h.id=c.channel WHERE c.owner=? ORDER BY c.id DESC",
    user,
  );
  const tasks = all(
    `SELECT c.id,c.price,c.qty-c.paid AS remaining,h.title,h.handle,
 EXISTS(SELECT 1 FROM starts s WHERE s.user=? AND s.campaign=c.id) AS started
 FROM campaigns c JOIN channels h ON h.id=c.channel WHERE ${active} AND c.owner!=?
 AND NOT EXISTS(SELECT 1 FROM awards a WHERE a.user=? AND a.channel=c.channel)
 ORDER BY c.price DESC,c.id DESC`,
    user,
    user,
    user,
  );
  const channel = String(seed.id);
  const done = history.some((x) => x.channel === channel);
  if (!done && seed.username)
    tasks.unshift({
      id: 0,
      title: seed.title,
      handle: seed.username,
      price: reward,
      started: true,
    });
  return {
    ok: true,
    user,
    channel,
    done,
    name: seed.title,
    balance: balance(user),
    history,
    channels,
    campaigns,
    tasks,
  };
}
const appUrl = "https://vzaimobot-production.up.railway.app/";
const secret = createHmac("sha256", BOT_TOKEN || "")
  .update("vzaimobot:chooser")
  .digest("hex");
let ready = false;
db.exec(
  "CREATE TABLE IF NOT EXISTS selections(user INTEGER PRIMARY KEY, request INTEGER, expires INTEGER)",
);
async function configure() {
  const url = appUrl + "telegram";
  const info = await telegram("getWebhookInfo");
  if (info.url && info.url !== url) throw Error("Webhook in use");
  await telegram("setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: ["message"],
  });
  const current = await telegram("getWebhookInfo");
  ready = current.url === url;
  console.log("Channel picker connected:", ready);
}
const rights = {
  is_anonymous: false,
  can_manage_chat: true,
  can_delete_messages: false,
  can_manage_video_chats: false,
  can_restrict_members: false,
  can_promote_members: false,
  can_change_info: false,
  can_invite_users: false,
  can_post_stories: false,
  can_edit_stories: false,
  can_delete_stories: false,
  can_post_messages: false,
  can_edit_messages: false,
  can_manage_direct_messages: false,
};
const reply = (user, text, reply_markup) =>
  telegram("sendMessage", { chat_id: user, text, reply_markup });
async function choose(user) {
  const request = randomInt(1, 2147483647);
  run(
    "INSERT OR REPLACE INTO selections VALUES(?,?,?)",
    user,
    request,
    Date.now() + 900000,
  );
  await reply(
    user,
    "Нажмите кнопку под полем ввода. Выберите публичный канал, где вы администратор. Подтвердите добавление бота с минимальными правами.",
    {
      resize_keyboard: true,
      one_time_keyboard: true,
      keyboard: [
        [
          {
            text: "Выбрать канал",
            request_chat: {
              request_id: request,
              chat_is_channel: true,
              chat_has_username: true,
              user_administrator_rights: rights,
              bot_administrator_rights: rights,
            },
          },
        ],
      ],
    },
  );
}
async function receive(m) {
  if (m?.chat?.type !== "private" || !m.from || m.chat.id !== m.from.id) return;
  const user = m.from.id;
  if (m.text === "/start choose" || m.text === "/channel") return choose(user);
  const shared = m.chat_shared;
  if (
    !shared ||
    !Number.isSafeInteger(shared.request_id) ||
    !Number.isSafeInteger(shared.chat_id)
  )
    return;
  if (
    !run(
      "DELETE FROM selections WHERE user=? AND request=? AND expires>?",
      user,
      shared.request_id,
      Date.now(),
    ).changes
  )
    return;
  let message;
  try {
    seed ??= await telegram("getChat");
    const chat = await register(shared.chat_id, user);
    message =
      "Канал «" + chat.title + "» добавлен. Теперь можно создать задание.";
  } catch (e) {
    message = e.public
      ? e.message
      : "Не удалось проверить канал. Добавьте бота в администраторы и повторите выбор.";
  }
  await reply(user, message, {
    inline_keyboard: [
      [{ text: "Мои каналы", web_app: { url: appUrl + "?page=channels" } }],
    ],
  });
}
const photos = new Map();
async function avatar(id, res) {
  if (!one("SELECT id FROM channels WHERE id=?", id)) {
    res.writeHead(404);
    return res.end();
  }
  let photo = photos.get(id);
  if (!photo || photo.until < Date.now()) {
    const chat = await telegram("getChat", { chat_id: id });
    if (!chat.username || !chat.photo) {
      res.writeHead(404);
      return res.end();
    }
    const file = await telegram("getFile", {
      file_id: chat.photo.small_file_id,
    });
    if (!file.file_path || file.file_size > 300000) throw Error();
    const r = await fetch(
      "https://api.telegram.org/file/bot" + BOT_TOKEN + "/" + file.file_path,
      { signal: AbortSignal.timeout(6000) },
    );
    if (!r.ok) throw Error();
    photo = {
      bytes: Buffer.from(await r.arrayBuffer()),
      until: Date.now() + 600000,
    };
    if (photos.size >= 64) photos.delete(photos.keys().next().value);
    photos.set(id, photo);
  }
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Cache-Control": "private, max-age=600",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(photo.bytes);
}
async function register(id, user) {
  const chat = await verify(id, user);
  const key = String(chat.id);
  const existing = one("SELECT owner FROM channels WHERE id=?", key);
  requireThat(
    !existing || existing.owner === user,
    "Канал уже добавлен другим администратором.",
  );
  run(
    "INSERT INTO channels VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,handle=excluded.handle",
    key,
    user,
    chat.title,
    chat.username,
  );
  return chat;
}
async function action(path, user, data) {
  seed ??= await telegram("getChat");
  const id = data.id ?? 0;
  if (path === "/picker") {
    requireThat(ready, "Выбор временно недоступен. Добавьте канал по ссылке.");
    await choose(user);
  }
  if (path === "/channels") {
    const handle = String(data.handle)
      .trim()
      .replace(/^(?:https?:\/\/)?t\.me\/|^@/i, "")
      .replace(/\/$/, "");
    requireThat(
      /^[a-z][a-z0-9_]{3,31}$/i.test(handle),
      "Укажите @имя канала или ссылку https://t.me/имя.",
    );
    await register("@" + handle, user);
  }
  if (path === "/publish") {
    const { channel, price, qty, nonce } = data;
    requireThat(
      [price, qty].every(
        (v) => Number.isSafeInteger(v) && v > 0 && v <= 10000,
      ) &&
        typeof nonce === "string" &&
        /^[a-z0-9-]{8,64}$/i.test(nonce),
      "Проверьте цену и количество.",
    );
    requireThat(
      one("SELECT id FROM channels WHERE id=? AND owner=?", channel, user),
      "Выберите свой канал.",
    );
    const chat = await verify(channel, user);
    transaction(() => {
      if (
        one("SELECT id FROM campaigns WHERE owner=? AND nonce=?", user, nonce)
      )
        return;
      requireThat(
        !one("SELECT id FROM campaigns WHERE channel=? AND " + active, channel),
        "У канала уже есть активное задание.",
      );
      requireThat(
        balance(user) >= price * qty,
        "Недостаточно баллов. Уменьшите бюджет или выполните задания.",
      );
      run(
        "UPDATE channels SET title=?,handle=? WHERE id=?",
        chat.title,
        chat.username,
        channel,
      );
      run(
        "INSERT INTO campaigns(owner,channel,price,qty,nonce) VALUES(?,?,?,?,?)",
        user,
        channel,
        price,
        qty,
        nonce,
      );
    });
  }
  if (path === "/stop") {
    requireThat(
      run(
        "UPDATE campaigns SET closed=1 WHERE id=? AND owner=? AND " + active,
        id,
        user,
      ).changes,
      "Задание уже завершено или недоступно.",
    );
  }
  let subscribed;
  if (path === "/start" || path === "/check-subscription") {
    requireThat(Number.isSafeInteger(id) && id >= 0, "Неизвестное задание.");
    const campaign = id
      ? one("SELECT * FROM campaigns WHERE id=? AND " + active, id)
      : { channel: String(seed.id), price: reward };
    requireThat(
      campaign && campaign.owner !== user,
      "Задание недоступно. Обновите список.",
    );
    const key = campaign.channel;
    const m = await member(key, user);
    subscribed = joined(m);
    if (path === "/start") {
      requireThat(
        id && !subscribed,
        "Вы уже подписаны. Выберите другой канал.",
      );
      const chat = await telegram("getChat", { chat_id: key });
      requireThat(chat.username, "Канал больше не публичный.");
      run(
        "UPDATE channels SET handle=?,title=? WHERE id=?",
        chat.username,
        chat.title,
        key,
      );
      run("INSERT OR IGNORE INTO starts VALUES(?,?)", user, id);
    } else if (subscribed)
      transaction(() => {
        if (
          one("SELECT points FROM awards WHERE user=? AND channel=?", user, key)
        )
          return;
        if (id) {
          requireThat(
            !admin(m) &&
              one("SELECT 1 FROM starts WHERE user=? AND campaign=?", user, id),
            "Сначала начните задание. Администраторы не получают баллы за свой канал.",
          );
          requireThat(
            run("UPDATE campaigns SET paid=paid+1 WHERE id=? AND " + active, id)
              .changes,
            "Задание уже завершено. Обновите список.",
          );
          run("DELETE FROM starts WHERE user=? AND campaign=?", user, id);
        }
        run("INSERT INTO awards VALUES(?,?,?)", user, key, campaign.price);
      });
  }
  return { ...snapshot(user), subscribed };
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
    if (path.startsWith("/avatar/") && /^\/avatar\/-\d+$/.test(path))
      return await avatar(path.slice(8), res);
    if (path === "/telegram" && req.method === "POST") {
      if (demo || req.headers["x-telegram-bot-api-secret-token"] !== secret)
        return send({}, 403);
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        raw += part;
        if (raw.length > 65536) return send({}, 413);
      }
      await receive(JSON.parse(raw).message);
      return send({ ok: true });
    }
    if (path === "/health") return send({ ok: true });
    if (
      req.method !== "POST" ||
      ![
        "/state",
        "/picker",
        "/channels",
        "/publish",
        "/start",
        "/stop",
        "/check-subscription",
      ].includes(path)
    )
      return send({}, 404);
    if (demo) return send({ error: "config" }, 503);
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 16384) return send({}, 413);
    }
    const data = JSON.parse(body || "{}");
    const user = identify(data.initData);
    if (!Number.isSafeInteger(user)) return send({ error: "auth" }, 401);
    send(await action(path, user, data));
  } catch (err) {
    if (err.public) return send({ message: err.message }, 409);
    send(
      {
        message:
          "Не удалось проверить канал. Проверьте ссылку и права администратора у бота.",
      },
      502,
    );
  }
});
server.listen(PORT);
if (!demo && PORT !== "0")
  telegram("getChat")
    .then((chat) => {
      seed = chat;
      console.log("Starter channel public:", Boolean(chat.username));
    })
    .catch(() => console.warn("Starter channel unavailable"));

if (!demo && PORT !== "0")
  configure().catch(() => console.warn("Channel picker unavailable"));
