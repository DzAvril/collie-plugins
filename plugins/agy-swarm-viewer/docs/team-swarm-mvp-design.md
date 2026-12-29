# Team Agent / Swarm 一体化插件 MVP 设计方案

> 仓库：`collie-agy-swarm-plugin`（Collie Schema v2 本地服务插件）  
> 目标：零修改 Collie 主程序，原地将只读 `agy-swarm-viewer` 升级为可创建、可协作、可管理的 Team Agent / Swarm 平台 MVP，兼容 Collie `v0.5.1` 及以上版本（含 `v0.5.2` / PR `#61` 原子唤醒语义），并完整向下兼容「原生 Agy Swarm」与「Collie 话题只读投影」。

---

## 1. 插件升级定位与平滑替代方案

### 1.1 插件身份与权限声明
- **插件 ID**：保留 `agy-swarm-viewer`（平滑原地替换 `~/.collie/plugins/agy-swarm-viewer`，沿用 `/plugins/agy-swarm-viewer/` 反代前缀、`~/.collie/agy-swarm-viewer/config.json`、`runtime.json` 及侧栏入口，不破坏既有配置与外链）。
- **展示名与版本**：
  - `name`: `Swarm 协作台`（英文 UI 为 `Team Swarm`）
  - `sidebar.title`: `Swarm 协作台`
  - `version`: `0.3.0`
  - `min_collie_version`: `0.5.1`（上游 `collie plugin validate --strict` 兼容）
- **权限声明**：
  ```json
  "permissions": {
    "access": "read_write",
    "write_confirmation": "owner_only"
  }
  ```
- **统一术语**：所有执行成员统一称为 **Agent**（协调者 `coordinator`、成员 Agent、验收 Agent 等），对外接口与 UI 不混用其他称谓。

### 1.2 三层视图与安全边界
插件统一展示三类 Swarm 来源，顶部筛选栏清晰分组标识：

| 来源标识 (`source_type`) | 中文 / 英文分组 | 读写边界 | 渲染上游 (`swarm_board`) |
|---|---|---|---|
| `managed` | 托管蜂群 / Managed | **可交互**：建蜂群、发帖 `@mention` 唤醒、增删/启停 Agent、归档 | 独立 `managed_upstream`（数据根 `${COLLIE_DIR}/agy-swarm-viewer/managed`） |
| `native` | 原生蜂群 / Native | **严格只读**：扫描 `~/.gemini/*/brain`，绝不写入或唤醒 | `upstream`（只读 `~/.gemini/*`） |
| `collie_projection` | 话题投影 / Topics | **严格只读**：SQLite `mode=ro` 投影 `~/.collie/herd.db` | `projection_upstream`（缓存根 `/tmp/agy-swarm-viewer-projections`） |

---

## 2. 数据模型与目录布局

每个托管蜂群使用原版 `swarm_board` 原生支持的 `v1/<realm>/<actor>/<leaf>` 会话 ID 格式：

- **Swarm ID（`conversationId`）**：`v1/collie/managed/<slug>`（例如 `v1/collie/managed/sw-20261228-a1b2c3`）
- **成员 Conversation ID**：
  - `coordinator`：`v1/collie/managed/<slug>`
  - 其他成员 `<name>`：`v1/collie/managed-agent/<slug>-<name>`
- **持久化目录**：`${COLLIE_DIR}/agy-swarm-viewer/managed/`（支持环境变量 `AGY_SWARM_MANAGED_DIR` 覆盖用于隔离测试）：

```text
${COLLIE_DIR}/agy-swarm-viewer/managed/
└── brain/
    └── v1/
        └── collie/
            └── managed/
                └── <slug>/
                    └── .system_generated/
                        └── swarm/
                            ├── meta.json      # 托管蜂群元数据（标题/目标/模板/默认引擎/状态/时间戳）
                            ├── members.json   # 与原版 swarm_board 完全兼容的成员花名册 + 托管扩展字段
                            ├── board.jsonl    # 与原版 swarm_board 完全兼容的共享留言板（只追加）
                            └── plan.json      # 与原版 swarm_board 完全兼容的目标/任务线（驱动蜂巢图与 Overview）
```

### 2.1 文件格式与并发安全
1. **`meta.json`**：
   - `id` (`v1/collie/managed/<slug>`), `slug`, `title`, `goal`, `template`, `status` (`active` | `archived`)
   - `cwd`, `default_kind` (`claude` | `codex` | `antigravity`), `default_model`, `default_effort`, `topic`, `workspace_mode`
   - `created_at`, `updated_at`, `archived_at`
2. **`members.json`**（原生兼容）：
   - `title`: Swarm 标题
   - `members[name]`:
     - 原生必需字段：`conversation_id`, `model`, `role` (`coordinator` | `worker` | `verifier` | `researcher`), `wake_mode` (`working` | `mentions`), `last_read_seq`, `killed`
     - 托管扩展字段：`collie_worker`（绑定的 Collie Agent 名）, `kind`, `raw_model`, `effort`, `cwd`, `brief`, `state` (`pending` | `working` | `waiting` | `hibernated` | `stopped` | `killed` | `failed`), `spawned` (bool), `last_wake_seq`, `last_wake_at`, `created_at`
3. **`board.jsonl`**（原生兼容）：
   - 每行 JSON：`{"seq": 1, "agent": "collie-router" | "coordinator" | "<member>", "time": "YYYY-MM-DD HH:MM:SS", "text": "..."}`（兼容旧 `human` 别名并自动归一化为 `collie-router`）
4. **`plan.json`**（原生兼容）：
   - `goal: {title, line}`, `tasks: {<name>: <brief_line>}`, `threads: [{id, title, goal, tasks: [<name>]}]`
   - 成员增删或状态变更时自动同步，使原版 Hive 蜂巢图、Mentions 协作图、Overview 时间线零改动直接渲染。
5. **并发安全**：进程内按 `slug` 维护 `threading.RLock`，所有 JSON 写入采用 `tmp + os.replace` 原子替换；`board.jsonl` 在锁内顺序递增 `seq` 追加写入。

---

## 3. 控制面 HTTP API 与认证边界

### 3.1 监听与认证边界
- **监听**：严格绑定 `127.0.0.1`（默认端口 `17814`）。
- **只读与上游保护**：
  - `/_sidecar/*` 始终返回 `403`（GET/HEAD）或 `405`（写方法），原版 `swarm_board` 子进程继续保持 `ANTIGRAVITY_AGENTAPI_EXE=/bin/false` 零写权限。
  - 非 `/api/managed/*` 路径上的 `POST`/`PUT`/`PATCH`/`DELETE` 全部返回 `405`。
- **写操作认证（`/api/managed/*` 的 `POST`/`PATCH`/`DELETE`）**：满足以下任一条件放行，否则返回 `401`：
  1. **Collie Hub 反代鉴权通道**：请求携带 `X-Forwarded-Prefix: /plugins/agy-swarm-viewer`（由 Collie Hub 在校验登录 Cookie / Bearer Token 后注入，并已改写同源 `Origin`），若存在 `Origin` 头则校验为本机 loopback 同源；
  2. **本机 CLI / 自动化令牌通道**：请求携带 `X-Swarm-Token: <api_token>` 或 `Authorization: Bearer <api_token>`，与插件启动时生成并写入 `0600` 权限 `runtime.json` 的实例级 `api_token` 做常量时间比对（`hmac.compare_digest`）。

### 3.2 API 清单

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/swarms` | 聚合返回 `managed` + `native` + `collie_projection` 三类蜂群及计数 |
| `GET` | `/api/events` | SSE 实时推送蜂群与消息进度变化 |
| `GET` | `/api/member-detail` | 查看任意来源（含 `managed`）单个 Agent 的详情、任务说明与发言记录 |
| `GET` | `/api/managed/templates` | 获取内置蜂群角色模板与可用默认引擎清单 |
| `GET` | `/api/managed/swarms` | 列出所有托管蜂群 |
| `POST` | `/api/managed/swarms` | 创建托管蜂群（初始化目录/花名册/首帖，自动向主聊天发 0 唤醒 Router 锚点卡片，按配置拉起 Coordinator Agent） |
| `GET` | `/api/managed/swarms/<slug>` | 获取单个托管蜂群详情（含 `meta`、`members`、统计） |
| `GET` | `/api/managed/swarms/<slug>/board` | 读取共享板消息（支持 `?after_seq=N&limit=M`） |
| `POST` | `/api/managed/swarms/<slug>/board` | 发帖（`agent`, `text`, 可选 `trigger_wake`），落盘后异步触发 `@mention` 唤醒 |
| `POST` | `/api/managed/swarms/<slug>/members` | 新增成员 Agent（名称、角色、brief、引擎/模型、是否立即拉起） |
| `POST` | `/api/managed/swarms/<slug>/members/<name>/wake` | 手动唤醒 / 提醒指定 Agent |
| `POST` | `/api/managed/swarms/<slug>/members/<name>/stop` | 停止/休眠或彻底终止指定 Agent（`kill: bool`, `force: bool`） |
| `DELETE` | `/api/managed/swarms/<slug>/members/<name>` | 停止并移除/标记终止指定 Agent |
| `POST` | `/api/managed/swarms/<slug>/close` | 结束并归档蜂群（停止活跃成员 Agent、写归档公告，并向主聊天发 0 唤醒 Router 结案锚点卡片） |
| `POST` | `/api/managed/swarms/<slug>/sync` | 从 Collie Hub 同步当前蜂群成员 Agent 的实时运行状态 |

---

## 4. Agent 侧轻量 CLI 与角色提示词模板

### 4.1 `collie-swarm-ctl`（`swarm_ctl.py`）
零第三方依赖（纯 Python 3.10+ 标准库），可执行脚本位于插件目录 `swarm_ctl.py`（亦可在 `install`/`PATH` 软链为 `collie-swarm-ctl`）。

- **环境变量约定**：
  - `COLLIE_SWARM_URL`：插件本地地址（如 `http://127.0.0.1:17814`）
  - `COLLIE_SWARM_ID`：当前托管蜂群 `slug`（或完整 `v1/collie/managed/<slug>`）
  - `COLLIE_SWARM_MEMBER`：当前 Agent 成员名（如 `coordinator` / `builder` / `verifier`）
  - 认证令牌发现顺序：`COLLIE_SWARM_TOKEN` → `COLLIE_SWARM_RUNTIME_FILE` → `${COLLIE_DIR}/agy-swarm-viewer/runtime.json`（避免将密钥硬编码进 Prompt 或 `herd.db`）。
- **子命令**：
  - `post "<text>"`（支持 `--stdin` / `-` 读多行，支持 `--as <member>`）
  - `read [--after <seq>] [--limit <n>] [--json]`
  - `add <name> --role <worker|verifier|researcher> --brief "<brief>" [--kind <k>] [--model <m>] [--effort <e>] [--no-start]`
  - `status [--json]`
  - `kill <name> [--force] [--stop-only]`
  - `close [--summary "<text>"] [--keep-running]`

### 4.2 内置蜂群模板与角色协议
1. **模板**：
   - `coord-dev-verify`（推荐默认：**协调者 + 研发 + 验收**）：`coordinator` + `builder`（按需或首次 `@builder` 唤醒）+ `verifier`（按需或首次 `@verifier` 唤醒）
   - `coord-only`（**单协调者起步**）：仅拉起 `coordinator`，由其通过 `add` 动态按需扩编成员 Agent
   - `research-build-verify`（**调研 + 研发 + 验收**）：`coordinator` + `researcher` + `builder` + `verifier`
2. **极简协作协议与 0 唤醒主 Router 红线（注入 Prompt）**：
   - **全局红线**：明确禁止托管蜂群成员在协作过程中调用 `collie report`（覆盖 Collie 默认 Worker 尾注），所有委派、回执、验收与完工均只走 `swarm_ctl.py post` 发到共享板；每轮发帖后静默结束回复进入休眠待下次 `@mention` 唤醒，实现蜂群内部协作 **0 唤醒主 Router**；仅在极端需要 Collie Router / 人工介入时在共享板发帖 `@collie-router`（兼容旧 `@human`），不刷主 Router。
   - **Coordinator**：拆解目标、维护分工、用 `post` 通过 `@member` 委派任务、必要时用 `add`/`kill` 增删 Agent、验收完成后向人类总结并可执行 `close`。发完指令后静默结束当前轮次进入休眠等待，绝不空转轮询。
   - **Worker / Builder / Researcher**：读取共享板未读上下文，执行分配任务，完成后用 `post` 汇报结果并 `@verifier` 或 `@coordinator`，随即静默结束轮次休眠待命。
   - **Verifier**：聚焦独立核查、单测与回归验收，明确给出「通过 / 驳回与缺陷清单」并 `@coordinator`（或 `@builder` 返工），随即静默结束轮次休眠。

---

## 5. `@mention` 自动唤醒调度器与 Collie v0.5.1/v0.5.2 兼容

### 5.1 `@mention` 解析规则
- 剔除围栏代码块（`` ```...``` ``）与行内代码后，匹配 `(?<![A-Za-z0-9_.-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_.-])`（天然排除邮箱 `a@b.com`）。
- `@all` 展开为蜂群内除发言者外所有未 `killed` 的成员 Agent。
- `@coordinator` 精确指向 `coordinator`。

### 5.2 防自触发、防重入与防循环保护
1. **防自触发**：永远忽略 `target == sender`（Agent 自己发言里提到自己不会触发自我唤醒）。
2. **状态过滤**：已归档蜂群或 `killed == True` 的成员绝不唤醒。
3. **单成员串行化 + 合并防重入（Coalescing）**：
   - 为每个 `(slug, member)` 维护运行中标记（`in_flight`）与待重检标记（`pending_recheck`）。
   - 若同一 Agent 在唤醒送达前连续收到多条 `@mention`，不并发重复调用 Hub，而是在前一次唤醒完成后检查 `head_seq > last_wake_seq`，合并增量消息一次送达。
4. **防乒乓死循环熔断**：
   - 对非 `collie-router`（含旧 `human` 别名）触发的自动唤醒维护滑动窗口计数（默认 60 秒内单 Agent 最多 6 次自动唤醒），超限则记录提示并暂停自动唤醒，交由 Collie Router / 人工介入（`collie-router` 发帖或手动唤醒不受自动循环熔断阻断）。

### 5.3 Collie `v0.5.1` 与 `v0.5.2`（PR `#61`）双兼容唤醒策略
`hub_client.py` 封装对本机 Collie Hub（读取 `${COLLIE_DIR}/addr` 与 `${COLLIE_DIR}/token`，支持 `AGY_SWARM_HUB_URL` / `AGY_SWARM_HUB_TOKEN` 隔离覆盖）的调用：

1. **未曾拉起的延迟成员 (`spawned == False`)**：直接调用 `POST /api/super/spawn`（带初始角色提示词 + 当前共享板摘要），标记 `spawned = True`。
2. **已创建成员（在线或休眠零耗 Token）**：
   - 先调用 `POST /api/super/send`（`if_busy: "queue"`）。
   - **409 / 瞬态短退避重试**：遇 `409 Conflict`（如 `v0.5.1` 休眠切换竞态 / `worker is hibernating` / `worker changed`）或 `502`/`503`/`504`/连接抖动，按短退避序列（默认 `0.25s → 0.5s → 1.0s → 1.5s`，可配置）自动重试。
   - **休眠无损唤醒回退**：在 `v0.5.2`（含 PR `#61`）下 Hub 会原子吸收或自动 resume 休眠 Agent；若在纯净 `v0.5.1` 下 `POST /api/super/send` 返回 `404`（Agent 已休眠离线），`hub_client.py` 自动回退调用 `POST /api/super/spawn`（携带 `{"resume": collie_worker, "or_send": true, "task": wake_prompt}`，同样带 409 短退避重试），实现**休眠零耗 Token、被 `@` 自动无缝续接上下文**。
   - 若旧 Worker 无可恢复 Session，则回退为以完整角色上下文重新 `spawn` 并更新绑定的 `collie_worker`。

---

## 6. 前端可交互升级（零改原版 `swarm_board` 文件）

保持原版 `swarm_board` 磁盘文件零修改，全部交互能力通过插件自有 `static/shell.html`、`static/shell.css`、`static/shell.js` 壳层实现，沿用 Collie 原生浅/深色主题变量与中/英双语切换：

1. **顶部栏分组与新建入口**：
   - 来源筛选扩展为：`全部 / 托管蜂群 / 原生蜂群 / 话题投影`（All / Managed / Native / Topics）。
   - 右上角（以及空状态卡片）新增 `+ 新建蜂群` 按钮，打开新建弹窗（标题、目标、模板选择、默认引擎、工作目录、是否自动启动协调者）。
2. **托管蜂群专属交互工具**：
   - 顶栏显示 `成员管理` 按钮（打开成员管理抽屉）与 `结束归档` 按钮（确认后调用 `/close`）。
   - 舞台底部（`iframe` 下方）挂载轻量 **人类留言输入栏**：展示当前成员 `@mention` 快捷标签、文本输入框（支持 `Ctrl/Cmd + Enter`）、发送按钮，提交后调用 `POST /api/managed/swarms/<slug>/board` 并即时触发 `@mention` 唤醒与刷新。
   - 成员管理抽屉支持：查看每个 Agent 的角色/引擎/状态、一键 `唤醒` / `停止` / `移除`，以及内联 `+ 添加 Agent` 表单。
3. **只读安全边界视觉隔离**：
   - 切换到 `native`（原生蜂群）或 `collie_projection`（话题投影）时，自动隐藏底部留言框、成员管理与结束归档按钮，顶部状态徽章明确显示 `只读`，严禁误显任何写操作控件。
   - 切换到已归档的托管蜂群时，隐藏发帖输入框并显示 `已归档` 状态徽章。
