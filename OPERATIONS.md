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

#### 原件按署名保存的批次

若托管记录与原私版均以原署名作为作者，且独立存档保留了每批的完整凭据，部署方可在上文流程中显式使用 `mode=archive-receipts-v1`。此模式仍按原渠道和稳定主体复算 `historical_owner`。署名必须与发布清单、发布登记、同号托管记录及原私版相符，不能使用账号摘要、账号前缀、邮箱或保留字。仅有同名署名不能登记。缺原始依据、混合权属、原审批失效或目标已有无关版本时应停止。

在原登记输入中增加可信原件的 `source_digest` 和 `receipts`。每批仅包含以下字段，逐项使用原导入时的值。

- `batch`、`manifest`、`receipt` 分别为原始批次字节、清单与签收凭据的 SHA-256 小写十六进制摘要。
- `scope` 为原范围对象，`extra` 为原补充信息对象，无补充时传 `null`。两种对象均为非空扁平字段表。
- `uids_digest` 为该批全部题号按 UTF-16 码元顺序升序排列后，对无空白 JSON 数组的 UTF-8 字节计算的 SHA-256 小写十六进制摘要。

登记工具用规范化 JSON 计算数组 `[batch, historical_owner, manifest, receipt, scope, extra]` 的权属摘要，按托管逐题审核凭据核对整批题号。预览还返回 `receipt_binding`，其中 `rights` 为各权属摘要映射至题号摘要的规范化对象摘要，`original` 锁定原私版、扫描与审批。确认前核对来源、题数、全部批次和原审批。批准记录只绑定摘要，不保存批次明细。原库批准人、逐题审核人与经办人须独立。每次代办重验凭据与原审批，按同一批准编号接续。批准撤销后不能通过换人、变更凭据或重新预览来接管已有库。

恢复和回读保留原署名，客户端还要核对逐版本 `archive_proof`。请配套使用已验证该回执的 SkillPlus 包。原 `archive-v1` 仍按原作者摘要及原回执核验，两种模式的输入不可混用。

原署名恢复（含冻结登记）的预览和确认各自协商回执。配套 SkillPlus 在每次恢复请求中发送 `OpenSkill-Archive-Receipt: archive-author-v1`。代理应原样透传，禁止代填。该字段仅声明回执格式，不授予权限。对有效请求，服务端在缺少或不识别该格式时返回 409 和升级提示，不执行恢复。旧包即使能读取版本凭据，也可能没有声明格式，只显示通用核对提示。请同步升级服务端和客户端。遇到历史回执异常先查目标版本、头、审计和写计量，勿重复确认。

#### 冻结课程与批次并存

原逐题权属凭据若按冻结批号、课程审核摘要和有序许可数组生成，需额外核对先前签收的快照。仅本机登记工具支持 `archive-frozen-v1`。指定经办人和受信应用的条件与上文一致。不能用新建清单、署名或申请人提供的散列代替之前独立保存的信任记录。

1. 部署方用历史签收记录核对源文件和独立备份。在已授权的本机环境通过文件描述符 3 只读提供原始 gzip 快照，文件描述符 4 只读提供独立的 JSON 信任记录，含原应用 `host`、原渠道 `channel` 和原始压缩字节的 `sha256`。两个文件均限部署人员读取，不经 HTTP、登记申请或命令行参数传入。压缩文件上限 32 MiB，解压上限 128 MiB。
2. 沿用上述登记字段和 `source_digest`。后续批次放入 `receipts`，没有则传空数组。另在非空数组 `frozen` 中逐批填写 `listing`、`bank`、`version`、`manifest`、`uids_digest`。只接受完整批次，与其他批次合起来须覆盖已审原件中的所有题号。
3. 工具从已签收快照的 `catalog` 和 `review.courses` 双向核对原作者、审核记录与课程内容，从 `review.banks` 逐题核对版本、清单和题号。仅接受原 `grants` 中允许内部发布及召回、仍有效且覆盖整库的课程草稿许可。按原顺序复算逐题凭据。缺证、变更或混批须先核实源档，不得自动换用其他登记方式。
4. 预览、逐项核实和确认时使用同一份独立原件。审批摘要绑定签收、原始批次及本次核验依据，登记库不保存快照或许可原文。管理员仍按原有 SkillPlus 流程操作。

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

### 一次性 PostgreSQL 16 角色夹具

仅在新建的 openskill_test 上执行，使用受限 Unix 套接字目录，禁止 TCP。隔离库初始化者先为本次运行生成前缀 fixture_ 加 16 个随机小写十六进制字符。用该前缀分别拼接 _api、_settlement、_http、_worker、_old，预建五个 LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB 角色，不授成员关系，不复用已有角色。仅允许相应测试进程在隔离环境中使用这些登录名，禁止测试进程登录初始化者。测试建表账号是独立非超级用户，仅需该一次性库的所有权及 CREATEROLE，设置 createrole_self_grant=set 用于其他临时角色。PG16 非超级用户自行建角色时会记录 ADMIN 成员关系，严格独立的执行与结算角色必须预建。

将前缀设置在测试进程的 OPENSKILL_TEST_ROLE_PREFIX，PGHOST 指向隔离套接字目录，指定 PGPORT、PGDATABASE 和 PGUSER。运行 `node --test test/postgres.integration.ts test/task-worker-grants.test.ts`，核对 3 项均执行。测试直接以预建角色连接，原有授权检查保持启用。无论进程是否成功，初始化者都须在结束时核对并清除本次五个角色与残留测试模式，关闭并销毁一次性库。不要在共享集群使用此流程。

## 私有上下文运行保障

服务启动时可将 OPENSKILL_CONTEXT_CONFIG 指向管理员保护的本地 JSON 文件。只支持管理员配置的进程。部署前校验依赖、同目录动态库、模型许可、摘要和本地 Python 包集，挂载为只读。运行用户无特权，使用私有临时目录、独立内存和 CPU 限制，拒绝外网，嵌入仅允许回环。模型权重另备，不能随上传包提供。模型路径、命令和链接均不由请求决定。每次生成单独启动进程，当前不支持驻留复用。未配模型仍可保存，未配有效扫描器的材料不能消费。

- tenants 把已验证的主体摘要映射到稳定的租户标识。原库代办须将经办人和已核实的应用主体 `app:v1:…` 映射到同一租户，不能用原作者摘要替代。首次确认恢复按保存的原件计量，预览和重复确认不重复计量。显式映射未列出者拒绝，省略时每个主体单独隔离。跨实例必须使用同一映射、模型、计价和时钟，变更前停流排空，复核旧授权后才可重新启用。旧版本缺少扫描证明时先用本人会话逐版重扫。不提供待扫原件下载。私库上传用已有扫描队列，扫描引擎需有有效本地特征库。示例内存库中的合成 scanner 不能用于真实服务。
- model 对象也是 examples/model.ts 的输入。提供 executable（llama-completion 绝对路径）、executableSha256、modelPath（本地 ChatML GGUF）、modelSha256、modelName、quantization、contextSize、maxTokens、threads 和 seed。一个可复核组合使用 llama.cpp b13735 与 Qwen2.5-0.5B-Instruct Q4_K_M、上下文 2048、生成 64、双线程、请求种子 1、贪心解码。完整输入不超过 1850 UTF-8 字节。引擎可能自报不同种子，应以逐步记录为准，冲突或缺失表示未确认。计划只可选择 match、all、refuse。拒绝、截断、格式或执行错误不自动重试。材料一律按数据处理。
- embedding 对象也是 examples/semantic.ts 的输入。Nomic Embed Text v1.5 用 llama-server 与本地 GGUF，提供与 model 相同的四个文件和摘要字段、contextSize、threads、threshold。查询和文档各加一次对应的 search_query 或 search_document 前缀、冒号和空格，再分词并提交令牌 ID。使用平均池化、768 维及 L2 归一化。拒绝预加前缀。每次检索只向新建的回环进程提交当前获准内容，不接收网络地址。
- 中文编码器用 encoder=bert，executable 改为 Python，modelPath 指向 BGE small zh v1.5 的 safetensors。再给 tokenizerPath、configPath、tokenizerSha256、configSha256、packages（隔离依赖目录）、packagesDigest（由管理员核验的包集清单 SHA-256）。可用 Python 3.12、Transformers 4.52.4、torch 2.7.1 CPU、safetensors 0.5.3、tokenizers 0.21.4。只加载 BertModel，不调用远程代码。查询使用官方检索指令，文档无前缀，最长 512 令牌，超长拒绝，CLS 取 512 维再做 L2 归一化。
- 两种编码器分别配置余弦阈值 threshold，示例值 0.65 仅供合成校准。纯向量第一名低于阈值或领先不超过 1e-8 时返回空集。混合检索取关键词、显式概念扩展和过线相似度的最大值。术语索引与不可变版本一同写入，向量每次按授权重新计算，每批至多 63 项加一个查询。索引标识覆盖来源、版本、模型和编码配置。无共享明文向量缓存。禁用编码器时 hybrid 会标明退回关键词，已配置引擎故障会报错。重建使用 source.rebuild，先核对版本和扫描状态，再验证不相关查询返回空。回滚要显式锁定旧版，不允许自动选择最新版本。
- limits 可选示例为 `{"windowMs":60000,"maxOperations":10,"maxWriteBytes":1048576,"budget":1000,"inputRate":1,"outputRate":1,"maxConcurrent":2,"globalConcurrent":4}`。按租户统计成功保存的原件和上下文、执行准入、向量查询，写入字节按持久化输入的 UTF-8 紧凑 JSON 计算，不含审计、数据库开销。授权撤销、取消及状态查询不受消费额度阻挡。每模型步骤按输入、输出分别乘相应整数千令牌费率后向上取整。两步均按完整上下文和输出上限预留。嵌入按输入条数分别预留完整上下文，同次批量返回的总令牌一次结算。仅为测试单位，不代表货币。未知费率或上界拒绝，实际用量缺失、取消、超时或孤立按全额占用。全局准入锁串行核对租户额度和并发，已结算按完成窗口记账，在途跨窗口保留。满额直接拒绝，不排队或自动重试。租户上限低于全局并发可防单租户占满，不承诺严格轮转。
- 运行前生成一次 operation，保留本地回执。连接中断时先核对原计划槽、操作号及账目，相同身份、参数和操作号才能复用已结算结果。在途请求可以 bundle.cancel，跨进程定期复核。无结果的计划槽保留在分母。隔离故障实例并确认实际工作停止后由管理员在同库调用 src/context/operations.ts 的 recover(pool)。只处理已过期的未结算项，保留全额，另开新计划复测。不要删除租约或补写成功事件。

### 演练与恢复

仅限临时隔离环境，运行以下命令。service 用协议替身测服务开销，model 为实际离线推理，两者分开记录。压力模式接到拒绝后立即发新的业务操作，禁止将其当成同一次重试。每进程单请求，预热不等于模型常驻。检查每档的接纳、拒绝、完成、总耗时、服务耗时、准入、错误和资源。参数依次为类型、配置文件、每档秒数、轮数、路径。all 包括原件、直接、低负载独占和混合。pressure 输出合成操作摘要，核对账目和运行轨迹，验证退载恢复。

```sh
node examples/faults.ts
node examples/faults.ts model.json
node examples/load.ts service - 60 2 all
node examples/load.ts model model.json 60 2 all
node examples/pressure.ts model.json continuous 60
node examples/pressure.ts model.json paced 60
node examples/pressure.ts model.json burst 60
node examples/recovery.ts
```

缺省两台本地服务共享一个临时 SQLite 实例。真库使用前述隔离 PG16 夹具，在 openskill_test 另建空 schema，名称为 openskill_ 加 20 位随机小写十六进制。应用同版建表及权限脚本后，设置 PGHOST 为本机套接字绝对目录、PGDATABASE 为 openskill_test、OPENSKILL_TEST_ROLE_PREFIX 为 fixture_ 加 16 位随机小写十六进制、OPENSKILL_TEST_SCHEMA 为本轮空 schema。两个连接池分别以该前缀的 _api 独立受限登录连接，每池最多四连接。每次使用新 schema 并于演练后清理。正式服务不使用示例身份和扫描替身。

预算到 80% 提醒，用尽拒绝新增消耗。每五秒探测就绪，连续三次失败告警。每分钟至少二十次请求且失败率不低于 5%，连续两个窗口告警。仅向本地受控接收器输出事件类别和时间。普通告警在连续三个健康窗口并人工核账后解除。发现越权、泄露、无证得分、超额或重复扣费，立即阻断受影响租户，可信检测端调用 isolate(pool, tenant, code, options)，使用 privacy、unauthorized、invalid_score、usage_violation 或 duplicate_charge。检查 context_guard 和交付记录，禁止自动解封。外部效果及隐私事故须由独立检查端告知服务。日志不得保留原始凭据、输入、向量、令牌或回答。

升级前和写入期间保留一致快照及独立连续事务日志，另存已确认撤权和计费流水、提交水位、配置、角色、扫描证明、包和模型指纹。只在另一隔离库恢复并重放到确认水位，先核摘要、外键、权限、表行数、计划槽和预留，再验证就绪、原件及直接入口正反例。演练目标为普通数据丢失不超过五分钟，已确认授权撤销和账务零丢失，三十分钟内恢复。recovery 示例验证本地进程崩溃、独立日志、快照和另库恢复，不代替跨主机日志演练。缺件、旧权限、未对账均保持关闭。回切时先停流并封存增量，验证旧服务可读扩展库，只开放已验证的旧接口，禁用不能执行新门禁的入口。保留新表及原日志，清除客户端缓存并重新授权。不得直接覆盖现库。逻辑删除后历史仍保留，受控彻底停用须先撤版、撤权并处理备份保留期，已导出明文不可召回。
