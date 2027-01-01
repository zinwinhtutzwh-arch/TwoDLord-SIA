import asyncio
import html
import json
import os
import random
import re
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from PIL import Image, ImageDraw, ImageFont

API_URL = "https://data-sia-result.zinwinhtut-zwh.workers.dev/app"
OUTPUT_VIDEO = "sia_single_screen_yt.mp4"

WIDTH, HEIGHT = 1920, 1080
FPS = 30

TTS_VOICE = os.environ.get("TTS_VOICE", "my-MM-ThihaNeural")
FALLBACK_VOICE = os.environ.get("TTS_FALLBACK_VOICE", "my-MM-NilarNeural")
TTS_RATE = os.environ.get("TTS_RATE", "+9%")
TTS_PITCH = os.environ.get("TTS_PITCH", "+5Hz")
TTS_RETRIES = int(os.environ.get("TTS_RETRIES", "20"))
LABEL_PAUSE_SEC = float(os.environ.get("TTS_LABEL_PAUSE_SEC", "0.45"))
SEG_GAP_SEC = float(os.environ.get("SEG_GAP_SEC", "0.25"))

# English / Latin font only (no Myanmar font)
FONT_PATH = os.environ.get("LATIN_FONT_PATH", "")
TELEGRAM_QR_PATH = os.environ.get("TELEGRAM_QR_PATH", "tele_channel.jpg")
TELEGRAM_LINK_DISPLAY = "t.me/Lordfy_DataScience"

INTRO_TTS = "မင်္ဂလာပါ။ တူးဒီလော့ အက်စ်အိုင်အေ ရဲ့ ခန့်မှန်းချက် ကဏ္ဍကနေ ကြိုဆိုပါတယ်။"

CTA_TTS = (
    "အရင်ဆုံး တယ်လီဂရမ် ချန်နယ် ဝင်ထားဖို့ ပြောလိုပါတယ် "
    "ကိုးနာရီနဲ့ နှစ်နာရီ မော်ဒန် အင်တာနက် ဂဏန်းများ "
    "ဆယ့်နှစ်နာရီ တစ်မိနစ် နဲ့ လေးနာရီခွဲ ရလဒ်များ "
    "ရွေးကွက်များကို အချိန် အတိကျ တင်ဆက်ပေးနေတာမလို့ ဝင်ထားကြပါ"
)

INFO_OUTRO_TTS = (
    "ကျေးဇူးတင်ပါတယ် ခင်ဗျာ။ နောက်ထပ် အပ်ဒိတ်တွေအတွက် "
    "တယ်လီဂရမ်မှာ ပြန်ဆုံကြမယ်။"
)

CANDIDATE_FONTS = [
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]

BURMESE_DIGITS = {
    "0": "သုည", "1": "တစ်", "2": "နှစ်", "3": "သုံး", "4": "လေး",
    "5": "ငါး", "6": "ခြောက်", "7": "ခုနစ်", "8": "ရှစ်", "9": "ကိုး",
    "၀": "သုည", "၁": "တစ်", "၂": "နှစ်", "၃": "သုံး", "၄": "လေး",
    "၅": "ငါး", "၆": "ခြောက်", "၇": "ခုနစ်", "၈": "ရှစ်", "၉": "ကိုး",
}

TENS_PREFIX = {
    2: "နှစ်ဆယ့်", 3: "သုံးဆယ့်", 4: "လေးဆယ့်", 5: "ငါးဆယ့်",
    6: "ခြောက်ဆယ့်", 7: "ခုနစ်ဆယ့်", 8: "ရှစ်ဆယ့်", 9: "ကိုးဆယ့်",
}

TENS_EXACT = {
    1: "တစ်ဆယ်", 2: "နှစ်ဆယ်", 3: "သုံးဆယ်", 4: "လေးဆယ်",
    5: "ငါးဆယ်", 6: "ခြောက်ဆယ်", 7: "ခုနစ်ဆယ်", 8: "ရှစ်ဆယ်", 9: "ကိုးဆယ်",
}

MONTH_MAP = {
    1: "ဇန်နဝါရီ", 2: "ဖေဖော်ဝါရီ", 3: "မတ်", 4: "ဧပြီ",
    5: "မေ", 6: "ဇွန်", 7: "ဇူလိုင်", 8: "သြဂုတ်",
    9: "စက်တင်ဘာ", 10: "အောက်တိုဘာ", 11: "နိုဝင်ဘာ", 12: "ဒီဇင်ဘာ",
}

BURMESE_DAY_WORDS = {
    1: "တစ် ရက်နေ့", 2: "နှစ် ရက်နေ့", 3: "သုံး ရက်နေ့", 4: "လေး ရက်နေ့", 5: "ငါး ရက်နေ့",
    6: "ခြောက် ရက်နေ့", 7: "ခုနစ် ရက်နေ့", 8: "ရှစ် ရက်နေ့", 9: "ကိုး ရက်နေ့", 10: "တစ်ဆယ် ရက်နေ့",
    11: "ဆယ့်တစ် ရက်နေ့", 12: "ဆယ့်နှစ် ရက်နေ့", 13: "ဆယ့်သုံး ရက်နေ့", 14: "ဆယ့်လေး ရက်နေ့", 15: "ဆယ့်ငါး ရက်နေ့",
    16: "ဆယ့်ခြောက် ရက်နေ့", 17: "ဆယ့်ခုနစ် ရက်နေ့", 18: "ဆယ့်ရှစ် ရက်နေ့", 19: "ဆယ့်ကိုး ရက်နေ့", 20: "နှစ်ဆယ် ရက်နေ့",
    21: "နှစ်ဆယ့်တစ် ရက်နေ့", 22: "နှစ်ဆယ့်နှစ် ရက်နေ့", 23: "နှစ်ဆယ့်သုံး ရက်နေ့", 24: "နှစ်ဆယ့်လေး ရက်နေ့", 25: "နှစ်ဆယ့်ငါး ရက်နေ့",
    26: "နှစ်ဆယ့်ခြောက် ရက်နေ့", 27: "နှစ်ဆယ့်ခုနစ် ရက်နေ့", 28: "နှစ်ဆယ့်ရှစ် ရက်နေ့", 29: "နှစ်ဆယ့်ကိုး ရက်နေ့", 30: "သုံးဆယ် ရက်နေ့",
    31: "သုံးဆယ့်တစ် ရက်နေ့",
}


def normalize_digits_ascii(text: str) -> str:
    return (text or "").translate(str.maketrans("၀၁၂၃၄၅၆၇၈၉", "0123456789"))


def fetch_json(url: str) -> dict:
    parsed = urllib.parse.urlparse(url)
    qs = urllib.parse.parse_qs(parsed.query)
    qs["_t"] = [str(int(time.time() * 1000))]
    fresh_url = urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(qs, doseq=True)))
    req = urllib.request.Request(
        fresh_url,
        headers={
            "User-Agent": "Mozilla/5.0",
            "Accept": "application/json",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def digits_to_burmese_words(text: str, sep: str = "၊ ") -> str:
    tokens = re.findall(r"[0-9၀-၉]", text or "")
    return sep.join(BURMESE_DIGITS[ch] for ch in tokens if ch in BURMESE_DIGITS)


def int_to_burmese_cardinal(n: int) -> str:
    if n == 0:
        return "သုည"
    if n == 100:
        return "တစ်ရာ"
    if 1 <= n <= 9:
        return BURMESE_DIGITS[str(n)]
    if n == 10:
        return "တစ်ဆယ်"
    if 11 <= n <= 19:
        return f"ဆယ့်{BURMESE_DIGITS[str(n % 10)]}"
    tens, ones = divmod(n, 10)
    return TENS_EXACT[tens] if ones == 0 else f"{TENS_PREFIX[tens]}{BURMESE_DIGITS[str(ones)]}"


def percent_to_burmese_speech(pct_raw: str) -> str:
    norm = normalize_digits_ascii(pct_raw)
    m = re.search(r"(\d+(?:\.\d+)?)", norm)
    if not m:
        return ""
    num_str = m.group(1)
    if "." in num_str:
        whole_str, frac_str = num_str.split(".", 1)
        whole_word = int_to_burmese_cardinal(int(whole_str))
        frac_words = " ".join(BURMESE_DIGITS[ch] for ch in frac_str if ch in BURMESE_DIGITS)
        return f"{whole_word} ဒသမ {frac_words} ရာခိုင်နှုန်း"
    return f"{int_to_burmese_cardinal(int(num_str))} ရာခိုင်နှုန်း"


def month_day_to_burmese_speech(iso_date: str) -> str:
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", normalize_digits_ascii(iso_date))
    if not m:
        return ""
    month_mm = MONTH_MAP.get(int(m.group(2)), "")
    day_num = int(m.group(3))
    day_word = BURMESE_DAY_WORDS.get(day_num, f"{int_to_burmese_cardinal(day_num)} ရက်နေ့")
    return f"{month_mm} {day_word}".strip() if month_mm else day_word


def sanitize_burmese_tts(text: str) -> str:
    replacements = {
        "SIA": "အက်စ်အိုင်အေ",
        "2DLord": "တူးဒီလော့",
        "BRAKE": "ဘရိတ်",
        "UPDATE": "အပ်ဒိတ်",
        "UPDATES": "အပ်ဒိတ်တွေ",
        "TELEGRAM": "တယ်လီဂရမ်",
    }
    out = text
    for src, dst in replacements.items():
        out = re.sub(rf"\b{re.escape(src)}\b", dst, out, flags=re.IGNORECASE)
    out = re.sub(r"[A-Za-z]+", "", out)
    return re.sub(r"\s+", " ", out).strip()


def parse_market_entries(market_html: str, updated_at: str) -> tuple[str, list[dict]]:
    normalized_html = re.sub(
        r"</?(?:tr|td|th|li|p|div|br|span|h[1-6])[^>]*>",
        "\n",
        market_html or "",
        flags=re.IGNORECASE,
    )
    clean_text = html.unescape(re.sub(r"<[^>]+>", " ", normalized_html))
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in clean_text.splitlines() if ln.strip()]

    iso_date = ""
    for ln in lines:
        m_iso = re.search(r"(\d{4}-\d{2}-\d{2})", normalize_digits_ascii(ln))
        if m_iso:
            iso_date = m_iso.group(1)
            break
    if not iso_date and updated_at:
        m_upd = re.search(r"(\d{4}-\d{2}-\d{2})", normalize_digits_ascii(updated_at))
        if m_upd:
            iso_date = m_upd.group(1)

    def extract_value_and_percent(label_pattern: str) -> tuple[str, str]:
        idx = next((i for i, ln in enumerate(lines) if re.search(label_pattern, ln, re.IGNORECASE)), -1)
        if idx == -1:
            return "", ""
        window_lines = lines[idx : min(len(lines), idx + 6)]
        norm_window = normalize_digits_ascii(" ".join(window_lines))
        val = ""
        m_val = re.search(r":\s*([0-9]+(?:[/-][0-9]+)*)", norm_window)
        if m_val:
            val = m_val.group(1).strip()
        m_pct = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*%", norm_window)
        pct = f"{m_pct.group(1)}%" if m_pct else ""
        return val, pct

    specs = [
        ("ONE CHANGE", "ဝမ်းချိန်း", r"Set-Index One Change"),
        ("SECONDARY", "အရံချိန်း", r"Secondary Set-Index One Change"),
        ("TOP", "ထိပ်စည်း", r"Set Top"),
        ("BRAKE", "ဘရိတ်", r"SetIndex Brake"),
    ]

    entries = []
    for card_label, mm_label, pattern in specs:
        val, pct_raw = extract_value_and_percent(pattern)
        if not val:
            continue
        pct_speech = percent_to_burmese_speech(pct_raw)
        body = f"{digits_to_burmese_words(val)}။"
        if pct_speech:
            body = f"{body} နောက်ဆုံး ရက် ခြောက်ဆယ်မှာ {pct_speech} မှန်ထားပါတယ်။"
        entries.append(
            {
                "label": card_label,
                "value": val,
                "pct": pct_raw,
                "tts_label": sanitize_burmese_tts(f"{mm_label}။"),
                "tts_body": sanitize_burmese_tts(body),
            }
        )
    return iso_date, entries


def resolve_font_path() -> str:
    if FONT_PATH and os.path.exists(FONT_PATH):
        return FONT_PATH
    for p in CANDIDATE_FONTS:
        if os.path.exists(p):
            return p
    return ""


RESOLVED_FONT = resolve_font_path()


def load_font(size: int):
    return ImageFont.truetype(RESOLVED_FONT, size=size) if RESOLVED_FONT else ImageFont.load_default()


def fit_text_font(draw: ImageDraw.ImageDraw, text: str, max_w: int, max_h: int, start_size: int):
    size = start_size
    while size >= 18:
        font = load_font(size)
        bbox = draw.textbbox((0, 0), text, font=font, anchor="mm")
        if (bbox[2] - bbox[0]) <= max_w and (bbox[3] - bbox[1]) <= max_h:
            return font
        size -= 4
    return load_font(18)


def draw_centered(draw, text, cx, cy, max_w, max_h, start_size, fill):
    font = fit_text_font(draw, text, max_w, max_h, start_size)
    draw.text((cx, cy), text, font=font, fill=fill, anchor="mm")


def draw_fixed_telegram_corner(img: Image.Image, draw: ImageDraw.ImageDraw):
    # Right-top dock wide enough so QR + full link never clip
    x0, y0, x1, y1 = 1280, 36, 1884, 340
    draw.rounded_rectangle([x0, y0, x1, y1], radius=28, fill=(15, 23, 42), outline=(56, 189, 248), width=5)

    qr_box = [x0 + 18, y0 + 18, x0 + 286, y1 - 18]
    draw.rounded_rectangle(qr_box, radius=20, fill=(255, 255, 255))
    if TELEGRAM_QR_PATH and os.path.exists(TELEGRAM_QR_PATH):
        qr = Image.open(TELEGRAM_QR_PATH).convert("RGB")
        qr.thumbnail((qr_box[2] - qr_box[0] - 12, qr_box[3] - qr_box[1] - 12), Image.Resampling.LANCZOS)
        img.paste(
            qr,
            (
                qr_box[0] + ((qr_box[2] - qr_box[0]) - qr.width) // 2,
                qr_box[1] + ((qr_box[3] - qr_box[1]) - qr.height) // 2,
            ),
        )

    rx0 = qr_box[2] + 14
    rx1 = x1 - 14
    rx = (rx0 + rx1) / 2
    rw = rx1 - rx0

    draw_centered(draw, "TELEGRAM", rx, y0 + 78, rw, 58, 38, (250, 204, 21))

    # Link pill inside dock
    draw.rounded_rectangle([rx0, y0 + 124, rx1, y0 + 206], radius=14, fill=(30, 41, 59), outline=(125, 211, 252), width=2)
    draw_centered(draw, TELEGRAM_LINK_DISPLAY, rx, y0 + 165, rw - 16, 56, 26, (255, 255, 255))

    draw_centered(draw, "SCAN TO JOIN", rx, y0 + 258, rw, 50, 30, (125, 211, 252))


def render_base_canvas(iso_date: str, out_path: str):
    img = Image.new("RGB", (WIDTH, HEIGHT), (10, 15, 30))
    draw = ImageDraw.Draw(img)

    # Top-left brand header only (no date overlap)
    draw.rounded_rectangle([48, 36, 1252, 180], radius=28, fill=(23, 37, 84), outline=(59, 130, 246), width=5)
    draw.text((84, 108), "2DLORD SIA  •  MARKET ANALYSIS", font=load_font(52), fill=(250, 204, 21), anchor="lm")

    # Main stage (L-shaped clearance around top-right Telegram dock, with bottom clearance for date pill)
    draw.rounded_rectangle([48, 208, 1252, 1012], radius=44, fill=(17, 24, 39), outline=(37, 99, 235), width=6)
    draw.rounded_rectangle([1252, 368, 1872, 1012], radius=44, fill=(17, 24, 39), outline=(37, 99, 235), width=6)
    draw.rectangle([1210, 368, 1295, 1006], fill=(17, 24, 39))

    # Bottom-right date pill in the empty footer space
    if iso_date:
        bx0, by0, bx1, by1 = 1540, 1020, 1872, 1072
        draw.rounded_rectangle([bx0, by0, bx1, by1], radius=22, fill=(23, 37, 84), outline=(59, 130, 246), width=4)
        draw_centered(draw, iso_date, (bx0 + bx1) / 2, (by0 + by1) / 2, bx1 - bx0 - 24, by1 - by0 - 10, 34, (147, 197, 253))

    draw_fixed_telegram_corner(img, draw)
    img.save(out_path)


def render_overlay_card(kind: str, payload: dict, out_path: str):
    # Strictly inside main stage & below Telegram dock (never touches x>=1260, y<=360)
    img = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    stage_x0, stage_x1 = 80, 1840
    cx = (stage_x0 + stage_x1) / 2

    if kind == "intro":
        draw_centered(draw, "DAILY FORECAST", cx, 535, 1650, 190, 168, (250, 204, 21, 255))
        iso_date = payload.get("iso_date", "")
        if iso_date:
            draw_centered(draw, iso_date, cx, 745, 1200, 130, 104, (226, 232, 240, 255))
    elif kind == "cta":
        draw.rounded_rectangle([260, 420, 1660, 540], radius=24, fill=(30, 58, 138, 255))
        draw_centered(draw, "JOIN TELEGRAM CHANNEL", cx, 480, 1320, 96, 76, (250, 204, 21, 255))
        draw_centered(draw, TELEGRAM_LINK_DISPLAY, cx, 660, 1580, 140, 96, (255, 255, 255, 255))
        draw_centered(draw, "SCAN QR TOP RIGHT", cx, 835, 1200, 100, 62, (125, 211, 252, 255))
    elif kind == "outro":
        draw_centered(draw, "THANK YOU", cx, 520, 1500, 180, 156, (250, 204, 21, 255))
        draw_centered(draw, "SEE YOU ON TELEGRAM", cx, 735, 1600, 130, 96, (147, 197, 253, 255))
    else:
        label = payload["label"]
        value = payload["value"]
        pct = (payload.get("pct") or "").strip()

        # Left-aligned label pill so it never overlaps top-right Telegram dock
        draw.rounded_rectangle([110, 255, 1180, 375], radius=24, fill=(30, 58, 138, 255))
        draw_centered(draw, label, (110 + 1180) / 2, 315, 1010, 96, 82, (191, 219, 254, 255))

        draw_centered(draw, value, cx, 615, 1680, 330, 310, (255, 255, 255, 255))

        if pct:
            draw.rounded_rectangle([520, 845, 1400, 975], radius=28, fill=(6, 78, 59, 255), outline=(52, 211, 153, 255), width=5)
            draw_centered(draw, f"60D HIT: {pct}", cx, 910, 820, 98, 72, (167, 243, 208, 255))

    img.save(out_path)


async def synth_tts(text: str, mp3_path: str):
    import edge_tts
    voices = [TTS_VOICE] + ([FALLBACK_VOICE] if FALLBACK_VOICE and FALLBACK_VOICE != TTS_VOICE else [])
    last_err = None
    for attempt in range(1, TTS_RETRIES + 1):
        voice = voices[0] if attempt <= TTS_RETRIES // 2 else voices[-1]
        try:
            comm = edge_tts.Communicate(text, voice=voice, rate=TTS_RATE, pitch=TTS_PITCH)
            await comm.save(mp3_path)
            if os.path.exists(mp3_path) and os.path.getsize(mp3_path) > 0:
                return
        except Exception as exc:
            last_err = exc
        await asyncio.sleep(min(15.0, 1.5 * (1.25 ** (attempt - 1))) + random.uniform(0.2, 0.8))
    raise RuntimeError(f"TTS failed: {last_err}")


def probe_duration(path: str) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
        text=True,
    ).strip()
    return max(0.3, float(out or "0"))


def build_single_screen_video(iso_date: str, entries: list[dict], output_path: str):
    with tempfile.TemporaryDirectory() as tmpdir:
        base_png = os.path.join(tmpdir, "base.png")
        render_base_canvas(iso_date, base_png)

        date_phrase = month_day_to_burmese_speech(iso_date)
        intro_tts = (
            f"{date_phrase} အတွက် ခန့်မှန်းချက်တွေကို တင်ဆက်ပေးပါမယ်။ {INTRO_TTS}"
            if date_phrase
            else INTRO_TTS
        )

        # Strict order: intro > cta > label (metric) > outro
        events = [
            {"kind": "intro", "payload": {"iso_date": iso_date}, "tts": sanitize_burmese_tts(intro_tts)},
            {"kind": "cta", "payload": {}, "tts": CTA_TTS},
        ]
        for e in entries:
            events.append({"kind": "metric", "payload": e, "tts_label": e["tts_label"], "tts_body": e["tts_body"]})
        if entries:
            events.append({"kind": "outro", "payload": {}, "tts": sanitize_burmese_tts(INFO_OUTRO_TTS)})

        timeline = []
        cursor = 0.0
        audio_parts = []

        for i, ev in enumerate(events):
            ov_png = os.path.join(tmpdir, f"ov_{i}.png")
            render_overlay_card(ev["kind"], ev["payload"], ov_png)

            seg_mp3 = os.path.join(tmpdir, f"seg_{i}.mp3")
            if ev.get("tts_label"):
                lbl_mp3 = os.path.join(tmpdir, f"lbl_{i}.mp3")
                body_mp3 = os.path.join(tmpdir, f"body_{i}.mp3")
                pause_mp3 = os.path.join(tmpdir, f"pause_{i}.mp3")
                asyncio.run(synth_tts(ev["tts_label"], lbl_mp3))
                asyncio.run(synth_tts(ev["tts_body"], body_mp3))
                subprocess.run(
                    ["ffmpeg", "-y", "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={LABEL_PAUSE_SEC:.2f}", "-c:a", "libmp3lame", "-b:a", "128k", pause_mp3],
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                lst = os.path.join(tmpdir, f"lst_{i}.txt")
                with open(lst, "w", encoding="utf-8") as f:
                    for p in (lbl_mp3, pause_mp3, body_mp3):
                        f.write(f"file '{p.replace(os.sep, '/')}'\n")
                subprocess.run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c:a", "libmp3lame", "-b:a", "128k", seg_mp3], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                asyncio.run(synth_tts(ev["tts"], seg_mp3))

            dur = probe_duration(seg_mp3)
            start = cursor
            end = cursor + dur
            timeline.append((ov_png, start, end))
            audio_parts.append(seg_mp3)

            cursor = end
            if i < len(events) - 1 and SEG_GAP_SEC > 0:
                gap_mp3 = os.path.join(tmpdir, f"gap_{i}.mp3")
                subprocess.run(
                    ["ffmpeg", "-y", "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={SEG_GAP_SEC:.2f}", "-c:a", "libmp3lame", "-b:a", "128k", gap_mp3],
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                audio_parts.append(gap_mp3)
                cursor += SEG_GAP_SEC

        full_audio = os.path.join(tmpdir, "full_audio.mp3")
        audio_list = os.path.join(tmpdir, "audio_all.txt")
        with open(audio_list, "w", encoding="utf-8") as f:
            for p in audio_parts:
                f.write(f"file '{p.replace(os.sep, '/')}'\n")
        subprocess.run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", audio_list, "-c:a", "libmp3lame", "-b:a", "128k", full_audio], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        total_dur = probe_duration(full_audio)
        cmd = ["ffmpeg", "-y", "-loop", "1", "-t", f"{total_dur:.3f}", "-i", base_png]
        for ov_png, _, _ in timeline:
            cmd += ["-loop", "1", "-t", f"{total_dur:.3f}", "-i", ov_png]
        cmd += ["-i", full_audio]

        filter_parts = [f"[0:v]fps={FPS},format=rgba[v0]"]
        prev = "v0"
        for idx, (_, start, end) in enumerate(timeline, start=1):
            nxt = f"v{idx}"
            filter_parts.append(f"[{idx}:v]format=rgba[ov{idx}]")
            filter_parts.append(f"[{prev}][ov{idx}]overlay=0:0:enable='between(t,{start:.3f},{end:.3f})'[{nxt}]")
            prev = nxt
        filter_parts.append(f"[{prev}]format=yuv420p[vout]")

        cmd += [
            "-filter_complex", ";".join(filter_parts),
            "-map", "[vout]",
            "-map", f"{len(timeline)+1}:a",
            "-c:v", "libx264", "-preset", "medium", "-crf", "22",
            "-c:a", "aac", "-b:a", "128k",
            "-shortest", output_path,
        ]
        subprocess.run(cmd, check=True)


if __name__ == "__main__":
    print(f"Using Latin font: {RESOLVED_FONT or 'DEFAULT'}")
    data = fetch_json(API_URL)
    iso_date, entries = parse_market_entries(data.get("market_info_html", ""), str(data.get("updated_at") or data.get("date") or ""))
    build_single_screen_video(iso_date, entries, OUTPUT_VIDEO)
    print(f"Done: {OUTPUT_VIDEO}")
