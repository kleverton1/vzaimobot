import { randomUUID } from "node:crypto";
// Parse locally. Never fetch user URLs or accept a screenshot as proof.
export function previewExternal(raw) {
  if (typeof raw !== "string" || raw.length > 1024 || /[\\\x00-\x1f]/.test(raw))
    return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    return null;
  const host = url.hostname.replace(/^(www|m)\./, "");
  const path = url.pathname.replace(/\/$/, "");
  const result = (platform, action, canonical) => ({
    platform,
    action,
    canonical,
    publishable: false,
    rewardEligible: false,
  });
  if (
    /^threads\.(com|net)$/.test(host) &&
    /^\/@[a-zA-Z0-9._]{1,30}\/post\/[\w-]{5,64}$/.test(path)
  )
    return result("threads", "post", "https://www.threads.com" + path);
  if (host === "instagram.com" && /^\/(p|reel)\/[\w-]{5,64}$/.test(path))
    return result(
      "instagram",
      "post",
      "https://www.instagram.com" + path + "/",
    );
  if (/^threads\.(com|net)$/.test(host) && /^\/@[a-z0-9._]{1,30}$/i.test(path))
    return result("threads", "subscribe", "https://www.threads.com" + path);
  if (
    host === "instagram.com" &&
    /^\/[a-z0-9._]{1,30}$/i.test(path) &&
    !/^\/(accounts|explore|stories|direct|reels?|p|about|legal|developer|challenge|api|oauth|web|emails|links|share)$/i.test(
      path,
    )
  )
    return result(
      "instagram",
      "subscribe",
      "https://www.instagram.com" + path + "/",
    );
  if (
    host === "tiktok.com" &&
    /^\/@[a-z0-9._]{1,24}(\/(video|photo)\/[0-9]{10,22})?$/i.test(path)
  )
    return result(
      "tiktok",
      path.slice(1).includes("/") ? "post" : "subscribe",
      "https://www.tiktok.com" + path,
    );
  if (host === "youtube.com" || host === "youtu.be") {
    const id =
      host === "youtu.be"
        ? path.slice(1)
        : path === "/watch" && url.searchParams.getAll("v").length === 1
          ? url.searchParams.get("v")
          : path.match(/^\/shorts\/([^/]+)$/)?.[1];
    if (id && /^[\w-]{11}$/.test(id))
      return result("youtube", "like", "https://www.youtube.com/watch?v=" + id);
    if (
      host === "youtube.com" &&
      /^\/(channel\/UC[\w-]{22}|@[\p{L}\p{N}_.-]{1,30})$/u.test(
        decodeURIPath(path),
      )
    )
      return result("youtube", "subscribe", "https://www.youtube.com" + path);
  }
  if (host === "vk.com" || host === "vk.ru") {
    if (/^\/wall-?[1-9]\d*_[1-9]\d*$/.test(path))
      return result("vk", "like", "https://vk.com" + path);
    if (/^\/(club|public)[1-9]\d*$/.test(path))
      return result("vk", "subscribe", "https://vk.com" + path);
  }
  return null;
}
// Only the opaque share code reaches a fixed HTTPS endpoint. Never follow arbitrary redirects.
export async function resolveThreads(raw) {
  if (typeof raw !== "string" || raw.length > 1024) return raw;
  const code = raw
    .trim()
    .match(
      /^https:\/\/(?:(?:www|m)\.)?threads\.(?:com|net)\/share\/([\w-]{1,128})\/?(?:[?#].*)?$/i,
    )?.[1];
  if (!code) return raw;
  const origin = "https://www.threads.com";
  let path = "/share/" + code;
  const signal = AbortSignal.timeout(6000);
  const seen = new Set();
  try {
    while (seen.size < 3 && !seen.has(path)) {
      seen.add(path);
      const response = await fetch(origin + path, {
        redirect: "manual",
        signal,
      });
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (![301, 302, 303, 307, 308].includes(response.status) || !location)
        break;
      const next = new URL(location, origin + path);
      if (
        !/^https:\/\/(?:(?:www|m)\.)?threads\.(com|net)$/.test(next.origin) ||
        next.username ||
        next.password
      )
        break;
      const link = previewExternal(next.href);
      if (link?.platform === "threads") return link.canonical;
      if (!/^\/(?:share|t)\/[\w-]{1,128}\/?$/.test(next.pathname)) break;
      path = next.pathname;
    }
  } catch {
    /* Telegram users can retry or paste the full post address. */
  }
  throw Object.assign(
    new Error(
      "Не удалось раскрыть ссылку Threads. Откройте её в браузере и скопируйте адрес вида threads.com/@имя/post/код или ссылку на профиль. Баллы не списаны.",
    ),
    { public: true },
  );
}
function decodeURIPath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

export function external({
  checkVipSlot,
  db,
  one,
  all,
  run,
  check,
  balance,
  forbidden,
  guard,
  transaction,
}) {
  db.exec(`
CREATE TABLE IF NOT EXISTS shares(id INTEGER PRIMARY KEY, owner INTEGER, net TEXT, kind TEXT, url TEXT, title TEXT, status TEXT DEFAULT 'review', created INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS shareFees(share INTEGER PRIMARY KEY,owner INTEGER,nonce TEXT,cost INTEGER,UNIQUE(owner,nonce));
UPDATE shares SET status='cancel' WHERE status IN ('review','open') AND NOT EXISTS(SELECT 1 FROM shareFees WHERE share=shares.id);
CREATE INDEX IF NOT EXISTS share_owner ON shares(owner,created);
CREATE TABLE IF NOT EXISTS socialBoosts(share INTEGER,owner INTEGER,cost INTEGER,expires INTEGER,nonce TEXT,PRIMARY KEY(owner,nonce));
CREATE INDEX IF NOT EXISTS social_boost_expiry ON socialBoosts(share,expires);
CREATE TABLE IF NOT EXISTS socialBudget(share INTEGER PRIMARY KEY,target TEXT,price INTEGER,qty INTEGER,paid INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS socialPaid(worker INTEGER,target TEXT,share INTEGER,price INTEGER,stamp INTEGER,PRIMARY KEY(worker,target));
CREATE TABLE IF NOT EXISTS socialClicks(share INTEGER,worker INTEGER,token TEXT UNIQUE,until INTEGER,opened INTEGER,PRIMARY KEY(share,worker));
CREATE TABLE IF NOT EXISTS socialVip(share INTEGER PRIMARY KEY);
DROP TRIGGER IF EXISTS socialRefund;
CREATE TRIGGER socialRefund AFTER UPDATE OF status ON shares WHEN OLD.status='open' AND NEW.status IN ('cancel','rejected') AND EXISTS(SELECT 1 FROM socialBudget WHERE share=NEW.id) AND NOT EXISTS(SELECT 1 FROM socialVip WHERE share=NEW.id) BEGIN
 UPDATE shareFees SET cost=(SELECT paid*price FROM socialBudget WHERE share=NEW.id) WHERE share=NEW.id;
END;
CREATE INDEX IF NOT EXISTS share_status ON shares(status,expires);
CREATE TABLE IF NOT EXISTS briefs(id INTEGER PRIMARY KEY,owner INTEGER,net TEXT,kind TEXT,url TEXT,body TEXT,price INTEGER,status TEXT DEFAULT 'review',nonce TEXT,reason TEXT,UNIQUE(owner,nonce));
CREATE INDEX IF NOT EXISTS brief_owner ON briefs(owner,status);
CREATE TABLE IF NOT EXISTS responses(id INTEGER PRIMARY KEY,job INTEGER,worker INTEGER,code TEXT UNIQUE,status TEXT,deadline INTEGER,answer TEXT,proof TEXT UNIQUE,reason TEXT,UNIQUE(job,worker));
CREATE UNIQUE INDEX IF NOT EXISTS one_worker ON responses(job) WHERE status!='rejected';
CREATE INDEX IF NOT EXISTS response_worker ON responses(worker,status);
CREATE INDEX IF NOT EXISTS writing_deadline ON responses(status,deadline);
CREATE TABLE IF NOT EXISTS cooldown(job INTEGER,worker INTEGER,until INTEGER,PRIMARY KEY(job,worker));
CREATE TABLE IF NOT EXISTS authors(handle TEXT PRIMARY KEY,worker INTEGER UNIQUE);
`);
  // Honour already reserved work. Return unused funds as soon as the last claim is released.
  function retire() {
    run(
      "UPDATE briefs SET status='cancel' WHERE status IN ('review','open') AND NOT EXISTS(SELECT 1 FROM responses WHERE job=briefs.id AND status!='rejected')",
    );
  }
  retire();
  const hour = 3600000;
  function notify(u, body) {
    run(
      "INSERT INTO events(user,body,created) VALUES(?,?,?)",
      u,
      body,
      Date.now(),
    );
  }
  function expire() {
    if (
      !one(
        "SELECT 1 FROM responses WHERE status='writing' AND deadline<=?",
        Date.now(),
      )
    )
      return;
    run(
      "DELETE FROM responses WHERE status='writing' AND deadline<=?",
      Date.now(),
    );
    retire();
  }
  function charges(u) {
    return all(
      "SELECT s.id,s.net,s.status,s.title,f.cost FROM shareFees f JOIN shares s ON s.id=f.share WHERE f.owner=? AND (s.status='review' OR s.expires IS NOT NULL) UNION ALL SELECT s.id,s.net,'earned',s.title,-p.price FROM socialPaid p JOIN shares s ON s.id=p.share WHERE p.worker=? UNION ALL SELECT s.id,s.net,'boost',s.title,b.cost FROM socialBoosts b JOIN shares s ON s.id=b.share WHERE b.owner=? ORDER BY 1 DESC",
      u,
      u,
      u,
    );
  }
  function delta(u) {
    expire();
    return (
      one("SELECT coalesce(sum(price),0) n FROM socialPaid WHERE worker=?", u)
        .n +
      one(
        "SELECT coalesce(sum(price),0) n FROM responses r JOIN briefs b ON b.id=r.job WHERE r.worker=? AND r.status='paid'",
        u,
      ).n -
      one("SELECT coalesce(sum(cost),0) n FROM socialBoosts WHERE owner=?", u)
        .n -
      one(
        "SELECT coalesce(sum(cost),0) n FROM shareFees f JOIN shares s ON s.id=f.share WHERE f.owner=? AND (s.status='review' OR s.expires IS NOT NULL)",
        u,
      ).n -
      one(
        "SELECT coalesce(sum(price),0) n FROM briefs WHERE owner=? AND status NOT IN ('cancel','rejected')",
        u,
      ).n
    );
  }
  const query = `SELECT b.id,b.net,b.kind,b.url,b.body,b.price,b.status,b.reason,b.owner=? own,r.id rid,r.status phase,r.deadline,r.reason denial,
 CASE WHEN r.worker=? THEN r.code END code,CASE WHEN r.worker=? OR r.status='paid' THEN r.answer END answer
 FROM briefs b LEFT JOIN responses r ON r.job=b.id AND (r.worker=? OR (b.owner=? AND r.status!='rejected'))`;
  function list(u) {
    expire();
    return all(
      query + " WHERE b.owner=? OR r.worker=? ORDER BY b.id DESC",
      u,
      u,
      u,
      u,
      u,
      u,
      u,
    );
  }
  function handle(u, d, moderator) {
    expire();
    const { op, id } = d;
    check(op === "submit" || op === "release", "Формат закрыт.");
    transaction(() => {
      const b = one("SELECT * FROM briefs WHERE id=?", id);
      check(b && ["review", "open"].includes(b.status), "Задание недоступно.");
      const r = one(
        "SELECT * FROM responses WHERE job=? AND status!='rejected'",
        id,
      );
      check(
        !moderator && b.owner !== u && b.status === "open",
        "Это задание нельзя выполнить.",
      );
      guard(b.owner);
      check(
        r?.worker === u && r.status === "writing",
        "Время вышло или работа уже отправлена.",
      );
      if (op === "release") {
        run("DELETE FROM responses WHERE id=?", r.id);
        retire();
        return;
      }
      check(op === "submit", "Неизвестное действие.");
      let answer = String(d.answer ?? "").trim(),
        proof = null;
      if (b.kind === "article") {
        const link = previewExternal(answer);
        check(
          link?.platform === "threads" &&
            link.canonical.split("/").at(-1) !== b.url.split("/").at(-1),
          "Вставьте прямую ссылку на вашу новую публикацию Threads.",
        );
        answer = link.canonical;
        proof = answer.split("/").at(-1);
        const handle = answer.split("/")[3].toLowerCase();
        check(
          handle !== b.url.split("/")[3].toLowerCase() &&
            !one(
              "SELECT 1 FROM authors WHERE (worker=? AND handle!=?) OR (handle=? AND worker!=?)",
              u,
              handle,
              handle,
              u,
            ),
          "Профиль не подходит или уже связан с другим участником.",
        );
        check(
          !one("SELECT 1 FROM responses WHERE proof=?", proof),
          "Эта публикация уже использована.",
        );
      } else {
        check(
          answer.length >= 120 &&
            answer.length <= 1500 &&
            new Set(answer.toLowerCase().split(/\s+/)).size >= 15 &&
            !forbidden({ title: answer }) &&
            !/https?:|www\.|t\.me\//i.test(answer) &&
            !one("SELECT 1 FROM responses WHERE answer=?", answer),
          "Нужен оригинальный разбор от 120 символов и 15 разных слов без ссылок.",
        );
      }
      run(
        "UPDATE responses SET answer=?,proof=?,status='pending',deadline=? WHERE id=?",
        answer,
        proof,
        Date.now(),
        r.id,
      );
    });
  }
  function moderate(u, d) {
    expire();
    if (d.external)
      transaction(() => {
        const { job, rid, phase, approve, reason } = d.external;
        check(
          typeof approve === "boolean" &&
            (approve ||
              (typeof reason === "string" &&
                reason.trim().length >= 5 &&
                reason.length <= 300)),
          "Укажите причину отказа.",
        );
        const b = one("SELECT * FROM briefs WHERE id=?", job);
        check(b, "Задание не найдено.");
        if (phase === "review") {
          check(b.status === "review", "Уже обработано.");
          if (approve) guard(b.owner);
          run(
            "UPDATE briefs SET status=?,reason=? WHERE id=?",
            approve ? "open" : "rejected",
            approve ? null : reason,
            job,
          );
          notify(
            b.owner,
            "Задание №" +
              job +
              (approve
                ? " опубликовано"
                : " отклонено. Резерв возвращён. " + reason),
          );
          return;
        }
        const r = one("SELECT * FROM responses WHERE id=? AND job=?", rid, job);
        check(
          r &&
            r.worker !== u &&
            r.status === phase &&
            ["pending", "repeat"].includes(phase) &&
            b.status === "open",
          "Работа уже обработана.",
        );
        if (!approve) {
          run(
            "UPDATE responses SET status='rejected',reason=? WHERE id=?",
            reason,
            rid,
          );
          retire();
          notify(r.worker, "Работа №" + job + " отклонена. " + reason);
          return;
        }
        guard(r.worker);
        if (b.kind === "article") {
          const handle = r.answer.split("/")[3].toLowerCase();
          if (phase === "pending") {
            check(
              !one(
                "SELECT 1 FROM authors WHERE (worker=? AND handle!=?) OR (handle=? AND worker!=?)",
                r.worker,
                handle,
                handle,
                r.worker,
              ),
              "Профиль уже связан. Отклоните работу.",
            );
            run("INSERT OR IGNORE INTO authors VALUES(?,?)", handle, r.worker);
            run(
              "UPDATE responses SET status='repeat',deadline=? WHERE id=?",
              approve ? Date.now() + 24 * hour : null,
              rid,
            );
            notify(
              r.worker,
              "Публикация №" +
                job +
                " принята. Повторная проверка через сутки.",
            );
            return;
          }
          check(Date.now() >= r.deadline, "Ещё не прошло 24 часа.");
        }
        run("UPDATE responses SET status='paid' WHERE id=?", rid);
        run("UPDATE briefs SET status='paid' WHERE id=?", job);
        notify(r.worker, "Работа №" + job + " · +" + b.price + " Б");
        notify(
          b.owner,
          "Готов результат задания №" + job + " в разделе «Реклама».",
        );
      });
    return all(
      "SELECT b.*,r.worker,r.id rid,r.answer,r.code,r.status phase,r.deadline FROM briefs b LEFT JOIN responses r ON r.job=b.id AND r.status IN ('pending','repeat') WHERE b.status='review' OR r.id IS NOT NULL ORDER BY b.id",
    );
  }
  function interact(u, d) {
    const job = one(
      `SELECT s.*,b.target,b.price,b.qty,b.paid FROM shares s JOIN socialBudget b ON b.share=s.id JOIN people p ON p.user=s.owner WHERE s.id=? AND s.status='open' AND p.blocked IS NULL AND s.expires>? AND b.paid<b.qty`,
      d.id,
      Date.now(),
    );
    check(job && job.owner !== u, "Задание недоступно.");
    check(
      !one(
        "SELECT 1 FROM socialPaid WHERE worker=? AND target=?",
        u,
        job.target,
      ),
      "Вы уже получили баллы.",
    );
    if (d.op === "visit") {
      const token = randomUUID();
      run(
        "INSERT INTO socialClicks(share,worker,token,until) VALUES(?,?,?,?) ON CONFLICT(share,worker) DO UPDATE SET token=excluded.token,until=excluded.until",
        job.id,
        u,
        token,
        Date.now() + 120000,
      );
      return token;
    }
    const click = one(
      "SELECT opened FROM socialClicks WHERE share=? AND worker=?",
      job.id,
      u,
    );
    check(click?.opened, "Задание не выполнено. Сначала откройте ссылку.");
    check(
      Date.now() - click.opened >= 5000,
      "Выполните действие и подтвердите его через 5 секунд после перехода.",
    );
    transaction(() => {
      run(
        "INSERT INTO socialPaid VALUES(?,?,?,?,?)",
        u,
        job.target,
        job.id,
        job.price,
        Date.now(),
      );
      check(
        run(
          "UPDATE socialBudget SET paid=paid+1 WHERE share=? AND paid<qty",
          job.id,
        ).changes,
        "Лимит исчерпан.",
      );
      if (job.paid + 1 === job.qty)
        run(
          "UPDATE shares SET status='done' WHERE id=? AND id NOT IN (SELECT share FROM socialVip)",
          job.id,
        );
    });
  }
  function follow(token) {
    const r = one(
      "SELECT s.url FROM socialClicks c JOIN shares s ON s.id=c.share JOIN people p ON p.user=s.owner WHERE c.token=? AND c.until>? AND s.status='open' AND p.blocked IS NULL AND s.expires>?",
      token,
      Date.now(),
      Date.now(),
    );
    if (!r || previewExternal(r.url)?.canonical !== r.url) return null;
    run(
      "UPDATE socialClicks SET opened=coalesce(opened,?) WHERE token=?",
      Date.now(),
      token,
    );
    return r.url;
  }
  async function submitShare(u, d) {
    if (d.op === "add" && d.net === "threads" && typeof d.nonce === "string") {
      if (one("SELECT 1 FROM shareFees WHERE owner=? AND nonce=?", u, d.nonce))
        return;
      const url = await resolveThreads(d.url);
      guard(u);
      return share(u, { ...d, url });
    }
    return share(u, d);
  }
  function share(u, d) {
    if (d.op === "boost") {
      check(
        d.cost === 10 &&
          typeof d.nonce === "string" &&
          /^[a-z0-9-]{8,64}$/i.test(d.nonce),
        "Проверьте цену подъёма.",
      );
      transaction(() => {
        if (
          one(
            "SELECT 1 FROM socialBoosts WHERE owner=? AND nonce=?",
            u,
            d.nonce,
          )
        )
          return;
        const now = Date.now();
        check(
          one(
            "SELECT 1 FROM shares s JOIN socialBudget b ON b.share=s.id WHERE s.id=? AND s.owner=? AND s.status='open' AND s.expires>? AND b.paid<b.qty",
            d.id,
            u,
            now,
          ),
          "Задание недоступно.",
        );
        check(
          !one(
            "SELECT 1 FROM socialBoosts WHERE share=? AND expires>?",
            d.id,
            now,
          ),
          "Задание уже поднято.",
        );
        check(balance(u) >= 10, "Для подъёма нужно 10 Б.");
        run(
          "INSERT INTO socialBoosts VALUES(?,?,10,?,?)",
          d.id,
          u,
          now + 24 * hour,
          d.nonce,
        );
      });
      return;
    }
    if (d.op === "visit" || d.op === "confirm") return interact(u, d);
    if (d.op === "remove") {
      check(
        run(
          "UPDATE shares SET status='cancel' WHERE id=? AND owner=? AND status IN ('review','open')",
          d.id,
          u,
        ).changes,
        "Ссылка уже снята или недоступна.",
      );
      return;
    }
    const custom = d.price !== undefined || d.budget !== undefined;
    const price = custom
      ? d.price
      : { like: 2, comment: 5, subscribe: 7 }[d.kind];
    if (custom)
      check(
        Number.isSafeInteger(price) &&
          price >= 1 &&
          price <= 20 &&
          Number.isSafeInteger(d.budget) &&
          d.budget >= price &&
          Math.floor(d.budget / price) === d.qty,
        "Проверьте награду и бюджет задания.",
      );
    const funded = d.qty !== undefined;
    const cost = funded ? price * d.qty : 10;
    const premium = d.vip === true;
    if (premium)
      check(
        custom && funded && cost >= 1000,
        "Минимальная стоимость VIP — 1 000 Б.",
      );
    check(
      (!funded ||
        (Number.isSafeInteger(d.qty) && d.qty >= 1 && d.qty <= 10000)) &&
        d.cost === cost &&
        typeof d.nonce === "string" &&
        /^[a-z0-9-]{8,64}$/i.test(d.nonce),
      "Обновите приложение и подтвердите стоимость размещения.",
    );
    if (one("SELECT 1 FROM shareFees WHERE owner=? AND nonce=?", u, d.nonce))
      return;
    const link = previewExternal(d.url);
    check(
      d.op === "add" &&
        link &&
        ["instagram", "threads", "youtube", "tiktok"].includes(d.net) &&
        link.platform === d.net,
      "Проверьте площадку и вставьте прямую ссылку HTTPS.",
    );
    check(
      ["like", "comment", "subscribe"].includes(d.kind) &&
        (d.kind === "subscribe") === (link.action === "subscribe"),
      "Для подписки нужна ссылка на профиль или канал. Для лайка и комментария — на публикацию.",
    );
    const legacyTitle = String(d.title || "").trim();
    check(
      !legacyTitle ||
        (legacyTitle.length >= 3 &&
          legacyTitle.length <= 65 &&
          !/[<>@\/\n\r]/.test(legacyTitle)),
      "Обновите приложение и отправьте ссылку ещё раз.",
    );
    check(
      !forbidden({ title: legacyTitle, username: link.canonical }),
      "Размещения об азартных играх и с контентом 18+ запрещены.",
    );
    const path = decodeURIPath(new URL(link.canonical).pathname);
    const handle = path.match(/^\/(@[^/]+)/u)?.[1];
    const title =
      legacyTitle ||
      handle ||
      (d.kind === "subscribe"
        ? d.net === "instagram"
          ? "@" + path.split("/")[1]
          : "Канал YouTube"
        : d.net === "youtube"
          ? "Видео YouTube"
          : "Публикация Instagram");
    check(
      !one(
        "SELECT 1 FROM shares WHERE url=? AND (status='review' OR (status='open' AND expires>?))",
        link.canonical,
        Date.now(),
      ),
      "Ссылка уже добавлена.",
    );
    check(
      one(
        "SELECT count(*) n FROM shares WHERE owner=? AND created>?",
        u,
        Date.now() - 24 * hour,
      ).n < 8,
      "Лимит размещений на сутки исчерпан.",
    );
    transaction(() => {
      if (premium) checkVipSlot(u);
      check(
        balance(u) >= (custom ? d.budget : cost),
        "Недостаточно баллов. Для размещения нужно " +
          (custom ? d.budget : cost) +
          " Б.",
      );
      const row = run(
        "INSERT INTO shares(owner,net,kind,url,title,created,status,expires) VALUES(?,?,?,?,?,?,'open',?)",
        u,
        d.net,
        d.kind,
        link.canonical,
        title,
        Date.now(),
        funded && !premium ? 8640000000000000 : Date.now() + 24 * hour,
      );
      if (premium) run("INSERT INTO socialVip VALUES(?)", row.lastInsertRowid);
      if (funded) {
        const id =
          d.kind === "subscribe"
            ? link.canonical.toLowerCase()
            : path.split("/").filter(Boolean).at(-1);
        run(
          "INSERT INTO socialBudget(share,target,price,qty) VALUES(?,?,?,?)",
          row.lastInsertRowid,
          [d.net, d.kind, id].join(":"),
          price,
          d.qty,
        );
      }
      run(
        "INSERT INTO shareFees VALUES(?,?,?,?)",
        row.lastInsertRowid,
        u,
        d.nonce,
        cost,
      );
    });
  }
  function feed(u) {
    return all(
      `SELECT s.id,s.created,s.net,s.kind,s.url,s.title,s.status,s.expires,s.owner=? own,EXISTS(SELECT 1 FROM socialVip WHERE share=s.id) vip,b.qty,b.price,b.paid,
      (SELECT max(expires) FROM socialBoosts WHERE share=s.id AND expires>?) boostedUntil,
      w.worker IS NOT NULL earned,
      CASE WHEN s.owner=? THEN (SELECT count(*) FROM socialClicks WHERE share=s.id AND opened IS NOT NULL) END clicks
      FROM shares s JOIN people p ON p.user=s.owner LEFT JOIN socialBudget b ON b.share=s.id LEFT JOIN socialPaid w ON w.worker=? AND w.target=b.target
      WHERE p.blocked IS NULL AND ((s.owner=? AND s.status='review') OR (s.status='open' AND s.expires>?) OR (s.status='done' AND w.share=s.id AND w.stamp>?))
      ORDER BY earned,boostedUntil DESC,own DESC,s.id DESC`,
      u,
      Date.now(),
      u,
      u,
      u,
      Date.now(),
      Date.now() - 24 * hour,
    );
  }
  function reviewShares(d) {
    if (d.share) {
      const { id, approve } = d.share;
      const item = one("SELECT * FROM shares WHERE id=?", id);
      check(
        item &&
          typeof approve === "boolean" &&
          (item.status === "review" || (!approve && item.status === "open")),
        "Заявка уже обработана.",
      );
      if (approve) guard(item.owner);
      run(
        "UPDATE shares SET status=?,expires=coalesce(expires,?) WHERE id=?",
        approve ? "open" : "rejected",
        approve ? Date.now() + 24 * hour : null,
        id,
      );
      notify(
        item.owner,
        "Ссылка №" +
          id +
          (approve ? " опубликована на сутки" : " отклонена или снята"),
      );
    }
    return all(
      "SELECT * FROM shares WHERE status='review' OR (status='open' AND expires>?) ORDER BY status='review' DESC,id DESC",
      Date.now(),
    );
  }
  for (const item of all("SELECT * FROM shares WHERE status='review'")) {
    const safe =
      !forbidden({ title: item.title, username: item.url }) &&
      previewExternal(item.url) &&
      !one(
        "SELECT 1 FROM people WHERE user=? AND blocked IS NOT NULL",
        item.owner,
      );
    run(
      "UPDATE shares SET status=?,expires=? WHERE id=?",
      safe ? "open" : "rejected",
      safe ? Date.now() + 24 * hour : null,
      item.id,
    );
  }
  return {
    delta,
    list,
    handle,
    moderate,
    share,
    submitShare,
    follow,
    feed,
    reviewShares,
    charges,
  };
}
