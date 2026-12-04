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

  const text = String(rawHtml);
  const scriptMatches = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);

  let htmlOnly = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|section|article|button|span|label)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/ /gi, " ")
    .replace(/&/gi, "&")
    .replace(/</gi, "<")
    .replace(/>/gi, ">")
    .replace(/'/g, "'")
    .replace(/"/g, '"');

  const lines = htmlOnly
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && !/^(function|const|let|var|if|else|return)\b/.test(l));

  // Focus on SIA Market Analysis lines if present, keeping output concise
  const focusLines = lines.filter((l) =>
    /SIA MARKET ANALYSIS|ရက်စွဲ|Set-Index|Secondary Set-Index|Set Top|SetIndex Brake|မှန်နှုန်း/i.test(l)
  );

  const chosenLines = focusLines.length >= 2 ? focusLines : lines.slice(0, 25);

  if (chosenLines.length >= 2) {
    return chosenLines.map((line) => escapeHtmlText(line)).join("\n");
  }

  const combinedScripts = scriptMatches.join("\n");
  const extracted = [];
  const patterns = [
    /ရက်စွဲ[^"'\n<]+/g,
    /Set-Index One Change[^"'\n<]+/gi,
    /Secondary Set-Index One Change[^"'\n<]+/gi,
    /Set Top[^"'\n<]+/gi,
    /SetIndex Brake[^"'\n<]+/gi,
    /မှန်နှုန်း[^"'\n<]+/g
  ];
  for (const pat of patterns) {
    const matches = combinedScripts.match(pat) || [];
    for (const m of matches) {
      const clean = escapeHtmlText(m.replace(/\s+/g, " ").trim());
      if (clean && !extracted.includes(clean)) extracted.push(clean);
    }
  }

  return extracted.length > 0 ? extracted.join("\n") : null;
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
