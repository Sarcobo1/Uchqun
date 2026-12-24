/**
 * Lightweight intent gate deciding whether `web_search` and `read_url` tools
 * should be exposed to the model for a given user message.
 *
 * Small local models (1B-3B) eagerly invoke `web_search` on casual greetings
 * and ordinary questions whenever search tools or search system prompts are
 * present, ignoring negative prompt rules. Even when internet search is ON,
 * tools and search prompts are attached only when the message genuinely needs
 * online/live lookup.
 */

// Unicode-safe word boundary & tail helpers: JS `\b` and `\w` only match
// ASCII `[A-Za-z0-9_]`, which silently breaks Cyrillic words & suffixes.
const W_CHAR = '[a-zа-яёўқғҳ0-9_]';
const W_START = `(?:^|[^a-zа-яёўқғҳ0-9_])`;
const W_END = `(?=$|[^a-zа-яёўқғҳ0-9_])`;
const W_TAIL = `${W_CHAR}*`;
const wordPattern = (alts: string): RegExp =>
  new RegExp(`${W_START}(?:${alts})${W_END}`, 'i');

// URLs (http/https/www) or explicit web domains (excluding common code libs
// like socket.io/node.js unless paired with a path or protocol).
const URL_OR_DOMAIN_RE =
  /(https?:\/\/|www\.|[a-z0-9-]{2,}\.(?:com|org|net|uz|ru|edu|gov)(?:\/[^\s]*)?|[a-z0-9-]{2,}\.(?:io|ai|dev|co|uk)\/[^\s]*)/i;

// Explicit search / online lookup requests (EN / UZ / RU).
// Intentionally excludes generic nouns like "website", "sayt", "link", "url",
// "online" alone so "build a website in HTML" or "menga sayt yaratib ber"
// triggers Canvas (render_html) instead of web_search.
const EXPLICIT_SEARCH_RE = wordPattern(
  [
    // English
    'search(?:ing|ed|es)?',
    'look\\s+up',
    'lookup',
    'googl(?:e|ing|ed)',
    'brows(?:e|ing)',
    'web\\s*search',
    '(?:find|check|search)\\s+(?:on\\s+)?(?:the\\s+)?(?:internet|web|online)',
    '(?:on|from)\\s+(?:the\\s+)?internet',
    'fact\\s*-?\\s*check',
    'cit(?:e|ation)\\s+sources?',
    // Uzbek (Latin & Cyrillic)
    `qidir${W_TAIL}`,
    `izla${W_TAIL}`,
    `internetda${W_TAIL}`,
    'internet\\s+orqali',
    'googledan',
    `google\\s+qil${W_TAIL}`,
    'saytdan',
    'vebdan',
    'tarmoqdan',
    `onlayn\\s+(?:qidir|izla|top|tekshir)${W_TAIL}`,
    `қидир${W_TAIL}`,
    `изла${W_TAIL}`,
    `интернетда${W_TAIL}`,
    // Russian
    `найди${W_TAIL}`,
    'найти',
    `поищи${W_TAIL}`,
    'искать',
    `погугл${W_TAIL}`,
    `загугл${W_TAIL}`,
    `в\\s+интернет${W_TAIL}`,
    `из\\s+интернет${W_TAIL}`,
    'через\\s+интернет',
    'на\\s+сайте',
    'проверь\\s+онлайн',
  ].join('|'),
);

// Casual Uzbek greeting like "nima yangilik?" / "nima yangiliklar?" should not
// trigger a web news search unless real news terms are present.
const CASUAL_UZ_GREETING_RE =
  /^\s*(?:salom[,!\s]*)?(?:do['’]?stim[,!\s]*)?(?:nima\s+yangilik(?:lar)?|nima\s+gap(?:lar)?|qalaysan|ishlar\s+qalay)[?!.\s]*$/i;

// Code / Canvas / UI creation requests (e.g. "build a news website",
// "create a weather app", "sayt yaratib ber") should use coding/render_html
// unless the user also gives an explicit search command or URL.
const CREATION_CODE_RE = wordPattern(
  `(?:build|create|make|design|code|write|generate|yarat${W_TAIL}|yasab${W_TAIL}|yozib${W_TAIL}|tuzib${W_TAIL}|сделай${W_TAIL}|создай${W_TAIL}|напиши${W_TAIL})${W_END}[\\s\\S]{0,40}${W_START}(?:website|webpage|html|css|js|app|game|page|component|script|function|sayt${W_TAIL}|sahifa${W_TAIL}|ilova${W_TAIL}|o['’]?yin${W_TAIL}|kod${W_TAIL}|сайт${W_TAIL}|страниц${W_TAIL}|приложени${W_TAIL}|код${W_TAIL})`,
);

// Live / real-time / time-sensitive queries (EN / UZ / RU).
// Intentionally excludes bare "today", "hozir", "bugun", "сейчас", "сегодня"
// so casual chat like "How are you doing today?" or "Hozir kod yozib ber"
// stays local without searching.
const LIVE_DATA_RE = wordPattern(
  [
    // News & current events
    "(?:latest|breaking|today['’]?s|recent|world|local)?\\s*news",
    'headlines',
    'what\\s+happened\\s+today',
    `(?:bugungi|so['’]?nggi|oxirgi|jahon|dunyo|ozbekiston|o['’]?zbekiston)?\\s*yangilik${W_TAIL}`,
    `(?:so['’]?nggi|bugungi|oxirgi)\\s+xabar${W_TAIL}`,
    `новост${W_TAIL}`,
    'свежие\\s+новости',
    'последние\\s+новости',
    // Weather & climate
    'weather',
    'forecast',
    `temperature\\s+in\\s+${W_CHAR}+`,
    `ob-?havo${W_TAIL}`,
    `ob\\s+havo${W_TAIL}`,
    `harorat(?:i)?\\s+(?:qancha|qanday)`,
    `погод${W_TAIL}`,
    `прогноз\\s+погод${W_TAIL}`,
    // Currency, prices, stocks, crypto
    `exchange\\s+rate${W_TAIL}`,
    `currency\\s+rate${W_TAIL}`,
    `stock\\s+price${W_TAIL}`,
    `share\\s+price${W_TAIL}`,
    'bitcoin',
    'ethereum',
    'crypto(?:currency)?',
    'btc\\s+price',
    'eth\\s+price',
    `(?:dollar|valyuta|yevro|evro|rubl|sum|so['’]?m)\\s+kurs${W_TAIL}`,
    'kurs(?:i)?\\s+(?:qancha|necha|bugun)',
    'narx(?:i)?\\s+(?:qancha|necha)',
    'necha\\s+pul',
    `bozor\\s+narx${W_TAIL}`,
    `курс\\s+(?:доллара|евро|рубля|валют${W_TAIL}|биткоин${W_TAIL})`,
    'сколько\\s+стоит',
    // Sports, elections, current leaders, latest releases, live status
    'who\\s+won',
    `live\\s+score${W_TAIL}`,
    `match\\s+result${W_TAIL}`,
    'score\\s+of\\s+the',
    'current\\s+(?:president|ceo|prime\\s+minister|leader|version|price|champion)',
    'who\\s+is\\s+(?:the\\s+)?(?:current\\s+)?(?:president|prime\\s+minister|ceo)',
    '(?:latest|newest)\\s+(?:[a-z0-9-]+\\s+)?(?:version|release|update)',
    'release\\s+date',
    'kim\\s+yutdi',
    `o['’]?yin\\s+hisob${W_TAIL}`,
    'hozirgi\\s+(?:prezident|rahbar|narx|bosh\\s+vazir)',
    `oxirgi\\s+versiya${W_TAIL}`,
    'кто\\s+выиграл',
    'счет\\s+матча',
    'текущий\\s+президент',
    'последняя\\s+версия',
    'right\\s+now\\s+(?:in|at)',
    // Explicit current/recent years in questions (e.g. "2026 World Cup")
    '202[5-9]',
    '203\\d',
  ].join('|'),
);

export function shouldAttachWebSearch(userText: string): boolean {
  const text = userText.trim();
  if (!text) {
    return false;
  }
  if (CASUAL_UZ_GREETING_RE.test(text)) {
    return false;
  }
  if (URL_OR_DOMAIN_RE.test(text) || EXPLICIT_SEARCH_RE.test(text)) {
    return true;
  }
  if (CREATION_CODE_RE.test(text)) {
    return false;
  }
  return LIVE_DATA_RE.test(text);
}
