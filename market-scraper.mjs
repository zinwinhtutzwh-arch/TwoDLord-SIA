import * as cheerio from "cheerio";
import crypto from "node:crypto";

const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_NAMESPACE_ID = process.env.CF_NAMESPACE_ID;
const CF_API_TOKEN = process.env.CF_API_TOKEN;
const MODE = process.env.MODE || "update"; // "reset", "update", "3d" or "info"
const SHEET_DOGET_URL = process.env.SHEET_DOGET_URL || "";
const FORCE_UPDATE = process.env.FORCE_UPDATE === "true";

// Run တစ်ခုကို ~3 မိနစ်ဝန်းကျင် စောင့်ရန် (15s × 11 waits = 165s + fetch time)
const TWO_D_MAX_ATTEMPTS = Number(process.env.TWO_D_MAX_ATTEMPTS || 12);
const TWO_D_RETRY_DELAY_MS = 15000;

const KV_BASE_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_NAMESPACE_ID}/values`;

// --- Cloudflare KV Helpers ---
async function kvGet(key) {
  const res = await fetch(`${KV_BASE_URL}/${key}`, {
    headers: { Authorization: `Bearer ${CF_API_TOKEN}` },
  });
  if (!res.ok) return null;
  return await res.text();
}

async function kvPut(key, value, { expirationTtl } = {}) {
  const qs = expirationTtl ? `?expiration_ttl=${expirationTtl}` : "";
  const res = await fetch(`${KV_BASE_URL}/${key}${qs}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${CF_API_TOKEN}`,
      "Content-Type": "text/plain",
    },
    body: typeof value === "string" ? value : JSON.stringify(value),
  });
  if (!res.ok) throw new Error(`KV Put failed for ${key}: ${await res.text()}`);
}

// --- Date & Holiday Helpers ---
function getMyanmarDate() {
  const now = new Date();
  const mmTime = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  return mmTime.toISOString().split("T")[0];
}

function getMyanmarTotalMinutes() {
  const now = new Date();
  const mmTime = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  return mmTime.getUTCHours() * 60 + mmTime.getUTCMinutes();
}

function parseDrawDateToISO(text) {
  const cleaned = text.replace(/Next draw\s*(?:·|·|·|\u00B7)?\s*/i, "").trim();
  const parsed = new Date(`${cleaned} 12:00:00 UTC`);
  if (isNaN(parsed.getTime())) return null;
  return parsed.toISOString().split("T")[0];
}

async function isHolidayOrWeekend() {
  const now = new Date();
  const mmTime = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  const dayOfWeek = mmTime.getUTCDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return true;

  try {
    const res = await fetch("https://api.lucky2d.com/api/holiday/GetHolidayList");
    const holidays = await res.json();
    const todayStr = getMyanmarDate();
    if (Array.isArray(holidays)) {
      return holidays.some((h) => h.date && h.date.startsWith(todayStr));
    }
  } catch (e) {
    console.error("Holiday API Error:", e.message);
  }
  return false;
}

// --- 1. Reset 2D Data (6:30 AM) ---
async function reset2DData() {
  console.log("Running 2D Reset...");
  const existingRaw = await kvGet("ALL_MARKET_DATA");
  const existingData = existingRaw ? JSON.parse(existingRaw) : {};

  existingData.updated_at = new Date().toISOString();
  existingData.modern_internet = {
    "09:30_AM": { modern: null, internet: null },
    "02:00_PM": { modern: null, internet: null },
  };

  await kvPut("ALL_MARKET_DATA", JSON.stringify(existingData));
  console.log("2D Data Reset Complete.");
}

// --- 2. Fetch 2D Data with Retry (~3 min max per run) ---
async function fetch2DData(isAfternoon) {
  const maxAttempts = TWO_D_MAX_ATTEMPTS;
  let modernInternetRaw = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch("https://setlive.myanmarnode.com/en/2d", {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      });
      const html = await res.text();
      const $ = cheerio.load(html);

      modernInternetRaw = [];
      $('section[aria-labelledby="modern-internet-heading"] strong').each((_, el) => {
        const val = $(el).text().trim();
        if (val) modernInternetRaw.push(val);
      });

      const isReady = !isAfternoon
        ? modernInternetRaw.length >= 2 && modernInternetRaw[0] !== "--" && modernInternetRaw[1] !== "--"
        : modernInternetRaw.length >= 4 && !modernInternetRaw.includes("--");

      if (isReady) {
        console.log(`2D Data fetched successfully on attempt ${attempt}:`, modernInternetRaw);
        break;
      }

      console.log(
        `Attempt ${attempt}/${maxAttempts}: 2D data not ready yet (${modernInternetRaw.join(", ")}). Waiting ${TWO_D_RETRY_DELAY_MS / 1000}s...`
      );
    } catch (e) {
      console.error(`Attempt ${attempt} error:`, e.message);
    }

    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, TWO_D_RETRY_DELAY_MS));
    }
  }

  return {
    "09:30_AM": {
      modern: modernInternetRaw[0] && modernInternetRaw[0] !== "--" ? modernInternetRaw[0] : null,
      internet: modernInternetRaw[1] && modernInternetRaw[1] !== "--" ? modernInternetRaw[1] : null,
    },
    "02:00_PM": {
      modern: modernInternetRaw[2] && modernInternetRaw[2] !== "--" ? modernInternetRaw[2] : null,
      internet: modernInternetRaw[3] && modernInternetRaw[3] !== "--" ? modernInternetRaw[3] : null,
    },
  };
}

// --- 3. Fetch Currency Rate ---
async function fetchCurrencyData() {
  try {
    const res = await fetch("https://setlive.myanmarnode.com/en/market-prices/currencies", {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const html = await res.text();
    const $ = cheerio.load(html);

    const usdRates = [];
    $('a[href="/en/market-prices/currencies/usd"] p.text-base.font-bold').each((_, el) => {
      const val = $(el).text().trim();
      if (val) usdRates.push(val);
    });

    console.log("Currency fetched:", usdRates);
    return {
      buy: usdRates[0] || null,
      sell: usdRates[1] || null,
    };
  } catch (e) {
    console.error("Currency fetch error:", e.message);
    return null;
  }
}

// --- 4. 3D Check (MODE=3d) — တစ်ကြိမ်ပဲ စစ်၊ စောင့်ခြင်း (sleep) မရှိ ---
async function update3DOnce() {
  const todayStr = getMyanmarDate();
  const nextDrawDate = await kvGet("NEXT_3D_DRAW_DATE");
  const existingRaw = await kvGet("ALL_MARKET_DATA");
  const existingData = existingRaw ? JSON.parse(existingRaw) : {};

  const expectedDrawRaw = existingData.three_d?.next_new_day || nextDrawDate || null;
  const expectedDrawISO = expectedDrawRaw ? parseDrawDateToISO(expectedDrawRaw) : null;

  if (!FORCE_UPDATE && expectedDrawISO && expectedDrawISO !== todayStr) {
    console.log(`Skipping 3D: Today (${todayStr}) is not draw day (${expectedDrawISO}).`);
    return;
  }

  try {
    const res = await fetch("https://setlive.myanmarnode.com/en/3d", {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const html = await res.text();
    const $ = cheerio.load(html);

    const rawLatest = $("p.mt-2.font-mono.text-7xl.leading-none.font-black.tracking-normal.text-ink")
      .first()
      .text()
      .trim();
    const latest3D = /^\d{3}$/.test(rawLatest) ? rawLatest : null;

    const heroDateText = $("div.mt-3.flex.items-center.justify-center.gap-2.text-xs.text-ink-muted span")
      .filter((_, el) => {
        const txt = $(el).text().trim();
        return Boolean(txt) && txt !== "·";
      })
      .first()
      .text()
      .trim() || null;
    const heroDateISO = heroDateText ? parseDrawDateToISO(heroDateText) : null;

    const history3D = [];
    $('a[href^="/en/3d/20"]').each((_, el) => {
      const href = $(el).attr("href") || "";
      const isoDate = href.replace("/en/3d/", "").trim();
      const date = $(el).find("p.text-sm.font-bold").text().trim();
      const prize1st = $(el).find("p.font-mono.text-xs").text().trim().replace("1st Prize ", "");
      const threeD = $(el).find("span.font-mono.text-lg").text().trim();
      history3D.push({ isoDate, date, prize1st, threeD });
    });

    const match = html.match(/Next draw\s*·\s*([A-Za-z]+\s+\d{1,2},\s+\d{4})/);
    const cleanNextDraw = match && match[1] ? match[1].trim() : null;
    const nextDrawISO = cleanNextDraw ? parseDrawDateToISO(cleanNextDraw) : null;

    if (!nextDrawDate && nextDrawISO) {
      await kvPut("NEXT_3D_DRAW_DATE", nextDrawISO);
    }

    const isInitialEmpty = !existingData.three_d || !existingData.three_d.next_new_day;
    const isDateMatched = Boolean(expectedDrawISO && heroDateISO && heroDateISO === expectedDrawISO);
    const hasValidLatest = Boolean(latest3D);

    if (hasValidLatest && (FORCE_UPDATE || isInitialEmpty || isDateMatched)) {
      console.log(`3D Data confirmed: latest=${latest3D}, heroDate=${heroDateText}. Saving to KV.`);

      existingData.updated_at = new Date().toISOString();
      existingData.three_d = {
        next_new_day: cleanNextDraw,
        latest: latest3D,
        history: history3D,
      };
      await kvPut("ALL_MARKET_DATA", JSON.stringify(existingData));

      if (nextDrawISO && nextDrawISO !== todayStr) {
        await kvPut("NEXT_3D_DRAW_DATE", nextDrawISO);
      }
      console.log("3D saved to Cloudflare KV successfully!");
      return;
    }

    console.log(
      `3D not confirmed yet (latest=${latest3D || "N/A"}, heroDate=${heroDateText || "N/A"}, expected=${expectedDrawRaw || "N/A"}). Keeping old data.`
    );
  } catch (e) {
    console.error("3D check error:", e.message);
    process.exitCode = 1;
  }
}

// --- Market Info (SIA MARKET ANALYSIS card) ---
const MARKET_INFO_KEY = "market_info_html";
const MARKET_INFO_META_KEY = "market_info_meta";
const MARKET_INFO_TTL = 7 * 24 * 60 * 60;
const MARKET_INFO_MAX_RETRIES = 3;
const MARKET_INFO_RETRY_DELAY_MS = 10 * 1000;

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

function extractCardDate(html) {
  // ISO date (e.g. 2026-12-29)
  const isoMatch = html.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  // Readable date (e.g. Dec 29, 2026)
  const text = cheerio.load(html).text().replace(/\s+/g, " ").trim();
  const namedMatch = text.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+20\d{2}\b/i
  );
  if (namedMatch) {
    const parsed = new Date(`${namedMatch[0]} 12:00:00 UTC`);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().split("T")[0];
    return namedMatch[0];
  }
  return null;
}

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function extractCardHtml(raw) {
  let src = String(raw ?? "");
  try {
    const parsed = JSON.parse(src);
    if (parsed && typeof parsed === "object") {
      if (parsed.status && parsed.status !== "success") return null;
      src = parsed.html ?? parsed.card ?? parsed.data ?? src;
    }
  } catch {
    // raw response သို့မဟုတ် userHtml sandbox payload
  }

  let html = unescapeDeep(typeof src === "string" ? src : JSON.stringify(src));

  const startIdx = html.indexOf('"userHtml"');
  if (startIdx !== -1) {
    const after = html.slice(startIdx + '"userHtml"'.length);
    const endIdx = after.indexOf('"ncc"');
    html = (endIdx !== -1 ? after.slice(0, endIdx) : after)
      .replace(/^\s*:\s*"?/, "")
      .replace(/"?\s*,?\s*$/, "");
  }

  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const first = html.indexOf("<");
  const last = html.lastIndexOf(">");
  if (first === -1 || last <= first) return null;
  html = html.slice(first, last + 1).trim();

  if (!/SIA MARKET ANALYSIS/i.test(html)) return null;
  if (html.length > 200000) return null;
  return html;
}

async function updateMarketInfo() {
  if (!SHEET_DOGET_URL) throw new Error("Missing SHEET_DOGET_URL environment variable");

  const metaRaw = await kvGet(MARKET_INFO_META_KEY);
  let prevMeta = null;
  if (metaRaw) {
    try {
      prevMeta = JSON.parse(metaRaw);
    } catch {
      prevMeta = null;
    }
  }

  const totalAttempts = MARKET_INFO_MAX_RETRIES + 1;
  let lastRawStart = "";

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    try {
      const res = await fetch(SHEET_DOGET_URL, { redirect: "follow", signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`Sheet fetch failed: HTTP ${res.status}`);

      const raw = await res.text();
      const html = extractCardHtml(raw);

      if (html) {
        const cardDate = extractCardDate(html) || getMyanmarDate();
        const hash = sha256(html);

        const isSameDate = prevMeta?.date && prevMeta.date === cardDate;
        const isSameHash = prevMeta?.hash && prevMeta.hash === hash;

        if (!FORCE_UPDATE && isSameDate && isSameHash) {
          console.log(`market_info_html unchanged for date=${cardDate}. Skipping KV write.`);
          return;
        }

        await kvPut(MARKET_INFO_KEY, html, { expirationTtl: MARKET_INFO_TTL });
        await kvPut(
          MARKET_INFO_META_KEY,
          JSON.stringify({ date: cardDate, hash, updated_at: new Date().toISOString() }),
          { expirationTtl: MARKET_INFO_TTL }
        );
        console.log(
          `market_info_html saved to KV (date=${cardDate}, ${html.length} chars, TTL ${MARKET_INFO_TTL}s) on attempt ${attempt}/${totalAttempts}.`
        );
        return;
      }

      lastRawStart = raw.slice(0, 300).replace(/\s+/g, " ");
      console.error(`Attempt ${attempt}/${totalAttempts}: SIA card not found / invalid.`);
    } catch (e) {
      console.error(`Attempt ${attempt}/${totalAttempts} error: ${e.message}`);
    }

    if (attempt < totalAttempts) {
      console.log(`Retrying in ${MARKET_INFO_RETRY_DELAY_MS / 1000}s...`);
      await new Promise((r) => setTimeout(r, MARKET_INFO_RETRY_DELAY_MS));
    }
  }

  console.error(`All ${totalAttempts} attempts failed. Keeping old market_info_html.`);
  if (lastRawStart) console.error("Last raw response start:", lastRawStart);
  process.exitCode = 1;
}

// --- Master Execution ---
async function main() {
  if (MODE === "info") {
    await updateMarketInfo();
    return;
  }

  if (MODE === "reset") {
    await reset2DData();
    return;
  }

  if (MODE === "3d") {
    await update3DOnce();
    return;
  }

  if (!FORCE_UPDATE && (await isHolidayOrWeekend())) {
    console.log("Skipping 2D: Weekend or Public Holiday.");
    return;
  }

  const existingRaw = await kvGet("ALL_MARKET_DATA");
  const existingData = existingRaw ? JSON.parse(existingRaw) : {};
  const old2D = existingData.modern_internet || {
    "09:30_AM": { modern: null, internet: null },
    "02:00_PM": { modern: null, internet: null },
  };

  const isAfternoon = getMyanmarTotalMinutes() >= 13 * 60 + 55;
  const morningDone = Boolean(old2D["09:30_AM"]?.modern && old2D["09:30_AM"]?.internet);
  const afternoonDone = Boolean(old2D["02:00_PM"]?.modern && old2D["02:00_PM"]?.internet);
  const skip2D = !FORCE_UPDATE && ((!isAfternoon && morningDone) || (isAfternoon && afternoonDone));

  if (skip2D) {
    console.log(`2D data for ${isAfternoon ? "02:00_PM" : "09:30_AM"} already exists in KV. Skipping 2D scrape.`);
  } else {
    console.log(`Fetching 2D data for ${isAfternoon ? "02:00_PM" : "09:30_AM"}...`);
  }

  const [twoDResult, currencyResult] = await Promise.all([
    skip2D ? Promise.resolve(null) : fetch2DData(isAfternoon),
    fetchCurrencyData(),
  ]);

  const latestRaw = await kvGet("ALL_MARKET_DATA");
  const latestData = latestRaw ? JSON.parse(latestRaw) : existingData;
  const latest2D = latestData.modern_internet || {
    "09:30_AM": { modern: null, internet: null },
    "02:00_PM": { modern: null, internet: null },
  };

  let changed = false;

  if (twoDResult) {
    const merged2D = {
      "09:30_AM": {
        modern: twoDResult["09:30_AM"].modern || latest2D["09:30_AM"]?.modern || null,
        internet: twoDResult["09:30_AM"].internet || latest2D["09:30_AM"]?.internet || null,
      },
      "02:00_PM": {
        modern: twoDResult["02:00_PM"].modern || latest2D["02:00_PM"]?.modern || null,
        internet: twoDResult["02:00_PM"].internet || latest2D["02:00_PM"]?.internet || null,
      },
    };
    if (JSON.stringify(merged2D) !== JSON.stringify(latest2D)) {
      latestData.modern_internet = merged2D;
      changed = true;
    }
  }

  if (currencyResult && (currencyResult.buy || currencyResult.sell)) {
    const prevUsd = latestData.usd || {};
    if (prevUsd.buy !== currencyResult.buy || prevUsd.sell !== currencyResult.sell) {
      latestData.usd = currencyResult;
      changed = true;
    }
  }

  if (changed || !latestRaw) {
    latestData.updated_at = new Date().toISOString();
    await kvPut("ALL_MARKET_DATA", JSON.stringify(latestData));
    console.log("All data saved to Cloudflare KV successfully!");
  } else {
    console.log("No new 2D or currency changes. Skipping KV write.");
  }
}

main();
