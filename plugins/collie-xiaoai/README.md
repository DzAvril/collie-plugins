# collie-xiaoai

零外部依赖的 Python 3.9+ Collie schema v2 服务插件：免刷机接入小米账号下的多台小爱音箱与米家智能家电，既能语音直接和 Collie 对话、远程播报，也能静默执行小爱指令或按房间直控全屋电器。

## 功能亮点

- **零外部依赖，开箱即用**：纯 Python 标准库实现小米账号登录、网页原地 OTP 验证码、登录凭证自动续期、设备发现与 MIoT/MiNA 通信，无需 `pip install`。
- **网页一键登录与安全存储**：在 Collie 侧边栏即可完成小米账号登录与短信/邮箱验证码验证；仅以 `0600` 权限保存在本地，绝不保存明文密码，接口绝不回传敏感凭证；服务仅监听 `127.0.0.1` 并带反向代理与 CSRF 校验。
- **多台小爱音箱语音对话与手动播报**：
  - 自动发现账号下多台小爱音箱（重点适配小爱音箱 Pro `LX06`/`OH2P`、小米 AI 音箱第二代 `L15A` 等），支持单台独立开关、一键「试播一句」（自动探测最优 TTS 通道）以及「口令触发 / 全接管」模式切换。
  - 独立游标错峰轮询，哪台开口只在哪台回答；自动清洗 Markdown、代码、URL、路径与表情，按句分段播报；长任务先轻声告知后台处理，完成后自动播报精简结论（遵守夜间免打扰）。
  - 支持在网页或 CLI 向单台或全部在线音箱手动播报任意文字。
- **米家静默指令与按房间直控面板**：
  - 支持通过小爱音箱**静默执行**原生控制指令（不发出语音回应），并内置 15 秒防回环抑制缓存。
  - 内置「智能家电」面板，按家庭与房间自动分组展示在线家电与实时状态，支持灯光、开关/三开开关、插座、窗帘、空调伴侣、加湿器、浴霸、晾衣机等高频设备直控，红外虚拟设备（`miir.*`）自动走小爱静默指令；门锁/摄像机/传感器等自动设为只读保护。

## 安装方式

要求 Linux 或 macOS、Python 3.9+ 及 Collie v0.4.14+：

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id collie-xiaoai
```

安装并启动后，在 Collie 网页侧边栏打开 **「小爱音箱」**，登录小米账号即可开始使用。

## 本机 CLI 用法

插件运行后，可通过 `cli.py` 在终端或自动化脚本中直接调用：

```bash
# 查看音箱列表
python3 cli.py speakers [--json]

# 向指定音箱（或 all）播报文字
python3 cli.py speak "晚饭做好啦" [--speaker 客厅|Pro|all|<id>] [--json]

# 让小爱执行原生指令（默认静默，加 --loud 有声执行）
python3 cli.py command "打开客厅灯" [--speaker 客厅|Pro|<id>] [--loud] [--json]

# 查看米家各房间家电及状态（默认选择设备最多的家庭，可用 --home 指定）
python3 cli.py devices [--home <家庭名>] [--room 客厅] [--all] [--json]

# 直接控制指定家电（支持设备名 / 房间+设备名 / ID）
python3 cli.py control 床头灯 off [--json]
python3 cli.py control 客厅空调 temp 26 [--json]
```

## 运行测试

```bash
python3 -m unittest discover -s tests -v
collie plugin validate --strict .
```
