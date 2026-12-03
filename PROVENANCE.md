# 可信基线溯源

## 提交与内容来源

| 角色 | 提交 | Tree |
| --- | --- | --- |
| 不可信内容基线（本地 `origin/main`，提交时间 `2026-11-14 21:41:32 +0800`） | `0fc7616b8a2ffdb1044efb2184d85429dd794e4e` | `d677f83cb7f05a026aa3ce6cdd9bccf3dbe05b5e` |
| 可信线独立根（无父提交） | `ecfbd50f921de6e8b89bd94803510e059e1b72d4` | `7d2ed850907e07b0855169e82c62d503e1b5c466` |
| 可信线 tip（本地 `origin/trusted-security-fixes-20261121`） | `5446a8d55e13bf456bc0fc94b6117308d1346485` | `2a4b6cb0bffb789fef4d11e1028ba7ba01291e5a` |

`git merge-base 0fc7616b 5446a8d5` 无输出，退出码为 1。结合可信根无父提交，这只说明可信线在提交图中重新起根，不能据此推断两条线的内容无关。用 `git rev-list 0fc7616b` 枚举全部 4575 个可达提交，再用 `git ls-tree -rz` 按可信根的 420 个路径比较同路径 blob 对象 ID。`0fc7616b` 以 400/420 唯一最佳匹配，其父提交 `2697413b9d6904cc8e80c16ed729dc70f6089111` 以 392/420 排第二。可信线含根共 36 个提交，`ecfbd50f..5446a8d5` 是 35 个提交的线性链，合并提交数为 0。

## 从内容基线到可信根

`git diff --name-status --no-renames 0fc7616b ecfbd50f` 共列出 37 个路径。四类内容及另外两个临时链接如下。

| 类别 | 路径数 | 路径 |
| --- | ---: | --- |
| `security-fixes.patch` 覆盖 | 7 | 修改 `backend/authenticate.js`、`backend/tokens.js`、`backend/routes/interfaces-routing.js`、`backend/services/AccessTokensService.js`。新增测试 `backend/authenticate.test.js`、`backend/routes/interfaces-routing.test.js`、`backend/services/AccessTokensService.security.test.js`。 |
| 补丁文件本身 | 1 | 新增 `security-fixes.patch`。 |
| 补丁外加固与工具 | 10 | 修改 `backend/expressserver.js`、`backend/logging/request-logging.js`、`backend/services/ApplicationsService.js`。新增 `backend/proxyTrust.js`、`backend/tests/proxy-trust.test.js`、`backend/logging/tests/request-logging-security.test.js`、`backend/services/tests/applications-tenant-status.test.js`、`backend/tools/reset-user-password.js`、`backend/tools/reset-user-password.test.js`、`backend/tools/test_reset_wrapper.py`。 |
| 删除 | 17 | 删除 `backend/public_backup/` 下 10 个文件（如 `backend/public_backup/index.html`）、`backend/scripts/` 下 4 个脚本（见部署比对）及 3 个 gitlink（`backend/billing`、`client`、`vpnportal`）。 |

`backend/node_modules` 与 `frontend/node_modules` 是 `ecfbd50f` 新增的两个 `120000` 模式临时符号链接，均在 `5b611330` 删除。以上四类加上这两个链接，共 37 个路径。

## 重建口径与补丁一致性

**完整路径增量**的精确等式为 `0fc7616b + 完整 37 路径增量 + 35 提交 = 5446a8d5`。从内容基线逐路径应用新增、修改和删除（含对象 ID 与模式），得到根树 `7d2ed850907e07b0855169e82c62d503e1b5c466`。再按父子顺序应用 35 个提交的路径增量，逐步重算的 36 个 tree ID 均匹配，最终树为 `2a4b6cb0bffb789fef4d11e1028ba7ba01291e5a`。等式描述树内容的重建。

**仅补丁文件**口径下，**仅用 279 行 `security-fixes.patch` + 清理不足以复现 tip**。完整根增量还包含补丁外 10 个加固与工具文件、`security-fixes.patch` 文件本身和两个曾入树的临时链接。

在 2026-11 历史核查时，`ecfbd50f`、`5446a8d5` 和当时 `/opt/fleximanage-stage` 中的 `security-fixes.patch` 字节一致。Git blob 为 `074799fdf8e1af2f60240a5b92d062bd99fee45a`，SHA-256 为 `82f4af939d0d4207cc7ac8af3e99ac688165056bce3756fb3771e37a02ba9a27`。（以上为 2026-11 历史观测；该补丁文件已从公开分支 tip 取消跟踪，清理后不再存在于部署目录中，仅保留在 Git 历史中供追溯。）

补丁的 11 个 hunk（8 个生产代码 hunk，另外 3 个各对应一个新增测试文件）与内容基线到可信根的对应差异一致。tip 保留全部加固行为和测试覆盖，包括传入请求对象、访问凭据匹配、refresh 类型和主体校验、接口读写的组织范围限制及令牌列表省略 bearer。后续提交增加了会话绑定与 refresh 轮换，认证回归测试也随之更新。部署源中的对应源码和测试均与 tip 字节一致。

## 部署源比对

按 `git ls-tree -rz 5446a8d5` 逐路径对照 `/opt/fleximanage-stage`，499/499 个跟踪文件的字节、文件类型及 Git 可执行位一致，无缺失。按 POSIX 权限位核对时，有 36 个文件实际为 `0664`，对应 Git 模式 `100644`，差异为组写权限。

部署树并非精确镜像。2026-11-26 静态核查时在可读范围内发现 4 个残留脚本、3 个空子模块目录和 6 个运行或构建产物。**4 个残留脚本已于同日从基线工作树与部署源删除，同时移除了 `tools/check-deploy-tree.sh` 中对应的硬编码白名单**；下表保留为被清除内容的历史记录，其部署 blob 与 `0fc7616b` 同路径一致。归档的核查报告是删除前的快照，不随本次清理改写。

| 已清除的脚本（历史记录） | Blob |
| --- | --- |
| `backend/scripts/cpu-optimization-benchmark.js` | `8967d8a043f248803b53347b6758cb0ff90b3b64` |
| `backend/scripts/query_devices.js` | `680b906d109c29a92d9c93d10a8ae4123c79c7f8` |
| `backend/scripts/quick-validation-demo.js` | `e48fdddac4da0757feaa9ee45289810171c23176` |
| `backend/scripts/verify_device_tokens.js` | `beb85e95cd36f9cc5b367d4f5aa9d74a95391580` |

- 空子模块目录 `backend/billing`、`client` 和 `vpnportal` 经核实完全为空、无任何工具或代码引用，已于 2026-11-26 从部署源删除；仓库中的 `.gitmodules` 声明（已无对应 gitlink）同步移除。
- 运行产物为 `backend/logs/app.log`。前端构建产物为 `frontend/build/.vite/manifest.json`、`frontend/build/index.html`、`frontend/build/manifest.json`、`frontend/build/static/index-BOIK2ZTt.js` 和 `frontend/build/static/index-DAwy1rgd.css`。该构建的 JavaScript bundle 内嵌版本 `5446a8d`。
- `backend/node_modules` 和 `frontend/node_modules` 在部署源中为依赖目录。
- 原先因 `0750` 权限无法列举的两个目录已于 2026-11-26 以提权只读方式完成核验，不再是盲区：`backend/bin/tls/` 仅含 `certificate.pem`（`0644 root:fleximanage`）和 `domain.key`（`0640 root:fleximanage`），为 Let's Encrypt 签发的 `CN=manage.miwide.com` 证书（2026-11-19 至 2027-02-17），证书与私钥公钥匹配，符合 `deploy/fleximanage-tls-hook` 的预期；`backend/bin/smoke/` 仅含一对 `fleximanage:fleximanage` 自签名 `CN=localhost` 证书/私钥（2026-11-19 签发、2026-11-21 过期），证书与私钥公钥匹配，全仓库无代码/部署引用，已于 2026-11-26 在单独授权后将证书与私钥删除并移除目录，同时移除 drift guard 中对该目录的排除；删除前副本以 0600 留存在运维备份目录。

## 运行实例核验（2026-11-26）

- 服务 `fleximanage-staging.service` 处于 active/running；进程 PID 593118 的 `cwd=/opt/fleximanage-stage/backend`、`exe=/usr/bin/node`、命令行与 unit 的 `ExecStart` 一致，启动时间 2026-11-26 14:19:15，与前端构建产物 mtime 相同。
- `GET /api/version`（经 nginx 与直连 node 均测）返回 `{"version":"6.5.1","device":"6.5.19"}`，与 `DEVELOPMENT_BASELINE.md` 记录一致。
- 经 nginx 实际下发的 `static/index-BOIK2ZTt.js` 与 `static/index-DAwy1rgd.css` 与部署目录构建产物 sha256 完全一致，JS bundle 内嵌 `5446a8d`；`index.html` 与磁盘版本的差异仅为服务端运行时注入的 CSP nonce 与 `__FLEXIWAN_SERVER_CONFIG__`，资产路径一致。
- 本次未执行服务重启、数据库连接或迁移；以上为只读实证。

## 核查报告

以下归档报告记录了 2026-11-26 静态核查时的状态，仅供追溯该次核查。这两份内部核查归档报告（以及同期历史 `security-fixes.patch` 与 `sbom/` 产物）已从公开分支 tip 中取消跟踪，不再随公开工作树分发（`deploy/` 仍保持公开跟踪）；其完整历史快照仍保留在 Git 历史提交中，可供审计追溯：

- Codex 核查报告（历史归档路径 `audits/codex-trusted-line-vs-deploy.md`，仅留存于 Git 历史与运维本地归档，不存在于公开 tip）
- Antigravity 核查报告（历史归档路径 `audits/antigravity-trusted-line-vs-deploy.md`，仅留存于 Git 历史与运维本地归档，不存在于公开 tip）
