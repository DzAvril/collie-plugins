"""Trigger matching, Markdown-to-speech cleaning, sentence chunking, DND, and interim-ack detection."""

from __future__ import annotations

from datetime import datetime
import re

LONG_REPLY_TAIL = "详细内容已留在 Collie 网页。"
LONG_TASK_ACK_TEXT = "收到，Collie 正在后台处理，弄好再告诉你。"

_LEAD_PUNCT_RE = re.compile(r"^[\s，。、：；！？,.:;!?“”\"'‘’（）()【】\[\]—\-~～]+")
# Common 1-2 char XiaoAi ASR misheard lead-ins/homophones before a trigger prefix
# e.g. "问可乐" -> "揾可乐", "问狗子" -> "喂狗子", "嗯可乐", "哎帮我问"
_ASR_LEAD_IN_RE = re.compile(
    r"^(?:[揾喂稳温闻文吻嗯啊诶哎唉哦呀嘛那这请帮给你我]|那个|一下|小爱|同学){1,2}"
)
_WEN_HOMOPHONES = frozenset("揾喂稳温闻文吻")
_MD_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```")
_MD_INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]+\)")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_URL_RE = re.compile(r"(?:https?://|ftp://|www\.)\S+", re.IGNORECASE)
_UNIX_PATH_RE = re.compile(r"(?<![A-Za-z0-9_])(?:~?/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+)")
_WIN_PATH_RE = re.compile(r"(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\s\\]+\\)*[^\s\\]+")
_MD_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+")
_MD_QUOTE_RE = re.compile(r"(?m)^\s*>\s?")
_MD_HR_RE = re.compile(r"(?m)^\s*(?:[-*_]\s*){3,}$")
_MD_LIST_RE = re.compile(r"(?m)^\s*(?:[-*+•]|\d+[.)、])\s+")
_MD_TABLE_SEP_RE = re.compile(r"(?m)^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$")
_MD_INLINE_STYLE_RE = re.compile(r"(\*\*|__|~~|\*)")
_EMOJI_RE = re.compile(
    "["
    "\U0001F300-\U0001F6FF"
    "\U0001F700-\U0001FAFF"
    "\U00002600-\U000027BF"
    "\U0000FE00-\U0000FE0F"
    "\U0000200D"
    "]+",
    flags=re.UNICODE,
)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？；!?;\n])")
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[，、,])")
_TERMINAL_PUNCT = "。！？；!?;"

_INTERIM_HINTS = (
    "正在后台",
    "后台处理",
    "正在处理",
    "处理中",
    "正在执行",
    "已派发",
    "已安排",
    "弄好再",
    "完成后通知",
    "完成后告诉",
    "稍等一下",
    "请稍等",
    "已开工",
    "开始处理",
)


def _find_prefix_match(raw: str, sorted_prefixes: list[str]) -> tuple[str, str]:
    """Return (matched_prefix, remainder) or ('', raw) if no prefix matched."""
    lowered = raw.lower()
    # 1. Exact start match (longest prefix first)
    for prefix in sorted_prefixes:
        if lowered.startswith(prefix.lower()):
            return prefix, _LEAD_PUNCT_RE.sub("", raw[len(prefix) :].strip())

    # 2. Homophone match for '问...' prefixes (e.g. '揾可乐...' -> '问可乐', '喂狗子...' -> '问狗子')
    if raw and raw[0] in _WEN_HOMOPHONES:
        norm_raw = "问" + raw[1:]
        norm_lower = norm_raw.lower()
        for prefix in sorted_prefixes:
            if prefix.startswith("问") and norm_lower.startswith(prefix.lower()):
                return prefix, _LEAD_PUNCT_RE.sub("", norm_raw[len(prefix) :].strip())

    # 3. Short 1-2 char ASR lead-in/filler immediately before a >=2-char prefix
    m = _ASR_LEAD_IN_RE.match(raw)
    if m:
        after_lead = _LEAD_PUNCT_RE.sub("", raw[m.end() :])
        after_lower = after_lead.lower()
        for prefix in sorted_prefixes:
            if len(prefix) >= 2 and after_lower.startswith(prefix.lower()):
                return prefix, _LEAD_PUNCT_RE.sub("", after_lead[len(prefix) :].strip())

    return "", raw


def match_trigger(query: str, prefixes: list[str], mode: str = "prefix") -> tuple[bool, str, str]:
    """Match a voice query against trigger mode and prefixes.

    Returns (matched, cleaned_query, matched_prefix).
    """
    raw = _LEAD_PUNCT_RE.sub("", (query or "").strip())
    if not raw:
        return False, "", ""

    sorted_prefixes = sorted(
        (p.strip() for p in (prefixes or []) if isinstance(p, str) and p.strip()),
        key=len,
        reverse=True,
    )

    matched_prefix, stripped = _find_prefix_match(raw, sorted_prefixes)

    if (mode or "prefix").strip().lower() == "always":
        final_q = stripped if (matched_prefix and stripped) else raw
        return True, final_q, matched_prefix

    # Prefix mode
    if not matched_prefix or not stripped:
        return False, "", ""
    return True, stripped, matched_prefix


def clean_for_speech(text: str, max_chars: int = 250) -> tuple[str, bool]:
    """Convert Markdown/code/URLs/paths/emojis into natural spoken Chinese text.

    Returns (spoken_text, was_truncated).
    """
    if not text:
        return "", False

    s = text.replace("\r\n", "\n").replace("\r", "\n")
    s = _MD_CODE_BLOCK_RE.sub(" ", s)
    s = _MD_IMAGE_RE.sub("", s)
    s = _MD_LINK_RE.sub(lambda m: m.group(1), s)
    s = _MD_INLINE_CODE_RE.sub(lambda m: m.group(1), s)
    s = _URL_RE.sub("", s)
    s = _WIN_PATH_RE.sub("", s)
    s = _UNIX_PATH_RE.sub("", s)
    s = _MD_TABLE_SEP_RE.sub("", s)
    s = _MD_HEADING_RE.sub("", s)
    s = _MD_QUOTE_RE.sub("", s)
    s = _MD_HR_RE.sub("", s)
    s = _MD_LIST_RE.sub("", s)
    s = _MD_INLINE_STYLE_RE.sub("", s)
    s = _EMOJI_RE.sub("", s)
    s = s.replace("|", "，")

    lines: list[str] = []
    for raw_line in s.split("\n"):
        line = re.sub(r"[ \t]+", " ", raw_line).strip()
        if not line:
            continue
        if line[-1] not in _TERMINAL_PUNCT + "，、,:：":
            line += "。"
        lines.append(line)

    cleaned = "".join(lines)
    cleaned = re.sub(r"[。]{2,}", "。", cleaned)
    cleaned = re.sub(r"[，]{2,}", "，", cleaned)
    cleaned = cleaned.strip()

    if not cleaned:
        return "已完成，详细内容已留在 Collie 网页。", False

    limit = max(60, int(max_chars))
    if len(cleaned) <= limit:
        return cleaned, False

    # Cut cleanly at the last sentence boundary within limit
    head = cleaned[:limit]
    best_cut = -1
    for ch in ("。", "！", "？", "；", "!", "?"):
        idx = head.rfind(ch)
        if idx > best_cut:
            best_cut = idx
    if best_cut >= int(limit * 0.4):
        spoken = head[: best_cut + 1].strip()
    else:
        comma_cut = max(head.rfind("，"), head.rfind(","))
        if comma_cut >= int(limit * 0.5):
            spoken = head[:comma_cut].strip() + "。"
        else:
            spoken = head.rstrip("，、,:： ") + "。"

    return f"{spoken}{LONG_REPLY_TAIL}", True


def split_into_speech_chunks(text: str, chunk_size: int = 70) -> list[str]:
    """Split cleaned speech text into natural sentence-bounded chunks for TTS."""
    s = (text or "").strip()
    if not s:
        return []
    limit = max(20, int(chunk_size))
    if len(s) <= limit:
        return [s]

    sentences = [seg.strip() for seg in _SENTENCE_SPLIT_RE.split(s) if seg.strip()]
    chunks: list[str] = []
    current = ""

    def _flush() -> None:
        nonlocal current
        if current:
            chunks.append(current)
            current = ""

    for sent in sentences:
        if len(sent) <= limit:
            if current and len(current) + len(sent) > limit:
                _flush()
            current = f"{current}{sent}" if current else sent
            continue

        # Sentence itself exceeds limit: split by clauses
        _flush()
        clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(sent) if c.strip()]
        for clause in clauses:
            if len(clause) <= limit:
                if current and len(current) + len(clause) > limit:
                    _flush()
                current = f"{current}{clause}" if current else clause
            else:
                _flush()
                for i in range(0, len(clause), limit):
                    part = clause[i : i + limit].strip()
                    if part:
                        chunks.append(part)
        _flush()

    _flush()
    return chunks


def _hhmm_to_minutes(hhmm: str) -> int:
    parts = (hhmm or "00:00").strip().split(":")
    return int(parts[0]) * 60 + int(parts[1])


def is_in_dnd(now: datetime, enabled: bool, start_hhmm: str, end_hhmm: str) -> bool:
    """Return True if `now` falls inside the configured Do-Not-Disturb window."""
    if not enabled:
        return False
    cur = now.hour * 60 + now.minute
    start = _hhmm_to_minutes(start_hhmm)
    end = _hhmm_to_minutes(end_hhmm)
    if start == end:
        return False
    if start < end:
        return start <= cur < end
    # Overnight window (e.g. 23:00 -> 07:30)
    return cur >= start or cur < end


def looks_like_interim_ack(text: str) -> bool:
    """Detect whether Collie's initial reply is only a short background-task acknowledgement."""
    clean = (text or "").strip()
    if not clean or len(clean) > 90:
        return False
    return any(hint in clean for hint in _INTERIM_HINTS)
