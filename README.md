# 更新与重启（dsh-restart-update）

给 DeepSeek Harness（dsh）Web 界面加两个按钮：**检查更新** 和 **重启**，就在左侧边栏底部、原生「更多」之上。

- **检查更新** —— 每小时向 npm 查询一次 `@deepseek-ai/dsh` 是否有更新的版本（预发布版本也参与比较）。有新版本时这一行变成 **立即更新**，带红点与最新版本号；点开可以先看从已安装版本到最新版本之间所有版本的更新说明（按界面语言显示中文或英文），确认后一键更新并重启。
- **重启** —— 直接重启 dsh web。
- 检测到有任务或对话正在运行时，两者都会先弹窗确认。

![侧边栏](docs/screenshot-sidebar.jpg)

![更新说明](docs/screenshot-notes.jpg)

![有任务在运行时先确认](docs/screenshot-busy.jpg)

## 安装

```sh
# 从 npm 安装
dsh plugin add dsh-restart-update

# 从本地仓库安装
dsh plugin add /path/to/dsh-restart-update
```

更新功能要求 dsh web 是用 npm 全局安装的，因为这是它能升级的唯一一种布局。其它安装方式下，更新会提示 `not-npm-global`，重启仍然可用。

## 它会执行什么

插件实际执行的命令，没有别的：

| 动作 | 命令 |
| --- | --- |
| 更新 | `npm install -g @deepseek-ai/dsh@<版本>`，随后 `systemctl --user restart <单元>` |
| 重启 | `systemctl --user restart <单元>`（经 `systemd-run` 的瞬时单元，所以重启能杀掉当前进程后再把自己拉起来） |

没有 systemd 用户单元时（例如直接在终端里跑 `dsh web`），两者都会回退为“原样重新执行同一条命令行”。

网络只访问 `https://registry.npmjs.org/@deepseek-ai/dsh`（版本列表）与 `https://api.github.com/repos/deepseek-ai/deepseek-harness/releases`（更新说明）。没有遥测、没有其它域名、不调用模型 —— 这个插件不消耗 token。`package.json` 不声明 `engines.dsh`，由 DSH 的插件管理器按现行规则处理兼容性。

更新失败时，按钮会在六分钟看门狗之后自行恢复，错误就地显示；手动回滚：`npm install -g @deepseek-ai/dsh@<上一个版本>`。

## 开发

`index.js` 是 Host 半边（HTTP 路由 `GET|POST /api/dsh-restart-update`），`client.js` 是浏览器半边（一个纯 `__ModuleLoader__` bundle，没有构建步骤）。`POST {"action":"simulate","latest":"9.9.9-alpha.1"}` 可以伪造一个可用版本，方便调界面；`{"action":"simulate","clear":true}` 撤销。

细节见 [docs/DETAIL.md](docs/DETAIL.md)，发版流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## English

A DeepSeek Harness (dsh) web plugin that adds **Check for updates** and **Restart** actions to the sidebar footer. **Check for updates** polls the npm registry once an hour for a newer `@deepseek-ai/dsh` release (prereleases included); when one exists the row turns into **Update now** with a red dot and the new version number, and the entry dialog shows the release notes in the reader's language before updating and restarting in one click. **Restart** restarts dsh web in place. Both ask for confirmation first when a task or conversation is still running.

```sh
dsh plugin add dsh-restart-update
```

Requires dsh web installed through npm's global prefix — that is the only layout the updater can upgrade.

Details: [docs/DETAIL.md](docs/DETAIL.md).
