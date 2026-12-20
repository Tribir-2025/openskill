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

## 配置边界

- **网络**  默认仅在回环地址监听。对外使用 HTTPS 网关，拒绝重复认证头，避免记录令牌、请求正文和私有响应。
- **数据库**  使用专用低权限运行账号，建表、结算和任务执行各自授权。连接池默认上限为 10。仅在本机回环测试环境按需关闭数据库 TLS。
- **身份**  配置 `accounts` 中的发行方、受众、客户端和审核多因素认证要求。内省密钥通过 `OPENSKILL_INTROSPECTION_SECRET` 注入。为每个受信应用配置独立的 Ed25519 公钥，私钥保留在对应应用中。
- **扫描与审核**  将 `clamdSocket` 指向可访问的 ClamAV 套接字，保持签名库更新。技能正文、清单与数据集分别核对扫描结果和发布权限。申请公开发布需经独立审核。
- **可选服务**  异步执行与结算默认关闭。启用前分别核对[任务角色](src/task-worker-grants.sql)和[结算角色](src/settlement-grants.sql)。请勿将付款确认权限授予通用接口账号。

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
