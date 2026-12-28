"""Unit tests for multipart.py (parsing, sanitization, size limits)."""

from __future__ import annotations

import unittest

from multipart import MultipartError, parse_multipart, sanitize_filename


def build_multipart(boundary: str, parts: list[tuple[str, bytes, str | None, str | None]]) -> tuple[bytes, str]:
    """Helper to build a multipart/form-data payload.

    Each part is (field_name, data_bytes, filename_or_none, content_type_or_none).
    """
    chunks: list[bytes] = []
    b = boundary.encode("ascii")
    for name, data, filename, ct in parts:
        chunks.append(b"--" + b + b"\r\n")
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename is not None:
            disp += f'; filename="{filename}"'
        chunks.append(disp.encode("utf-8") + b"\r\n")
        if ct:
            chunks.append(f"Content-Type: {ct}\r\n".encode("utf-8"))
        chunks.append(b"\r\n")
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(b"--" + b + b"--\r\n")
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class MultipartTests(unittest.TestCase):
    def test_parse_fields_and_file(self) -> None:
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        body, ct = build_multipart(
            "----CollieBoundary123",
            [
                ("text", "帮我看看这张截图".encode("utf-8"), None, None),
                ("wait", b"false", None, None),
                ("file", png_bytes, "screen shot.PNG", "image/png"),
            ],
        )
        fields, files = parse_multipart(body, ct, max_file_bytes=1024 * 1024)
        self.assertEqual(fields["text"], "帮我看看这张截图")
        self.assertEqual(fields["wait"], "false")
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].filename, "screen_shot.png")
        self.assertEqual(files[0].data, png_bytes)

    def test_sanitize_filename_traversal_and_allowed_ext(self) -> None:
        self.assertEqual(sanitize_filename("../../etc/passwd.png", "image/png"), "passwd.png")
        self.assertEqual(sanitize_filename(r"C:\Users\me\照片 1.HEIC", "image/heic"), "照片_1.heic")
        self.assertEqual(sanitize_filename("", "image/jpeg"), "shortcut_upload.jpg")

    def test_reject_disallowed_extension(self) -> None:
        with self.assertRaises(MultipartError) as ctx:
            sanitize_filename("payload.sh", "text/x-shellscript")
        self.assertEqual(ctx.exception.status, 400)

        with self.assertRaises(MultipartError) as ctx2:
            sanitize_filename("evil.exe", "application/octet-stream")
        self.assertEqual(ctx2.exception.status, 400)

    def test_reject_oversized_file(self) -> None:
        body, ct = build_multipart(
            "----LimitTest",
            [("image", b"A" * 2048, "big.jpg", "image/jpeg")],
        )
        with self.assertRaises(MultipartError) as ctx:
            parse_multipart(body, ct, max_file_bytes=1024)
        self.assertEqual(ctx.exception.status, 413)

    def test_missing_boundary_rejected(self) -> None:
        with self.assertRaises(MultipartError) as ctx:
            parse_multipart(b"hello", "multipart/form-data", max_file_bytes=1024)
        self.assertEqual(ctx.exception.status, 400)


if __name__ == "__main__":
    unittest.main()
