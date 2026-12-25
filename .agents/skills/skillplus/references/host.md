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
