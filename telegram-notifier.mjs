import fs from "node:fs";
import path from "node:path";

// --- Configuration ---
const WORKER_1_URL = process.env.WORKER_1_URL || "https://data-sia-result.zinwinhtut-zwh.workers.dev/latest";
const WORKER_2_URL = process.env.WORKER_2_URL || "https://2dlord-sia-worker.zinwinhtut-zwh.workers.dev/latest";
const SHEET_DOGET_URL = process.env.SHEET_DOGET_URL || "";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const APP_DOWNLOAD_URL = (process.env.APP_DOWNLOAD_URL || "").trim();
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/sent_slots.json");
const FORCE_SEND = process.argv.includes("--force") || String(process.env.FORCE_SEND || "").toLowerCase() === "true";

const VALID_SLOTS = ["09:35", "12:03", "14:05", "16:32", "18:00"];
const TELEGRAM_MAX_LEN = 4000;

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
  }).format(new Date());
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
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.text();
}

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">");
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
  // Unescape first so \x22userHtml\x22 and \x22ncc\x22 become standard "userHtml" and "ncc"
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
    .replace(/ /gi, " ")
    .replace(/&/gi, "&")
    .replace(/</gi, "<")
    .replace(/>/gi, ">")
    .replace(/'/g, "'")
    .replace(/"/gi, '"');

  const rawLines = html
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && !/^[\[\]{}"',\\]+$/.test(l));

  if (rawLines.length === 0) return null;

  // Format cleanly: pair "မှန်နှုန်း: ..." right next to its indicator line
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
      i++; // Skip nextLine since it's merged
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

    return withOptionalFooter(`<b>🕕 5:30 PM Update</b> (${dateStr})\n\n${card}`);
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
  const dateStr = getYangonDateString();
  const lockKey = `${dateStr}_${slot}`;

  const sentSlots = readSentSlots(STATE_FILE);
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
  writeSentSlot(STATE_FILE, lockKey);
  console.log(`[DONE] Sent and recorded ${lockKey}`);
}

run().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
