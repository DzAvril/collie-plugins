"""External skin pack discovery, manifest sanitization & secure static asset resolution.

Directory layout:
  ~/.collie/collie-pasture/skins/<skin-id>/skin.json
  (overridable via COLLIE_PASTURE_SKINS_DIR for tests or custom installations)

Security guarantees:
  - Read-only; never modifies files on disk.
  - Strictly validates skin IDs and prevents shadowing built-in skins ("pasture", "shanshui").
  - Strictly enforces realpath confinement inside skins_dir and skin_dir (blocks "..",
    encoded separators, null bytes, and symlink escapes).
  - Enforces strict extension whitelist for external skin assets (images and audio only;
    never serves skin.json, .js, .html, .py, etc.).
  - Sanitizes all CSS custom properties, filters, and text fields against injection.
"""

from __future__ import annotations

import json
import math
import os
import re
import stat
from pathlib import Path
from typing import Any

import service

SKINS_ENV_VAR = "COLLIE_PASTURE_SKINS_DIR"
BUILTIN_SKIN_IDS: frozenset[str] = frozenset({"pasture", "shanshui"})
SKIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$", re.ASCII)

MAX_MANIFEST_BYTES = 256 * 1024
MAX_ASSET_BYTES = 10 * 1024 * 1024
MAX_SKIN_COUNT = 64
MAX_CHARACTERS = 128
MAX_PET_VARIANTS = 16
MAX_CALLOUTS = 24
MAX_VERDICTS = 12
MAX_PRACTICE_SHEEP = 8

ALLOWED_IMAGE_MIME: dict[str, str] = {
    ".webp": "image/webp",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
}

ALLOWED_AUDIO_MIME: dict[str, str] = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
}

ALLOWED_ASSET_MIME: dict[str, str] = {
    **ALLOWED_IMAGE_MIME,
    **ALLOWED_AUDIO_MIME,
}

ALLOWED_AUDIO_PRESETS: frozenset[str] = frozenset({
    "shanshui",
    "arcade8bit",
    "xianxia",
    "moba",
    "cartoon",
})

ALLOWED_AUDIO_FILE_KEYS: frozenset[str] = frozenset({
    "hero",
    "sheep",
    "jump",
    "score",
    "tumble",
    "alert",
    "whistle",
})

DEFAULT_BGM_VOLUME = 0.20
MIN_BGM_VOLUME = 0.05
MAX_BGM_VOLUME = 0.50
MAX_BGM_PLAYLIST_ITEMS = 20
MAX_BGM_TITLE_LEN = 64
MAX_SCORE_COMBO_ITEMS = 12

ALLOWED_CSS_VARS: frozenset[str] = frozenset({
    "--bg",
    "--bg-2",
    "--bg-3",
    "--line",
    "--line-2",
    "--glass-bg",
    "--glass-border",
    "--glass-shadow",
    "--fg",
    "--fg-2",
    "--fg-3",
    "--accent",
    "--on-accent",
    "--attn",
    "--attn-soft",
    "--attn-line",
    "--ok",
    "--ok-muted",
    "--ok-soft",
    "--sched",
    "--sched-soft",
    "--danger",
})

ALLOWED_PALETTE_KEYS: frozenset[str] = frozenset({
    "plaqueBg",
    "plaqueBorder",
    "plaqueText",
    "plaqueSub",
    "pillBg",
    "pillBorder",
    "pillText",
    "shadow",
    "ok",
    "warn",
    "danger",
    "sched",
    "amber",
    "amberGlow",
    "pendingBadgeBg",
    "unreadBadgeBg",
    "badgeStroke",
    "selectRing",
    "waterOk",
    "waterWarn",
    "waterDanger",
})

ALLOWED_SCENE_LABEL_KEYS: frozenset[str] = frozenset({
    "siloCard",
    "siloTooltip",
    "troughCard",
    "troughTooltip",
    "troughDesc",
    "barn",
    "barnTooltip",
    "barnDropHover",
    "barnDropHint",
    "mailbox",
    "mailboxTooltip",
    "pending",
    "postcardBrand",
    "scene",
    "meadow",
    "topicUnit",
    "topicCounter",
    "sheepUnit",
    "sheepLabel",
    "sheepCounter",
    "hero",
    "rally",
})

ALLOWED_BUBBLE_KEYS: frozenset[str] = frozenset({
    "sheep",
    "idle",
    "poke",
    "working",
    "graze",
    "rest",
    "done",
    "attention",
    "rally",
    "hero",
})

ALLOWED_COAT_IDS: frozenset[str] = frozenset({
    "border-collie",
    "shiba",
    "husky",
    "russian-blue",
    "ragdoll",
    "black-cat",
})

ALLOWED_SPRITE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$", re.ASCII)
SAFE_CSS_VALUE_RE = re.compile(r"^[#a-zA-Z0-9(),.%\s+-]{1,140}$")
SAFE_COLOR_RE = re.compile(r"^[#a-zA-Z0-9(),.%\s+-]{1,64}$")
SAFE_FILTER_RE = re.compile(r"^[a-zA-Z0-9(),.%\s-]{1,180}$")
CSS_DANGEROUS_RE = re.compile(r"(?:url\s*\(|expression\s*\(|javascript:|@import|[;{}<>\\])", re.I)

BUILTIN_SKIN_SUMMARIES: tuple[dict[str, Any], ...] = (
    {
        "id": "pasture",
        "name": "水彩草原",
        "shortName": "草原",
        "description": "原版手绘水彩田园牧场",
        "author": "collie-pasture",
        "version": "1.0.0",
        "source": "builtin",
        "games": {
            "herding": {"supported": True},
            "leapfrog": {"supported": True},
            "counting": {"supported": True},
        },
    },
    {
        "id": "shanshui",
        "name": "中国山水画",
        "shortName": "山水",
        "description": "宣纸水墨 · 淡青绿山水",
        "author": "collie-pasture",
        "version": "1.0.0",
        "source": "builtin",
        "audio": {
            "preset": "shanshui",
        },
        "pet": {
            "sheetLayout": "sheet-2x4",
            "variants": [
                {
                    "id": "collie",
                    "name": "水墨牧犬",
                    "icon": "犬",
                    "iconType": "text",
                    "sprite": "./assets/skins/shanshui/sprites/collie-sheet.webp",
                    "sleepSprite": "./assets/skins/shanshui/sprites/collie-sleep.webp",
                    "sheetLayout": "sheet-2x4",
                    "baseHeight": 132,
                    "sleepHeight": 74,
                    "playerLabel": "水墨牧犬",
                    "actionCallout": "轻吠引路，墨客归院！",
                    "jumpCallouts": ["踏云一跃！", "身轻如燕~", "潇洒越羊！", "凌波微步！"],
                    "tumbleCallouts": ["失足扑地矣！", "眼冒金星~", "哎呀绊了一跤！", "晕头转向~"],
                },
                {
                    "id": "crane",
                    "name": "丹顶仙鹤",
                    "icon": "鹤",
                    "iconType": "text",
                    "sprite": "./assets/skins/shanshui/sprites/pet-crane.webp",
                    "sheetLayout": "single",
                    "baseHeight": 146,
                    "playerLabel": "丹顶仙鹤",
                    "actionCallout": "清唳一声，诸君入画！",
                    "jumpCallouts": ["振翅凌云！", "鹤影翩跹~", "御风越岭！", "扶摇直上！"],
                    "tumbleCallouts": ["羽翼微乱！", "哎呀落羽飘飘~", "险些踩滑苔石！", "仙鹤打了个趔趄~"],
                },
                {
                    "id": "swordsman",
                    "name": "青衫剑客",
                    "icon": "剑",
                    "iconType": "text",
                    "sprite": "./assets/skins/shanshui/sprites/pet-swordsman.webp",
                    "sheetLayout": "single",
                    "baseHeight": 142,
                    "playerLabel": "青衫剑客",
                    "actionCallout": "青衫仗剑，诸位请随行！",
                    "jumpCallouts": ["御剑踏青云！", "剑气凌空~", "轻功草上飞！", "一剑霜寒越平川！"],
                    "tumbleCallouts": ["哎呀！剑鞘绊住衣摆！", "青衫沾了半身露水…", "少侠轻功岔了半口气~", "莫笑！石阶青苔太滑！"],
                },
                {
                    "id": "angler",
                    "name": "蓑笠隐士",
                    "icon": "笠",
                    "iconType": "text",
                    "sprite": "./assets/skins/shanshui/sprites/pet-angler.webp",
                    "sheetLayout": "single",
                    "baseHeight": 138,
                    "playerLabel": "蓑笠垂钓隐士",
                    "actionCallout": "独钓寒江，闲看云起~",
                    "jumpCallouts": ["一苇渡江！", "蓑衣拂风起~", "竹竿点水轻跃！", "闲云野鹤般自在！"],
                    "tumbleCallouts": ["哎哟！斗笠歪了半寸！", "鱼篓差点打翻啦~", "蓑衣挂住竹枝矣！", "老翁踩滑青石板~"],
                },
                {
                    "id": "panda",
                    "name": "墨竹熊猫",
                    "icon": "竹",
                    "iconType": "text",
                    "sprite": "./assets/skins/shanshui/sprites/pet-panda.webp",
                    "sheetLayout": "single",
                    "baseHeight": 132,
                    "playerLabel": "墨竹熊猫",
                    "actionCallout": "啃竹听风，墨韵满园~",
                    "jumpCallouts": ["圆滚滚飞跃！", "抱竹凌空翻~", "墨团轻盈一跳！", "竹影腾挪！"],
                    "tumbleCallouts": ["咕噜噜滚成一团啦！", "竹笋掉草丛里了~", "哎呀肚皮着地！", "圆滚滚站不起来咯~"],
                },
            ],
        },
        "games": {
            "herding": {"supported": True},
            "leapfrog": {"supported": True},
            "counting": {"supported": True},
        },
    },
)


def resolve_skins_dir(root: Path, explicit: Path | None = None) -> Path:
    """Resolve external skins root directory (explicit > env override > ~/.collie/collie-pasture/skins)."""
    if explicit is not None:
        return Path(explicit).expanduser()
    env_override = os.environ.get(SKINS_ENV_VAR, "").strip()
    if env_override:
        return Path(env_override).expanduser()
    return service.data_root(root) / "skins"


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def _clean_str(val: Any, max_len: int = 120) -> str:
    if not isinstance(val, str):
        return ""
    return val.strip()[:max_len]


def _clean_num(val: Any, lo: float, hi: float) -> float | None:
    if type(val) not in (int, float) or not math.isfinite(val):
        return None
    if val < lo or val > hi:
        return None
    return float(val)


def _clean_css_value(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if not s or CSS_DANGEROUS_RE.search(s):
        return None
    if not SAFE_CSS_VALUE_RE.fullmatch(s):
        return None
    return s


def _clean_color(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if not s or CSS_DANGEROUS_RE.search(s):
        return None
    if not SAFE_COLOR_RE.fullmatch(s):
        return None
    return s


def _clean_filter(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if not s or CSS_DANGEROUS_RE.search(s):
        return None
    if not SAFE_FILTER_RE.fullmatch(s):
        return None
    return s


def _normalize_rel_asset(raw: Any, allowed_mimes: dict[str, str] | None = None) -> str | None:
    """Validate and normalize a relative asset path inside a skin pack."""
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s or len(s) > 256:
        return None
    if s.startswith("./"):
        s = s[2:]
    if (
        not s
        or s.startswith("/")
        or "\\" in s
        or "\x00" in s
        or "?" in s
        or "#" in s
        or ":" in s
    ):
        return None
    parts = s.split("/")
    if any(not p or p in (".", "..") for p in parts):
        return None
    mimes = ALLOWED_ASSET_MIME if allowed_mimes is None else allowed_mimes
    ext = Path(parts[-1]).suffix.lower()
    if ext not in mimes:
        return None
    return "/".join(parts)


def resolve_external_skin_asset(
    skins_dir: Path,
    skin_id: str,
    rel_asset: str,
    *,
    allowed_mimes: dict[str, str] | None = None,
) -> tuple[Path, str] | None:
    """Resolve an external skin static asset (image or audio) with strict realpath confinement & whitelist.

    Returns (resolved_path, mime_type) if valid and readable, else None.
    """
    if not isinstance(skin_id, str) or not SKIN_ID_RE.fullmatch(skin_id) or skin_id in BUILTIN_SKIN_IDS:
        return None
    mimes = ALLOWED_ASSET_MIME if allowed_mimes is None else allowed_mimes
    norm_rel = _normalize_rel_asset(rel_asset, allowed_mimes=mimes)
    if norm_rel is None:
        return None
    try:
        if not skins_dir.exists() or not skins_dir.is_dir():
            return None
        skins_root = skins_dir.resolve(strict=True)
        skin_dir_raw = skins_root / skin_id
        skin_dir = skin_dir_raw.resolve(strict=True)
        if skin_dir == skins_root or not _is_within(skin_dir, skins_root) or not skin_dir.is_dir():
            return None
        manifest_path = (skin_dir / "skin.json").resolve(strict=True)
        if not _is_within(manifest_path, skin_dir):
            return None
        manifest_st = os.stat(manifest_path)
        if (
            not stat.S_ISREG(manifest_st.st_mode)
            or manifest_st.st_size <= 0
            or manifest_st.st_size > MAX_MANIFEST_BYTES
        ):
            return None
        target = (skin_dir / norm_rel).resolve(strict=True)
        if not _is_within(target, skin_dir) or target == skin_dir:
            return None
        st = os.stat(target)
        if not stat.S_ISREG(st.st_mode):
            return None
        if st.st_size <= 0 or st.st_size > MAX_ASSET_BYTES:
            return None
        mime = mimes.get(target.suffix.lower())
        if not mime:
            return None
        return target, mime
    except OSError:
        return None


def _resolve_asset_url(
    skins_dir: Path,
    skin_id: str,
    raw_rel: Any,
    *,
    allowed_mimes: dict[str, str] | None = None,
) -> str | None:
    mimes = ALLOWED_IMAGE_MIME if allowed_mimes is None else allowed_mimes
    norm = _normalize_rel_asset(raw_rel, allowed_mimes=mimes)
    if norm is None:
        return None
    if resolve_external_skin_asset(skins_dir, skin_id, norm, allowed_mimes=mimes) is None:
        return None
    return f"./skins/{skin_id}/{norm}"


def _resolve_audio_url(skins_dir: Path, skin_id: str, raw_rel: Any) -> str | None:
    return _resolve_asset_url(skins_dir, skin_id, raw_rel, allowed_mimes=ALLOWED_AUDIO_MIME)


def _clean_bgm_volume(val: Any) -> float:
    if type(val) not in (int, float) or not math.isfinite(val):
        return DEFAULT_BGM_VOLUME
    return round(max(MIN_BGM_VOLUME, min(MAX_BGM_VOLUME, float(val))), 4)


def _clean_bgm_title(val: Any) -> str:
    if not isinstance(val, str):
        return ""
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", " ", val).strip()
    return cleaned[:MAX_BGM_TITLE_LEN]


def _sanitize_bgm_playlist(raw_audio: dict[str, Any], skins_dir: Path, skin_id: str) -> list[dict[str, str]]:
    """Sanitize optional audio.bgm (str/obj/list) and audio.bgmList (list) into a deduped playlist."""
    raw_entries: list[Any] = []
    raw_bgm = raw_audio.get("bgm")
    if isinstance(raw_bgm, (str, dict)):
        raw_entries.append(raw_bgm)
    elif isinstance(raw_bgm, list):
        raw_entries.extend(raw_bgm)
    raw_bgm_list = raw_audio.get("bgmList")
    if isinstance(raw_bgm_list, list):
        raw_entries.extend(raw_bgm_list)

    playlist: list[dict[str, str]] = []
    seen: dict[str, int] = {}
    for entry in raw_entries:
        if isinstance(entry, str):
            raw_src: Any = entry
            raw_title: Any = ""
        elif isinstance(entry, dict):
            raw_src = entry.get("src")
            raw_title = entry.get("title")
        else:
            continue
        url = _resolve_audio_url(skins_dir, skin_id, raw_src)
        if not url:
            continue
        title = _clean_bgm_title(raw_title)
        if url in seen:
            idx = seen[url]
            if not playlist[idx]["title"] and title:
                playlist[idx]["title"] = title
            continue
        if len(playlist) >= MAX_BGM_PLAYLIST_ITEMS:
            continue
        seen[url] = len(playlist)
        playlist.append({"src": url, "title": title})
    return playlist


def _sanitize_audio(raw_audio: Any, skins_dir: Path, skin_id: str) -> dict[str, Any] | None:
    """Sanitize optional skin audio config: preset name + verified relative audio file paths + optional BGM playlist."""
    if not isinstance(raw_audio, dict):
        return None
    out: dict[str, Any] = {}
    preset = _clean_str(raw_audio.get("preset"), 32).lower()
    if preset in ALLOWED_AUDIO_PRESETS:
        out["preset"] = preset
    raw_files = raw_audio.get("files")
    if isinstance(raw_files, dict):
        clean_files: dict[str, str] = {}
        for ev_raw, rel_path in raw_files.items():
            if not isinstance(ev_raw, str):
                continue
            ev = ev_raw.strip().lower()
            if ev not in ALLOWED_AUDIO_FILE_KEYS:
                continue
            url = _resolve_audio_url(skins_dir, skin_id, rel_path)
            if url:
                clean_files[ev] = url
        if clean_files:
            out["files"] = clean_files
    raw_score_combo = raw_audio.get("scoreCombo")
    if isinstance(raw_score_combo, list):
        clean_combo: list[str] = []
        for rel_path in raw_score_combo:
            if len(clean_combo) >= MAX_SCORE_COMBO_ITEMS:
                break
            url = _resolve_audio_url(skins_dir, skin_id, rel_path)
            if url:
                clean_combo.append(url)
        if clean_combo:
            out["scoreCombo"] = clean_combo
    bgm_playlist = _sanitize_bgm_playlist(raw_audio, skins_dir, skin_id)
    if bgm_playlist:
        out["bgm"] = bgm_playlist[0]["src"]
        out["bgmPlaylist"] = bgm_playlist
        out["bgmVolume"] = _clean_bgm_volume(raw_audio.get("bgmVolume"))
    return out or None


def _sanitize_theme(raw_theme: Any) -> dict[str, dict[str, str]] | None:
    if not isinstance(raw_theme, dict):
        return None
    out: dict[str, dict[str, str]] = {}
    for mode in ("light", "dark"):
        src = raw_theme.get(mode)
        if not isinstance(src, dict):
            continue
        clean_vars: dict[str, str] = {}
        for k, v in src.items():
            if k in ALLOWED_CSS_VARS:
                cv = _clean_css_value(v)
                if cv is not None:
                    clean_vars[k] = cv
        if clean_vars:
            out[mode] = clean_vars
    return out or None


def _sanitize_palettes(raw_palettes: Any) -> dict[str, dict[str, str]] | None:
    if not isinstance(raw_palettes, dict):
        return None
    out: dict[str, dict[str, str]] = {}
    for mode in ("light", "dark"):
        src = raw_palettes.get(mode)
        if not isinstance(src, dict):
            continue
        clean_pal: dict[str, str] = {}
        for k, v in src.items():
            if k in ALLOWED_PALETTE_KEYS:
                cc = _clean_color(v)
                if cc is not None:
                    clean_pal[k] = cc
        if clean_pal:
            out[mode] = clean_pal
    return out or None


def _sanitize_pet(raw_pet: Any, skins_dir: Path, skin_id: str) -> dict[str, Any]:
    if not isinstance(raw_pet, dict):
        return {}
    out: dict[str, Any] = {}
    layout = _clean_str(raw_pet.get("sheetLayout"), 24)
    if layout in ("sheet-2x4", "single"):
        out["sheetLayout"] = layout
    num_specs = (
        ("baseHeight", 48, 280),
        ("sleepHeight", 32, 200),
        ("anchorY", 0.3, 1.2),
        ("hitWidthRatio", 0.3, 1.4),
        ("hitHeightRatio", 0.3, 1.4),
        ("shadowRx", 12, 120),
        ("shadowRxSleep", 12, 120),
        ("shadowRy", 4, 48),
        ("shadowRySleep", 4, 48),
        ("runBob", 0, 20),
    )
    for field, lo, hi in num_specs:
        n = _clean_num(raw_pet.get(field), lo, hi)
        if n is not None:
            out[field] = n
    single_url = _resolve_asset_url(skins_dir, skin_id, raw_pet.get("sprite"))
    if single_url:
        out["sprite"] = single_url
    raw_filters = raw_pet.get("coatFilters")
    if isinstance(raw_filters, dict):
        clean_filters: dict[str, str] = {}
        for cid, fval in raw_filters.items():
            if cid in ALLOWED_COAT_IDS:
                cf = _clean_filter(fval)
                if cf is not None:
                    clean_filters[cid] = cf
        if clean_filters:
            out["coatFilters"] = clean_filters
    raw_variants = raw_pet.get("variants")
    if isinstance(raw_variants, list):
        variants: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for item in raw_variants[:MAX_PET_VARIANTS]:
            if not isinstance(item, dict):
                continue
            vid = _clean_str(item.get("id"), 48).lower()
            if not vid or not ALLOWED_SPRITE_KEY_RE.fullmatch(vid) or vid in seen_ids:
                continue
            sprite_url = _resolve_asset_url(skins_dir, skin_id, item.get("sprite"))
            if not sprite_url:
                continue
            vname = _clean_str(item.get("name"), 32) or vid
            v_entry: dict[str, Any] = {
                "id": vid,
                "name": vname,
                "sprite": sprite_url,
            }
            raw_icon = item.get("icon")
            if isinstance(raw_icon, str) and raw_icon.strip():
                icon_asset = _resolve_asset_url(skins_dir, skin_id, raw_icon)
                if icon_asset:
                    v_entry["icon"] = icon_asset
                    v_entry["iconType"] = "image"
                else:
                    v_entry["icon"] = raw_icon.strip()[:8]
                    v_entry["iconType"] = "text"
            for opt_key in ("sleepSprite", "jumpSprite", "tumbleSprite"):
                opt_url = _resolve_asset_url(skins_dir, skin_id, item.get(opt_key))
                if opt_url:
                    v_entry[opt_key] = opt_url
            v_layout = _clean_str(item.get("sheetLayout"), 24)
            if v_layout in ("sheet-2x4", "single"):
                v_entry["sheetLayout"] = v_layout
            for field, lo, hi in num_specs:
                nv = _clean_num(item.get(field), lo, hi)
                if nv is not None:
                    v_entry[field] = nv
            plabel = _clean_str(item.get("playerLabel"), 32)
            if plabel:
                v_entry["playerLabel"] = plabel
            acallout = _clean_str(item.get("actionCallout"), 64)
            if acallout:
                v_entry["actionCallout"] = acallout
            for list_field in ("jumpCallouts", "tumbleCallouts"):
                raw_list = item.get(list_field)
                if isinstance(raw_list, list):
                    cleaned = [_clean_str(x, 64) for x in raw_list[:MAX_CALLOUTS]]
                    cleaned = [x for x in cleaned if x]
                    if cleaned:
                        v_entry[list_field] = cleaned
            seen_ids.add(vid)
            variants.append(v_entry)
        if variants:
            out["variants"] = variants
    return out


def _sanitize_sheep(raw_sheep: Any, skins_dir: Path, skin_id: str, sprites_out: dict[str, str]) -> dict[str, Any]:
    if not isinstance(raw_sheep, dict):
        return {}
    out: dict[str, Any] = {}
    layout = _clean_str(raw_sheep.get("sheetLayout"), 24)
    if layout in ("quadruped", "bipedal-2x4", "single"):
        out["sheetLayout"] = layout
    num_specs = (
        ("baseHeight", 48, 260),
        ("anchorY", 0.3, 1.2),
        ("restAnchorY", 0.3, 1.2),
        ("hitWidthRatio", 0.3, 1.4),
        ("hitHeightRatio", 0.3, 1.4),
        ("restHitHeightRatio", 0.3, 1.4),
        ("shadowRx", 12, 110),
        ("shadowRxRest", 12, 110),
        ("shadowRy", 4, 42),
        ("runBob", 0, 20),
    )
    for field, lo, hi in num_specs:
        n = _clean_num(raw_sheep.get(field), lo, hi)
        if n is not None:
            out[field] = n
    single_url = _resolve_asset_url(skins_dir, skin_id, raw_sheep.get("sprite"))
    if single_url:
        out["sprite"] = single_url
    raw_chars = raw_sheep.get("characters")
    if not isinstance(raw_chars, list):
        raw_chars = raw_sheep.get("variants")
    if isinstance(raw_chars, list):
        chars: list[dict[str, str]] = []
        seen_ids: set[str] = set()
        for item in raw_chars[:MAX_CHARACTERS]:
            if not isinstance(item, dict):
                continue
            cid = _clean_str(item.get("id"), 48).lower()
            if not cid or not ALLOWED_SPRITE_KEY_RE.fullmatch(cid) or cid in seen_ids:
                continue
            cname = _clean_str(item.get("name"), 32) or cid
            sheet_key = _clean_str(item.get("sheetKey"), 64) or f"sheep-{cid}"
            if not ALLOWED_SPRITE_KEY_RE.fullmatch(sheet_key):
                sheet_key = f"sheep-{cid}"
            sprite_url = _resolve_asset_url(skins_dir, skin_id, item.get("sprite"))
            if sprite_url:
                sprites_out[sheet_key] = sprite_url
            elif sheet_key not in sprites_out:
                continue
            role = _clean_str(item.get("role") or item.get("pref"), 16).lower()
            if role not in ("normal", "agile", "nap"):
                role = "normal"
            seen_ids.add(cid)
            chars.append({
                "id": cid,
                "name": cname,
                "sheetKey": sheet_key,
                "role": role,
            })
        if chars:
            out["characters"] = chars
    return out


def _sanitize_scene(raw_scene: Any) -> dict[str, Any]:
    if not isinstance(raw_scene, dict):
        return {}
    out: dict[str, Any] = {}
    wh = raw_scene.get("windmillHub")
    if isinstance(wh, dict):
        hx = _clean_num(wh.get("hubX"), 0, 1920)
        hy = _clean_num(wh.get("hubY"), 0, 1080)
        bs = _clean_num(wh.get("bladeSize"), 40, 420)
        if hx is not None and hy is not None and bs is not None:
            out["windmillHub"] = {"hubX": hx, "hubY": hy, "bladeSize": bs}
    moon = raw_scene.get("moon")
    if isinstance(moon, dict):
        mx = _clean_num(moon.get("x"), 0, 1920)
        my = _clean_num(moon.get("y"), 0, 1080)
        if mx is not None and my is not None:
            out["moon"] = {"x": mx, "y": my}
    lanterns = raw_scene.get("lanterns")
    if isinstance(lanterns, list):
        clean_lanterns = []
        for item in lanterns[:12]:
            if not isinstance(item, dict):
                continue
            lx = _clean_num(item.get("x"), 0, 1920)
            ly = _clean_num(item.get("y"), 0, 1080)
            lr = _clean_num(item.get("r"), 10, 260)
            lp = _clean_num(item.get("phase", 0), 0, 100)
            if lx is not None and ly is not None and lr is not None:
                clean_lanterns.append({"x": lx, "y": ly, "r": lr, "phase": lp or 0.0})
        out["lanterns"] = clean_lanterns

    foliage = _clean_str(raw_scene.get("foliageStyle"), 24).lower()
    if foliage in ("meadow", "shanshui", "cartoon", "none"):
        out["foliageStyle"] = foliage
    cloud = _clean_str(raw_scene.get("cloudStyle"), 24).lower()
    if cloud in ("watercolor", "ink", "cartoon"):
        out["cloudStyle"] = cloud
    leaf = _clean_str(raw_scene.get("leafStyle"), 24).lower()
    if leaf in ("meadow", "bamboo"):
        out["leafStyle"] = leaf
    badge_acc = _clean_str(raw_scene.get("gameBadgeAccent"), 16).lower()
    if badge_acc in ("ok", "attn"):
        out["gameBadgeAccent"] = badge_acc

    for color_key in ("clockColor", "clockTrim", "dayBgFallback", "nightBgFallback"):
        cc = _clean_color(raw_scene.get(color_key))
        if cc is not None:
            out[color_key] = cc

    raw_landmarks = raw_scene.get("landmarks")
    if isinstance(raw_landmarks, dict):
        landmarks_out: dict[str, Any] = {}

        def _clean_box(raw_box: Any, extra_xy_pairs: tuple[tuple[str, str], ...] = ()) -> dict[str, Any]:
            if not isinstance(raw_box, dict):
                return {}
            res: dict[str, Any] = {}
            for kx, ky in (("x", "y"), ("w", "h"), *extra_xy_pairs):
                vx = _clean_num(raw_box.get(kx), 0, 1920)
                vy = _clean_num(raw_box.get(ky), 0, 1080)
                if vx is not None:
                    res[kx] = vx
                if vy is not None:
                    res[ky] = vy
            return res

        for lm_key, pairs in (
            ("barn", (("badgeX", "badgeY"),)),
            ("bowl", (("badgeX", "badgeY"),)),
            ("mailbox", (("footX", "footY"),)),
        ):
            cleaned = _clean_box(raw_landmarks.get(lm_key), pairs)
            if cleaned:
                landmarks_out[lm_key] = cleaned

        raw_pen = raw_landmarks.get("pen")
        if isinstance(raw_pen, dict):
            pen_clean = _clean_box(raw_pen, (("signX", "signY"), ("roofSignX", "roofSignY"), ("badgeX", "badgeY")))
            raw_spots = raw_pen.get("haySpots") if isinstance(raw_pen.get("haySpots"), list) else raw_pen.get("restSpots")
            if isinstance(raw_spots, list):
                spots_out = []
                for sp in raw_spots[:4]:
                    if not isinstance(sp, dict):
                        continue
                    sx = _clean_num(sp.get("x"), 0, 1920)
                    sy = _clean_num(sp.get("y"), 0, 1080)
                    if sx is None or sy is None:
                        continue
                    sc = _clean_num(sp.get("scale"), 0.35, 1.4)
                    spot_obj: dict[str, Any] = {"x": sx, "y": sy}
                    if sc is not None:
                        spot_obj["scale"] = sc
                    spots_out.append(spot_obj)
                if spots_out:
                    pen_clean["haySpots"] = spots_out
            if pen_clean:
                landmarks_out["pen"] = pen_clean

        if landmarks_out:
            out["landmarks"] = landmarks_out

    raw_labels = raw_scene.get("labels")
    if isinstance(raw_labels, dict):
        labels: dict[str, str] = {}
        for lk, lv in raw_labels.items():
            if lk in ALLOWED_SCENE_LABEL_KEYS:
                cs = _clean_str(lv, 96)
                if cs:
                    labels[lk] = cs
        if labels:
            out["labels"] = labels
    return out


def _sanitize_bubbles(raw_bubbles: Any, raw_callouts: Any = None) -> dict[str, list[str]]:
    """Sanitize optional overhead speech bubble / callout lexicons from skin.json."""
    out: dict[str, list[str]] = {}
    for src in (raw_callouts, raw_bubbles):
        if not isinstance(src, dict):
            continue
        for bk, bv in src.items():
            if not isinstance(bk, str) or bk not in ALLOWED_BUBBLE_KEYS:
                continue
            items: list[str] = []
            if isinstance(bv, str):
                cs = _clean_str(bv, 48)
                if cs:
                    items.append(cs)
            elif isinstance(bv, list):
                for entry in bv[:12]:
                    if isinstance(entry, str):
                        cs = _clean_str(entry, 48)
                        if cs and cs not in items:
                            items.append(cs)
            if items:
                out[bk] = items
    return out


def _sanitize_games(raw_games: Any, skins_dir: Path, skin_id: str) -> dict[str, Any]:
    """Sanitize optional per-game compatibility declarations.

    Missing `games` or missing/false `supported` explicitly defaults to unsupported.
    """
    if not isinstance(raw_games, dict):
        return {}
    out: dict[str, Any] = {}
    for gid_raw, gcfg in raw_games.items():
        if not isinstance(gid_raw, str) or not ALLOWED_SPRITE_KEY_RE.fullmatch(gid_raw.strip().lower()):
            continue
        gid = gid_raw.strip().lower()
        if not isinstance(gcfg, dict):
            continue
        supported = gcfg.get("supported") is True
        entry: dict[str, Any] = {"supported": supported}
        if not supported:
            reason = _clean_str(gcfg.get("reason"), 120)
            if reason:
                entry["reason"] = reason
            out[gid] = entry
            continue

        str_fields = (
            "title",
            "shortTitle",
            "subtitle",
            "playerLabel",
            "goalLabel",
            "goalCountPrefix",
            "caughtStatLabel",
            "actionLabel",
            "actionCallout",
            "scoreVerb",
            "scorePopupVerb",
            "respawnCallout",
            "wakeCallout",
            "waveBannerTemplate",
            "agileTag",
            "napTag",
            "normalTag",
            "decoyLabel",
            "decoySprite",
            "decoyAccessory",
            "decoyHint",
            "answerPrompt",
            "revealTemplate",
            "roundBannerTemplate",
            "perfectCallout",
            "closeCallout",
            "missCallout",
        )
        for sf in str_fields:
            cs = _clean_str(gcfg.get(sf), 120)
            if cs:
                entry[sf] = cs

        color_fields = (
            "goalRingColor",
            "goalFillLight",
            "goalFillDark",
            "waveColor",
            "calloutAccent",
            "accentColor",
            "decoyAccent",
            "jumpRingColor",
            "tumbleColor",
        )
        for cf in color_fields:
            cc = _clean_color(gcfg.get(cf))
            if cc:
                entry[cf] = cc

        for bf in ("showCharacterTags", "prefixCharacterName"):
            if isinstance(gcfg.get(bf), bool):
                entry[bf] = gcfg[bf]

        for nf, lo, hi in (("playerBaseHeight", 48, 280), ("playerHeadTopRatio", 0.4, 1.2)):
            nv = _clean_num(gcfg.get(nf), lo, hi)
            if nv is not None:
                entry[nf] = nv

        for list_field in ("catchCallouts", "jumpCallouts", "tumbleCallouts"):
            raw_list = gcfg.get(list_field)
            if isinstance(raw_list, list):
                cleaned = [_clean_str(x, 64) for x in raw_list[:MAX_CALLOUTS]]
                cleaned = [x for x in cleaned if x]
                if cleaned:
                    entry[list_field] = cleaned

        raw_verdicts = gcfg.get("verdicts")
        if isinstance(raw_verdicts, list):
            verdicts = []
            for v in raw_verdicts[:MAX_VERDICTS]:
                if not isinstance(v, dict):
                    continue
                vtitle = _clean_str(v.get("title"), 64)
                if not vtitle:
                    continue
                item: dict[str, Any] = {
                    "minScore": int(_clean_num(v.get("minScore", 0), 0, 1_000_000) or 0),
                    "title": vtitle,
                    "subtitle": _clean_str(v.get("subtitle"), 160),
                }
                mc = _clean_num(v.get("minCaught"), 0, 100_000)
                if mc is not None:
                    item["minCaught"] = int(mc)
                verdicts.append(item)
            if verdicts:
                entry["verdicts"] = verdicts

        raw_practice = gcfg.get("practiceSheep")
        if isinstance(raw_practice, list):
            practice = []
            for idx, ps in enumerate(raw_practice[:MAX_PRACTICE_SHEEP]):
                if not isinstance(ps, dict):
                    continue
                px = _clean_num(ps.get("x"), 100, 1820)
                py = _clean_num(ps.get("y"), 360, 1000)
                if px is None or py is None:
                    continue
                p_item: dict[str, Any] = {
                    "key": _clean_str(ps.get("key"), 48) or f"__practice_{idx + 1}",
                    "title": _clean_str(ps.get("title"), 48) or f"练习小羊 {idx + 1}",
                    "x": px,
                    "y": py,
                    "scale": _clean_num(ps.get("scale", 0.9), 0.5, 1.3) or 0.9,
                    "dir": ps.get("dir") if ps.get("dir") in ("SE", "SW", "NE", "NW") else "SE",
                    "isPractice": True,
                }
                cid = _clean_str(ps.get("characterId"), 48).lower()
                if cid and ALLOWED_SPRITE_KEY_RE.fullmatch(cid):
                    p_item["characterId"] = cid
                practice.append(p_item)
            if practice:
                entry["practiceSheep"] = practice

        raw_gsprites = gcfg.get("sprites")
        if isinstance(raw_gsprites, dict):
            gsprites: dict[str, str] = {}
            for sk, sv in raw_gsprites.items():
                if isinstance(sk, str) and ALLOWED_SPRITE_KEY_RE.fullmatch(sk):
                    url = _resolve_asset_url(skins_dir, skin_id, sv)
                    if url:
                        gsprites[sk] = url
            if gsprites:
                entry["sprites"] = gsprites

        out[gid] = entry
    return out


def load_external_skin_manifest(skins_dir: Path, skin_id: str) -> dict[str, Any] | None:
    """Safely load and sanitize a single external skin.json from <skins_dir>/<skin_id>/skin.json."""
    if not SKIN_ID_RE.fullmatch(skin_id) or skin_id in BUILTIN_SKIN_IDS:
        return None
    try:
        skins_root = skins_dir.resolve(strict=True)
        skin_dir = (skins_root / skin_id).resolve(strict=True)
        if skin_dir == skins_root or not _is_within(skin_dir, skins_root) or not skin_dir.is_dir():
            return None
        manifest_path = (skin_dir / "skin.json").resolve(strict=True)
        if not _is_within(manifest_path, skin_dir):
            return None
        st = os.stat(manifest_path)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MAX_MANIFEST_BYTES:
            return None
        raw_bytes = manifest_path.read_bytes()
        if len(raw_bytes) > MAX_MANIFEST_BYTES:
            return None
        data = json.loads(raw_bytes.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        return None

    if not isinstance(data, dict):
        return None

    declared_id = data.get("id")
    if declared_id is not None:
        if not isinstance(declared_id, str) or declared_id.strip().lower() != skin_id:
            return None

    name = _clean_str(data.get("name") or data.get("label"), 48) or skin_id
    short_name = _clean_str(data.get("shortName") or data.get("shortLabel"), 16) or name[:4]
    description = _clean_str(data.get("description") or data.get("subtitle"), 120)
    author = _clean_str(data.get("author"), 48)
    version = _clean_str(data.get("version"), 24)

    # Icon can be a short symbol/text OR a relative image asset inside the skin pack
    icon_val = ""
    icon_type = "text"
    raw_icon = data.get("icon")
    if isinstance(raw_icon, str) and raw_icon.strip():
        icon_asset = _resolve_asset_url(skins_dir, skin_id, raw_icon)
        if icon_asset:
            icon_val = icon_asset
            icon_type = "image"
        else:
            icon_val = raw_icon.strip()[:8]

    swatch: list[str] = []
    if isinstance(data.get("swatch"), list):
        for col in data["swatch"][:4]:
            cc = _clean_color(col)
            if cc:
                swatch.append(cc)

    # Backdrops: day is primary; night falls back to day; fgMaskDay/fgMaskNight are optional (null when absent)
    raw_bd = data.get("backdrops") if isinstance(data.get("backdrops"), dict) else {}
    day_url = _resolve_asset_url(skins_dir, skin_id, raw_bd.get("day") or data.get("backdrop"))
    night_url = _resolve_asset_url(skins_dir, skin_id, raw_bd.get("night")) or day_url
    fg_day_url = _resolve_asset_url(skins_dir, skin_id, raw_bd.get("fgMaskDay"))
    fg_night_url = _resolve_asset_url(skins_dir, skin_id, raw_bd.get("fgMaskNight")) or fg_day_url

    backdrops: dict[str, str | None] = {}
    if day_url:
        backdrops["day"] = day_url
    if night_url:
        backdrops["night"] = night_url
    backdrops["fgMaskDay"] = fg_day_url
    backdrops["fgMaskNight"] = fg_night_url

    sprites: dict[str, str] = {}
    raw_sprites = data.get("sprites")
    if isinstance(raw_sprites, dict):
        for sk, sv in raw_sprites.items():
            if isinstance(sk, str) and ALLOWED_SPRITE_KEY_RE.fullmatch(sk):
                url = _resolve_asset_url(skins_dir, skin_id, sv)
                if url:
                    sprites[sk] = url

    pet = _sanitize_pet(data.get("pet"), skins_dir, skin_id)
    sheep = _sanitize_sheep(data.get("sheep"), skins_dir, skin_id, sprites)
    theme = _sanitize_theme(data.get("theme"))
    palettes = _sanitize_palettes(data.get("palettes"))
    scene = _sanitize_scene(data.get("scene"))
    # Also accept optional top-level facilities / ui label aliases when not explicitly set in scene.labels
    merged_labels = dict(scene.get("labels") or {})
    raw_fac = data.get("facilities")
    if isinstance(raw_fac, dict):
        fac_map = (
            ("pen", "barn"),
            ("barn", "barn"),
            ("scene", "scene"),
            ("meadow", "scene"),
            ("silo", "siloCard"),
            ("trough", "troughCard"),
            ("mailbox", "mailbox"),
        )
        for fk, lk in fac_map:
            if lk in merged_labels:
                continue
            fobj = raw_fac.get(fk)
            fval = fobj.get("label") or fobj.get("name") if isinstance(fobj, dict) else fobj
            cs = _clean_str(fval, 96)
            if cs:
                merged_labels[lk] = cs
    raw_ui = data.get("ui")
    if isinstance(raw_ui, dict):
        for uk, uv in raw_ui.items():
            if uk in ALLOWED_SCENE_LABEL_KEYS and uk not in merged_labels:
                cs = _clean_str(uv, 96)
                if cs:
                    merged_labels[uk] = cs
    if merged_labels:
        scene["labels"] = merged_labels

    bubbles = _sanitize_bubbles(data.get("bubbles"), data.get("callouts"))
    games = _sanitize_games(data.get("games"), skins_dir, skin_id)
    audio = _sanitize_audio(data.get("audio"), skins_dir, skin_id)

    # Convenience top-level coatFilters support in addition to pet.coatFilters
    coat_filters = pet.get("coatFilters")
    if not coat_filters and isinstance(data.get("coatFilters"), dict):
        cf_clean: dict[str, str] = {}
        for cid, fval in data["coatFilters"].items():
            if cid in ALLOWED_COAT_IDS:
                cf = _clean_filter(fval)
                if cf is not None:
                    cf_clean[cid] = cf
        if cf_clean:
            coat_filters = cf_clean

    manifest: dict[str, Any] = {
        "schema_version": 1,
        "id": skin_id,
        "name": name,
        "label": name,
        "shortName": short_name,
        "shortLabel": short_name,
        "description": description,
        "subtitle": description,
        "author": author,
        "version": version,
        "icon": icon_val,
        "iconType": icon_type,
        "source": "external",
        "swatch": swatch,
        "backdrops": backdrops,
        "sprites": sprites,
        "pet": pet,
        "sheep": sheep,
        "scene": scene,
        "games": games,
    }
    if theme:
        manifest["theme"] = theme
    if bubbles:
        manifest["bubbles"] = bubbles
    if palettes:
        manifest["palettes"] = palettes
    if coat_filters:
        manifest["coatFilters"] = coat_filters
    if audio:
        manifest["audio"] = audio
    return manifest


def discover_external_skins(skins_dir: Path) -> list[dict[str, Any]]:
    """Scan skins_dir for valid external skin packs, sorted deterministically by skin ID."""
    try:
        if not skins_dir.exists() or not skins_dir.is_dir():
            return []
        with os.scandir(skins_dir) as it:
            entries = sorted(it, key=lambda e: e.name)
    except OSError:
        return []

    found: list[dict[str, Any]] = []
    for entry in entries:
        if len(found) >= MAX_SKIN_COUNT:
            break
        sid = entry.name
        if not SKIN_ID_RE.fullmatch(sid) or sid in BUILTIN_SKIN_IDS:
            continue
        manifest = load_external_skin_manifest(skins_dir, sid)
        if manifest is not None:
            found.append(manifest)
    return found


def build_skins_catalog(skins_dir: Path) -> dict[str, Any]:
    """Return full skins catalog combining built-in summaries + hot-discovered external skin packs."""
    external = discover_external_skins(skins_dir)
    return {
        "schema_version": 1,
        "skins": [*BUILTIN_SKIN_SUMMARIES, *external],
    }
