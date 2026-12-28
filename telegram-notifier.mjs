import fs from "node:fs";
import path from "node:path";

// --- Configuration ---
const WORKER_1_URL = process.env.WORKER_1_URL || "https://data-sia-result.zinwinhtut-zwh.workers.dev/latest";
const WORKER_2_URL = process.env.WORKER_2_URL || "https://2dlord-sia-worker.zinwinhtut-zwh.workers.dev/latest";
const SHEET_DOGET_URL = process.env.SHEET_DOGET_URL || "";
const HOLIDAY_API_URL = process.env.HOLIDAY_API_URL || "https://api.lucky2d.com/api/holiday/GetHolidayList";
const MARKET_HOURS_SET_URL = process.env.MARKET_HOURS_SET_URL || "https://markethours.io/market-holidays/set";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const APP_DOWNLOAD_URL = (process.env.APP_DOWNLOAD_URL || "").trim();
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/sent_slots.json");
const FORCE_SEND = process.argv.includes("--force") || String(process.env.FORCE_SEND || "").toLowerCase() === "true";

const VALID_SLOTS = ["09:35", "12:03", "14:05", "16:32", "18:00"];
const CLEANUP_SLOT = "09:35";
const HOLIDAY_USD_SLOT = "18:00";
const TELEGRAM_MAX_LEN = 4000;

// Time guard: if a scheduled run starts more than MAX_LATE_MINUTES after its slot time (MMT),
// skip it. 0 / unset = guard off (manual runs, local runs).
const MAX_LATE_MINUTES = Number.parseInt(process.env.MAX_LATE_MINUTES || "0", 10) || 0;

const MONTH_MAP = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12"
};

const CARD_LABEL_MAP = [
  [/Set-Index One Change/gi, "၀မ်းချိန်း"],
  [/Secondary Set-Index One Change/gi, "အရံချိန်း"],
  [/Set Top\s*\(ထိပ်\)/gi, "နေကုန်ထိပ်"],
  [/SetIndex Brake/gi, "ဘရိတ်"]
];

// --- Helpers ---
function isValidValue(val) {
  if (val === null || val === undefined) return false;
  const str = String(val).trim();
  return (
    str !== "" &&
    str !== "--" &&
    str.toLowerCase() !== "null" &&
    str.toLowerCase() !== "undefined"
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getYangonDateString(dateObj = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(dateObj);
}

function getYangonYear(dateObj = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon",
    year: "numeric"
  }).format(dateObj);
}

function getYangonWeekday(dateObj = new Date()) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Yangon",
    weekday: "short"
  }).format(dateObj);
}

function isYangonWeekend(dateObj = new Date()) {
  const day = getYangonWeekday(dateObj);
  return day === "Sat" || day === "Sun";
}

function normalizeDateKey(rawDate, defaultYear = null) {
  if (!isValidValue(rawDate)) return null;
  const s = String(rawDate).trim();

  const isoMatch = s.match(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}-${isoMatch[3].padStart(2, "0")}`;
  }

  const dmyMatch = s.match(/\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, "0")}-${dmyMatch[1].padStart(2, "0")}`;
  }

  const mdyTextMatch = s.match(/\b([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (mdyTextMatch) {
    const mm = MONTH_MAP[mdyTextMatch[1].toLowerCase()];
    if (mm) {
      return `${mdyTextMatch[3]}-${mm}-${mdyTextMatch[2].padStart(2, "0")}`;
    }
  }

  if (defaultYear) {
    const mdOnlyMatch = s.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})\b/i);
    if (mdOnlyMatch) {
      const mm = MONTH_MAP[mdOnlyMatch[1].toLowerCase()];
      if (mm) {
        return `${defaultYear}-${mm}-${mdOnlyMatch[2].padStart(2, "0")}`;
      }
    }
  }

  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchWithRetry(url, options = {}, { retries = 3, delayMs = 10_000, timeoutMs = 15_000 } = {}) {
  const retryStatuses = new Set([429, 500, 502, 503, 504]);
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, options, timeoutMs);
      if (retryStatuses.has(res.status) && attempt < retries) {
        console.warn(`[RETRY] HTTP ${res.status} (retry ${attempt + 1}/${retries}), retrying in ${delayMs}ms...`);
        await sleep(delayMs);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        const cause = err?.cause?.code || err?.cause?.message || err.message;
        console.warn(`[RETRY] ${cause} (retry ${attempt + 1}/${retries}), retrying in ${delayMs}ms...`);
        await sleep(delayMs);
        continue;
      }
    }
  }

  throw lastError;
}

async function fetchLucky2dHolidays() {
  if (!HOLIDAY_API_URL) return [];
  try {
    const res = await fetchWithTimeout(HOLIDAY_API_URL, {
      headers: { Accept: "application/json" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.holidays)
          ? data.holidays
          : [];

    const dates = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const status = String(item.status ?? "ACTIVE").trim().toUpperCase();
      if (status !== "ACTIVE") continue;

      const key = normalizeDateKey(item.date) || normalizeDateKey(item.date_Str);
      if (key) dates.push(key);
    }
    return dates;
  } catch (err) {
    console.warn(`[WARN] Lucky2D holiday API failed (${err.message}).`);
    return [];
  }
}

function parseMarketHoursHtml(html, fallbackYear) {
  const dates = new Set();

  const yearMatch = html.match(/\b(202[4-9]|203\d)\b/);
  const activeYear = yearMatch ? yearMatch[1] : fallbackYear;

  const liMatches = html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi);
  for (const li of liMatches) {
    const liHtml = li[1];
    const spanTexts = [...liHtml.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)]
      .map((m) => m[1].replace(/<[^>]+>/g, "").trim());

    if (spanTexts.length >= 2) {
      const monthStr = spanTexts[0];
      const dayStr = spanTexts[1];
      const key = normalizeDateKey(`${monthStr} ${dayStr}`, activeYear);
      if (key) dates.add(key);
    }
  }

  const plainText = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\u00a0/gi, " ")
    .replace(/\s+/g, " ");

  for (const m of plainText.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
    const key = normalizeDateKey(m[0], activeYear);
    if (key) dates.add(key);
  }

  for (const m of plainText.matchAll(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi)) {
    const key = normalizeDateKey(m[0], activeYear);
    if (key) dates.add(key);
  }

  return [...dates];
}

async function fetchMarketHoursSetHolidays(nowObj = new Date()) {
  if (!MARKET_HOURS_SET_URL) return [];
  const fallbackYear = getYangonYear(nowObj);

  try {
    const res = await fetchWithTimeout(MARKET_HOURS_SET_URL, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MarketNotifier/1.0)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const html = await res.text();
    return parseMarketHoursHtml(html, fallbackYear);
  } catch (err) {
    console.warn(`[WARN] MarketHours SET fetch failed (${err.message}).`);
    return [];
  }
}

async function checkHolidayOrWeekend(dateStr, nowObj = new Date()) {
  if (isYangonWeekend(nowObj)) {
    return { isHoliday: true, reason: `Weekend (${getYangonWeekday(nowObj)})` };
  }

  const [lucky2dDates, marketHoursDates] = await Promise.all([
    fetchLucky2dHolidays(),
    fetchMarketHoursSetHolidays(nowObj)
  ]);

  if (lucky2dDates.includes(dateStr)) {
    return { isHoliday: true, reason: `Lucky2D Holiday (${dateStr})` };
  }

  if (marketHoursDates.includes(dateStr)) {
    return { isHoliday: true, reason: `MarketHours SET Holiday (${dateStr})` };
  }

  return { isHoliday: false, reason: null };
}

function getYangonMinutesOfDay(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dateObj);
  const h = Number(parts.find((p) => p.type === "hour").value);
  const m = Number(parts.find((p) => p.type === "minute").value);
  return h * 60 + m;
}

// Minutes between the slot's MMT time and now (wraps around midnight, so a run delayed
// from the previous evening into the early morning counts as very late, not "early").
function getMinutesLate(slot, dateObj = new Date()) {
  const [sh, sm] = slot.split(":").map(Number);
  const slotMin = sh * 60 + sm;
  return (getYangonMinutesOfDay(dateObj) - slotMin + 1440) % 1440;
}

function resolveSlot() {
  const idx = process.argv.indexOf("--slot");
  const raw = idx !== -1 ? process.argv[idx + 1] : process.env.SLOT;
  const slot = (raw || "").trim();
  if (!VALID_SLOTS.includes(slot)) {
    throw new Error(`Invalid or missing slot "${slot}". Expected one of: ${VALID_SLOTS.join(", ")}`);
  }
  return slot;
}

function readSentSlots(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8").trim();
  if (!content) return {};
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    console.warn(`[WARN] Invalid JSON in ${filePath}, falling back to empty state.`);
    return {};
  }
}

function saveSentSlots(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function cleanupStaleSentSlots(filePath, todayStr) {
  const current = readSentSlots(filePath);
  const kept = {};
  let removedStaleCount = 0;
  let removedUsdCount = 0;

  for (const [key, val] of Object.entries(current)) {
    if (!key.startsWith(`${todayStr}_`)) {
      removedStaleCount++;
      continue;
    }

    if (key.includes("_USD_")) {
      removedUsdCount++;
      continue;
    }

    kept[key] = val;
  }

  if (removedStaleCount > 0 || removedUsdCount > 0 || !fs.existsSync(filePath)) {
    saveSentSlots(filePath, kept);
    console.log(
      `[CLEANUP] Removed ${removedStaleCount} stale slot(s) and ${removedUsdCount} USD key(s) for ${todayStr}.`
    );
  } else {
    console.log(`[CLEANUP] No stale sent slots or USD keys to remove for ${todayStr}.`);
  }

  return kept;
}

function writeSentSlot(filePath, key, baseData = null) {
  const data = baseData && typeof baseData === "object" ? { ...baseData } : readSentSlots(filePath);
  data[key] = new Date().toISOString();
  saveSentSlots(filePath, data);
}

async function fetchJson(url) {
  const res = await fetchWithRetry(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetchWithRetry(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.text();
}

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">");
}

function formatUsdLineFromPayload(payload) {
  const buy = payload?.usd?.buy;
  const sell = payload?.usd?.sell;
  const parts = [];

  if (isValidValue(buy)) {
    parts.push(`Buy <code>${escapeHtmlText(String(buy).trim())}</code> MMK`);
  }
  if (isValidValue(sell)) {
    parts.push(`Sell <code>${escapeHtmlText(String(sell).trim())}</code> MMK`);
  }

  if (parts.length === 0) return null;
  return `💵 USD: ${parts.join(" / ")}`;
}

async function getUsdLineSafe(cachedPayload = null) {
  try {
    const payload = cachedPayload || (await fetchJson(WORKER_2_URL));
    return formatUsdLineFromPayload(payload);
  } catch (err) {
    console.warn(`[WARN] Failed to fetch USD rate from Worker 2: ${err.message}`);
    return null;
  }
}

function unescapeDeep(str) {
  let out = String(str);
  for (let i = 0; i < 4; i++) {
    out = out
      .replace(/\\\\\//g, "/")
      .replace(/\\\/\//g, "/")
      .replace(/\\\//g, "/")
      .replace(/\\\\"/g, '"')
      .replace(/\\"/g, '"')
      .replace(/\\x3c/gi, "<")
      .replace(/\\x3e/gi, ">")
      .replace(/\\x3d/gi, "=")
      .replace(/\\x22/gi, '"')
      .replace(/\\x26/gi, "&")
      .replace(/\\x27/gi, "'")
      .replace(/\\x7b/gi, "{")
      .replace(/\\x7d/gi, "}")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ");
  }
  return out;
}

function extractUserHtmlSlice(raw) {
  const decoded = unescapeDeep(raw);

  const startMarker = '"userHtml"';
  const endMarker = '"ncc"';
  const startIdx = decoded.indexOf(startMarker);

  if (startIdx === -1) return decoded;

  const afterStart = decoded.slice(startIdx + startMarker.length);
  const endIdx = afterStart.indexOf(endMarker);
  const bounded = endIdx !== -1 ? afterStart.slice(0, endIdx) : afterStart;

  return bounded
    .replace(/^\s*:\s*"?/, "")
    .replace(/"?\s*,?\s*$/, "");
}

function applyCardLabelMap(text) {
  let out = String(text);
  for (const [pattern, replacement] of CARD_LABEL_MAP) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function formatHtmlCardForTelegram(rawPayload) {
  if (!isValidValue(rawPayload)) return null;

  let html = extractUserHtmlSlice(rawPayload);

  html = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|tr|li|h[1-6]|section|article)>/gi, "\n")
    .replace(/<\/span>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\u00a0/gi, " ")
    .replace(/ /gi, " ")
    .replace(/</gi, "<")
    .replace(/>/gi, ">")
    .replace(/"/gi, '"')
    .replace(/'/gi, "'")
    .replace(/&/gi, "&");

  const rawLines = html
    .split(/\r?\n/)
    .map((l) => applyCardLabelMap(l).replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && !/^[\[\]{}"',\\]+$/.test(l));

  if (rawLines.length === 0) return null;

  const formatted = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const nextLine = rawLines[i + 1] || "";

    if (/^SIA MARKET ANALYSIS$/i.test(line)) {
      formatted.push(`<b>📊 ${escapeHtmlText(line)}</b>`);
    } else if (/^📅/.test(line)) {
      formatted.push(`${escapeHtmlText(line)}\n`);
    } else if (nextLine.startsWith("မှန်နှုန်း:")) {
      const parts = line.split(":");
      if (parts.length >= 2) {
        const label = escapeHtmlText(parts[0].trim());
        const val = escapeHtmlText(parts.slice(1).join(":").trim());
        formatted.push(`• ${label}: <code>${val}</code> (${escapeHtmlText(nextLine)})`);
      } else {
        formatted.push(`• ${escapeHtmlText(line)} (${escapeHtmlText(nextLine)})`);
      }
      i++;
    } else if (/^For educational/i.test(line)) {
      formatted.push(`\n<i>${escapeHtmlText(line)}</i>`);
    } else {
      formatted.push(escapeHtmlText(line));
    }
  }

  return formatted.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function fitTelegramLimit(msg) {
  if (msg.length <= TELEGRAM_MAX_LEN) return msg;
  return `${msg.slice(0, TELEGRAM_MAX_LEN - 20).trim()}\n\n...(truncated)`;
}

function withOptionalFooter(body, usdLine = null) {
  let out = body;
  if (isValidValue(usdLine)) {
    out += `\n\n${usdLine}`;
  }
  if (APP_DOWNLOAD_URL) {
    out += `\n\n📲 App Download: ${APP_DOWNLOAD_URL}`;
  }
  return out;
}

// --- Slot Message Builders ---
async function buildHolidayUsdMessage(dateStr) {
  const usdLine = await getUsdLineSafe();
  if (!usdLine) return null;

  const body = `<b>🕕 USD Exchange Rate</b> (${dateStr})\n\n${usdLine}`;
  return APP_DOWNLOAD_URL ? `${body}\n\n📲 App Download: ${APP_DOWNLOAD_URL}` : body;
}

async function buildMessage(slot, dateStr) {
  if (slot === "09:35" || slot === "14:05") {
    const payload = await fetchJson(WORKER_2_URL);
    const slotKey = slot === "09:35" ? "09:30_AM" : "02:00_PM";
    const entry = payload?.modern_internet?.[slotKey];
    const modern = entry?.modern;
    const internet = entry?.internet;

    if (!isValidValue(modern) && !isValidValue(internet)) return null;

    const label = slot === "09:35" ? "9:30 AM Modern / Internet" : "2:00 PM Modern / Internet";
    const modernDisp = isValidValue(modern) ? `<code>${String(modern).trim()}</code>` : "--";
    const internetDisp = isValidValue(internet) ? `<code>${String(internet).trim()}</code>` : "--";
    const usdLine = await getUsdLineSafe(payload);

    return withOptionalFooter(
      `<b>🕒 ${label}</b> (${dateStr})\n` +
      `• Modern: ${modernDisp}\n` +
      `• Internet: ${internetDisp}`,
      usdLine
    );
  }

  if (slot === "12:03" || slot === "16:32") {
    const payload = await fetchJson(WORKER_1_URL);
    const node = slot === "12:03" ? payload?.noon_data : payload?.evening_data;
    const twod = node?.twod ?? node?.result ?? node?.["2d"];
    const setVal = node?.set;
    const val = node?.val ?? node?.value;

    if (!isValidValue(twod)) return null;

    const title = slot === "12:03" ? "12:01 PM Result" : "4:30 PM Result";
    let text = `<b>🕒 ${title}</b> (${dateStr})\n` +
               `• 2D: <code>${String(twod).trim()}</code>`;
    if (isValidValue(setVal)) text += `\n• SET: <code>${String(setVal).trim()}</code>`;
    if (isValidValue(val)) text += `\n• VAL: <code>${String(val).trim()}</code>`;

    const usdLine = await getUsdLineSafe();
    return withOptionalFooter(text, usdLine);
  }

  if (slot === "18:00") {
    if (!SHEET_DOGET_URL) throw new Error("Missing SHEET_DOGET_URL environment variable");
    const raw = await fetchText(SHEET_DOGET_URL);
    let cardSource = raw;

    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.status && parsed.status !== "success") return null;
        cardSource = parsed.html ?? parsed.card ?? parsed.data ?? raw;
      }
    } catch {
      // Raw response or userHtml sandbox payload
    }

    const card = formatHtmlCardForTelegram(cardSource);
    if (!card) return null;

    const usdLine = await getUsdLineSafe();
    return withOptionalFooter(`<b>🕕 5:30 PM Update</b> (${dateStr})\n\n${card}`, usdLine);
  }

  return null;
}

// --- Telegram Sender ---
async function postToTelegram(text) {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variable");
  }

  const safeText = fitTelegramLimit(text);
  const endpoint = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetchWithRetry(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text: safeText,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });

  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram sendMessage failed: ${JSON.stringify(data)}`);
  }
}

// --- Main Execution ---
async function run() {
  const slot = resolveSlot();
  const nowObj = new Date();
  const dateStr = getYangonDateString(nowObj);
  const lockKey = `${dateStr}_${slot}`;
  const usdHolidayLockKey = `${dateStr}_USD_${HOLIDAY_USD_SLOT}`;

  if (MAX_LATE_MINUTES > 0) {
    const lateMin = getMinutesLate(slot, nowObj);
    if (lateMin > MAX_LATE_MINUTES) {
      console.log(`[SKIP] Run too late for slot ${slot}: ${lateMin} min after slot time (max ${MAX_LATE_MINUTES}). Nothing sent, no lock written.`);
      return;
    }
    console.log(`[GUARD] Slot ${slot} is ${lateMin} min after slot time (max ${MAX_LATE_MINUTES}).`);
  }

  let sentSlots = readSentSlots(STATE_FILE);
  if (slot === CLEANUP_SLOT) {
    sentSlots = cleanupStaleSentSlots(STATE_FILE, dateStr);
  }

  let isHoliday = false;
  let holidayReason = null;
  if (!FORCE_SEND) {
    const holidayCheck = await checkHolidayOrWeekend(dateStr, nowObj);
    isHoliday = holidayCheck.isHoliday;
    holidayReason = holidayCheck.reason;
  }

  // ပိတ်ရက် (Weekend / Holiday) မှာ 6:00 PM (18:00) ရောက်ရင် USD ဈေးတစ်ခုတည်း သီးခြားပို့မယ် (2D လုံးဝမပို့)
  if (isHoliday) {
    if (slot === HOLIDAY_USD_SLOT) {
      if (sentSlots[usdHolidayLockKey] && !FORCE_SEND) {
        console.log(`[SKIP] Already sent ${usdHolidayLockKey}`);
        return;
      }

      const usdMessage = await buildHolidayUsdMessage(dateStr);
      if (!usdMessage) {
        console.log(`[SKIP] No valid USD rate for ${usdHolidayLockKey}`);
        return;
      }

      await postToTelegram(usdMessage);
      writeSentSlot(STATE_FILE, usdHolidayLockKey, sentSlots);
      console.log(`[DONE] Sent and recorded ${usdHolidayLockKey}`);
      return;
    }

    console.log(`[SKIP] ${holidayReason} for ${lockKey}`);
    return;
  }

  if (sentSlots[lockKey] && !FORCE_SEND) {
    console.log(`[SKIP] Already sent ${lockKey}`);
    return;
  }

  const message = await buildMessage(slot, dateStr);
  if (!message) {
    console.log(`[SKIP] No valid data for ${lockKey}`);
    return;
  }

  await postToTelegram(message);
  writeSentSlot(STATE_FILE, lockKey, sentSlots);
  console.log(`[DONE] Sent and recorded ${lockKey}`);
}

run().catch((err) => {
  const cause = err?.cause ? ` (cause: ${err.cause.code || err.cause.message || err.cause})` : "";
  console.error(`[ERROR] ${err.message}${cause}`);
  process.exit(1);
});
