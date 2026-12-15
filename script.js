const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const axios = require("axios");
const cheerio = require("cheerio");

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
const SETLIVE_URL = "https://setlive.myanmarnode.com/en/2d";
const POLL_INTERVAL_MS = 1000;          // Primary / Crazybossy polling အကြိမ်ကြား
const MAX_WAIT_MS = 10 * 60 * 1000;     // အများဆုံး စောင့်မည့်အချိန် (၁၀ မိနစ်)
const STRIP_COMMAS = false;             // true ဆိုရင် "1,441.49" ကို "1441.49" အဖြစ် သိမ်းမည်

// 🥈 Setlive (Backup 1) အချိန်သတ်မှတ်ချက်များ
const SETLIVE_WINDOW_MS = 15 * 1000;    // အဆင့် (က): ၁၅ စက္ကန့်အထိ စောင့်မည်
const SETLIVE_RETRY_MS = 5 * 1000;      // အဆင့် (က): ၅ စက္ကန့်တစ်ခါ retry
const SETLIVE_EXTRA_AT_MS = [22500, 30000]; // အဆင့် (ခ): ၁၅s ကျော်ပြီး primary/setlive နှစ်ခုလုံးမရရင် t=22.5s, t=30s မှာ ၂ ကြိမ်ပဲ

// 🥉 Crazybossy (Backup 2) - နောက်ဆုံး fallback
const CRAZY_START_MS = 30 * 1000;       // စတင်ပြီး ၃၀ စက္ကန့်ကျော်မှ စ poll မည်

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

// 📅 အနီးဆုံး အတိတ်ဖွင့်ရက် (Last Business/Trading Day) ကို ရှာပေးမည့် Function
async function getLastBusinessDay() {
  let date = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Yangon" }));
  date.setDate(date.getDate() - 1); // မနေ့က စတင်စစ်မည်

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
    const dayOfWeek = date.getDay(); // 0 = Sun, 6 = Sat
    const dateStr = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });

    const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
    const isHoliday = holidays.includes(dateStr);

    if (!isWeekend && !isHoliday) {
      return dateStr; // ဖွင့်ရက်စွဲ ရပြီဆိုပါက Return ပြန်မည်
    }

    date.setDate(date.getDate() - 1); // စနေ/တနင်္ဂနွေ သို့မဟုတ် ပိတ်ရက်ဖြစ်ပါက ၁ ရက် ထပ်ဆုတ်မည်
  }
}

// 📌 Morning Archive Task - ပိတ်ရက်စစ်ဆေးခြင်း (Holiday/Weekend check) ထည့်သွင်းထားသည်
async function morningArchiveTask() {
  console.log("Running Morning Archive Task (Direct Firebase Archive)...");

  // 🛑 ဒီနေ့ဟာ ပိတ်ရက် သို့မဟုတ် စနေ၊တနင်္ဂနွေ ဖြစ်နေရင် Archive task ကို ကျော်သွားမည်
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

      // 🚀 Cloudflare Worker ကို morning session / clear လုပ်ရန် ချက်ချင်း လှမ်းနိုးမည်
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

// 🎯 Target Time အတိအကျကို တွက်ထုတ်မည့် Helper Function (Asia/Yangon အချိန်အရ)
function getTargetDateTime(sectionName) {
  const now = new Date();
  const yangonDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' }); // YYYY-MM-DD
  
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

// ─────────────────────────────────────────────────────────────
// 🧩 Live data sources (primary → setlive → crazybossy)
// ─────────────────────────────────────────────────────────────

// Session တစ်ခုချင်းစီအတွက် source တစ်ခုချင်းစီက သုံးမယ့် တန်ဖိုးများ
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

// "04:30 PM" / "4:30 PM" / "4:30pm" → "4:30 PM" (ရှေ့ ၀ ဖြတ်၊ စာလုံးကြီး၊ space တစ်ခုတည်း)
const normTime = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/(\d)(AM|PM)$/, "$1 $2")
    .replace(/^0(\d:)/, "$1");

const SETLIVE_TIME_RE = /^\d{1,2}:\d{2}\s*[AP]M$/i;

// twod ကို ဂဏန်း ၁-၂ လုံးဖြစ်မှ ၂ လုံးအဖြစ် pad လုပ် (အလွတ်ကို "00" မဖြစ်စေရန်)
const toTwod = (s) => {
  const t = cleanText(s);
  return /^\d{1,2}$/.test(t) ? t.padStart(2, "0") : "";
};

// 2D = SET ရဲ့ ဒသမနောက်ဆုံးလုံး + Value ရဲ့ ကိန်းပြည့်အပိုင်း နောက်ဆုံးလုံး
// ဥပမာ SET 1,441.49 + Value 41,474.32 → "9" + "4" = "94"
function calcTwod(set, val) {
  const setDecimal = numKey(set).split(".")[1];
  const valInteger = numKey(val).split(".")[0];
  if (!setDecimal || !valInteger) return null;
  const a = setDecimal.slice(-1);
  const b = valInteger.slice(-1);
  if (!/^\d$/.test(a) || !/^\d$/.test(b)) return null;
  return a + b;
}

// ✅ Source တစ်ခုက ပေးတဲ့ data မှန်/မမှန် စစ်ခြင်း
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
    return !crossCheck; // crossCheck ဖွင့်ထားရင် ပယ်မည်၊ မဖွင့်ရင် သတိပေးရုံသာ
  }
  return true;
}

// 🥇 Primary: api.thaistock2d.com/live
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

// 🥈 Setlive (Backup 1): setlive.myanmarnode.com/en/2d (HTML scraping)
//
// Layout အသစ် (card): row တစ်ခုချင်းစီက
//   <div role="button">
//     <span>04:30 PM</span>                       ← အချိန် ("HH:MM AM/PM" ပုံစံ)
//     <span>SET: <strong>1,441.49</strong></span>
//     <span>Value: <strong>41,474.32</strong></span>
//     <span title="Published at">16:30:02</span>   ← ထုတ်ပြန်ချိန် (အချိန်ကိုက်ရန် မသုံးရ)
//     <span>2D</span><strong>94</strong>
//   </div>
// အချိန်စာသားကို normalize ("04:30 PM" == "4:30 PM") လုပ်ပြီး ကိုက်မည်။
function parseSetLiveCards($, headingText, diag) {
  const want = normTime(headingText);
  const timeSpans = $("span")
    .toArray()
    .filter((sp) => {
      const $sp = $(sp);
      if ($sp.children().length) return false; // အထဲမှာ element မရှိတဲ့ span (leaf) သာ
      const t = $sp.text().trim();
      return SETLIVE_TIME_RE.test(t) && normTime(t) === want;
    });

  diag.candidates = timeSpans.length;

  for (const sp of timeSpans) {
    // အနီးဆုံး ancestor ထဲက SET:/Value: + strong ≥ 3 ပါတဲ့ row container ကိုယူ
    const row = $(sp)
      .parents()
      .toArray()
      .find((p) => {
        const $p = $(p);
        const txt = $p.text();
        return $p.find("strong").length >= 3 && /SET:/.test(txt) && /Value:/.test(txt);
      });
    if (!row) continue;
    const $row = $(row);

    const strongAfter = (label) =>
      $row
        .find("span")
        .filter((_, el) => $(el).text().trim().startsWith(label))
        .first()
        .find("strong")
        .first()
        .text();

    const set = cleanText(strongAfter("SET:"));
    const val = cleanText(strongAfter("Value:"));

    // 2D: "2D" label span နောက်က strong၊ မရရင် row ထဲက ဂဏန်း ၂ လုံး strong ရဲ့ နောက်ဆုံးတစ်ခု
    let twodRaw = $row
      .find("span")
      .filter((_, el) => $(el).children().length === 0 && $(el).text().trim() === "2D")
      .first()
      .nextAll("strong")
      .first()
      .text();
    if (!toTwod(twodRaw)) {
      const twoDigit = $row
        .find("strong")
        .toArray()
        .map((e) => $(e).text().trim())
        .filter((x) => /^\d{2}$/.test(x));
      twodRaw = twoDigit.length ? twoDigit[twoDigit.length - 1] : "";
    }
    const twod = toTwod(twodRaw);

    const pubMatch = $row.find('[title="Published at"]').text().match(/\d{2}:\d{2}:\d{2}/);
    const publishedAt = pubMatch ? pubMatch[0] : null;

    if (set && val && twod) {
      diag.mode = "cards";
      return { set, val, twod, publishedAt };
    }
    diag.reason = `row found but incomplete (set="${set}" val="${val}" twod="${twodRaw}")`;
  }
  return null;
}

// Layout အဟောင်း (h2 heading + table row) - fallback အဖြစ် ထားရှိ
function rowsAfterHeading($, $h2) {
  let $node = $h2;
  for (let depth = 0; depth < 4; depth++) {
    const $siblings = $node.nextUntil("h2");
    const $rows = $siblings.find("tr").add($siblings.filter("tr"));
    if ($rows.length) return $rows;
    $node = $node.parent();
    if (!$node.length) break;
  }
  return $();
}

function parseSetLiveLegacy($, headingText, openTime, diag) {
  const $h2 = $("h2")
    .filter((_, el) => $(el).text().replace(/\s+/g, " ").includes(headingText))
    .first();
  if (!$h2.length) return null;

  const $rows = rowsAfterHeading($, $h2);
  let found = null;

  $rows.each((_, tr) => {
    const $tds = $(tr).find("td");
    if ($tds.length < 4) return;

    const $first = $tds.eq(0);
    const timeMatches = $first
      .find("span")
      .toArray()
      .some((sp) => $(sp).text().trim() === openTime);
    const hasBadge = $first.text().includes("2D Result");
    if (!timeMatches || !hasBadge) return;

    const set = cleanText($tds.eq(1).text());
    const val = cleanText($tds.eq(2).text());
    const twod = toTwod($tds.eq(3).text());
    if (set && val && twod) {
      found = { set, val, twod, publishedAt: null };
      diag.mode = "legacy";
    }
    return false; // ပထမဆုံးတွေ့တာနဲ့ ရပ်မည်
  });

  return found;
}

function parseSetLiveHtml(html, headingText, openTime, diag = {}) {
  const $ = cheerio.load(html);
  const viaCards = parseSetLiveCards($, headingText, diag);
  if (viaCards) return viaCards;
  const viaLegacy = parseSetLiveLegacy($, headingText, openTime, diag);
  if (viaLegacy) return viaLegacy;
  if (!diag.reason) {
    diag.reason = diag.candidates
      ? "time span found but no row container with SET/Value/2D"
      : `no row with time "${normTime(headingText)}" found`;
  }
  return null;
}

async function fetchFromSetLive(ctx) {
  const res = await axios.get(SETLIVE_URL, {
    timeout: 5000,
    responseType: "text",
    headers: { "User-Agent": "Mozilla/5.0", "Cache-Control": "no-cache" }
  });

  const html = typeof res.data === "string" ? res.data : String(res.data ?? "");
  const diag = {};
  const d = parseSetLiveHtml(html, ctx.headingText, ctx.openTime, diag);

  ctx.slAttempt = (ctx.slAttempt || 0) + 1;
  const t = ctx.elapsed ? (ctx.elapsed() / 1000).toFixed(1) : "?";
  const want = normTime(ctx.headingText);
  const timeInHtml = new RegExp("0?" + want.replace(/\s+/g, "\\s*"), "i").test(html);

  if (!d) {
    console.log(
      `[SetLive] #${ctx.slAttempt} t=${t}s HTTP ${res.status}, html ${html.length} bytes, ` +
      `"${want}" in raw html: ${timeInHtml}, candidates: ${diag.candidates || 0} → not parsed (${diag.reason})`
    );
    if (!ctx.slHtmlLogged) {
      ctx.slHtmlLogged = true;
      console.log("[SetLive] HTML head (debug):", html.slice(0, 400).replace(/\s+/g, " "));
    }
    return null;
  }

  console.log(
    `[SetLive] #${ctx.slAttempt} t=${t}s HTTP ${res.status}, parsed via ${diag.mode}: ` +
    `set=${d.set} val=${d.val} twod=${d.twod} publishedAt=${d.publishedAt || "n/a"}`
  );

  // ဒီ page မှာ ရက်စွဲမပါလို့ မနေ့က data ကို ဒီနေ့ဟု မှားမယူအောင် စစ်မည်
  if (ctx.prev && numKey(ctx.prev.set) === numKey(d.set) && numKey(ctx.prev.val) === numKey(d.val)) {
    if (!ctx.staleLogged) {
      ctx.staleLogged = true;
      console.log("[SetLive] Result is identical to the previous business day. Treating as stale.");
    }
    return null;
  }
  return d;
}

// 🥉 Crazybossy (Backup 2): မူလ API - dateStr + isReference
async function fetchFromCrazyBossy(ctx) {
  const res = await axios.get(ctx.crazyUrl, { timeout: 5000 });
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

// ✅ Source များကို အစီအစဉ်အတိုင်း စစ်မည်
//
// Flow (t = polling စတင်ချိန်):
//  - Primary: စတင်ချိန်ကစပြီး ၁ စက္ကန့်တစ်ခါ poll (data ရတာနဲ့ ရပ်)
//  - Setlive အဆင့် (က): primary ရရ မရရ ချက်ချင်းစစ်၊ ၅ စက္ကန့်တစ်ခါ retry၊ ၁၅ စက္ကန့်အထိ
//      (primary ရပြီးသားဆိုရင် primary ရတဲ့အချိန်ကနေ ၁၅ စက္ကန့်၊ မရသေးရင် t=15s အထိ)
//      * setlive ရရင် primary နဲ့ တိုက်၊ တူရင် primary ယူ၊ မတူရင် setlive ကို အတည်ယူ
//      * primary မရသေးဘဲ setlive ပဲ ရရင် setlive ယူ
//      * ၁၅ စက္ကန့်ပြည့်လို့ setlive မရဘဲ primary ရှိရင် primary ကိုပဲ ယူ
//  - Setlive အဆင့် (ခ): ၁၅s ကျော်တဲ့အထိ primary ရော setlive ပါ မရသေးရင် t=22.5s, t=30s မှာ ၂ ကြိမ်ပဲ
//  - Crazybossy: အထက်ပါအားလုံးမရရင် t=30s ကျော်မှ စ poll
async function fetchBestResult(ctx) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  ctx.elapsed = elapsed; // setlive log တွေမှာ t=... ပြရန်
  const warned = new Set();
  const state = { done: false, primary: null, primaryAt: null };
  const tStr = () => `t=${(elapsed() / 1000).toFixed(1)}s`;

  const finish = (r) => {
    state.done = true;
    return r;
  };

  // 🥇 Primary ကို နောက်ကွယ်မှာ ဆက်တိုက် poll
  (async () => {
    while (!state.done && elapsed() < MAX_WAIT_MS) {
      try {
        const d = await fetchFromThaiStock(ctx);
        if (!state.done && d && validateResult("primary", d, true, warned)) {
          state.primary = { ...d, source: "primary" };
          state.primaryAt = Date.now();
          console.log(`[Primary] Data received at ${tStr()}:`, d);
          return;
        }
      } catch (err) {
        console.error("[Polling Error] primary:", err.message);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  })();

  // 🥈 Setlive scrape တစ်ကြိမ်
  const trySetlive = async () => {
    try {
      const d = await fetchFromSetLive(ctx);
      if (d) {
        if (validateResult("setlive", d, true, warned)) {
          return { ...d, source: "setlive" };
        }
        console.log(`[SetLive] Parsed row rejected by validation: set=${d.set} val=${d.val} twod=${d.twod}`);
      }
    } catch (err) {
      console.error("[Polling Error] setlive:", err.message);
    }
    return null;
  };

  // Setlive data ကို primary နဲ့ တိုက်ပြီး ဆုံးဖြတ်
  const decideWithSetlive = (sl) => {
    if (!state.primary) {
      console.log(`[Decide] ${tStr()} Primary not available yet. Using setlive data.`);
      return sl;
    }
    if (state.primary.twod === sl.twod) {
      console.log(`[Decide] ${tStr()} Primary and setlive match (${sl.twod}). Using primary.`);
      return state.primary;
    }
    console.warn(`[Decide] ${tStr()} Mismatch! primary=${state.primary.twod} setlive=${sl.twod}. Setlive is treated as authoritative.`);
    return sl;
  };

  // primary ရလာတာ သို့မဟုတ် သတ်မှတ်ချိန်ရောက်တာကို စောင့်
  const waitUntil = async (ms) => {
    while (!state.primary && elapsed() < ms) {
      await sleep(250);
    }
  };

  // ── အဆင့် (က): setlive ကို ၅ စက္ကန့်တစ်ခါ retry၊ ၁၅ စက္ကန့်အထိ ──
  while (true) {
    const sl = await trySetlive();
    if (sl) return finish(decideWithSetlive(sl));

    const deadline = state.primaryAt
      ? state.primaryAt + SETLIVE_WINDOW_MS
      : startedAt + SETLIVE_WINDOW_MS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(SETLIVE_RETRY_MS, remaining));
  }

  // Primary ရပြီးသား၊ setlive ၁၅ စက္ကန့်အတွင်း မရဘူး → primary ကိုပဲ ယူ
  if (state.primary) {
    console.log(`[Decide] ${tStr()} Setlive not available within window. Using primary.`);
    return finish(state.primary);
  }

  // ── အဆင့် (ခ): primary ရော setlive ပါ မရသေး → t=22.5s, t=30s မှာ setlive ၂ ကြိမ်ပဲ ──
  for (const atMs of SETLIVE_EXTRA_AT_MS) {
    await waitUntil(atMs);
    if (state.primary) {
      console.log(`[Decide] ${tStr()} Primary arrived during setlive retry phase. Using primary.`);
      return finish(state.primary);
    }
    console.log(`[SetLive] Extra attempt at ${tStr()}.`);
    const sl = await trySetlive();
    if (sl) return finish(decideWithSetlive(sl));
  }

  // ── Crazybossy (Backup 2): နောက်ဆုံး fallback ──
  await waitUntil(CRAZY_START_MS);
  if (state.primary) return finish(state.primary);

  console.log(`[Fallback] ${tStr()} Starting crazybossy polling.`);
  while (!state.done && elapsed() < MAX_WAIT_MS) {
    if (state.primary) return finish(state.primary);
    try {
      const d = await fetchFromCrazyBossy(ctx);
      if (d && validateResult("crazybossy", d, false, warned)) {
        return finish({ ...d, source: "crazybossy" });
      }
    } catch (err) {
      console.error("[Polling Error] crazybossy:", err.message);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return finish(null);
}

// မနေ့ (နောက်ဆုံးဖွင့်ရက်) ရဲ့ section data ကို Firebase history မှ ယူခြင်း (stale စစ်ရန်)
async function getPreviousSectionData(sectionKey) {
  try {
    const lastDay = await getLastBusinessDay();
    const snap = await db.collection("history").doc(lastDay).get();
    if (!snap.exists) return null;
    return snap.data()[sectionKey] || null;
  } catch (err) {
    console.error("Error reading previous section data:", err.message);
    return null;
  }
}

// 🚀 Noon နှင့် Evening Data များကို source ၃ ခုမှ ယူ၍ Firebase သို့ သိမ်းမည့် Function
// return: true = အောင်မြင်, false = data မရ/သိမ်းမရ
async function fetchAndSaveLive(apiUrl, sectionKey, sectionName) {
  console.log(`Checking holiday/weekend status for live fetch task (${sectionName})...`);
  if (await isHolidayOrWeekend()) {
    console.log("Today is a weekend or holiday. Skipping live fetch task.");
    return true;
  }

  const prev = await getPreviousSectionData(sectionKey);

  const targetTimeMs = getTargetDateTime(sectionName);
  const nowMs = Date.now();
  const delayMs = targetTimeMs - nowMs;

  console.log(`Target Time for ${sectionName} is set to timestamp: ${targetTimeMs}`);

  // 🕒 သတ်မှတ်ချိန် မရောက်သေးရင် API လုံးဝမခေါ်ဘဲ ငြိမ်စောင့်မည်
  if (delayMs > 0) {
    console.log(`[Silent Wait] Script started early. Waiting for ${(delayMs / 1000).toFixed(1)} seconds until exact target time...`);
    await sleep(delayMs);
  } else {
    console.log(`[Warning] Target time already passed or reached by ${(Math.abs(delayMs) / 1000).toFixed(1)}s. Executing immediately.`);
  }

  // 📅 ဒီနေ့ရက်စွဲကို Asia/Yangon အချိန်ဇုန်အရ ယူခြင်း (ဥပမာ - "2026-11-13")
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });
  const cfg = getSessionConfig(sectionName);

  const ctx = {
    todayStr,
    sectionKey,
    headingText: cfg.headingText,
    openTime: cfg.openTime,
    crazyUrl: apiUrl,
    crazyDateStr: `${todayStr} ${cfg.crazyTime}`,
    prev,
    staleLogged: false
  };

  console.log(`[Polling Started] ${sectionName}: primary (open_time ${ctx.openTime}) + setlive scrape (5s retry up to 15s), crazybossy after ${CRAZY_START_MS / 1000}s. Max wait ${MAX_WAIT_MS / 60000} min.`);

  const result = await fetchBestResult(ctx);

  if (!result) {
    console.error(`[FAILED] No valid data for ${sectionName} from any source within ${MAX_WAIT_MS / 60000} minutes. Skipping Firebase save and Worker trigger.`);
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

module.exports = { calcTwod, validateResult, parseThaiStock, parseSetLiveHtml, getSessionConfig, normTime };
