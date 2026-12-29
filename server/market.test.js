import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
test("channel ownership, budget, transfer, refund and last slot", async (t) => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "market-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, {
    BOT_TOKEN: "test",
    CHANNEL_ID: "-1",
    DB_PATH: pathJoin(dir, "test.db"),
    PORT: "0",
  });
  const { server, deliverModerator, processQueue } = await import("./index.js");
  t.after(() => server.close());
  const request = fetch;
  const mail = [];
  const joined = new Set();
  let foundersChecks = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.endsWith("getChatAdministrators"))
      return {
        json: async () => ({
          ok: true,
          result: [{ status: "creator", user: { id: 5 } }],
        }),
      };
    if (url.endsWith("sendMessage")) mail.push(JSON.parse(opts.body));
    const { chat_id, user_id } = JSON.parse(opts.body);
    if (chat_id === "@vzainosti") {
      foundersChecks++;
      return {
        json: async () => ({
          ok: true,
          result: { status: "left" },
        }),
      };
    }
    const result = url.endsWith("getMe")
      ? { id: 99 }
      : url.endsWith("getChat")
        ? {
            linked_chat_id: -100456,
            type: "channel",
            id: chat_id == "-1" ? -1 : -2,
            username: chat_id == "-1" ? "starter" : "second",
            title: chat_id === "@casinotest" ? "Казино 18+" : "Test",
          }
        : {
            status:
              user_id === 5
                ? "creator"
                : [1, 99].includes(user_id)
                  ? "administrator"
                  : joined.has(user_id)
                    ? "member"
                    : "left",
          };
    return { json: async () => ({ ok: true, result }) };
  });
  async function call(user, path, fields = {}) {
    const p = new URLSearchParams({
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id: user }),
    });
    const key = createHmac("sha256", "WebAppData").update("test").digest();
    p.set(
      "hash",
      createHmac("sha256", key)
        .update([...p].map((x) => x.join("=")).join("\n"))
        .digest("hex"),
    );
    const response = await request(
      "http://localhost:" + server.address().port + "/" + path,
      {
        method: "POST",
        body: JSON.stringify({ initData: p.toString(), ...fields }),
      },
    );
    return response.json();
  }
  await (await import("./index.js")).loadOwner();
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => real() + offset);
  const day = 86401000;
  const date = () => Math.floor(Date.now() / 1000);
  async function event(update) {
    const res = await request(
      "http://localhost:" + server.address().port + "/telegram",
      {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": createHmac("sha256", "test")
            .update("vzaimobot:chooser")
            .digest("hex"),
        },
        body: JSON.stringify(update),
      },
    );
    assert.equal(res.status, 200);
  }
  async function join(user) {
    joined.add(user);
    await event({
      chat_member: {
        chat: { id: -2 },
        date: date(),
        old_chat_member: { status: "left" },
        new_chat_member: { status: "member", user: { id: user } },
      },
    });
  }
  for (const path of ["publish", "extend", "vip", "share"]) {
    assert.ok(!(await call(1, path, { op: "add" })).subscription);
  }
  assert.equal(foundersChecks, 0);
  const visits = await Promise.all([call(91, "state"), call(91, "state")]);
  assert.equal(visits.filter((v) => v.firstVisit).length, 1);
  assert.equal((await call(91, "state")).firstVisit, false);
  assert.equal((await call(92, "state")).firstVisit, true);
  assert.equal(visits[0].welcomeClaimed, 0);
  const claims = await Promise.all([
    call(91, "welcome", { points: 999 }),
    call(91, "welcome"),
  ]);
  assert.equal(claims.filter((c) => c.received).length, 1);
  assert.equal((await call(91, "state")).balance, 50);
  assert.equal((await call(91, "welcome")).balance, 50);
  assert.equal((await call(92, "state")).welcomeClaimed, 0);
  const overview = await call(5, "admin");
  assert.deepEqual(overview.welcomeStats, { recipients: 1, total: 50 });
  assert.equal(overview.summary.issued, 0);
  const channel = { handle: "https://t.me/second" };
  assert.ok((await call(2, "channels", channel)).message);
  assert.equal((await call(1, "channels", channel)).channels.length, 1);
  assert.ok(
    (await call(1, "channels", { handle: "@casinotest" })).message.includes(
      "запрещены",
    ),
  );
  assert.ok((await call(2, "admin")).message);
  assert.equal((await call(5, "admin")).queue[0].status, "approved");
  const campaign = { price: 3, qty: 3, channel: "-2", nonce: "test-0001" };
  assert.ok((await call(1, "publish", campaign)).message);
  const starter = await call(1, "check-subscription");
  offset += day;
  assert.equal(
    (await call(1, "collect", { id: starter.reports[0].id })).balance,
    10,
  );
  await deliverModerator();
  assert.equal(mail.length, 0);
  assert.equal((await call(1, "publish", campaign)).balance, 1);
  await call(2, "ticket", { task: 1, body: "test" });
  await deliverModerator();
  assert.equal(mail.at(-1).chat_id, 5);
  assert.match(mail.at(-1).text, /Жалоба/);
  assert.match(
    mail.at(-1).reply_markup.inline_keyboard[0][0].web_app.url,
    /page=admin/,
  );
  assert.equal((await call(5, "admin")).inbox[0].title, "Test");
  await call(5, "admin", { id: 1, answer: "ok" });
  assert.equal((await call(2, "state")).tickets[0].answer, "ok");
  assert.equal((await call(1, "publish", campaign)).balance, 1);
  offset += day + 1;
  const own = (await call(1, "state")).tasks;
  assert.deepEqual(
    own.map((t) => [t.id, t.own]),
    [[1, 1]],
  );
  assert.equal((await call(2, "state")).tasks.find((t) => t.id === 1).own, 0);
  assert.ok((await call(1, "check-subscription", { id: 1 })).message);
  assert.equal((await call(1, "state")).balance, 1);
  assert.ok((await call(2, "stop", { id: 1 })).message);
  assert.ok((await call(1, "start", { id: 1 })).message);
  await call(2, "start", { id: 1 });
  await join(2);
  await Promise.all([1, 2].map(() => call(2, "check-subscription", { id: 1 })));
  for (const user of [1, 3]) {
    const item = (await call(user, "state")).tasks.find((x) => x.id === 1);
    assert.deepEqual([item.paid, item.qty, item.waiting], [0, 3, 1]);
  }
  const claim = (await call(2, "state")).reports[0];
  assert.equal((await call(2, "state")).balance, 0.9);
  assert.ok((await call(3, "collect", { id: claim.id })).message);
  assert.ok((await call(2, "collect", { id: claim.id })).message);
  offset += day;
  assert.equal((await call(2, "collect", { id: claim.id })).balance, 3);
  const stopped = await call(1, "stop", { id: 1 });
  assert.equal(stopped.balance, 7);
  assert.equal(stopped.tasks.length, 0);
  assert.equal(
    (await call(1, "publish", { ...campaign, qty: 1, nonce: "test-0002" }))
      .balance,
    4,
  );
  for (const u of [3, 4]) {
    await call(u, "start", { id: 2 });
    await join(u);
  }
  const results = await Promise.all(
    [3, 4].map((u) => call(u, "check-subscription", { id: 2 })),
  );
  assert.equal(results.filter((x) => x.reports?.length === 1).length, 1);
  assert.equal((await call(1, "state")).balance, 4);
  const winner = results.find((x) => x.reports?.length === 1);
  assert.equal(winner.balance, 0.9);
  await event({
    chat_member: {
      chat: { id: -2 },
      date: date(),
      old_chat_member: { status: "member" },
      new_chat_member: { status: "left", user: { id: winner.user } },
    },
  });
  assert.equal(
    (await call(winner.user, "state")).reports[0].status,
    "rejected",
  );
  assert.equal((await call(winner.user, "state")).balance, 0);
  await call(1, "stop", { id: 2 });
  assert.equal((await call(1, "state")).balance, 7);
  const post = "https://t.me/second/12";
  const group = { id: -100456, type: "supergroup" };
  await event({
    message: {
      chat: group,
      is_automatic_forward: true,
      message_id: 7,
      forward_origin: { type: "channel", chat: { id: -2 }, message_id: 12 },
    },
  });
  const publish = async (kind) =>
    call(1, "publish", {
      ...campaign,
      kind,
      post,
      qty: 1,
      nonce: "test-" + kind,
    });
  assert.equal((await publish("reaction")).balance, 4);
  await call(6, "start", { id: 3 });
  const react = {
    chat: group,
    date: date(),
    message_id: 7,
    user: { id: 6 },
    old_reaction: [],
    new_reaction: [{ type: "emoji" }],
  };
  await event({ message_reaction: { ...react, user: undefined } });
  assert.ok((await call(6, "check-subscription", { id: 3 })).message);
  await event({ message_reaction: react });
  assert.equal((await call(6, "check-subscription", { id: 3 })).balance, 0.9);
  await event({ message_reaction: { ...react, new_reaction: [] } });
  assert.equal((await call(6, "state")).reports[0].status, "rejected");
  assert.equal((await call(6, "state")).balance, 0);
  await call(1, "stop", { id: 3 });
  assert.equal((await publish("comment")).balance, 4);
  await call(7, "start", { id: 4 });
  const message = {
    chat: group,
    date: date(),
    message_id: 14,
    from: { id: 7 },
    reply_to_message: { message_id: 7 },
    text: "ok",
  };
  await event({ message });
  assert.ok((await call(7, "check-subscription", { id: 4 })).message);
  offset += 2000;
  await event({
    message: {
      ...message,
      date: date(),
      message_id: 15,
      text: "Интересно узнать как повлиял этот подход на производительность приложения",
    },
  });
  const pending = await call(7, "check-subscription", { id: 4 });
  const proof = pending.reports[0].id;
  assert.ok((await call(7, "collect", { id: proof })).message);
  assert.equal(pending.balance, 0);
  assert.ok((await call(5, "admin", { proof })).ok);
  assert.equal((await call(7, "state")).balance, 0.9);
  assert.ok((await call(5, "admin", { proof })).message);
  assert.ok((await call(7, "collect", { id: proof })).message);
  offset += day;
  const pays = await Promise.all([
    call(7, "collect", { id: proof }),
    call(7, "collect", { id: proof }),
  ]);
  assert.equal(pays.filter((p) => p.ok).length, 1);
  assert.equal((await call(7, "state")).balance, 3);
  await call(1, "publish", { ...campaign, qty: 1, nonce: "test-0003" });
  assert.equal((await call(1, "state")).balance, 1);
  const fixture = new DatabaseSync(process.env.DB_PATH);
  assert.ok(
    fixture
      .prepare("SELECT 1 FROM quick_exits WHERE user=? AND channel=?")
      .get(winner.user, "-2"),
  );
  t.after(() => fixture.close());
  fixture.exec("UPDATE reviews SET status='pending' WHERE channel='-2'");
  await processQueue();
  assert.equal((await call(5, "admin")).queue[0].status, "approved");
  await call(2, "ticket", { body: "help" });
  await deliverModerator();
  assert.match(mail.at(-1).text, /Обращение.*[\s\S]*help/);
  fixture.exec("INSERT INTO awards VALUES(1,'boost-test',10)");
  const boost = { id: 5, cost: 10, nonce: "rise-0001" };
  assert.ok((await call(2, "boost", boost)).message);
  const raised = await Promise.all([
    call(1, "boost", boost),
    call(1, "boost", boost),
  ]);
  assert.ok(raised.every((x) => x.balance === 1));
  assert.ok((await call(1, "boost", { ...boost, nonce: "rise-0002" })).message);
  assert.equal((await call(9, "state")).tasks[0].id, 5);
  offset += day;
  assert.equal((await call(9, "state")).tasks[0].id, 0);
  assert.ok((await call(1, "boost", { ...boost, nonce: "rise-0003" })).message);
  await call(5, "admin", { channel: "-2", status: "blocked" });
  assert.equal((await call(1, "state")).balance, 4);
  assert.ok((await call(1, "channels", channel)).message);
  await call(5, "admin", { channel: "-2", status: "approved" });
  const targeted = await call(1, "publish", {
    ...campaign,
    price: 2,
    days: 3,
    topic: 2,
    strict: true,
    qty: 1,
    nonce: "point-001",
  });
  const id = targeted.campaigns[0].id;
  assert.ok((await call(15, "start", { id })).message);
  const feed = await call(15, "interests", { topics: [2] });
  assert.equal(feed.tasks.find((t) => t.id === id).days, 3);
  await call(15, "reach", { ids: [id, id], click: true });
  assert.equal((await call(1, "state")).channels[0].analytics.clicks, 1);
  await call(15, "start", { id });
  await join(15);
  const partial = await call(15, "check-subscription", { id });
  assert.equal(partial.balance, 0.6);
  assert.equal((await call(1, "stop", { id })).balance, 2);
  offset += day;
  assert.ok((await call(15, "collect", { id: partial.reports[0].id })).message);
  offset += 2 * day;
  assert.equal(
    (await call(15, "collect", { id: partial.reports[0].id })).balance,
    2,
  );
  assert.equal((await call(1, "state")).balance, 2);

  const vip = {
    channel: "-2",
    offer: "Новости города",
    theme: 1,
    nonce: "vip-00001",
    price: 1,
    qty: 1,
  };
  assert.match((await call(1, "vip", vip)).message, /Недостаточно/);
  fixture.exec("INSERT INTO awards VALUES(1,'fixture',3000)");
  assert.match(
    (await call(1, "vip", { ...vip, offer: "Казино" })).message,
    /Введите/,
  );
  const ad = await call(1, "vip", vip);
  assert.equal(ad.balance, 2002);
  assert.equal(ad.banners.length, 1);
  assert.equal(ad.banners[0].own, 1);
  assert.equal(ad.campaigns[0].qty, 100);
  assert.equal((await call(1, "vip", vip)).balance, 2002);
  const paidVip = {
    op: "add",
    net: "threads",
    kind: "like",
    url: "https://threads.com/@user/post/ABCDEF",
    nonce: "test-vip-threads",
    vip: true,
    price: 7,
    qty: 143,
    cost: 1001,
    budget: 1001,
  };
  assert.match((await call(1, "share", paidVip)).message, /уже есть VIP/);
  assert.match(
    (await call(1, "share", { ...paidVip, qty: 142, cost: 994, budget: 1000 }))
      .message,
    /1 000/,
  );
  const links = {
    threads: paidVip.url,
    instagram: "https://instagram.com/p/ABCDEF",
    youtube: "https://youtu.be/ABCDEF12345",
    tiktok: "https://www.tiktok.com/@user/video/1234567890123456789",
  };
  let buyer = 200;
  for (const [net, url] of Object.entries(links)) {
    buyer++;
    await call(buyer, "state");
    fixture.prepare("INSERT INTO awards VALUES(?,'fixture',2000)").run(buyer);
    const order = { ...paidVip, net, url };
    const result = await call(buyer, "share", order);
    assert.equal(result.balance, 999, result.message);
    assert.equal(result.banners.find((b) => b.own).remaining, 143);
    assert.equal((await call(buyer, "share", order)).balance, 999);
  }
  assert.equal((await call(22, "state")).banners.length, 5);
  assert.match(
    (
      await call(1, "share", {
        ...paidVip,
        url: "https://threads.com/@other/post/NEWSABC",
      })
    ).message,
    /пять мест/,
  );
  const ownBanner = (await call(201, "state")).banners.find((b) => b.own);
  assert.equal(
    (await call(201, "share", { op: "remove", id: ownBanner.share })).balance,
    999,
  );
  const job = { id: ad.banners[0].id };
  assert.ok((await call(1, "start", job)).message);
  assert.equal((await call(22, "state")).banners.find((b) => !b.net).price, 10);
  await call(22, "start", job);
  await join(22);
  const vipPending = await call(22, "check-subscription", job);
  assert.equal(vipPending.balance, 3);
  offset += day;
  assert.equal((await call(1, "state")).campaigns[0].extended, 0);
  const expired = await call(1, "state");
  assert.equal(expired.banners.length, 0);
  assert.equal(expired.balance, 2002);
  assert.ok((await call(23, "start", job)).message);
  assert.equal(
    (await call(22, "collect", { id: vipPending.reports[0].id })).balance,
    10,
  );
  assert.match(
    (
      await call(1, "vip", {
        ...vip,
        budget: 999,
        price: 9,
        qty: 111,
        nonce: "vip-00002",
      })
    ).message,
    /1 000/,
  );
  const again = await call(1, "vip", {
    ...vip,
    budget: 1000,
    price: 8,
    qty: 125,
    nonce: "vip-00002",
  });
  assert.equal(again.banners[0].price, 8);
  assert.equal(
    (await call(1, "stop", { id: again.banners[0].id })).balance,
    1002,
  );
  for (let i = 100; i < 105; i++) {
    fixture
      .prepare(
        "INSERT INTO campaigns(id,owner,channel,price,qty,nonce) VALUES(?,?,?,25,40,'test')",
      )
      .run(i, i, String(-i));
    fixture
      .prepare("INSERT INTO vip VALUES(?,?,0,'test')")
      .run(i, Date.now() + 10000);
  }
  assert.match(
    (await call(1, "vip", { ...vip, nonce: "vip-00003" })).message,
    /пять мест/,
  );
  assert.equal((await call(1, "state")).balance, 1002);

  const renewed = await call(1, "publish", {
    ...campaign,
    qty: 1,
    nonce: "extension-001",
  });
  const extension = {
    id: renewed.campaigns[0].id,
    qty: 2,
    nonce: "extension-002",
  };
  assert.ok((await call(2, "extend", extension)).message);
  assert.ok(
    (await call(1, "extend", { ...extension, id: again.banners[0].id }))
      .message,
  );
  assert.ok((await call(1, "extend", { ...extension, qty: 9999 })).message);
  for (const x of await Promise.all([
    call(1, "extend", extension),
    call(1, "extend", extension),
  ])) {
    assert.equal(x.campaigns[0].qty, 3);
    assert.equal(x.balance, 993);
  }
  fixture
    .prepare(
      "INSERT INTO quick_exits VALUES(98,'-10',?),(98,'-11',?),(98,'-12',?)",
    )
    .run(Date.now(), Date.now(), Date.now());
  assert.ok((await call(98, "state")).subscriptionPause > Date.now());
  assert.match((await call(98, "start", extension)).message, /отписки/);
  offset += 7 * day;
  assert.equal((await call(98, "state")).subscriptionPause, 0);
  assert.equal((await call(1, "stop", extension)).balance, 1002);
  assert.ok(
    (await call(1, "extend", { ...extension, nonce: "extension-003" })).message,
  );
  await event({
    edited_channel_post: {
      chat: { id: -2, type: "channel" },
      caption: "к.а.з.и.н.о",
    },
  });
  assert.equal((await call(5, "admin")).queue[0].status, "blocked");
  assert.ok((await call(1, "channels", channel)).message);
  assert.equal(foundersChecks, 0);
});
