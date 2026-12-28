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
function decodeURIPath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

export function external({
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
      "UPDATE briefs SET status='cancel' WHERE kind='feedback' AND status IN ('review','open') AND NOT EXISTS(SELECT 1 FROM responses WHERE job=briefs.id AND status!='rejected')",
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
      "INSERT OR REPLACE INTO cooldown SELECT job,worker,deadline+? FROM responses WHERE status='writing' AND deadline<=?",
      22 * hour,
      Date.now(),
    );
    run(
      "DELETE FROM responses WHERE status='writing' AND deadline<=?",
      Date.now(),
    );
    retire();
  }
  function delta(u) {
    return (
      one(
        "SELECT coalesce(sum(price),0) n FROM responses r JOIN briefs b ON b.id=r.job WHERE r.worker=? AND r.status='paid'",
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
      query +
        ` WHERE b.owner=? OR r.worker=? OR (b.status='open' AND NOT EXISTS(SELECT 1 FROM responses WHERE job=b.id AND status!='rejected') AND NOT EXISTS(SELECT 1 FROM people WHERE user=b.owner AND blocked IS NOT NULL)) ORDER BY b.id DESC`,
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
    transaction(() => {
      if (op === "create") {
        const link = previewExternal(d.url),
          body = String(d.body ?? "").trim();
        check(
          link &&
            link.platform === d.net &&
            !["subscribe"].includes(link.action),
          "Укажите прямую HTTPS-ссылку на публикацию выбранной площадки.",
        );
        check(
          d.net === "threads" && d.kind === "article",
          "Недоступный формат.",
        );
        check(
          body.length >= 30 &&
            body.length <= 600 &&
            !forbidden({ title: body + " " + link.canonical }) &&
            !/https?:|www\.|t\.me\/|подпиш|лайк|репост|накрутк/i.test(body),
          "Опишите материал и задачу в 30–600 символах без ссылок, накрутки и запрещённых тем.",
        );
        check(
          typeof d.nonce === "string" && /^[a-z0-9-]{8,64}$/i.test(d.nonce),
          "Повторите создание.",
        );
        if (one("SELECT 1 FROM briefs WHERE owner=? AND nonce=?", u, d.nonce))
          return;
        check(
          !one(
            "SELECT 1 FROM briefs WHERE owner=? AND url=? AND status IN ('review','open')",
            u,
            link.canonical,
          ),
          "Для этой ссылки уже есть задание.",
        );
        check(
          one(
            "SELECT count(*) n FROM briefs WHERE owner=? AND status IN ('review','open')",
            u,
          ).n < 5,
          "Лимит — пять активных заданий.",
        );
        const price = 20;
        check(balance(u) >= price, "Недостаточно баллов.");
        run(
          "INSERT INTO briefs(owner,net,kind,url,body,price,nonce) VALUES(?,?,?,?,?,?,?)",
          u,
          d.net,
          d.kind,
          link.canonical,
          body,
          price,
          d.nonce,
        );
        return;
      }
      const b = one("SELECT * FROM briefs WHERE id=?", id);
      check(b && ["review", "open"].includes(b.status), "Задание недоступно.");
      const r = one(
        "SELECT * FROM responses WHERE job=? AND status!='rejected'",
        id,
      );
      if (op === "cancel") {
        check(b.owner === u && !r, "Задание уже взяли в работу.");
        run("UPDATE briefs SET status='cancel' WHERE id=?", id);
        return;
      }
      check(
        !moderator && b.owner !== u && b.status === "open",
        "Это задание нельзя выполнить.",
      );
      guard(b.owner);
      if (op === "take") {
        check(b.kind === "article", "Формат закрыт.");
        check(
          !one(
            "SELECT 1 FROM cooldown WHERE job=? AND worker=? AND until>?",
            id,
            u,
            Date.now(),
          ),
          "После пропуска срока повторно взять эту работу можно через 22 часа.",
        );
        check(
          !r && !one("SELECT 1 FROM responses WHERE job=? AND worker=?", id, u),
          "Задание уже занято или ранее отклонено.",
        );
        check(
          !one(
            "SELECT 1 FROM people WHERE (user=? AND inviter=?) OR (user=? AND inviter=?)",
            u,
            b.owner,
            b.owner,
            u,
          ),
          "Нельзя выполнять задания реферальной пары.",
        );
        check(
          one(
            "SELECT count(*) n FROM responses WHERE worker=? AND status IN ('writing','pending','repeat')",
            u,
          ).n < 3,
          "Не более трёх работ одновременно.",
        );
        run(
          "INSERT INTO responses(job,worker,code,status,deadline) VALUES(?,?,'VM-'||upper(hex(randomblob(6))),'writing',?)",
          id,
          u,
          Date.now() + 2 * hour,
        );
        return;
      }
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
              Date.now() + 24 * hour,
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
  return { delta, list, handle, moderate };
}
