# 青青草原外部皮肤包开发指南（Skin SDK v1）

青青草原（`collie-pasture`）支持**零侵入、热发现的外部皮肤包机制**：只需将皮肤文件夹放入本机皮肤目录，无需重启插件、无需改主仓代码，即可在右上角「画风皮肤」菜单中立即切换使用。

## 1. 目录结构与热发现

- **默认扫描路径**：`~/.collie/collie-pasture/skins/<skin-id>/skin.json`
- **自定义目录（测试 / 开发）**：设置环境变量 `COLLIE_PASTURE_SKINS_DIR=/path/to/skins`
- **`<skin-id>` 命名规则**：仅限小写字母、数字、`-`、`_`，长度 1–48 位（正则 `^[a-z0-9][a-z0-9_-]{0,47}$`），不可占用内置皮肤 ID（`pasture`、`shanshui`）。
- **只读静态路由**：
  - `GET /api/skins`：返回内置皮肤摘要 + 全部合法外部皮肤清单（每次请求实时热扫描）。
  - `GET /skins/<skin-id>/<asset>`：提供外部皮肤包内静态资源（图片白名单 `.webp/.png/.jpg/.jpeg/.gif/.svg` 与音频白名单 `.mp3/.wav/.ogg/.m4a`，严格执行 `realpath` 目录边界校验，拒绝路径穿越、符号链接越界及非白名单文件）。

## 2. 最小可运行 `skin.json` 模板（仅 1 张背景图即可生效）

```json
{
  "schema_version": 1,
  "id": "starry-camp",
  "name": "星空营地",
  "shortName": "星空",
  "icon": "✦",
  "author": "your-name",
  "version": "1.0.0",
  "description": "极简 DIY 夜间露营草原皮肤",
  "swatch": ["#2b4570", "#4d7ea8", "#f6bd60"],
  "backdrops": {
    "day": "backdrop.webp"
  }
}
```

目录结构：

```text
~/.collie/collie-pasture/skins/starry-camp/
├── skin.json
└── backdrop.webp
```

> 缺省说明：
> - 省略 `backdrops.night` 时自动复用 `backdrops.day` 并配合日夜光影叠加；
> - 省略 `backdrops.fgMaskDay` / `fgMaskNight` 时不启用远山前景遮罩（云朵正常渲染，绝不裂图）；
> - 省略 `sprites` 时所有角色与设施精灵自动回退至内置水彩草原素材；
> - 省略 `games` 字段时默认视为**暂不支持游戏模式**（顶栏游戏菜单将友好提示「当前皮肤暂不支持游戏」，正常草原办公功能 100% 可用）。

## 3. 完整 `skin.json` 字段说明

### 3.1 基础元数据

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 推荐 | 必须与文件夹名一致，匹配 `^[a-z0-9][a-z0-9_-]{0,47}$` |
| `name` | `string` | 推荐 | 皮肤全称（显示在皮肤列表） |
| `shortName` | `string` | 可选 | 顶栏按钮短名称（默认取 `name` 前 4 字） |
| `icon` | `string` | 可选 | 短文本徽章（如 `✦`）或包内相对图片路径（如 `icon.png`） |
| `author` | `string` | 可选 | 作者署名 |
| `version` | `string` | 可选 | 版本号（如 `1.0.0`） |
| `description` | `string` | 可选 | 皮肤简介 |
| `swatch` | `string[]` | 可选 | 2–4 个颜色值，用于皮肤预览芯片渐变 |

### 3.2 视觉与精灵配置

- **`backdrops`**：
  - `day`：日景背景图（推荐 `1920×1080` WebP/PNG）；
  - `night`：夜景背景图（可选，默认复用 `day`）；
  - `fgMaskDay` / `fgMaskNight`：可选远山/建筑前景遮罩（用于云层从山后飘过的遮挡效果）。
- **`sprites`**：按需覆盖核心精灵（相对路径），支持：
  - `collie-sheet`、`husky-sheet`、`collie-sleep`（主角色）；
  - `sheep-sheet`、`sheep-graze`、`sheep-lie`、`sheep-rest`（话题羊）；
  - `mailbox-down`、`mailbox-up`、`windmill-blades`（设施）。
- **`pet`**（主角色渲染提示）：
  - `sheetLayout`：`"sheet-2x4"`（默认 1024×512 四向步态表）或 `"single"`（单图模式，配合 `pet.sprite` 使用，零门槛 DIY）；
  - `sprite`：默认主角色单图相对路径（建议即使配置了 `variants` 也同时保留，以向后兼容旧版 `v0.6.0`）；
  - `variants`：可选主角色变体列表（最多 16 个），每项 `{ id, name, icon?, sprite, sleepSprite?, jumpSprite?, tumbleSprite?, sheetLayout?, baseHeight?, anchorY?, playerLabel?, actionCallout?, jumpCallouts?, tumbleCallouts? }`。声明后皮肤菜单将在该皮肤条目下方自动展示紧凑的「选择主角」小胶囊按钮，选择结果持久化至 `localStorage`（普通皮肤不声明则完全不显示）；
  - 尺寸与锚点：`baseHeight`、`sleepHeight`、`anchorY`、`hitWidthRatio`、`hitHeightRatio`、`shadowRx`、`shadowRy`、`runBob`；
  - `coatFilters`：按毛色 ID（`border-collie` / `shiba` / `husky` / `russian-blue` / `ragdoll` / `black-cat`）定制 CSS filter。
- **`sheep`**（话题羊渲染与多角色池）：
  - `sheetLayout`：
    - `"quadruped"`（默认四足：`sheep-sheet` + `sheep-graze/lie/rest`）；
    - `"bipedal-2x4"`（直立拟人 2×4：Row 0 Col 0–3 正面步态，Row 1 Col 0–1 背面步态，Row 1 Col 2 坐息/吃草，Row 1 Col 3 闭眼打盹）；
    - `"single"`（单图模式，配合 `sheep.sprite` 或 `characters[].sprite` 使用）；
  - `characters`（亦兼容别名 `variants`）：多角色列表（最多 128 个），每个元素 `{ id, name, sprite, sheetKey?, role?: "normal"|"agile"|"nap" }`。系统采用**确定性无冲突分配**（稳定优先保留已有话题角色 + FNV-1a 线性探测/空槽优先）：活跃话题数 ≤ 角色总数 N 时保证互不重复，超出 N 时均衡轮询复用，刷新/增删话题不跳角色；当角色总数 > 8 时前端自动启用按需懒加载，避免一次性网络与 GPU 纹理解码峰值。
- **`theme`**：`light` / `dark` 两组安全白名单 CSS 变量（`--bg`、`--bg-2`、`--bg-3`、`--line`、`--line-2`、`--glass-bg`、`--glass-border`、`--glass-shadow`、`--fg`、`--fg-2`、`--fg-3`、`--accent`、`--on-accent`、`--attn`、`--attn-soft`、`--attn-line`、`--ok`、`--ok-muted`、`--ok-soft`、`--sched`、`--sched-soft`、`--danger`），动态写入 `:root`，严格符合 CSP `style-src 'self'`。
- **`palettes`**：`light` / `dark` 两组 Canvas 标牌/徽章配色（部分填写即可，缺失项自动继承默认配色）。
- **`scene`**：
  - 坐标与风格：`windmillHub`、`moon`、`lanterns`、`foliageStyle`（`"meadow" | "shanshui" | "cartoon" | "none"`）、`cloudStyle`（`"watercolor" | "ink" | "cartoon"`）、`leafStyle`（`"meadow" | "bamboo"`）、`gameBadgeAccent`（`"ok" | "attn"`）；
  - `landmarks`（可选场景地标锚点/包围盒配置，按自定义背景位置校准设施点击热区与标牌锚点）：
    - `barn`：`{ x, y, w, h, badgeX?, badgeY? }`（主控谷仓热区与徽章锚点）；
    - `bowl`：`{ x, y, w, h, badgeX?, badgeY? }`（食槽/饲料盆热区与徽章锚点）；
    - `mailbox`：`{ x, y, w, h, footX?, footY? }`（邮箱热区与落脚点锚点）；
    - `pen`：`{ x, y, w, h, signX?, signY?, roofSignX?, roofSignY?, badgeX?, badgeY?, haySpots?: [{ x, y, scale? }] }`（休息羊圈热区、标牌/屋顶牌锚点与草垛休息位，兼容别名 `restSpots`）；
  - `labels`：全局设施与主题文案自定义，支持键包括：`siloCard`、`siloTooltip`、`troughCard`、`troughTooltip`、`troughDesc`、`barn`、`barnTooltip`、`barnDropHover`、`barnDropHint`、`mailbox`、`mailboxTooltip`、`pending`、`postcardBrand`、`scene`、`meadow`、`topicUnit`、`topicCounter`、`sheepUnit`、`sheepLabel`、`sheepCounter`、`hero`、`rally`。
- **`facilities` / `ui`（可选顶层文案别名）**：当未在 `scene.labels` 中显式设置对应键时自动作为回退别名：
  - `facilities`：支持 `pen` / `barn`（映射至 `barn`）、`scene` / `meadow`（映射至 `scene`）、`silo`（`siloCard`）、`trough`（`troughCard`）、`mailbox`（`mailbox`），字段值可为字符串或 `{ label / name }` 对象；
  - `ui`：直接接受任意 `scene.labels` 白名单键（`scene.labels` 优先级高于 `facilities` 与 `ui`）。
- **`bubbles`（亦兼容别名 `callouts`，可选角色头顶气泡文案）**：按事件类别声明字符串数组，支持键：`sheep`、`idle`、`poke`、`working`、`graze`、`rest`、`done`、`attention`、`rally`、`hero`（最多 24 条/类，单条上限 80 字）。当同键同时存在时 `bubbles` 优先于 `callouts`；主角事件（`hero`）优先展示当前选中 `pet.variants[].actionCallout`。

### 3.3 专属音效配置（`audio`，可选）

外部皮肤可通过 `audio` 字段告别默认草原汪汪/咩咩声，零体积一键选用内置 WebAudio 风格合成预设，或为任意事件挂载包内自定义音频文件（`.mp3` / `.wav` / `.ogg` / `.m4a`）：

```json
{
  "audio": {
    "preset": "arcade8bit",
    "bgm": "audio/bgm.mp3",
    "bgmVolume": 0.20,
    "scoreCombo": ["audio/combo-1.mp3", "audio/combo-2.mp3", "audio/combo-3.mp3"],
    "files": {
      "hero": "audio/hero-action.mp3",
      "sheep": "audio/sheep-hello.wav",
      "jump": "audio/jump.ogg",
      "score": "audio/coin-score.mp3",
      "tumble": "audio/tumble.m4a",
      "alert": "audio/pending-alert.mp3"
    }
  }
}
```

- **可选背景音乐与多曲歌单（`audio.bgm` / `audio.bgmList` & `audio.bgmVolume`）**：
  - 支持单曲与多曲歌单（100% 向后兼容）：
    - 单曲写法：`"bgm": "audio/bgm.mp3"`（无缝单曲循环）；
    - 多曲写法：`audio.bgm` 为数组或新增 `audio.bgmList` 数组（最多 20 首），元素支持字符串 `"audio/bgm-1.mp3"` 或对象 `{"src": "audio/bgm-1.mp3", "title": "Ground Stage BGM"}`（`title` 最长 64 字符）；若同时配置 `bgm` 与 `bgmList`，后端会自动合并去重并输出 `bgmPlaylist`（`audio.bgm` 始终指向首曲以兼容旧读取）；
    - 歌单内每一项均受相同 `.mp3` / `.wav` / `.ogg` / `.m4a` 扩展名白名单与 `realpath` 沙箱校验；
  - `bgmVolume`：可选基准音量（`0.05`–`0.5`，默认 `0.20`），前端支持独立 BGM 开关（默认静音、严格单曲懒加载、多曲 shuffle-bag 不重复随机轮播、480ms 平滑淡入淡出与手动切歌、播放提示音效时自动避让 ducking、页面切后台自动暂停）。
- **可选连击递增得分音效（`audio.scoreCombo`）**：
  - 接受最多 12 个包内音频相对路径组成的字符串数组（如 `["audio/combo-1.mp3", "audio/combo-2.mp3", ...]`），每项均受 `.mp3` / `.wav` / `.ogg` / `.m4a` 白名单与 `realpath` 沙箱校验；
  - 在小游戏连续得分（如跳山羊连跳、牧羊连进）时按当前连击次数递增选取音阶播放（超出数组长度后保持末项），并在新一击触发时平滑淡出前一条连击音以防叠音失真；未声明或加载失败时自动回退至 `audio.files.score` / `audio.preset`。
- **解析优先级**：皮肤自定义音频文件（`audio.files.<event>`）> 皮肤声明的风格合成预设（`audio.preset`）> 默认草原原版音效（未声明 `audio` 的旧皮肤 100% 向后兼容）；单个文件加载失败时自动平滑回退至 `preset` 或默认音效。
- **内置 5 套零体积 WebAudio 风格预设（`audio.preset`）**：
  - `"shanshui"`：中国山水古风（五声古琴拨弦、清雅竹笛、玉磬轻鸣，内置山水画皮肤已默认启用）；
  - `"arcade8bit"`：复古 8-bit 像素闯关（方波跳跃滑音、叮铃金币双音、管道下降音、撞击掉坑音）；
  - `"xianxia"`：东方仙侠御剑（清越剑鸣、古筝泛音、灵阵低鸣、玉简清脆提示音）；
  - `"moba"`：奇幻竞技峡谷（疾风斩击音、能量传送共鸣、金色守卫信号 Ping 音、击退低音）；
  - `"cartoon"`：活泼 2D 卡通（弹跳音、滑稽弹簧/滑哨扑街音、欢快得分音效）。
- **支持的事件键（`audio.files`）**：
  - `hero`：双击主角 / 驱赶冲刺；
  - `sheep`：双击话题角色 / 话题完工庆祝 / 数羊接近；
  - `jump`：跳山羊起跳；
  - `score`：驱赶入圈得分 / 跳山羊越羊得分 / 数羊精准命中；
  - `tumble`：跳山羊扑街撞击 / 数羊失误；
  - `alert`：新待拍板提醒（最高优先级，触发后 2 秒内自动抑制完工轻提示）；
  - `whistle`（可选）：吹口哨召集。
- 所有音效均严格遵守用户静音开关（默认静音、零网络预拉取）与防吵闹节流机制。

### 3.4 游戏兼容声明（`games`）

默认情况下，外部皮肤若未提供 `games` 或某游戏未显式声明 `"supported": true`，均视为**不兼容该游戏**：
- 顶栏游戏按钮呈柔和不可用状态，展开菜单清晰提示「当前皮肤暂不支持游戏」并将对应游戏卡片标明「暂不支持」；
- 若玩家正在游戏中切至不兼容游戏的皮肤，将自动安全退出游戏回草原并弹出轻提示。

若需适配内置三款游戏（`herding` 牧羊赶圈 / `leapfrog` 跳山羊 / `counting` 草原数羊眼力王），按游戏 ID 声明即可：

```json
{
  "games": {
    "herding": {
      "supported": true,
      "title": "星夜赶羊",
      "shortTitle": "星夜赶羊",
      "subtitle": "在星空营地将迷路小羊赶回右侧营门",
      "playerLabel": "营地犬",
      "goalLabel": "营地入口",
      "goalCountPrefix": "已归营",
      "caughtStatLabel": "归营羊数",
      "actionLabel": "星光驱赶",
      "actionCallout": "集合！",
      "scoreVerb": "归营",
      "wakeCallout": "醒啦！",
      "waveBannerTemplate": "第 {wave} 波小羊出现！",
      "showCharacterTags": false,
      "prefixCharacterName": false,
      "catchCallouts": ["安全归营~", "好耶！"],
      "verdicts": [
        { "minScore": 200, "title": "星空牧羊大师！", "subtitle": "全部小羊都乖乖回营地啦！" },
        { "minScore": 0,   "title": "再接再厉！", "subtitle": "按 Space 释放驱赶波更快入圈！" }
      ]
    },
    "leapfrog": {
      "supported": true,
      "title": "星空跳羊",
      "shortTitle": "星空跳羊",
      "subtitle": "在当前草原助跑起跳越过真实话题羊",
      "playerLabel": "营地犬",
      "actionLabel": "踏星起跳",
      "scoreVerb": "跳羊",
      "jumpCallouts": ["漂亮一跃！", "飞起来啦！"],
      "tumbleCallouts": ["哎呀绊倒了！", "眼冒金星~"]
    },
    "counting": {
      "supported": true,
      "title": "星夜数羊眼力王",
      "shortTitle": "星夜数羊",
      "subtitle": "5 轮眼力抢答！数清奔跑真羊数量，识破混入队伍的干扰角色",
      "decoyLabel": "捣蛋星犬",
      "decoySprite": "pet",
      "sprites": {
        "decoy": "sprites/decoy.png"
      },
      "decoyAccessory": "sunglasses",
      "decoyHint": "混入队伍的捣蛋星犬不计入真羊！",
      "answerPrompt": "刚才跑过去几只真羊？（不算捣蛋星犬哦！）",
      "revealTemplate": "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！",
      "roundBannerTemplate": "第 {round} / {total} 轮 · 准备数羊！",
      "caughtStatLabel": "精准命中",
      "actionLabel": "确认提交",
      "accentColor": "#4d7ea8",
      "decoyAccent": "#f6bd60",
      "perfectCallout": "PERFECT! 火眼金睛！",
      "closeCallout": "只差 1 只！好接近！",
      "missCallout": "被捣蛋星犬带偏啦！",
      "verdicts": [
        { "minScore": 550, "title": "星空火眼金睛王！", "subtitle": "五轮全中，眼力无人能敌！" },
        { "minScore": 340, "title": "星空鹰眼达人", "subtitle": "群羊疾驰也能稳稳数清！" },
        { "minScore": 160, "title": "眼力小能手", "subtitle": "高轮次盯紧干扰角色，冲刺满分！" },
        { "minScore": 0,   "title": "数着数着看星星去了…", "subtitle": "再试一局练出火眼金睛！" }
      ]
    }
  }
}
```

> `games.counting` 干扰角色与单图精灵说明：
> - `games.counting.sprites.decoy`：可选自定义干扰角色相对图片路径（放在 `games.counting.sprites` 对象内，如 `"sprites": { "decoy": "sprites/decoy.png" }`）。系统按图片尺寸自动识别：标准 `1024×512`（2×4 步态表）按步态帧裁切，其余单图素材自动按原比例整图绘制并附带轻盈奔跑弹跳；
> - `decoySprite`：未提供 `games.counting.sprites.decoy` 时的回退精灵，支持 `"pet"`（复用当前皮肤主角色，兼容 `pet.sheetLayout: "single"` 单图与 `sheet-2x4` 步态表）或 `"husky"`（使用哈士奇精灵）；
> - `decoyAccessory`：`"sunglasses"`（墨镜）、`"disguise"`（头顶伪装羊毛团）或 `"none"`（无附加饰品）；
> - 跳山羊（`games.leapfrog`）同样原生兼容 `pet.sheetLayout: "single"` 与单图 `games.leapfrog.sprites.player`。

## 4. 安全与校验约束

- `skin.json` 单文件上限 `256 KB`，单个图片或音频资源上限 `10 MB`，最多同时加载 `64` 个外部皮肤包。
- 所有资源路径必须是包内相对路径，严禁 `..`、绝对路径、URL（`http:`/`data:`）及指向包外的符号链接。
- 图片字段仅接受图片扩展名（`.webp/.png/.jpg/.jpeg/.gif/.svg`），`audio.files` 仅接受音频扩展名（`.mp3/.wav/.ogg/.m4a`）。
- CSS 变量与滤镜字段均经过严格白名单与注入特征过滤（拒绝 `url(...)`、`expression(...)`、`@import`、`;`、`{`、`}` 等）。
- 外部静态资源响应自带 `Content-Security-Policy: default-src 'none'; script-src 'none'; ...`、`Cross-Origin-Resource-Policy: same-origin` 与 `X-Content-Type-Options: nosniff`。
