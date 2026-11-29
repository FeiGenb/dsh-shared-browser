---
name: dsh-plugin-market
description: 把任意 DSH 插件上架到 awesome-dsh-plugin 应用市场的执行规范：上游 CI 硬条件、仓库侧产物（icon/screenshots.json/条目 yml）、Windows 本地自查、用 GitHub REST 开 PR、held 处理，以及插件改版后更新条目的流程。
whenToUse: 准备把某个 DSH 插件收录进 awesome-dsh-plugin、更新已有条目（工具数/截图/描述变了）、收到维护者评论或 held: author 标签、或想确认「这个仓库现在能不能上架」时。
---

# DSH 插件上架 awesome-dsh-plugin

规则会变。动手前先重读上游 `contributing.md`，不要凭记忆改条目。

## 1. 上游硬条件（CI 会逐条查）

- 一个 PR 只加/改自己的条目：`data/plugins/<owner>__<repo>.yml`。文件名必须由 `url` 精确推出，**保留 owner 大小写**（`FeiGenb__dsh-shared-browser.yml`）。
- `url` 必须是 `https://github.com/owner/repo`；`name` 写 `owner/repo`。
- `category` 取自白名单（browser / ui / tools / session / memory / vision / voice / docs / skill / workflow / git / notify / dev / security / remote / market / fun…）。
- `description.en` 必填：单行、句号结尾、无营销词；`description.zh` 可选。**数字和接口名必须与代码一致**（工具数量、接口名），写多了等于造假。
- `dsh.bundle` 必须在 package.json 里（只有 `dsh.client` 会被拒）；仓库创建满 1 天；仓库有 `dsh-plugin` topic。
- `icon` 可选但推荐：GitHub 托管的位图（png/jpg/jpeg/webp），方形，≈96px 显示；**拒 SVG、拒第三方图床**。
- `tarball` 可选：必须指向 GitHub Release 的 `.tgz`；文件名带版本时用钉住 tag 的 URL，别用 `latest/download/<带版本文件名>`。
- 截图：放在**自己仓库** package.json 旁的 `screenshots.json`（1–8 张，相对路径，不以 `/` 开头、不含 `..`），或 GitHub https 绝对 URL。
- 不手改上游生成的两个 README；CI 会重建成对的条目行。

## 2. 本仓库产物（dsh-shared-browser 的现状）

| 产物 | 位置 | 要求 |
|---|---|---|
| 市场图标 | `assets/icon-180.png` | 180×180 RGBA PNG，由 `icon.svg` 渲染 |
| 截图 | `assets/screenshot-main.png`、`assets/screenshot-menu.png` | 1296×828，隔离 profile 拍，**不能出现真实工作区名/账号名** |
| 截图清单 | `screenshots.json` | `["assets/screenshot-main.png","assets/screenshot-menu.png"]` |
| 条目 | 上游 `data/plugins/FeiGenb__dsh-shared-browser.yml` | 见下 |

条目正文（描述里的数字要跟着版本改）：

```yaml
url: https://github.com/FeiGenb/dsh-shared-browser
name: FeiGenb/dsh-shared-browser
category: browser
icon: https://raw.githubusercontent.com/FeiGenb/dsh-shared-browser/main/assets/icon-180.png
description:
  en: "…"
  zh: "…"
```

## 3. 本地自查（Windows，无 npm）

本机 PATH 里没有 node/npm；用 DSH 自带运行时（路径见 `load_workspace_dependencies`）：

```bash
NODE=.../dependencies/node/bin/node.exe
PNPM=.../dependencies/pnpm/bin/pnpm.mjs
PY=.../dependencies/python/python.exe
```

`git clone` 在本机会被 reset，所以用 API tarball 拉上游：

```bash
curl -L --max-time 180 https://api.github.com/repos/awesome-dsh-plugin/awesome-dsh-plugin/tarball/main -o og.tar.gz
"$PY" - <<'EOF'
import tarfile
with tarfile.open("og.tar.gz") as t:
    for m in t:
        p = m.name.split("/")
        if len(p) > 1:
            m.name = "/".join(p[1:])
            t.extract(m, "og", filter="data")
EOF
cd og && "$NODE" "$PNPM" install --ignore-scripts
"$NODE" scripts/generate-readme.mjs --check   # 必须 exit 0
```

注意事项：

- 用 Python `tarfile` 解压；Windows 的 `tar.exe` 会在含中文名的条目上报错。
- 条目文件名在 Windows 上改大小写要两步：`mv x.yml _t.yml && mv _t.yml X.yml`。
- 复制条目进去后重跑 `node scripts/generate-readme.mjs` 再 `--check`，确认自己那行落在正确的分类里。

## 4. 开 PR（本机 git 端点不通，走 REST）

`git push` 在本机会挂起或被 reset；`api.github.com` 正常。用 `_market/` 下的脚本或同流程：

1. `POST /repos/awesome-dsh-plugin/awesome-dsh-plugin/forks`（已存在则复用）。
2. 取上游 base commit 的 tree，把条目文件写成 blob。
3. `POST /git/trees`（`base_tree` + 一个 path）→ `POST /git/commits`（parent=base）→ `POST /git/refs`（分支已存在则 PATCH）。
4. `GET /compare/main...<commit>` 确认只加 1 个文件。
5. `POST /pulls`（head `FeiGenb:add-<plugin>`，base `main`），正文照 `.github/pull_request_template.md` 勾完，并写：插件做什么、npm 包名、安装方式、实测了什么（安装 + 真实调用 + 截图）。

凭据：`C:\Users\hainanhuge\.dsh\.credentials.yaml` 的 `refs.GITHUB_TOKEN`，**不要打印**。

## 5. 改版后更新条目

工具数、截图、能力描述变了就更新条目和 `screenshots.json`，在**同一个 PR 分支**追加提交并留一条评论说明；不要重开 PR。

`held: author` 只暂停合并：改完推同一分支 + 一条评论即可，标签只能由维护者重评审摘掉。gate 显示 `—`（与 main 冲突）不要自己重建 README，等维护者 rebase。

## 6. 反例

- 把 `@deepseek-ai/*` 写进 `dependencies`（应放 `peerDependencies`，且范围要含预发布分支）。
- 本地 `npm publish`：本仓库 `prepublishOnly` 会调 `scripts/publish-guard.mjs` 直接拒绝，发布只走 CI。
- 为过 CI 改测试或评分资产。
- 一个 PR 塞多个插件条目。
- 描述里写「N 个工具」而代码里不是 N 个。
