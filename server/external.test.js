import { test } from "node:test";
import assert from "node:assert/strict";
import { previewExternal } from "./external.js";
test("parse external links without authorizing publication or payment", () => {
  for (const [link, platform, action] of [
    ["youtube.com/@Автор", "youtube", "subscribe"],
    ["youtube.com/shorts/abcdefghijk", "youtube", "like"],
    ["youtu.be/abcdefghijk?si=x", "youtube", "like"],
    ["www.youtube.com/watch?v=abcdefghijk", "youtube", "like"],
    ["m.vk.com/wall-123_42", "vk", "like"],
    ["vk.ru/public123", "vk", "subscribe"],
  ]) {
    const p = previewExternal("https://" + link);
    assert.deepEqual(
      [p.platform, p.action, p.publishable, p.rewardEligible],
      [platform, action, false, false],
    );
    assert.ok(!p.canonical.includes("si="));
  }
});
test("reject lookalikes, credentials, redirects, ambiguous identifiers and screenshots", () => {
  for (const v of [
    "https://vk.com.evil.example/club123",
    "https://u@vk.com/club1",
    "https://vk.com/away.php?to=x",
    "https://youtube.com/watch?v=abcdefghijk&v=aaaaaaaaaaa",
    "https://youtu.be/abc",
    "http://vk.com/club1",
    "https://vk.com/id123",
    "https://youtube.com/@%zz",
    { screenshot: "file" },
  ])
    assert.equal(previewExternal(v), null);
});
import { DatabaseSync } from "node:sqlite";
import { external } from "./external.js";
function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE people(user,blocked,inviter); CREATE TABLE events(user,body,created)",
  );
  const one = (q, ...args) => db.prepare(q).get(...args),
    all = (q, ...args) => db.prepare(q).all(...args),
    run = (q, ...args) => db.prepare(q).run(...args);
  const app = external({
    db,
    one,
    all,
    run,
    check: (x, m) => assert.ok(x, m),
    balance: (u) => 20 + app.delta(u),
    guard: () => {},
    forbidden: () => false,
    transaction: (fn) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  });
  return app;
}
const job = {
  op: "create",
  net: "threads",
  kind: "article",
  url: "https://threads.net/@source/post/ABCD123?igshid=abc",
  body: "Предложите три оригинальные идеи для летнего отдыха в городе",
  nonce: "test-001",
};
const allow = { job: 1, phase: "review", approve: true };
test("Threads proof requires exclusive claim, unique link, manual repeat and exactly one payment", (t) => {
  const app = setup(t);
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  app.handle(1, job);
  app.handle(1, job);
  assert.equal(app.delta(1), -20);
  assert.equal(app.list(2).length, 0);
  app.moderate(9, { external: allow });
  const take = { op: "take", id: 1 };
  assert.throws(() => app.handle(1, take));
  app.handle(2, take);
  assert.ok(app.list(2)[0].code);
  assert.equal(app.list(1)[0].code, null);
  assert.throws(() => app.handle(3, take));
  assert.throws(() => app.handle(1, { op: "cancel", id: 1 }));
  time += 7200001;
  app.handle(3, take);
  const send = {
    op: "submit",
    id: 1,
    answer: "https://www.threads.com/@user/post/XXYZ01234",
  };
  assert.throws(() => app.handle(2, send));
  for (const answer of [
    job.url,
    "https://threads.com.example.com/@user/post/XXYZ01234",
    "https://threads.com/@source/post/XXYZ01234",
    "screenshot",
  ])
    assert.throws(() => app.handle(3, { ...send, answer }));
  app.handle(3, send);
  assert.equal(app.list(1)[0].answer, null);
  const first = { ...allow, phase: "pending", rid: app.list(3)[0].rid };
  assert.throws(() => app.moderate(3, { external: first }));
  app.moderate(9, { external: first });
  const repeat = { ...first, phase: "repeat" };
  assert.throws(() => app.moderate(9, { external: repeat }));
  assert.equal(app.delta(3), 0);
  time += 86400000;
  app.moderate(9, { external: repeat });
  assert.equal(app.delta(3), 20);
  assert.equal(app.list(1)[0].answer, send.answer);
  assert.throws(() => app.moderate(9, { external: repeat }));
  assert.equal(app.delta(3), 20);
  app.handle(4, job);
  app.moderate(9, { external: { ...allow, job: 2 } });
  app.handle(5, { ...take, id: 2 });
  assert.throws(() => app.handle(5, { ...send, id: 2 }));
});
test("feedback on four networks, refund, private delivery and moderation", (t) => {
  const app = setup(t);
  const links = {
    threads: job.url,
    youtube: "https://youtu.be/abcdefghijk",
    vk: "https://vk.com/wall-123_42",
    instagram: "https://www.instagram.com/reel/ABCDEF/",
  };
  let id = 0;
  for (const [net, url] of Object.entries(links)) {
    id++;
    app.handle(1, {
      ...job,
      kind: "feedback",
      url,
      net,
      nonce: "brief-00" + id,
    });
  }
  assert.equal(app.delta(1), -20);
  app.handle(1, { op: "cancel", id: 1 });
  app.moderate(9, {
    external: {
      job: 2,
      approve: false,
      phase: "review",
      reason: "Неполное описание",
    },
  });
  assert.equal(app.delta(1), -10);
  app.moderate(9, { external: { ...allow, job: 3 } });
  app.handle(2, { op: "take", id: 3 });
  assert.throws(() =>
    app.handle(2, { op: "submit", id: 3, answer: "Отлично!" }),
  );
  const answer =
    "В первом абзаце стоит подробнее рассказать о возможностях маршрута, добавить карту, время поездки и несколько фотографий главной площади.";
  app.handle(2, { op: "submit", id: 3, answer });
  assert.equal(app.list(1).find((x) => x.id === 3).answer, null);
  app.moderate(9, {
    external: {
      job: 3,
      rid: app.list(2)[0].rid,
      phase: "pending",
      approve: true,
    },
  });
  assert.equal(app.delta(2), 5);
  assert.equal(app.list(1).find((x) => x.id === 3).answer, answer);
  assert.equal(app.list(4).length, 0);
});
