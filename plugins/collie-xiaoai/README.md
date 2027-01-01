# collie-xiaoai

Zero-dependency Python 3.9+ Collie schema v2 service plugin for Xiaomi XiaoAi smart speakers and Mi Home appliances. No device flashing required: talk to Collie through your speakers, broadcast TTS announcements, run silent XiaoAi voice directives, and control room-grouped Mi Home devices from the Collie sidebar or local CLI.

## Highlights

- **Zero external dependencies**: Pure Python standard library implementation of Xiaomi Cloud login, inline web SMS/Email OTP, automatic `serviceToken` refresh, speaker discovery, and MiNA/MIoT communication.
- **Local-first security**:
  - Binds exclusively to `127.0.0.1` with reverse-proxy and CSRF origin checks.
  - Credentials (`passToken` / `serviceToken`) are stored locally with `0600` permissions; plaintext passwords are never saved and tokens are never returned by API endpoints.
  - Auth redirect URLs (`location`, `notificationUrl`, `confirmUrl`) are restricted to `https://` on `*.xiaomi.com` / `*.mi.com`.
- **Multi-speaker voice bridge & broadcast**:
  - Discovers all XiaoAi speakers on your account (including XiaoAi Speaker Pro `LX06`/`OH2P` and Xiaomi AI Speaker Gen 2 `L15A`) with per-speaker enable toggles, one-click TTS channel probing, and trigger-prefix / always-on modes.
  - Independent cursors per speaker keep replies isolated to the speaker that asked. Long tasks return a brief acknowledgment and announce the final answer when ready (respecting quiet hours / DND).
  - Manual TTS broadcast to one speaker or all online speakers via web UI or CLI.
- **Silent XiaoAi directives & room-grouped Mi Home panel**:
  - Executes native XiaoAi text directives silently (no spoken reply) with a 15-second echo-loop suppression window.
  - Groups Mi Home devices by home and room with live status cards.

## Supported Direct-Control Mi Home Models

Direct MIoT property read/write is explicitly restricted to a verified 14-model allowlist (`MODEL_SPECS` in `mihome.py`):

| Model | Category | Direct Controls / Telemetry |
| --- | --- | --- |
| `yeelink.light.light3` | Light | Power, brightness |
| `yeelink.light.bslamp2` | Light | Power, brightness |
| `yeelink.light.ceil40` | Light | Power, brightness |
| `yeelink.light.mbulb3` | Light | Power, brightness |
| `yeelink.light.lamp27` | Light | Power, brightness |
| `zimi.switch.dhkg01` | Switch | Power |
| `isa.switch.kg03hl` | 3-Gang Switch | 3-channel power, temperature & humidity |
| `cuco.plug.v3` | Smart Plug | Power |
| `cuco.plug.cp5d` | Power Strip | Power |
| `lumi.curtain.hmcn02` | Curtain | Open / close / stop, position |
| `lumi.acpartner.mcn02` | AC Partner | Power, mode, target temperature |
| `xiaomi.humidifier.600` | Humidifier | Power, mode, humidity |
| `yeelink.bhf_light.v6` | Bath Heater | Light, mode, temperature |
| `hyd.airer.1s` | Clothes Airer | Up / down / stop, light |

**Safe fallback for other models**:

- Infrared virtual lights (`miir.light.*`) and air conditioners (`miir.aircondition.*`) automatically route through silent XiaoAi directives.
- Security-sensitive devices (locks, cameras, sensors, gateways, etc.) and any unlisted models fall back to **read-only** cards by default. You can still control compatible unlisted appliances safely via silent XiaoAi directives (`cli.py command` or the web command bar).

## Installation

Requires Linux or macOS, Python 3.9+, and Collie v0.4.14+:

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id collie-xiaoai
```

After enabling and starting the plugin, open **XiaoAi Speaker** in the Collie sidebar and sign in with your Xiaomi account.

## Local CLI Usage

Once the plugin service is running, use `cli.py` from your terminal or scripts:

```bash
# List discovered speakers
python3 cli.py speakers [--json]

# Speak text on a specific speaker or all online speakers
python3 cli.py speak "Dinner is ready" [--speaker <name|all|id>] [--json]

# Execute a native XiaoAi directive (silent by default; add --loud for voice reply)
python3 cli.py command "Turn on the living room light" [--speaker <name|id>] [--loud] [--json]

# List Mi Home appliances grouped by room (defaults to the home with the most devices)
python3 cli.py devices [--home <home-name>] [--room <room-name>] [--all] [--json]

# Directly control an allowlisted appliance (by name, room+name, or device ID)
python3 cli.py control "Bedside Lamp" off [--json]
python3 cli.py control "Living Room AC" temp 26 [--json]
```

## Development & Validation

```bash
python3 -m unittest discover -s tests -v
collie plugin validate --strict .
```
