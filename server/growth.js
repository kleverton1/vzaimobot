const day = 86400000;
export function growth({ db, one, all, run, check, transaction }) {
  db.function("app_ms", () => Date.now());
  db.exec(`
CREATE INDEX IF NOT EXISTS channel_history ON holds(channel,kind);
CREATE TABLE IF NOT EXISTS targeting(campaign INTEGER PRIMARY KEY,topic INTEGER,days INTEGER,strict INTEGER,extended INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS interests(user INTEGER,topic INTEGER,PRIMARY KEY(user,topic));
CREATE TABLE IF NOT EXISTS visits(user INTEGER PRIMARY KEY,stamp INTEGER);
CREATE INDEX IF NOT EXISTS recent ON visits(stamp);
CREATE TABLE IF NOT EXISTS reach(campaign INTEGER,user INTEGER,seen INTEGER,clicked INTEGER DEFAULT 0,PRIMARY KEY(campaign,user));
CREATE TABLE IF NOT EXISTS timeline(hold INTEGER PRIMARY KEY,user INTEGER,stamp INTEGER);
CREATE INDEX IF NOT EXISTS activity ON timeline(user,stamp);
CREATE INDEX IF NOT EXISTS timeline_days ON timeline(stamp);
CREATE TRIGGER IF NOT EXISTS activity_paid AFTER UPDATE OF status ON holds WHEN new.status='paid' AND new.campaign>0 BEGIN
 INSERT OR IGNORE INTO timeline VALUES(new.id,new.user,app_ms());
END;
CREATE TABLE IF NOT EXISTS departures(user INTEGER,channel TEXT,stamp INTEGER,PRIMARY KEY(user,channel));
CREATE TRIGGER IF NOT EXISTS activity_left AFTER INSERT ON exits BEGIN
 INSERT OR IGNORE INTO departures VALUES(new.user,new.channel,app_ms());
END;
CREATE TABLE IF NOT EXISTS prizes(user INTEGER,reason TEXT,points INTEGER,stamp INTEGER,PRIMARY KEY(user,reason));
CREATE INDEX IF NOT EXISTS prize_day ON prizes(stamp);
CREATE TABLE IF NOT EXISTS champion(stamp INTEGER PRIMARY KEY,channel TEXT);
`);
  const midnight = () => Math.floor(Date.now() / day) * day;
  const topic = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 9;
  const approved = `SELECT h.* FROM channels h JOIN reviews r ON r.channel=h.id JOIN people p ON p.user=h.owner WHERE r.status='approved' AND p.blocked IS NULL`;
  function target(u, d) {
    check(
      Array.isArray(d.topics) &&
        d.topics.length <= 9 &&
        d.topics.every((x) => topic(x) && x > 0),
      "Выберите интересы.",
    );
    transaction(() => {
      run("DELETE FROM interests WHERE user=?", u);
      for (const n of new Set(d.topics))
        run("INSERT INTO interests VALUES(?,?)", u, n);
    });
  }
  function eligible(u, id) {
    return !one(
      "SELECT 1 FROM targeting WHERE campaign=? AND strict=1 AND topic NOT IN (SELECT topic FROM interests WHERE user=?)",
      id,
      u,
    );
  }
  function record(u, d) {
    check(
      Array.isArray(d.ids) &&
        d.ids.length <= 30 &&
        d.ids.every(Number.isSafeInteger),
      "Ошибка статистики.",
    );
    for (const id of new Set(d.ids)) {
      run(
        `INSERT INTO reach(campaign,user,seen,clicked) SELECT c.id,?,?,? FROM campaigns c JOIN reviews r ON r.channel=c.channel WHERE c.id=? AND c.owner!=? AND c.closed=0 AND r.status='approved' ON CONFLICT(campaign,user) DO UPDATE SET clicked=1 WHERE excluded.clicked=1 AND reach.clicked=0`,
        u,
        Date.now(),
        d.click ? 1 : 0,
        id,
        u,
      );
    }
  }
  function prize(u, reason, points) {
    const stamp = midnight();
    if (
      one("SELECT coalesce(sum(points),0) n FROM prizes WHERE stamp>=?", stamp)
        .n +
        points >
      200
    )
      return;
    if (
      run(
        "INSERT OR IGNORE INTO prizes VALUES(?,?,?,?)",
        u,
        reason,
        points,
        Date.now(),
      ).changes
    )
      run(
        "INSERT INTO events(user,body,created) VALUES(?,?,?)",
        u,
        reason + " · +" + points + " Б",
        Date.now(),
      );
  }
  function progress(u) {
    const start = midnight();
    const counts = all(
      "SELECT cast(stamp/86400000 AS INTEGER) d,count(*) n FROM timeline WHERE user=? AND stamp>=? GROUP BY d ORDER BY d DESC",
      u,
      start - 6 * day,
    );
    const today = counts[0]?.d === start / day ? counts[0].n : 0;
    let streak = 0;
    for (const x of counts) {
      if (x.d !== start / day - streak) break;
      streak++;
    }
    const paid = one("SELECT count(*) n FROM timeline WHERE user=?", u).n;
    const loyal = one(
      "SELECT count(*) n FROM timeline t JOIN holds h ON h.id=t.hold WHERE t.user=? AND h.kind='sub' AND t.stamp<=? AND NOT EXISTS(SELECT 1 FROM exits e WHERE e.user=t.user AND e.channel=h.channel)",
      u,
      Date.now() - 7 * day,
    ).n;
    if (!one("SELECT 1 FROM people WHERE user=? AND blocked IS NOT NULL", u)) {
      const date = new Date(start).toISOString().slice(0, 10);
      if (paid >= 5 && one("SELECT 1 FROM (" + approved + ") WHERE owner=?", u))
        prize(u, "Старт канала", 5);
      if (today >= 5) prize(u, "5 заданий · " + date, 3);
      if (today >= 10) prize(u, "10 заданий · " + date, 5);
      if (streak === 7) prize(u, "Неделя активности", 20);
      if (loyal >= 10) prize(u, "10 подписок за неделю", 10);
    }
    return {
      today,
      streak,
      paid,
      loyal,
      prizes: all(
        "SELECT * FROM prizes WHERE user=? ORDER BY stamp DESC LIMIT 30",
        u,
      ),
    };
  }
  // Only compare placements recorded since tracking began. Never project from invented traffic.
  let cachedUntil = 0,
    estimates = {};
  function forecast() {
    if (Date.now() >= cachedUntil) {
      const samples = all(
        `WITH slots AS (
      SELECT b.campaign,b.cost,b.expires,b.expires-CASE WHEN b.cost=100 THEN 21600000 ELSE 86400000 END AS start FROM boosts b JOIN targeting USING(campaign)
      UNION ALL SELECT v.campaign,1000,v.expires,v.expires-86400000-43200000*t.extended FROM vip v JOIN targeting t USING(campaign)
      ) SELECT cost,round(avg(n)) expected FROM (SELECT cost,slots.campaign,expires,count(r.user) n FROM slots LEFT JOIN reach r ON r.campaign=slots.campaign AND r.seen BETWEEN start AND expires WHERE expires BETWEEN ? AND ? GROUP BY slots.campaign,cost,expires) GROUP BY cost HAVING count(*)>=5`,
        Date.now() - 30 * day,
        Date.now(),
      );
      estimates = Object.fromEntries(samples.map((x) => [x.cost, x.expected]));
      cachedUntil = Date.now() + 300000;
    }
    return estimates;
  }
  function summary(u) {
    const start = midnight();
    if (!one("SELECT 1 FROM champion WHERE stamp=?", start)) {
      const winner = one(
        `SELECT min(a.id) channel FROM (${approved}) a JOIN (SELECT user FROM timeline WHERE stamp>=? AND stamp<? GROUP BY user HAVING count(*)>=10) w ON w.user=a.owner WHERE NOT EXISTS(SELECT 1 FROM holds WHERE user=a.owner AND status='rejected' AND due>?) AND (SELECT count(DISTINCT c.owner) FROM timeline t JOIN holds h ON h.id=t.hold JOIN campaigns c ON c.id=h.campaign WHERE t.user=a.owner)>=3 GROUP BY a.owner ORDER BY random() LIMIT 1`,
        start - day,
        start,
        start - 30 * day,
      );
      run(
        "INSERT OR IGNORE INTO champion VALUES(?,?)",
        start,
        winner?.channel ?? null,
      );
    }
    return {
      estimates: forecast(),
      topics: all("SELECT topic FROM interests WHERE user=?", u).map(
        (x) => x.topic,
      ),
      winner: one(
        "SELECT handle,title FROM (" +
          approved +
          ") WHERE id=(SELECT channel FROM champion WHERE stamp=?)",
        start,
      ),
      stats: one(
        `SELECT (SELECT count(*) FROM visits WHERE stamp>?) online,(SELECT count(*) FROM people) users,(SELECT count(*) FROM (${approved})) channels,(SELECT count(*) FROM timeline WHERE stamp>=?) done`,
        Date.now() - 300000,
        start,
      ),
      progress: progress(u),
    };
  }
  function analytics(channel) {
    const start = midnight() - 29 * day;
    const totals = one(
      "SELECT count(*) impressions,coalesce(sum(clicked),0) clicks FROM reach JOIN campaigns c ON c.id=reach.campaign WHERE c.channel=?",
      channel,
    );
    const history = all(
      `SELECT cast(stamp/86400000 AS INTEGER) d,sum(delta) n FROM (SELECT stamp,1 delta FROM timeline t JOIN holds h ON h.id=t.hold WHERE h.channel=? AND h.kind='sub' AND stamp>=? UNION ALL SELECT d.stamp,-1 FROM departures d JOIN holds h ON h.channel=d.channel AND h.user=d.user JOIN timeline t ON t.hold=h.id WHERE d.channel=? AND h.kind='sub' AND d.stamp>=? AND d.stamp>=t.stamp) GROUP BY d`,
      channel,
      start,
      channel,
      start,
    );
    return {
      ...totals,
      series: Array.from(
        { length: 30 },
        (_, i) => history.find((x) => x.d === start / day + i)?.n || 0,
      ),
    };
  }
  return {
    summary,
    analytics,
    record,
    target,
    eligible,
    topic,
    bonus: (u) =>
      one("SELECT coalesce(sum(points),0) n FROM prizes WHERE user=?", u).n,
  };
}
