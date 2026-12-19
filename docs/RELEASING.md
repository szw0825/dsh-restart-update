# 发版流程

这个插件同时活在三个地方，发版时要让它们对上：

| 位置 | 谁读它 |
| --- | --- |
| npm（`dsh-restart-update`） | `dsh plugin add` 装的就是它；市场列表里的版本号也从这里取 |
| GitHub `szw0825/dsh-restart-update` | 市场条目的 `icon` / 截图、npm 包的 `repository` |
| 市场条目 `data/plugins/szw0825__dsh-restart-update.yml` | 只有改条目本身（描述、分类、图标地址）时才需要动它 |

**平时发版只需要 npm 加 GitHub，市场条目不用碰。** 条目里没有写死版本号，列表显示的版本来自 npm 的 `latest`。

## 1. 改代码后先自检

```sh
cd dsh-restart-update
node --check index.js && node --check client.js
```

`client.js` 是手写的 `__ModuleLoader__` bundle，没有构建步骤；`index.js` 是 Host 半边（`GET|POST /api/dsh-restart-update`）。

界面改动建议先用假版本看一眼：`POST {"action":"simulate","latest":"9.9.9-alpha.1"}`，看完 `{"action":"simulate","clear":true}` 撤销。

## 2. 升版本

```sh
npm version patch --no-git-tag-version   # 0.1.2 → 0.1.3
npm version minor --no-git-tag-version   # 行为有新增时
```

只有**行为变化**才升 minor；纯修 bug 用 patch。`engines.dsh` 是可选的兼容声明；本插件不声明它，也不声明 `@deepseek-ai/dsh` peer 依赖，让 DSH 按无兼容限制处理，避免版本检查提前拦住更新。

## 3. 打包检查（不发到 registry）

```sh
npm pack --dry-run          # 看文件清单
npm pack && tar tzf dsh-restart-update-*.tgz && rm dsh-restart-update-*.tgz
```

包里应该是这 16 个文件：`index.js`、`client.js`、`cordis.patch.yml`、`package.json`、`screenshots.json`、`icon.svg`、`icon-180.png`、`LICENSE`、`README.md`、`locale/{zh,en}.json`、`docs/{DETAIL.md,RELEASING.md,market-entry.yml,4 张 jpg}`。少了 `cordis.patch.yml` 插件就装不上，多了临时文件不该发。

## 4. 写版本更新说明

每个新版本都要添加 `docs/release-notes/vX.Y.Z.md`，并用中文写明该版本的变化。发布工作流会在推送 `v*` tag 时检查这个文件；缺少更新说明时不会发布。

## 5. 发布到 npm 和 GitHub Release

```sh
npm whoami                        # 必须是 szw0825
npm publish
```

两个坑，都踩过：

- **token 必须带 `bypass_2fa`**。细粒度 token 若该项为 false，发布会报 `403 … two-factor authentication`。核对方式：`curl -s -H "Authorization: Bearer $TOKEN" https://registry.npmjs.org/-/npm/v1/tokens`，看 `bypass_2fa` 是否为 `true`。
- **不要把自己的 token 写进终端历史**。临时用的话，备份 `~/.npmrc` → 写入 token → `npm publish` → 立刻还原 `~/.npmrc`。

发布成功后 registry 立刻有 `dist-tags.latest`，但 **tarball 走 CDN 有几分钟延迟**（上次约 6 分钟，期间 `npm view <pkg> dist.tarball` 那个地址是 404）。这只是延迟，不是失败，别重复发布。

## 5. 校验

```sh
npm view dsh-restart-update version dist-tags --json
curl -s -o /dev/null -w "%{http_code}\n" "$(npm view dsh-restart-update dist.tarball)"   # 等到 200
```

## 6. 推 GitHub

```sh
git add -A && git commit -m "release: 0.1.3"
git push origin main
```

如果 `git push` 报 `GnuTLS recv error (-110)` 或 `HTTP 408`（这台机器网络偶发），换成 HTTP/1.1 再推：

```sh
git -c http.version=HTTP/1.1 -c http.postBuffer=524288000 push origin main
```

推完确认远端已经是新版本：

```sh
curl -s https://raw.githubusercontent.com/szw0825/dsh-restart-update/main/package.json | grep '"version"'
```

## 7. 确认市场跟上

市场列表的版本号读 npm，不需要提 PR。等几分钟看条目页是否显示新版本：

<https://awesome-dsh-plugin.com/p/szw0825/dsh-restart-update/>

`dsh-market` 应用内列表有缓存，重新打开面板或等一会即可。

## 什么时候才需要动市场条目

只有这三种情况需要再提一个小 PR 改 `data/plugins/szw0825__dsh-restart-update.yml`：

- 改描述（`description.en` 必填、单行、句号结尾；`zh` 可选）；
- 改图标地址或截图列表（`screenshots.json` 在仓库根，1–8 张）；
- 改 `category`。

改描述时记住：维护者会去读代码核对，描述里写的行为必须真的在 `index.js` / `client.js` 里存在。

## 出问题怎么退

- **插件本身有问题**：发一个更高的 patch 版本（`0.1.3` → `0.1.4`）盖过去。`npm unpublish` 只在发布 72 小时内可用，而且会让已经装了的用户拿到坏状态，不推荐。
- **更新把 dsh 弄坏了**：插件不提供回滚，手动装回上一个版本即可：`npm install -g @deepseek-ai/dsh@<上一个版本>`，然后 `systemctl --user restart dsh-web`。
