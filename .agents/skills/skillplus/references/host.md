# SkillPlus 受信应用入口 v1

普通 Agent 只运行同包的 TypeScript 命令。受信应用将完整技能目录以只读方式装入受控的 Python 导入目录，导入 skillplus.scripts.host_v1 并检查 API_VERSION 等于 1。服务端依赖 Python 3.11+、httpx、cryptography、FastAPI、Pydantic 2，由宿主锁定并审核。技能无安装钩子，不从网络安装依赖。

- Catalog 通过 channel 参数选择渠道，默认 public，提供 catalog、resolve、download 和 replay 操作。宿主核对冻结的版本、文件摘要和材料条件。
- Signer 根据应用已核实的身份和有效期在进程内签发短期票据。只在受信进程读取 OPENSKILL_SIGNING_KEY。不要将私钥或票据放进命令行、会话、日志、个人授权目录或技能包。
- Client 支持 login、grants、bind、task 和 delivery。传入宿主异常构造器 error(status_code) 和 account_required(login_url)。交付按 binding、fetch、confirm 顺序，在确认前复核当前身份、题面与摘要。拒绝、超时和回执不一致时不得交付或自动重试。禁止通用代理和备用直连。
- 同一发布版本完整分发两个入口。受信入口不改变个人 Agent 的安装、账号权限、默认渠道或运行依赖。接口不兼容时新增版本并联验。

### 受信数据接口 v1

Python 入口为 host_v1.py。用 Client.manage(payload, token) 或专用 async with client.data_session() as session 复用 TLS 传输，由 DataManager(app=app, channel=channel, client=session, sign=signer) 包装。每次重新签发 member_task 的 submit 票据，约束完整请求摘要，禁止共享个人会话。REST POST /v1/data/manage 与 /v1/tasks 的 data.manage.v1 兼容。MCP 的 data.query 只向已核验宿主展示，接受 query、inspect，拒绝写和可交付凭据。宿主注入签名，模型只使用经过校验的引用。业务服务端在转出参数前须按当前用途筛选。

query 传 question，可带 dataset 的 binding_id、scope、task_id 或 document 的 doc、epoch。create、update 要先确认标题及正文摘要。update 再带 doc、epoch、base_sha。grant、revoke 指定 doc、epoch、reader。冲突后复查，不改操作号重传不同内容。engine 和 version 标识回执，clarify 表示需要澄清。个人作者操作由安装目录外的可信发行摘要 archive_sha256 校验后复用既有 CLI。终态拒绝会停止，不转向其他服务。

同一主体可调用 query_many，最多 32 项 inspect 或单库统计，按序返回独立结果或 error 状态，拒绝夹带写入。对比查询提供 datasets 数组和明确统计条件，以发布者、原库、稳定 UID 去重，另列差异数。联合查询同时指定 document、dataset，用中文分号分开文档问题和统计条件。各来源分开核权，模型不会收到统计输入。没有证据时保留 no_evidence，禁止补写结论。

文档恢复使用 rollback，提交 doc、epoch、base_sha、target_sha 和完整操作的核对摘要。只接受本人的历史版本，恢复时清除旧读者。演示操作以 artifact 为 action，op 为 stage、promote、describe、play、source、chunk、grant、revoke、withdraw 或 rollback。所有变更先用 data-intent 核对命令摘要。读者用 read_artifact 校验同一 doc、epoch、sha 的所有片段，播放缺省只取得 scene-v1 帧。独立申请 source 权限才能读取源码。不要执行源码或把票据传给模型。仅支持预审登记过的隔离演示包。

写操作首次签名前由宿主保存 operation。等待处理、断线重试均复用原号与原请求。create 的 reviewed 使用标题与内容摘要。update、rollback、grant、revoke 及制品变更使用完整命令摘要。题库增量上传使用文件原始字节摘要。任何收件人、用途、版本、代次或基线改动均须重新确认。

用 DataManager.query_tool(command) 通过 MCP 调用只读工具，client 参数使用 Client 实例。JSON-RPC 响应须匹配本次请求号及操作，签名只放在传输层。批读使用数据接口，不能将播放凭据、作者操作、支付或审批送入 MCP。

## 资源交付版本

Python 宿主在 delivery 中显式传 resource_version=2，使用 /v2/resources/authorize、read 和 receipt。不限期的公开数据用 expires_at 为 null 表示，限时数据在首次有效交付确认前尚无截止时间。鉴权以每次服务响应为准。试卷仍用 v1。默认 v1 保留旧版回执的数字时间字段以兼容既有宿主，该字段不能用来判断仓库是否启用七天限制。禁止失败后自动切换版本。

个人会话使用 DataManager.execute("share", resource="skill", target=版本编号, reviewed=清单摘要, visibility="private")。仅 private 支持额外传入 member，邀请范围覆盖整个仓库。public 使用已配置的渠道和应用提审。收到 pending 后需等待独立审核。

分享时可传 dry_run=True 只预检。资源为 skill 且操作为 pack 时可传 examples_file、examples_digest 和 example_id 选用一条 SkillHub 示例，可选 example_locale，详见 share.md。


## 会话私存 v1

宿主经用户发起的提炼操作，用 receive_creator 校验宿主提供的冻结工具目录和全部文件，宿主在自己的受信运行时执行工具。把审核过的摘要交给 pack_session 复用本地 pack。不要提供原文、身份、私有文件或题目。仅允许 session- 加 32 位十六进制标识，使用三段版本号。
服务端在 trust.sessionWriters 单独登记应用，默认关闭。store_session 用 60 秒内的 session_private 专票绑定整个请求摘要，向 POST /v1/app/private-sessions 投递。必须有有效账号关联，不能代读、提审或共享。用同一包重试并核对回执，仅 clean 可视为扫描通过。公开分享仍须另行授权。

### 资源目录 v1

下载后先验证包及清单。在配置好签名与关联账号的受信宿主中调用 `await manager.skill_resources(manifest, "bank")` 和 `await manager.skill_resources(manifest, "scene")`，只使用清单里的 skill_id、version 和 package_digest。按 offset 和 limit 分页。目录经 MCP data.query 读取，返回空页时先核实授权及版本，禁止改用同名课程。演示按下文方法播放。

Codex、OpenCode 等受信宿主使用已签名的 SkillPlus DataManager，调用 `await manager.execute("library", kind="bank", query="", offset=0, limit=20)`。演示使用 `kind="scene"`。结果只包含当前关联账号可见的版本，最多每页 20 项。按技能标识、名称、数据库名搜索。每次切换账号、版本、授权后重新查，勿持久缓存。题库需按具体任务重新绑定并按授权读取。演示用 `await manager.read_artifact(doc, epoch, sha)` 取声明帧，勿执行归档源码。目录不会扩大授权。

演示审核登记可由受信宿主调用 `await manager.execute("artifact_identity")` 查询本人本代演示标识。此标识不是授权，不接受查询其他账号。审核条目可用 skill 固定技能标识、版本与包摘要。播放和分段读取均复核审核、权限与技能版本。

资源管理 v1 由独立配置的 trust.workspaceWriters 应用调用 host_v1.workspace(client, signer, command)。仅本人关联的账号可管理私有内容。kind 取 bank 或 scene。action 为 list 时传 offset，read 时传 id、base，save 时增加 revision 和 resource，新建的 id 与 revision 为同一个 UUIDv4 且 base 为空值。archive 和 restore 不传 resource。编辑需提交当前版本 base，每次修改使用新 UUIDv4，超时复用原命令。resource 由 name 和 items 组成，题目含 stem、answer、explanation，演示步骤含 label、x、y、ms。扫描通过才可读，正式发布和执行还需另审。

## 私有上下文接口

Python 宿主使用 `await manager.execute("context", resource="skill", target=absolute_path, reviewed=sha256_hex)`。沿用已校验安装、HTTPS 服务源与个人 profile。宿主从用户选择构造本地 JSON，请求摘要为文件原始字节的 SHA-256。下例引用已有来源，owner 用登录账号的公开主体摘要替换。

```json
{"name":"publish","args":{"owner":"<principal>","skill":"capacity","goal":"预约剩余名额","version":"revised","prompt":"","document":{"id":"guide","version":"a","section":"limit"},"snapshot":{"id":"sessions","version":"a"}}}
```

publish 通常依次调用两次 source.get 和一次 bundle.upload。普通文本条款可以是字符串或仅含 text 的对象。用 mode=text 指定文本模式，prompt 原样保留，省略或为空时按 goal 生成指令。结构化规则默认使用数值模式，也可显式指定 mode=decision。以 JSON 对象或数组形式开始的提示词只按结构化格式解析，解析失败停止。清单标明格式、指令、所选文档条款及表快照的版本和摘要。

已有个人单文件技能必须等待扫描通过。用 attach 代替 publish，指定上例中的字段，去掉 prompt，将 skill 和 version 设为本人已上传的精确版本。此命令依次执行 skill.lookup 和 bundle.attach。已有原件回执也可将 skill.lookup 的完整返回放到 publish 的 original 中。只有本人能接入、下载和执行这种包，不能转授。服务在每次受控读取时复核原件版本、隔离状态和原始 UTF-8 字节摘要。旧目录保持不变。其余名称直接对应 /mcp 中的同名个人工具。访问凭证只走授权头。服务缺少工具时返回 unsupported_operation，停止执行。

| 名称 | args 字段 |
|---|---|
| source.put | kind 取 document 或 snapshot，id、version、content。文档示例为 `{"limit":{"text":"扣除已约名额","parameter":"seats","formula":["$capacity","$booked","-"]}}`。快照示例为 `{"keys":["course"],"rows":[{"course":"art","capacity":20,"booked":9}]}` |
| source.patch | kind、id、base 为旧版本、version 为新版本、changes 含 upsert 或 remove。文档按条款名，快照按完整键合并，重复相同键和值仅写一次。可另给 concepts |
| source.project | kind=snapshot、id、base、version、member、rows 为完整键对象数组、fields 含全部主键。锁定该成员在该表可读的唯一版本，必须另授 read 和 bulk |
| source.search | kind、id、version、query，另可给 owner、limit、mode、expand、operation。mode 取 keyword、hybrid 或 semantic。expand 是布尔值，默认仅 hybrid 启用，纯向量禁用。concepts 在导入时按同义词组数组指定。向量不可用时 hybrid 返回实际模式与原因，显式 semantic 请求失败 |
| source.status / source.rescan / source.rebuild | kind、id、version。确认 scan 为 clean 后再消费。重建从同版原件重新扫描并同步索引 |
| bundle.status / bundle.rescan | pin。仅所有者可检查或重扫 |
| bundle.cancel / bundle.metrics | 前者提供运行前指定的 operation，后者传空对象。运行和向量检索共用账户操作号，同一请求不可改参重发 |
| source.get | kind、id、version，可指定 owner，文档还需 section |
| skill.lookup | owner、skill、version，仅返回本人精确版本的 id、version、manifest_digest、sha256 |
| bundle.attach | owner、skill、version、goal、original、document、snapshot，原件由服务端读取 |
| source.manage | kind、id、version、action，可选 grant、bind、unbind、delete、revoke。grant 还需 member 和 rights 数组，文档授 read，快照整包另需 bulk。delete 需 confirmHistory 为 true |
| bundle.search | goal 精确匹配，可加 owner、skill、version。只有 search 权限时仅返回坐标 |
| bundle.fetch | pin 为搜索返回的完整对象。需 download 及两源的 read，共享快照另需 bulk |
| bundle.run | pin、input、allow。例 `{"course":"art","seats":9}` 与 `["document.read","snapshot.query"]`。需额外 run。可指定 operation 和 timeoutMs，默认 30000，不自动重试 |
| bundle.manage | pin、action。grant 还需 member 及 rights，分别支持 search、download、run、evaluate、report。revoke 撤版 |
| bundle.plan | 两个 pins、cases 数组、attempts、allow，可加 timeoutMs。每题含 caseId、question、input。需 evaluate、report、download、run。执行时在 bundle.run 加 planId、从零开始的 slot，按尝试、题目、版本顺序排列，每个位置仅可执行一次 |
| bundle.report | 本人 runId 或 planId 二选一。须仍有 report、download 与来源权限，评测记录另需 evaluate |

openskill.decision/2 用于有界的正整数需求与数值上限比较。公式用逆波兰表示法，最多 64 项，允许安全整数、以 $ 开头的数值列和 +、-、*、min、max。按 keys 精确匹配唯一一行，缺行返回 unknown，参数不合规返回 invalid 且不读表。使用 scripts/bundles.ts 的 instruction 生成自定义公式指令。运行器按公式计算，描述文字不改变计算结果。

openskill.text/2 需明确允许 ["document.read","snapshot.read"]。input 可为空对象，计划中的 question 作为问题。服务将原指令、目标、来源、问题、输入和所选材料交给配置的离线文本宿主，记录两次授权读取和一次 host.complete 摘要。返回 output.text 与 references。host_unavailable 或 host_unsupported 表示未执行，host_error 表示宿主失败，不自动改用其他解释器。不同格式不能混入一个双版计划。两种格式均按递归排序对象键后的紧凑 UTF-8 JSON 计算 SHA-256，数组顺序不变，提示词按 JSON 字符串计算。锁定清单中的 document 摘要覆盖选定条款，snapshot 摘要覆盖整份表。验证失败应停止。

模型宿主在 document.read 与 snapshot.read 间增加 model.plan。match 要求完整主键，all 使用获准投影，refuse 立即结束。结果引用包含快照版本和行摘要。故障返回 error，区分 cancelled、timeout、model_refused、invalid_action、model_truncated。参数 requested、reported、confirmed 分别是请求值、引擎报告和两者相符的值。缺报或不符记为 null。usage 未知时查 reserved 与 charged，不当作零用量。

成员权限与登录 scope 取交集。文档和包使用 library:read 或 library:write，快照使用 dataset:read 或 dataset:write。仅所有者能写。授权读取文档覆盖该文档版本全部条款，需要条款级隔离时请分别导入。解绑阻止新打包，删除为逻辑删除，历史版本和已生成包仍可受控读取，撤版或撤权会在下次访问时阻断。明文导出不可追回。
