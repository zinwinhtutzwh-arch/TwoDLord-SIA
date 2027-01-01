// Selection.js — All-in-one ESM module + CLI runner
// Pass A/B/C with brakeSet mod-10 check, Rule 4 reorder,
// exact dedupe & reverse-pair selection (NO hardcoded count limit)
// Enforces strictly ONE Telegram send per MMT day (unless FORCE_SEND=1 on workdays)
// Blocks weekends (Sat/Sun) and ACTIVE holidays unconditionally

import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_DATA_URL =
  "https://data-sia-result.zinwinhtut-zwh.workers.dev/app";
const DEFAULT_STATE_FILE = "state/sent_slots_extra.json";
const DEFAULT_HOLIDAYS_FILE = "state/holidays_cache.json";

function parseDigits(raw = "") {
  const digits = (String(raw).match(/\d/g) || []).map(Number);
  return [...new Set(digits)];
}

export function extractMarketMarkers(html = "") {
  const rawHtml = String(html);

  const grabSpan = (labelPattern, sourceHtml = rawHtml) => {
    const m = sourceHtml.match(
      new RegExp(`${labelPattern}\\s*:\\s*<\\/span>\\s*<span[^>]*>([^<]+)<`, "i")
    );
    return m ? parseDigits(m[1]) : [];
  };

  const secondaryOne = grabSpan("Secondary\\s+Set-Index\\s+One\\s+Change");
  const withoutSecondary = rawHtml.replace(
    /Secondary\s+Set-Index\s+One\s+Change[\s\S]*?<\/div>/i,
    ""
  );
  const primaryOne = grabSpan("Set-Index\\s+One\\s+Change", withoutSecondary);
  const topSet = grabSpan("Set\\s+Top(?:\\s*\\([^)]*\\))?");
  const brakeSet = grabSpan("SetIndex\\s+Brake");

  return {
    primaryOne,
    secondaryOne,
    topSet,
    brakeSet: new Set(brakeSet),
  };
}

function mod10Sum(a, b) {
  return (a + b) % 10;
}

function makePairs2Digit(digits) {
  const pairs = [];
  for (let i = 0; i < digits.length; i++) {
    for (let j = i + 1; j < digits.length; j++) {
      pairs.push([digits[i], digits[j]]);
    }
  }
  return pairs;
}

export function applyRule4Reorder(pairStr, topSet) {
  const top = new Set(topSet);
  const [a, b] = pairStr.split("").map(Number);
  const aInTop = top.has(a);
  const bInTop = top.has(b);

  if (aInTop && !bInTop) return `${a}${b}`;
  if (!aInTop && bInTop) return `${b}${a}`;
  return `${a}${b}`;
}

function collectBrakePairs(pairs, brakeSet) {
  if (!brakeSet || brakeSet.size === 0) return [];
  return pairs.filter(([a, b]) => brakeSet.has(mod10Sum(a, b)));
}

export function runPass({
  passName,
  baseDigits,
  crossA,
  crossB,
  topSet,
  brakeSet,
  isTopBase = false,
}) {
  const rawPairs = [];

  // Rule 1: internal base pairs
  if (isTopBase) {
    rawPairs.push(...makePairs2Digit(baseDigits));
  } else if (baseDigits.length >= 2) {
    rawPairs.push([baseDigits[0], baseDigits[1]]);
  }

  // Rule 2 & Rule 3: cross pairs with other sets
  for (const b of baseDigits) {
    for (const o of crossA) {
      rawPairs.push([b, o]);
    }
    for (const o of crossB) {
      rawPairs.push([b, o]);
    }
  }

  // brakeSet confirmation (mod-10 sum)
  const confirmed = collectBrakePairs(rawPairs, brakeSet);

  // Rule 4 reorder
  return confirmed.map(([a, b]) => ({
    pass: passName,
    pair: applyRule4Reorder(`${a}${b}`, topSet),
  }));
}

export function selectBestPairs(allRows, topSet) {
  const counts = new Map();
  const firstPassOrder = new Map();
  const passRank = { A: 1, B: 2, C: 3 };

  for (const row of allRows) {
    counts.set(row.pair, (counts.get(row.pair) || 0) + 1);
    const prev = firstPassOrder.get(row.pair);
    const curRank = passRank[row.pass] ?? 99;
    if (prev === undefined || curRank < prev) {
      firstPassOrder.set(row.pair, curRank);
    }
  }

  const topRank = (pair) => {
    const [a, b] = pair.split("").map(Number);
    const idxA = topSet.indexOf(a);
    const idxB = topSet.indexOf(b);
    return Math.min(idxA === -1 ? 999 : idxA, idxB === -1 ? 999 : idxB);
  };

  const entries = [...counts.entries()].map(([pair, count]) => ({
    pair,
    count,
    firstPass: firstPassOrder.get(pair),
    topIdx: topRank(pair),
  }));

  const entryMap = new Map(entries.map((e) => [e.pair, e]));
  const visited = new Set();
  const winners = [];

  const isBetter = (x, y) => {
    if (x.count !== y.count) return x.count > y.count;
    if (x.topIdx !== y.topIdx) return x.topIdx < y.topIdx;
    if (x.firstPass !== y.firstPass) return x.firstPass < y.firstPass;
    return Number(x.pair) < Number(y.pair);
  };

  for (const item of entries) {
    if (visited.has(item.pair)) continue;
    const rev = item.pair.split("").reverse().join("");
    const reverseItem = rev !== item.pair ? entryMap.get(rev) : null;

    if (reverseItem) {
      visited.add(item.pair);
      visited.add(rev);
      winners.push(isBetter(item, reverseItem) ? item : reverseItem);
    } else {
      visited.add(item.pair);
      winners.push(item);
    }
  }

  return winners.sort((a, b) => Number(a.pair) - Number(b.pair));
}

export function computeSiaSelection(marketInfoHtml = "") {
  const { primaryOne, secondaryOne, topSet, brakeSet } =
    extractMarketMarkers(marketInfoHtml);

  const passA = runPass({
    passName: "A",
    baseDigits: primaryOne,
    crossA: secondaryOne,
    crossB: topSet,
    topSet,
    brakeSet,
    isTopBase: false,
  });

  const passB = runPass({
    passName: "B",
    baseDigits: secondaryOne,
    crossA: primaryOne,
    crossB: topSet,
    topSet,
    brakeSet,
    isTopBase: false,
  });

  const passC = runPass({
    passName: "C",
    baseDigits: topSet,
    crossA: primaryOne,
    crossB: secondaryOne,
    topSet,
    brakeSet,
    isTopBase: true,
  });

  const finalList = selectBestPairs([...passA, ...passB, ...passC], topSet);

  return {
    markers: {
      primaryOne,
      secondaryOne,
      topSet,
      brakeSet: [...brakeSet],
    },
    passes: { passA, passB, passC },
    finalList,
    pairs: finalList.map((x) => x.pair),
  };
}

// Myanmar Time (UTC+6:30) helper
export function getMmtContext(nowMs = Date.now()) {
  const mmtDate = new Date(nowMs + 6.5 * 60 * 60 * 1000);
  return {
    isoDate: mmtDate.toISOString().slice(0, 10),
    day: mmtDate.getUTCDay(), // 0 = Sun, 6 = Sat
    hour: mmtDate.getUTCHours(),
    minute: mmtDate.getUTCMinutes(),
  };
}

export function extractHolidayDates(records) {
  if (!Array.isArray(records)) return [];
  const dates = [];
  for (const item of records) {
    if (!item || typeof item !== "object") continue;
    if (item.status && String(item.status).toUpperCase() !== "ACTIVE") continue;
    const raw = String(item.date || "");
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) dates.push(m[1]);
  }
  return [...new Set(dates)];
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeJsonSafe(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

export async function loadHolidaySet({
  holidaysFile = path.resolve(
    process.cwd(),
    process.env.SIA_HOLIDAYS_FILE || DEFAULT_HOLIDAYS_FILE
  ),
  holidaysApiUrl = process.env.HOLIDAYS_API_URL || "",
  extraHolidaysEnv = process.env.MMT_HOLIDAYS || "",
} = {}) {
  const holidaySet = new Set(
    String(extraHolidaysEnv)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  // 1. Load cached API holidays if available
  const cached = await readJsonSafe(holidaysFile);
  for (const d of extractHolidayDates(cached?.records ?? cached)) {
    holidaySet.add(d);
  }

  // 2. Refresh from Holidays API if configured
  if (holidaysApiUrl) {
    try {
      const res = await fetch(holidaysApiUrl, { cache: "no-store" });
      if (res.ok) {
        const records = await res.json();
        const apiDates = extractHolidayDates(records);
        for (const d of apiDates) holidaySet.add(d);
        await writeJsonSafe(holidaysFile, {
          syncedAt: new Date().toISOString(),
          records,
        });
      }
    } catch (err) {
      console.warn(`Holidays API fetch failed, using cache/env: ${err.message}`);
    }
  }

  return holidaySet;
}

export function isMmtHoliday(isoDate, holidaySetOrEnv = process.env.MMT_HOLIDAYS || "") {
  if (holidaySetOrEnv instanceof Set) {
    return holidaySetOrEnv.has(isoDate);
  }
  const holidays = new Set(
    String(holidaySetOrEnv)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return holidays.has(isoDate);
}

async function readState(stateFile) {
  const parsed = await readJsonSafe(stateFile);
  if (!parsed) {
    return { lastSentKey: null, lastSentDate: null, history: [] };
  }
  return {
    lastSentKey: parsed.lastSentKey || null,
    lastSentDate: parsed.lastSentDate || null,
    history: Array.isArray(parsed.history) ? parsed.history : [],
  };
}

async function writeState(stateFile, state) {
  await writeJsonSafe(stateFile, state);
}

async function sendTelegram(botToken, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    throw new Error(`Telegram failed: ${res.status} ${await res.text()}`);
  }
}

export async function runSiaExtraNotifier() {
  const mmt = getMmtContext();

  // Hard block on weekends (never bypassed by FORCE_SEND)
  if (mmt.day === 0 || mmt.day === 6) {
    console.log(`Weekend in MMT (${mmt.isoDate}). Skipping.`);
    return;
  }

  // Hard block on holidays (never bypassed by FORCE_SEND)
  const holidaySet = await loadHolidaySet();
  if (isMmtHoliday(mmt.isoDate, holidaySet)) {
    console.log(`Holiday in MMT (${mmt.isoDate}). Skipping.`);
    return;
  }

  const dataUrl = process.env.SIA_DATA_URL || DEFAULT_DATA_URL;
  const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
  const chatId = process.env.TELEGRAM_CHAT_ID_EXTRA || "";
  const forceSend = process.env.FORCE_SEND === "1";
  const stateFile = path.resolve(
    process.cwd(),
    process.env.SIA_EXTRA_STATE_FILE || DEFAULT_STATE_FILE
  );

  const slotKey = `${mmt.isoDate}::11:00`;
  const state = await readState(stateFile);

  const alreadySentToday =
    state.lastSentDate === mmt.isoDate ||
    state.lastSentKey === slotKey ||
    state.history.some((item) => item?.mmtDate === mmt.isoDate);

  if (alreadySentToday && !forceSend) {
    console.log(`Already sent for MMT date ${mmt.isoDate} (${slotKey}). Skipping.`);
    return;
  }

  const res = await fetch(dataUrl, { cache: "no-store" });
  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
  const payload = await res.json();

  const { pairs } = computeSiaSelection(payload.market_info_html || "");

  const pairsText = pairs.join(", ") || "None";
  const msg = [
    "📊 SIA Extra Filter",
    `📅 MMT: ${mmt.isoDate} 11:00 AM`,
    `🎯 ရွေးချယ်မှု: ${pairsText}`,
  ].join("\n");

  if (!botToken || !chatId) {
    console.log("[DRY-RUN]\n" + msg);
  } else {
    await sendTelegram(botToken, chatId, msg);
  }

  state.lastSentKey = slotKey;
  state.lastSentDate = mmt.isoDate;
  state.history = [
    ...state.history,
    {
      sentAt: new Date().toISOString(),
      mmtDate: mmt.isoDate,
      slotKey,
      updatedAt: payload.updated_at || null,
      pairs,
    },
  ].slice(-50);
  await writeState(stateFile, state);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  runSiaExtraNotifier().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
