# dsh-restart-update

A DeepSeek Harness (dsh) web plugin that adds **Check for updates** and **Restart** actions to the sidebar footer.

- **Check for updates** — polls the npm registry once an hour for a newer `@deepseek-ai/dsh` release (prereleases included). When one exists the row turns into **Update now** with a red dot and the new version number; the entry dialog shows the release notes in the reader's language and updates + restarts with one click.
- **Restart** — restarts dsh web in place.
- Both ask for confirmation first when a task or conversation is still running.

![Sidebar](docs/screenshot-sidebar.jpg)

![Release notes](docs/screenshot-notes.jpg)

![Confirm while a task is running](docs/screenshot-busy.jpg)

## Install

```sh
# from npm
dsh plugin add dsh-restart-update

# from a GitHub checkout
dsh plugin add /path/to/dsh-restart-update
```

Requires dsh web installed through npm's global prefix — that is the only layout the updater can upgrade. In any other layout the update action reports `not-npm-global` and the restart action still works.

## What it actually does

Everything the plugin executes, so nothing here is a surprise:

| Action | Command |
| --- | --- |
| Update | `npm install -g @deepseek-ai/dsh@<version>`, then `systemctl --user restart <unit>` |
| Restart | `systemctl --user restart <unit>` (transient unit via `systemd-run`, so the restart survives the process it kills) |

Without a systemd user unit (e.g. `dsh web` started from a terminal) both fall back to re-executing the same command line in place.

Network access is limited to `https://registry.npmjs.org/@deepseek-ai/dsh` (version list) and `https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/tags/...` (release notes). No telemetry, no other hosts, no model calls — the plugin never spends tokens.

If an update fails, the buttons recover on their own after a six-minute watchdog and the error is shown in place; to roll back by hand: `npm install -g @deepseek-ai/dsh@<previous-version>`.

## Development

`index.js` is the Host half (HTTP route `GET|POST /api/dsh-restart-update`), `client.js` is the browser half (a plain `__ModuleLoader__` bundle, no build step). `POST {"action":"simulate","latest":"9.9.9-alpha.1"}` fakes an available release for UI work; `{"action":"simulate","clear":true}` removes it.

Details: [docs/DETAIL.md](docs/DETAIL.md).

## 中文说明

在 dsh web 侧边栏底部增加「检查更新」与「重启」两个按钮。检查更新每小时查询一次 npm 上 `@deepseek-ai/dsh` 的最新版本（含预发布），有新版本时按钮变为「立即更新」并显示红点与新版本号，点击可查看更新说明后一键更新并重启；没有新版本时按钮显示当前版本号，点击即立即检查。两处在有任务或对话正在运行时都会先弹窗确认。

安装：`dsh plugin add dsh-restart-update`。更新与重启需要 dsh web 由 npm 全局安装并以 systemd 用户单元运行（否则更新会提示不可用，重启仍可用）。
