import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { growth } from "./growth.js";
const day = 86400000;
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE people(user INTEGER,blocked TEXT);
 CREATE TABLE channels(id TEXT,owner INTEGER,title TEXT,handle TEXT);
 CREATE TABLE reviews(channel TEXT,status TEXT);
 CREATE TABLE campaigns(id INTEGER,owner INTEGER,channel TEXT,closed INTEGER DEFAULT 0);
 CREATE TABLE holds(id INTEGER PRIMARY KEY,user INTEGER,channel TEXT,campaign INTEGER,status TEXT,kind TEXT,due INTEGER);
 CREATE TABLE exits(user INTEGER,channel TEXT);
 CREATE TABLE events(user INTEGER,body TEXT,created INTEGER);
 CREATE TABLE boosts(campaign INTEGER,cost INTEGER,expires INTEGER);
 CREATE TABLE vip(campaign INTEGER,expires INTEGER);`);
  const run = (s, ...a) => db.prepare(s).run(...a),
    one = (s, ...a) => db.prepare(s).get(...a),
    all = (s, ...a) => db.prepare(s).all(...a);
  const g = growth({
    db,
    run,
    all,
    one,
    transaction: (f) => f(),
    check: (v, m) => assert.ok(v, m),
  });
  for (let i = 1; i <= 5; i++) {
    run("INSERT INTO people VALUES(?,NULL)", i);
    run(
      "INSERT INTO channels VALUES(?,?,?,?)",
      String(-i),
      i,
      "Test" + i,
      "test" + i,
    );
    run("INSERT INTO reviews VALUES(?,'approved')", String(-i));
    run(
      "INSERT INTO campaigns(id,owner,channel) VALUES(?,?,?)",
      i,
      i,
      String(-i),
    );
  }
  return { g, run };
}
test("daily rewards are capped, paid once, and channel of the day rotates on UTC days", (t) => {
  const { g, run } = fixture(t);
  let now = 20000 * day;
  t.mock.method(Date, "now", () => now);
  function pay(user, n) {
    for (let i = 0; i < n; i++) {
      run(
        "INSERT INTO holds(user,channel,campaign,status,kind,due) VALUES(?,?,?,'pending','sub',?)",
        user,
        String(-2 - i),
        2 + (i % 3),
        now,
      );
      run("UPDATE holds SET status='paid' WHERE status='pending'");
    }
  }
  pay(1, 10);
  assert.equal(g.summary(1).progress.today, 10);
  g.summary(1);
  assert.equal(g.bonus(1), 13);
  run("INSERT INTO prizes VALUES(4,'budget',187,?)", now);
  pay(5, 5);
  g.summary(5);
  assert.equal(g.bonus(5), 0);
  now += day;
  assert.equal(g.summary(1).winner.handle, "test1");
  for (let i = 0; i < 6; i++) {
    pay(1, 1);
    g.summary(1);
    now += day;
  }
  assert.equal(g.bonus(1), 33);
  assert.equal(g.summary(1).progress.loyal, 10);
  assert.equal(g.bonus(1), 43);
  run("INSERT INTO exits VALUES(1,'-2')");
  assert.equal(g.summary(1).progress.loyal, 9);
  assert.equal(g.analytics("-2").series.at(-1), -7);
});
