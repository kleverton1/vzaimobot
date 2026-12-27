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
