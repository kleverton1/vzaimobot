import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
test("Telegram signature, subscription and award uniqueness", async (t) => {
  Object.assign(process.env, {
    BOT_TOKEN: "test",
    CHANNEL_ID: "-1",
    DB_PATH: ":memory:",
    PORT: "0",
  });
  const { server } = await import("./index.js");
  t.after(() => server.close());
  const request = fetch;
  let status = "left";
  t.mock.method(globalThis, "fetch", async (url, opts) => ({
    json: async () => ({
      ok: true,
      result: url.endsWith("/getChat")
        ? { id: -1, title: "Example", username: "example" }
        : url.endsWith("getMe")
          ? { id: 99 }
          : {
              status:
                JSON.parse(opts.body).user_id === 99 ? "administrator" : status,
            },
    }),
  }));
  const p = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: '{"id":123}',
  });
  const key = createHmac("sha256", "WebAppData").update("test").digest();
  p.set(
    "hash",
    createHmac("sha256", key)
      .update("auth_date=" + p.get("auth_date") + "\nuser=" + p.get("user"))
      .digest("hex"),
  );
  const check = async (
    initData = p.toString(),
    path = "check-subscription",
    id = 0,
  ) =>
    (
      await request("http://localhost:" + server.address().port + "/" + path, {
        method: "POST",
        body: JSON.stringify({ initData, id }),
      })
    ).json();
  assert.equal((await check(p + "&extra=x")).error, "auth");
  assert.ok((await check()).message);
  status = "member";
  const first = await check();
  assert.equal(first.balance, 3);
  const id = first.reports[0].id;
  assert.ok((await check()).message);
  assert.ok((await check(undefined, "collect", id)).message);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 86401000);
  p.set("auth_date", String(Math.floor(Date.now() / 1000)));
  p.set(
    "hash",
    createHmac("sha256", key)
      .update("auth_date=" + p.get("auth_date") + "\nuser=" + p.get("user"))
      .digest("hex"),
  );
  assert.equal((await check(undefined, "collect", id)).balance, 10);
  assert.ok((await check(undefined, "collect", id)).message);
});
