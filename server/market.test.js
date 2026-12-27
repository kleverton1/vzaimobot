import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
test("channel ownership, budget, transfer, refund and last slot", async (t) => {
  Object.assign(process.env, {
    BOT_TOKEN: "test",
    CHANNEL_ID: "-1",
    DB_PATH: ":memory:",
    PORT: "0",
  });
  const { server } = await import("./index.js");
  t.after(() => server.close());
  const request = fetch;
  const joined = new Set();
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.endsWith("getChatAdministrators"))
      return {
        json: async () => ({
          ok: true,
          result: [{ status: "creator", user: { id: 5 } }],
        }),
      };
    const { chat_id, user_id } = JSON.parse(opts.body);
    const result = url.endsWith("getMe")
      ? { id: 99 }
      : url.endsWith("getChat")
        ? {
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
  const channel = { handle: "https://t.me/second" };
  assert.ok((await call(2, "channels", channel)).message);
  assert.equal((await call(1, "channels", channel)).channels.length, 1);
  assert.ok(
    (await call(1, "channels", { handle: "@casinotest" })).message.includes(
      "запрещены",
    ),
  );
  assert.ok((await call(2, "admin")).message);
  assert.equal((await call(5, "admin")).queue[0].status, "pending");
  const campaign = { price: 3, qty: 3, channel: "-2", nonce: "test-0001" };
  assert.ok((await call(1, "publish", campaign)).message);
  assert.equal((await call(1, "check-subscription")).balance, 10);
  assert.ok((await call(1, "publish", campaign)).message);
  await call(5, "admin", { channel: "-2", status: "approved" });
  assert.equal((await call(1, "publish", campaign)).balance, 1);
  await call(2, "ticket", { task: 1, body: "test" });
  assert.equal((await call(5, "admin")).inbox[0].title, "Test");
  await call(5, "admin", { id: 1, answer: "ok" });
  assert.equal((await call(2, "state")).tickets[0].answer, "ok");
  assert.equal((await call(1, "publish", campaign)).tasks.length, 0);
  assert.ok((await call(2, "stop", { id: 1 })).message);
  assert.ok((await call(1, "start", { id: 1 })).message);
  await call(2, "start", { id: 1 });
  joined.add(2);
  await Promise.all([1, 2].map(() => call(2, "check-subscription", { id: 1 })));
  assert.equal((await call(2, "state")).balance, 3);
  assert.equal((await call(1, "stop", { id: 1 })).balance, 7);
  assert.equal(
    (await call(1, "publish", { ...campaign, qty: 1, nonce: "test-0002" }))
      .balance,
    4,
  );
  for (const u of [3, 4]) {
    await call(u, "start", { id: 2 });
    joined.add(u);
  }
  const results = await Promise.all(
    [3, 4].map((u) => call(u, "check-subscription", { id: 2 })),
  );
  assert.equal(results.filter((x) => x.balance === 3).length, 1);
  assert.equal((await call(1, "state")).balance, 4);
  await call(1, "publish", { ...campaign, qty: 1, nonce: "test-0003" });
  assert.equal((await call(1, "state")).balance, 1);
  await call(5, "admin", { channel: "-2", status: "blocked" });
  assert.equal((await call(1, "state")).balance, 4);
  assert.ok((await call(1, "channels", channel)).message);
});
