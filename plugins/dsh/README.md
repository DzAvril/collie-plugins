# DeepSeek Harness (`dsh`)

Run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) as a Collie worker. The plugin starts `dsh --profile acp` and communicates over ACP JSON-RPC on stdio; it does not require a TUI or a wrapper script.

## Requirements

- Collie v0.4.4+ (plugin schema v2 with ACP v1.4 bridge support, including `session/resume`, `session/set_config_option`, grouped model options and their opaque values, `reasoning_effort`, tool-call permission details, and graceful `session/close` / EOF). Use a build in which `dsh` is not already a built-in engine; a built-in ID cannot be registered as an external ACP engine.
- DeepSeek Harness with its built-in ACP profile (developer preview; CLI and model availability may change). For `dsh` 0.2.2-rc.5, Node.js >= 24.9.0 is required. Install it on each machine that will run the worker, and ensure `dsh` is on the Collie node's `PATH`:

  ```bash
  npm install -g @deepseek-ai/dsh@0.2.2-rc.5
  dsh --profile acp --help
  ```

## Authentication

Set `DEEPSEEK_API_KEY` in the environment of the Collie node that launches `dsh`, or configure the DeepSeek key in DeepSeek Harness (`dsh web`, Settings → Models). DSH stores its local credential in `~/.dsh/.credentials.yaml` (`$DSH_HOME/.credentials.yaml` when `DSH_HOME` is set). In DSH 0.2.2-rc.5 the saved credential takes precedence; the environment is a fallback when no saved value exists (older preview releases used different precedence). See the [DSH model configuration guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md). Configure a key before starting a worker: DSH hides the API-key provider’s selectable model catalog while credentials are missing. Do not put real keys in either plugin JSON file or commit personal DSH settings.

## Validate and install

From this plugin directory:

```bash
collie plugin validate --strict .
collie plugin add .
```

From the repository pack, once the plugin is published:

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id dsh
```

Review the install preview, then check `collie plugin info dsh`. Keep Collie's **Ask permissions** setting enabled for normal workspace-write operation. Select DeepSeek Harness in the worker launcher, or run:

```bash
collie spawn --kind dsh --model deepseek-official/deepseek-flash --effort high "Summarize the project structure."
```

## Models and reasoning effort

The plugin lists the two default catalog models in DSH 0.2.2-rc.5: `deepseek-flash` (plugin default) and `deepseek-v4-pro`. Model IDs are qualified with `deepseek-official/` so selection resolves to the API-key provider even when other providers advertise the same model. Older previews listed additional models, and availability depends on the installed DSH release and API provider. Reasoning effort choices are `off`, `low`, `high` (default), and `max`. Model and effort selection use ACP session configuration, not command-line flags. DSH reads its provider settings from `~/.dsh/settings.yaml` (or `$DSH_HOME/settings.yaml`). Custom provider catalogs are not discovered automatically by this static plugin.

## Permissions and environment

- `DSH_TELEMETRY_DISABLED=1` disables DSH telemetry.
- `DSH_PERMISSION_MODE=workspace-write` is the default, with DSH approval requests enabled.
- When Collie launches in bypass mode (including when Ask permissions is disabled), the supported `bypass_env` mapping sets `DSH_PERMISSION_MODE=danger-full-access`. This removes DSH sandbox and approval restrictions; use only when intended.
- The external agent schema has no per-mode environment mapping. Collie's non-bypass permission selection does not rewrite `DSH_PERMISSION_MODE`. For a local read-only configuration, change `env.DSH_PERMISSION_MODE` in the installed `agent.json` to `read-only` and use non-bypass mode.

The manifest declares `read_write` because this worker can edit its workspace. It does not itself install a sandbox; DSH enforces its permission presets. No `--model`, `--effort`, `--cwd`, or permission-mode flag is appended to the DSH command.
