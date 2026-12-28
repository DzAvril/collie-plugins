#!/usr/bin/env python3
"""Swarm role templates, system instructions, and Agent wake prompts.

Terminology invariant: all executing participants are consistently named `Agent`.
"""

from __future__ import annotations

import hashlib
import shlex
from pathlib import Path
from typing import Any, Dict, List, Optional

PLUGIN_DIR = Path(__file__).resolve().parent
CTL_SCRIPT_PATH = PLUGIN_DIR / "swarm_ctl.py"

SWARM_TEMPLATES: Dict[str, Dict[str, Any]] = {
    "coord-dev-verify": {
        "id": "coord-dev-verify",
        "name_zh": "协调者 + 研发 + 验收",
        "name_en": "Coordinator + Builder + Verifier",
        "desc_zh": "经典三人协作团队：协调者拆解派发，研发 Agent 实施，验收 Agent 独立测试核查。",
        "desc_en": "Standard 3-Agent squad: Coordinator plans & delegates, Builder implements, Verifier independently tests.",
        "members": [
            {
                "name": "coordinator",
                "role": "coordinator",
                "brief": "负责拆解目标、维护分工、在共享板 @mention 委派与汇总交付。",
                "auto_start": True,
            },
            {
                "name": "builder",
                "role": "worker",
                "brief": "负责方案落地、代码/文档修改与自测，完成后在共享板汇报并 @verifier。",
                "auto_start": False,
            },
            {
                "name": "verifier",
                "role": "verifier",
                "brief": "负责独立复核、运行测试与回归检查，给出通过或缺陷清单并 @coordinator。",
                "auto_start": False,
            },
        ],
    },
    "coord-only": {
        "id": "coord-only",
        "name_zh": "单协调者起步",
        "name_en": "Coordinator Only (Dynamic)",
        "desc_zh": "仅启动协调者 Agent，由协调者根据任务复杂度按需动态增编成员 Agent。",
        "desc_en": "Start with Coordinator Agent only; dynamically add specialized Agents on demand.",
        "members": [
            {
                "name": "coordinator",
                "role": "coordinator",
                "brief": "作为蜂群协调者评估目标，按需通过 CLI 动态添加并调度成员 Agent。",
                "auto_start": True,
            },
        ],
    },
    "research-build-verify": {
        "id": "research-build-verify",
        "name_zh": "调研 + 研发 + 验收",
        "name_en": "Researcher + Builder + Verifier",
        "desc_zh": "适合复杂改造：先由调研 Agent 摸清上下文，再交研发 Agent 实施与验收 Agent 核查。",
        "desc_en": "Full 4-Agent pipeline: Coordinator + Researcher + Builder + Verifier.",
        "members": [
            {
                "name": "coordinator",
                "role": "coordinator",
                "brief": "协调调研、实施与验收三阶段节奏，收敛结论并向人类汇报。",
                "auto_start": True,
            },
            {
                "name": "researcher",
                "role": "researcher",
                "brief": "只读调研代码库、文档与约束，输出结构化发现并 @coordinator / @builder。",
                "auto_start": False,
            },
            {
                "name": "builder",
                "role": "worker",
                "brief": "基于调研结论完成代码实现与单元测试，完成后 @verifier 验收。",
                "auto_start": False,
            },
            {
                "name": "verifier",
                "role": "verifier",
                "brief": "独立执行验收、边界与回归检查，给出明确验收结论并 @coordinator。",
                "auto_start": False,
            },
        ],
    },
}

DEFAULT_TEMPLATE_ID = "coord-dev-verify"


def list_templates() -> List[Dict[str, Any]]:
    return [
        {
            "id": tpl["id"],
            "name_zh": tpl["name_zh"],
            "name_en": tpl["name_en"],
            "desc_zh": tpl["desc_zh"],
            "desc_en": tpl["desc_en"],
            "members": [dict(m) for m in tpl["members"]],
        }
        for tpl in SWARM_TEMPLATES.values()
    ]


def get_template(template_id: str) -> Dict[str, Any]:
    tid = (template_id or "").strip() or DEFAULT_TEMPLATE_ID
    return SWARM_TEMPLATES.get(tid) or SWARM_TEMPLATES[DEFAULT_TEMPLATE_ID]


REMOTE_CTL_PATH = "$HOME/.collie/agy-swarm-viewer/swarm_ctl.py"


def compute_ctl_sha256() -> str:
    """Return the pinned SHA-256 hex digest of the bundled `swarm_ctl.py`."""
    return hashlib.sha256(CTL_SCRIPT_PATH.read_bytes()).hexdigest()


def build_remote_bootstrap_cmd(expected_sha256: Optional[str] = None) -> str:
    """Build a zero-secret remote bootstrap command with pinned SHA-256 verification and atomic install.

    Security invariants:
    - Uses explicit `if got != expected: raise SystemExit(...)` (never `assert`, so `python -O` cannot bypass).
    - Requires HTTPS for non-loopback Hub URLs by default (refuses plaintext non-loopback HTTP unless
      explicitly overridden via `COLLIE_SWARM_ALLOW_INSECURE_HTTP=1`).
    """
    digest = (expected_sha256 or compute_ctl_sha256()).strip().lower()
    py_code = "\n".join(
        [
            "import hashlib, json, os, pathlib, secrets, urllib.error, urllib.parse, urllib.request",
            'c = pathlib.Path(os.environ.get("COLLIE_DIR") or "~/.collie").expanduser()',
            'd = json.loads((c / "node.json").read_text(encoding="utf-8"))',
            'h = str(d["hub"]).strip().rstrip("/")',
            'if "://" not in h:',
            '    lh = h.split("/", 1)[0].split(":", 1)[0].lower()',
            '    h = ("http://" if lh in ("127.0.0.1", "localhost", "[::1]") else "https://") + h',
            "p = urllib.parse.urlsplit(h)",
            'host = (p.hostname or "").lower()',
            'is_loopback = host in ("127.0.0.1", "localhost", "::1")',
            'if p.scheme.lower() != "https" and not is_loopback and os.environ.get("COLLIE_SWARM_ALLOW_INSECURE_HTTP") != "1":',
            '    raise SystemExit("refusing insecure non-loopback HTTP hub URL; use https:// or an SSH loopback tunnel")',
            "def _safe_url(raw):",
            "    try:",
            "        ru = urllib.parse.urlsplit(str(raw or ''))",
            '        rhost = f"[{ru.hostname}]" if (ru.hostname and ":" in ru.hostname) else (ru.hostname or "")',
            '        rnet = f"{rhost}:{ru.port}" if (rhost and ru.port) else rhost',
            '        return f"{ru.scheme}://{rnet}{ru.path}" if (ru.scheme and rnet) else (ru.path or "<redacted>")',
            "    except ValueError:",
            '        return "<redacted>"',
            "class _NoRedirect(urllib.request.HTTPRedirectHandler):",
            "    def http_error_302(self, req, fp, code, msg, headers):",
            '        loc = (headers.get("location") or headers.get("uri") or "") if headers else ""',
            '        raise SystemExit(f"refusing HTTP {code} redirect on authenticated request to {_safe_url(loc)}")',
            "    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302",
            "    def redirect_request(self, req, fp, code, msg, headers, newurl):",
            '        raise SystemExit(f"refusing HTTP {code} redirect on authenticated request to {_safe_url(newurl)}")',
            "op = urllib.request.build_opener(_NoRedirect)",
            "def _fetch(req, timeout):",
            "    try:",
            "        return op.open(req, timeout=timeout).read()",
            "    except urllib.error.HTTPError as e:",
            '        raise SystemExit(f"bootstrap HTTP {e.code} error on {_safe_url(e.geturl())}")',
            "    except urllib.error.URLError as e:",
            '        raise SystemExit(f"bootstrap request error: {type(e.reason).__name__}")',
            "def _ex():",
            '    req = urllib.request.Request(h + "/api/node/local-session", data=b"{}", headers={"Authorization": "Bearer " + d["token"], "Content-Type": "application/json"})',
            '    return json.loads(_fetch(req, 10))["token"]',
            't = str(d.get("ui_token") or "").strip()',
            'mt = str(d.get("token") or "").strip()',
            "used_ex = False",
            "if not t and mt:",
            "    t = _ex()",
            "    used_ex = True",
            'u = h + "/plugins/agy-swarm-viewer/api/managed/swarm-ctl"',
            "try:",
            '    raw = op.open(urllib.request.Request(u, headers={"Authorization": "Bearer " + t}), timeout=15).read()',
            "except urllib.error.HTTPError as e:",
            "    if e.code == 401 and mt and not used_ex:",
            "        t = _ex()",
            '        raw = _fetch(urllib.request.Request(u, headers={"Authorization": "Bearer " + t}), 15)',
            "    else:",
            '        raise SystemExit(f"bootstrap HTTP {e.code} error on {_safe_url(e.geturl())}")',
            "except urllib.error.URLError as e:",
            '    raise SystemExit(f"bootstrap request error: {type(e.reason).__name__}")',
            "got = hashlib.sha256(raw).hexdigest()",
            f"if got != {digest!r}:",
            f'    raise SystemExit(f"swarm_ctl sha256 mismatch: {{got}} != {digest}")',
            'out = c / "agy-swarm-viewer" / "swarm_ctl.py"',
            "out.parent.mkdir(parents=True, exist_ok=True)",
            'tmp = out.with_name(f".swarm_ctl.tmp.{os.getpid()}.{secrets.token_hex(4)}")',
            "tmp.write_bytes(raw)",
            "os.chmod(tmp, 0o600)",
            "os.replace(tmp, out)",
            'print("ready:", out)',
        ]
    )
    return f"python3 -c {shlex.quote(py_code)}"


REMOTE_BOOTSTRAP_CMD = build_remote_bootstrap_cmd()


def _is_remote_machine(machine: str) -> bool:
    s = str(machine or "").strip().lower()
    return bool(s and s not in ("hub", "local"))


def _default_local_ctl_cmd() -> str:
    return f"python3 {shlex.quote(str(CTL_SCRIPT_PATH))}"


def _cli_env_block(
    *,
    swarm_url: str,
    swarm_slug: str,
    member_name: str,
    ctl_cmd: Optional[str] = None,
    machine: str = "",
    member_token: str = "",
    member_token_file: str = "",
) -> str:
    q_slug = shlex.quote(swarm_slug)
    q_member = shlex.quote(member_name)
    if _is_remote_machine(machine):
        cmd = f'python3 "{REMOTE_CTL_PATH}"'
        boot_cmd = build_remote_bootstrap_cmd()
        tok_part = f"COLLIE_SWARM_MEMBER_TOKEN={shlex.quote(member_token)} " if member_token else ""
        return (
            f"# 远端节点（@{machine}）模式：自动读取本机 ~/.collie/node.json 经 Collie Hub 反代连接共享板（无需 COLLIE_SWARM_URL）\n"
            f"# 1) 先同步并校验 SHA-256 后的客户端到 {REMOTE_CTL_PATH}：\n"
            f"{boot_cmd}\n"
            f"# 2) CLI 命令前缀（已绑定成员凭据，无需手动填 URL）：\n"
            f"{tok_part}COLLIE_SWARM_ID={q_slug} COLLIE_SWARM_MEMBER={q_member} {cmd}"
        )
    cmd = ctl_cmd or _default_local_ctl_cmd()
    q_url = shlex.quote(swarm_url)
    tok_line = ""
    tok_prefix = ""
    if member_token_file:
        q_tf = shlex.quote(member_token_file)
        tok_line = f"COLLIE_SWARM_MEMBER_TOKEN_FILE={q_tf}\n"
        tok_prefix = f"COLLIE_SWARM_MEMBER_TOKEN_FILE={q_tf} "
    elif member_token:
        q_tk = shlex.quote(member_token)
        tok_line = f"COLLIE_SWARM_MEMBER_TOKEN={q_tk}\n"
        tok_prefix = f"COLLIE_SWARM_MEMBER_TOKEN={q_tk} "
    return (
        f"COLLIE_SWARM_URL={q_url}\n"
        f"COLLIE_SWARM_ID={q_slug}\n"
        f"COLLIE_SWARM_MEMBER={q_member}\n"
        f"{tok_line}"
        f"CLI 命令前缀：`COLLIE_SWARM_URL={q_url} COLLIE_SWARM_ID={q_slug} "
        f"COLLIE_SWARM_MEMBER={q_member} {tok_prefix}{cmd}`"
    )


def _format_roster_lines(members: Dict[str, Dict[str, Any]]) -> str:
    lines: List[str] = []
    for name, info in members.items():
        role = str(info.get("swarm_role") or info.get("role") or "worker")
        state = "killed" if info.get("killed") else str(info.get("state") or "waiting")
        mach = str(info.get("machine") or "").strip()
        mach_tag = f", @{mach}" if _is_remote_machine(mach) else ""
        brief = str(info.get("brief") or "").strip()
        tail = f" — {brief}" if brief else ""
        lines.append(f"- @{name} ({role}, {state}{mach_tag}){tail}")
    return "\n".join(lines) if lines else "- (暂无成员)"


def _format_board_excerpt(messages: List[Dict[str, Any]], max_items: int = 12) -> str:
    if not messages:
        return "(暂无共享板消息)"
    tail = messages[-max_items:]
    lines: List[str] = []
    for msg in tail:
        seq = msg.get("seq", "?")
        ag = msg.get("agent", "unknown")
        tm = msg.get("time", "")
        txt = str(msg.get("text") or "").strip()
        if len(txt) > 900:
            txt = txt[:899].rstrip() + "…"
        lines.append(f"[#{seq} {tm}] @{ag}: {txt}")
    return "\n".join(lines)


def build_agent_initial_prompt(
    *,
    meta: Dict[str, Any],
    members: Dict[str, Dict[str, Any]],
    member_name: str,
    member_info: Dict[str, Any],
    recent_messages: List[Dict[str, Any]],
    swarm_url: str,
    ctl_cmd: Optional[str] = None,
    member_token: str = "",
    member_token_file: str = "",
    remaining_unread: int = 0,
) -> str:
    """Build a crisp, self-contained role prompt for a newly spawned Agent."""
    role = str(member_info.get("swarm_role") or member_info.get("role") or ("coordinator" if member_name == "coordinator" else "worker")).lower()
    slug = str(meta.get("slug") or "")
    title = str(meta.get("title") or slug)
    goal = str(meta.get("goal") or "").strip()
    brief = str(member_info.get("brief") or "").strip()
    machine = str(member_info.get("machine") or "").strip()
    cmd = ctl_cmd or _default_local_ctl_cmd()
    env_block = _cli_env_block(
        swarm_url=swarm_url,
        swarm_slug=slug,
        member_name=member_name,
        ctl_cmd=cmd,
        machine=machine,
        member_token=member_token,
        member_token_file=member_token_file,
    )

    if role == "coordinator":
        role_guide = (
            "你是本蜂群的 **Coordinator Agent（协调者）**。\n"
            "职责与协作协议：\n"
            "1. 将总目标拆解为清晰的阶段与分工，优先通过共享板 `@<member>` 委派任务（在消息中写明 `@<name>` 会自动唤醒对应 Agent，未启动的成员也会在首次被 `@` 时自动拉起）。\n"
            "2. 如现有成员不足，可使用 `add <name> --role <worker|verifier|researcher> --brief \"...\"` 动态扩编 Agent；任务结束或无需保留时可用 `kill <name>` 回收。\n"
            "3. 成员回报验收通过后，先在共享板以 **`[done]` 开头**发帖汇总最终交付结论（例如 `post \"[done] 全部目标已完成并通过验收：...\"`），再立即调用 `close --summary \"...\"` 结束并归档蜂群（归档会自动停机成员并向主聊天发送结案锚点卡片）。\n"
            "4. **严禁调用 `collie report` & 零空转休眠纪律**：每次通过 `swarm_ctl.py post` 发完委派或汇总消息后立即静默结束当前回复，绝不调用 `collie report`、不要 `sleep` 或轮询等待；当成员或 Collie Router 再次 `@coordinator` 时，系统会自动唤醒你。仅在极端需要 Collie Router / 人工介入时在板贴 `@collie-router`。"
        )
        cli_examples = (
            "- 读取共享板：`read --after 0`\n"
            "- 发帖并唤醒成员：`post \"@builder 请完成...\"`\n"
            "- 查看蜂群状态：`status`\n"
            "- 新增 Agent：`add reviewer --role verifier --brief \"负责代码审查\"`（可加 `--machine <节点名>` 跨机派发）\n"
            "- 终止 Agent：`kill builder`\n"
            "- 汇总结案帖（必须以 `[done]` 开头）：`post \"[done] 全部目标已完成并通过验收：...\"`\n"
            "- 结束归档蜂群：`close --summary \"全部验收通过\"`"
        )
    elif role == "verifier":
        role_guide = (
            "你是本蜂群的 **Verifier Agent（验收 Agent）**。\n"
            "职责与协作协议：\n"
            "1. 读取共享板中交付物与上下文，独立执行验证、测试与边界核查，只报告真实运行过的结论。\n"
            "2. 验证通过请通过 `swarm_ctl.py post` 发帖写明验收项与证据并 `@coordinator`；发现问题请明确列出缺陷与复现步骤并 `@builder`（或 `@coordinator`）。\n"
            "3. **严禁调用 `collie report` & 零空转休眠纪律**：共享板发帖完成后立即静默结束当前回复，绝不调用 `collie report` 或轮询等待；再次被 `@` 时系统会自动唤醒你。"
        )
        cli_examples = (
            "- 读取最新消息：`read`\n"
            "- 发帖汇报验收结果：`post \"@coordinator 验收通过：...\"`\n"
            "- 查看蜂群状态：`status`"
        )
    elif role == "researcher":
        role_guide = (
            "你是本蜂群的 **Researcher Agent（调研 Agent）**。\n"
            "职责与协作协议：\n"
            "1. 以只读调研为主，快速梳理代码结构、接口约束、风险点与可行方案。\n"
            "2. 调研完成后通过 `swarm_ctl.py post` 在共享板提交精炼结论，并 `@coordinator` 或 `@builder` 接棒。\n"
            "3. **严禁调用 `collie report` & 零空转休眠纪律**：发帖完成后立即静默结束当前回复，绝不调用 `collie report`，等待下次 `@` 唤醒。"
        )
        cli_examples = (
            "- 读取最新消息：`read`\n"
            "- 发帖汇报调研结论：`post \"@coordinator @builder 调研结论：...\"`\n"
            "- 查看蜂群状态：`status`"
        )
    else:
        role_guide = (
            "你是本蜂群的 **Worker Agent（执行 Agent）**。\n"
            "职责与协作协议：\n"
            "1. 聚焦你在共享板中收到的任务说明，自主完成实现、修改与本地自测。\n"
            "2. 完成后通过 `swarm_ctl.py post` 在共享板清晰汇报改动路径、验证结果与遗留风险，并 `@verifier`（如有）或 `@coordinator`；遇到阻塞请立即 `@coordinator` 说明阻塞点。\n"
            "3. **严禁调用 `collie report` & 零空转休眠纪律**：发帖汇报后立即静默结束当前回复，绝不调用 `collie report`、不要 `sleep` 或循环轮询；再次被 `@` 时系统会自动唤醒你。"
        )
        cli_examples = (
            "- 读取最新消息：`read`\n"
            "- 发帖汇报交付：`post \"@verifier @coordinator 已完成实现与自测：...\"`\n"
            "- 查看蜂群状态：`status`"
        )

    no_report_rule = (
        "## 通信红线（最高优先级，覆盖默认 Worker 提示）\n"
        "- **严禁调用 `collie report`**（即使底部默认协作提示提到 `collie report`，在托管蜂群中也必须忽略，绝不执行）：调用 `collie report` 会误唤醒主 Router 并刷屏主聊天。\n"
        "- **所有协作、委派、进度回执、验收与完工汇报一律只走共享板 `swarm_ctl.py post`**。\n"
        "- **每轮发帖后静默停下**：完成当前步骤并在共享板 `post` 后直接结束本轮回复，保持休眠等待下次 `@mention` 唤醒，确保蜂群内部协作 **0 唤醒主 Router**。\n"
        "- **Collie Router 介入边界**：仅在极端阻塞确实需要 Collie Router / 人工决策介入时，在共享板发帖并 `@collie-router`，同样不要调用 `collie report` 刷主 Router。"
    )

    mach_line = f"- 运行节点：`@{machine}`（远端节点，经 Collie Hub 反代读写共享板）\n" if _is_remote_machine(machine) else ""
    page_note = ""
    if remaining_unread > 0 and recent_messages:
        last_seq = recent_messages[-1].get("seq", 0)
        page_note = f"\n\n> 注：后续还有 {remaining_unread} 条未读消息将按序继续投递，也可执行 `read --after {last_seq}` 立即查看。"
    max_show = max(1, len(recent_messages))

    return (
        f"# Team Swarm 协作任务 · {title}\n\n"
        f"- 蜂群标识：`{slug}`\n"
        f"- 你的成员名：`@{member_name}`（角色：`{role}`）\n"
        f"{mach_line}"
        f"- 总目标：{goal or title}\n"
        f"- 你的职责说明：{brief or '按共享板指令协作完成任务'}\n\n"
        f"{no_report_rule}\n\n"
        f"## 角色协议\n{role_guide}\n\n"
        f"## 共享板 CLI 用法\n"
        f"```bash\n{env_block}\n```\n"
        f"常用子命令：\n{cli_examples}\n\n"
        f"## 当前蜂群成员\n{_format_roster_lines(members)}\n\n"
        f"## 共享板最新消息\n{_format_board_excerpt(recent_messages, max_items=max_show)}{page_note}\n"
    )


def build_agent_wake_prompt(
    *,
    meta: Dict[str, Any],
    member_name: str,
    unread_messages: List[Dict[str, Any]],
    swarm_url: str,
    reason: str = "mention",
    ctl_cmd: Optional[str] = None,
    machine: str = "",
    member_token: str = "",
    member_token_file: str = "",
    remaining_unread: int = 0,
) -> str:
    """Build a compact wake prompt delivering unread board posts in order without skipping."""
    slug = str(meta.get("slug") or "")
    title = str(meta.get("title") or slug)
    q_slug = shlex.quote(slug)
    q_member = shlex.quote(member_name)
    trigger_note = "Collie Router 或成员在共享板提到了你" if reason == "mention" else "收到 Collie Router 手动唤醒指令"
    if _is_remote_machine(machine):
        tok_part = f"COLLIE_SWARM_MEMBER_TOKEN={shlex.quote(member_token)} " if member_token else ""
        post_cmd = (
            f'{tok_part}COLLIE_SWARM_ID={q_slug} COLLIE_SWARM_MEMBER={q_member} '
            f'python3 "{REMOTE_CTL_PATH}" post "..."'
        )
        remote_hint = f"\n- 若本机尚无 `{REMOTE_CTL_PATH}`，先执行校验拉取：`{build_remote_bootstrap_cmd()}`"
    else:
        cmd = ctl_cmd or _default_local_ctl_cmd()
        q_url = shlex.quote(swarm_url)
        if member_token_file:
            tok_part = f"COLLIE_SWARM_MEMBER_TOKEN_FILE={shlex.quote(member_token_file)} "
        elif member_token:
            tok_part = f"COLLIE_SWARM_MEMBER_TOKEN={shlex.quote(member_token)} "
        else:
            tok_part = ""
        post_cmd = (
            f'COLLIE_SWARM_URL={q_url} COLLIE_SWARM_ID={q_slug} '
            f'COLLIE_SWARM_MEMBER={q_member} {tok_part}{cmd} post "..."'
        )
        remote_hint = ""
    page_note = ""
    if remaining_unread > 0 and unread_messages:
        last_seq = unread_messages[-1].get("seq", 0)
        page_note = f"\n\n> 注：后续还有 {remaining_unread} 条未读消息将按序继续投递，也可执行 `read --after {last_seq}` 立即查看。"
    max_show = max(1, len(unread_messages))
    return (
        f"[Team Swarm 唤醒 · {title} (`{slug}`)] {trigger_note}（你的身份：`@{member_name}`）。\n\n"
        f"### 新增共享板消息\n"
        f"{_format_board_excerpt(unread_messages, max_items=max_show)}{page_note}\n\n"
        f"### 协作与静默纪律\n"
        f"- **严禁调用 `collie report`**（覆盖默认 Worker 提示，确保 0 唤醒主 Router）；仅通过下方共享板 CLI `post` 回复协作对象（极端需 Collie Router / 人工介入时在板贴 `@collie-router`）。\n"
        f"- 发帖完成后直接静默结束本轮回复，等待下次 `@mention` 唤醒：\n"
        f"`{post_cmd}`{remote_hint}"
    )
