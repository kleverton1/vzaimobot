// SQLite stores only matched evidence. Never persist general discussion traffic.
export function proofs({
  guard,
  limit,
  db,
  one,
  all,
  run,
  transaction,
  requireThat: check,
  telegram,
  member,
  admin,
  joined,
  forbidden,
}) {
  const day = 86400000;
  db.exec(`
CREATE TABLE IF NOT EXISTS deferred(hold INTEGER PRIMARY KEY,retry INTEGER);
CREATE TABLE IF NOT EXISTS specs(campaign INTEGER PRIMARY KEY,kind TEXT,target TEXT,post INTEGER,room TEXT,root INTEGER);
CREATE TABLE IF NOT EXISTS threads(channel TEXT,post INTEGER,room TEXT,root INTEGER,PRIMARY KEY(channel,post));
CREATE TABLE IF NOT EXISTS attempts(user INTEGER,campaign INTEGER,since INTEGER,stamp INTEGER DEFAULT 0,valid INTEGER DEFAULT 0,body TEXT,message INTEGER,PRIMARY KEY(user,campaign));
CREATE TABLE IF NOT EXISTS holds(id INTEGER PRIMARY KEY,user INTEGER,campaign INTEGER,channel TEXT,target TEXT,kind TEXT,title TEXT,price INTEGER,due INTEGER,status TEXT DEFAULT 'pending',reason TEXT,UNIQUE(user,target));
CREATE TABLE IF NOT EXISTS quick_exits(user INTEGER,channel TEXT,stamp INTEGER,PRIMARY KEY(user,channel));
CREATE TABLE IF NOT EXISTS exits(user INTEGER,channel TEXT,PRIMARY KEY(user,channel));
CREATE INDEX IF NOT EXISTS attempts_body ON attempts(body);
CREATE INDEX IF NOT EXISTS holds_due ON holds(status,due);
-- Only new claims have a row. Legacy claims keep their original release rules.
CREATE TABLE IF NOT EXISTS splits(hold INTEGER PRIMARY KEY, tenths INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS holds_by_campaign ON holds(campaign,status);
CREATE INDEX IF NOT EXISTS attempt_tasks ON attempts(campaign,user);
INSERT OR IGNORE INTO specs(campaign,kind,target) SELECT id,'sub',channel FROM campaigns;
`);
  function pauseUntil(user) {
    return (
      one(
        "SELECT stamp FROM quick_exits WHERE user=? AND stamp>? ORDER BY stamp DESC LIMIT 1 OFFSET 2",
        user,
        Date.now() - 7 * day,
      )?.stamp +
        7 * day || 0
    );
  }
  let bot;
  async function botAdmin(chat) {
    bot ??= await telegram("getMe");
    check(
      admin(await member(chat, bot.id)),
      "Бот должен быть администратором канала и для заданий на посты — группы обсуждений.",
    );
  }
  async function spec(chat, d) {
    const kind = d.kind ?? "sub";
    check(
      ["sub", "comment", "reaction"].includes(kind),
      "Неизвестный тип задания.",
    );
    const channel = String(chat.id);
    if (kind === "sub") return [kind, channel, null, null, null];
    const match = /^https:\/\/t\.me\/([a-z0-9_]+)\/([1-9]\d{0,9})\/?$/i.exec(
      String(d.post).trim(),
    );
    check(
      match && match[1].toLowerCase() === chat.username.toLowerCase(),
      "Вставьте ссылку на пост выбранного канала.",
    );
    const post = Number(match[2]);
    const thread = one(
      "SELECT * FROM threads WHERE channel=? AND post=?",
      channel,
      post,
    );
    check(
      chat.linked_chat_id,
      "Сначала подключите группу обсуждений к каналу.",
    );
    await botAdmin(chat.linked_chat_id);
    check(
      thread && thread.room === String(chat.linked_chat_id),
      "Нужен новый пост, который бот увидел после подключения группы обсуждений.",
    );
    return [
      kind,
      channel + ":" + kind + ":" + post,
      post,
      thread.room,
      thread.root,
    ];
  }
  function reject(id, reason) {
    run(
      "UPDATE holds SET status='rejected',reason=? WHERE id=? AND status='pending'",
      reason,
      id,
    );
  }
  function record(user, campaign, date, valid, body = null, message = null) {
    const row = one(
      "SELECT * FROM attempts WHERE user=? AND campaign=?",
      user,
      campaign,
    );
    if (
      !row ||
      date < row.since ||
      date < row.stamp ||
      (date === row.stamp && !row.valid)
    )
      return;
    if (row.message && message && row.message !== message) return;
    run(
      "UPDATE attempts SET stamp=?,valid=?,body=?,message=? WHERE user=? AND campaign=?",
      date,
      +valid,
      body,
      message,
      user,
      campaign,
    );
    if (!valid)
      run(
        "UPDATE holds SET status='rejected',reason='Действие отменено или комментарий изменён' WHERE campaign=? AND user=? AND status='pending'",
        campaign,
        user,
      );
  }
  function event(update, seed) {
    const m = update.message || update.edited_message;
    const r = update.message_reaction;
    const change = update.chat_member;
    if (
      update.my_chat_member &&
      !admin(update.my_chat_member.new_chat_member)
    ) {
      const key = String(update.my_chat_member.chat.id);
      transaction(() => {
        run(
          "INSERT OR IGNORE INTO lost SELECT id,unixepoch()*1000 FROM holds WHERE status='pending' AND (channel=? OR campaign IN (SELECT campaign FROM specs WHERE room=?))",
          key,
          key,
        );
        run(
          "UPDATE campaigns SET closed=1 WHERE channel=? OR id IN (SELECT campaign FROM specs WHERE room=?)",
          key,
          key,
        );
      });
    }
    if (change) {
      const channel = String(change.chat.id),
        user = change.new_chat_member.user.id;
      if (
        joined(change.old_chat_member) &&
        !joined(change.new_chat_member) &&
        one("SELECT id FROM channels WHERE id=?", channel)
      ) {
        const early = one(
          "SELECT h.id FROM holds h LEFT JOIN timeline t ON t.hold=h.id JOIN attempts a ON a.campaign=h.campaign AND a.user=h.user WHERE h.user=? AND h.channel=? AND h.kind='sub' AND a.since<=? AND (h.status='pending' OR (h.status='paid' AND t.stamp>?))",
          user,
          channel,
          change.date,
          Date.now() - 7 * day,
        );
        if (
          early &&
          change.new_chat_member.status === "left" &&
          (!change.from || change.from.id === user)
        )
          run(
            "INSERT OR IGNORE INTO quick_exits VALUES(?,?,?)",
            user,
            channel,
            Date.now(),
          );
        run("INSERT OR IGNORE INTO exits VALUES(?,?)", user, channel);
      }
      const valid =
        !joined(change.old_chat_member) &&
        change.new_chat_member.status === "member";
      if (!valid && change.new_chat_member.status === "member") return;
      if (channel === String(seed?.id)) record(user, 0, change.date, valid);
      for (const c of all(
        "SELECT campaign FROM specs JOIN attempts USING(campaign) WHERE target=? AND user=?",
        channel,
        user,
      ))
        record(user, c.campaign, change.date, valid);
      return;
    }
    if (m?.is_automatic_forward && m.forward_origin?.type === "channel") {
      const id = String(m.forward_origin.chat.id);
      if (
        !forbidden({ title: m.text || m.caption || "" }) &&
        one("SELECT id FROM channels WHERE id=?", id)
      )
        run(
          "INSERT OR REPLACE INTO threads VALUES(?,?,?,?)",
          id,
          m.forward_origin.message_id,
          String(m.chat.id),
          m.message_id,
        );
      return;
    }
    const actor = r?.user || m?.from;
    if (
      !actor ||
      actor.is_bot ||
      m?.sender_chat ||
      m?.forward_origin ||
      m?.via_bot ||
      r?.actor_chat
    )
      return;
    const room = String((r || m).chat.id);
    const root = r?.message_id || m?.reply_to_message?.message_id;
    if (!root) return;
    const rows = all(
      "SELECT s.campaign FROM specs s JOIN attempts a USING(campaign) WHERE s.room=? AND s.root=? AND s.kind=? AND a.user=?",
      room,
      root,
      r ? "reaction" : "comment",
      actor.id,
    );
    for (const c of rows) {
      if (r) {
        const valid = r.new_reaction?.some((x) => x.type === "emoji");
        if (valid && r.old_reaction?.length) continue;
        record(actor.id, c.campaign, r.date, !!valid);
      } else {
        const text = (m.text || "")
          .normalize("NFKC")
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim();
        const words = text.split(" ").filter((w) => w.length >= 2);
        const ok =
          !update.edited_message &&
          text.length >= 40 &&
          text.length <= 600 &&
          new Set(words).size >= 7 &&
          !/https?:|t\.me\/|@/i.test(m.text) &&
          !forbidden({ title: text });
        const dup =
          ok &&
          one(
            "SELECT 1 FROM attempts WHERE body=? AND (user!=? OR campaign!=?)",
            text,
            actor.id,
            c.campaign,
          );
        record(
          actor.id,
          c.campaign,
          m.edit_date || m.date,
          ok && !dup,
          ok && !dup ? text : null,
          ok && !dup ? m.message_id : null,
        );
      }
    }
  }
  async function submit(path, user, c, chat) {
    const id = c.id;
    const s = id
      ? one("SELECT * FROM specs WHERE campaign=?", id)
      : { target: c.channel, kind: "sub" };
    check(
      s &&
        !one(
          "SELECT 1 FROM awards WHERE user=? AND channel=?",
          user,
          s.target,
        ) &&
        !one("SELECT 1 FROM holds WHERE user=? AND target=?", user, s.target),
      "Это задание уже отправлено или выполнено.",
    );
    if (
      id &&
      s.kind === "sub" &&
      path === "/start" &&
      !one("SELECT 1 FROM attempts WHERE user=? AND campaign=?", user, id)
    )
      check(
        !pauseUntil(user),
        "Три ранние отписки за неделю. Новые задания на подписку временно недоступны.",
      );
    if (id && s.kind === "sub")
      check(
        !one("SELECT 1 FROM exits WHERE user=? AND channel=?", user, c.channel),
        "Повторная подписка не оплачивается.",
      );
    await botAdmin(c.channel);
    const m = await member(c.channel, user);
    if (id)
      check(
        !admin(m),
        "Администраторы не могут выполнять задания своего канала.",
      );
    if (s.room) {
      check(String(chat.linked_chat_id) === s.room, "Обсуждения отключены.");
      await botAdmin(s.room);
      check(
        !admin(await member(s.room, user)),
        "Администраторы обсуждения не участвуют.",
      );
    }
    guard(user);
    if (id) {
      guard(c.owner);
      check(
        !one(
          "SELECT 1 FROM vip WHERE campaign=? AND expires<=?",
          id,
          Date.now(),
        ),
        "Срок VIP-размещения истёк.",
      );
    }
    if (path === "/start") {
      if (
        id &&
        s.kind === "sub" &&
        joined(m) &&
        !one("SELECT 1 FROM attempts WHERE user=? AND campaign=?", user, id)
      )
        run("INSERT OR IGNORE INTO exits VALUES(?,?)", user, c.channel);
      check(s.kind !== "sub" || !joined(m), "Вы уже подписаны.");
      run(
        "INSERT OR IGNORE INTO attempts(user,campaign,since) VALUES(?,?,?)",
        user,
        id,
        Math.floor(Date.now() / 1000),
      );
      return;
    }
    if (s.kind === "sub")
      check(joined(m), "Telegram пока не подтвердил подписку.");
    transaction(() => {
      limit(user, c);
      if (id) {
        const proof = one(
          "SELECT * FROM attempts WHERE user=? AND campaign=?",
          user,
          id,
        );
        check(
          proof?.valid && proof.stamp >= Date.now() / 1000 - 86400,
          "Нет свежего подтверждения Telegram. Проверьте условия и повторите проверку через минуту.",
        );
        check(
          one(
            "SELECT 1 FROM campaigns c JOIN reviews r ON r.channel=c.channel WHERE c.id=? AND r.status='approved' AND c.closed=0 AND c.qty>c.paid+(SELECT count(*) FROM holds WHERE campaign=c.id AND status='pending')",
            id,
          ),
          "Свободных мест больше нет.",
        );
      } else
        run(
          "INSERT OR IGNORE INTO attempts(user,campaign,since,valid) VALUES(?,0,?,1)",
          user,
          Math.floor(Date.now() / 1000),
        );
      check(
        run(
          "INSERT OR IGNORE INTO holds(user,campaign,channel,target,kind,title,price,due) VALUES(?,?,?,?,?,?,?,?)",
          user,
          id,
          c.channel,
          s.target,
          s.kind,
          chat.title,
          c.price,
          Date.now() +
            day *
              (one("SELECT days FROM targeting WHERE campaign=?", id)?.days ||
                1),
        ).changes,
        "Повторная заявка.",
      );
      run(
        "INSERT INTO splits(hold,tenths) VALUES(last_insert_rowid(),?)",
        s.kind === "comment" ? 0 : c.price * 3,
      );
    });
  }
  const reports = `SELECT h.*,p.tenths,a.body,a.message,s.room,s.root FROM holds h LEFT JOIN splits p ON p.hold=h.id LEFT JOIN attempts a ON a.campaign=h.campaign AND a.user=h.user LEFT JOIN specs s ON s.campaign=h.campaign`;
  async function settle(id, user, moderator, reason) {
    const h = one(reports + " WHERE h.id=? AND h.status='pending'", id);
    check(h, "Заявка уже обработана.");
    guard(h.user);
    check(
      moderator
        ? h.kind === "comment" && user !== h.user && !h.tenths
        : user === h.user && (h.kind !== "comment" || h.tenths > 0),
      "Недоступно.",
    );
    if (reason) {
      check(moderator && reason.trim().length >= 5, "Укажите причину отказа.");
      reject(id, reason.slice(0, 400));
      return;
    }
    const approve = moderator && h.tenths === 0;
    if (!approve)
      check(Date.now() >= h.due, "Срок повторной проверки ещё не наступил.");
    await botAdmin(h.channel);
    if (h.room) {
      await botAdmin(h.room);
      if (admin(await member(h.room, h.user)))
        return reject(id, "Администраторы обсуждения не участвуют.");
    }
    const m = await member(h.channel, h.user);
    if (h.campaign && h.kind === "sub" && m.status === "left") {
      run(
        "INSERT OR IGNORE INTO quick_exits VALUES(?,?,?)",
        h.user,
        h.channel,
        Date.now(),
      );
      run("INSERT OR IGNORE INTO exits VALUES(?,?)", h.user, h.channel);
    }
    if ((h.kind === "sub" && !joined(m)) || (h.campaign && admin(m)))
      return reject(id, "Подписка не подтверждена или вы администратор.");
    transaction(() => {
      guard(h.user);
      if (h.campaign) {
        check(
          one(
            "SELECT 1 FROM reviews WHERE channel=? AND status='approved'",
            h.channel,
          ),
          "Канал на проверке.",
        );
        check(
          one(
            "SELECT valid FROM attempts WHERE user=? AND campaign=?",
            h.user,
            h.campaign,
          )?.valid,
          "Нет подтверждения.",
        );
        if (approve) {
          check(
            run(
              "UPDATE splits SET tenths=? WHERE hold=? AND tenths=0 AND EXISTS(SELECT 1 FROM holds WHERE id=? AND status='pending')",
              h.price * 3,
              id,
              id,
            ).changes,
            "Заявка уже обработана.",
          );
          return;
        }
        check(
          run(
            "UPDATE campaigns SET paid=paid+1 WHERE id=? AND paid<qty",
            h.campaign,
          ).changes,
          "Лимит исчерпан.",
        );
      }
      check(
        run(
          "UPDATE holds SET status='paid' WHERE id=? AND status='pending'",
          id,
        ).changes,
        "Заявка уже обработана.",
      );
      run("INSERT INTO awards VALUES(?,?,?)", h.user, h.target, h.price);
    });
  }
  // Process a small batch to avoid bursts against Telegram and SQLite.
  let running = false;
  async function release() {
    if (running) return;
    running = true;
    try {
      for (const row of all(
        "SELECT id,user FROM holds WHERE status='pending' AND kind!='comment' AND NOT EXISTS(SELECT 1 FROM splits WHERE hold=holds.id) AND due<=? AND NOT EXISTS(SELECT 1 FROM deferred WHERE hold=holds.id AND retry>?) ORDER BY due LIMIT 5",
        Date.now(),
        Date.now(),
      )) {
        try {
          await settle(row.id, row.user, false);
        } catch {
          run(
            "INSERT OR REPLACE INTO deferred VALUES(?,?)",
            row.id,
            Date.now() + 300000,
          );
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    pauseUntil,
    release,
    spec,
    event,
    submit,
    settle,
    queue: () =>
      all(
        reports +
          " WHERE h.status='pending' AND h.kind='comment' AND coalesce(p.tenths,0)=0 ORDER BY h.due",
      ),
  };
}
