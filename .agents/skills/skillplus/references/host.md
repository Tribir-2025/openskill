# SkillPlus 受信应用入口 v1

普通 Agent 只运行同包的 TypeScript 命令。受信应用将完整技能目录以只读方式装入受控的 Python 导入目录，导入 skillplus.scripts.host_v1 并检查 API_VERSION 等于 1。服务端依赖 Python 3.11+、httpx、cryptography、FastAPI、Pydantic 2，由宿主锁定并审核。技能无安装钩子，不从网络安装依赖。

- Catalog 通过 channel 参数选择渠道，默认 public，提供 catalog、resolve、download 和 replay 操作。宿主核对冻结的版本、文件摘要和材料条件。
- Signer 根据应用已核实的身份和有效期在进程内签发短期票据。只在受信进程读取 OPENSKILL_SIGNING_KEY。不要将私钥或票据放进命令行、会话、日志、个人授权目录或技能包。
- Client 支持 login、grants、bind、task 和 delivery。传入宿主异常构造器 error(status_code) 和 account_required(login_url)。交付按 binding、fetch、confirm 顺序，在确认前复核当前身份、题面与摘要。拒绝、超时和回执不一致时不得交付或自动重试。禁止通用代理和备用直连。
- 同一发布版本完整分发两个入口。受信入口不改变个人 Agent 的安装、账号权限、默认渠道或运行依赖。接口不兼容时新增版本并联验。
