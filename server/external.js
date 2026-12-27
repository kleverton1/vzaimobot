// Parse locally. Never fetch user URLs or accept a screenshot as proof.
export function previewExternal(raw) {
  if (typeof raw !== "string" || raw.length > 1024 || /[\\\x00-\x1f]/.test(raw))
    return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    return null;
  const host = url.hostname.replace(/^(www|m)\./, "");
  const path = url.pathname.replace(/\/$/, "");
  const result = (platform, action, canonical) => ({
    platform,
    action,
    canonical,
    publishable: false,
    rewardEligible: false,
  });
  if (host === "youtube.com" || host === "youtu.be") {
    const id =
      host === "youtu.be"
        ? path.slice(1)
        : path === "/watch" && url.searchParams.getAll("v").length === 1
          ? url.searchParams.get("v")
          : path.match(/^\/shorts\/([^/]+)$/)?.[1];
    if (id && /^[\w-]{11}$/.test(id))
      return result("youtube", "like", "https://www.youtube.com/watch?v=" + id);
    if (
      host === "youtube.com" &&
      /^\/(channel\/UC[\w-]{22}|@[\p{L}\p{N}_.-]{1,30})$/u.test(
        decodeURIPath(path),
      )
    )
      return result("youtube", "subscribe", "https://www.youtube.com" + path);
  }
  if (host === "vk.com" || host === "vk.ru") {
    if (/^\/wall-?[1-9]\d*_[1-9]\d*$/.test(path))
      return result("vk", "like", "https://vk.com" + path);
    if (/^\/(club|public)[1-9]\d*$/.test(path))
      return result("vk", "subscribe", "https://vk.com" + path);
  }
  return null;
}
function decodeURIPath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}
