import { randomBytes } from "node:crypto";
export function community({
  db,
  one,
  all,
  run,
  transaction,
  requireThat: check,
  telegram,
}) {
  const day = 86400000;
  db.exec(`
CREATE TABLE IF NOT EXISTS people(user INTEGER PRIMARY KEY,code TEXT UNIQUE,joined INTEGER,inviter INTEGER,bonus INTEGER,blocked TEXT,notify INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS new_refs(user INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS referral_price AFTER UPDATE OF bonus ON people WHEN old.bonus IS NULL AND new.bonus IS NOT NULL BEGIN INSERT OR IGNORE INTO new_refs VALUES(new.user); END;
CREATE INDEX IF NOT EXISTS invited ON people(inviter);
INSERT OR IGNORE INTO people(user,code,joined) SELECT user,lower(hex(randomblob(8))),0 FROM (SELECT user FROM onboarding UNION SELECT user FROM holds UNION SELECT user FROM awards UNION SELECT owner FROM channels);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,user INTEGER,body TEXT,created INTEGER,seen INTEGER DEFAULT 0,delivery INTEGER DEFAULT 0,notice TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS events_user ON events(user,id);
CREATE INDEX IF NOT EXISTS delivery_status ON events(delivery,id);
CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY,owner INTEGER,subject INTEGER,reason TEXT,created INTEGER);
CREATE TABLE IF NOT EXISTS audience(channel TEXT PRIMARY KEY,initial INTEGER,since INTEGER);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE IF NOT EXISTS lost(hold INTEGER PRIMARY KEY,created INTEGER);
CREATE INDEX IF NOT EXISTS holds_user_status ON holds(user,status,due);
CREATE INDEX IF NOT EXISTS attempts_user_time ON attempts(user,since);
CREATE TABLE IF NOT EXISTS invoices(payload TEXT PRIMARY KEY,user INTEGER,stars INTEGER,points INTEGER,created INTEGER,charge TEXT UNIQUE,refunded INTEGER DEFAULT 0);
CREATE TRIGGER IF NOT EXISTS award_notice AFTER INSERT ON awards BEGIN
 INSERT INTO events(user,body,created) VALUES(new.user,'Выплата завершена · '||new.points||' Б всего с учётом аванса. '||coalesce((SELECT title FROM holds WHERE user=new.user AND target=new.channel),''),unixepoch()*1000);
END;
CREATE TRIGGER IF NOT EXISTS owner_notice AFTER UPDATE OF paid ON campaigns WHEN new.paid>old.paid BEGIN
 INSERT INTO events(user,body,created) VALUES(new.owner,'Задание №'||new.id||' · подтверждено '||new.paid||' из '||new.qty,unixepoch()*1000);
END;
CREATE TRIGGER IF NOT EXISTS reject_notice AFTER UPDATE OF status ON holds WHEN new.status='rejected' AND old.status='pending' BEGIN
 INSERT INTO events(user,body,created) VALUES(new.user,'Заявка №'||new.id||' отклонена. '||new.reason,unixepoch()*1000);
END;
CREATE TRIGGER IF NOT EXISTS answer_notice AFTER UPDATE OF answer ON tickets WHEN new.answer IS NOT NULL BEGIN
 INSERT INTO events(user,body,created) VALUES(new.user,'Поддержка ответила на обращение №'||new.id||'. Откройте «Мои обращения».',unixepoch()*1000);
END;
CREATE TRIGGER IF NOT EXISTS advance_notice AFTER INSERT ON splits WHEN new.tenths>0 BEGIN
 INSERT INTO events(user,body,created) SELECT user,'Аванс +'||(new.tenths/10.0)||' Б · '||title,unixepoch()*1000 FROM holds WHERE id=new.hold;
END;
CREATE TRIGGER IF NOT EXISTS comment_notice AFTER UPDATE OF tenths ON splits WHEN new.tenths>0 BEGIN
 INSERT INTO events(user,body,created) SELECT user,'Комментарий одобрен · +'||(new.tenths/10.0)||' Б · '||title,unixepoch()*1000 FROM holds WHERE id=new.hold;
END;
CREATE TRIGGER IF NOT EXISTS route_notice AFTER INSERT ON events BEGIN
 UPDATE events SET delivery=1 WHERE id=new.id AND EXISTS(SELECT 1 FROM people WHERE user=new.user AND notify=1 AND blocked IS NULL);
END;
`);
  const person = (u) => one("SELECT * FROM people WHERE user=?", u);
  const notice = (u, body) =>
    run(
      "INSERT INTO events(user,body,created) VALUES(?,?,?)",
      u,
      body,
      Date.now(),
    );
  function join(u, code) {
    const inviter =
      code &&
      one("SELECT user FROM people WHERE code=? AND blocked IS NULL", code)
        ?.user;
    run(
      "INSERT OR IGNORE INTO people(user,code,joined,inviter) VALUES(?,?,?,?)",
      u,
      randomBytes(8).toString("hex"),
      Date.now(),
      inviter && inviter !== u ? inviter : null,
    );
    return person(u);
  }
  function trust(u) {
    const t = one(
      "SELECT count(*) n,count(DISTINCT c.owner) owners FROM holds h JOIN campaigns c ON c.id=h.campaign WHERE h.user=? AND h.status='paid'",
      u,
    );
    const failed = one(
      "SELECT count(*) n FROM holds WHERE user=? AND status='rejected' AND due>?",
      u,
      Date.now() - 29 * day,
    ).n;
    const level =
      t.n >= 10 && t.owners >= 3 && failed <= 1
        ? 2
        : t.n >= 3 && t.owners >= 2 && failed <= 2
          ? 1
          : 0;
    return {
      level,
      paid: t.n,
      owners: t.owners,
      failed,
      limit: [3, 8, 20][level],
    };
  }
  function referral(u) {
    const p = person(u);
    if (
      !p?.inviter ||
      p.bonus ||
      p.blocked ||
      Date.now() - p.joined < day ||
      person(p.inviter)?.blocked
    )
      return;
    const n = one(
      "SELECT count(DISTINCT c.owner) n FROM holds h JOIN campaigns c ON h.campaign=c.id WHERE h.user=? AND h.status='paid' AND c.owner NOT IN (?,?) AND c.owner NOT IN (SELECT user FROM people WHERE inviter=?)",
      u,
      u,
      p.inviter,
      p.inviter,
    ).n;
    if (
      n < 2 ||
      one(
        "SELECT count(*) n FROM people WHERE inviter=? AND bonus>?",
        p.inviter,
        Date.now() - day,
      ).n >= 5
    )
      return;
    if (
      run(
        "UPDATE people SET bonus=? WHERE user=? AND bonus IS NULL",
        Date.now(),
        u,
      ).changes
    )
      notice(p.inviter, "Активный друг · +5 Б");
  }
  const extra = (u) =>
    one(
      "SELECT 2*count(*)+3*count(new_refs.user) n FROM people LEFT JOIN new_refs USING(user) WHERE inviter=? AND bonus IS NOT NULL",
      u,
    ).n +
    one(
      "SELECT coalesce(sum(points),0) n FROM invoices WHERE user=? AND charge IS NOT NULL AND refunded=0",
      u,
    ).n;
  function guard(u) {
    check(
      !person(u)?.blocked,
      "Аккаунт ограничен. Обратитесь в поддержку через профиль.",
    );
  }
  function limit(u, c) {
    guard(u);
    const p = person(u);
    if (c.id) {
      guard(c.owner);
      check(
        p?.inviter !== c.owner && person(c.owner)?.inviter !== u,
        "Нельзя выполнять задания в своей реферальной паре.",
      );
      check(
        one(
          "SELECT count(*) n FROM holds h JOIN campaigns c ON c.id=h.campaign LEFT JOIN targeting t ON t.campaign=h.campaign WHERE h.user=? AND c.owner=? AND h.due-(coalesce(t.days,1)-1)*86400000>?",
          u,
          c.owner,
          Date.now(),
        ).n < 3,
        "Лимит одного заказчика — 3 заявки за сутки.",
      );
    } else
      check(
        one(
          "SELECT count(*) n FROM holds WHERE campaign=0 AND due>?",
          Date.now(),
        ).n < 100,
        "Дневной лимит стартовых бонусов исчерпан.",
      );
    check(
      one("SELECT count(*) n FROM holds WHERE user=? AND status='pending'", u)
        .n < trust(u).limit,
      "Лимит заявок на проверке. Сначала заберите доступные выплаты.",
    );
  }
  function profile(u) {
    const p = person(u);
    const refs = one(
      "SELECT count(*) invited,count(bonus) rewarded,2*count(bonus)+3*count(new_refs.user) points FROM people LEFT JOIN new_refs USING(user) WHERE inviter=?",
      u,
    );
    const rating = trust(u);
    const stats = all(
      `SELECT h.channel,count(*) verified,sum(CASE WHEN e.user IS NULL THEN 0 ELSE 1 END) departed FROM holds h JOIN campaigns c ON c.id=h.campaign LEFT JOIN exits e ON e.channel=h.channel AND e.user=h.user WHERE c.owner=? AND h.kind='sub' AND h.status='paid' GROUP BY h.channel`,
      u,
    );
    return {
      stats,
      rating,
      refs,
      code: p.code,
      blocked: p.blocked,
      notify: !!p.notify,
      events: all(
        "SELECT id,body,seen,created FROM events WHERE user=? ORDER BY id DESC LIMIT 50",
        u,
      ),
      stars: pack(),
      purchased: one(
        "SELECT coalesce(sum(points),0) n FROM invoices WHERE user=? AND charge IS NOT NULL AND refunded=0",
        u,
      ).n,
    };
  }
  function leaderboard(u) {
    const rows = all(
      `SELECT p.code,p.user,count(*) total FROM people p JOIN holds h ON p.user=h.user WHERE p.blocked IS NULL AND h.status='paid' AND h.campaign>0 GROUP BY p.user ORDER BY total DESC,p.code LIMIT 10`,
    );
    return rows.map((p) => ({
      alias: p.user === u ? "Вы" : "Участник " + p.code.slice(0, 5),
      total: p.total,
    }));
  }
  function moderate(u, d, balance) {
    const target = d.subject;
    if (target !== undefined) {
      check(
        Number.isSafeInteger(target) && target !== u && person(target),
        "Пользователь не найден или это ваш аккаунт.",
      );
      if (["ban", "unban"].includes(d.operation)) {
        const reason = String(d.reason || "").trim();
        check(
          reason.length >= 5 && reason.length <= 300,
          "Укажите причину решения.",
        );
        transaction(() => {
          const block = d.operation === "ban";
          run(
            "UPDATE people SET blocked=? WHERE user=?",
            block ? reason : null,
            target,
          );
          run(
            "INSERT INTO decisions(owner,subject,reason,created) VALUES(?,?,?,?)",
            u,
            target,
            (block ? "Блокировка · " : "Снятие · ") + reason,
            Date.now(),
          );
          notice(
            target,
            block ? "Аккаунт ограничен. " + reason : "Ограничения сняты.",
          );
        });
      }
    }
    const summary = one(
      `SELECT (SELECT count(*) FROM people) users,(SELECT count(*) FROM people WHERE blocked IS NOT NULL) banned,(SELECT count(*) FROM people WHERE bonus IS NOT NULL) referrals,(SELECT count(*) FROM holds WHERE status='paid') paid,(SELECT count(*) FROM holds WHERE status='pending') waiting,(SELECT count(*) FROM campaigns WHERE closed=0 AND paid<qty) active,(SELECT coalesce(sum(points),0) FROM awards WHERE channel=?) issued,(SELECT coalesce(sum(price),0) FROM holds WHERE status='pending') reserved,(SELECT count(*) FROM tickets WHERE answer IS NULL) tickets`,
      String(process.env.CHANNEL_ID),
    );
    const flagged = all(
      `SELECT p.user,p.blocked,count(h.id) fails FROM people p LEFT JOIN holds h ON h.user=p.user AND h.status='rejected' AND h.due>? GROUP BY p.user HAVING p.blocked IS NOT NULL OR count(h.id)>=3 ORDER BY fails DESC LIMIT 100`,
      Date.now() - 29 * day,
    );
    const pairs = all(
      "SELECT h.user,c.owner,count(*) n,sum(h.price) amount FROM holds h JOIN campaigns c ON c.id=h.campaign WHERE h.due>? AND h.status!='rejected' GROUP BY h.user,c.owner HAVING count(*)>=3 ORDER BY amount DESC LIMIT 30",
      Date.now() - 6 * day,
    );
    const account = target
      ? {
          user: target,
          blocked: person(target).blocked,
          balance: balance(target),
          trust: trust(target),
          actions: all(
            "SELECT reason,created FROM decisions WHERE subject=? ORDER BY id DESC LIMIT 5",
            target,
          ),
          recent: all(
            "SELECT title,price,status FROM holds WHERE user=? ORDER BY id DESC LIMIT 10",
            target,
          ),
        }
      : null;
    return {
      summary,
      flagged,
      pairs,
      account,
      disputes: all(
        "SELECT h.id,h.user,h.title,h.price FROM holds h JOIN lost l ON l.hold=h.id WHERE h.status='pending'",
      ),
    };
  }
  let sending = false;
  async function deliver() {
    if (sending) return;
    sending = true;
    try {
      run(
        "INSERT OR IGNORE INTO events(user,body,created,notice) SELECT user,'Доступна повторная проверка · '||title,?,'due:'||id FROM holds JOIN splits ON hold=id WHERE status='pending' AND tenths>0 AND due<=? AND NOT EXISTS(SELECT 1 FROM events WHERE notice='due:'||holds.id) LIMIT 100",
        Date.now(),
        Date.now(),
      );
      for (const row of all(
        "SELECT e.* FROM events e JOIN people p ON p.user=e.user WHERE delivery=1 AND notify=1 AND blocked IS NULL ORDER BY e.id LIMIT 5",
      )) {
        run("UPDATE events SET delivery=2 WHERE id=?", row.id);
        try {
          await telegram("sendMessage", { chat_id: row.user, text: row.body });
        } catch (e) {
          if (e.code === 403)
            run("UPDATE people SET notify=0 WHERE user=?", row.user);
        }
      }
    } finally {
      sending = false;
    }
  }
  function pack() {
    const stars = Number(process.env.STARS_PRICE),
      points = Number(process.env.STARS_POINTS);
    return [stars, points].every(
      (n) => Number.isSafeInteger(n) && n >= 1 && n <= 10000,
    )
      ? { stars, points }
      : null;
  }
  async function invoice(user) {
    guard(user);
    const p = pack();
    check(p, "Продажи пока не открыты.");
    const payload = randomBytes(20).toString("hex");
    run(
      "INSERT INTO invoices(payload,user,stars,points,created) VALUES(?,?,?,?,?)",
      payload,
      user,
      p.stars,
      p.points,
      Date.now(),
    );
    return telegram("createInvoiceLink", {
      title: "Взаимности",
      description: p.points + " Б для продвижения",
      payload,
      provider_token: "",
      currency: "XTR",
      prices: [{ label: "Баллы", amount: p.stars }],
    });
  }
  async function payment(update) {
    const q = update.pre_checkout_query,
      m = update.message;
    const a = q || m?.successful_payment || m?.refunded_payment;
    if (!a) return false;
    const row = one(
      "SELECT * FROM invoices WHERE payload=?",
      a.invoice_payload,
    );
    const valid =
      !!row &&
      row.user === (q || m).from.id &&
      a.currency === "XTR" &&
      a.total_amount === row.stars;
    if (q) {
      const ok =
        valid &&
        !row.charge &&
        !person(row.user)?.blocked &&
        Date.now() - row.created < 900000 &&
        row.stars === pack()?.stars &&
        row.points === pack()?.points;
      await telegram("answerPreCheckoutQuery", {
        pre_checkout_query_id: q.id,
        ok,
        error_message: ok ? undefined : "Счёт устарел. Создайте новый.",
      });
    } else if (valid && a.telegram_payment_charge_id) {
      if (m.refunded_payment) {
        if (
          run(
            "UPDATE invoices SET refunded=1 WHERE payload=? AND charge=? AND refunded=0",
            row.payload,
            a.telegram_payment_charge_id,
          ).changes
        )
          notice(row.user, "Возврат · −" + row.points + " Б");
      } else if (
        run(
          "UPDATE invoices SET charge=? WHERE payload=? AND charge IS NULL",
          a.telegram_payment_charge_id,
          row.payload,
        ).changes
      )
        notice(row.user, "Покупка · +" + row.points + " Б");
    }
    return true;
  }
  return {
    join,
    guard,
    limit,
    extra,
    profile,
    moderate,
    referral,
    leaderboard,
    deliver,
    invoice,
    payment,
  };
}
