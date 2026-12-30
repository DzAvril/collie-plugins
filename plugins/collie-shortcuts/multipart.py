"""Zero-dependency RFC 7578 multipart/form-data parser and attachment validator."""

from __future__ import annotations

from dataclasses import dataclass
from email.header import decode_header
from email.parser import BytesParser
from email.policy import default as email_default_policy
from pathlib import Path
import re
from urllib.parse import unquote

ALLOWED_EXTENSIONS: frozenset[str] = frozenset(
    {
        # Images
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".heic",
        ".heif",
        ".bmp",
        ".tiff",
        ".tif",
        # Documents & text
        ".pdf",
        ".txt",
        ".md",
        ".csv",
        ".json",
        ".yaml",
        ".yml",
        ".xml",
        ".doc",
        ".docx",
        ".xls",
        ".xlsx",
        ".ppt",
        ".pptx",
        # Audio / Video
        ".mp3",
        ".m4a",
        ".wav",
        ".ogg",
        ".mp4",
        ".mov",
        # Archive
        ".zip",
    }
)

MIME_TO_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/bmp": ".bmp",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "text/markdown": ".md",
    "text/csv": ".csv",
    "application/json": ".json",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/wav": ".wav",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "application/zip": ".zip",
}

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9\u4e00-\u9fff._-]+")
_BOUNDARY_RE = re.compile(r'boundary=(?:"([^"]+)"|([^;\s]+))', re.I)


class MultipartError(ValueError):
    """Raised when a multipart payload or attachment fails validation."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class UploadedFile:
    field_name: str
    filename: str
    content_type: str
    data: bytes


def extract_boundary(content_type: str) -> bytes:
    if not content_type or "multipart/form-data" not in content_type.lower():
        raise MultipartError("Content-Type 必须为 multipart/form-data", 400)
    match = _BOUNDARY_RE.search(content_type)
    if not match:
        raise MultipartError("缺少 multipart boundary 参数", 400)
    boundary = (match.group(1) or match.group(2) or "").strip()
    if not boundary or len(boundary) > 200 or any(ord(c) < 32 or ord(c) > 126 for c in boundary):
        raise MultipartError("无效的 multipart boundary", 400)
    return boundary.encode("ascii")


def sanitize_filename(raw_name: str | None, content_type: str = "") -> str:
    """Sanitize an uploaded filename and verify its extension against ALLOWED_EXTENSIONS."""
    name = (raw_name or "").strip()
    if name:
        # Handle RFC 2047 encoded words if present
        try:
            decoded_parts = []
            for chunk, charset in decode_header(name):
                if isinstance(chunk, bytes):
                    decoded_parts.append(chunk.decode(charset or "utf-8", errors="replace"))
                else:
                    decoded_parts.append(chunk)
            name = "".join(decoded_parts)
        except Exception:
            pass
        # Strip any directory components (both POSIX and Windows separators) and null bytes
        name = name.replace("\x00", "")
        name = name.replace("\\", "/").rsplit("/", 1)[-1].strip()
        name = name.lstrip(".")

    ct_base = (content_type or "").split(";", 1)[0].strip().lower()
    inferred_ext = MIME_TO_EXT.get(ct_base, "")

    if not name:
        if not inferred_ext:
            raise MultipartError("附件缺少文件名且无法识别安全文件类型", 400)
        return f"shortcut_upload{inferred_ext}"

    stem = Path(name).stem
    ext = Path(name).suffix.lower()

    if not ext and inferred_ext:
        ext = inferred_ext

    if ext not in ALLOWED_EXTENSIONS:
        raise MultipartError(f"不支持的附件扩展名: {ext or '(无)'}", 400)

    clean_stem = _SAFE_NAME_RE.sub("_", stem).strip("._-")
    if not clean_stem:
        clean_stem = "shortcut_upload"
    if len(clean_stem) > 80:
        clean_stem = clean_stem[:80]

    return f"{clean_stem}{ext}"


def _parse_content_disposition(header_val: str) -> tuple[str, str | None]:
    """Return (field_name, filename_or_none) from a Content-Disposition header."""
    name = ""
    filename: str | None = None
    filename_star: str | None = None

    for part in header_val.split(";")[1:]:
        part = part.strip()
        if "=" not in part:
            continue
        key, val = part.split("=", 1)
        key = key.strip().lower()
        val = val.strip()
        if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
            val = val[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        if key == "name":
            name = val
        elif key == "filename":
            filename = val
        elif key == "filename*":
            # RFC 5987: charset'lang'percent-encoded
            if "''" in val:
                charset, _, encoded = val.partition("''")
                try:
                    filename_star = unquote(encoded, encoding=charset or "utf-8", errors="replace")
                except LookupError:
                    filename_star = unquote(encoded, encoding="utf-8", errors="replace")
            else:
                filename_star = unquote(val)

    return name, (filename_star if filename_star is not None else filename)


def parse_multipart(
    body: bytes,
    content_type: str,
    *,
    max_file_bytes: int,
    max_parts: int = 32,
) -> tuple[dict[str, str], list[UploadedFile]]:
    """Parse multipart/form-data bytes into (text_fields, uploaded_files)."""
    boundary = extract_boundary(content_type)
    delimiter = b"--" + boundary

    start = body.find(delimiter)
    if start == -1:
        raise MultipartError("multipart 请求体格式无效（未找到边界）", 400)

    pos = start + len(delimiter)
    fields: dict[str, str] = {}
    files: list[UploadedFile] = []
    part_count = 0

    while pos < len(body):
        # End boundary "--"
        if body[pos : pos + 2] == b"--":
            break
        if body[pos : pos + 2] == b"\r\n":
            pos += 2
        elif body[pos : pos + 1] == b"\n":
            pos += 1
        else:
            raise MultipartError("multipart 边界后格式无效", 400)

        part_count += 1
        if part_count > max_parts:
            raise MultipartError("multipart 字段数量超出限制", 400)

        next_delim = body.find(b"\r\n" + delimiter, pos)
        sep_len = 2
        if next_delim == -1:
            next_delim = body.find(b"\n" + delimiter, pos)
            sep_len = 1
        if next_delim == -1:
            raise MultipartError("multipart 请求体未正常结束", 400)

        part_raw = body[pos:next_delim]
        pos = next_delim + sep_len + len(delimiter)

        hdr_end = part_raw.find(b"\r\n\r\n")
        hdr_sep_len = 4
        if hdr_end == -1:
            hdr_end = part_raw.find(b"\n\n")
            hdr_sep_len = 2
        if hdr_end == -1:
            raise MultipartError("multipart 分段缺少头部结束符", 400)

        header_bytes = part_raw[:hdr_end]
        payload = part_raw[hdr_end + hdr_sep_len :]

        msg = BytesParser(policy=email_default_policy).parsebytes(header_bytes + b"\r\n\r\n")
        cd = msg.get("Content-Disposition", "")
        if not cd:
            continue
        field_name, raw_filename = _parse_content_disposition(cd)
        if not field_name:
            continue

        part_ct = (msg.get("Content-Type") or "").strip()
        is_file_field = raw_filename is not None or field_name in ("file", "image", "attachment")

        if is_file_field:
            if len(payload) == 0:
                continue
            if len(payload) > max_file_bytes:
                limit_mb = max(1, max_file_bytes // (1024 * 1024))
                raise MultipartError(f"附件大小超过限制（最大 {limit_mb} MB）", 413)
            safe_name = sanitize_filename(raw_filename, part_ct)
            files.append(
                UploadedFile(
                    field_name=field_name,
                    filename=safe_name,
                    content_type=part_ct or "application/octet-stream",
                    data=payload,
                )
            )
        else:
            if len(payload) > 128 * 1024:
                raise MultipartError(f"文本字段 {field_name} 过长", 413)
            fields[field_name] = payload.decode("utf-8", errors="replace")

    return fields, files
