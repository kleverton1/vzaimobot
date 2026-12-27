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
  t.mock.method(globalThis, "fetch", async (url) => ({
    json: async () => ({
      ok: true,
      result: url.endsWith("/getChat")
        ? { id: -1, title: "Example", username: "example" }
        : { status },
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
  const check = async (initData = p.toString()) =>
    (
      await request(
        "http://localhost:" + server.address().port + "/check-subscription",
        { method: "POST", body: JSON.stringify({ initData }) },
      )
    ).json();
  assert.equal((await check(p + "&extra=x")).error, "auth");
  assert.equal((await check()).balance, 0);
  status = "member";
  assert.equal((await check()).balance, 10);
  assert.equal((await check()).balance, 10);
});
