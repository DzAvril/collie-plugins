# collie-shortcuts（iOS 快捷指令）

零第三方依赖、纯 Python 3.9+ 标准库实现的 **Collie schema v2** 服务插件，让你直接从 iPhone / iPad / Apple Watch / Siri 的 **iOS 快捷指令（Shortcuts）** 向 Collie 主程序（`chat:main`）发送文字、语音转写与图片/文件附件。

## 特性

- **零依赖 & 严格规范**：完全遵循 Collie v0.4.14 `schema_version: 2` 服务插件规范，仅绑定 `127.0.0.1` 回环地址，支持 `port=0` 自动分配或固定端口。
- **真·一键安装到 iPhone（v0.9.5 四款官方签名快捷指令）**：
  - **「发给 Collie」**（[`static/collie-send.shortcut`](static/collie-send.shortcut)）：经苹果官方 `shortcuts sign --mode anyone` 签名的全能无密钥快捷指令，集 **多轮文字聊 + 相册/截屏分享传图 + 动态渲染 Collie `--opt` / `--suggest` 选项按钮 + 续等后续回复** 于一体；0 搭积木、0 手填，首次运行自动保存配置到 `iCloud Drive/Shortcuts/collie-shortcuts-config.json` 并清空剪贴板；`/shortcut/collie-share-image.shortcut` 向后兼容指向同一文件。
  - **「问 Collie」**（[`static/collie-siri.shortcut`](static/collie-siri.shortcut)）：独立免提语音问答快捷指令，共享同一份 iCloud 配置（免重配），启动后立即通过 `Dictate Text`（中文听写、停顿自动结束）收音，同步 POST 至 `/api/send`（`wait=true`, `source=siri`）并用 `Speak Text` 朗读去 Markdown 的 `display_reply`（失败或 401 时语音播报错误提示）。
  - **「截屏发给 Collie」**（[`static/collie-screenshot.shortcut`](static/collie-screenshot.shortcut)）：独立一键截屏快捷指令，共享「发给 Collie」iCloud 配置（免重配），触发后第 1 步立即无遮挡截屏，再可选输入附带文字说明并上传给 Collie，支持同步查看回复与多轮追问（适合绑定 iPhone 轻点背面三下触发）。
  - **「同步健康给 Collie」**（[`static/collie-health.shortcut`](static/collie-health.shortcut)）：独立 Apple 健康每日同步快捷指令，与「发给 Collie」共享同一份 iCloud 配置（免重配），默认同步昨日完整全天 20 项 Apple 健康指标 + 昨夜睡眠（含每条样本 `Start Date` 时间戳用于后端按日精确归属），自动清洗汇总、按日幂等落盘（`data/health/YYYY-MM-DD.json` + `history.jsonl`）并计算较前日/近 7 日均值变化，通过 Collie Hub `/api/super/reply` 直接推送中文每日健康简报到主聊天（不触发多余 AI 回合），配合 iOS 个人自动化（「立即运行」）可实现每日静默同步。
- **极简侧边栏与浏览器端 Token 预校验**：侧边栏输入 Hub Token 后先经由浏览器 `credentials: 'omit'` 实测 `/api/health` 校验通过才允许复制配置（防止无效 Token 覆盖 iCloud 配置），仅更新快捷指令时可留空直接下载任意四款 `.shortcut`；底部保留 Token 轮换、自定义 iCloud 分享链接与脱敏投递记录。
- **免额外开端口，直接走 Collie Hub 反代**：通过 Collie Hub 已有的 `/plugins/collie-shortcuts/` 反向代理路径安全接入（例如 `https://collie.example.com/plugins/collie-shortcuts/api/send`）。
- **面向 iOS 快捷指令容错设计**：
  - 同时支持 `application/json`、`application/x-www-form-urlencoded`、`multipart/form-data`（图片/文件附件上传，单文件默认上限 20 MB，带文件名清洗与扩展名白名单）。
  - 默认 `wait=false` 秒回异步投递，不阻塞快捷指令；也支持 `wait=true` 同步轮询等待 Collie 主程序新回复（默认 30 秒，上限 60 秒）供 Siri 直接朗读。
  - 内置 `dry_run=true` 干跑测试模式，校验鉴权与参数但不打扰 Collie 主程序。
- **严格 Fail-Closed 鉴权**：
  - 独立快捷指令 Token 保存在 `~/.collie/collie-shortcuts/config.json`（`0600` 权限），采用 `hmac.compare_digest` 恒定时间比对；Token 未配置或错误一律拒绝（401）。
  - 侧边栏管理页面与 Token 轮换接口通过 `proxy_guard` 验证本机 Collie Hub 反代身份 + 同源校验 + CSRF 请求头，禁止跨站操作；`/api/ui/state` 绝不读取或返回 `~/.collie/token` 主凭据，由用户在侧边栏本地输入框显式粘贴可撤销设备 Token / Hub Token 后在浏览器内存组装配置。

## 安装与启动

```bash
# 从 Collie 公开插件库安装（推荐）
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id collie-shortcuts
collie plugin enable collie-shortcuts
collie plugin start collie-shortcuts
collie plugin autostart collie-shortcuts on

# 体检
collie plugin doctor collie-shortcuts
```

或从本地检出目录校验与安装：

```bash
collie plugin validate --strict ./plugins/collie-shortcuts
collie plugin add ./plugins/collie-shortcuts
```

安装启动后，可在 Collie 左侧边栏直接打开 **「iOS 快捷指令」** 页面查看接入 URL、复制/轮换独立 Token、运行 `dry_run` 连通性自检。

## 公网鉴权说明（经由 Collie Hub 反代）

Collie Hub 对所有 `/plugins/<id>/*` 反代路径强制要求 Hub 鉴权，因此从外部公网（如 `https://collie.example.com/plugins/collie-shortcuts/api/send`）调用时，请在快捷指令的「获取 URL 内容」请求头中同时配置两个 Header：

| Header | 值 | 作用 |
| --- | --- | --- |
| `Authorization` | `Bearer <你的 Collie Hub Token>` | 通过 Collie Hub 公网反代鉴权 |
| `X-Shortcuts-Token` | `<插件独立快捷指令 Token>` | 通过 `collie-shortcuts` 插件独立鉴权（可在侧边栏随时一键轮换） |

> 若仅在受信任的本机回环或自有反代直连插件端口（不经过 Hub 反代），单独传入 `X-Shortcuts-Token: <插件 Token>` 或 `Authorization: Bearer <插件 Token>` 均可。

## iOS 快捷指令分步配置

### 模板 ①：语音 / 文字速记（默认秒回）

1. 打开 iOS「快捷指令」App，新建快捷指令，命名为「发给 Collie」。
2. 添加动作 **「听写文本」**（或 **「要求输入」**）。
3. 添加动作 **「获取 URL 内容」**：
   - **URL**：`https://<你的公网域名>/plugins/collie-shortcuts/api/send`
   - **方法**：`POST`
   - **请求头**：
     - `Authorization` = `Bearer <Collie Hub Token>`
     - `X-Shortcuts-Token` = `<插件独立 Token>`
   - **请求体**：选择 `JSON`
     - `text`（文本）= `听写文本`
     - `wait`（布尔值）= `false`
4. 添加动作 **「显示通知」**：内容填 `已发送给 Collie`。

### 模板 ②：Siri 问答并朗读（同步等回复）

1. 新建快捷指令，命名为「问 Collie」。
2. 添加动作 **「听写文本」**。
3. 添加动作 **「获取 URL 内容」**：
   - **URL**：`https://<你的公网域名>/plugins/collie-shortcuts/api/send`
   - **方法**：`POST`
   - **请求头**：同模板 ①
   - **请求体**：选择 `JSON`
     - `text`（文本）= `听写文本`
     - `wait`（布尔值）= `true`
     - `timeout`（数字）= `30`
4. 添加动作 **「获取词典值」**：获取键 `reply`，词典选上一步的「URL 内容」。
5. 添加动作 **「朗读文本」**：朗读上一步的词典值。

### 模板 ③：分享菜单传截屏 / 图片

1. 新建快捷指令，命名为「发图给 Collie」，在详情中开启 **「在共享表单中显示」**，接收类型勾选「图像、文件」。
2. 添加动作 **「获取 URL 内容」**：
   - **URL**：`https://<你的公网域名>/plugins/collie-shortcuts/api/send`
   - **方法**：`POST`
   - **请求头**：同模板 ①
   - **请求体**：选择 **「表单」**（`multipart/form-data`）
     - `file`（类型选 **文件**）= `快捷指令输入`
     - `text`（类型选 **文本**，可选）= `帮我看看这张图`
     - `wait`（类型选 **文本**，可选）= `false`
3. 添加动作 **「显示通知」**：内容填 `图片已发送给 Collie`。

## HTTP API 说明

### `GET /shortcut/collie-send.shortcut`（别名：`GET /api/shortcut/download`）

返回内置的苹果官方签名通用快捷指令二进制文件（`static/collie-send.shortcut`），仅允许经由已鉴权的 Collie Hub 反代同源访问，兼容 iOS Safari 直接点击下载并唤起「添加快捷指令」。

- 响应头：`Content-Type: application/octet-stream`、`Content-Disposition: attachment; filename="collie-send.shortcut"`、`X-Shortcut-SHA256: <sha256>`。

### `GET /shortcut/collie-siri.shortcut`（别名：`GET /api/shortcut/download-siri`）

返回内置的苹果官方签名 Siri 免提语音问答快捷指令二进制文件（`static/collie-siri.shortcut`），仅允许经由已鉴权的 Collie Hub 反代同源访问。

### `GET /shortcut/collie-screenshot.shortcut`（别名：`GET /api/shortcut/download-screenshot`）

返回内置的苹果官方签名截屏快捷指令二进制文件（`static/collie-screenshot.shortcut`），仅允许经由已鉴权的 Collie Hub 反代同源访问。

### `GET /shortcut/collie-health.shortcut`（别名：`GET /api/shortcut/download-health`）

返回内置的苹果官方签名健康同步快捷指令二进制文件（`static/collie-health.shortcut`），仅允许经由已鉴权的 Collie Hub 反代同源访问。

### `GET /api/health`

返回插件健康状态与 Collie Hub 连通状态（不包含敏感凭据，与 `POST /api/health` 互不冲突）：

```json
{
  "ok": true,
  "plugin": "collie-shortcuts",
  "version": "0.9.5",
  "uptime_sec": 42,
  "hub_connected": true
}
```

### `POST /api/health`（或 `POST /api/send` 携带 `action="health"`）

- **鉴权**：`X-Shortcuts-Token: <token>` 或 `Authorization: Bearer <token>`（fail-closed，未提供或错误返回 `401`）。
- **字段**：支持 JSON / 表单，传入 20 项 Apple 健康指标（空串自动跳过，兼容单值、换行多条采样、中英文单位与小数百分比），可选 `date`（`YYYY-MM-DD`）、`send_briefing`（默认 `true`）、`dry_run`（默认 `false`）、`topic`（默认 `每日健康简报`）。
- **行为**：按日幂等写入插件数据目录 `data/health/YYYY-MM-DD.json` 与 `history.jsonl`，计算较昨日 / 近 7 日趋势与异常波动预警（`⚠️ 今日关注`），并通过 `POST /api/super/reply` 直接推送中文每日健康简报到 Collie 主聊天。

### `GET /api/health/weekly`

- **鉴权**：`X-Shortcuts-Token: <token>` 或 `Authorization: Bearer <token>`（fail-closed）。
- **参数**：可选 `days`（默认 `7`，范围 `1..30`）与 `end_date`（`YYYY-MM-DD`）。
- **返回**：近 N 日结构化健康周报统计（已同步天数、日均步数与 8,000 步达标天数、总距离、平均主睡眠及深睡/REM 占比、静息心率与 HRV 均值及趋势、体重/体脂变化）与精炼中文 Markdown 周报（`markdown`）。

### `POST /api/send`

- **鉴权**：`X-Shortcuts-Token: <token>` 或 `Authorization: Bearer <token>`（未提供或错误返回 `401`）。
- **Content-Type**：`application/json`、`application/x-www-form-urlencoded`、`multipart/form-data`。
- **字段**：
  - `text` / `message`：消息正文（与附件不能同时为空，上限 32KB）
  - `topic`：可选话题名称
  - `wait`：可选布尔值，默认 `false`
  - `timeout`：可选等待秒数，默认 30，上限 60
  - `dry_run`：可选布尔值，为 `true` 时仅校验并返回，不投递真实消息
  - `file` / `image`：`multipart/form-data` 上传的附件（支持常见图片、PDF、文档、音视频，默认上限 20MB）
- **响应示例**：
  - 异步秒回：`{"ok": true, "mode": "async", "entry_id": "e301", "topic": "", "has_attachment": false, "message": "已送达 Collie 主程序"}`
  - 同步答复：`{"ok": true, "mode": "sync", "entry_id": "e301", "reply_entry_id": "e302", "reply": "...", "timed_out": false}`
  - 同步超时：`{"ok": true, "mode": "sync", "entry_id": "e301", "reply_entry_id": "", "reply": "", "timed_out": true, "message": "消息已送达，等待回复超时，Collie 后续回复将异步推送"}`

## 运行单元测试

```bash
python3 -m unittest discover -s tests -v
```

## License

MIT
