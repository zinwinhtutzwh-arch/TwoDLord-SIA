// Pre-check for the Lucky2D hot-tip workflow. Runs BEFORE Playwright is installed, so a
// holiday / too-late / already-sent run costs only a few seconds.
//
// Writes `run=true|false` to $GITHUB_OUTPUT. Holiday logic is copied from telegram-notifier.mjs
// (weekend + Lucky2D holiday API + SET market holidays) so both stay consistent.
//
// Env:
//   EVENT_NAME   github.event_name ("schedule" enforces the 10:30-11:45 MMT window)
//   FORCE_SEND   "true" = skip every check
//   SLOT_LABEL   default "12:01 PM"
//   STATE_FILE   default state/lucky2d_sent.json
//   HOLIDAY_API_URL, MARKET_HOURS_SET_URL  (optional; same defaults as telegram-notifier)

import fs from "node:fs";
import path from "node:path";

const HOLIDAY_API_URL = process.env.HOLIDAY_API_URL || "https://api.lucky2d.com/api/holiday/GetHolidayList";
const MARKET_HOURS_SET_URL = process.env.MARKET_HOURS_SET_URL || "https://markethours.io/market-holidays/set";
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/lucky2d_sent.json");
const SLOT_LABEL = (process.env.SLOT_LABEL || "12:01 PM").trim();
const EVENT_NAME = process.env.EVENT_NAME || "";
const FORCE_SEND = process.env.FORCE_SEND === "true" || process.argv.includes("--force");

// Scheduled runs only count inside this MMT window (cron delays can push a run past the cutoff).
const WINDOW_START_MIN = 10 * 60 + 30; // 10:30
const CUTOFF_MIN = 11 * 60 + 45; // 11:45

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
    hourCycle: "h23"
  }).formatToParts(dateObj);
  const h = Number(parts.find((p) => p.type === "hour").value);
  const m = Number(parts.find((p) => p.type === "minute").value);
  return h * 60 + m;
}

function fmtMin(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function setOutput(run, reason) {
  console.log(`[PRECHECK] run=${run} (${reason})`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  }
}

async function main() {
  if (FORCE_SEND) return setOutput("true", "FORCE_SEND");

  const now = new Date();
  const dateStr = getYangonDateString(now);

  if (EVENT_NAME === "schedule") {
    const nowMin = getYangonMinutesOfDay(now);
    if (nowMin < WINDOW_START_MIN || nowMin > CUTOFF_MIN) {
      return setOutput("false", `outside window: now ${fmtMin(nowMin)} MMT, allowed ${fmtMin(WINDOW_START_MIN)}-${fmtMin(CUTOFF_MIN)}`);
    }
  }

  const lockKey = `${dateStr}_${SLOT_LABEL.replace(/\s+/g, "_")}`;
  if (readJson(STATE_FILE, {})[lockKey]) {
    return setOutput("false", `already sent (${lockKey})`);
  }

  const holiday = await checkHolidayOrWeekend(dateStr, now);
  if (holiday.isHoliday) {
    return setOutput("false", holiday.reason);
  }

  return setOutput("true", `normal day ${dateStr}`);
}

main().catch((err) => {
  // Fail open: if the check itself breaks, still run the scrape (sending requires a confirmed triplet anyway).
  console.error(`[PRECHECK] error: ${err.message}`);
  setOutput("true", "precheck error, failing open");
});
