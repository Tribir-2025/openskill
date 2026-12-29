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

## 独立收银入口

收银页面由独立进程提供，默认关闭。仅在具备独立身份客户端、可信宿主、公钥与支付通道的环境中启用。
在 `application.json` 设置 `checkout.enabled`、`checkout.clientId` 和 `checkout.port`。
收银客户端与 API、审核和智能体客户端分开注册，使用固定的 `accounts.audience` HTTPS 源及
`/checkout/callback` 回调，开启授权码流程、S256、近期多因素验证和 `checkout:confirm` 范围。
仅向收银进程注入 `OPENSKILL_CHECKOUT_SECRET` 与 PEM 格式的 `OPENSKILL_CHECKOUT_PRIVATE_KEY`，
其公钥应与 `trust.confirmationKey` 一致。收银进程无需数据库或商户密钥。

用 `node src/checkout.ts` 在本机回环地址运行。网关将同源 `/checkout/` 转发到该进程，
`/v1/` 仍交给 API。网关限制请求速率，禁止缓存，关闭链接路径、回调参数、请求头及正文日志。
短期链接、登录状态和确认凭证仅在当前进程内保存，使用单实例或会话亲和。进程重启后从原应用重新打开。

- 受信宿主取得数据库报价后，以同一资源读取票据向 `POST /checkout/links` 提交
  `binding_id`、`action`（read）、`scope`、原请求使用的可选 `uid`、报价的 `intent` 与 `revision`。
  不提交金额、收款地址或身份字段。返回的 `checkout_url` 仅供本人浏览器一次性打开，最长有效 60 秒。
- 登录后由收银进程按当前绑定查询报价，用户核对发布者、技能、数据库、权益及金额并主动确认后，
  才向原有 v1 接口请求微信付款码。若报价变化或请求中断，先重新查询。付款结果以服务端订单状态为准。
- 这是宿主与本人浏览器之间的交互。SkillPlus 仍只返回既有报价，命令行、Python 宿主库和智能体
  都不代为确认支付，也不接收收银密钥、登录凭证或付款码。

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

## 受信应用登录

个人用户可在登录页选择已开通的应用入口，使用原有应用账号确认登录。首次授权以身份提供方和专属主体创建登录关联，无需填写本站邮箱、姓名或密码。已有本站作品时，先登录原账号，在账号页添加登录方式。绝不按姓名、邮箱或相同用户名自动合并。游客、受信应用只读会话和个人授权相互独立。

在独立服务部署控制台配置 Keycloak 26.8 专用身份域。先备份身份服务配置和关联记录，核实应用签发地址、客户端和 HTTPS 回调。应用只需用授权码、PKCE S256、固定客户端密钥及可验证签名提供 `openid` 和稳定 `sub`，无需提供个人资料。保留原登录、邮箱唯一性、主动关联时的本人验证以及管理员多因素要求。已开通的应用不能随意更换别名、客户端或主体算法。

1. 在部署配置 `accounts.broker` 登记 `alias`、`displayName`、`issuer`、`clientId`。其中 `issuer` 是受信应用的 HTTPS 发行地址，它的授权、令牌和公钥端点分别为该地址下的 `/authorize`、`/token`、`/jwks`。服务自身的 `accounts.issuer` 仍指向专用身份域。不要将密钥写入配置。
2. 使用 `node src/accounts/broker.ts` 从标准输入读取 JSON，预览仅提供短期身份域管理令牌 `admin_token`。核对输出 `callback` 后在应用侧精确登记。工具只访问固定的身份域管理地址，不跟随重定向。若公网只开放用户登录，在身份服务独占的网络命名空间内运行 `node src/accounts/broker.ts --local-admin`。此选项仅走同一命名空间的 `127.0.0.1:8080`，保留身份域前缀。确认该端口由目标身份服务独占且未使用转发代理。工具先无凭据核对发现文档中的公开签发方，再访问管理接口。用户回调始终为原 HTTPS 地址。两种模式的确认摘要不能混用。
3. 核准预览中的两项**全域影响**。`changeUsername` 表示解除用户名与邮箱强制相同，旧邮箱仍可登录，新原生注册另填用户名。`changeProfile` 表示邮箱、姓、名对用户改为可选，保留字段校验、管理员要求和验证策略。若原生注册必须强制邮箱，请停止并单独评估身份域配置。 预览还会单列 `accountMappers`。标准身份域通常为空。精简域可能缺少 `sub` 或 `account client roles`，确认后仅在内置 `account-console` 客户端补充本人标识和已有的账号管理角色，不会赋予新角色。工具逐项核对生效的客户端及继承作用域映射，冲突时先检查访问令牌输出和账号页回调。
4. 仅当确认允许时，在同一输入中另给 `apply`（此次预览的 `digest`）和 `client_secret`。若入口已经启用且仅缺账号页映射，只需提供 `admin_token` 和 `apply`，无需再次传应用密钥。令牌和密钥不得写入参数、日志或源码。工具先创建关闭的入口和只允许唯一新用户的首登流程，再启用。已有冲突配置会中止。中断后重新预览，通过回读确认设置后再继续。若需撤销，先停用新增入口，核对新关联后按备份恢复配置，不删除用户。
5. `ready` 只代表配置回读，不验证或覆盖已启用入口的密钥。若密钥录入错误或需要轮换，先停用该入口，重新预览和确认，用新密钥完成两端配置并实测。用全新应用用户首次和再次登录 SkillPlus，核实个人身份稳定、其他账号隔离、拒绝授权无会话、原邮箱仍能登录，另验管理员多因素和撤权。应用登录不授予代办、审核或付款资格。 在已有作品的测试账号中打开“帐户安全”下的“已连接帐号”，确认绑定后换新浏览器通过应用入口登录，核对 SkillPlus 返回的身份与原账号相同。若导入的旧用户本身缺少账号管理角色，请按原权属逐一核对，工具不自动补授。

## 代办管理员

独立的 `admin` 角色默认无人持有。按升级步骤应用 `src/schema.sql` 和 `src/runtime-grants.sql`。由部署方在身份服务为指定管理员开放可选范围 `authoring:delegate`，令牌内省须提供匹配的多因素等级、最近五分钟内的认证时间和实际授权范围。用已核对的 OpenSkill 主体标识在 `authoring_admin` 登记，active 为 1 时生效，改为 0 即停止后续代办。运行账号没有授予管理员资格的权限。审核员登记独立，旧账号不自动升级。

使用 [SkillPlus 管理员代办命令](.agents/skills/skillplus/references/share.md#管理员代办)。标准客户端将显式目标送往 `/v1/admin/owners/:owner/skills` 和 `/v1/admin/owners/:owner/datasets`，支持版本列表、单版读取和私有保存，题库另支持追加。操作记录在 `delegated_action`，与业务变更一起提交或回滚。排查时按 operator_id、owner_id 和 private_id 核对。不要将真实身份、凭据或记录提交到仓库。

### 本机受信登记

在独立实例的部署控制台使用建表账号和本地 PostgreSQL 套接字执行 `node src/accounts/enroll.ts < 已批准的登记文件`。PGHOST 指向专用套接字目录。普通服务账号没有登记权限。禁止将此命令接入 HTTP 或放入自动重启步骤。

登记文件只留在部署端。要求 database、port、issuer 与当前实例一致。完成授权核验后填 confirmed 为 true 和审批记录的 SHA-256 作为 evidence_digest。个人及管理员登记支持以下三种输入。

- `mode=administrator-v1` 只提供 admin，含身份服务的 subject 和同站 SkillPlus 本人登录回执 id。可先以普通账号核实身份，登记后再发起多因素代办授权。无需指定作者。
- `mode=author-v1` 提供 author 和 owner。author 含已验证的外部登录或原生账号 subject 及同站 SkillPlus 回执 id。owner 含可信应用 host、已核实 subject 及当前 owner_version。必须确认来源账号和登录关联属于同一人，禁止按邮箱、显示名或个人声明猜测。普通登录无需执行此登记。
- 不带 mode 的原格式仍同时登记 admin、author 和 owner，要求两个不同主体，整笔成功或回滚。

按原审批重试，不改绑，不恢复已停用的管理员。完成后分别验证应用关联、代办权限和作者私库。对已托管数据库，代办写入还要求当前作者持有至少一个版本和来源摘要一致的完整私库原件。发现归属冲突或缺失原件时先核实历史权属和原件，不得改用同号空库接续。

### 为已托管原库登记应用作者

若独立站有完整托管原件，原作者沿用受信应用身份且从未建立个人关联，可按库登记 `mode=archive-v1`。只支持可复算的历史约定，即对渠道标识、英文冒号和原应用稳定主体逐字连接后的 UTF-8 内容计算 SHA-256。渠道标识中不能含冒号。不能以署名、邮箱、公开题面或随意填写的摘要申请。已有个人归属、关联失效、应用代次变化、同号其他作者或原件冲突应先核清，不能另建库。

1. 备份并验证可恢复性，按升级步骤依次应用 `src/schema.sql` 与 `src/runtime-grants.sql`。核实实例、专用模式与运行角色。使用非默认模式时，在本机工具进程内用 `PGOPTIONS` 限定经过核实的可信搜索路径。核验 `/ready`、查毒进程的 UTC 时钟及签名时效。确认运行角色无审批和撤销权限。
2. 独立核对应用当前账户的稳定主体、代次、原始导出和同站托管回执。将这些证据连同管理员授权、应用公钥指纹、库号、原始版本、内容摘要和题数归档，生成 `evidence_digest`。应用方核实账号仍有效并负责在代次变化前停用旧审批。工具能校验登记与原件的一致性，无法替应用验证外部授权或账户状态。
3. 沿用上文的本机命令及 `database`、`port`、`issuer`、`admin`、`owner` 和 `evidence_digest`。补充 `mode=archive-v1`、原作者摘要 `historical_owner`、原署名 `publisher`、`selection`（`channel`、`app`、`purpose`、`skill_id`、`version`、`package_digest`）、`manifest_digest`、`database_id`、`data_version` 和 `record_count`。应用标识须与受信的 `owner.host` 一致。先用 `confirmed=false` 预览，不写登记。逐项对照独立证据中的 `source_digest` 和 `record_count`，确认无误后才以相同输入、`confirmed=true` 和 `reviewed` 等于预览的 `review_digest` 再执行。重复相同审批返回同一 `grant_id`。
4. 将批准编号经受控渠道交给指定经办人，用 [SkillPlus 原库流程](.agents/skills/skillplus/references/share.md#受信历史题库) 先查私库，按需预览、确认恢复、回读、追加、复查。操作写入应用主体的私库，原件保留原作者摘要。审批不会生成登录、操纵账号绑定、授予审稿资格或更新公开版本。预览和确认分别验证整库题序、原件、审核凭据及来源摘要。验收应核对新旧版、查毒、重复提交、其他账号隔离，以及公开授权保持不变。
5. 撤销时由部署方核实原审批后仅停用对应 `dataset_archive_grant` 的 `active`。使用 `delegated_action.archive_grant`、经办人、目标、私有版本与动作对账，复查后续请求被拒。保留原件、日志与批准记录，旧审批不能重放恢复或换绑。撤销批准不会删除已经保存的私有版本。

## 集成测试

使用独立的一次性 PostgreSQL 测试实例，设置 `PGDATABASE=openskill_test` 并确认账号仅能访问测试环境。测试会建立角色和模式。带 `--clamd` 的命令还会检查真实扫描结果。

```sh
node --test test/postgres.integration.ts
node test/postgres.integration.ts --clamd /run/clamav/clamd.ctl
```

退出时向服务发送 `SIGTERM` 或 `SIGINT`，等待请求处理结束和数据库连接池关闭。

## 数据管理 v1 与隔离演示

本节只适用于独立的本地候选。原发行客户端继续使用原有接口。受信宿主验证同版候选包后，从 skillplus.scripts.host_v1 导入 DataManager。不要混装临时脚本或启用未经配置的知识服务。

- 应用通过 DataManager.execute 提交签名任务，也可用 query_many 在同一主体下批量读取 1 至 32 项。接口先按项计入速率，再按相同授权上下文合并计算。只有受信选题交付能取得练习所需完整内容。权限、截止时间或来源版本变化时停止交付。控制动作独立保留并发位。单实例的队列、短期缓存与速率约束不能保证跨实例全局限额。
- 作者与受信应用分开登录。通过 pack 验证本地包，使用 data-preview 核对同库增量，使用 data-intent 复核变更。上传需要单独确认。创建、换版、追加和取消分别走已授权的个人作者入口。断线后保留原操作号、基线与字节摘要，按回执恢复。公开提交另行确认。历史库只能按权属、版本、授权和价格核对，不能根据重复题号直接归并。
- data.manage.v1 的文档能力与已有 document.wiki.v1 均限核准合成环境。版本变更须先验证索引、来源与引用，再切换版本并使旧分享失效。合成文档问答只返回有出处的片段。跨来源使用同一主体，任何一方失去权限都中止响应。

- 客户端见 SkillPlus 的 references/host.md 和 references/share.md。受信域名、证书和公钥由管理员配置。沿用原有成员签名，数据管理要求 verifiedReceivers。只读工具使用 data.query，后台按实时授权核对主体、任务、版本与用途。
- 正式业务数据不进入隔离知识引擎。合成环境使用独立容器、无网络、本地 Unix 套接字和仅允许测试材料的代理。src/data-providers.json 记录版本、模式、缓存和并发预算。未审核模型与额外向量后端保持关闭。升级时冻结提供者和向量维度，重建索引，复验引用与撤权。
- 已有数据库在启用新服务前先执行 src/upgrade-resource-usage.sql 并按已有流程核对 src/runtime-grants.sql。确认回执与去重计量在同一事务中提交，统计预检不启动试用。可按主体、原库、窗口统计唯一题号与次数、字节及占比，禁止将明文原件写进遥测。按实际隐私策略保留和清理。服务拒绝没有写审计表权限的就绪检查。
- 仅在独立隔离库启用测试文档与演示。以专用运行角色 openskill_runtime 执行授权前先核对模式、角色、迁移和备份。由建表角色执行 src/upgrade-synthetic-documents.sql 和 src/upgrade-management.sql。sandboxArtifacts.folder 须是独立本机绝对路径，目录仅所属用户可访问。identities 登记核准的测试身份摘要。approved 逐项锁定 author、doc、sha。无明确核准禁止暂存、切换和读取。新增内容须先核对许可，归档与文件逐项查毒。只有 scene-v1 的受限声明帧可交付播放，固定无外部依赖、无联网。源码作为单独的不可执行文本保管。关闭入口或从登记中移除摘要即可停止交付。服务本身不运行上传代码。
- 文档和演示换版均使旧授权失效。回退要指定原件摘要、当前代次与新的操作号。不可复用旧票据。变更后使用同一版本的数据库、私有对象、知识库和配置联合备份恢复。不允许用旧缓存代替授权。接口可按应用回退至原有受信任务和分章读取版本，不能把兼容接口用作授权失败回退。
- 本地候选构建不得作为正式发行。正式发布前复核来源和依赖，运行双端契约、真实 PostgreSQL 与扫描、归档与逐项解包检查，在上游最新主线使用原有发布流程。

## 仓库权限升级

由库所有者在目标架构内执行 src/upgrade-repositories.sql，再应用 src/runtime-grants.sql 和独立任务角色的 src/task-worker-grants.sql，最后重启服务。新库的 src/schema.sql 已包含仓库表。迁移只从唯一、经独立审批且摘要相符的发布记录恢复公开归属，不覆盖已设置的可见性。上线前核对所有已发布技能的归属，若缺失或冲突须暂停并由管理者核实。默认不创建任何七天策略或计时记录。
