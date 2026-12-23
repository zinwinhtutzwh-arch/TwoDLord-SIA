// Selection.js — ESM ready-to-paste module
// Pass A (6/1), Pass B (2-7), Pass C (2-3-4 2-digit pairs), Rule 1-4, dedupe & reverse-pair selection

function parseDigits(raw = "") {
  return (String(raw).match(/\d/g) || []).map(Number);
}

export function extractMarketMarkers(html = "") {
  const clean = String(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ");

  const grab = (pattern) => {
    const m = clean.match(pattern);
    return m ? parseDigits(m[1]) : [];
  };

  const secondaryOne = grab(
    /Secondary\s+Set-Index\s+One\s+Change\s*:\s*([0-9\-\/\s]+)/i
  );
  const primaryOne = grab(
    /(?<!Secondary\s+)Set-Index\s+One\s+Change\s*:\s*([0-9\-\/\s]+)/i
  );
  const topSet = grab(/Set\s+Top(?:\s*\([^)]*\))?\s*:\s*([0-9\-\/\s]+)/i);
  const brakeSet = grab(/SetIndex\s+Brake\s*:\s*([0-9\-\/\s]+)/i);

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

export function runPass({
  passName,
  baseDigits,
  crossA,
  crossB,
  topSet,
  brakeSet,
  isTopBase = false,
}) {
  const hits = [];

  if (isTopBase) {
    for (const [x, y] of makePairs2Digit(baseDigits)) {
      if (brakeSet.has(mod10Sum(x, y))) {
        hits.push(`${x}${y}`);
      }
    }
  } else if (baseDigits.length >= 2) {
    const [x, y] = baseDigits;
    if (brakeSet.has(mod10Sum(x, y))) {
      hits.push(`${x}${y}`);
    }
  }

  const crossCheck = (otherDigits) => {
    for (const b of baseDigits) {
      for (const o of otherDigits) {
        if (brakeSet.has(mod10Sum(b, o))) {
          hits.push(`${b}${o}`);
        }
      }
    }
  };

  crossCheck(crossA);
  crossCheck(crossB);

  return hits.map((pair) => ({
    pass: passName,
    pair: applyRule4Reorder(pair, topSet),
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
