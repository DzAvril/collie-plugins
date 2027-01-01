"""Unit tests for speech.py: trigger matching, Markdown cleaning, chunking, DND, interim ack."""

from datetime import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from speech import (
    LONG_REPLY_TAIL,
    clean_for_speech,
    is_in_dnd,
    looks_like_interim_ack,
    match_trigger,
    split_into_speech_chunks,
)


class TestSpeech(unittest.TestCase):
    def test_prefix_match_and_strip_longest_first(self) -> None:
        prefixes = ["可乐", "问可乐", "帮我问", "问狗子"]
        ok, q, pref = match_trigger("问可乐，今天北京天气怎么样", prefixes, mode="prefix")
        self.assertTrue(ok)
        self.assertEqual(pref, "问可乐")
        self.assertEqual(q, "今天北京天气怎么样")

        ok2, q2, pref2 = match_trigger("可乐：帮我查一下日程", prefixes, mode="prefix")
        self.assertTrue(ok2)
        self.assertEqual(pref2, "可乐")
        self.assertEqual(q2, "帮我查一下日程")

    def test_prefix_only_without_body_ignored(self) -> None:
        ok, q, _ = match_trigger("问可乐，", ["问可乐", "可乐"], mode="prefix")
        self.assertFalse(ok)
        self.assertEqual(q, "")

    def test_prefix_not_matched_for_smart_home_command(self) -> None:
        ok, _, _ = match_trigger("打开客厅灯", ["问可乐", "可乐"], mode="prefix")
        self.assertFalse(ok)
        # Mid-sentence occurrence of prefix must NOT falsely trigger
        ok2, _, _ = match_trigger("帮我买一瓶可乐", ["问可乐", "可乐"], mode="prefix")
        self.assertFalse(ok2)
        ok3, _, _ = match_trigger("客厅的空调调到二十八度", ["问可乐", "可乐", "狗子"], mode="prefix")
        self.assertFalse(ok3)

    def test_prefix_matches_xiaoai_asr_homophones_and_short_lead_in(self) -> None:
        prefixes = ["问可乐", "可乐", "帮我问", "问狗子", "狗子"]
        ok1, q1, p1 = match_trigger("揾可乐今天天气怎么样", prefixes, mode="prefix")
        self.assertTrue(ok1)
        self.assertEqual(p1, "问可乐")
        self.assertEqual(q1, "今天天气怎么样")

        ok2, q2, p2 = match_trigger("揾可乐明天早上几点下雨", prefixes, mode="prefix")
        self.assertTrue(ok2)
        self.assertEqual(p2, "问可乐")
        self.assertEqual(q2, "明天早上几点下雨")

        ok3, q3, p3 = match_trigger("喂狗子今天天气怎么样", prefixes, mode="prefix")
        self.assertTrue(ok3)
        self.assertEqual(p3, "问狗子")
        self.assertEqual(q3, "今天天气怎么样")

        ok4, q4, p4 = match_trigger("嗯，帮我问明天几点下雨", prefixes, mode="prefix")
        self.assertTrue(ok4)
        self.assertEqual(p4, "帮我问")
        self.assertEqual(q4, "明天几点下雨")

    def test_always_mode_matches_anything_and_strips_optional_prefix(self) -> None:
        ok, q, pref = match_trigger("今天几点下雨", ["问可乐"], mode="always")
        self.assertTrue(ok)
        self.assertEqual(q, "今天几点下雨")
        self.assertEqual(pref, "")

        ok2, q2, pref2 = match_trigger("问可乐，今天几点下雨", ["问可乐"], mode="always")
        self.assertTrue(ok2)
        self.assertEqual(q2, "今天几点下雨")
        self.assertEqual(pref2, "问可乐")

    def test_clean_markdown_code_urls_paths_emojis(self) -> None:
        raw = (
            "## 今日概览 🚀\n"
            "- 已完成 [部署报告](https://example.com/report)\n"
            "- 日志位于 `/home/user/.collie/collie-xiaoai/service.log` 和 ~/workspace/app.py\n"
            "```python\nprint('secret_code')\n```\n"
            "访问 https://collie.example.com/status 查看详情 ✅"
        )
        spoken, truncated = clean_for_speech(raw, max_chars=250)
        self.assertFalse(truncated)
        self.assertNotIn("```", spoken)
        self.assertNotIn("secret_code", spoken)
        self.assertNotIn("https://", spoken)
        self.assertNotIn("/home/user", spoken)
        self.assertNotIn("~/workspace", spoken)
        self.assertNotIn("🚀", spoken)
        self.assertNotIn("✅", spoken)
        self.assertIn("今日概览", spoken)
        self.assertIn("部署报告", spoken)

    def test_long_reply_truncation_appends_web_notice(self) -> None:
        long_text = "这是一段很长的测试总结，用来验证语音播报是否会在合理字数内自动截断并提示用户去网页查看完整内容。" * 8
        spoken, truncated = clean_for_speech(long_text, max_chars=120)
        self.assertTrue(truncated)
        self.assertTrue(spoken.endswith(LONG_REPLY_TAIL))
        self.assertLessEqual(len(spoken), 120 + len(LONG_REPLY_TAIL) + 5)

    def test_split_into_speech_chunks(self) -> None:
        text = "第一句话比较短。第二句话也不算太长，用来测试按句合并。第三句话继续补充一些内容，确保会分成多个自然语音段。第四句话收尾。"
        chunks = split_into_speech_chunks(text, chunk_size=35)
        self.assertGreaterEqual(len(chunks), 2)
        for c in chunks:
            self.assertLessEqual(len(c), 35)
        self.assertEqual("".join(chunks), text)

    def test_dnd_overnight_and_daytime_and_disabled(self) -> None:
        self.assertTrue(is_in_dnd(datetime(2026, 12, 31, 23, 30), True, "23:00", "07:30"))
        self.assertTrue(is_in_dnd(datetime(2026, 12, 31, 3, 15), True, "23:00", "07:30"))
        self.assertFalse(is_in_dnd(datetime(2026, 12, 31, 7, 30), True, "23:00", "07:30"))
        self.assertFalse(is_in_dnd(datetime(2026, 12, 31, 14, 0), True, "23:00", "07:30"))
        self.assertFalse(is_in_dnd(datetime(2026, 12, 31, 23, 30), False, "23:00", "07:30"))
        # Daytime window
        self.assertTrue(is_in_dnd(datetime(2026, 12, 31, 13, 30), True, "13:00", "14:00"))
        self.assertFalse(is_in_dnd(datetime(2026, 12, 31, 14, 5), True, "13:00", "14:00"))

    def test_looks_like_interim_ack(self) -> None:
        self.assertTrue(looks_like_interim_ack("好的，已派发后台处理，完成后通知你。"))
        self.assertFalse(looks_like_interim_ack("明天北京晴，气温零下 3 到 6 度，适合出门。"))


if __name__ == "__main__":
    unittest.main()
