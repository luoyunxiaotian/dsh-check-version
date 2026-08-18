# dsh-check-version

给 DeepSeek Harness 的一个小插件：在 Web 设置的右上角添加 **检查版本** 按钮，检查到有新版本时出现 **立即更新** 按钮，点击即可一键把本地源码更新到最新版。针对国内网络做了 GitHub 超时自动切换镜像的优化。

## 功能

点击 **检查版本** 后：

1. **本地读取**当前安装版本（优先从 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-base` 的 `package.json`，回退到配置树/当前目录）。
2. **联网获取**仓库的最新版本：先请求 GitHub（raw 分支 `package.json`），**GitHub 超时或失败时自动切换镜像源**（jsDelivr CDN → ghproxy 类代理 → release API → 默认分支发现），任一路径成功即返回。
3. **本地做 semver 比较**，显示当前版本是否已是最新，或提示有新版本。

**检查到有新版本后**，点击 **立即更新** 会执行完整自更新流程：

1. **下载**源码 zip（GitHub 失败时自动改用 ghproxy 类镜像，如 ghfast.top / gh-proxy.com）。
2. **解压**（使用系统 `tar`）。
3. **覆盖安装**（使用 `robocopy`）：把新源码覆盖到安装目录，同时**保留本地目录**（默认含 `node_modules`、`.git`；你自己的本地插件目录用 `keep` 配置，见下文）。
4. **安装依赖**：`pnpm install`。
5. **构建**：`pnpm run build`。
6. **自动重启**：通过一个脱离当前进程的引导脚本，等当前 dsh 进程退出后重新执行 `pnpm dsh web`（输出写入系统临时目录下的 `restart.log`）。

每一步的进度会实时显示在设置页（进度条 + 最近几行命令输出）；服务重启后页面会自动重新检查版本。

> 更新要求安装目录本身是 **dsh 源码根目录**（根 `package.json` 的 `name` 为 `@deepseek-ai/dsh-root`）。更新只覆盖上游源码文件，`node_modules` 与本地自定义目录不受影响；如果本地改动过上游文件，会被新版覆盖。

## 安装

```sh
# 克隆本仓库
git clone https://github.com/luoyunxiaotian/dsh-check-version.git dsh-check-version

# 安装到 web profile（如果已经全局安装 dsh，把 pnpm dsh 换成 dsh）
pnpm dsh plugin --profile web add ./dsh-check-version
pnpm dsh web
```

打开 `http://127.0.0.1:3080`，进入 **设置**，右上角会出现 **检查版本** 按钮。

## 卸载

```sh
pnpm dsh plugin --profile web remove dsh-check-version
```

## 配置

在 profile 的 `cordis.patch.yml` 或 home 级 `$DSH_HOME/cordis.patch.yml` 中覆盖插件行：

```yaml
- id: check-version
  config:
    # 仓库，默认：deepseek-ai/deepseek-harness
    repo: deepseek-ai/deepseek-harness
    # 直接读取的源码分支，默认：master（更新也下载该分支）
    branch: master
    # 可选：latest release 端点；默认走 raw 分支 + release 回退
    apiUrl: https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/latest
    # 默认：15000（单次 GitHub 请求超时）
    timeoutMs: 15000
    # 可选：GitHub API 未认证时也有速率限制；如需要可放 token
    githubToken: ''
    # 默认：dsh-check-version
    userAgent: dsh-check-version
    # ghproxy 类镜像（前缀拼接完整 GitHub URL，raw 检查与 zip 下载都会用），
    # 默认：['https://ghfast.top', 'https://gh-proxy.com']；设 [] 可关闭
    proxyMirrors: []
    # jsDelivr 类 CDN 镜像（仅 raw 版本检查用），
    # 默认：['https://fastly.jsdelivr.net', 'https://cdn.jsdelivr.net']；设 [] 可关闭
    cdnRawMirrors: []
    # 镜像单次请求超时（毫秒），默认取 min(timeoutMs, 8000)
    mirrorTimeoutMs: 8000
    # dsh 源码根目录；留空自动探测（当前目录 → 插件所在目录向上查找）
    installDir: ''
    # pnpm 命令；留空自动探测（Windows 上会解析出 pnpm.cmd 绝对路径）
    pnpmCommand: ''
    # 覆盖安装时额外保留的目录（相对 installDir 的路径，追加到默认保留列表）
    # 例：keep: ['my-plugins', 'config-backup']
    keep: []
    # 更新完成后是否自动重启服务，默认 true；设为 false 时更新完只提示手动重启
    restart: true
```

## 说明

- “检查最新版本”与源码下载需要联网；当前版本检测和版本比较都在本地完成。GitHub 不可达时自动切换镜像，全部源都失败才会报错。
- 镜像下载优先直连（ghproxy 类镜像国内直连即可），失败再走系统代理；GitHub 本体下载则优先走系统代理（Clash 等）。
- 未配置 `githubToken` 时使用 GitHub 公开 API。频繁点击可能触发 GitHub 的速率限制。
- 更新流程中 `pnpm install` / `pnpm run build` 在服务进程内执行，期间设置页会显示实时进度；如果安装或构建失败，页面会显示错误信息，服务不会重启，可修复后重试。
- 重启前的引导脚本与更新日志位于系统临时目录（形如 `%TEMP%\dsh-update-*`），页面会展示日志路径。

## 许可证

[MIT](LICENSE)
