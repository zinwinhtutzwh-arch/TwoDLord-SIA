const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const axios = require("axios");

let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
  serviceAccount = require("./service-account.json");
}

initializeApp({
  credential: cert(serviceAccount)
});

const db = getFirestore();

// ⚙️ Live fetch settings
const THAI_STOCK_URL = "https://api.thaistock2d.com/live";
const POLL_INTERVAL_MS = 1000;          // Primary polling အကြိမ်ကြား
const MAX_WAIT_MS = 10 * 60 * 1000;     // အများဆုံး စောင့်မည့်အချိန် (၁၀ မိနစ်)
const STRIP_COMMAS = false;             // true ဆိုရင် "1,441.49" ကို "1441.49" အဖြစ် သိမ်းမည်

// 🥈 Crazybossy အချိန်သတ်မှတ်ချက်များ
const CRAZY_WINDOW_MS = 15 * 1000;          // အဆင့် (က): 0–15s အတွင်း 5s တစ်ခါ
const CRAZY_RETRY_MS = 5 * 1000;
const CRAZY_EXTRA_AT_MS = [22500, 30000];   // အဆင့် (ခ): t=22.5s, t=30s မှာ ၂ ကြိမ်
const CRAZY_LATE_INTERVAL_MS = 15 * 1000;   // အဆင့် (ဂ): t > 30s မှာ 15s တစ်ခါ
const CRAZY_LATE_MAX_TRIES = 6;             // အဆင့် (ဂ): ၆ ကြိမ် (t=45s, 60s, 75s, 90s, 105s, 120s)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function isHolidayOrWeekend() {
  const now = new Date();
  const dayOfWeek = now.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) {
    console.log("Today is a weekend (Saturday/Sunday).");
    return true;
  }

  try {
    const response = await axios.get("https://api.lucky2d.com/api/holiday/GetHolidayList", { timeout: 5000 });
    const holidays = response.data;
    const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });

    let holidayDates = [];
    if (Array.isArray(holidays)) {
      holidayDates = holidays
        .filter(h => h.status === "ACTIVE")
        .map(h => h.date ? String(h.date).substring(0, 10).trim() : "");
    }

    console.log(`Today: ${todayStr}`);
    console.log(`Holiday Dates List:`, holidayDates);

    if (holidayDates.includes(todayStr)) {
      console.log("Today is a public holiday.");
      return true;
    }
  } catch (error) {
    console.error("Error fetching holiday list: ", error.message);
  }

  return false;
}

async function getLastBusinessDay() {
  let date = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Yangon" }));
  date.setDate(date.getDate() - 1);

  let holidays = [];
  try {
    const response = await axios.get("https://api.lucky2d.com/api/holiday/GetHolidayList", { timeout: 5000 });
    if (Array.isArray(response.data)) {
      holidays = response.data
        .filter(h => h.status === "ACTIVE")
        .map(h => h.date ? String(h.date).substring(0, 10).trim() : "");
    }
  } catch (error) {
    console.error("Error fetching holiday list for last business day:", error.message);
  }

  while (true) {
    const dayOfWeek = date.getDay();
    const dateStr = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });

    const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
    const isHoliday = holidays.includes(dateStr);

    if (!isWeekend && !isHoliday) {
      return dateStr;
    }

    date.setDate(date.getDate() - 1);
  }
}

async function morningArchiveTask() {
  console.log("Running Morning Archive Task (Direct Firebase Archive)...");

  if (await isHolidayOrWeekend()) {
    console.log("Today is a weekend or holiday. Skipping morning archive task.");
    return;
  }

  try {
    const latestRef = db.collection("latest").doc("current");
    const latestDoc = await latestRef.get();

    if (latestDoc.exists) {
      const data = latestDoc.data();
      console.log("Fetched latest/current data for archiving:", data);
      
      const archiveDateStr = await getLastBusinessDay();
      console.log(`Calculated target archive date: ${archiveDateStr}`);

      await db.collection("history").doc(archiveDateStr).set(data);
      console.log(`Archived latest data to history/${archiveDateStr}`);

      const cfWorkerUrl = process.env.CF_WORKER_URL;
      if (cfWorkerUrl) {
        try {
          const workerTriggerUrl = cfWorkerUrl.endsWith('/') 
            ? `${cfWorkerUrl}trigger` 
            : `${cfWorkerUrl}/trigger`;

          await axios.post(workerTriggerUrl, {
            session: "morning",
            action: "clear_latest",
            date: archiveDateStr,
            data: data
          }, { timeout: 5000 });
          
          console.log("[Success] Sent clear_latest & archive action to Cloudflare Worker.");
        } catch (err) {
          console.error("Error sending clear request to Cloudflare Worker:", err.message);
        }
      }

      await latestRef.set({
        updatedAt: FieldValue.serverTimestamp()
      });
      console.log("Latest data reset.");
    } else {
      console.log("No 'latest/current' document found to archive.");
    }

    const historySnapshot = await db.collection("history").orderBy('__name__', 'desc').get();
    if (historySnapshot.size > 10) {
      const docsToDelete = historySnapshot.docs.slice(10);
      const batch = db.batch();
      docsToDelete.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
      console.log(`Cleaned up old history records. Deleted ${docsToDelete.length} docs.`);
    }
  } catch (error) {
    console.error("Error in morning archive task: ", error);
  }
}

function getTargetDateTime(sectionName) {
  const now = new Date();
  const yangonDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });
  
  let targetHour = 12;
  let targetMinute = 1;

  if (sectionName.toLowerCase().includes("12:01") || sectionName.toLowerCase().includes("noon")) {
    targetHour = 12;
    targetMinute = 1;
  } else if (sectionName.toLowerCase().includes("4:30") || sectionName.toLowerCase().includes("evening")) {
    targetHour = 16;
    targetMinute = 30;
  }

  const targetString = `${yangonDateStr}T${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}:00+06:30`;
  return new Date(targetString).getTime();
}

function getSessionConfig(sectionName) {
  const name = sectionName.toLowerCase();
  if (name.includes("12:01") || name.includes("noon")) {
    return { headingText: "12:01 PM", openTime: "12:01:00", crazyTime: "12:01:00" };
  }
  if (name.includes("4:30") || name.includes("evening")) {
    return { headingText: "4:30 PM", openTime: "16:30:00", crazyTime: "04:30:00" };
  }
  return { headingText: "12:01 PM", openTime: "12:01:00", crazyTime: "12:01:00" };
}

const cleanText = (s) => String(s ?? "").replace(/\s+/g, "");
const numKey = (s) => cleanText(s).replace(/,/g, "");

const normTime = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/(\d)(AM|PM)$/, "$1 $2")
    .replace(/^0(\d:)/, "$1");

function calcTwod(set, val) {
  const setDecimal = numKey(set).split(".")[1];
  const valInteger = numKey(val).split(".")[0];
  if (!setDecimal || !valInteger) return null;
  const a = setDecimal.slice(-1);
  const b = valInteger.slice(-1);
  if (!/^\d$/.test(a) || !/^\d$/.test(b)) return null;
  return a + b;
}

function validateResult(sourceName, d, crossCheck, warned) {
  if (!d) return false;
  if (!/^\d{2}$/.test(String(d.twod))) return false;
  if (!numKey(d.set) || !numKey(d.val)) return false;

  const expected = calcTwod(d.set, d.val);
  if (expected !== d.twod) {
    const key = `${sourceName}:${d.set}:${d.val}:${d.twod}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[Validate] ${sourceName}: twod "${d.twod}" does not match SET/Value (expected "${expected}"). set=${d.set} val=${d.val}`);
    }
    return !crossCheck;
  }
  return true;
}

function parseThaiStock(json, todayStr, openTime) {
  const list = Array.isArray(json && json.result) ? json.result : [];
  const item = list.find(
    (r) => r && r.stock_date === todayStr && r.open_time === openTime
  );
  if (!item) return null;
  return {
    set: String(item.set ?? ""),
    val: String(item.value ?? ""),
    twod: String(item.twod ?? "").padStart(2, "0")
  };
}

async function fetchFromThaiStock(ctx) {
  const res = await axios.get(THAI_STOCK_URL, {
    timeout: 5000,
    headers: { "Cache-Control": "no-cache" }
  });
  return parseThaiStock(res.data, ctx.todayStr, ctx.openTime);
}

async function fetchFromCrazyBossy(ctx) {
  const res = await axios.get(ctx.crazyUrl, {
    timeout: 5000,
    headers: { "Cache-Control": "no-cache" }
  });
  const resData = res && res.data;
  if (!resData) return null;
  const dataArray = Array.isArray(resData) ? resData : [resData];

  const exactMatch = dataArray.find(
    (item) =>
      item &&
      item.dateStr &&
      item.dateStr.trim() === ctx.crazyDateStr &&
      item.isReference === true
  );
  if (!exactMatch) return null;

  const rawTwod = exactMatch.result ?? exactMatch.twod ?? exactMatch.number ?? "";
  return {
    set: String(exactMatch.set || ""),
    val: String(exactMatch.value || exactMatch.val || ""),
    twod: rawTwod !== "" ? String(rawTwod).padStart(2, "0") : ""
  };
}

// ✅ Flow:
// - Primary: နောက်ကွယ်မှာ poll လုပ်ထား (crazybossy မရမှသာ အသုံးပြုမည်)
// - Crazybossy:
//     အဆင့် (က) 0-15s  : 5s တစ်ခါ poll (t=0s, 5s, 10s, 15s)
//     အဆင့် (ခ) 15-30s : t=22.5s, t=30s မှာ ၂ ကြိမ်
//     အဆင့် (ဂ) t > 30s: 15s တစ်ခါ ၆ ကြိမ် (t=45s, 60s, 75s, 90s, 105s, 120s)
//   * data ရတာနဲ့ crazybossy ကို အတည်ယူပြီး ရပ်မယ်
//   * အားလုံးပြီးလို့ crazybossy မရမှ primary ကို ယူမယ်
async function fetchBestResult(ctx) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const warned = new Set();
  const state = { done: false, primary: null };
  const tStr = () => `t=${(elapsed() / 1000).toFixed(1)}s`;

  const finish = (r) => {
    state.done = true;
    return r;
  };

  // 🥇 Primary ကို နောက်ကွယ်မှာ poll လုပ်ထား (crazybossy မရရင် fallback သုံးဖို့)
  (async () => {
    while (!state.done && elapsed() < MAX_WAIT_MS) {
      try {
        const d = await fetchFromThaiStock(ctx);
        if (!state.done && d && validateResult("primary", d, true, warned)) {
          state.primary = { ...d, source: "primary" };
          console.log(`[Primary] Data received at ${tStr()} (waiting for crazybossy priority):`, d);
          return;
        }
      } catch (err) {
        console.error("[Polling Error] primary:", err.message);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  })();

  const tryCrazyBossy = async (label) => {
    try {
      const d = await fetchFromCrazyBossy(ctx);
      if (d) {
        if (validateResult("crazybossy", d, false, warned)) {
          console.log(`[CrazyBossy] Valid data received (${label}) at ${tStr()}:`, d);
          return { ...d, source: "crazybossy" };
        }
        console.log(`[CrazyBossy] Rejected by validation (${label}) at ${tStr()}:`, d);
      } else {
        console.log(`[CrazyBossy] No matching data yet (${label}) at ${tStr()}.`);
      }
    } catch (err) {
      console.error(`[Polling Error] crazybossy (${label}):`, err.message);
    }
    return null;
  };

  const waitUntil = async (targetMs) => {
    const remaining = targetMs - elapsed();
    if (remaining > 0) await sleep(remaining);
  };

  // ── အဆင့် (က): 0–15s မှာ 5s တစ်ခါ ──
  const stageATimes = [0, 5000, 10000, 15000];
  for (const atMs of stageATimes) {
    await waitUntil(atMs);
    const cb = await tryCrazyBossy(`stageA ${atMs / 1000}s`);
    if (cb) return finish(cb);
  }

  // ── အဆင့် (ခ): 15–30s မှာ t=22.5s နဲ့ t=30s မှာ ၂ ကြိမ် ──
  for (const atMs of CRAZY_EXTRA_AT_MS) {
    await waitUntil(atMs);
    const cb = await tryCrazyBossy(`stageB ${atMs / 1000}s`);
    if (cb) return finish(cb);
  }

  // ── အဆင့် (ဂ): t > 30s မှာ 15s တစ်ခါ ၆ ကြိမ် ──
  for (let i = 1; i <= CRAZY_LATE_MAX_TRIES; i++) {
    const atMs = 30000 + i * CRAZY_LATE_INTERVAL_MS; // 45s, 60s, 75s, 90s, 105s, 120s
    await waitUntil(atMs);
    const cb = await tryCrazyBossy(`stageC #${i}/${CRAZY_LATE_MAX_TRIES}`);
    if (cb) return finish(cb);
  }

  // ── Crazybossy ၆ ကြိမ်လုံး မရမှ Primary ကို ယူ ──
  if (state.primary) {
    console.log(`[Decide] ${tStr()} Crazybossy unavailable after all retries. Using primary.`);
    return finish(state.primary);
  }

  console.error(`[Decide] ${tStr()} Both crazybossy and primary unavailable.`);
  return finish(null);
}

async function fetchAndSaveLive(apiUrl, sectionKey, sectionName) {
  console.log(`Checking holiday/weekend status for live fetch task (${sectionName})...`);
  if (await isHolidayOrWeekend()) {
    console.log("Today is a weekend or holiday. Skipping live fetch task.");
    return true;
  }

  const targetTimeMs = getTargetDateTime(sectionName);
  const nowMs = Date.now();
  const delayMs = targetTimeMs - nowMs;

  console.log(`Target Time for ${sectionName} is set to timestamp: ${targetTimeMs}`);

  if (delayMs > 0) {
    console.log(`[Silent Wait] Script started early. Waiting for ${(delayMs / 1000).toFixed(1)} seconds until exact target time...`);
    await sleep(delayMs);
  } else {
    console.log(`[Warning] Target time already passed or reached by ${(Math.abs(delayMs) / 1000).toFixed(1)}s. Executing immediately.`);
  }

  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });
  const cfg = getSessionConfig(sectionName);

  const ctx = {
    todayStr,
    sectionKey,
    headingText: cfg.headingText,
    openTime: cfg.openTime,
    crazyUrl: apiUrl,
    crazyDateStr: `${todayStr} ${cfg.crazyTime}`
  };

  console.log(`[Polling Started] ${sectionName}: crazybossy priority (0-15s/5s, 22.5s/30s, then 15s x ${CRAZY_LATE_MAX_TRIES}), primary fallback.`);

  const result = await fetchBestResult(ctx);

  if (!result) {
    console.error(`[FAILED] No valid data for ${sectionName} from crazybossy or primary. Skipping Firebase save and Worker trigger.`);
    return false;
  }

  console.log(`[Found] ${sectionName} data received from ${result.source}:`, result);

  const fmt = (s) => (STRIP_COMMAS ? numKey(s) : cleanText(s));
  const formattedData = {
    section: sectionName,
    set: fmt(result.set),
    val: fmt(result.val),
    twod: String(result.twod).padStart(2, "0"),
    source: result.source
  };

  try {
    const latestRef = db.collection("latest").doc("current");
    await latestRef.set({
      [sectionKey]: formattedData,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    console.log(`[Firebase Updated] Successfully saved live data for ${sectionName} (source: ${result.source}).`);
  } catch (dbErr) {
    console.error("Error saving data to Firebase:", dbErr.message);
    return false;
  }

  console.log(`[Triggering Worker] Waking up Cloudflare Worker for ${sectionName}...`);
  const cfWorkerUrl = process.env.CF_WORKER_URL;
  if (cfWorkerUrl) {
    try {
      const workerTriggerUrl = cfWorkerUrl.endsWith('/') 
        ? `${cfWorkerUrl}trigger` 
        : `${cfWorkerUrl}/trigger`;

      await axios.post(workerTriggerUrl, {
        session: sectionName,
        section: sectionKey,
        action: "fetch_and_sync"
      }, { timeout: 3000 });

      console.log(`[Success] Successfully woke up Cloudflare Worker for ${sectionName}.`);
    } catch (workerErr) {
      console.error("Error triggering Cloudflare Worker:", workerErr.message);
    }
  }

  console.log(`Live session completed for ${sectionName}.`);
  return true;
}

async function main() {
  const task = process.argv[2];
  console.log("Received task argument:", task);

  let ok = true;

  if (task === "morning" || task === "archive") {
    await morningArchiveTask();
  } else if (task === "noon") {
    ok = await fetchAndSaveLive("https://signalr.crazybossy.com/api/info/Get2dlog_Bysection?section=12:01%20PM", "noon_data", "12:01 PM");
  } else if (task === "evening") {
    ok = await fetchAndSaveLive("https://signalr.crazybossy.com/api/info/Get2dlog_Bysection?section=04:30%20PM", "evening_data", "4:30 PM");
  } else {
    console.log("Please specify a valid task: archive, morning, noon, or evening");
  }

  console.log("Task execution finished.");
  process.exit(ok === false ? 1 : 0);
}

if (require.main === module) {
  main();
}

module.exports = { calcTwod, validateResult, parseThaiStock, getSessionConfig, normTime };
