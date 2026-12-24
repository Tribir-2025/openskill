# OpenSkill 服务运维

[返回首页](README.md) · [配置模板](application.json) · [数据表](src/schema.sql) · [运行权限](src/runtime-grants.sql)

## 从旧版本升级

先备份数据库并验证还原。核对当前表、运行角色和目标版本，使用建表账号在隔离副本演练。下列脚本各有适用范围，不要在未经核对的数据库上批量执行。

| 适用情况 | 操作 |
| --- | --- |
| 新建空库 | 按首页说明执行 `src/schema.sql` 和 `src/runtime-grants.sql` |
| 使用旧版选择题结构 | 先核对 [upgrade-choice-v1.sql](src/upgrade-choice-v1.sql)，历史记录保留原摘要 |
| 使用旧版异步任务表 | 停止旧任务进程，核对 [upgrade-member-task.sql](src/upgrade-member-task.sql)，再执行建表脚本。旧任务缺少登录归属时保留记录，由原宿主核对执行结果 |

使用 `psql -X -v ON_ERROR_STOP=1 --single-transaction -f 文件路径` 执行适用的升级脚本。运行角色授权脚本自带事务，按首页命令单独执行。对照备份核对记录数、授权、历史回执及应用兼容性后再切换流量。

### 启用已有库追加

先备份并停止旧版写入，执行同版本 `src/schema.sql` 及 `src/runtime-grants.sql`。新增 `dataset_head`、`dataset_append_part`、`dataset_append_receipt` 三张表。只授予暂存片清理权限，原件、审核和回执不可删除。切换前核对就绪检查，验证合成作者断点续传、审核和旧版读取。回退时保留新增表和旧原件，暂停写入，核齐当前基线后再恢复，避免新旧写入者绕开基线校验。

作者接口 `POST /v1/me/datasets/:id/append` 要求本人同时具备数据集读写权限。分片走原 256 KiB 请求上限，整库保存仍限 2 MiB。逐题审核决定路由支持 32 MiB，须核对网关限额、扫描器文件上限及超时。旧库多版本首次由作者按原件摘要选择基线。具体步骤见[数据追加说明](.agents/skills/skillplus/references/share.md#向已有库补充数据)。

## 配置边界

- **网络**  默认仅在回环地址监听。对外使用 HTTPS 网关，拒绝重复认证头，避免记录令牌、请求正文和私有响应。
- **数据库**  使用专用低权限运行账号，建表、结算和任务执行各自授权。连接池默认上限为 10。仅在本机回环测试环境按需关闭数据库 TLS。
- **身份**  配置 `accounts` 中的发行方、受众、客户端和审核多因素认证要求。内省密钥通过 `OPENSKILL_INTROSPECTION_SECRET` 注入。为每个受信应用配置独立的 Ed25519 公钥，私钥保留在对应应用中。
- **扫描与审核**  将 `clamdSocket` 指向可访问的 ClamAV 套接字，保持签名库更新。技能正文、清单与数据集分别核对扫描结果和发布权限。申请公开发布需经独立审核。
- **可选服务**  异步执行与结算默认关闭。启用前分别核对[任务角色](src/task-worker-grants.sql)和[结算角色](src/settlement-grants.sql)。请勿将付款确认权限授予通用接口账号。

## 首页备案链接

需要展示 ICP 备案号时，在仓外部署环境中设置 `OPENSKILL_ICP_NUMBER`，填写该域名对应的完整网站备案号（含网站序号）。无需填写链接或 HTML。未设置或仅含空白时，页脚不显示备案链接。

重启服务使配置生效。使用 Compose 时，在已注入变量的环境中运行 `docker compose up -d openskill` 重建容器。逐个检查主域名和 `www` 等对外入口的 HTTPS 证书与跳转，确认关闭 JavaScript 后首页底部中央仍显示正确的备案号，点击可打开[工信部备案管理系统](https://beian.miit.gov.cn/)。

## 发布前检查

在与服务相同的运行环境下执行以下命令。将 `web` 替换为已配置的应用标识。

```sh
node src/operations/preflight.ts web
```

| 检查项 | 失败时优先核对 |
| --- | --- |
| `database` | 连接、TLS、角色、表结构和读写权限 |
| `app` | 应用标识、受信公钥和对应接收方 |
| `login` | 身份发行方、客户端、内省密钥和 HTTPS 证书 |
| `scanner` | 本机套接字权限、扫描进程和签名库 |

`/health` 用于检查进程是否存活，`/ready` 用于检查数据库及路由所需权限。预检成功后，还需在隔离环境验证登录、提审、授权读取、撤权和旧版本拒读。启用支付时另行核对下单、通知、结算及退款。

## 集成测试

使用独立的一次性 PostgreSQL 测试实例，设置 `PGDATABASE=openskill_test` 并确认账号仅能访问测试环境。测试会建立角色和模式。带 `--clamd` 的命令还会检查真实扫描结果。

```sh
node --test test/postgres.integration.ts
node test/postgres.integration.ts --clamd /run/clamav/clamd.ctl
```

退出时向服务发送 `SIGTERM` 或 `SIGINT`，等待请求处理结束和数据库连接池关闭。
