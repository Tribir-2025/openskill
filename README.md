# OpenSkill

**为 AI Agent 提供技能目录、版本发布和受控数据访问。** 使用 SkillPlus 在本地查找、下载和管理技能，或部署 OpenSkill 服务，为多个应用提供共享目录、作者工作区和审核流程。

[最新发行版](https://github.com/Tribir-2025/openskill/releases/latest) · [SkillPlus 使用指南](.agents/skills/skillplus/SKILL.md) · [API 示例](test/v1.json) · [MIT 许可证](LICENSE)

## 在 Agent 中使用 SkillPlus

SkillPlus 是一个标准 Agent Skill，可在支持 `SKILL.md` 的宿主中使用。个人命令使用 Node.js 26 内置模块，可独立运行。

1. 下载同一版本的 [skillplus.zip](https://github.com/Tribir-2025/openskill/releases/latest/download/skillplus.zip) 和 [skillplus.zip.sha256](https://github.com/Tribir-2025/openskill/releases/latest/download/skillplus.zip.sha256)。核实来源和摘要，并按宿主要求扫描文件。
2. 在受信项目根目录运行下列命令。已有同名目录时先保留原件并核对版本。
3. 重新加载 OpenCode 或 Codex，在技能列表中确认出现 `skillplus`。

```sh
sha256sum -c skillplus.zip.sha256
mkdir -p .agents/skills
unzip -n skillplus.zip -d .agents/skills
node .agents/skills/skillplus/scripts/skillplus.ts list --root "$PWD/.agents/skills"
```

离线命令可以列出本地技能。连接目录时，将示例地址换成你信任的 OpenSkill HTTPS 服务源。

```sh
cd .agents/skills/skillplus
node scripts/skillplus.ts search math --origin https://catalog.example.org
node scripts/skillplus.ts show teacher.math --origin https://catalog.example.org
node scripts/skillplus.ts download teacher.math --origin https://catalog.example.org
```

`download` 返回技能正文和本次审核标识。检查来源、发布者、内容及权限后，再按[安装与更新指南](.agents/skills/skillplus/SKILL.md)操作。安装技能不会自动获取关联数据库的访问权。受信应用使用同包的 [Python 宿主接口](.agents/skills/skillplus/references/host.md)，个人命令无需应用密钥。

### 向已有库补题

用 `data-mine` 和 `data-reuse` 核对作者及原版本。离线打包加 `--base-file`，用 `data-append` 上传已核对的增量。网络中断后以原参数续传，全部分片核齐后只产生一个待扫描版本。原课程继续使用已批准的版本。详见[补题、取消与恢复](.agents/skills/skillplus/references/share.md#向已有库补充数据)。

## 服务能力

| 使用场景 | 服务提供的能力 |
| --- | --- |
| 发现技能 | 按渠道、应用和用途浏览目录，定位版本并校验下载摘要 |
| 发布作品 | 保存私有草稿，独立提审技能与数据集，扫描、审核、发布和撤回 |
| 代办原库 | 按[受信审批](OPERATIONS.md#为已托管原库登记应用作者)核对限定题库，管理员可用 SkillPlus 恢复原件和追加私有版本 |
| 访问数据 | 将授权绑定到指定身份、任务、版本和范围，读取时重新核验 |
| 异步任务 | 提交任务、查询进度、取消执行和核对交付回执 |
| 接入 Agent | 使用 REST 或 MCP 查询目录、获取技能并调用已授权的操作 |

## 自托管 OpenSkill

服务端使用 Node.js 26、TypeScript、Fastify 和 PostgreSQL 16。下载发行版中的源代码或克隆仓库，准备 pnpm 与 PostgreSQL 客户端。SkillPlus ZIP 只包含客户端。

### 1. 安装依赖

```sh
pnpm install --frozen-lockfile --ignore-scripts
node --test
```

依赖版本和复核信息见 [DEPENDENCIES.md](DEPENDENCIES.md)。

### 2. 初始化数据库

为服务准备独立空库、建表账号和低权限运行账号 `openskill_runtime`。确认 psql 连接到目标空库并以建表账号执行以下命令。

```sh
psql -X -v ON_ERROR_STOP=1 --single-transaction -f src/schema.sql
psql -X -v ON_ERROR_STOP=1 -v os_schema=public -v os_runtime=openskill_runtime -f src/runtime-grants.sql
```

已有数据库请先备份并核对[版本升级步骤](OPERATIONS.md)。服务启动时不会自动建表、升级或导入示例数据。

### 3. 配置与启动

在 [application.json](application.json) 配置数据库、服务监听地址和信任公钥。通过密钥管理系统向进程注入 `OPENSKILL_DB_PASSWORD`。默认验证数据库 TLS 证书。

```sh
node src/server.ts
```

默认监听 `127.0.0.1:8780`。在另一个终端检查服务，浏览器打开本机首页即可查看市场。

```sh
curl -fsS http://127.0.0.1:8780/health
curl -fsS http://127.0.0.1:8780/ready
curl -fsS 'http://127.0.0.1:8780/v1/catalog?channel=public&app=web&purpose=learn'
```

新库的目录为空是正常现象。技能通过审核并发布到匹配的渠道后才会出现。对外提供服务前配置 HTTPS 网关、身份服务、应用公钥与扫描服务，按[运维指南](OPERATIONS.md)完成预检。

## 接口与示例

| 入口 | 用途 |
| --- | --- |
| `GET /v1/catalog` | 按范围分页查询，后续请求带上 `next_cursor` 返回的游标 |
| `GET /v1/skills/:skill_id` | 核对当前版本、材料要求和数据集引用 |
| `GET /v1/skills/:skill_id/:version/package` | 带 `package_digest` 下载指定版本的原始正文 |
| `POST /mcp` | 发现并调用 MCP 工具 |

接入示例见 [v1 请求与响应](test/v1.json)。MCP 客户端依次发送 `initialize`、`notifications/initialized` 和 `tools/list`，后续请求携带 `MCP-Protocol-Version: 2025-06-18`。调用受限资源前，宿主必须取得当前用户的有效授权。

## 贡献与发布

问题反馈请附最小复现、运行环境和脱敏日志。请勿上传令牌、私有数据集或用户会话。

从仓库根目录运行 `node package-skillplus.ts` 生成可独立安装的 ZIP 和 SHA-256。打包需要 Git 2.43+，只读取已提交的技能文件。核对两份产物并一同提交。合入 `main` 后运行 `node package-skillplus.ts --release` 验证发布分支与包内容，再将两份文件附加到同一版本的 GitHub Release。

项目采用 [MIT 许可证](LICENSE)。

## 接入独立应用

在部署目录的 application.json 配置 integration.channel 和 integration.proofIssuer，后者只允许指定的可信应用提交学习证明。按批准的目录标识在 integration.publishers 配置发布者。未配置的预留条目不允许发布。升级时先核对渠道、签发方和作者映射，再切换服务。请勿将实际部署配置提交到仓库。

Python 宿主通过 Catalog 的 channel 参数选择渠道。SkillPlus 借用工具时只接受 config.json 中指定的发布者，默认使用 OpenSkill。可用只读挂载提供本地设置。

受信应用可用 SkillPlus 的 `Signer.sign` 在 `app_session` 票据内声明 `association: "application-v1"`，通过 `Client.login` 核对本次应用身份。确认时回执包含同名字段。按应用和稳定主体自动关联，无需注册独立账号。`linked` 仍仅代表独立账号已绑定。已有绑定失效、解绑或代次不符时不能自动恢复。应用身份不授予私有读写、发布、审批或购买权限。

需要展示题库时，签名查询和续页使用 `access: "application-v2"`。沿用原验权，额外返回 `bank_name`（优先采用当前库版本的已审名称，未命名时用技能名与清单内题库序号，多范围再标注范围序号）和 `question_count`（仅本次授权范围题数）。两字段只用于展示，不随绑定提交，不交付原题。旧模式回包不变。SkillPlus Python 宿主透传原签名请求，个人 CLI 不使用该应用选库接口，无需更换客户端包。

在服务端部署配置 `application.json` 的 `integration.datasetNames` 下按库号和数据版本维护名称，例如 `{"example-bank":{"v1":"分数比较和加法"}}`。仅填写可向该库获授权用户公开的单行名称，长度不超过 128。重启后签名选库和已授权技能资源目录使用相同的名称。名称不影响数据摘要、发布清单、授权或原题。新版本须独立核对，部署专属信息不提交到公开仓库。

通过 `Client.grants` 在原查询及其签名摘要中包含 `access: "application-v1"`，续页保持同一模式。除本人的任务授权外，服务按应用、渠道、用途及当前获审版本返回已冻结的公开免费章节。仅这类条目有 `public_free: true`，只用于预选，提交时移除。范围受限、私有、收费或启用七天模式的库仍需独立授权。绑定和交付重新核对。旧调用参数、个人 CLI 以及公开目录行为不变。请先升级服务再启用新请求。

开发与发布检查需要 Python 3.11+ 的标准库。每次推送和拉取请求都会运行 `node package-skillplus.ts --check`。检查对照已提交的技能源码、ZIP 和 SHA-256，验证客户端与服务端的目录、下载、宿主路径和绑定契约。发布时 `--release` 还会确认当前提交是远端 main。两个检查均只读。接口变更需同时完成整套测试和真实宿主联验。

## 仓库权限

仓库可见性与数据期限独立。private 只对所有者和团队成员可见，公开目录不收录。public 可公开检索，公开数据默认 open，无需额外授权。仅所有者主动对指定库启用 after_7_days 时，首次有效交付满 7 天后才要求授权。既有受限渠道、章节和付费协议仍单独执行。操作见 [SkillPlus 仓库设置](.agents/skills/skillplus/references/share.md#仓库和数据访问)。

版本分享命令可加 `--dry-run` 核对影响范围。离线打包可以按语言和编号选取 SkillHub 示例，见[操作说明](.agents/skills/skillplus/references/share.md#预检与-skillhub-示例)。
