import { forbidden } from "./content.js";
import { external } from "./external.js";
import { growth } from "./growth.js";
import { community } from "./community.js";
import { proofs } from "./proofs.js";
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
CREATE TABLE IF NOT EXISTS welcomeBonus(user INTEGER PRIMARY KEY,points INTEGER NOT NULL,claimed INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS onboarding(user INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS channels(id TEXT PRIMARY KEY, owner INTEGER, title TEXT, handle TEXT);
CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY, owner INTEGER, channel TEXT, price INTEGER, qty INTEGER, paid INTEGER DEFAULT 0, closed INTEGER DEFAULT 0, nonce TEXT, UNIQUE(owner,nonce));
CREATE UNIQUE INDEX IF NOT EXISTS active_channel ON campaigns(channel) WHERE closed=0 AND paid<qty;
CREATE TABLE IF NOT EXISTS vip(campaign INTEGER PRIMARY KEY, expires INTEGER NOT NULL, theme INTEGER NOT NULL, offer TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS vip_expiry ON vip(expires);
CREATE TABLE IF NOT EXISTS boosts(id INTEGER PRIMARY KEY,campaign INTEGER,owner INTEGER,cost INTEGER,expires INTEGER,nonce TEXT,UNIQUE(owner,nonce));
CREATE INDEX IF NOT EXISTS boosts_campaign ON boosts(campaign,expires);
CREATE TABLE IF NOT EXISTS starts(user INTEGER, campaign INTEGER, PRIMARY KEY(user,campaign));
CREATE INDEX IF NOT EXISTS campaign_owner ON campaigns(owner);
`);
if (
  !db
    .prepare("PRAGMA table_info(campaigns)")
    .all()
    .some((c) => c.name === "created")
)
  db.exec(
    "ALTER TABLE campaigns ADD COLUMN created INTEGER NOT NULL DEFAULT 0",
  );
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
// A pending advance is replaced by the full award on settlement, never added twice.
// Revocation removes the advance while retaining the user's spending history.
const welcomePoints = 50;
function balance(user) {
  const credits = one(
    "SELECT coalesce(sum(points),0) n FROM awards WHERE user=?",
    user,
  ).n;
  const advances = one(
    "SELECT coalesce(sum(s.tenths),0) n FROM holds h JOIN splits s ON s.hold=h.id WHERE h.user=? AND h.status='pending'",
    user,
  ).n;
  const reserved = one(
    "SELECT coalesce(sum(price * CASE WHEN closed AND NOT EXISTS(SELECT 1 FROM vip WHERE campaign=campaigns.id) THEN paid+(SELECT count(*) FROM holds WHERE campaign=campaigns.id AND status='pending') ELSE qty END),0) AS n FROM campaigns WHERE owner=?",
    user,
  ).n;
  const fees = one(
    "SELECT coalesce(sum(cost),0) n FROM boosts WHERE owner=?",
    user,
  ).n;
  return (
    ((credits +
      (one("SELECT points FROM welcomeBonus WHERE user=?", user)?.points ?? 0) +
      outside.delta(user) +
      grow.bonus(user) +
      social.extra(user) -
      reserved -
      fees) *
      10 +
      advances) /
    10
  );
}
const member = (id, user) =>
  telegram("getChatMember", { chat_id: id, user_id: user });
const admin = (m) => ["creator", "administrator"].includes(m.status);
const joined = (m) => admin(m) || m.status === "member" || m.is_member === true;
let me, seed;
const founders = "@vzainosti";
const requireFounders = process.env.REQUIRE_FOUNDERS_SUBSCRIPTION === "true";
const foundersNotice = requireFounders
  ? ["Чтобы разместить задание, подпишитесь на @vzainosti."]
  : [];
async function canPublish(user) {
  try {
    me ??= await telegram("getMe");
    const [bot, participant] = await Promise.all([
      member(founders, me.id),
      member(founders, user),
    ]);
    if (admin(bot)) return joined(participant);
  } catch {}
  throw Object.assign(
    Error(
      "Не удалось проверить подписку на @vzainosti. Баллы не списаны. Повторите позже.",
    ),
    { public: true, subscription: true },
  );
}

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
db.exec(`
CREATE TABLE IF NOT EXISTS extensions(owner INTEGER,nonce TEXT,campaign INTEGER,qty INTEGER,PRIMARY KEY(owner,nonce));
CREATE TABLE IF NOT EXISTS reviews(channel TEXT PRIMARY KEY,status TEXT,description TEXT);
CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY,user INTEGER,task INTEGER,channel TEXT,title TEXT,reason TEXT,body TEXT,created INTEGER,answer TEXT);
CREATE INDEX IF NOT EXISTS tickets_user ON tickets(user,created);
INSERT OR IGNORE INTO reviews SELECT id,'pending','' FROM channels;
`);
let panelOwner;
export async function loadOwner() {
  const admins = await telegram("getChatAdministrators", {
    chat_id: CHANNEL_ID,
  });
  const owner = admins.find((x) => x.status === "creator")?.user.id;
  if (owner)
    run("INSERT OR IGNORE INTO settings VALUES('admin',?)", String(owner));
  panelOwner =
    owner &&
    String(owner) === one("SELECT value FROM settings WHERE key='admin'")?.value
      ? owner
      : undefined;
  console.log("Moderator identified:", Number.isSafeInteger(panelOwner));
}
const rules = "Каналы об азартных играх и с контентом 18+ запрещены.";
function review(chat, status) {
  const id = String(chat.id);
  transaction(() => {
    run(
      "INSERT OR REPLACE INTO reviews VALUES(?,?,?)",
      id,
      status,
      chat.description || "",
    );
    run(
      "UPDATE channels SET title=?,handle=? WHERE id=?",
      chat.title,
      chat.username || "",
      id,
    );
    if (status === "blocked")
      run(
        "UPDATE holds SET status='rejected',reason='Канал заблокирован' WHERE channel=? AND status='pending'",
        id,
      );
    if (status === "blocked")
      run("UPDATE campaigns SET closed=1 WHERE channel=? AND " + active, id);
  });
}
function enforce(chat) {
  const row = one(
    "SELECT * FROM reviews r JOIN channels h ON h.id=r.channel WHERE r.channel=?",
    String(chat.id),
  );
  if (
    row?.status === "approved" &&
    (forbidden(chat) ||
      row.title !== chat.title ||
      row.handle !== chat.username ||
      row.description !== (chat.description || ""))
  ) {
    if (!forbidden(chat)) return review(chat, "approved");
    review(chat, "blocked");
    throw Object.assign(Error("Канал заблокирован автоматической проверкой."), {
      public: true,
    });
  }
  requireThat(row?.status === "approved", "Канал ещё не одобрен.");
}
let social;
const checks = proofs({
  guard: (user) => social.guard(user),
  limit: (user, c) => social.limit(user, c),
  db,
  one,
  all,
  run,
  transaction,
  requireThat,
  telegram,
  member,
  admin,
  joined,
  forbidden,
});
social = community({ db, one, all, run, transaction, requireThat, telegram });
const grow = growth({ db, one, all, run, transaction, check: requireThat });
function checkVipSlot(user) {
  const slots = all(
    `SELECT c.owner FROM vip v JOIN campaigns c ON c.id=v.campaign WHERE c.closed=0 AND v.expires>?
 UNION ALL SELECT s.owner FROM socialVip v JOIN shares s ON s.id=v.share WHERE s.status='open' AND s.expires>?`,
    Date.now(),
    Date.now(),
  );
  requireThat(slots.length < 5, "Все пять мест заняты. Баллы не списаны.");
  requireThat(
    !slots.some((x) => x.owner === user),
    "У вас уже есть VIP-баннер.",
  );
}
const outside = external({
  checkVipSlot,
  db,
  one,
  all,
  run,
  transaction,
  balance,
  forbidden,
  check: requireThat,
  guard: (u) => social.guard(u),
});
const limits = new Map();
function throttle(user, path) {
  const key = user + ":" + path,
    now = Date.now();
  const row = limits.get(key);
  if (!row || row.until < now)
    limits.set(key, { until: now + 60000, count: 1 });
  else
    requireThat(
      ++row.count <= (path === "/picker" ? 3 : 25),
      "Много запросов. Повторите через минуту.",
    );
  if (limits.size > 1000)
    for (const [k, v] of limits) if (v.until < now) limits.delete(k);
}
async function moderation(path, user, d, mailId) {
  if (path === "/ticket") {
    const task = d.task ?? null;
    const body = String(d.body ?? "").trim();
    requireThat(
      body.length > 0 && body.length <= 800,
      "Опишите проблему (до 800 символов).",
    );
    requireThat(
      one(
        "SELECT count(*) n FROM tickets WHERE user=? AND created>?",
        user,
        Date.now() - 3600000,
      ).n < 10,
      "Слишком много обращений. Повторите позже.",
    );
    let channel = null,
      title = null;
    if (task !== null) {
      requireThat(
        Number.isSafeInteger(task) && task >= 0,
        "Неизвестное задание.",
      );
      const info = task
        ? one(
            "SELECT c.channel,h.title FROM campaigns c JOIN channels h ON h.id=c.channel WHERE c.id=?",
            task,
          )
        : { channel: String(seed.id), title: seed.title };
      requireThat(info, "Задание не найдено.");
      requireThat(
        !one(
          "SELECT id FROM tickets WHERE user=? AND task=? AND answer IS NULL",
          user,
          task,
        ),
        "Жалоба уже рассматривается.",
      );
      channel = info.channel;
      const ad = one("SELECT offer FROM vip WHERE campaign=?", task);
      title = info.title + (ad ? " · VIP · " + ad.offer : "");
    }
    run(
      "INSERT INTO tickets(user,task,channel,title,reason,body,created) VALUES(?,?,?,?,?,?,?)",
      user,
      task,
      channel,
      title,
      String(d.reason || "Обращение").slice(0, 50),
      body,
      Date.now(),
    );
  }
  if (path === "/admin") {
    requireThat(
      user === panelOwner && (await member(seed.id, user)).status === "creator",
      "Нет доступа.",
    );
    const current = () =>
      requireThat(
        !mailId || one("SELECT 1 FROM moderator_mail WHERE id=?", mailId),
        "Заявка уже обработана.",
      );
    current();
    if (d.resolve) {
      const h = one(
        "SELECT h.* FROM lost l JOIN holds h ON h.id=l.hold WHERE h.id=? AND h.status='pending'",
        d.resolve,
      );
      requireThat(
        h &&
          h.user !== user &&
          one("SELECT owner FROM campaigns WHERE id=?", h.campaign)?.owner !==
            user,
        "Заявка недоступна для разбора.",
      );
      const reason = String(d.reason || "").trim();
      requireThat(
        reason.length >= 5 && reason.length <= 300,
        "Укажите причину.",
      );
      transaction(() => {
        if (d.resolveAs === "pay") {
          if (h.campaign)
            requireThat(
              run(
                "UPDATE campaigns SET paid=paid+1 WHERE id=? AND paid<qty",
                h.campaign,
              ).changes,
              "Лимит исчерпан.",
            );
          run("UPDATE holds SET status='paid' WHERE id=?", h.id);
          run("INSERT INTO awards VALUES(?,?,?)", h.user, h.target, h.price);
        } else {
          requireThat(d.resolveAs === "refund", "Выберите решение.");
          run(
            "UPDATE holds SET status='rejected',reason=? WHERE id=?",
            reason,
            h.id,
          );
        }
        run(
          "INSERT INTO decisions(owner,subject,reason,created) VALUES(?,?,?,?)",
          user,
          h.user,
          "№" + h.id + " " + d.resolveAs + " · " + reason,
          Date.now(),
        );
      });
    }
    if (d.proof) await checks.settle(d.proof, user, true, d.reject);
    else if (d.answer !== undefined) {
      const text = String(d.answer).trim();
      requireThat(text.length > 0 && text.length <= 800, "Введите ответ.");
      requireThat(
        run(
          "UPDATE tickets SET answer=? WHERE id=? AND answer IS NULL",
          text,
          d.id,
        ).changes,
        "Обращение закрыто.",
      );
    } else if (d.status) {
      const c = one("SELECT * FROM channels WHERE id=?", d.channel);
      requireThat(
        c && ["approved", "blocked"].includes(d.status),
        "Канал не найден.",
      );
      if (d.status === "blocked")
        review({ ...c, username: c.handle }, "blocked");
      else {
        const chat = await verify(c.id, c.owner);
        current();
        requireThat(!forbidden(chat), rules);
        const r = one("SELECT * FROM reviews WHERE channel=?", c.id);
        if (
          chat.username !== c.handle ||
          chat.title !== c.title ||
          (chat.description || "") !== r.description
        ) {
          review(chat, r.status === "blocked" ? "blocked" : "pending");
          requireThat(
            false,
            "Данные изменились. Обновите список и проверьте канал заново.",
          );
        }
        review(chat, "approved");
      }
    }
    return {
      shareQueue: outside.reviewShares(d),
      externalQueue: outside.moderate(user, d),
      ...social.moderate(user, d, balance),
      welcomeStats: one(
        "SELECT count(*) recipients,coalesce(sum(points),0) total FROM welcomeBonus",
      ),
      proofs: checks.queue(),
      queue: all(
        "SELECT h.*,r.status,r.description FROM channels h JOIN reviews r ON r.channel=h.id ORDER BY r.status='pending' DESC,h.rowid DESC",
      ),
      inbox: all("SELECT * FROM tickets ORDER BY answer IS NULL DESC,id DESC"),
    };
  }
  return {};
}

let nextExpiry = 0;
function expireVip() {
  const stamp = Date.now();
  if (stamp < nextExpiry) return;
  run(
    "UPDATE campaigns SET closed=1 WHERE closed=0 AND id IN (SELECT campaign FROM vip WHERE expires<=?)",
    stamp,
  );
  nextExpiry =
    one("SELECT min(expires) stamp FROM vip WHERE expires>?", stamp).stamp ??
    Infinity;
}
function snapshot(user) {
  expireVip();
  const growth = grow.summary(user);
  const banners = all(
    `SELECT c.id,c.owner=? AS own,c.channel,c.price,h.title,h.handle,s.kind,v.theme,v.offer,v.expires,
  c.qty-c.paid-(SELECT count(*) FROM holds WHERE campaign=c.id AND status='pending') AS remaining
  FROM vip v JOIN campaigns c ON c.id=v.campaign JOIN channels h ON h.id=c.channel JOIN specs s ON s.campaign=c.id
  JOIN reviews r ON r.channel=c.channel JOIN people p ON p.user=c.owner
  WHERE v.expires>? AND c.closed=0 AND r.status='approved' AND p.blocked IS NULL ORDER BY v.expires DESC`,
    user,
    Date.now(),
  );

  const shares = outside.feed(user);
  for (const s of shares)
    if (s.vip && s.status === "open")
      banners.push({
        ...s,
        id: "social-" + s.id,
        share: s.id,
        remaining: s.qty - s.paid,
      });
  banners.sort((a, b) => b.expires - a.expires);
  const history = all(
    "SELECT a.channel,a.points,coalesce(h.title,(SELECT title FROM holds WHERE target=a.channel AND user=a.user)) AS title FROM awards a LEFT JOIN channels h ON h.id=a.channel WHERE a.user=?",
    user,
  );
  const channels = all(
    "SELECT h.*,r.status FROM channels h JOIN reviews r ON r.channel=h.id WHERE h.owner=?",
    user,
  );
  for (const h of channels) h.analytics = grow.analytics(h.id);
  const campaigns = all(
    "SELECT c.*, (SELECT extended FROM targeting WHERE campaign=c.id) extended,(SELECT expires FROM vip WHERE campaign=c.id) vipUntil, h.title, s.kind,r.status AS review,(SELECT max(expires) FROM boosts WHERE campaign=c.id) boostedUntil,(SELECT count(*) FROM holds WHERE campaign=c.id AND status='pending') AS waiting FROM campaigns c JOIN specs s ON s.campaign=c.id JOIN channels h ON h.id=c.channel JOIN reviews r ON r.channel=h.id WHERE c.owner=? ORDER BY c.id DESC",
    user,
  );
  const tasks = all(
    `SELECT c.created,c.qty,c.paid,
 (SELECT count(*) FROM holds WHERE campaign=c.id AND status='pending') AS waiting,
 t.topic,t.days,(SELECT cost FROM boosts WHERE campaign=c.id AND expires>? ORDER BY id DESC LIMIT 1) AS boosted,c.owner=? AS own,c.id,c.price,spec.kind,spec.post,spec.room,spec.root,h.title,h.handle,
 EXISTS(SELECT 1 FROM attempts s WHERE s.user=? AND s.campaign=c.id) AS started
 FROM campaigns c JOIN specs spec ON spec.campaign=c.id LEFT JOIN targeting t ON t.campaign=c.id JOIN channels h ON h.id=c.channel WHERE (SELECT status FROM reviews WHERE channel=h.id)='approved' AND ${active}
 AND NOT EXISTS(SELECT 1 FROM people WHERE user=c.owner AND blocked IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM people WHERE (user=c.owner AND inviter=?) OR (user=? AND inviter=c.owner))
 AND (c.owner=? OR c.qty>c.paid+waiting)
 AND (c.owner=? OR (NOT EXISTS(SELECT 1 FROM exits WHERE user=? AND channel=spec.target) AND NOT EXISTS(SELECT 1 FROM holds WHERE user=? AND target=spec.target)
 AND NOT EXISTS(SELECT 1 FROM awards a WHERE a.user=? AND a.channel=spec.target)))
 AND (c.owner=? OR coalesce(t.strict,0)=0 OR t.topic IN (SELECT topic FROM interests WHERE user=?) OR EXISTS(SELECT 1 FROM attempts WHERE campaign=c.id AND user=?))
 ORDER BY CASE boosted WHEN 100 THEN 4 WHEN 300 THEN 3 WHEN 10 THEN 2 WHEN 1 THEN 2 ELSE 0 END DESC,t.topic IN (SELECT topic FROM interests WHERE user=?) DESC,c.price DESC,c.id DESC`,
    Date.now(),
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
    user,
  );
  const channel = String(seed.id);
  const done = history.some((x) => x.channel === channel);
  if (
    !done &&
    seed.username &&
    !one("SELECT id FROM holds WHERE user=? AND target=?", user, channel)
  )
    tasks.splice(tasks.filter((t) => t.boosted && t.boosted !== 25).length, 0, {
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
    welcomeClaimed:
      one("SELECT points FROM welcomeBonus WHERE user=?", user)?.points ?? 0,
    welcomePoints,
    subscriptionPause: checks.pauseUntil(user),
    shares,
    shareCharges: outside.charges(user),
    external: outside.list(user),
    community: social.profile(user),
    boosts: all(
      "SELECT campaign,cost,expires FROM boosts WHERE owner=? ORDER BY id DESC",
      user,
    ),
    reports: all(
      "SELECT h.id,h.campaign,h.title,h.kind,h.status,h.price,h.due,h.reason,p.tenths FROM holds h LEFT JOIN splits p ON p.hold=h.id WHERE h.user=? ORDER BY h.id DESC",
      user,
    ),
    moderator: user === panelOwner,
    tickets: all(
      "SELECT id,body,title,answer FROM tickets WHERE user=? ORDER BY id DESC LIMIT 50",
      user,
    ),
    history,
    channels,
    campaigns,
    banners,
    growth,
    tasks,
  };
}
const appUrl = "https://vzaimobot-production.up.railway.app/";
// Keep delivery state across restarts. A new review of the same channel gets a new button ID.
db.exec(`
CREATE TABLE IF NOT EXISTS moderator_mail(
 id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, ref TEXT, sent INTEGER DEFAULT 0, retry INTEGER DEFAULT 0,
 UNIQUE(kind,ref));
CREATE TRIGGER IF NOT EXISTS channel_mail AFTER INSERT ON reviews BEGIN
 DELETE FROM moderator_mail WHERE kind='channel' AND ref=NEW.channel AND NEW.status!='pending';
 INSERT OR IGNORE INTO moderator_mail(kind,ref) SELECT 'channel',NEW.channel WHERE NEW.status='pending';
END;
CREATE TRIGGER IF NOT EXISTS share_mail AFTER INSERT ON shares WHEN NEW.status='review' BEGIN
 INSERT INTO moderator_mail(kind,ref) VALUES('share',NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS close_share_mail AFTER UPDATE OF status ON shares WHEN NEW.status!='review' BEGIN
 DELETE FROM moderator_mail WHERE kind='share' AND ref=CAST(NEW.id AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS ticket_mail AFTER INSERT ON tickets BEGIN
 INSERT INTO moderator_mail(kind,ref) VALUES('ticket',NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS close_ticket_mail AFTER UPDATE OF answer ON tickets WHEN NEW.answer IS NOT NULL BEGIN
 DELETE FROM moderator_mail WHERE kind='ticket' AND ref=CAST(NEW.id AS TEXT);
END;
INSERT OR IGNORE INTO moderator_mail(kind,ref) SELECT 'ticket',id FROM tickets WHERE answer IS NULL;
INSERT OR IGNORE INTO moderator_mail(kind,ref) SELECT 'share',id FROM shares WHERE status='review';
INSERT OR IGNORE INTO moderator_mail(kind,ref) SELECT 'channel',channel FROM reviews WHERE status='pending';
`);
const openPanel = [
  { text: "Открыть админку", web_app: { url: appUrl + "?page=admin" } },
];
let mailing = false;
export async function deliverModerator() {
  const owner = panelOwner;
  if (mailing || !owner || !seed) return;
  mailing = true;
  try {
    const row = one(
      "SELECT * FROM moderator_mail WHERE kind='ticket' AND sent=0 AND retry<=? ORDER BY id LIMIT 1",
      Date.now(),
    );
    if (
      !row ||
      (await member(seed.id, owner)).status !== "creator" ||
      panelOwner !== owner
    )
      return;
    const { id, kind, ref } = row;
    run("UPDATE moderator_mail SET retry=? WHERE id=?", Date.now() + 60000, id);
    if (!one("SELECT 1 FROM moderator_mail WHERE id=?", id)) return;
    let text;
    const keyboard = [];
    if (kind === "ticket") {
      const t = one("SELECT * FROM tickets WHERE id=? AND answer IS NULL", ref);
      if (!t) return;
      text =
        (t.task != null ? "🚨 Жалоба" : "💬 Обращение") +
        " №" +
        ref +
        " · ID " +
        t.user +
        "\n" +
        [t.title, t.reason, t.body].filter(Boolean).join("\n");
    } else {
      const channel = kind === "channel";
      const item = channel
        ? one("SELECT * FROM channels WHERE id=?", ref)
        : one("SELECT * FROM shares WHERE id=? AND status='review'", ref);
      if (!item) return;
      text =
        (channel
          ? "📢 Канал на проверке"
          : "📝 Размещение №" + ref + " · " + item.net + " · " + item.kind) +
        "\n" +
        item.title +
        "\nID " +
        item.owner;
      keyboard.push([
        {
          text: channel ? "Посмотреть канал" : "Проверить ссылку",
          url: channel ? "https://t.me/" + item.handle : item.url,
        },
      ]);
      keyboard.push([
        { text: "✅ Одобрить", callback_data: "mod:y:" + id },
        {
          text: channel ? "⛔ Заблокировать" : "❌ Отклонить",
          callback_data: "mod:n:" + id,
        },
      ]);
    }
    await telegram("sendMessage", {
      chat_id: owner,
      text,
      reply_markup: { inline_keyboard: [...keyboard, openPanel] },
    });
    run("UPDATE moderator_mail SET sent=1 WHERE id=?", id);
  } finally {
    mailing = false;
  }
}
async function moderatorClick(q) {
  let text = "Нет доступа.";
  try {
    const m = /^mod:([yn]):(\d+)$/.exec(q.data || "");
    const owner = panelOwner;
    if (
      !m ||
      !owner ||
      q.from?.id !== owner ||
      q.message?.chat?.type !== "private" ||
      q.message.chat.id !== owner
    )
      return;
    const id = Number(m[2]);
    const row = one(
      "SELECT * FROM moderator_mail WHERE id=? AND kind IN ('channel','share')",
      id,
    );
    if (!row) {
      text = "Заявка уже обработана.";
      return;
    }
    const yes = m[1] === "y",
      channel = row.kind === "channel";
    const d = channel
      ? { channel: row.ref, status: yes ? "approved" : "blocked" }
      : { share: { id: Number(row.ref), approve: yes } };
    await moderation("/admin", owner, d, id);
    text = yes ? "Одобрено" : channel ? "Канал заблокирован" : "Отклонено";
    await telegram("editMessageText", {
      chat_id: owner,
      message_id: q.message.message_id,
      text: q.message.text + "\n\n" + text,
      reply_markup: { inline_keyboard: [openPanel] },
    }).catch(() => {});
  } catch (e) {
    text = e.public
      ? e.message
      : "Не удалось проверить заявку. Откройте админку.";
  } finally {
    await telegram("answerCallbackQuery", {
      callback_query_id: q.id,
      text: text.slice(0, 195),
    }).catch(() => {});
  }
}
const secret = createHmac("sha256", BOT_TOKEN || "")
  .update("vzaimobot:chooser")
  .digest("hex");
let ready = false;
db.exec(
  "CREATE TABLE IF NOT EXISTS selections(user INTEGER PRIMARY KEY, request INTEGER, expires INTEGER)",
);
let introReady = false;
export async function setupIntro() {
  const bot = await telegram("getMe");
  if (bot.username !== "vzaimobot_dev_bot") return;
  const description = [
    "💜 Добро пожаловать во «Взаимности»!",
    "Продвигайте свой канал или публикацию за баллы. Выполняйте задания других авторов, копите баллы и тратьте их на свои задания.",
    "Доступны Telegram, Instagram, Threads, TikTok и YouTube.",
    ...foundersNotice,
    "Нажмите «Начать», чтобы открыть список заданий.",
  ].join("\n\n");
  for (const language_code of ["", "ru"]) {
    const key = "intro-v2-" + bot.id + "-" + language_code;
    if (
      one("SELECT value FROM settings WHERE key=?", key)?.value === description
    )
      continue;
    const params = language_code ? { language_code } : {};
    const current = await telegram("getMyDescription", params);
    if (current.description !== description) {
      await telegram("setMyDescription", { ...params, description });
      const saved = await telegram("getMyDescription", params);
      if (saved.description !== description) throw Error("Intro not confirmed");
    }
    run("INSERT OR REPLACE INTO settings VALUES(?,?)", key, description);
  }
  introReady = true;
}
async function configure() {
  const url = appUrl + "telegram";
  const info = await telegram("getWebhookInfo");
  if (info.url && info.url !== url) throw Error("Webhook in use");
  await telegram("setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: [
      "message",
      "edited_message",
      "message_reaction",
      "chat_member",
      "my_chat_member",
      "pre_checkout_query",
      "callback_query",
      "channel_post",
      "edited_channel_post",
    ],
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
  const ref = /^\/start ref_([a-f0-9]{16})$/.exec(m.text || "");
  if (ref || m.text === "/start" || m.text === "/paysupport") {
    social.join(user, ref?.[1]);
    const reply_markup = {
      inline_keyboard: [
        [{ text: "Открыть Взаимности", web_app: { url: appUrl } }],
      ],
    };
    if (m.text === "/paysupport")
      return reply(
        user,
        "В профиле выберите «Написать в поддержку» и укажите номер платежа.",
        reply_markup,
      );
    const welcome = [
      "💜 Добро пожаловать во «Взаимности»!",
      "Здесь авторы помогают друг другу продвигать каналы и публикации.",
      "1. Выберите площадку и задание.\n2. Выполните его и подтвердите в боте, чтобы получить баллы.\n3. Потратьте баллы на своё задание.",
      ...foundersNotice,
    ].join("\n\n");
    try {
      return await telegram("sendPhoto", {
        chat_id: user,
        photo: appUrl + "tour/welcome.png",
        caption: welcome + "\n\nНа картинке — пример заданий и баланса.",
        reply_markup,
      });
    } catch {
      return reply(user, welcome, reply_markup);
    }
  }
  if (one("SELECT blocked FROM people WHERE user=?", user)?.blocked) return;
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
      "Канал «" +
      chat.title +
      "» добавлен. Статус проверки доступен в разделе «Мои каналы».";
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
  const prior = one("SELECT * FROM reviews WHERE channel=?", key);
  requireThat(
    prior?.status !== "blocked",
    "Канал заблокирован. Если это ошибка, обратитесь в поддержку.",
  );
  const existing = one("SELECT * FROM channels WHERE id=?", key);
  requireThat(!forbidden(chat), rules);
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
  review(chat, "approved");
  return chat;
}
// Recheck older submissions against live Telegram data before releasing them.
const retryChannels = new Map();
export async function processQueue() {
  if (!seed) return;
  const row = all(
    `SELECT h.*,r.status FROM channels h JOIN reviews r ON r.channel=h.id
     WHERE r.status='pending' OR (r.status='approved' AND EXISTS
       (SELECT 1 FROM campaigns c WHERE c.channel=h.id AND c.closed=0 AND c.paid<c.qty))
     ORDER BY r.status='pending' DESC`,
  ).find((c) => (retryChannels.get(c.id) || 0) < Date.now());
  if (!row) return;
  retryChannels.set(
    row.id,
    Date.now() + (row.status === "pending" ? 300000 : 1800000),
  );
  const chat = await verify(row.id, row.owner);
  if (
    row.status === "pending" &&
    one("SELECT 1 FROM reviews WHERE channel=? AND status='pending'", row.id)
  )
    review(chat, forbidden(chat) ? "blocked" : "approved");
  else if (
    row.status === "approved" &&
    one("SELECT 1 FROM reviews WHERE channel=? AND status='approved'", row.id)
  )
    enforce(chat);
}
async function action(path, user, data) {
  seed ??= await telegram("getChat");
  expireVip();
  const id = data.id ?? 0;
  social.join(user);
  if (path === "/reach") {
    social.guard(user);
    throttle(user, path);
    grow.record(user, data);
    return { ok: true };
  }
  run(
    "INSERT INTO visits VALUES(?,?) ON CONFLICT(user) DO UPDATE SET stamp=excluded.stamp WHERE visits.stamp<excluded.stamp-30000",
    user,
    Date.now(),
  );
  if (!["/state", "/ticket", "/stop", "/notices", "/admin"].includes(path))
    social.guard(user);
  if (!["/state", "/admin"].includes(path)) throttle(user, path);
  if (
    requireFounders &&
    (["/publish", "/vip", "/extend"].includes(path) ||
      (path === "/share" && data.op === "add"))
  ) {
    if (!(await canPublish(user)))
      throw Object.assign(
        Error(
          "Для размещения подпишитесь на канал создателей «Взаимности». Баллы не списаны.",
        ),
        { public: true, subscription: true },
      );
    social.guard(user);
  }
  if (path === "/publish")
    requireThat(
      (data.kind ?? "sub") === "sub"
        ? data.price >= 2 && data.price <= 5
        : data.price <= 20,
      "Подписка стоит 2–5 Б. Другие действия — до 20 Б.",
    );
  if (path === "/notices") {
    if (typeof data.notify === "boolean") {
      run("UPDATE people SET notify=? WHERE user=?", +data.notify, user);
      if (!data.notify)
        run("UPDATE events SET delivery=2 WHERE user=? AND delivery=1", user);
    }
    if (data.seen) run("UPDATE events SET seen=1 WHERE user=?", user);
  }
  const panel = await moderation(path, user, data);
  if (path === "/welcome") {
    panel.received =
      run(
        "INSERT OR IGNORE INTO welcomeBonus(user,points,claimed) VALUES(?,?,?)",
        user,
        welcomePoints,
        Date.now(),
      ).changes === 1;
  }
  if (path === "/share") {
    const token = await outside.submitShare(user, data);
    if (token) panel.visitUrl = appUrl + "go/" + token;
  }
  if (path === "/external") outside.handle(user, data, user === panelOwner);
  if (path === "/interests") grow.target(user, data);
  if (path === "/audience") {
    requireThat(
      one("SELECT id FROM channels WHERE owner=? AND id=?", user, data.channel),
      "Выберите свой канал.",
    );
    const total = await telegram("getChatMemberCount", {
      chat_id: data.channel,
    });
    requireThat(Number.isSafeInteger(total), "Нет доступа к статистике.");
    run(
      "INSERT OR IGNORE INTO audience VALUES(?,?,?)",
      data.channel,
      total,
      Date.now(),
    );
    const { initial, since } = one(
      "SELECT * FROM audience WHERE channel=?",
      data.channel,
    );
    panel.audience = { total, delta: total - initial, since };
  }
  if (path === "/leaders") panel.leaders = social.leaderboard(user);
  if (path === "/invoice") panel.invoice = await social.invoice(user);
  if (path === "/state" || path === "/collect") social.referral(user);
  if (
    path === "/start" &&
    user === panelOwner &&
    one("SELECT kind FROM specs WHERE campaign=?", id)?.kind === "comment"
  )
    requireThat(false, "Модератор не может проверять свои комментарии.");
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
  if (path === "/publish" || path === "/vip") {
    const premium = path === "/vip";
    const { channel, nonce, theme, offer } = data;
    const legacy = premium && data.budget === undefined;
    const price = legacy ? 10 : data.price,
      qty = legacy ? 100 : data.qty;
    if (premium)
      requireThat(
        Number.isInteger(theme) &&
          theme >= 0 &&
          theme < 3 &&
          typeof offer === "string" &&
          offer.trim().length >= 3 &&
          offer.length <= 65 &&
          /^[\p{L}\p{N} ,.!?«»—–+%:-]+$/u.test(offer) &&
          !forbidden({ title: offer }) &&
          !/\w+\.[a-z]{2}|[а-я]+\.рф/i.test(offer),
        "Введите текст от 3 до 65 символов без ссылок, спецсимволов и запрещённых тем.",
      );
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
    const spec = await checks.spec(chat, data);
    const topic = data.topic ?? 0,
      days = premium || spec[0] !== "sub" ? 1 : (data.days ?? 1);
    requireThat(
      grow.topic(topic) && [1, 3, 7].includes(days),
      "Проверьте тему и срок.",
    );
    expireVip();
    social.guard(user);
    enforce(chat);
    transaction(() => {
      if (
        one("SELECT id FROM campaigns WHERE owner=? AND nonce=?", user, nonce)
      )
        return;
      if (premium) checkVipSlot(user);
      requireThat(
        !one("SELECT id FROM campaigns WHERE channel=? AND " + active, channel),
        "У канала уже есть активное задание.",
      );
      if (premium)
        requireThat(
          price <= 20 && price * qty >= 1000,
          "VIP стоит от 1 000 Б. Награда — до 20 Б.",
        );
      if (data.budget !== undefined)
        requireThat(
          Number.isSafeInteger(data.budget) &&
            Math.floor(data.budget / price) === qty &&
            data.budget <= balance(user),
          "Проверьте бюджет задания.",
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
      const placement = run(
        "INSERT INTO campaigns(owner,channel,price,qty,nonce,created) VALUES(?,?,?,?,?,?)",
        user,
        channel,
        price,
        qty,
        nonce,
        Date.now(),
      );
      run(
        "INSERT INTO specs VALUES(?,?,?,?,?,?)",
        placement.lastInsertRowid,
        ...spec,
      );
      run(
        "INSERT INTO targeting(campaign,topic,days,strict) VALUES(?,?,?,?)",
        placement.lastInsertRowid,
        topic,
        days,
        +(!premium && topic > 0 && data.strict === true),
      );
      if (premium) {
        const expires = Date.now() + 86400000;
        nextExpiry = Math.min(nextExpiry, expires);
        run(
          "INSERT INTO vip VALUES(?,?,?,?)",
          placement.lastInsertRowid,
          expires,
          theme,
          offer.trim(),
        );
      }
    });
  }
  if (path === "/boost" || path === "/extend") {
    requireThat(
      Number.isSafeInteger(id) &&
        typeof data.nonce === "string" &&
        /^[a-z0-9-]{8,64}$/i.test(data.nonce),
      "Некорректный запрос.",
    );
    const campaign = one(
      "SELECT channel FROM campaigns WHERE id=? AND owner=? AND NOT EXISTS(SELECT 1 FROM vip WHERE campaign=campaigns.id)",
      id,
      user,
    );
    requireThat(campaign, "Выберите своё задание.");
    const chat = await verify(campaign.channel, user);
    enforce(chat);
    transaction(() => {
      social.guard(user);
      if (path === "/extend") {
        if (
          one(
            "SELECT 1 FROM extensions WHERE owner=? AND nonce=?",
            user,
            data.nonce,
          )
        )
          return;
        const c = one(
          "SELECT * FROM campaigns WHERE id=? AND owner=? AND closed=0",
          id,
          user,
        );
        requireThat(
          c &&
            !one(
              "SELECT 1 FROM campaigns WHERE channel=? AND id!=? AND " + active,
              c.channel,
              id,
            ),
          "Задание остановлено или у канала есть другое активное задание.",
        );
        const qty = data.qty;
        requireThat(
          Number.isSafeInteger(qty) && qty > 0 && qty <= 10000,
          "Укажите от 1 до 10 000 действий.",
        );
        requireThat(
          balance(user) >= c.price * qty,
          "Недостаточно баллов для продления.",
        );
        run(
          "INSERT INTO extensions VALUES(?,?,?,?)",
          user,
          data.nonce,
          id,
          qty,
        );
        run("UPDATE campaigns SET qty=qty+? WHERE id=?", qty, id);
        return;
      }
      if (
        one("SELECT id FROM boosts WHERE owner=? AND nonce=?", user, data.nonce)
      )
        return;
      requireThat(
        one(
          "SELECT id FROM campaigns WHERE id=? AND closed=0 AND qty>paid+(SELECT count(*) FROM holds WHERE campaign=? AND status='pending')",
          id,
          id,
        ),
        "Задание завершено или все места заняты.",
      );
      requireThat(
        !one(
          "SELECT id FROM boosts WHERE campaign=? AND expires>?",
          id,
          Date.now(),
        ),
        "Задание уже поднято.",
      );
      const cost = data.cost;
      requireThat(
        [10, 25, 100, 300].includes(cost) && balance(user) >= cost,
        "Проверьте стоимость и баланс.",
      );
      run(
        "INSERT INTO boosts(campaign,owner,cost,expires,nonce) VALUES(?,?,?,?,?)",
        id,
        user,
        cost,
        Date.now() + (cost === 100 ? 21600000 : 86400000),
        data.nonce,
      );
    });
  }
  if (path === "/stop") {
    requireThat(
      run(
        "UPDATE campaigns SET closed=1 WHERE id=? AND owner=? AND closed=0 AND (paid<qty OR EXISTS(SELECT 1 FROM vip WHERE campaign=campaigns.id))",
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
    requireThat(
      !id ||
        grow.eligible(user, id) ||
        one("SELECT 1 FROM attempts WHERE campaign=? AND user=?", id, user),
      "Выберите тему задания в интересах.",
    );
    const key = campaign.channel;
    const chat = id ? await telegram("getChat", { chat_id: key }) : seed;
    if (id) enforce(chat);
    await checks.submit(path, user, { ...campaign, id }, chat);
    subscribed = true;
  }
  if (path === "/collect") await checks.settle(id, user, false);
  if (path === "/collect") social.referral(user);
  const result = {
    ...snapshot(user),
    ...panel,
    subscribed,
    serverTime: Date.now(),
  };
  if (path === "/state")
    result.firstVisit = !!run(
      "INSERT OR IGNORE INTO onboarding(user) VALUES(?)",
      user,
    ).changes;
  return result;
}
export const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  res.setHeader("Cache-Control", "no-store");
  function send(body, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
  try {
    if (req.method === "GET" && /^\/go\/[a-f0-9-]{36}$/.test(path)) {
      const url = outside.follow(path.slice(4));
      if (!url)
        return send(
          { error: "Ссылка устарела. Откройте задание заново." },
          410,
        );
      res.writeHead(302, { Location: url, "Referrer-Policy": "no-referrer" });
      return res.end();
    }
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
      const update = JSON.parse(raw);
      const post = update.channel_post ?? update.edited_channel_post;
      if (post && post.chat?.type === "channel") {
        const c = one(
          "SELECT h.* FROM channels h JOIN reviews r ON r.channel=h.id WHERE h.id=? AND r.status='approved'",
          String(post.chat.id),
        );
        if (c && forbidden({ ...post.chat, pinned_message: post }))
          review({ ...c, username: c.handle }, "blocked");
      }
      if (update.callback_query) {
        await moderatorClick(update.callback_query);
        return send({ ok: true });
      }
      if (await social.payment(update)) return send({ ok: true });
      checks.event(update, seed);
      await receive(update.message);
      return send({ ok: true });
    }
    if (
      /^\/tour\/(?:[1-4]\.png|welcome\.png|winter\/(?:polar\.svg|(?:latin|cyrillic)\.woff2))$/.test(
        path,
      )
    ) {
      const bytes = readFileSync(new URL(".." + path, import.meta.url));
      res.writeHead(200, {
        "Content-Type": path.endsWith(".svg")
          ? "image/svg+xml"
          : path.endsWith(".woff2")
            ? "font/woff2"
            : "image/png",
        "Cache-Control": "public, max-age=86400",
      });
      return res.end(bytes);
    }
    if (path === "/health") return send({ ok: true, introReady });
    if (
      req.method !== "POST" ||
      ![
        "/state",
        "/welcome",
        "/reach",
        "/interests",
        "/share",
        "/external",
        "/collect",
        "/notices",
        "/audience",
        "/leaders",
        "/invoice",
        "/admin",
        "/ticket",
        "/picker",
        "/channels",
        "/publish",
        "/vip",
        "/start",
        "/boost",
        "/extend",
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
    if (err.public)
      return send(
        { message: err.message, subscription: err.subscription },
        409,
      );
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
      if (requireFounders)
        telegram("getMe")
          .then((bot) => member(founders, bot.id))
          .then((m) => console.log("Founders channel admin:", admin(m)))
          .catch(() => console.warn("Founders channel unavailable"));
    })
    .catch((e) => console.warn("Starter channel unavailable", e.code));

if (!demo && PORT !== "0")
  configure().catch(() => console.warn("Channel picker unavailable"));

if (!demo && PORT !== "0") {
  setInterval(
    () => social.deliver().catch(() => console.warn("Delivery delayed")),
    30000,
  ).unref();
  setInterval(
    () => checks.release().catch(() => console.warn("Settlement deferred")),
    60000,
  ).unref();
  setInterval(
    () =>
      deliverModerator().catch(() =>
        console.warn("Moderator delivery delayed"),
      ),
    5000,
  ).unref();
  setInterval(
    () =>
      processQueue().catch(() => console.warn("Channel verification deferred")),
    15000,
  ).unref();
  setupIntro().catch(() => {
    setTimeout(
      () => setupIntro().catch(() => console.warn("Intro unavailable")),
      30000,
    ).unref();
  });
  loadOwner().catch(() => console.warn("Moderator unavailable"));
  if (PORT !== "0")
    setInterval(
      () =>
        loadOwner().catch(() => {
          panelOwner = undefined;
        }),
      300000,
    ).unref();
}
