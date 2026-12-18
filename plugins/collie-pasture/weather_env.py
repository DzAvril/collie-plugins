"""Environment, city search, pinned-location persistence, reverse geocoding & live weather for collie-pasture.

Data pipeline (zero API keys, short timeouts, 18-minute in-memory cache, graceful fallback):
  1. Location priority:
     - Priority 1 (pinned): Server-persisted pinned city (~/.collie/collie-pasture/location.json).
       Uses pinned lat/lon/name/timezone directly and completely bypasses IP geolocation & reverse geocoding.
     - Priority 2 (browser): Browser-provided ?lat=...&lon=... (rounded to 2 decimal places).
       Resolves city via coordinate-cached reverse geocoding:
       BigDataCloud (zh) -> Nominatim (zh-CN) -> built-in Haversine nearest city -> safe timezone fallback
       (never hard-mapping multi-city timezones like Asia/Shanghai to "上海").
     - Priority 3 (ip): IP geolocation fallback: ipwho.is -> ip-api.com -> wttr.in.
     - Priority 4 (local): System clock & timezone degraded fallback (never raises or blocks).
  2. City search:
     - Primary: Open-Meteo Geocoding API (language=zh, bounded timeout).
     - Fallback / supplement: Built-in China + global major cities table (supports Chinese, English, pinyin & region).
  3. Weather & solar window:
     - Primary: Open-Meteo (WMO weather_code, temperature_2m, apparent_temperature,
       relative_humidity_2m, cloud_cover, wind_speed_10m, is_day, sunrise/sunset, timezone).
     - Fallback: wttr.in JSON API.
     - Final degradation: local system clock & timezone + clear sky defaults.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import re
import secrets
import stat
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

CACHE_TTL_SEC = 18 * 60.0  # 18 minutes (within 15-20 min target)
REVGEO_ONLINE_TTL_SEC = 24 * 3600.0
REVGEO_FALLBACK_TTL_SEC = 5 * 60.0
REVGEO_MISS_TTL_SEC = 2 * 60.0
SEARCH_CACHE_TTL_SEC = 10 * 60.0
HTTP_TIMEOUT_SEC = 2.5
MAX_RESPONSE_BYTES = 256 * 1024
MAX_LOCATION_FILE_BYTES = 16 * 1024
MAX_CACHE_ENTRIES = 16
MAX_REVGEO_CACHE_ENTRIES = 64
MAX_SEARCH_CACHE_ENTRIES = 64
DEFAULT_NEAREST_RADIUS_KM = 120.0
USER_AGENT = "collie-pasture/0.4"

# Multi-city national timezones that must NEVER be hard-mapped to a single city name.
MULTI_CITY_TIMEZONES = frozenset({
    "Asia/Shanghai",
    "Asia/Chongqing",
    "Asia/Urumqi",
    "Asia/Harbin",
    "Asia/Kashgar",
    "PRC",
    "CTT",
})

# Compact single-city timezone -> friendly Chinese label (last-resort fallback only)
TZ_CITY_ZH: dict[str, str] = {
    "Asia/Hong_Kong": "香港",
    "Asia/Taipei": "台北",
    "Asia/Macau": "澳门",
    "Asia/Tokyo": "东京",
    "Asia/Seoul": "首尔",
    "Asia/Singapore": "新加坡",
    "Asia/Bangkok": "曼谷",
    "Asia/Dubai": "迪拜",
    "Europe/London": "伦敦",
    "Europe/Paris": "巴黎",
    "Europe/Berlin": "柏林",
    "Europe/Amsterdam": "阿姆斯特丹",
    "America/New_York": "纽约",
    "America/Los_Angeles": "洛杉矶",
    "America/Chicago": "芝加哥",
    "America/Toronto": "多伦多",
    "America/Vancouver": "温哥华",
    "Australia/Sydney": "悉尼",
    "Pacific/Auckland": "奥克兰",
}

PERIOD_LABELS: dict[str, str] = {
    "dawn": "清晨",
    "day": "白天",
    "dusk": "黄昏",
    "night": "夜晚",
}

# Built-in China + global major cities table for:
#  1. Fast, reliable city search fallback / supplement when Open-Meteo is slow or unreachable.
#  2. Offline Haversine nearest-neighbor reverse geocoding for browser lat/lon.
# Schema: (name, en, region, country, lat, lon, timezone, aliases)
_BUILTIN_CITY_ROWS: tuple[tuple[str, str, str, str, float, float, str, tuple[str, ...]], ...] = (
    # China — Tier-1, municipalities & provincial capitals
    ("北京", "Beijing", "北京", "中国", 39.9042, 116.4074, "Asia/Shanghai", ("bj", "peking")),
    ("上海", "Shanghai", "上海", "中国", 31.2304, 121.4737, "Asia/Shanghai", ("sh",)),
    ("杭州", "Hangzhou", "浙江", "中国", 30.2741, 120.1551, "Asia/Shanghai", ("hz",)),
    ("深圳", "Shenzhen", "广东", "中国", 22.5431, 114.0579, "Asia/Shanghai", ("sz",)),
    ("广州", "Guangzhou", "广东", "中国", 23.1291, 113.2644, "Asia/Shanghai", ("gz", "canton")),
    ("成都", "Chengdu", "四川", "中国", 30.6595, 104.0657, "Asia/Shanghai", ("cd",)),
    ("南京", "Nanjing", "江苏", "中国", 32.0603, 118.7969, "Asia/Shanghai", ("nj",)),
    ("苏州", "Suzhou", "江苏", "中国", 31.2989, 120.5853, "Asia/Shanghai", ("suzhou",)),
    ("重庆", "Chongqing", "重庆", "中国", 29.5630, 106.5516, "Asia/Shanghai", ("cq",)),
    ("武汉", "Wuhan", "湖北", "中国", 30.5928, 114.3055, "Asia/Shanghai", ("wh",)),
    ("西安", "Xi'an", "陕西", "中国", 34.3416, 108.9398, "Asia/Shanghai", ("xa", "xian")),
    ("天津", "Tianjin", "天津", "中国", 39.0842, 117.2010, "Asia/Shanghai", ("tj",)),
    ("长沙", "Changsha", "湖南", "中国", 28.2282, 112.9388, "Asia/Shanghai", ("cs",)),
    ("青岛", "Qingdao", "山东", "中国", 36.0671, 120.3826, "Asia/Shanghai", ("qd",)),
    ("厦门", "Xiamen", "福建", "中国", 24.4798, 118.0894, "Asia/Shanghai", ("xm", "amoy")),
    ("福州", "Fuzhou", "福建", "中国", 26.0745, 119.2965, "Asia/Shanghai", ("fz",)),
    ("宁波", "Ningbo", "浙江", "中国", 29.8683, 121.5440, "Asia/Shanghai", ("nb",)),
    ("郑州", "Zhengzhou", "河南", "中国", 34.7466, 113.6253, "Asia/Shanghai", ("zz",)),
    ("济南", "Jinan", "山东", "中国", 36.6512, 117.1201, "Asia/Shanghai", ("jn",)),
    ("合肥", "Hefei", "安徽", "中国", 31.8206, 117.2272, "Asia/Shanghai", ("hf",)),
    ("大连", "Dalian", "辽宁", "中国", 38.9140, 121.6147, "Asia/Shanghai", ("dl",)),
    ("沈阳", "Shenyang", "辽宁", "中国", 41.8057, 123.4315, "Asia/Shanghai", ("sy",)),
    ("哈尔滨", "Harbin", "黑龙江", "中国", 45.8038, 126.5350, "Asia/Shanghai", ("hrb",)),
    ("长春", "Changchun", "吉林", "中国", 43.8171, 125.3235, "Asia/Shanghai", ("cc",)),
    ("昆明", "Kunming", "云南", "中国", 25.0389, 102.7183, "Asia/Shanghai", ("km",)),
    ("贵阳", "Guiyang", "贵州", "中国", 26.6470, 106.6302, "Asia/Shanghai", ("gy",)),
    ("南宁", "Nanning", "广西", "中国", 22.8170, 108.3665, "Asia/Shanghai", ("nn",)),
    ("海口", "Haikou", "海南", "中国", 20.0440, 110.1999, "Asia/Shanghai", ("hk",)),
    ("三亚", "Sanya", "海南", "中国", 18.2528, 109.5119, "Asia/Shanghai", ("sanya",)),
    ("南昌", "Nanchang", "江西", "中国", 28.6820, 115.8579, "Asia/Shanghai", ("nc",)),
    ("太原", "Taiyuan", "山西", "中国", 37.8706, 112.5489, "Asia/Shanghai", ("ty",)),
    ("石家庄", "Shijiazhuang", "河北", "中国", 38.0428, 114.5149, "Asia/Shanghai", ("sjz",)),
    ("呼和浩特", "Hohhot", "内蒙古", "中国", 40.8424, 111.7492, "Asia/Shanghai", ("hhht",)),
    ("兰州", "Lanzhou", "甘肃", "中国", 36.0611, 103.8343, "Asia/Shanghai", ("lz",)),
    ("银川", "Yinchuan", "宁夏", "中国", 38.4872, 106.2309, "Asia/Shanghai", ("yc",)),
    ("西宁", "Xining", "青海", "中国", 36.6171, 101.7782, "Asia/Shanghai", ("xn",)),
    ("乌鲁木齐", "Urumqi", "新疆", "中国", 43.8256, 87.6168, "Asia/Urumqi", ("wlmq",)),
    ("拉萨", "Lhasa", "西藏", "中国", 29.6525, 91.1721, "Asia/Shanghai", ("ls",)),
    # China — Major prefecture / economic hubs & HK/MO/TW
    ("无锡", "Wuxi", "江苏", "中国", 31.4912, 120.3119, "Asia/Shanghai", ("wx",)),
    ("常州", "Changzhou", "江苏", "中国", 31.8107, 119.9736, "Asia/Shanghai", ("cz",)),
    ("南通", "Nantong", "江苏", "中国", 31.9802, 120.8943, "Asia/Shanghai", ("nt",)),
    ("徐州", "Xuzhou", "江苏", "中国", 34.2058, 117.2841, "Asia/Shanghai", ("xz",)),
    ("扬州", "Yangzhou", "江苏", "中国", 32.3942, 119.4129, "Asia/Shanghai", ("yz",)),
    ("温州", "Wenzhou", "浙江", "中国", 27.9943, 120.6994, "Asia/Shanghai", ("wz",)),
    ("嘉兴", "Jiaxing", "浙江", "中国", 30.7461, 120.7555, "Asia/Shanghai", ("jx",)),
    ("绍兴", "Shaoxing", "浙江", "中国", 30.0303, 120.5802, "Asia/Shanghai", ("sx",)),
    ("金华", "Jinhua", "浙江", "中国", 29.0791, 119.6474, "Asia/Shanghai", ("jh",)),
    ("台州", "Taizhou", "浙江", "中国", 28.6564, 121.4208, "Asia/Shanghai", ("tz",)),
    ("佛山", "Foshan", "广东", "中国", 23.0215, 113.1214, "Asia/Shanghai", ("fs",)),
    ("东莞", "Dongguan", "广东", "中国", 23.0207, 113.7518, "Asia/Shanghai", ("dg",)),
    ("珠海", "Zhuhai", "广东", "中国", 22.2710, 113.5767, "Asia/Shanghai", ("zh",)),
    ("中山", "Zhongshan", "广东", "中国", 22.5176, 113.3928, "Asia/Shanghai", ("zs",)),
    ("惠州", "Huizhou", "广东", "中国", 23.1118, 114.4162, "Asia/Shanghai", ("huizhou",)),
    ("泉州", "Quanzhou", "福建", "中国", 24.8741, 118.6757, "Asia/Shanghai", ("qz",)),
    ("烟台", "Yantai", "山东", "中国", 37.4638, 121.4479, "Asia/Shanghai", ("yt",)),
    ("威海", "Weihai", "山东", "中国", 37.5131, 122.1204, "Asia/Shanghai", ("weihai",)),
    ("洛阳", "Luoyang", "河南", "中国", 34.6197, 112.4540, "Asia/Shanghai", ("ly",)),
    ("宜昌", "Yichang", "湖北", "中国", 30.6920, 111.2865, "Asia/Shanghai", ("yichang",)),
    ("绵阳", "Mianyang", "四川", "中国", 31.4675, 104.6791, "Asia/Shanghai", ("my",)),
    ("桂林", "Guilin", "广西", "中国", 25.2740, 110.2902, "Asia/Shanghai", ("gl",)),
    ("保定", "Baoding", "河北", "中国", 38.8739, 115.4646, "Asia/Shanghai", ("bd",)),
    ("唐山", "Tangshan", "河北", "中国", 39.6309, 118.1802, "Asia/Shanghai", ("ts",)),
    ("香港", "Hong Kong", "香港", "中国", 22.3193, 114.1694, "Asia/Hong_Kong", ("hongkong", "hkg")),
    ("澳门", "Macau", "澳门", "中国", 22.1987, 113.5439, "Asia/Macau", ("macao", "mo")),
    ("台北", "Taipei", "台湾", "中国", 25.0330, 121.5654, "Asia/Taipei", ("tpe",)),
    ("高雄", "Kaohsiung", "台湾", "中国", 22.6273, 120.3014, "Asia/Taipei", ("kh",)),
    ("台中", "Taichung", "台湾", "中国", 24.1477, 120.6736, "Asia/Taipei", ("tc",)),
    # Asia-Pacific & Middle East
    ("东京", "Tokyo", "东京都", "日本", 35.6762, 139.6503, "Asia/Tokyo", ("tyo",)),
    ("大阪", "Osaka", "大阪府", "日本", 34.6937, 135.5023, "Asia/Tokyo", ("osa",)),
    ("京都", "Kyoto", "京都府", "日本", 35.0116, 135.7681, "Asia/Tokyo", ()),
    ("福冈", "Fukuoka", "福冈县", "日本", 33.5902, 130.4017, "Asia/Tokyo", ()),
    ("札幌", "Sapporo", "北海道", "日本", 43.0618, 141.3545, "Asia/Tokyo", ()),
    ("首尔", "Seoul", "首尔", "韩国", 37.5665, 126.9780, "Asia/Seoul", ("sel",)),
    ("釜山", "Busan", "釜山", "韩国", 35.1796, 129.0756, "Asia/Seoul", ()),
    ("新加坡", "Singapore", "新加坡", "新加坡", 1.3521, 103.8198, "Asia/Singapore", ("sg", "sin")),
    ("曼谷", "Bangkok", "曼谷", "泰国", 13.7563, 100.5018, "Asia/Bangkok", ("bkk",)),
    ("吉隆坡", "Kuala Lumpur", "吉隆坡", "马来西亚", 3.1390, 101.6869, "Asia/Kuala_Lumpur", ("kl", "kul")),
    ("雅加达", "Jakarta", "雅加达", "印度尼西亚", -6.2088, 106.8456, "Asia/Jakarta", ("jkt",)),
    ("马尼拉", "Manila", "马尼拉", "菲律宾", 14.5995, 120.9842, "Asia/Manila", ("mnl",)),
    ("河内", "Hanoi", "河内", "越南", 21.0278, 105.8342, "Asia/Ho_Chi_Minh", ("han",)),
    ("胡志明市", "Ho Chi Minh City", "胡志明市", "越南", 10.8231, 106.6297, "Asia/Ho_Chi_Minh", ("saigon", "hcmc")),
    ("悉尼", "Sydney", "新南威尔士", "澳大利亚", -33.8688, 151.2093, "Australia/Sydney", ("syd",)),
    ("墨尔本", "Melbourne", "维多利亚", "澳大利亚", -37.8136, 144.9631, "Australia/Melbourne", ("mel",)),
    ("奥克兰", "Auckland", "奥克兰", "新西兰", -36.8485, 174.7633, "Pacific/Auckland", ("akl",)),
    ("迪拜", "Dubai", "迪拜", "阿联酋", 25.2048, 55.2708, "Asia/Dubai", ("dxb",)),
    # Europe
    ("伦敦", "London", "英格兰", "英国", 51.5074, -0.1278, "Europe/London", ("lon", "uk")),
    ("巴黎", "Paris", "法兰西岛", "法国", 48.8566, 2.3522, "Europe/Paris", ("par",)),
    ("柏林", "Berlin", "柏林", "德国", 52.5200, 13.4050, "Europe/Berlin", ("ber",)),
    ("慕尼黑", "Munich", "巴伐利亚", "德国", 48.1351, 11.5820, "Europe/Berlin", ("muc",)),
    ("法兰克福", "Frankfurt", "黑森", "德国", 50.1109, 8.6821, "Europe/Berlin", ("fra",)),
    ("阿姆斯特丹", "Amsterdam", "北荷兰", "荷兰", 52.3676, 4.9041, "Europe/Amsterdam", ("ams",)),
    ("苏黎世", "Zurich", "苏黎世", "瑞士", 47.3769, 8.5417, "Europe/Zurich", ("zrh",)),
    ("马德里", "Madrid", "马德里", "西班牙", 40.4168, -3.7038, "Europe/Madrid", ("mad",)),
    ("罗马", "Rome", "拉齐奥", "意大利", 41.9028, 12.4964, "Europe/Rome", ("rom",)),
    ("斯德哥尔摩", "Stockholm", "斯德哥尔摩", "瑞典", 59.3293, 18.0686, "Europe/Stockholm", ("arn",)),
    # Americas
    ("纽约", "New York", "纽约州", "美国", 40.7128, -74.0060, "America/New_York", ("ny", "nyc")),
    ("洛杉矶", "Los Angeles", "加利福尼亚", "美国", 34.0522, -118.2437, "America/Los_Angeles", ("la", "lax")),
    ("旧金山", "San Francisco", "加利福尼亚", "美国", 37.7749, -122.4194, "America/Los_Angeles", ("sf", "sfo", "三藩市")),
    ("圣何塞", "San Jose", "加利福尼亚", "美国", 37.3382, -121.8863, "America/Los_Angeles", ("sjc", "silicon valley", "硅谷")),
    ("西雅图", "Seattle", "华盛顿州", "美国", 47.6062, -122.3321, "America/Los_Angeles", ("sea",)),
    ("芝加哥", "Chicago", "伊利诺伊", "美国", 41.8781, -87.6298, "America/Chicago", ("chi", "ord")),
    ("波士顿", "Boston", "马萨诸塞", "美国", 42.3601, -71.0589, "America/New_York", ("bos",)),
    ("奥斯汀", "Austin", "得克萨斯", "美国", 30.2672, -97.7431, "America/Chicago", ("aus",)),
    ("多伦多", "Toronto", "安大略", "加拿大", 43.6532, -79.3832, "America/Toronto", ("yyz",)),
    ("温哥华", "Vancouver", "不列颠哥伦比亚", "加拿大", 49.2827, -123.1207, "America/Vancouver", ("yvr",)),
    ("蒙特利尔", "Montreal", "魁北克", "加拿大", 45.5017, -73.5673, "America/Toronto", ("yul",)),
)

BUILTIN_CITIES: tuple[dict, ...] = tuple(
    {
        "name": row[0],
        "en": row[1],
        "region": row[2],
        "country": row[3],
        "lat": row[4],
        "lon": row[5],
        "timezone": row[6],
        "aliases": row[7],
    }
    for row in _BUILTIN_CITY_ROWS
)

POPULAR_CITY_ORDER: tuple[str, ...] = (
    "北京", "上海", "杭州", "深圳", "广州", "成都", "南京", "武汉", "西安", "重庆", "东京", "新加坡",
)


def parse_coords(lat_raw: str | None, lon_raw: str | None) -> tuple[float, float] | None:
    """Validate and round optional lat/lon query params to 2 decimal places."""
    lat_s = (lat_raw or "").strip()
    lon_s = (lon_raw or "").strip()
    if not lat_s and not lon_s:
        return None
    if not lat_s or not lon_s:
        raise ValueError("lat 与 lon 必须同时提供")
    try:
        lat = float(lat_s)
        lon = float(lon_s)
    except ValueError as err:
        raise ValueError("经纬度必须为合法数字") from err
    if not (math.isfinite(lat) and math.isfinite(lon)):
        raise ValueError("经纬度不能为 NaN 或 Infinity")
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        raise ValueError("经纬度超出有效范围")
    return round(lat, 2), round(lon, 2)


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometers between two WGS84 coordinates."""
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def find_nearest_builtin_city(
    lat: float,
    lon: float,
    *,
    max_radius_km: float = DEFAULT_NEAREST_RADIUS_KM,
) -> dict | None:
    """Return the closest built-in city within max_radius_km, or None if outside radius."""
    best: dict | None = None
    best_dist = float("inf")
    for city in BUILTIN_CITIES:
        dist = haversine_km(lat, lon, city["lat"], city["lon"])
        if dist < best_dist:
            best_dist = dist
            best = city
    if best is None or best_dist > max_radius_km:
        return None
    return {
        "name": best["name"],
        "region": best["region"],
        "country": best["country"],
        "lat": best["lat"],
        "lon": best["lon"],
        "timezone": best["timezone"],
        "distance_km": round(best_dist, 1),
    }


def _public_city_item(city: dict, *, source: str = "builtin") -> dict:
    return {
        "name": city["name"],
        "region": city.get("region") or "",
        "country": city.get("country") or "",
        "lat": round(float(city["lat"]), 4),
        "lon": round(float(city["lon"]), 4),
        "timezone": str(city.get("timezone") or "")[:64],
        "source": source,
    }


def search_builtin_cities(query: str, *, limit: int = 8) -> list[dict]:
    """Search built-in Chinese + global cities by Chinese name, English/pinyin, alias, region, or country."""
    lim = max(1, min(int(limit), 12))
    raw_q = str(query or "").strip()[:64]
    if not raw_q:
        by_name = {c["name"]: c for c in BUILTIN_CITIES}
        picks = [by_name[n] for n in POPULAR_CITY_ORDER if n in by_name][:lim]
        return [_public_city_item(c, source="builtin") for c in picks]

    q_low = raw_q.lower()
    q_norm = _normalize_city_name(raw_q).lower()
    q_compact = re.sub(r"[\s'\-]+", "", q_low)

    scored: list[tuple[int, int, dict]] = []
    for idx, city in enumerate(BUILTIN_CITIES):
        name_low = city["name"].lower()
        en_low = city["en"].lower()
        en_compact = re.sub(r"[\s'\-]+", "", en_low)
        region_low = city["region"].lower()
        country_low = city["country"].lower()
        aliases = [a.lower() for a in city["aliases"]]

        score = 0
        if q_norm == name_low or q_low == name_low or q_low == en_low or q_compact == en_compact or q_low in aliases:
            score = 100
        elif (
            name_low.startswith(q_norm)
            or en_low.startswith(q_low)
            or en_compact.startswith(q_compact)
            or any(a.startswith(q_low) for a in aliases)
        ):
            score = 80
        elif (
            q_norm in name_low
            or q_low in en_low
            or (len(q_compact) >= 2 and q_compact in en_compact)
            or any(q_low in a for a in aliases)
        ):
            score = 60
        elif q_norm in region_low or q_low in region_low or q_low in country_low:
            score = 40

        if score > 0:
            scored.append((-score, idx, city))

    scored.sort(key=lambda item: (item[0], item[1]))
    return [_public_city_item(item[2], source="builtin") for item in scored[:lim]]


def map_wmo_code(code: int | float | None) -> tuple[str, str, float]:
    """Map WMO weather_code (0..99) to (canonical_condition, zh_label, intensity 0..1)."""
    try:
        c = int(code) if code is not None else 0
    except (TypeError, ValueError):
        c = 0

    if c == 0:
        return "clear", "晴", 0.3
    if c == 1:
        return "clear", "晴间少云", 0.4
    if c == 2:
        return "cloudy", "多云", 0.55
    if c == 3:
        return "overcast", "阴", 0.78
    if c in (45, 48):
        return "fog", "冻雾" if c == 48 else "雾", 0.75
    if c in (51, 53, 55, 56, 57):
        lvl = {51: 0.35, 53: 0.5, 55: 0.65, 56: 0.45, 57: 0.6}.get(c, 0.45)
        return "rain", "细雨" if c <= 53 else "毛毛雨", lvl
    if c in (61, 63, 65, 66, 67, 80, 81, 82):
        lbl = {
            61: "小雨", 63: "中雨", 65: "大雨",
            66: "冻雨", 67: "冻雨",
            80: "阵雨", 81: "强阵雨", 82: "暴雨",
        }.get(c, "雨")
        lvl = {61: 0.5, 63: 0.72, 65: 0.95, 66: 0.65, 67: 0.85, 80: 0.55, 81: 0.78, 82: 1.0}.get(c, 0.65)
        return "rain", lbl, lvl
    if c in (71, 73, 75, 77, 85, 86):
        lbl = {71: "小雪", 73: "中雪", 75: "大雪", 77: "米雪", 85: "阵雪", 86: "强阵雪"}.get(c, "雪")
        lvl = {71: 0.5, 73: 0.72, 75: 0.95, 77: 0.55, 85: 0.6, 86: 0.9}.get(c, 0.65)
        return "snow", lbl, lvl
    if c in (95, 96, 99):
        return "thunderstorm", "雷阵雨", 0.95
    return "clear", "晴朗", 0.35


def map_wttr_code(code: int | float | str | None) -> int:
    """Translate WorldWeatherOnline (wttr.in) weatherCode into equivalent WMO weather_code."""
    try:
        c = int(str(code).strip())
    except (TypeError, ValueError):
        return 0
    if c == 113:
        return 0
    if c == 116:
        return 2
    if c in (119, 122):
        return 3
    if c in (143, 248, 260):
        return 45
    if c in (200, 386, 389, 392, 395):
        return 95
    if c in (179, 182, 185, 227, 230, 323, 326, 329, 332, 335, 338, 368, 371, 374, 377):
        return 73
    if c in (176, 263, 266, 281, 284, 293, 296, 299, 302, 305, 308, 311, 314, 317, 320, 353, 356, 359, 362, 365):
        return 61 if c in (176, 263, 266, 293, 296, 353) else 63
    return 1


def _parse_hhmm_minutes(val: str | None, default_min: int) -> tuple[str, int]:
    """Extract HH:MM and minutes-since-midnight from ISO datetime, 24h HH:MM, or 12h '06:45 AM'."""
    if not val:
        return f"{default_min // 60:02d}:{default_min % 60:02d}", default_min
    s = str(val).strip()
    m_iso = re.search(r"T(\d{2}):(\d{2})", s)
    if m_iso:
        hh, mm = int(m_iso.group(1)), int(m_iso.group(2))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return f"{hh:02d}:{mm:02d}", hh * 60 + mm
    m_12 = re.fullmatch(r"(\d{1,2}):(\d{2})\s*([AP]M)", s, re.I)
    if m_12:
        hh, mm, ap = int(m_12.group(1)), int(m_12.group(2)), m_12.group(3).upper()
        if 1 <= hh <= 12 and 0 <= mm <= 59:
            if ap == "AM":
                hh = 0 if hh == 12 else hh
            else:
                hh = 12 if hh == 12 else hh + 12
            return f"{hh:02d}:{mm:02d}", hh * 60 + mm
    m_24 = re.fullmatch(r"(\d{1,2}):(\d{2})", s)
    if m_24:
        hh, mm = int(m_24.group(1)), int(m_24.group(2))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return f"{hh:02d}:{mm:02d}", hh * 60 + mm
    return f"{default_min // 60:02d}:{default_min % 60:02d}", default_min


def compute_time_period(
    local_dt: datetime,
    sunrise_str: str | None = None,
    sunset_str: str | None = None,
) -> dict:
    """Compute canonical time-of-day period (dawn/day/dusk/night) from local time + solar window."""
    sunrise_hhmm, sunrise_min = _parse_hhmm_minutes(sunrise_str, 6 * 60 + 15)
    sunset_hhmm, sunset_min = _parse_hhmm_minutes(sunset_str, 18 * 60 + 30)
    if sunset_min <= sunrise_min + 120:
        sunrise_hhmm, sunrise_min = "06:15", 6 * 60 + 15
        sunset_hhmm, sunset_min = "18:30", 18 * 60 + 30

    now_min = local_dt.hour * 60 + local_dt.minute + local_dt.second / 60.0
    if (sunrise_min - 45) <= now_min <= (sunrise_min + 65):
        period = "dawn"
    elif (sunset_min - 65) <= now_min <= (sunset_min + 45):
        period = "dusk"
    elif (sunrise_min + 65) < now_min < (sunset_min - 65):
        period = "day"
    else:
        period = "night"

    tz_name = getattr(local_dt.tzinfo, "key", None) or local_dt.tzname() or "UTC"
    offset = local_dt.utcoffset()
    offset_sec = int(offset.total_seconds()) if offset is not None else 0
    return {
        "timezone": str(tz_name)[:64],
        "utc_offset_seconds": offset_sec,
        "local_iso": local_dt.isoformat(timespec="seconds"),
        "local_hhmm": local_dt.strftime("%H:%M"),
        "local_hour": round(local_dt.hour + local_dt.minute / 60.0, 2),
        "sunrise": sunrise_hhmm,
        "sunset": sunset_hhmm,
        "is_day": period != "night",
        "period": period,
        "period_label": PERIOD_LABELS[period],
    }


def _normalize_city_name(raw: str | None) -> str:
    s = str(raw or "").strip()[:48]
    if len(s) >= 3 and s.endswith("市"):
        s = s[:-1]
    return s


def _city_from_timezone(tz_name: str | None) -> str:
    if not tz_name:
        return ""
    if tz_name in MULTI_CITY_TIMEZONES:
        return ""
    if tz_name in TZ_CITY_ZH:
        return TZ_CITY_ZH[tz_name]
    if "/" in tz_name:
        tail = tz_name.rsplit("/", 1)[-1].replace("_", " ").strip()
        if tail and tail.upper() not in ("UTC", "GMT"):
            return tail[:32]
    return ""


def _canonical_loc_source(location_source: str) -> str:
    if location_source == "pinned":
        return "pinned"
    if location_source == "browser":
        return "browser"
    if location_source in ("ip", "ipwho", "ip-api", "wttr"):
        return "ip"
    return "local"


def _resolve_local_datetime(
    now_epoch: float,
    tz_name: str | None = None,
    utc_offset_seconds: int | None = None,
) -> datetime:
    if tz_name:
        try:
            return datetime.fromtimestamp(now_epoch, tz=ZoneInfo(tz_name))
        except (ZoneInfoNotFoundError, ValueError, KeyError):
            pass
    if utc_offset_seconds is not None:
        try:
            tz = timezone(timedelta(seconds=int(utc_offset_seconds)))
            return datetime.fromtimestamp(now_epoch, tz=tz)
        except (TypeError, ValueError, OverflowError):
            pass
    return datetime.fromtimestamp(now_epoch).astimezone()


def _default_http_get_json(url: str, timeout: float = HTTP_TIMEOUT_SEC) -> dict:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if getattr(resp, "status", 200) != 200:
            raise OSError(f"HTTP {resp.status}")
        body = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(body) > MAX_RESPONSE_BYTES:
            raise ValueError("response too large")
        parsed = json.loads(body.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("expected JSON object")
        return parsed


def _num(val, default: float | None = None) -> float | None:
    if val is None or val == "":
        return default
    try:
        n = float(val)
        return n if math.isfinite(n) else default
    except (TypeError, ValueError):
        return default


def validate_pinned_location(raw: dict) -> dict:
    """Validate and normalize a user-pinned city specification."""
    if not isinstance(raw, dict):
        raise ValueError("固定城市参数必须为 JSON 对象")
    name = _normalize_city_name(raw.get("name") or raw.get("city"))
    if not name:
        raise ValueError("城市名称不能为空")
    lat = _num(raw.get("lat"))
    lon = _num(raw.get("lon"))
    if lat is None or lon is None:
        raise ValueError("必须提供合法的经纬度 lat / lon")
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        raise ValueError("经纬度超出有效范围")
    region = str(raw.get("region") or "").strip()[:48]
    country = str(raw.get("country") or "").strip()[:48]
    tz_raw = str(raw.get("timezone") or raw.get("tz") or "").strip()[:64]
    tz_clean = ""
    if tz_raw:
        try:
            ZoneInfo(tz_raw)
            tz_clean = tz_raw
        except (ZoneInfoNotFoundError, ValueError, KeyError):
            tz_clean = ""
    return {
        "name": name,
        "region": region,
        "country": country,
        "lat": round(lat, 4),
        "lon": round(lon, 4),
        "timezone": tz_clean,
    }


def _extract_bigdatacloud_city(raw: dict) -> tuple[str, str, str]:
    """Extract clean Chinese city, region, and country from BigDataCloud reverse-geocode response."""
    country = str(raw.get("countryName") or "").strip()[:48]
    region = str(raw.get("principalSubdivision") or "").strip()[:48]

    # Prefer explicit city field first
    city = _normalize_city_name(raw.get("city"))

    # Check administrative hierarchy for Chinese prefecture/municipality city if city is blank or looks like a district
    loc_info = raw.get("localityInfo") if isinstance(raw.get("localityInfo"), dict) else {}
    admins = loc_info.get("administrative") if isinstance(loc_info.get("administrative"), list) else []
    if (not city or (len(city) >= 2 and city.endswith(("区", "县")))) and admins:
        # In China, adminLevel 5 (prefecture city) or 4 (direct municipality) carries the canonical city name
        candidates: list[tuple[int, str]] = []
        for item in admins:
            if not isinstance(item, dict):
                continue
            lvl = int(_num(item.get("adminLevel"), 99) or 99)
            nm = str(item.get("name") or "").strip()
            if not nm or nm == country:
                continue
            if lvl in (5, 6) and not nm.endswith(("省", "自治区")):
                candidates.append((0 if lvl == 5 else 1, _normalize_city_name(nm)))
            elif lvl == 4 and nm.endswith(("市", "特别行政区")):
                candidates.append((2, _normalize_city_name(nm.removesuffix("特别行政区"))))
        if candidates:
            candidates.sort(key=lambda x: x[0])
            if candidates[0][1]:
                city = candidates[0][1]

    if not city:
        city = _normalize_city_name(raw.get("locality"))
    if not city and region and not region.endswith(("省", "自治区")):
        city = _normalize_city_name(region)

    if city == country:
        city = ""
    return city, region, country


def _extract_nominatim_city(raw: dict) -> tuple[str, str, str]:
    """Extract clean Chinese city, region, and country from Nominatim reverse-geocode JSON."""
    addr = raw.get("address") if isinstance(raw.get("address"), dict) else {}
    if not addr:
        return "", "", ""
    city = ""
    for field in ("city", "municipality", "prefecture", "town", "county", "state_district", "village"):
        val = _normalize_city_name(addr.get(field))
        if val:
            city = val
            break
    region = str(addr.get("state") or addr.get("province") or addr.get("region") or "").strip()[:48]
    country = str(addr.get("country") or "").strip()[:48]
    if not city and region and not region.endswith(("省", "自治区")):
        city = _normalize_city_name(region)
    if city == country:
        city = ""
    return city, region, country


class EnvironmentService:
    """Thread-safe cached location + city search + pinned city + reverse geocode + live weather service."""

    def __init__(
        self,
        *,
        http_get_json: Callable[[str, float], dict] | None = None,
        clock: Callable[[], float] | None = None,
        monotonic: Callable[[], float] | None = None,
        cache_ttl: float = CACHE_TTL_SEC,
        timeout: float = HTTP_TIMEOUT_SEC,
        location_file: Path | None = None,
    ):
        self._http_get_json = http_get_json or _default_http_get_json
        self._clock = clock or time.time
        self._monotonic = monotonic or time.monotonic
        self._cache_ttl = float(cache_ttl)
        self._timeout = float(timeout)
        self._location_file = Path(location_file) if location_file is not None else None
        self._cache_lock = threading.Lock()
        self._fetch_lock = threading.Lock()
        self._pin_lock = threading.Lock()
        # key -> (monotonic_cached_at, base_payload_dict)
        self._cache: dict[str, tuple[float, dict]] = {}
        # "lat,lon" -> (monotonic_cached_at, ttl, (city, region, country, rev_source))
        self._revgeo_cache: dict[str, tuple[float, float, tuple[str, str, str, str]]] = {}
        # "q_lower|limit" -> (monotonic_cached_at, search_payload_dict)
        self._search_cache: dict[str, tuple[float, dict]] = {}
        self._pinned_location: dict | None = self._load_pinned_from_disk()

    def _safe_get(self, url: str) -> dict | None:
        try:
            return self._http_get_json(url, self._timeout)
        except (OSError, ValueError, TimeoutError, urllib.error.URLError, Exception):
            return None

    def _load_pinned_from_disk(self) -> dict | None:
        path = self._location_file
        if path is None:
            return None
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "r", encoding="utf-8") as fh:
                info = os.fstat(fh.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                    return None
                raw_text = fh.read(MAX_LOCATION_FILE_BYTES + 1)
                if len(raw_text) > MAX_LOCATION_FILE_BYTES:
                    return None
            parsed = json.loads(raw_text)
            if not isinstance(parsed, dict):
                return None
            candidate = parsed.get("pinned") if "pinned" in parsed else parsed
            if candidate is None:
                return None
            clean = validate_pinned_location(candidate)
            if isinstance(candidate.get("updated_at"), (int, float)):
                clean["updated_at"] = int(candidate["updated_at"])
            return clean
        except (OSError, ValueError, TypeError):
            return None

    def _save_pinned_to_disk(self, pinned: dict | None) -> None:
        path = self._location_file
        if path is None:
            return
        if pinned is None:
            with _suppress_oserror():
                path.unlink(missing_ok=True)
            return
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = path.with_name("." + path.name + "." + secrets.token_hex(8))
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump({"pinned": pinned}, fh, ensure_ascii=False)
                fh.write("\n")
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(temporary, path)
        finally:
            with _suppress_oserror():
                temporary.unlink(missing_ok=True)

    def get_pinned_location(self) -> dict | None:
        with self._pin_lock:
            return dict(self._pinned_location) if self._pinned_location is not None else None

    def set_pinned_location(self, raw: dict) -> dict:
        clean = validate_pinned_location(raw)
        clean["updated_at"] = int(self._clock())
        with self._pin_lock:
            self._save_pinned_to_disk(clean)
            self._pinned_location = clean
        with self._cache_lock:
            self._cache.clear()
        return dict(clean)

    def clear_pinned_location(self) -> None:
        with self._pin_lock:
            self._save_pinned_to_disk(None)
            self._pinned_location = None
        with self._cache_lock:
            self._cache.clear()

    def search_cities(self, query: str | None, *, limit: int = 8) -> dict:
        """Search cities via Open-Meteo Geocoding API (language=zh) with built-in fallback table."""
        lim = max(1, min(int(limit), 12))
        q = str(query or "").strip()[:64]
        if not q:
            return {
                "query": "",
                "source": "builtin",
                "results": search_builtin_cities("", limit=lim),
            }

        cache_key = f"{q.lower()}|{lim}"
        now_mono = self._monotonic()
        with self._cache_lock:
            entry = self._search_cache.get(cache_key)
            if entry is not None and (now_mono - entry[0]) < SEARCH_CACHE_TTL_SEC:
                return dict(entry[1])

        encoded_q = urllib.parse.quote(q)
        url = (
            "https://geocoding-api.open-meteo.com/v1/search"
            f"?name={encoded_q}&count={lim}&language=zh&format=json"
        )
        raw = self._safe_get(url)

        online_items: list[dict] = []
        if raw and isinstance(raw.get("results"), list):
            for item in raw["results"]:
                if not isinstance(item, dict):
                    continue
                lat = _num(item.get("latitude"))
                lon = _num(item.get("longitude"))
                name = _normalize_city_name(item.get("name"))
                if lat is None or lon is None or not name:
                    continue
                if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                    continue
                online_items.append({
                    "name": name,
                    "region": str(item.get("admin1") or "").strip()[:48],
                    "country": str(item.get("country") or "").strip()[:48],
                    "lat": round(lat, 4),
                    "lon": round(lon, 4),
                    "timezone": str(item.get("timezone") or "").strip()[:64],
                    "source": "open-meteo",
                })

        builtin_items = search_builtin_cities(q, limit=lim)

        merged: list[dict] = []

        def _is_duplicate(cand: dict) -> bool:
            c_name = cand["name"].lower()
            for ex in merged:
                if haversine_km(cand["lat"], cand["lon"], ex["lat"], ex["lon"]) <= 35.0:
                    return True
                if c_name == ex["name"].lower() and (cand["country"] == ex["country"] or not cand["country"]):
                    return True
            return False

        for item in online_items:
            if not _is_duplicate(item):
                merged.append(item)
            if len(merged) >= lim:
                break

        used_builtin = False
        if len(merged) < lim:
            for item in builtin_items:
                if not _is_duplicate(item):
                    merged.append(item)
                    used_builtin = True
                if len(merged) >= lim:
                    break

        if online_items and used_builtin:
            source = "mixed"
        elif online_items:
            source = "open-meteo"
        else:
            source = "builtin"

        payload = {
            "query": q,
            "source": source,
            "results": merged[:lim],
        }
        # Only cache non-empty results or online hits briefly so transient network errors recover fast
        if online_items or merged:
            store_at = self._monotonic()
            if not online_items:
                store_at = store_at - max(0.0, SEARCH_CACHE_TTL_SEC - 60.0)
            with self._cache_lock:
                if len(self._search_cache) >= MAX_SEARCH_CACHE_ENTRIES and cache_key not in self._search_cache:
                    oldest = min(self._search_cache.items(), key=lambda kv: kv[1][0])[0]
                    self._search_cache.pop(oldest, None)
                self._search_cache[cache_key] = (store_at, payload)
        return dict(payload)

    def _geolocate_ip(self) -> tuple[dict | None, dict | None]:
        """Try ipwho.is -> ip-api.com -> wttr.in. Returns (location_info, optional_wttr_raw)."""
        # Source 1: ipwho.is (HTTPS)
        d1 = self._safe_get("https://ipwho.is/")
        if d1 and d1.get("success") is True:
            lat = _num(d1.get("latitude"))
            lon = _num(d1.get("longitude"))
            if lat is not None and lon is not None:
                tz_obj = d1.get("timezone") if isinstance(d1.get("timezone"), dict) else {}
                return {
                    "location_source": "ipwho",
                    "city": _normalize_city_name(d1.get("city")),
                    "region": str(d1.get("region") or "")[:48],
                    "country": str(d1.get("country") or "")[:48],
                    "lat": round(lat, 2),
                    "lon": round(lon, 2),
                    "timezone": str(tz_obj.get("id") or "")[:64],
                }, None

        # Source 2: ip-api.com (Chinese city labels, fast fallback)
        d2 = self._safe_get("http://ip-api.com/json/?fields=status,country,regionName,city,lat,lon,timezone&lang=zh-CN")
        if d2 and d2.get("status") == "success":
            lat = _num(d2.get("lat"))
            lon = _num(d2.get("lon"))
            if lat is not None and lon is not None:
                return {
                    "location_source": "ip-api",
                    "city": _normalize_city_name(d2.get("city")),
                    "region": str(d2.get("regionName") or "")[:48],
                    "country": str(d2.get("country") or "")[:48],
                    "lat": round(lat, 2),
                    "lon": round(lon, 2),
                    "timezone": str(d2.get("timezone") or "")[:64],
                }, None

        # Source 3: wttr.in (provides both nearest_area and weather!)
        d3 = self._safe_get("https://wttr.in/?format=j1")
        if d3 and isinstance(d3.get("nearest_area"), list) and d3["nearest_area"]:
            area = d3["nearest_area"][0]
            if isinstance(area, dict):
                lat = _num(area.get("latitude"))
                lon = _num(area.get("longitude"))
                if lat is not None and lon is not None:
                    city = ""
                    if isinstance(area.get("areaName"), list) and area["areaName"]:
                        city = str(area["areaName"][0].get("value") or "")
                    region = ""
                    if isinstance(area.get("region"), list) and area["region"]:
                        region = str(area["region"][0].get("value") or "")
                    country = ""
                    if isinstance(area.get("country"), list) and area["country"]:
                        country = str(area["country"][0].get("value") or "")
                    return {
                        "location_source": "wttr",
                        "city": _normalize_city_name(city),
                        "region": region[:48],
                        "country": country[:48],
                        "lat": round(lat, 2),
                        "lon": round(lon, 2),
                        "timezone": "",
                    }, d3
        return None, None

    def _fetch_open_meteo(self, lat: float, lon: float) -> dict | None:
        url = (
            "https://api.open-meteo.com/v1/forecast"
            f"?latitude={lat:.2f}&longitude={lon:.2f}"
            "&current=temperature_2m,apparent_temperature,relative_humidity_2m,"
            "weather_code,cloud_cover,wind_speed_10m,is_day"
            "&daily=sunrise,sunset&timezone=auto&forecast_days=1"
        )
        raw = self._safe_get(url)
        if not raw or not isinstance(raw.get("current"), dict):
            return None
        cur = raw["current"]
        daily = raw.get("daily") if isinstance(raw.get("daily"), dict) else {}
        sunrises = daily.get("sunrise") if isinstance(daily.get("sunrise"), list) else []
        sunsets = daily.get("sunset") if isinstance(daily.get("sunset"), list) else []

        wmo_code = int(_num(cur.get("weather_code"), 0) or 0)
        condition, label, intensity = map_wmo_code(wmo_code)
        temp_c = _num(cur.get("temperature_2m"))
        apparent_c = _num(cur.get("apparent_temperature"))
        humidity = _num(cur.get("relative_humidity_2m"))
        cloud_cover = _num(cur.get("cloud_cover"))
        wind_kmh = _num(cur.get("wind_speed_10m"), 8.0)

        return {
            "source": "open-meteo",
            "timezone": str(raw.get("timezone") or "")[:64],
            "utc_offset_seconds": int(_num(raw.get("utc_offset_seconds"), 0) or 0),
            "sunrise": str(sunrises[0]) if sunrises else None,
            "sunset": str(sunsets[0]) if sunsets else None,
            "weather": {
                "wmo_code": wmo_code,
                "condition": condition,
                "label": label,
                "temperature_c": round(temp_c, 1) if temp_c is not None else None,
                "apparent_c": round(apparent_c, 1) if apparent_c is not None else None,
                "humidity_pct": int(round(humidity)) if humidity is not None else None,
                "cloud_cover_pct": int(round(cloud_cover)) if cloud_cover is not None else None,
                "wind_speed_kmh": round(max(0.0, wind_kmh or 0.0), 1),
                "intensity": round(intensity, 2),
            },
        }

    def _parse_wttr_weather(self, raw: dict | None) -> dict | None:
        if not raw or not isinstance(raw.get("current_condition"), list) or not raw["current_condition"]:
            return None
        cur = raw["current_condition"][0]
        if not isinstance(cur, dict):
            return None
        wmo_code = map_wttr_code(cur.get("weatherCode"))
        condition, label, intensity = map_wmo_code(wmo_code)
        temp_c = _num(cur.get("temp_C"))
        apparent_c = _num(cur.get("FeelsLikeC"))
        humidity = _num(cur.get("humidity"))
        cloud_cover = _num(cur.get("cloudcover"))
        wind_kmh = _num(cur.get("windspeedKmph"), 8.0)

        sunrise = None
        sunset = None
        weather_days = raw.get("weather")
        if isinstance(weather_days, list) and weather_days and isinstance(weather_days[0], dict):
            astro = weather_days[0].get("astronomy")
            if isinstance(astro, list) and astro and isinstance(astro[0], dict):
                sunrise = astro[0].get("sunrise")
                sunset = astro[0].get("sunset")

        return {
            "source": "wttr",
            "timezone": "",
            "utc_offset_seconds": None,
            "sunrise": sunrise,
            "sunset": sunset,
            "weather": {
                "wmo_code": wmo_code,
                "condition": condition,
                "label": label,
                "temperature_c": round(temp_c, 1) if temp_c is not None else None,
                "apparent_c": round(apparent_c, 1) if apparent_c is not None else None,
                "humidity_pct": int(round(humidity)) if humidity is not None else None,
                "cloud_cover_pct": int(round(cloud_cover)) if cloud_cover is not None else None,
                "wind_speed_kmh": round(max(0.0, wind_kmh or 0.0), 1),
                "intensity": round(intensity, 2),
            },
        }

    def reverse_geocode(self, lat: float, lon: float) -> dict:
        """Resolve city/region/country from lat/lon with 2-decimal coordinate cache & multi-tier fallback.

        Resolution order:
          1. BigDataCloud reverse-geocode-client (localityLanguage=zh)
          2. Nominatim OpenStreetMap reverse (accept-language=zh-CN)
          3. Built-in China + global major cities Haversine nearest neighbor (<= 120 km)
          4. Empty result (caller falls back to safe timezone label, never Asia/Shanghai -> "上海")
        """
        lat_r = round(float(lat), 2)
        lon_r = round(float(lon), 2)
        key = f"{lat_r:.2f},{lon_r:.2f}"
        now_mono = self._monotonic()
        with self._cache_lock:
            entry = self._revgeo_cache.get(key)
            if entry is not None and (now_mono - entry[0]) < entry[1]:
                c, reg, cty, src = entry[2]
                return {"city": c, "region": reg, "country": cty, "source": src, "cached": True}

        city = ""
        region = ""
        country = ""
        rev_source = "none"
        ttl = REVGEO_MISS_TTL_SEC

        # Tier 1: BigDataCloud (free, no key, fast Chinese labels)
        bdc_url = (
            "https://api.bigdatacloud.net/data/reverse-geocode-client"
            f"?latitude={lat_r:.2f}&longitude={lon_r:.2f}&localityLanguage=zh"
        )
        raw_bdc = self._safe_get(bdc_url)
        if raw_bdc:
            city, region, country = _extract_bigdatacloud_city(raw_bdc)
            if city:
                rev_source = "bigdatacloud"
                ttl = REVGEO_ONLINE_TTL_SEC

        # Tier 2: Nominatim (free, no key, zh-CN fallback if BigDataCloud failed/empty)
        if not city:
            nom_url = (
                "https://nominatim.openstreetmap.org/reverse"
                f"?format=jsonv2&lat={lat_r:.2f}&lon={lon_r:.2f}&zoom=10&accept-language=zh-CN"
            )
            raw_nom = self._safe_get(nom_url)
            if raw_nom:
                n_city, n_region, n_country = _extract_nominatim_city(raw_nom)
                if n_city:
                    city = n_city
                    region = n_region or region
                    country = n_country or country
                    rev_source = "nominatim"
                    ttl = REVGEO_ONLINE_TTL_SEC

        # Tier 3: Built-in Haversine nearest major city (offline/proxy-failure resilience)
        if not city:
            nearest = find_nearest_builtin_city(lat_r, lon_r, max_radius_km=DEFAULT_NEAREST_RADIUS_KM)
            if nearest is not None:
                city = nearest["name"]
                region = nearest["region"]
                country = nearest["country"]
                rev_source = "builtin-haversine"
                ttl = REVGEO_FALLBACK_TTL_SEC

        store_mono = self._monotonic()
        with self._cache_lock:
            if len(self._revgeo_cache) >= MAX_REVGEO_CACHE_ENTRIES and key not in self._revgeo_cache:
                oldest = min(self._revgeo_cache.items(), key=lambda kv: kv[1][0])[0]
                self._revgeo_cache.pop(oldest, None)
            self._revgeo_cache[key] = (store_mono, ttl, (city, region, country, rev_source))

        return {"city": city, "region": region, "country": country, "source": rev_source, "cached": False}

    def _reverse_geocode_city(self, lat: float, lon: float) -> tuple[str, str, str]:
        res = self.reverse_geocode(lat, lon)
        return res["city"], res["region"], res["country"]

    def _build_local_fallback(
        self,
        tz_hint: str | None,
        coords: tuple[float, float] | None,
        *,
        loc_info: dict | None = None,
        pinned: dict | None = None,
    ) -> dict:
        now_epoch = self._clock()
        effective_tz = (loc_info.get("timezone") if loc_info else None) or tz_hint
        local_dt = _resolve_local_datetime(now_epoch, effective_tz, None)
        tz_name = getattr(local_dt.tzinfo, "key", None) or effective_tz or local_dt.tzname() or "UTC"
        loc_source = (loc_info.get("location_source") if loc_info else None) or ("browser" if coords else "local")
        canon_src = _canonical_loc_source(loc_source)
        city = (loc_info.get("city") if loc_info else "") or _city_from_timezone(tz_name) or ("当前位置" if coords else "本机位置")
        return {
            "available": True,
            "degraded": True,
            "source": "local",
            "location_source": loc_source,
            "location": {
                "city": city,
                "region": (loc_info.get("region") if loc_info else "") or "",
                "country": (loc_info.get("country") if loc_info else "") or "",
                "lat": coords[0] if coords else None,
                "lon": coords[1] if coords else None,
                "source": canon_src,
                "pinned": loc_source == "pinned",
            },
            "pinned_location": dict(pinned) if pinned is not None else None,
            "time": compute_time_period(local_dt, "06:15", "18:30"),
            "weather": {
                "wmo_code": 0,
                "condition": "clear",
                "label": "晴朗",
                "temperature_c": None,
                "apparent_c": None,
                "humidity_pct": None,
                "cloud_cover_pct": 18,
                "wind_speed_kmh": 8.0,
                "intensity": 0.3,
            },
            "fetched_at": int(now_epoch),
            "cached": False,
        }

    def _refresh_time_fields(self, payload: dict, *, cached: bool) -> dict:
        """Return a shallow copy with live local clock & period recomputed for current timestamp."""
        now_epoch = self._clock()
        t_info = payload.get("time") or {}
        local_dt = _resolve_local_datetime(
            now_epoch,
            t_info.get("timezone"),
            t_info.get("utc_offset_seconds"),
        )
        fresh_time = compute_time_period(local_dt, t_info.get("sunrise"), t_info.get("sunset"))
        out = dict(payload)
        out["time"] = fresh_time
        out["cached"] = cached
        return out

    def _fetch_uncached(
        self,
        pinned: dict | None,
        coords: tuple[float, float] | None,
        tz_hint: str | None,
    ) -> dict:
        now_epoch = self._clock()
        wttr_raw: dict | None = None

        if pinned is not None:
            lat, lon = float(pinned["lat"]), float(pinned["lon"])
            loc = {
                "location_source": "pinned",
                "city": pinned["name"],
                "region": pinned.get("region") or "",
                "country": pinned.get("country") or "",
                "lat": lat,
                "lon": lon,
                "timezone": pinned.get("timezone") or tz_hint or "",
            }
        elif coords is not None:
            lat, lon = coords
            rev_city, rev_region, rev_country = self._reverse_geocode_city(lat, lon)
            loc = {
                "location_source": "browser",
                "city": rev_city,
                "region": rev_region,
                "country": rev_country,
                "lat": lat,
                "lon": lon,
                "timezone": tz_hint or "",
            }
        else:
            loc, wttr_raw = self._geolocate_ip()
            if loc is None:
                return self._build_local_fallback(tz_hint, None, pinned=None)
            lat, lon = loc["lat"], loc["lon"]

        wx = self._fetch_open_meteo(lat, lon)
        if wx is None:
            if wttr_raw is None:
                wttr_raw = self._safe_get(f"https://wttr.in/{lat:.2f},{lon:.2f}?format=j1")
            wx = self._parse_wttr_weather(wttr_raw)
        if wx is None:
            return self._build_local_fallback(
                loc.get("timezone") or tz_hint,
                (lat, lon),
                loc_info=loc,
                pinned=pinned,
            )

        tz_name = (
            (pinned.get("timezone") if pinned else "")
            or wx.get("timezone")
            or loc.get("timezone")
            or tz_hint
            or ""
        )
        offset_sec = wx.get("utc_offset_seconds")
        local_dt = _resolve_local_datetime(now_epoch, tz_name, offset_sec)
        time_block = compute_time_period(local_dt, wx.get("sunrise"), wx.get("sunset"))

        city = loc.get("city") or _city_from_timezone(tz_name) or "当前位置"
        canon_src = _canonical_loc_source(loc["location_source"])
        return {
            "available": True,
            "degraded": False,
            "source": wx["source"],
            "location_source": loc["location_source"],
            "location": {
                "city": city,
                "region": loc.get("region") or "",
                "country": loc.get("country") or "",
                "lat": lat,
                "lon": lon,
                "source": canon_src,
                "pinned": loc["location_source"] == "pinned",
            },
            "pinned_location": dict(pinned) if pinned is not None else None,
            "time": time_block,
            "weather": wx["weather"],
            "fetched_at": int(now_epoch),
            "cached": False,
        }

    def get_environment(
        self,
        *,
        lat: float | None = None,
        lon: float | None = None,
        tz_hint: str | None = None,
        force: bool = False,
    ) -> dict:
        pinned = self.get_pinned_location()
        coords = (round(lat, 2), round(lon, 2)) if (lat is not None and lon is not None) else None
        tz_clean = (tz_hint or "").strip()[:64]

        if pinned is not None:
            key = f"pinned:{pinned['lat']:.2f},{pinned['lon']:.2f}:{pinned['name']}"
        elif coords is not None:
            key = f"browser:{coords[0]:.2f},{coords[1]:.2f}"
        else:
            key = f"auto:{tz_clean}"

        now_mono = self._monotonic()
        with self._cache_lock:
            entry = self._cache.get(key)
            if not force and entry is not None and (now_mono - entry[0]) < self._cache_ttl:
                return self._refresh_time_fields(entry[1], cached=True)

        with self._fetch_lock:
            pinned = self.get_pinned_location()
            if pinned is not None:
                key = f"pinned:{pinned['lat']:.2f},{pinned['lon']:.2f}:{pinned['name']}"
            elif coords is not None:
                key = f"browser:{coords[0]:.2f},{coords[1]:.2f}"
            else:
                key = f"auto:{tz_clean}"

            now_mono = self._monotonic()
            with self._cache_lock:
                entry = self._cache.get(key)
                if not force and entry is not None and (now_mono - entry[0]) < self._cache_ttl:
                    return self._refresh_time_fields(entry[1], cached=True)
            result = self._fetch_uncached(pinned, coords, tz_clean or None)
            store_at = self._monotonic()
            if result.get("degraded"):
                store_at = store_at - max(0.0, self._cache_ttl - 90.0)
            with self._cache_lock:
                if len(self._cache) >= MAX_CACHE_ENTRIES and key not in self._cache:
                    oldest = min(self._cache.items(), key=lambda kv: kv[1][0])[0]
                    self._cache.pop(oldest, None)
                self._cache[key] = (store_at, result)
            return dict(result)


class _suppress_oserror:
    def __enter__(self):
        return None

    def __exit__(self, exc_type, exc, tb):
        return exc_type is not None and issubclass(exc_type, OSError)
