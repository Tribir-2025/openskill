# 本地会话整理稿

只选择用户同意复用的内容。示例中的发布者需替换为本人账号标识或已登记名称，数据作者为本人登录账号标识。游客只在本地使用，可先填本地作者名。登录后请重新核对作者、打包和摘要。

```json
{
  "source": "session",
  "skill_id": "fraction-tutor",
  "version": "1.0.0",
  "name": "比较分数",
  "category": "business",
  "publisher": "本地作者",
  "description": "当用户要比较两个分数时解释通分步骤",
  "materials": "必须提供两个分数。",
  "steps": ["找出两个分母的公倍数", "通分后比较两个分子"],
  "database_notes": "有授权时从分数章节选例题，无库时使用给出的分数。",
  "output": "展示通分过程和比较结果。",
  "example": "二分之一大于三分之一，因为六分之三大于六分之二。",
  "recovery": "分母为零时请用户更正。",
  "data": {
    "database_id": "my-fractions",
    "data_version": "1",
    "records": [{"scope": "分数", "content": "比较五分之一和七分之一的大小。"}]
  }
}
```

- source 支持 session（会话）、manual（手工）和 import（导入）。名称与材料约束随版本冻结。materials 以“必须提供”“可选上传”“无需上传”开头。后两者要另填 sources 字符串数组，并说明缺少来源的影响。
- data 可省略。使用登记名称时在顶层另填 author 指定本人账号标识。普通记录仅含 scope、content 和可选的 uid，缺省按库标识、范围和内容生成编号。普通记录不会自动转换成可判分题。普通记录也要检查编号、范围和正文，移除答案标注、解析、占位文字和本机路径。

## 可选的自包含选择题

一条记录代表一道完整题。沿用已获准的题源和权威答案，只把可在答题前交付的完整题干放入 content。保留原有稳定 uid，缺省按库标识、原件摘要和原题定位生成。locator 要能精确区分同一份原件内的不同题目。普通记录和选择题可以混合。选择题记录还须有 question 对象，严格按以下字段填写。

| 字段 | 要求 |
| --- | --- |
| format、type、difficulty | 格式是 choice-v1。单选用 single_choice，多选用 multiple_choice。难度按依据填 easy、medium 或 hard。 |
| topic_path | 从学科到具体知识点的字符串数组，2 至 12 级。 |
| options | 保留 2 至 26 个选项及原始顺序。每项只有 id 和 text，编号从 A 连续递增，正文非空且不重复。 |
| correct_ids | 权威答案编号数组。单选恰好一个，多选至少两个不同编号，全部指向现有选项。 |
| origin_sha256、locator、authority_digest | 分别为原件的 SHA-256、物理页与原题号等定位、权威答案依据的 SHA-256。摘要使用 64 位小写十六进制。不得填本机路径、私人链接或凭据。 |

已有核验过的原解析和独立详解时，可在 question 中成对填写 explanation 和 answer_explanation。前者保留原文，后者仅含 status（ready）、version（数字 1）、original_answer（单选为选项号、英文句点、一个空格和选项全文，多选按原顺序拼接选项号）、original_explanation（与原文一致）及 markdown（独立详解）。两者仅保存到私库，不能出现在题面和技能正文中。缺少任一项时不要伪造完整状态。无解析的旧格式仍按原规则处理。

不要推断题型、答案或来源，不生成解析，不拆分题组。原件不完整、缺解题条件或答案存在冲突时，先把整题留在本机待补充。题号、范围、知识点路径、题干和选项不得暗示答案或包含解析。打包只核对结构和显式风险，正文质量、答案依据及传播权仍须独立复核。作者不能随题提交审核结论。

## 管理员代办

代办限于私有版本。先确认作者授权内容及账号。目标使用作者在同一站点的 `account.id`，即 64 位小写十六进制主体标识。昵称、外部账号名、登录编号和管理员自己的标识都不能代替。操作人使用自己的个人会话。受信应用及 Python 宿主不会取得代办权限。

1. 在本人的可信终端执行 `node scripts/skillplus.ts login --origin "$origin" --admin --datasets`。只处理技能可省略 `--datasets`。完成多因素验证后，使用 `account --origin "$origin" --profile "$profile"` 核对 `role=admin`、`authoring:delegate` 及所需读写权限。授权最长五分钟，过期后重新登录。
2. 以下远端操作逐条附加 `--origin "$origin" --profile "$profile" --owner "$owner"`。先用 `mine`、`reuse 私有版本编号` 核对目标版本。上传时填写目标作者标识或其登记的发布者名称。更新沿用技能标识，另取新版本号。核对本机整理稿、正文及清单后，用 `save 草稿绝对路径 --reviewed 文件摘要` 保存，并回读版本。
3. 题库另用 `data-mine`、`data-reuse 私有版本编号` 核对基线，数据的 author 必须等于目标主体。只在新建库时用 `data-save`，已有库按下节核对增量后使用 `data-append`。重试和 `data-cancel` 使用原经办人、目标、基线和增量。不能代选历史基线或清除他人分片。
4. 仅上述八个私库命令接受目标参数，不传参数表示操作本人。代办会记录目标、经办人、时间、操作和版本编号。由作者核对扫描结果并自行提审。经办人不能审核该版本。

### 受信历史题库

仅限部署方核准的原作者和指定题库。作者无需登录。管理员在本人终端完成上文的多因素登录，核对 `authoring:delegate` 和 `dataset:read`，确认恢复、追加及取消另需 `dataset:write`。每次带上同站 `--origin "$origin" --profile "$profile" --archive "$grant"`。批准编号为 64 位小写十六进制，不能用作作者标识，不能与 `--owner` 同用。命令行不填昵称、账号或凭据。

1. 先用 `data-mine` 查原私库。已有版本时先回读并核对当前基线。缺少原私库时运行 `data-restore` 预览。按审批记录逐项核对原作者 `author`、库号、版本、来源摘要和记录数，保存本次 `review_digest`。预览不写私库。
   原署名档案的预览与单版回读会分别提供版本凭据，客户端逐次核对批准编号、库号、版本、原署名、来源摘要和记录数。追加或取消仍须先读取并核验对应原件，不得仅凭署名操作。账号摘要模式沿用原有回执。
   原署名恢复的预览和确认都要用支持回执协商的 SkillPlus。旧端可能只提示核对批准范围。遇到回执错误先停止，核对目标库和保存记录，勿重复确认。升级后确认目标版本仍缺失时再重新预览。

2. 取得恢复授权后，用相同参数执行 `data-restore --reviewed 预览摘要`。核对 `saved` 的版本编号、来源摘要及扫描状态。恢复只补回原私库版本，保留原作者、托管版本和授权，不会自动提审或发布。
3. 启用租户隔离时，经办人与批准的应用主体必须同租户。用 `data-mine` 核对扫描状态，扫描通过后再用 `data-reuse 私有版本编号` 核对批准库中的版本和原件。按下节准备增量，`author` 沿用原件的 `dataset.author`。执行 `data-append` 或 `data-cancel` 时，客户端先在批准范围内回读原基线，核实作者、库号、版本及来源摘要。中断后使用同一经办人、批准编号、基线和增量重试。
4. 仅上述五个命令接受 `--archive`。不能另建库、代选基线、代提审或操作技能。遇到批准失效、原件不符或服务未支持时停止，请部署方核对，不切换到个人库或普通代办入口。

若提示原件暂不可取，请保留已有回执，用 `data-mine` 核对版本和扫描状态。仅有摘要时不能取回原件、追加或取消。即使状态为 `clean`，若仍取不到原件，也请部署方核对扫描证明，勿重复恢复或上传。

### 选择题的来源与复核依据

`choice-v1` 可在 `question` 内添加 `provenance`。旧记录可按原样保留。提供时六项必须完整，随原件计算摘要，答题前不展示复核依据。

| 字段 | 约束 |
| --- | --- |
| `version` | 整数 1 |
| `kind` | `past_exam` 为已核真题，`practice` 为练习，`unknown` 为来源待核 |
| `exam_year` | 已核真题填写 1900 至当前 UTC 年间的整数年份，其他类别填 `null` |
| `priority` | 1 到 5 的整数，数值越高越重要 |
| `difficulty_basis` | 不超过 256 个字符的可读难度依据，无首尾空白或控制字符 |
| `evidence_digest` | 本题原件、定位与复核证据的 SHA-256，64 位小写十六进制 |

保留原答与原解，逐题复核独立详解、考点和证据。不得从书名或年份推定真题，不能把待核题改标成练习。待核来源只可私存，无法进入正式托管。证据摘要不能代替独立审核。

## 向已有库补充数据

先用 `data-mine` 核对本人所有的库。只有明确的新用途才另建库。补题、上传批次、来源册、文件大小都不改变库标识。先用 `login --datasets` 取得本人读写权限。以下远程命令都要带已核对的 `--origin` 和 `--profile`，只在本人私有目录保存文件。

1. 用 `data-reuse 原私有版本编号` 取回完整 JSON，保存为 UTF-8 文件。检查 `head_id` 和来源摘要。若当前编号不同，重新取回最新版本。升级前有多个版本又没有基线时，核对原件和所有候选，由作者执行一次 `data-select 原私有版本编号 --reviewed 原来源摘要`。一旦选定，不能改选旧版本。
2. 整理稿的 `data` 继续使用原 `database_id`，填写新 `data_version`，仅提供新增的完整记录。核对稳定 UID、原卷、内容、答案及许可。同号同内容跳过，同号异内容须单独修订。不同题号不自动删并。
3. 离线执行 `pack 整理稿绝对路径 --base-file 原回执绝对路径 --root 输出目录绝对路径`。核对 `delta.json` 的原版本编号、来源摘要、增量内容和文件 SHA-256。草稿引用整库合并后的摘要，不含私有记录。
4. 经作者明确授权后执行 `data-append 增量绝对路径 --reviewed 增量文件摘要`。自动按完整记录分片。中断后使用同一文件和参数重试，只传缺片。全部校验通过才生成一个待扫描私有版本。旧版本、已发布课程及原授权保持不变。新版本须独立扫描、提审和发布，更新课程引用也须单独审核。
5. 用 `data-reuse 新私有版本编号` 核对新旧题号、数量和完整摘要。若基线已变，重新取回基线并重算差异，禁止改库重试。明确放弃暂存时，用相同文件和参数将命令改为 `data-cancel`。文件遗失时核对原回执最新的 `pending_append`，再执行 `data-discard 原私有版本编号 --reviewed 待取消操作摘要`。已保存的版本不会被取消。

已有完整增量文件也可用 `data-append`，上传普通四字段数据时须另带 `--base 原私有版本编号 --base-digest 原来源摘要`。原始整库保存上限为结构化题目 2 MiB、普通数据 256 KiB。超出时先用首批完整题目建立目标库，再向同一库追加。追加每片最多 192 KiB、192 片，完整结构化库最多 32 MiB 和 65,536 条，普通库仍为 256 KiB。单题超限请核对原文，不截断题目或删减证据。

## 核对输出

- 输出目录仅供作者检查。SKILL.md 是公开候选正文，draft.json 是含清单的私有草稿，dataset.json 是独立数据文件。只按用途分别提交，禁止将整个目录上传或分发。
- 两个版本校验函数取自 Tribir-2025 的 MIT 校验组件 0.1.0，保留 [MIT 原许可](../LICENSE)。许可允许使用、复制、修改和分发，须保留版权与许可声明，软件按原样提供，不附担保。

向原库追加前使用 data-preview 增量文件 --base-file 原库文件，输入两个已核对的本机数据清单。核对目标版本、摘要和新增、跳过、冲突数。冲突先提修订审核。没有冲突仍要核对来源、许可、范围和定价。预览没有上传或审批权限，正式追加使用现有 data-append 和原库回执。

## 分享时选择范围

`share 任务类型` 只借用整理方法。可带 --private 或 --public 表达意向，不会上传或改变目录。完成本地打包、本人确认、save 和扫描后，用返回的版本编号及清单摘要执行下列命令之一。两个参数互斥，省略时不会代选。文件上传用文件摘要，分享版本用清单摘要。

```sh
node scripts/skillplus.ts share "$id" --private --member "$principal" --reviewed "$manifest_digest" --origin "$origin" --profile "$profile"
node scripts/skillplus.ts share "$id" --public --reviewed "$manifest_digest" --origin "$origin" --profile "$profile" --channel public --app web --purpose learn
```

私有分享沿用现有团队。未邀请成员时仅本人可见。可用 --member 增加一名成员，邀请范围包括同仓库已通过检查的历史和未来版本，执行前须明确确认。重复邀请不增加人数。尚有公开申请时须先处理申请。公开分享进入指定渠道审核，pending 表示待审。批准后到公开目录复核。两种分享均不会切换已发布仓库的可见性，变更范围需单独核对 repo-get 和 repo-set。已交付的副本无法收回。数据上传和数据授权独立处理。

## 仓库和数据访问

新建仓库为 private。所有者可邀请团队成员只读使用该仓库中已通过检查的版本，包含以后通过检查的版本。公开检索只列出 public 仓库的已上架版本。首次发布须经独立审核，主动转为私有后，后续发布不会自动恢复公开。

在 SkillPlus 目录运行以下命令，指定服务地址和本人会话。版本编号取自 mine 的个人版本记录。仓库设置覆盖同一所有者、同一技能的全部版本。

```sh
node scripts/skillplus.ts repo-get "$id" --origin "$origin" --profile "$profile"
node scripts/skillplus.ts repo-set "$id" --base-file change.json --reviewed "$sha256" --origin "$origin" --profile "$profile"
node scripts/skillplus.ts shared --origin "$origin" --profile "$profile"
node scripts/skillplus.ts shared-reuse "$id" --origin "$origin" --profile "$profile"
```

先读设置，请本人核对变更文件的目标、版本、完整名单与原始字节 SHA-256，再提交。每次仅改一项。以下各行是独立示例，须替换版本编号、当前 revision 和数据库编号。成员与读者使用服务签发的主体标识，空数组清空该名单。冲突时先重读，不自动覆盖。

```jsonl
{"id":"版本编号","revision":1,"visibility":"private"}
{"id":"版本编号","revision":2,"members":[]}
{"id":"版本编号","revision":3,"visibility":"public"}
{"id":"版本编号","revision":4,"data":{"database_id":"数据库编号","mode":"after_7_days","readers":[]}}
{"id":"版本编号","revision":5,"data":{"database_id":"数据库编号","mode":"open","readers":[]}}
```

公开数据默认 open，不需另设授权或试用。可逐库选择 after_7_days，按访问主体、技能、数据库，从首次确认有效交付起连续 168 小时。到期仅限制该库数据。将主体加入该库 readers 可继续访问，移除后重查原期限。切回 open 立即取消期限，重新开启沿用已开始的计时。所有者与团队成员免除此期限。名单不改变既有定价、应用范围和章节许可，也不授予原始数据导出权。配置数据须有数据集写权限。

## 预检与 SkillHub 示例

分享前在完整的版本分享命令上加 `--dry-run`。预检使用本人会话，只核对已保存版本，返回当前及目标可见性、仓库版本总数、预计成员数、该版本引用的库数和提示。invite 表示将邀请成员，private 表示沿用当前团队，submit 表示将提交公开审核，pending 表示已有待审申请。预检不写入仓库、成员或审核单，不返回正文和名单。确认后移除该参数执行，服务端会再次验证。恢复公开需核对各上架渠道仍有匹配的独立审批、有效的扫描、发布资格和未隔离的数据版本。无须等待审核即可转为私有。

若有获准使用的 [SkillHub 示例文件](https://github.com/iflytek/skillhub/blob/v0.2.32/cli/src/services/skill-examples.ts)，可在本地整理稿中省略 example，打包时指定该文件的绝对路径、原始 SHA-256 和单条示例编号。可选语言，缺省取文件声明的默认语言。该文件最多 64 KiB。下面的输入和输出目录均使用绝对路径。

```sh
node scripts/skillplus.ts pack "$source" --root "$output" --examples-file "$examples" --examples-digest "$sha256" --example-id basic --example-locale zh-CN
```

只将选中条目的 prompt 写入本地技能示例，继续核验隐私、长度和格式。不会自动寻找、上传整个文件或覆盖整理稿已有示例。输出回执保留示例编号、实际语言与原文件摘要。确认拟公开正文后再保存和分享。
