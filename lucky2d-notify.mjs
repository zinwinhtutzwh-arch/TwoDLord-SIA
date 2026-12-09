// Reads out_lucky2d/result.json (from test_lucky2d_card_pct.py) and sends the hot tip to Telegram.
// Standalone: does NOT touch telegram-notifier.mjs or state/sent_slots.json.
//
// Env:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   (required)
//   SLOT_LABEL     default "12:01 PM"
//   RESULT_FILE    default out_lucky2d/result.json
//   STATE_FILE     default state/lucky2d_sent.json
//   FORCE_SEND     "true" = send even if not confirmed / already sent (message gets a [TEST] prefix
//                  when nothing is confirmed)
//
// Behaviour:
//   - result.json missing/invalid -> exit 1
//   - not confirmed               -> nothing sent, exit 0 (the next cron will try again)
//   - already sent today          -> nothing sent, exit 0

import fs from "node:fs";
import path from "node:path";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_BASE = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";
const SLOT_LABEL = (process.env.SLOT_LABEL || "12:01 PM").trim();
const RESULT_FILE = path.resolve(process.env.RESULT_FILE || "out_lucky2d/result.json");
const STATE_FILE = path.resolve(process.env.STATE_FILE || "state/lucky2d_sent.json");
const FORCE_SEND = process.env.FORCE_SEND === "true" || process.argv.includes("--force");

const TITLE = "🕛 မနက်ပိုင်း ဟော့ထိပ်";

// 🕛 မနက်ပိုင်း ဟော့ထိပ်
// 📅 2026-12-09
//
// 7-8-9
function buildMessage(label, dateStr, isTest = false) {
  return `${isTest ? "[TEST] " : ""}${TITLE}\n📅 ${dateStr}\n\n${label}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function yangonDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeState(data) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function postToTelegram(text, retries = 3) {
  const url = `${API_BASE}/bot${TOKEN}/sendMessage`;
  let lastErr;
  for (let i = 1; i <= retries; i++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: CHAT_ID, text, disable_web_page_preview: true }),
      });
      if (res.ok) return;
      lastErr = new Error(`Telegram HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (err) {
      lastErr = err;
    }
    console.warn(`[WARN] Telegram attempt ${i}/${retries} failed: ${lastErr.message}`);
    if (i < retries) await sleep(5000 * i);
  }
  throw lastErr;
}

async function main() {
  if (!TOKEN || !CHAT_ID) throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing");

  if (!fs.existsSync(RESULT_FILE)) {
    console.error(`[ERROR] ${RESULT_FILE} not found - scrape failed.`);
    process.exit(1);
  }
  const result = readJson(RESULT_FILE, null);
  if (!result || typeof result.confirmed !== "boolean") {
    console.error("[ERROR] result.json is invalid.");
    process.exit(1);
  }

  const dateStr = yangonDate();
  const lockKey = `${dateStr}_${SLOT_LABEL.replace(/\s+/g, "_")}`;
  const state = Object.fromEntries(
    Object.entries(readJson(STATE_FILE, {})).filter(([k]) => k.startsWith(dateStr))
  );

  if (state[lockKey] && !FORCE_SEND) {
    console.log(`[SKIP] Already sent for ${lockKey}.`);
    return;
  }

  let text;
  if (result.confirmed && result.best_triplet) {
    text = buildMessage(result.best_triplet.label, dateStr);
    console.log(`[INFO] Confirmed: ${JSON.stringify(result.best_triplet)}`);
  } else if (FORCE_SEND && result.closest) {
    text = buildMessage(result.closest.label, dateStr, true);
    console.log(`[INFO] Not confirmed, FORCE_SEND -> sending closest: ${JSON.stringify(result.closest)}`);
  } else {
    const c = result.closest;
    console.log(
      `[SKIP] Not confirmed yet (need all 30 cards > ${result.threshold}%).` +
        (c ? ` Closest ${c.label}: min ${c.min_pct}%, avg ${c.avg_pct}%.` : "")
    );
    return;
  }

  await postToTelegram(text);
  console.log(`[OK] Sent:\n${text}`);

  if (!text.startsWith("[TEST]")) {
    state[lockKey] = new Date().toISOString();
    writeState(state);
  }
}

main().catch((err) => {
  console.error(`[FATAL] ${err.message}`);
  process.exit(1);
});
