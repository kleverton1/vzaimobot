const aliases = {
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  і: "i",
  ї: "i",
  ј: "j",
  ѕ: "s",
  α: "a",
  ο: "o",
  0: "o",
  3: "з",
  4: "ч",
  1: "i",
  5: "s",
  7: "t",
  "@": "a",
};
const fold = (s) => s.replace(/./gu, (c) => aliases[c] ?? c);
const terms =
  `казино казик kazik azartnyeigry casino kazino cazino букмекер азартныеигры азартныхигр ставкинаспорт ставкинаматч спортставки делайставку ставкинафутбол ставкинахоккей stavki betting беттинг каппер договорныематчи экспрессставки слотмашин игровыеавтоматы фриспин фрибет freebet покер рулетка gambling sportsbook 1xbet 1хбет 1вин 1win bet365 melbet фонбет fonbet betboom бетбум parimatch пинапказино pinupbet 1хставка 1xставка 1xstavka лигаставок лигаставка джекпот вулканслот
порно порнух porn эротик erotica интим эскорт escort сексуальныеуслуги сексчат sexchat сексвидео интимуслуг нюдсы nudes интимфото порнография порнофото seхchat сексуслуги sekschat webcamshow webcamgirls onlyfans онлифанс nsfw adultcontent длявзрослых хентай hentai голыедевушки сливынюд сливинтим стриптиз сексзнакомства`
    .split(/\s+/)
    .map(fold);
const words = new Set(
  "ставки ставочка ставочки ставкам ставках ставку ставок ставимнабк слоты бк секс sex sexy xxx adult webcam вебкам вирт бдсм bdsm nude"
    .split(" ")
    .map(fold),
);
function flagged(input) {
  if (!input) return false;
  let value = String(input);
  try {
    value = decodeURIComponent(value);
  } catch {}
  const clean = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{Cf}]/gu, "");
  if (/🔞|🎰|1[^\p{L}\d]*8[^\p{L}\d]*\+|18\s*(плюс|plus)/u.test(clean))
    return true;
  const tokens = clean.split(/[^\p{L}\d@]+/u).filter(Boolean);
  if (tokens.some((t) => words.has(fold(t.replace(/^@/, ""))))) return true;
  const flat = fold(tokens.join("").replaceAll("@", ""));
  const at = clean.includes("@") ? fold(tokens.join("")) : flat;
  const separated = fold(clean.replace(/[^\p{L}\d]+/gu, " "));
  return (
    terms.some((t) => flat.includes(t) || at.includes(t)) ||
    /(?:^| )(?:c ?t ?a ?b ?k ?и|c ?e ?k ?c|s ?e ?x|x ?x ?x)(?: |$)/u.test(
      separated,
    )
  );
}
export function forbidden(chat) {
  const p = chat.pinned_message ?? {};
  return [
    chat.title,
    chat.username,
    chat.description,
    p.text,
    p.caption,
    p.poll?.question,
    ...(p.entities || []).map((e) => e.url),
    ...(p.caption_entities || []).map((e) => e.url),
    ...(p.reply_markup?.inline_keyboard || [])
      .flat()
      .flatMap((b) => [b.text, b.url]),
  ].some(flagged);
}
