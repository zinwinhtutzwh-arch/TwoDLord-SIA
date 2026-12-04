import fs from "node:fs";
import path from "node:path";

// --- Configuration ---
const WORKER_1_URL = process.env.WORKER_1_URL || "https://data-sia-result.zinwinhtut-zwh.workers.dev/latest";
const WORKER_2_URL = process.env.WORKER_2_URL || "https://2dlord-sia-worker.zinwinhtut-zwh.workers.dev/latest";
const SHEET_DOGET_URL = process.env.SHEET_DOGET_URL || "";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const APP_DOWNLOAD_URL = (process.env.APP_DOWNLOAD_URL || "").trim(); // Set later when ready
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/sent_slots.json");

const VALID_SLOTS = ["09:35", "12:03", "14:05", "16:32", "18:00"];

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

function getYangonDateString() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date()); // YYYY-MM-DD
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
  return JSON.parse(content);
}

function writeSentSlot(filePath, key) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const data = readSentSlots(filePath);
  data[key] = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.text();
}

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">");
}

function formatHtmlCardForTelegram(rawHtml) {
  if (!isValidValue(rawHtml)) return null;

  let text = String(rawHtml);

  // Remove <script> and <style> blocks completely (including minified JS code)
  text = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  // If it looks like raw JS code rather than card text/HTML, reject it
  if (/\bfunction\s*\(|\bconst\s+|\blet\s+|\bvar\s+|=>\s*\{/.test(text) && !/<[a-z][\s\S]*>/i.test(text)) {
    return null;
  }

  // Convert line breaks and block tags into newlines
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|section|article)>/gi, "\n")
    .replace(/<td[^>]*>/gi, "")
    .replace(/<\/td>/gi, " | ");

  // Temporarily protect allowed Telegram HTML tags
  const allowedTags = [];
  text = text.replace(/<\/?(b|strong|i|em|code|pre|u|s)\b[^>]*>/gi, (match) => {
    const tagName = match.replace(/^<\/?|[\s/>].*$/g, "").toLowerCase();
    const isClosing = /^<\//.test(match);
    const cleanTag = isClosing ? `</${tagName}>` : `<${tagName}>`;
    const token = `@@TG_TAG_${allowedTags.length}@@`;
    allowedTags.push(cleanTag);
    return token;
  });

  // Strip any remaining HTML tags, then escape stray < or > so Telegram never chokes
  text = text.replace(/<[^>]*>/g, "");
  text = escapeHtmlText(text);

  // Restore allowed Telegram tags
  allowedTags.forEach((tag, idx) => {
    text = text.replace(`@@TG_TAG_${idx}@@`, tag);
  });

  // Clean up extra blank lines and pipe spacing
  text = text
    .replace(/[ \t]+\|/g, " |")
    .replace(/\|\s*\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return isValidValue(text) ? text : null;
}

function withOptionalFooter(body) {
  if (!APP_DOWNLOAD_URL) return body;
  return `${body}\n\n📲 App Download: ${APP_DOWNLOAD_URL}`;
}

// --- Slot Message Builders ---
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

    return withOptionalFooter(
      `<b>🕒 ${label}</b> (${dateStr})\n` +
      `• Modern: ${modernDisp}\n` +
      `• Internet: ${internetDisp}`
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

    return withOptionalFooter(text);
  }

  if (slot === "18:00") {
    if (!SHEET_DOGET_URL) throw new Error("Missing SHEET_DOGET_URL environment variable");
    const raw = await fetchText(SHEET_DOGET_URL);
    let cardHtml = raw;

    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.status && parsed.status !== "success") return null;
        cardHtml = parsed.html ?? parsed.card ?? parsed.data ?? "";
      }
    } catch {
      // Raw HTML response from doGet
    }

    const card = formatHtmlCardForTelegram(cardHtml);
    if (!card) return null;

    return withOptionalFooter(`<b>🕕 5:30 PM Update</b> (${dateStr})\n\n${card}`);
  }

  return null;
}

// --- Telegram Sender ---
async function postToTelegram(text) {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variable");
  }

  const endpoint = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text,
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
  const dateStr = getYangonDateString();
  const lockKey = `${dateStr}_${slot}`;

  const sentSlots = readSentSlots(STATE_FILE);
  if (sentSlots[lockKey]) {
    console.log(`[SKIP] Already sent ${lockKey}`);
    return;
  }

  const message = await buildMessage(slot, dateStr);
  if (!message) {
    console.log(`[SKIP] No valid data for ${lockKey}`);
    return;
  }

  await postToTelegram(message);
  writeSentSlot(STATE_FILE, lockKey);
  console.log(`[DONE] Sent and recorded ${lockKey}`);
}

run().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
