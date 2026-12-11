#!/usr/bin/env python3
"""
Local test: read lucky2d card 00-99 percentages for one time slot (default 12:01 PM).
A triplet (e.g. 8-9-0) is confirmed when ALL 30 cards of its 3 tens-digits are above the threshold (default 80).

Card rules (learned from the site):
    - .progress-bar with width:NN%  -> NN %
    - NO .progress-bar on the card  -> FULL (100 %)  (white card, bar removed once it is full)

Setup (once):
    pip install playwright
    playwright install chromium

Usage:
    python test_lucky2d_card_pct.py                      # headed browser, slot 12:01 PM, auto clicks
    python test_lucky2d_card_pct.py --label "12:01 PM"   # explicit slot
    python test_lucky2d_card_pct.py --headless           # same as GitHub Actions
    python test_lucky2d_card_pct.py --manual             # YOU click through in the browser, script only records
    python test_lucky2d_card_pct.py --min-count 27       # accept a triplet if at least 27 of 30 cards are above threshold

Outputs go to ./out_lucky2d/ :
    net/NNN_*.json     every XHR/fetch JSON response body
    net_log.txt        one line per XHR/fetch call (status, method, url)
    *.png / *.html     screenshots + page dumps per stage
    result.json        parsed 00-99 map + triplet evaluation (if cards were read)
"""

import argparse
import json
import re
import sys
from pathlib import Path

from playwright.sync_api import TimeoutError as PWTimeout
from playwright.sync_api import sync_playwright

ENTRY_URL = "https://lucky2d.com/d-page/twod-page"
BET_URL = "https://lucky2d.com/d-page/twod-bet"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
BET_TEXT_RE = re.compile(r"^\s*(Bet|ထိုးမည်)\s*$")

SEQUENTIAL_TRIPLETS = [
    (0, 1, 2), (1, 2, 3), (2, 3, 4), (3, 4, 5), (4, 5, 6),
    (5, 6, 7), (6, 7, 8), (7, 8, 9), (8, 9, 0), (9, 0, 1),
]


# ---------- helpers ----------
def log(msg: str) -> None:
    print(msg, flush=True)


def snap(page, out: Path, name: str) -> None:
    """Screenshot + html dump (never raises)."""
    try:
        page.screenshot(path=str(out / f"{name}.png"), full_page=True)
        (out / f"{name}.html").write_text(page.content(), encoding="utf-8")
        log(f"[SNAP] {name} url={page.url}")
    except Exception as e:  # noqa: BLE001
        log(f"[SNAP] {name} failed: {e}")


def click_last_visible(page, locator, what: str) -> bool:
    """Click the LAST visible match (modal elements come after page elements in DOM)."""
    count = locator.count()
    visible = [locator.nth(i) for i in range(count) if locator.nth(i).is_visible()]
    log(f"[CLICK] {what}: matches={count}, visible={len(visible)}")
    if not visible:
        return False
    target = visible[-1]
    try:
        info = target.evaluate("e => e.tagName + '.' + e.className")
        log(f"[CLICK] {what}: tag/class = {info}")
    except Exception:  # noqa: BLE001
        pass
    target.scroll_into_view_if_needed()
    target.click()
    return True


def bet_locator(page):
    return page.locator("button, a, span, div").filter(has_text=BET_TEXT_RE)


def attach_diagnostics(page, tag: str, out: Path, counter: dict) -> None:
    net_dir = out / "net"
    net_dir.mkdir(exist_ok=True)

    page.on("pageerror", lambda e: log(f"[JS-ERROR:{tag}] {str(e)[:200]}"))
    page.on(
        "console",
        lambda m: log(f"[CONSOLE:{tag}] {m.text[:200]}") if m.type == "error" else None,
    )
    page.on(
        "requestfailed",
        lambda r: log(f"[REQ-FAILED:{tag}] {r.method} {r.url[:150]} {r.failure}"),
    )

    def on_response(r):
        req = r.request
        if req.resource_type not in ("xhr", "fetch"):
            return
        counter["n"] += 1
        n = counter["n"]
        line = f"{n:03d} [{tag}] {r.status} {req.method} {r.url}"
        auth = {k: v for k, v in req.headers.items() if k.lower() in ("authorization", "x-auth-token", "token", "cookie")}
        if auth:
            line += f"  (auth-ish request headers: {list(auth.keys())})"
        log(f"[NET] {line[:260]}")
        with (out / "net_log.txt").open("a", encoding="utf-8") as f:
            f.write(line + "\n")
        try:
            ct = r.headers.get("content-type", "")
            if "json" in ct:
                body = r.text()
                safe = re.sub(r"[^A-Za-z0-9]+", "_", r.url.split("//", 1)[-1])[:60]
                (net_dir / f"{n:03d}_{safe}.json").write_text(body, encoding="utf-8")
                if req.post_data:
                    (net_dir / f"{n:03d}_{safe}.request.txt").write_text(req.post_data, encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass

    page.on("response", on_response)


# NOTE: a card with NO .progress-bar is FULL (100%).
JS_EXTRACT = """
() => {
  const out = {};
  for (let i = 0; i < 100; i++) out[String(i).padStart(2, '0')] = 0;
  const cards = document.querySelectorAll('.card.numberCard');
  let maxPct = 0, sampleBar = '', barCount = 0;
  const noBar = [];
  const seen = new Set();
  for (const card of cards) {
    const raw = (card.querySelector('p.number')?.textContent || '').trim();
    if (!/^(0\\d|[1-9]\\d)$/.test(raw)) continue;
    const bar = card.querySelector('.progress-bar');
    let pct = 0;
    if (bar) {
      barCount++;
      if (!sampleBar) sampleBar = (bar.outerHTML || '').slice(0, 180);
      const m = (bar.getAttribute('style') || '').match(/width\\s*:\\s*([\\d.]+)\\s*%/i);
      if (m) pct = parseFloat(m[1]);
      else {
        const a = parseFloat(bar.getAttribute('aria-valuenow') || '');
        if (Number.isFinite(a)) pct = a;
      }
    } else {
      pct = 100;          // no bar = full
      noBar.push(raw);
    }
    out[raw] = pct;
    seen.add(raw);
    if (pct > maxPct) maxPct = pct;
  }
  return { url: location.href, cardCount: cards.length, parsed: seen.size, maxPct, sampleBar, barCount, noBar, map: out };
}
"""


def evaluate(pct_map: dict, threshold: float, min_count: int = 30) -> dict:
    """A triplet a-b-c covers 30 cards (tens digit a, b or c, units 0-9).
    It is confirmed if at least `min_count` (default 30 = all) of those cards are > threshold.
    If several triplets qualify, the one with the most cards above threshold, then highest average %, wins."""
    candidates = []
    for a, b, c in SEQUENTIAL_TRIPLETS:
        cells = [f"{d}{u}" for d in (a, b, c) for u in range(10)]
        vals = [pct_map[k] for k in cells]
        failing = {k: pct_map[k] for k in cells if pct_map[k] <= threshold}
        count_above = len(cells) - len(failing)
        candidates.append(
            {
                "label": f"{a}-{b}-{c}",
                "avg_pct": round(sum(vals) / len(vals), 4),
                "min_pct": min(vals),
                "count_above": count_above,
                "failing": failing,
                "all_above": count_above >= min_count,
            }
        )
    qualified = [c for c in candidates if c["all_above"]]
    best = max(qualified, key=lambda c: (c["count_above"], c["avg_pct"])) if qualified else None
    closest = max(candidates, key=lambda c: (c["count_above"], c["avg_pct"]))
    return {
        "threshold": threshold,
        "min_count": min_count,
        "confirmed": best is not None,
        "best_triplet": best,
        "closest": closest,
        "candidates": candidates,
    }


def scrape(page, out: Path, threshold: float, min_count: int = 30):
    try:
        page.wait_for_selector(".card.numberCard", state="attached", timeout=25_000)
    except PWTimeout:
        log("[SCRAPE] .card.numberCard never appeared")
        snap(page, out, "scrape_fail")
        return None
    try:
        page.wait_for_selector('.progress-bar[style*="width"]', state="attached", timeout=15_000)
    except PWTimeout:
        log("[SCRAPE] progress-bar width never appeared")
    page.wait_for_timeout(1500)

    data = page.evaluate(JS_EXTRACT)
    log(
        f"[SCRAPE] url={data['url']} cards={data['cardCount']} "
        f"bars={data['barCount']} maxPct={data['maxPct']}% bar={data['sampleBar']}"
    )
    log(f"[SCRAPE] cards WITHOUT bar (treated as 100% full): {data['noBar']}")
    snap(page, out, "scrape_ok")

    if data["parsed"] < 100:
        log(f"[SCRAPE] only {data['parsed']}/100 numbered cards parsed - treating as scrape failure")
        return None

    if data["barCount"] == 0:
        # Every card without a bar would read as 100% -> false positive. Page probably not loaded properly.
        log("[SCRAPE] no progress bars found at all - page not rendered properly, treating as scrape failure")
        return None

    result = evaluate(data["map"], threshold, min_count)
    result["map"] = data["map"]
    result["no_bar_cards"] = data["noBar"]
    result["url"] = data["url"]
    (out / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")

    top = sorted(data["map"].items(), key=lambda kv: kv[1], reverse=True)[:10]
    log("[RESULT] top 10 cards: " + ", ".join(f"{k}:{v:.2f}%" for k, v in top))
    log(f"[RESULT] confirmed(>= {min_count} of 30 cards >{threshold}%)={result['confirmed']} best={result['best_triplet']}")
    log(f"[RESULT] closest={result['closest']}")
    return result


# ---------- flows ----------
def run_auto(context, page, args, out: Path) -> bool:
    page.goto(ENTRY_URL, wait_until="domcontentloaded", timeout=30_000)
    try:
        page.wait_for_load_state("networkidle", timeout=15_000)
    except PWTimeout:
        pass
    snap(page, out, "01_entry")

    # First Bet
    if not click_last_visible(page, bet_locator(page), "first Bet"):
        log("[ERROR] first Bet button not found")
        return False
    page.wait_for_timeout(1500)
    snap(page, out, "02_after_first_bet")

    # Slot (span.bet-button inside the modal)
    slot_loc = page.locator("span.bet-button").filter(has_text=args.label)
    if not click_last_visible(page, slot_loc, f"slot {args.label}"):
        log(f"[ERROR] slot {args.label} not found in span.bet-button")
        return False
    page.wait_for_timeout(800)
    snap(page, out, "03_after_slot")
    try:
        cls = slot_loc.last.get_attribute("class")
        log(f"[SLOT] class after click = {cls!r}")
    except Exception:  # noqa: BLE001
        pass

    # Second Bet (inside modal)
    if not click_last_visible(page, bet_locator(page), "second Bet"):
        log("[ERROR] second Bet button not found")
        return False

    try:
        page.wait_for_url(re.compile(r"/d-page/twod-bet"), timeout=12_000)
        log("[BET] navigated to twod-bet")
    except PWTimeout:
        pages = context.pages
        log(f"[BET] URL did not change, current={page.url}, tabs={len(pages)}")
        snap(page, out, "04_after_second_bet")
        bet_tab = next((p for p in pages if "/d-page/twod-bet" in p.url), None)
        if bet_tab:
            log("[BET] twod-bet is in another tab, switching")
            page = bet_tab
        else:
            storage = page.evaluate(
                "() => ({local: Object.keys(localStorage), session: Object.keys(sessionStorage)})"
            )
            log(f"[STORAGE] {json.dumps(storage)}")
            if args.no_fallback:
                log("[BET] fallback disabled (--no-fallback); stopping")
                return False
            log(f"[BET] fallback: goto {BET_URL}")
            page.goto(BET_URL, wait_until="domcontentloaded", timeout=30_000)
        try:
            page.wait_for_load_state("networkidle", timeout=15_000)
        except PWTimeout:
            pass

    return scrape(page, out, args.threshold, args.min_count) is not None


def run_manual(context, page, args, out: Path) -> bool:
    page.goto(ENTRY_URL, wait_until="domcontentloaded", timeout=30_000)
    log("\n[MANUAL] Browser is open. Do the flow yourself:")
    log(f"[MANUAL]   Bet -> choose {args.label} -> Bet (in modal) -> wait for the card page")
    log("[MANUAL] Network calls are being recorded. When the 100 cards are visible, press ENTER here.")
    input()
    # use whichever tab currently shows the cards
    target = next((p for p in context.pages if "/d-page/twod-bet" in p.url), page)
    snap(target, out, "manual_final")
    return scrape(target, out, args.threshold, args.min_count) is not None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="12:01 PM", help="slot label, e.g. \"12:01 PM\"")
    ap.add_argument("--threshold", type=float, default=80.0, help="a card counts only if STRICTLY above this")
    ap.add_argument("--min-count", type=int, default=30, help="how many of the 30 cards must be above threshold (default 30 = all)")
    ap.add_argument("--headless", action="store_true", help="run headless (like GitHub Actions)")
    ap.add_argument("--manual", action="store_true", help="you click manually; script records network + scrapes at the end")
    ap.add_argument("--no-fallback", action="store_true", help="do not goto twod-bet if the second Bet does not navigate")
    ap.add_argument("--locale", default="en-US")
    ap.add_argument("--out", default="out_lucky2d")
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "net_log.txt").write_text("", encoding="utf-8")
    (out / "result.json").unlink(missing_ok=True)  # never reuse a stale result

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=args.headless,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = browser.new_context(
            locale=args.locale,
            extra_http_headers={"Accept-Language": f"{args.locale},en;q=0.9"},
            user_agent=UA,
            viewport={"width": 1280, "height": 900},
        )
        counter = {"n": 0}
        page = context.new_page()
        page.set_default_timeout(20_000)
        attach_diagnostics(page, "main", out, counter)

        def on_new_page(p):
            log(f"[PAGE] new tab opened: {p.url}")
            attach_diagnostics(p, "new", out, counter)

        context.on("page", on_new_page)

        ok = False
        try:
            if args.manual:
                ok = run_manual(context, page, args, out)
            else:
                ok = run_auto(context, page, args, out)
        except Exception as e:  # noqa: BLE001
            log(f"[FATAL] {type(e).__name__}: {e}")
            snap(page, out, "fatal")
        finally:
            if not args.headless:
                log("[DONE] Press ENTER to close the browser.")
                try:
                    input()
                except EOFError:
                    pass
            browser.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
