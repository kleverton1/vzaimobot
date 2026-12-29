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
import { forbidden } from "./content.js";
import { external } from "./external.js";
function setup(t, initial = 20) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE people(user,blocked,inviter); CREATE TABLE events(user,body,created)",
  );
  const one = (q, ...args) => db.prepare(q).get(...args),
    all = (q, ...args) => db.prepare(q).all(...args),
    run = (q, ...args) => db.prepare(q).run(...args);
  const init = () =>
    external({
      db,
      one,
      all,
      run,
      check: (x, m) => assert.ok(x, m),
      balance: (u) => initial + app.delta(u),
      guard: () => {},
      forbidden,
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
  const app = init();
  return { ...app, db, init };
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
  assert.throws(() => app.handle(1, job));
  app.db
    .prepare(
      "INSERT INTO briefs(id,owner,kind,net,url,price,status) VALUES(1,1,'article','threads',?,20,'open')",
    )
    .run(job.url);
  app.db.exec(
    "INSERT INTO briefs(id,owner,kind,net,price,status) VALUES(2,1,'article','threads',20,'review'),(3,1,'article','threads',20,'open')",
  );
  app.db
    .prepare(
      "INSERT INTO responses(job,worker,code,status,deadline) VALUES(1,3,'old','writing',?)",
    )
    .run(time + 7200000);
  app.init();
  assert.equal(app.delta(1), -20);
  assert.equal(app.list(2).length, 0);
  assert.throws(() => app.handle(2, { op: "take", id: 1 }));
  assert.throws(() => app.moderate(9, { external: { ...allow, job: 2 } }));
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
  assert.equal(app.list(1).find((x) => x.id === 1).answer, null);
  const first = { ...allow, phase: "pending", rid: app.list(3)[0].rid };
  assert.throws(() => app.moderate(3, { external: first }));
  app.moderate(9, { external: first });
  const repeat = { ...first, phase: "repeat" };
  assert.throws(() => app.moderate(9, { external: repeat }));
  assert.equal(app.delta(3), 0);
  time += 86400000;
  app.moderate(9, { external: repeat });
  assert.equal(app.delta(3), 20);
  assert.equal(app.list(1).find((x) => x.id === 1).answer, send.answer);
  assert.throws(() => app.moderate(9, { external: repeat }));
  assert.equal(app.delta(3), 20);
});
test("retire feedback, release unused reserves, honour submitted work", (t) => {
  const { db, init, handle } = setup(t);
  assert.throws(() => handle(1, { ...job, kind: "feedback" }));
  for (const status of ["open", "review", "open", "open"]) {
    db.prepare(
      "INSERT INTO briefs(owner,kind,status,price) VALUES(1,'feedback',?,5)",
    ).run(status);
  }
  db.exec(
    "INSERT INTO responses(job,worker,status,deadline) VALUES(3,2,'pending',0),(4,3,'writing',0)",
  );
  const app = init();
  assert.equal(app.list(9).length, 0);
  assert.equal(app.delta(1), -5);
  assert.throws(() => app.handle(9, { op: "take", id: 3 }));
  app.moderate(9, {
    external: { job: 3, rid: 1, phase: "pending", approve: true },
  });
  assert.equal(app.delta(2), 5);
  assert.equal(app.delta(1), -5);
});
test("paid links validate targets and charge once per placement", (t) => {
  const a = setup(t, 120);
  let spent = 0;
  a.db.exec("INSERT INTO people VALUES(1,NULL,NULL),(2,NULL,NULL)");
  let stamp = Date.now();
  t.mock.method(Date, "now", () => stamp);
  for (const [net, post, profile] of [
    ["threads", "threads.net/@example/post/ABCDEF", "threads.com/@example"],
    ["instagram", "instagram.com/p/ABCDEF", "instagram.com/example"],
    ["youtube", "youtu.be/abcdefghijk", "youtube.com/@example"],
    [
      "tiktok",
      "www.tiktok.com/@example/video/1234567890123456789",
      "tiktok.com/@example",
    ],
  ]) {
    for (const kind of ["like", "comment", "subscribe"]) {
      const d = {
        op: "add",
        cost: 10,
        nonce: "share-" + stamp,
        net,
        kind,
        url: "https://" + (kind === "subscribe" ? profile : post),
      };
      assert.throws(() =>
        a.share(1, {
          ...d,
          url: "https://" + (kind === "subscribe" ? post : profile),
        }),
      );
      a.share(1, d);
      assert.equal(a.feed(2).length, 1);
      const id = a.feed(1)[0].id;
      assert.throws(() => a.share(2, { op: "remove", id }));
      assert.throws(() => a.reviewShares({ share: { id, approve: true } }));
      assert.equal(a.feed(2).length, 1);
      spent += 10;
      assert.equal(a.delta(1), -spent);
      stamp += 86400001;
      assert.equal(a.feed(2).length, 0);
    }
  }
});
test("automatic publication, manual takedown and no charge on rejected content", (t) => {
  const a = setup(t, 10);
  const d = {
    op: "add",
    net: "threads",
    kind: "like",
    nonce: "test-001",
    cost: 10,
    url: job.url,
    title: "Пример",
  };
  assert.throws(() => a.share(1, { ...d, cost: 0 }));
  assert.throws(() => a.share(1, { ...d, title: "Кaзин0" }));
  assert.equal(a.delta(1), 0);
  a.share(1, d);
  a.share(1, d);
  assert.equal(a.delta(1), -10);
  assert.throws(() =>
    a.share(1, {
      ...d,
      nonce: "test-002",
      url: job.url.replace("ABCD123", "ZZZZ123"),
    }),
  );
  a.reviewShares({ share: { id: 1, approve: false } });
  assert.equal(a.reviewShares({}).length, 0);
  assert.equal(a.delta(1), -10);
  assert.equal(a.charges(1).length, 1);
});
test("channel metadata, pinned posts, captions and hidden links", () => {
  for (const title of [
    "Кaзин0",
    "Ставки",
    "С Т А В К И",
    "1xBet",
    "П0рн0",
    "и-н-т-и-м",
    "эротика",
    "б​укмекер",
    "onlyfans",
    "18 +",
    "🔞",
    "казинo",
    "беттинг",
    "секс чат",
  ])
    assert.ok(forbidden({ title }), title);
  for (const title of [
    "Доставка еды",
    "Выставки Москвы",
    "Афиша 18 июня",
    "Путешествия",
    "Stels Fight",
    "Подставки для книг",
  ])
    assert.ok(!forbidden({ title }), title);
  assert.ok(
    forbidden({
      pinned_message: { entities: [{ url: "https://example.com/casino" }] },
    }),
  );
});
test("Threads share links resolve before charging and reuse direct URL checks", async (t) => {
  const app = setup(t, 40);
  app.db.exec("INSERT INTO people VALUES(1,NULL,NULL),(2,NULL,NULL)");
  let location = "/@example/post/ABCDEF_123?xmt=abc",
    requests = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests++;
    assert.equal(url, "https://www.threads.com/share/Test123");
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { location } });
  });
  const d = {
    op: "add",
    net: "threads",
    kind: "like",
    nonce: "test-001",
    cost: 10,
    url: "https://threads.net/share/Test123/?ref=tracking",
  };
  await app.submitShare(1, d);
  await app.submitShare(1, d);
  assert.equal(requests, 1);
  const direct = "https://www.threads.com/@example/post/ABCDEF_123";
  assert.equal(app.feed(2)[0].url, direct);
  assert.equal(app.feed(2)[0].title, "@example");
  await assert.rejects(
    app.submitShare(1, { ...d, nonce: "test-002", url: direct }),
    /уже добавлена/,
  );
  await assert.rejects(
    app.submitShare(1, {
      ...d,
      nonce: "test-003",
      url: "https://threads.com.example/share/Test123",
    }),
  );
  assert.equal(requests, 1);
  for (location of [
    "https://evil.example/",
    "/share/Test123",
    "/@example",
    "/@casino/post/ABCDEF",
    "/login",
  ]) {
    await assert.rejects(app.submitShare(1, { ...d, nonce: "test-004" }));
  }
  assert.equal(requests, 6);
  assert.equal(app.delta(1), -10);
});
test("social rewards require a redirect, are unique and funded by the author", (t) => {
  const a = setup(t, 100);
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  a.db.exec(
    "INSERT INTO people VALUES(1,NULL,NULL),(2,NULL,NULL),(3,NULL,NULL)",
  );
  for (const [net, url] of [
    ["instagram", "instagram.com/p/ABCDEF"],
    ["threads", "threads.com/@user/post/ABCDEF"],
    ["youtube", "youtu.be/ABCDEF12345"],
    ["tiktok", "www.tiktok.com/@user/video/1234567890123456789"],
  ]) {
    const d = {
      op: "add",
      nonce: "test-001-" + net,
      net,
      kind: "like",
      qty: 2,
      cost: 4,
      url: "https://" + url,
    };
    a.share(1, d);
    const { id } = a.feed(1)[0];
    const confirm = (u) => a.share(u, { op: "confirm", id });
    assert.throws(() => confirm(2), /не выполнено/);
    assert.throws(() => a.share(1, { op: "visit", id }));
    const token = a.share(2, { op: "visit", id });
    assert.throws(() => confirm(2), /не выполнено/);
    assert.ok(a.follow(token));
    assert.ok(a.follow(token));
    assert.equal(a.feed(1)[0].clicks, 1);
    assert.throws(() => confirm(2), /5 секунд/);
    time += 5100;
    confirm(2);
    assert.throws(() => confirm(2));
    assert.equal(a.feed(2).find((s) => s.id === id).earned, 1);
    a.share(1, { op: "remove", id });
    time += 86400001;
    a.share(1, { ...d, nonce: d.nonce + "-2", qty: 1, cost: 2 });
    const next = a.feed(1)[0].id;
    assert.throws(() => a.share(2, { op: "visit", id: next }));
    for (const u of [3, 4]) a.follow(a.share(u, { op: "visit", id: next }));
    time += 5100;
    a.share(3, { op: "confirm", id: next });
    assert.throws(() => a.share(4, { op: "confirm", id: next }));
  }
  assert.equal(a.delta(1), -16);
  assert.equal(a.delta(2), 8);
  assert.equal(a.delta(3), 8);
  assert.equal(a.delta(4), 0);
});
test("paid social boost is owner-only, charged once and expires in 24 hours", (t) => {
  const a = setup(t, 30);
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  a.db.exec("INSERT INTO people VALUES(1,NULL,NULL),(2,NULL,NULL)");
  for (const id of [1, 2])
    a.share(1, {
      op: "add",
      net: "instagram",
      kind: "like",
      qty: 5,
      cost: 10,
      url: "https://instagram.com/p/ABCDEF" + id,
      nonce: "create-00" + id,
    });
  const d = { op: "boost", id: 1, cost: 10, nonce: "boost-0001" };
  assert.throws(() => a.share(2, d));
  assert.throws(() => a.share(1, { ...d, cost: 0 }));
  a.share(1, d);
  a.share(1, d);
  assert.throws(() => a.share(1, { ...d, nonce: "boost-0002" }));
  assert.equal(a.delta(1), -30);
  assert.equal(a.charges(1).filter((c) => c.status === "boost").length, 1);
  assert.equal(a.feed(2)[0].id, 1);
  time += 86400000;
  assert.equal(a.feed(2)[0].id, 2);
  assert.throws(() => a.share(1, { ...d, nonce: "boost-0003" }));
  a.share(1, { op: "remove", id: 1 });
  assert.equal(a.delta(1), -20);
});
test("custom social price reserves complete actions only and returns unused points", (t) => {
  const a = setup(t, 50);
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  a.db.exec("INSERT INTO people VALUES(1,NULL,NULL),(2,NULL,NULL)");
  const d = {
    op: "add",
    nonce: "test-budget-1",
    net: "threads",
    kind: "comment",
    price: 6,
    budget: 50,
    qty: 8,
    cost: 48,
    url: "https://threads.com/@user/post/ABCDEF",
  };
  for (const patch of [
    { price: 0 },
    { price: 21, budget: 42, qty: 2, cost: 42 },
    { price: 1.5, budget: 3, qty: 2, cost: 3 },
    { budget: 51 },
    { cost: 47 },
    { qty: 7, cost: 42 },
  ])
    assert.throws(() => a.share(1, { ...d, ...patch }));
  a.share(1, d);
  a.share(1, d);
  assert.equal(a.delta(1), -48);
  const { id, price, qty } = a.feed(2)[0];
  assert.deepEqual([price, qty], [6, 8]);
  a.follow(a.share(2, { op: "visit", id }));
  time += 5100;
  a.share(2, { op: "confirm", id, price: 20 });
  assert.equal(a.delta(2), 6);
  a.share(1, { op: "remove", id });
  assert.equal(a.delta(1), -6);
});
