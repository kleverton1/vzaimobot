import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
test("private Telegram chooser binds request to user and consumes it once", async (t) => {
  Object.assign(process.env, {
    BOT_TOKEN: "test",
    CHANNEL_ID: "-1",
    PORT: "0",
    DB_PATH: ":memory:",
  });
  const { server, setupIntro } = await import("./index.js");
  t.after(() => server.close());
  const descriptions = new Map();
  const request = fetch,
    photos = [],
    sent = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const data = JSON.parse(opts.body);
    if (url.endsWith("setMyDescription"))
      descriptions.set(data.language_code, data.description);
    if (url.endsWith("getMyDescription"))
      return {
        json: async () => ({
          ok: true,
          result: { description: descriptions.get(data.language_code) || "" },
        }),
      };
    if (url.endsWith("sendPhoto")) {
      photos.push(data);
      if (data.chat_id === 3) throw Error("Photo unavailable");
    }
    if (url.endsWith("sendMessage")) sent.push(data);
    const result = url.endsWith("getChat")
      ? {
          id: Number(data.chat_id),
          type: "channel",
          title: "Example",
          username: "example",
        }
      : url.endsWith("getMe")
        ? { id: 90, username: "vzaimobot_dev_bot" }
        : { status: "administrator" };
    return { json: async () => ({ ok: true, result }) };
  });
  const secret = createHmac("sha256", "test")
    .update("vzaimobot:chooser")
    .digest("hex");
  const post = (id, message, key = secret) =>
    request("http://localhost:" + server.address().port + "/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": key },
      body: JSON.stringify({
        message: { chat: { type: "private", id }, from: { id }, ...message },
      }),
    });
  assert.equal((await post(1, { text: "/channel" }, "bad")).status, 403);
  await post(1, { text: "/channel" });
  const choice = sent[0].reply_markup.keyboard[0][0].request_chat;
  assert.ok(choice.chat_is_channel && choice.chat_has_username);
  const shared = {
    chat_shared: { chat_id: -123, request_id: choice.request_id },
  };
  await post(2, shared);
  assert.equal(sent.length, 1);
  await post(1, shared);
  await post(1, shared);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /добавлен/);
  assert.match(
    sent[1].reply_markup.inline_keyboard[0][0].web_app.url,
    /page=channels/,
  );
  const image = await request(
    "http://localhost:" + server.address().port + "/tour/welcome.png",
  );
  assert.equal(image.headers.get("content-type"), "image/png");
  await post(1, { text: "/start" });
  await post(2, { text: "/start ref_1234567890abcdef" });
  assert.equal(photos.length, 2);
  assert.ok(photos[0].photo.endsWith("/tour/welcome.png"));
  assert.match(photos[0].caption, /пример заданий и баланса/);
  assert.equal(
    photos[0].reply_markup.inline_keyboard[0][0].text,
    "Открыть Взаимности",
  );
  await post(3, { text: "/start" });
  assert.match(sent.at(-1).text, /Добро пожаловать/);
  await post(3, { text: "/paysupport" });
  assert.match(sent.at(-1).text, /номер платежа/);
  await setupIntro();
  assert.ok(descriptions.get("ru").length <= 512);
  assert.doesNotMatch(descriptions.get("ru"), /vzainosti/);
  assert.doesNotMatch(photos[0].caption, /vzainosti/);
  assert.match(descriptions.get(undefined), /Добро пожаловать/);
  descriptions.set("ru", "custom");
  await setupIntro();
  assert.equal(descriptions.get("ru"), "custom");
});
