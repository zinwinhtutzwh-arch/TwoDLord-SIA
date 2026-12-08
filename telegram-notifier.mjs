import fs from "node:fs";
import path from "node:path";

// --- Configuration ---
const WORKER_1_URL = process.env.WORKER_1_URL || "https://data-sia-result.zinwinhtut-zwh.workers.dev/latest";
const WORKER_2_URL = process.env.WORKER_2_URL || "https://2dlord-sia-worker.zinwinhtut-zwh.workers.dev/latest";
const SHEET_DOGET_URL = process.env.SHEET_DOGET_URL || "";
const HOLIDAY_API_URL = process.env.HOLIDAY_API_URL || "https://api.lucky2d.com/api/holiday/GetHolidayList";
const MARKET_HOURS_SET_URL = process.env.MARKET_HOURS_SET_URL || "https://markethours.io/market-holidays/set";

const CARD_PERCENT_URL = (process.env.CARD_PERCENT_URL || "").trim();
const TWOD_ENTRY_URL = (process.env.TWOD_ENTRY_URL || "https://lucky2d.com/d-page/twod-page").trim();
const TWOD_BET_URL = (process.env.TWOD_BET_URL || "https://lucky2d.com/d-page/twod-bet").trim();
let TARGET_SLOT_LABEL = (process.env.TARGET_SLOT_LABEL || "12:01 PM").trim(); // may be forced per slot (see CONFIRM_SLOT_CONFIG)
const CONFIRM_THRESHOLD_PCT = Number(process.env.CONFIRM_THRESHOLD_PCT || "97");

// Slots that read Lucky2D card %. Card % is only read inside each slot's Yangon-time window (minutes of day).
//   10:20 -> label from TARGET_SLOT_LABEL (default 12:01 PM), window 10:30 - 11:40
//   15:00 -> always the 04:30 PM label, window 15:00 - 15:45 (3 checks, 15 min apart, set by the workflow)
const CONFIRM_SLOT_CONFIG = {
  "10:20": { forcedLabel: null, startMin: 10 * 60 + 30, endMin: 11 * 60 + 40, title: "10:20+" },
  "15:00": { forcedLabel: "04:30 PM", startMin: 15 * 60, endMin: 15 * 60 + 45, title: "3:00 PM+" }
};
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || String(10 * 60 * 1000));
const MAX_POLL_ATTEMPTS = Number(process.env.MAX_POLL_ATTEMPTS || "10");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const APP_DOWNLOAD_URL = (process.env.APP_DOWNLOAD_URL || "").trim();
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/sent_slots.json");
const FORCE_SEND = process.argv.includes("--force") || String(process.env.FORCE_SEND || "").toLowerCase() === "true";

const VALID_SLOTS = ["09:35", "10:20", "12:03", "14:05", "15:00", "16:32", "18:00"];
const CLEANUP_SLOT = "09:35";
const HOLIDAY_USD_SLOT = "18:00";
const TELEGRAM_MAX_LEN = 4000;

const SEQUENTIAL_TRIPLETS = [
  [0, 1, 2],
  [1, 2, 3],
  [2, 3, 4],
  [3, 4, 5],
  [4, 5, 6],
  [5, 6, 7],
  [6, 7, 8],
  [7, 8, 9],
  [8, 9, 0],
  [9, 0, 1]
];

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

function getYangonMinutesOfDay(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(dateObj);

  const hour = Number(parts.find((p) => p.type === "hour")?.value || "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value || "0");
  return hour * 60 + minute;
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 10_000) {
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
      const key = normalizeDateKey(`${spanTexts[0]} ${spanTexts[1]}`, activeYear);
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
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.text();
}

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// --- 00-99 Percentage Parsing, Playwright Flow & Sequential 3-Digit Triplet Logic ---
function normalize00to99Map(rawMap = {}) {
  const map = new Map();
  for (let n = 0; n < 100; n++) {
    map.set(String(n).padStart(2, "0"), 0);
  }
  for (const [k, v] of Object.entries(rawMap || {})) {
    const key = String(k).trim().padStart(2, "0");
    const numPct = parseFloat(String(v).replace("%", "").trim());
    if (map.has(key) && Number.isFinite(numPct)) {
      map.set(key, numPct);
    }
  }
  return map;
}

function extract00to99FromObject(obj) {
  if (!obj || typeof obj !== "object") return null;

  const candidate =
    obj?.cards ??
    obj?.percentages ??
    obj?.card_percentages ??
    obj?.twod_cards ??
    obj?.data;

  if (Array.isArray(candidate)) {
    let found = 0;
    const temp = {};
    for (const item of candidate) {
      if (!item || typeof item !== "object") continue;
      const numRaw = item.number ?? item.num ?? item.digit ?? item.key ?? item.card;
      const pctRaw = item.percent ?? item.pct ?? item.width ?? item.value ?? item.rate;
      if (numRaw !== undefined && pctRaw !== undefined) {
        const key = String(numRaw).trim().padStart(2, "0");
        const val = parseFloat(String(pctRaw).replace("%", "").trim());
        if (/^(0\d|[1-9]\d)$/.test(key) && Number.isFinite(val)) {
          temp[key] = val;
          found++;
        }
      }
    }
    if (found >= 10) return normalize00to99Map(temp);
  }

  const dict = candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate : obj;
  let count = 0;
  const temp = {};
  for (const [k, v] of Object.entries(dict)) {
    const key = String(k).trim().padStart(2, "0");
    if (/^(0\d|[1-9]\d)$/.test(key)) {
      const val = parseFloat(String(v).replace("%", "").trim());
      if (Number.isFinite(val)) {
        temp[key] = val;
        count++;
      }
    }
  }
  if (count >= 10) return normalize00to99Map(temp);

  return null;
}

function parseCardPercentages(rawPayload) {
  if (!rawPayload) return normalize00to99Map({});

  if (typeof rawPayload === "object") {
    const extracted = extract00to99FromObject(rawPayload);
    if (extracted) return extracted;
  }

  const map = normalize00to99Map({});
  const text = String(rawPayload);
  for (const m of text.matchAll(/["']?(\d{2})["']?\s*[:=]\s*["']?([\d.]+)%?["']?/g)) {
    const key = m[1];
    const numPct = parseFloat(m[2]);
    if (map.has(key) && Number.isFinite(numPct)) {
      map.set(key, numPct);
    }
  }
  return map;
}

// Click the "Bet" button (flow: Bet #1 -> pick 12:01 -> Bet #2)
async function dumpPage(page, tag) {
  try {
    const info = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 600),
      buttons: [...document.querySelectorAll("button")]
        .map((b) => (b.outerHTML || "").slice(0, 160))
        .slice(0, 20),
      modal: (document.querySelector(".modal, [role=dialog], ngb-modal-window, .swal2-popup")?.outerHTML || "none").slice(0, 1500),
      iframes: document.querySelectorAll("iframe").length
    }));
    console.warn(`[DUMP:${tag}] ${JSON.stringify(info)}`);
    await page.screenshot({ path: `debug-${tag}.png`, fullPage: true });
  } catch (e) {
    console.warn(`[DUMP:${tag}] failed: ${e.message}`);
  }
}

async function clickBet(page, label) {
  // Site shows "Bet" in an English browser but "ထိုးမည်" for the headless run (Burmese UI)
  const loc = page.locator("button.btn-primary", { hasText: /^\s*(Bet|ထိုးမည်)\s*$/ });
  try {
    // "attached" (not "visible") so we can see whether the button exists but is hidden
    await loc.first().waitFor({ state: "attached", timeout: 20_000 });
    console.log(`[BET:${label}] found ${await loc.count()} button(s), visible=${await loc.first().isVisible()}`);
    // Pick the last VISIBLE match (the modal's button comes later in the DOM), else the last one
    const total = await loc.count();
    let target = loc.last();
    let visibleCount = 0;
    for (let i = total - 1; i >= 0; i--) {
      if (await loc.nth(i).isVisible()) {
        if (visibleCount === 0) target = loc.nth(i);
        visibleCount++;
      }
    }
    console.log(`[BET:${label}] total=${total}, visible=${visibleCount}`);
    try {
      await target.click({ timeout: 5_000 });
    } catch (clickErr) {
      console.warn(`[BET:${label}] normal click failed (${clickErr.message.split("\n")[0]}), using DOM click`);
      await target.evaluate((el) => el.click());
    }
    console.log(`[BET:${label}] clicked, url=${page.url()}`);
    if (label === "first") {
      await page.waitForTimeout(1500); // let the slot modal render
    }
    if (label === "second") {
      await page.waitForTimeout(800);
      const snap = await page.evaluate(() => ({
        url: location.href,
        slots: [...document.querySelectorAll(".bet-button")].map(
          (el) => `${(el.textContent || "").trim()}:${String(el.className).replace("ng-star-inserted", "").trim()}`
        ),
        alerts: [...document.querySelectorAll(".toast, .toast-message, .alert, [role=alert], .swal2-popup, .snackbar")]
          .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
          .filter(Boolean)
      }));
      console.log(`[BET:second] after-click ${JSON.stringify(snap)}`);
    }
  } catch (err) {
    await dumpPage(page, `bet-${label}`);
    throw err;
  }
}

async function select1201Slot(page, stageLabel, slotLabel = TARGET_SLOT_LABEL) {
  // Preferred: real Playwright click on the slot picker span (same as the flow verified locally and on a GitHub runner)
  try {
    const slotLoc = page.locator("span.bet-button").filter({ hasText: slotLabel });
    const total = await slotLoc.count();
    let lastVisible = null;
    let visibleCount = 0;
    for (let i = 0; i < total; i++) {
      const el = slotLoc.nth(i);
      if (await el.isVisible()) {
        lastVisible = el;
        visibleCount++;
      }
    }
    if (lastVisible) {
      await lastVisible.scrollIntoViewIfNeeded();
      await lastVisible.click({ timeout: 5_000 });
      await page.waitForTimeout(800);
      const cls = await lastVisible.getAttribute("class").catch(() => null);
      console.log(`[SLOT:${stageLabel}] real click on span.bet-button, matches=${total}, visible=${visibleCount}, class=${cls}`);
      return true;
    }
    console.warn(`[SLOT:${stageLabel}] no visible span.bet-button for ${slotLabel} (matches=${total}), using DOM fallback`);
  } catch (err) {
    console.warn(`[SLOT:${stageLabel}] real click failed (${String(err.message).split("\n")[0]}), using DOM fallback`);
  }

  const clickedInfo = await page.evaluate((wanted) => {
    const norm = (v) => String(v || "").replace(/\s+/g, "").replace(/^0/, "").toLowerCase();
    const wantedNorm = norm(wanted);
    const wantedBare = wantedNorm.replace(/(am|pm)$/, "");
    const all = [...document.querySelectorAll("span, button, a, div, li, p, label")];
    // The results table on the page also contains "12:01 PM" (earlier in the DOM).
    // The slot picker (modal) is appended later, so take the LAST visible match.
    const candidates = all.filter((el) => {
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      const n = norm(txt);
      return (n === wantedNorm || n === wantedBare) && el.getClientRects().length > 0;
    });
    const match = candidates[candidates.length - 1];
    if (!match) {
      return { found: false, reason: "no exact 12:01 PM text node" };
    }
    match.scrollIntoView({ block: "center" });
    match.click();
    return {
      found: true,
      matchCount: candidates.length,
      tag: match.tagName.toLowerCase(),
      className: match.className || "",
      parentClass: match.parentElement?.className || "",
      outerHTML: (match.outerHTML || "").slice(0, 200)
    };
  }, slotLabel);

  if (clickedInfo.found) {
    await page.waitForTimeout(1500);
    console.log(
      `[SLOT:${stageLabel}] matches=${clickedInfo.matchCount}, clicked=${clickedInfo.tag}.${clickedInfo.className}, parent=${clickedInfo.parentClass}, html=${clickedInfo.outerHTML}`
    );
    return true;
  }

  const snippet = await page.evaluate((w) => {
    const bodyText = document.body?.innerText || "";
    const key = w.split(" ")[0];
    const idx = bodyText.indexOf(key);
    return idx === -1 ? `${key} not in bodyText` : bodyText.slice(Math.max(0, idx - 40), idx + 60);
  }, slotLabel);
  console.warn(`[SLOT:${stageLabel}] ${slotLabel} not clicked (${clickedInfo.reason}), near="${snippet}"`);
  return false;
}

async function fetchCardPercentagesViaPlaywright() {
  // Lazy import: only the 10:20 slot needs Playwright, so other slots still run if it is not installed
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });

  try {
    const context = await browser.newContext({
      locale: "en-US",
      extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    });
    let page = await context.newPage();
    page.setDefaultTimeout(20_000);

    // --- Diagnostics: extra tabs, JS/console errors, failed requests, XHR/fetch calls ---
    let netCount = 0;
    const attachDiagnostics = (p, tag) => {
      p.on("pageerror", (e) => console.warn(`[JS-ERROR:${tag}] ${String(e.message).slice(0, 200)}`));
      p.on("console", (m) => {
        if (m.type() === "error") console.warn(`[CONSOLE:${tag}] ${m.text().slice(0, 200)}`);
      });
      p.on("requestfailed", (r) =>
        console.warn(`[REQ-FAILED:${tag}] ${r.method()} ${r.url().slice(0, 150)} ${r.failure()?.errorText || ""}`)
      );
      p.on("response", async (r) => {
        const type = r.request().resourceType();
        if ((type !== "xhr" && type !== "fetch") || netCount >= 40) return;
        netCount++;
        let snippet = "";
        try {
          if ((r.headers()["content-type"] || "").includes("json")) {
            snippet = (await r.text()).replace(/\s+/g, " ").slice(0, 160);
          }
        } catch {
          // body not available
        }
        console.log(`[NET:${tag}] ${r.status()} ${r.request().method()} ${r.url().slice(0, 150)} ${snippet}`);
      });
    };
    attachDiagnostics(page, "main");
    context.on("page", (p) => {
      console.log(`[PAGE] new tab opened: ${p.url()}`);
      attachDiagnostics(p, "new");
    });

    // 1. Open twod-page and click the first "Bet" button
    await page.goto(TWOD_ENTRY_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await clickBet(page, "first");

    // 2. Wait for the 12:01 slot to appear, then select it
    await page
      .waitForFunction((t) => (document.body?.innerText || "").includes(t), TARGET_SLOT_LABEL.split(" ")[0], { timeout: 15_000 })
      .catch(() => console.warn(`[SLOT] ${TARGET_SLOT_LABEL} text did not appear within 15s`));

    const slotOk = await select1201Slot(page, "after-first-bet", TARGET_SLOT_LABEL);
    if (!slotOk) {
      const labels = await page.evaluate(() =>
        [...new Set((document.body?.innerText || "").match(/\d{1,2}:\d{2}\s?(AM|PM)?/gi) || [])]
      );
      throw new Error(`${TARGET_SLOT_LABEL} slot not found. Time labels on page: ${labels.join(", ") || "none"}`);
    }

    // 3. Click the second "Bet" button
    await clickBet(page, "second");
    const navigated = await page
      .waitForURL(/\/d-page\/twod-bet/, { timeout: 12_000 })
      .then(() => true)
      .catch(() => false);

    if (!navigated) {
      const tabs = context.pages();
      console.warn(`[BET] URL did not change to twod-bet, current=${page.url()}, tabs=${tabs.length}`);
      const betTab = tabs.find((t) => /\/d-page\/twod-bet/.test(t.url()));
      if (betTab) {
        console.log("[BET] twod-bet is open in another tab, switching to it");
        page = betTab;
      } else {
        await dumpPage(page, "after-second-bet");
        const keys = await page
          .evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }))
          .catch(() => null);
        console.log(`[STORAGE] ${JSON.stringify(keys)}`);
        // Fallback: open the bet page directly (a full reload keeps localStorage/sessionStorage)
        console.warn(`[BET] fallback: goto ${TWOD_BET_URL}`);
        await page.goto(TWOD_BET_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
      }
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    }

    // 4. Wait for .card.numberCard elements and percentage widths to render
    await page.waitForSelector(".card.numberCard", { state: "attached", timeout: 25_000 });
    await page
      .waitForSelector('.progress-bar[style*="width"]', { state: "attached", timeout: 15_000 })
      .catch(() => console.warn("[SCRAPE] progress-bar width never appeared"));
    await page.waitForTimeout(1000);

    // 5. Extract 00-99 directly from .card.numberCard -> p.number + .progress-bar
    const domMapObj = await page.evaluate(() => {
      const out = {};
      for (let i = 0; i < 100; i++) {
        out[String(i).padStart(2, "0")] = 0;
      }

      const cards = document.querySelectorAll(".card.numberCard");
      let maxPct = 0;
      let above97List = [];
      let sampleBarHtml = "";

      for (const card of cards) {
        const numEl = card.querySelector("p.number");
        const rawNum = (numEl?.textContent || "").trim();
        if (!/^(0\d|[1-9]\d)$/.test(rawNum)) continue;

        const barEl = card.querySelector(".progress-bar");
        if (!sampleBarHtml && barEl) {
          sampleBarHtml = (barEl.outerHTML || "").slice(0, 180);
        }

        let pct = 0;
        if (barEl) {
          const styleAttr = barEl.getAttribute("style") || "";
          const m = styleAttr.match(/width\s*:\s*([\d.]+)\s*%/i);
          if (m) {
            pct = parseFloat(m[1]);
          } else {
            const ariaNow = parseFloat(barEl.getAttribute("aria-valuenow") || "");
            if (Number.isFinite(ariaNow)) pct = ariaNow;
          }
        }

        if (Number.isFinite(pct)) {
          out[rawNum] = pct;
          if (pct > maxPct) maxPct = pct;
          if (pct > 97) above97List.push(`${rawNum}:${pct.toFixed(2)}%`);
        }
      }

      return {
        url: window.location.href,
        cardCount: cards.length,
        maxPct: Number(maxPct.toFixed(4)),
        above97Sample: above97List.slice(0, 8),
        sampleBarHtml,
        map: out
      };
    });

    console.log(
      `[SCRAPE] url=${domMapObj.url}, cards=${domMapObj.cardCount}, maxPct=${domMapObj.maxPct}%, >97=[${domMapObj.above97Sample.join(", ")}], bar=${domMapObj.sampleBarHtml}`
    );
    return normalize00to99Map(domMapObj.map);
  } finally {
    await browser.close();
  }
}

async function fetchCardPercentagesMap() {
  if (CARD_PERCENT_URL) {
    const res = await fetchWithTimeout(CARD_PERCENT_URL, {
      headers: { Accept: "application/json, text/html, */*" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${CARD_PERCENT_URL}`);

    const ct = res.headers.get("content-type") || "";
    const rawBody = ct.includes("application/json") ? await res.json() : await res.text();
    if (typeof rawBody === "string") {
      try {
        return parseCardPercentages(JSON.parse(rawBody));
      } catch {
        return parseCardPercentages(rawBody);
      }
    }
    return parseCardPercentages(rawBody);
  }

  return fetchCardPercentagesViaPlaywright();
}

function evaluateLeadingDigitTriplets(cardPctMap, thresholdPct = 97) {
  const aboveThresholdCards = [];
  for (const [numStr, pct] of cardPctMap.entries()) {
    if (pct > thresholdPct) {
      aboveThresholdCards.push({ num: numStr, pct });
    }
  }

  // Sum percentages by leading digit (0-9), 10 cards per leading digit
  const digitSums = new Array(10).fill(0);
  for (let d = 0; d < 10; d++) {
    let sum = 0;
    for (let u = 0; u < 10; u++) {
      sum += cardPctMap.get(`${d}${u}`) ?? 0;
    }
    digitSums[d] = Number(sum.toFixed(4));
  }

  // Select the single sequential 3-digit triplet (0-1-2 through 9-0-1) with highest combined %
  let bestTriplet = null;
  for (const triplet of SEQUENTIAL_TRIPLETS) {
    const [a, b, c] = triplet;
    const combinedPct = Number((digitSums[a] + digitSums[b] + digitSums[c]).toFixed(4));
    if (!bestTriplet || combinedPct > bestTriplet.combinedPct) {
      bestTriplet = {
        digits: triplet,
        label: `${a}-${b}-${c}`,
        combinedPct,
        parts: {
          [a]: digitSums[a],
          [b]: digitSums[b],
          [c]: digitSums[c]
        }
      };
    }
  }

  return {
    confirmed: aboveThresholdCards.length > 0,
    aboveThresholdCount: aboveThresholdCards.length,
    aboveThresholdCards,
    digitSums,
    bestTriplet
  };
}

async function fetchConfirmedTripletAbove97() {
  const cardPctMap = await fetchCardPercentagesMap();
  const result = evaluateLeadingDigitTriplets(cardPctMap, CONFIRM_THRESHOLD_PCT);
  if (!result.confirmed || !result.bestTriplet) {
    return null;
  }
  return result;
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
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&");

  const rawLines = html
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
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

function formatMinutes(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, "0");
  const m = String(mins % 60).padStart(2, "0");
  return `${h}:${m}`;
}

async function build1020ConfirmedMessage(slot, dateStr, lockKey) {
  const win = CONFIRM_SLOT_CONFIG[slot];
  const startTxt = formatMinutes(win.startMin);
  const endTxt = formatMinutes(win.endMin);

  const currentMinutes = getYangonMinutesOfDay(new Date());
  if (!FORCE_SEND && currentMinutes < win.startMin) {
    console.log(`[WAIT] Current Yangon time is before ${startTxt} (${currentMinutes}m < ${win.startMin}m). Skipping.`);
    return null;
  }
  if (!FORCE_SEND && currentMinutes > win.endMin) {
    console.log(`[WAIT] Current Yangon time is after ${endTxt} (${currentMinutes}m > ${win.endMin}m). Skipping.`);
    return null;
  }

  const intervalMs = Number.isFinite(POLL_INTERVAL_MS) && POLL_INTERVAL_MS > 0 ? POLL_INTERVAL_MS : 600_000;
  const maxAttempts = Number.isFinite(MAX_POLL_ATTEMPTS) && MAX_POLL_ATTEMPTS >= 1 ? MAX_POLL_ATTEMPTS : 10;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const nowCheck = new Date();
    const minsNow = getYangonMinutesOfDay(nowCheck);

    // Re-check the window and the lock on every attempt (a long poll must not run past the window or double-send)
    if (!FORCE_SEND && minsNow > win.endMin) {
      console.log(`[WAIT] Yangon time ${minsNow}m is past ${endTxt} (${win.endMin}m). Stopping.`);
      return null;
    }
    if (!FORCE_SEND && lockKey && readSentSlots(STATE_FILE)[lockKey]) {
      console.log(`[SKIP] ${lockKey} already sent (lock found before attempt #${attempt}).`);
      return null;
    }

    console.log(
      `[CHECK #${attempt}/${maxAttempts}] Yangon mins=${minsNow} (window=${startTxt}-${endTxt}), slot=${TARGET_SLOT_LABEL}, threshold >${CONFIRM_THRESHOLD_PCT}%`
    );

    try {
      const evalResult = await fetchConfirmedTripletAbove97();
      if (evalResult && evalResult.confirmed && evalResult.bestTriplet) {
        const { bestTriplet, aboveThresholdCount } = evalResult;
        const usdLine = await getUsdLineSafe();
        return withOptionalFooter(
          `<b>🕒 ${win.title} Confirmed (${escapeHtmlText(TARGET_SLOT_LABEL)}, >${CONFIRM_THRESHOLD_PCT}%)</b> (${dateStr})\n` +
          `• Top Triplet: <code>${escapeHtmlText(bestTriplet.label)}</code>\n` +
          `• Combined %: <code>${bestTriplet.combinedPct.toFixed(2)}%</code>\n` +
          `• Cards > ${CONFIRM_THRESHOLD_PCT}%: <code>${aboveThresholdCount}</code>`,
          usdLine
        );
      }
    } catch (err) {
      console.warn(`[WARN] Check #${attempt} failed: ${err.message}`);
    }

    if (attempt < maxAttempts) {
      console.log(`[RETRY] No card above ${CONFIRM_THRESHOLD_PCT}% yet. Waiting ${Math.round(intervalMs / 60_000)} minute(s)...`);
      await sleep(intervalMs);
    }
  }

  console.log(`[SKIP] Reached max poll attempts (${maxAttempts}) without >${CONFIRM_THRESHOLD_PCT}% confirmation.`);
  return null;
}

async function buildMessage(slot, dateStr, lockKey) {
  if (CONFIRM_SLOT_CONFIG[slot]) {
    return build1020ConfirmedMessage(slot, dateStr, lockKey);
  }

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
  const res = await fetch(endpoint, {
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
  const confirmCfg = CONFIRM_SLOT_CONFIG[slot];
  if (confirmCfg?.forcedLabel) TARGET_SLOT_LABEL = confirmCfg.forcedLabel;
  const nowObj = new Date();
  const dateStr = getYangonDateString(nowObj);
  // Card-% slots (10:20, 15:00): one lock per slot and Lucky2D label
  const lockKey = confirmCfg
    ? `${dateStr}_${slot}_${TARGET_SLOT_LABEL.replace(/\s+/g, "")}`
    : `${dateStr}_${slot}`;
  const usdHolidayLockKey = `${dateStr}_USD_${HOLIDAY_USD_SLOT}`;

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

  const message = await buildMessage(slot, dateStr, lockKey);
  if (!message) {
    console.log(`[SKIP] No valid data for ${lockKey}`);
    return;
  }

  await postToTelegram(message);
  writeSentSlot(STATE_FILE, lockKey, sentSlots);
  console.log(`[DONE] Sent and recorded ${lockKey}`);
}

run().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
