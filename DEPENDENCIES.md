# OpenSkill 运行时依赖复核
## 2026-12-17　收银二维码

仅使用 [Kazuhiko Arase 的 qrcode-generator 2.0.4](https://github.com/kazuhikoarase/qrcode-generator/tree/83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8/js)，MIT。2011-12-22 创建，2026-02-14 最近推送，2399 Star、712 Fork，未归档。维护频率偏低且分叉比例较高，缺完整增长曲线，逐一核对 npm 仓库地址、gitHead、全部 30 个文件与原作者提交的 Git blob，一致。2025-08-07 发布，未使用同名分叉。

- 官方 npm 归档 SHA-256 为 02e2e18a99a90b02dad940851f59b7c3c5fd1ab79cbdece8595cb06328878159。锁定 SHA-512，并用指纹 DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U 的 npm 登记公钥核验 ECDSA 签名。Windows Defender 4.18.26110.10、特征库 1.467.35.0 分别扫描归档与解包目录，未报告威胁。
- 当日按名称和版本查询 GHSA 和 OSV 均无匹配，无法排除未披露问题。无运行依赖、安装钩子，未运行上游测试或实验子项目。核对两种模块入口，无联网、文件、系统凭据读取和动态执行。仅在收银进程用 ESM 入口对已核验的微信支付地址在内存中编码，限制长度，禁止提交外部制码服务。


## 2026-12-17　WSL 独立扫描服务实测

- [ClamAV](https://github.com/Cisco-Talos/clamav) 2012-07-20 建仓，2026-12-16 推送，Star 7880、Fork 1008。[libmspack](https://github.com/kyz/libmspack) 2015-05-29 建仓，2026-12-13 推送，Star 225、Fork 61。GitHub API 单日快照，近期有维护，无法据此确定长期增长趋势。未仅凭热度判断。
- 在 Ubuntu 24.04 amd64 以 Ubuntu 存档密钥 F6ECB3762474EDA9D21B7022871920D1991BC93C 验证 2026-12-17 02:01 UTC 的 noble-security InRelease 和软件索引。比对 [USN-9777-1](https://ubuntu.com/security/notices/USN-9777-1) 与 [USN-8973-1](https://ubuntu.com/security/notices/USN-8973-1)。弃用缓存中的 1.5.4。下列修订通过逐包 SHA-256 校验。
  - clamav-daemon 1.5.5+dfsg-0ubuntu0.24.04.1　66f4fd1f489859a5aa54dd6f60c9862b793d22ad74c4375118c917caee109778
  - clamav-freshclam 同版　76e03ea632b8f8de86b7c91eacedaab0e1372a952a51b6016a3a8d30bdc72d20
  - libclamav12 同版　aea2164ab9c887f1719d22ff9d6a945481e9a7fc92b0e3247c2c75d4d603fbad
  - libmspack0t64 0.11-1.1ubuntu0.24.04.1　7006693754e8430369195fade53c566eb0a97abe5638f105f8b707c368e56d22
- 安装脚本涉及系统服务、联网更新和可选代理密码。未运行安装钩子，未安装系统包。使用临时用户目录，清空继承环境，仅允许官方更新器通过既有免认证本机代理下载。子进程需通过 CVD_CERTS_DIR 指定已核验的官方证书目录。FreshClam 校验 main 63、daily 28213、bytecode 339 成功。Defender 1.467.28.0 扫描软件包、解包普通文件、签名归档和 124 个展开文件未报威胁。
- 实测断开外网，clamd 使用权限 0600 的临时 Unix 套接字。PostgreSQL 16 和正式扫描客户端验证通过。未对上游做可复现构建，未测试线上吞吐量和全部恶意样本。上述软件不随代码分发，签名时效仍按每次请求复核。

## 2026-12-16 离线校验组件

Tribir-2025 的 package-format 和 checks 0.1.0 沿用 MIT 许可。仅复用版本、来源和字节检查，原始归档与解包内容已核验，未引入安装脚本、加载器、联网和凭据访问。详见 LICENSE。

ClamAV 与 Keycloak 为独立部署的外部服务，仓库只接协议，不打包或安装其可执行程序。实际启用前还须单独核实部署制品、签名库、访问策略和扫描结果。

2026-12-16 对 [Fastify](https://fastify.dev/docs/latest/Reference/Server/) 和 [node-postgres](https://node-postgres.com/apis/pool) 及其依赖进行复核。来自官方 npm 源的 61 份归档对应 56 个上游仓库，含可选项。安装仅允许冻结锁文件且禁用依赖脚本。版本变更须重新复核。

- 核对锁文件 SHA-512、npm 归档 SHA-1、npm 公钥及 ECDSA 包签名。pnpm audit 生产依赖报告 0 条已知漏洞。解包拒绝越界路径与非普通文件。Windows Defender 4.18.26110.10-0 分别扫描归档和展开目录，病毒库更新于 2026-12-15 19:30（北京时间），均未报威胁。冻结安装后再次扫描 node_modules 未报威胁。安装包的 2260 个原文件一致，另有 pnpm 生成的 9 个命令入口，目标为 pino、semver 和 safe-regex2。没有安装前、安装中或安装后钩子。开发构建和发布脚本不执行。
- 记录 GitHub 仓库创建时间、最近推送及 Star、Fork 快照，按 npm 源声明追踪到 Git 树。未取得完整历史热度曲线，无法排除瞬时增长。对低热度、比例偏高、归档、缺提交和近期发布的来源，额外核对发布差异、签名与实际文件。未见需信任的同名分叉。pgpass、@fastify/proxy-addr 分叉比例高，前者可读密码文件，服务显式传入密码并禁用回退，后者不启用代理信任。已归档的 require-from-string 能编译代码，xtend 做浅拷贝，均复核运行入口。不得将不可信输入当作模式或代码。
- Fastify 5.12.10 发布很近，按发布提交对比上一版，371 个文件与 Git 对象一致。find-my-way 的 npm 提交无法定位，改用上游版本标签，除清单版本外均一致。toad-cache 构建注释仍为 3.7.3，发布说明材料中的归档摘要及来源与构建前提交 227a8131a0f93ce33050fbce1276b380ca2de7f2 对应，至标签只改清单。按行归一化比对，差异为头部、导出和打包拼接。此项未独立验证 SLSA 签名。pg 系列清单增加 gitHead。其余清单差异以发布版本号为主。
- 复查网络、凭据、动态编译、进程及文件访问入口。Fastify 的生态检查脚本可读 GitHub 令牌，不在服务入口。禁用日志传输、动态插件及用户提供的编译模式。服务仅监听配置地址并连接指定 PostgreSQL。默认数据库 TLS 验证证书。无二进制载荷运行。生成代码、压缩包内构建产物没有逐项可重复构建，静态分析、病毒库和已知漏洞库均无法保证发现未知风险。
- 表中日期为 UTC，比例为直接匹配 Git 文件数与发布文件总数，差异含清单、许可证、打包及编译产物。链接指向比对的 Git 树，SHA-256 为 npm 原始归档，锁文件另有 SHA-512。

| 包与版本 | 上游 | 创建 | 推送 | Star | Fork | 许可 | 一致文件 | SHA-256 |
| --- | --- | --- | --- | ---: | ---: | --- | --- | --- |
| @fastify/ajv-compiler@4.0.9 | [fastify/ajv-compiler](https://github.com/fastify/ajv-compiler/tree/ef2ddfa9c89d9dd46ed0436412349e7ec7e6d8a6) | 2021-02-19 | 2026-12-14 | 24 | 17 | MIT | 23/24 | e6a3b6cc90909f314a333e56a4c70116391bf582e0f1dfa833479973339175cc |
| @fastify/deepmerge@3.2.4 | [fastify/deepmerge](https://github.com/fastify/deepmerge/tree/216dc41047955c521d271d119d1ee1d16bf06f76) | 2022-06-27 | 2026-12-05 | 131 | 19 | MIT | 26/26 | adf38f7ca0e728fbce7db57989aabf92eda7aaf3dbc461d71f1c793fbf5cc42e |
| @fastify/error@4.3.0 | [fastify/fastify-error](https://github.com/fastify/fastify-error/tree/f769cbbf671e471a19a2c810b6d1b7e5592707eb) | 2020-06-21 | 2026-12-05 | 135 | 24 | MIT | 18/19 | 7980a744147a40ec297d746481377cc5b227fb567376e723a3cfd15d04bf6c0a |
| @fastify/fast-json-stringify-compiler@5.2.0 | [fastify/fast-json-stringify-compiler](https://github.com/fastify/fast-json-stringify-compiler/tree/ccb3f5c747c5187814aec263223bc5205c1c7bf4) | 2022-01-04 | 2026-12-15 | 15 | 9 | MIT | 16/17 | 3a6f103fe2d0d4d2243ae01ad81a57435602dc402e5722374e34bbdced4981d3 |
| @fastify/forwarded@3.1.2 | [fastify/forwarded](https://github.com/fastify/forwarded/tree/3c50d2712eec79d1f9ce9743198cb048d032c02a) | 2021-02-12 | 2026-12-05 | 10 | 5 | MIT | 14/14 | 95e4fb5d279b8275b02c6e4cb55a3b61e6fec2e6e43763baf9b268423b8ee8a6 |
| @fastify/merge-json-schemas@0.2.2 | [fastify/merge-json-schemas](https://github.com/fastify/merge-json-schemas/tree/9d855db675b409a5fcd993480d98feb80de9f4b8) | 2024-01-15 | 2026-12-07 | 13 | 6 | MIT | 54/54 | fabcf6f570e0874273e1933b800cc0e17d69750227be0288f137f308199d5745 |
| @fastify/proxy-addr@5.1.3 | [fastify/proxy-addr](https://github.com/fastify/proxy-addr/tree/251f0532b70e2104aa50dc93fd8a02e1bcc7d870) | 2021-02-12 | 2026-12-09 | 9 | 9 | MIT | 18/19 | 751de9bba7c54102c6ed2368c6a06a64125499030616de097b260690af5fbb86 |
| @pinojs/redact@0.4.0 | [pinojs/redact](https://github.com/pinojs/redact/tree/c91398e51d0676ae8744eb4c1c7c5dbf8e18d4ed) | 2025-09-26 | 2026-03-01 | 31 | 6 | MIT | 19/19 | d66004def64efb6c13629b0740639344e0775fe537373674571711a2bb2fc704 |
| abstract-logging@2.0.1 | [jsumners/abstract-logging](https://github.com/jsumners/abstract-logging/tree/80dfaef91ee87008f4ed2b6e78921d383bccd406) | 2016-10-20 | 2020-10-17 | 34 | 1 | MIT | 4/4 | 9a2ab6159e9d3b04e10f1536fab762d18e09d353941a298171e57b6e25640994 |
| ajv@8.20.0 | [ajv-validator/ajv](https://github.com/ajv-validator/ajv/tree/0fba0b8e649909613cfce0999b149cd08f4a4987) | 2015-05-19 | 2026-09-06 | 14903 | 1085 | MIT | 129/466 | b2f0b3a893bbb8cc5efb6814f08b1499e19e31d5dd73683f5893382f48f6e7b3 |
| ajv-formats@3.0.1 | [ajv-validator/ajv-formats](https://github.com/ajv-validator/ajv-formats/tree/1fb3fa7d967f919ff924bb34aef73a2f39ab0de3) | 2020-07-20 | 2024-08-18 | 230 | 48 | MIT | 6/15 | f4d6980fd367381fd29199066911e863db8d97496613b6c2c5b91563a150acc5 |
| atomic-sleep@1.0.0 | [davidmarkclements/atomic-sleep](https://github.com/davidmarkclements/atomic-sleep/tree/b8149d3ca276c84a54fa8fa1478f9cc79aabc15a) | 2020-03-09 | 2020-03-11 | 86 | 3 | MIT | 6/6 | 44749ee4b82d2b5fa66323af77c5b836c08368667015a9c8a966033801a56964 |
| avvio@9.3.1 | [fastify/avvio](https://github.com/fastify/avvio/tree/dc35b4af2bd1d5d258d4f20e92d6087064390c50) | 2016-08-05 | 2026-12-09 | 468 | 46 | MIT | 77/77 | 5a620668020a86e2e73e59d43d331cb5c5aaa369ebbe3bd2fc68c2f87f3b174d |
| cookie@2.0.2 | [jshttp/cookie](https://github.com/jshttp/cookie/tree/a437ef03993af559900010f62c294647589c29db) | 2012-05-28 | 2026-12-05 | 1540 | 221 | MIT | 3/6 | 8f3695787799a176436c39dfce0a0a58ae23a528524e13e4199f5a075c9a5b7d |
| dequal@2.0.3 | [lukeed/dequal](https://github.com/lukeed/dequal/tree/37d4f27de03fa6264e406cd03288cec8255fca4c) | 2019-03-07 | 2026-04-10 | 1470 | 45 | MIT | 4/11 | 941d90d6629878167d10d2a05d8c6df8f8fa13acc826616abb49db63ac6a5c35 |
| fast-decode-uri-component@1.0.1 | [delvedor/fast-decode-uri-component](https://github.com/delvedor/fast-decode-uri-component/tree/c124e25816434dcb25813a4a7b9c3898eec76922) | 2018-03-15 | 2019-10-06 | 30 | 3 | MIT | 7/7 | de015feadef7113b88f0a56a04f8f7b4f3566d43823adc452216fc081ce8d2a7 |
| fast-deep-equal@3.1.3 | [epoberezkin/fast-deep-equal](https://github.com/epoberezkin/fast-deep-equal/tree/d807ffc5013e710deb1c63d463a03f729bcd144d) | 2017-06-15 | 2023-10-05 | 2053 | 119 | MIT | 7/11 | b019a0980f27638dc3f85836b0e478f188e00d7a6e5852c0819fa86f56e47b8f |
| fast-json-stringify@7.4.1 | [fastify/fast-json-stringify](https://github.com/fastify/fast-json-stringify/tree/60c647085c0489126c807e5f9e024b2f6a59673c) | 2016-07-27 | 2026-12-15 | 3713 | 245 | MIT | 105/106 | 691a11bd02cd4e9ca1029adb0123e1fe94674ce57a52d5c333f89f34246bb6eb |
| fast-querystring@1.1.2 | [anonrig/fast-querystring](https://github.com/anonrig/fast-querystring/tree/ecf9c8a2d1aa34a0aef903e4a568d4dc6544e5fd) | 2022-09-03 | 2026-04-19 | 281 | 14 | MIT | 8/8 | f165a9cb6994ee56b985821adcab43d858cbad39cfcd3315424a7552b732a722 |
| fast-uri@3.1.9 | [fastify/fast-uri](https://github.com/fastify/fast-uri/tree/0def70338a0fa2f12a10c83ae8eafc2139ae9a07) | 2021-10-20 | 2026-12-13 | 135 | 112 | BSD-3-Clause | 47/47 | 4f5a67f7b61110aae7b3ad38e806627f5712f4c150bd38eb804a562e69a9ee5e |
| fast-uri@4.2.4 | [fastify/fast-uri](https://github.com/fastify/fast-uri/tree/821fd7094f0950e01b4d2897a568ee809a91d9fd) | 2021-10-20 | 2026-12-13 | 135 | 112 | BSD-3-Clause | 57/58 | 09da5831be009707e2459d49e749734dd52ec5dd18c7ddc5839f8e1dcdccdf56 |
| fastify@5.12.10 | [fastify/fastify](https://github.com/fastify/fastify/tree/b6effe0d948fc048c6e24fb98e9c3be5655e73e8) | 2016-09-28 | 2026-12-15 | 37526 | 3149 | MIT | 371/371 | ad908fe57e74704e46390f789e23a6f1526043cad76103b8afbcadd4d0df1131 |
| fastq@1.20.5 | [mcollina/fastq](https://github.com/mcollina/fastq/tree/74bc23006e358c4717ef18731faf9cb096f1a4a0) | 2015-06-13 | 2026-12-15 | 1141 | 71 | ISC | 6/6 | 639803a2b1f8121cdddd55696e84f7aa30e1a118b450bdb29c5791199cb1bf33 |
| find-my-way@9.10.2 | [delvedor/find-my-way](https://github.com/delvedor/find-my-way/tree/0458a1e44c025f664fd9c1e08f8f83703c1b1090) | 2017-04-16 | 2026-12-16 | 1637 | 163 | MIT | 105/106 | 85eba7364db72f208f2cc5f9fa805811fd1b8207d1c75dec2985439a9276bbd5 |
| ipaddr.js@2.5.0 | [whitequark/ipaddr.js](https://github.com/whitequark/ipaddr.js/tree/dc55282780d8702bac31ef012ca52e4a77fbca1f) | 2011-07-27 | 2026-11-16 | 674 | 115 | MIT | 5/5 | 586f7ae92cc869bf61612f0d2765a02d98f813c7d1fff461745b93178da626c3 |
| json-schema-ref-resolver@3.0.1 | [fastify/json-schema-ref-resolver](https://github.com/fastify/json-schema-ref-resolver/tree/11ea7f2f5a8a44dcfc062e2fa546048a986f8881) | 2023-10-13 | 2026-12-09 | 25 | 6 | MIT | 20/20 | c7be635d66a8650b0720bdc5ce6779cc5b5fa0431056b67cef2068ede13dd2d3 |
| json-schema-traverse@1.0.0 | [epoberezkin/json-schema-traverse](https://github.com/epoberezkin/json-schema-traverse/tree/6b45983cd76270042cc79527da5c8972f13599ec) | 2017-06-04 | 2021-07-26 | 107 | 23 | MIT | 12/12 | 023222622df29fc274bde5d3590e47aa1d4a8e3c1d6e2aba029948ed79799b21 |
| light-my-request@6.8.4 | [fastify/light-my-request](https://github.com/fastify/light-my-request/tree/0dc5ef2a25f9dd22bb172ff1165304da28983d0e) | 2017-09-27 | 2026-12-11 | 423 | 58 | BSD-3-Clause | 26/27 | 4693e8b2323c6a511aa58897ad8b62f70c6d4c98f6c0a83e1b07aeaa563511e3 |
| on-exit-leak-free@2.1.2 | [mcollina/on-exit-or-gc](https://github.com/mcollina/on-exit-or-gc/tree/54e85eb597d8ae9104324070ad767c120d975f2c) | 2021-07-05 | 2024-04-28 | 145 | 7 | MIT | 12/12 | 1ed10cfc6a8a8807b1c7b7eae520dbd15a104d5d0256202f8b08e1ec56cda1a8 |
| pg@8.23.1 | [brianc/node-postgres](https://github.com/brianc/node-postgres/tree/0980cefebe0ae461da8883703be049fe13ca96cf) | 2010-10-15 | 2026-10-23 | 13254 | 1404 | MIT | 18/20 | 0d7999c755c25f7c02fbd96196291148eda737bb91e78e4031b9ebe5ef7d7de7 |
| pg-cloudflare@1.4.1 | [brianc/node-postgres](https://github.com/brianc/node-postgres/tree/0980cefebe0ae461da8883703be049fe13ca96cf) | 2010-10-15 | 2026-10-23 | 13254 | 1404 | MIT | 5/13 | 7a3b140775e885d245bcd0c08f60cc5d726449a4dfabda6a31537b7411ef38cc |
| pg-connection-string@2.14.1 | [brianc/node-postgres](https://github.com/brianc/node-postgres/tree/0980cefebe0ae461da8883703be049fe13ca96cf) | 2010-10-15 | 2026-10-23 | 13254 | 1404 | MIT | 5/6 | 22f69d9711c971d8b66eb78474073ba7f47f27bb69a4347c13cb8ab7c75dfaff |
| pg-int8@1.0.1 | [charmander/pg-int8](https://github.com/charmander/pg-int8/tree/91d0683b3d0f9b24176bbbffbd03680cd4c97b17) | 2017-11-14 | 2025-06-21 | 3 | 2 | ISC | 4/4 | f010d48974a96814e841edbb6fc6096385574610714d2a50e99811170c365e92 |
| pg-pool@3.14.0 | [brianc/node-postgres](https://github.com/brianc/node-postgres/tree/544b1ce8152bc280e398dc1e8a66920abe6a640e) | 2010-10-15 | 2026-10-23 | 13254 | 1404 | MIT | 4/5 | 0b0b8729c09d5eaa059313c9c3d11efc8907441386bbf86ccc57e1298c6ce71a |
| pg-protocol@1.16.1 | [brianc/node-postgres](https://github.com/brianc/node-postgres/tree/0980cefebe0ae461da8883703be049fe13ca96cf) | 2010-10-15 | 2026-10-23 | 13254 | 1404 | MIT | 13/42 | e1315b9dc839a029109e3a521c1dd1d9c7265722fdbc50d27ff5f7274f70732f |
| pg-types@2.2.0 | [brianc/node-pg-types](https://github.com/brianc/node-pg-types/tree/d9d9dfb87eb50914043cbc178c301b7dd3b0c50d) | 2014-03-15 | 2025-07-30 | 302 | 60 | MIT | 13/13 | c4804fd058140c32f8fda78883ad45dee3eaa4fd9e9127b6eb659fefe51981bd |
| pgpass@1.0.5 | [hoegaarden/pgpass](https://github.com/hoegaarden/pgpass/tree/4230ed5e417ba6044ea7eb80b7c33db9ec301398) | 2013-12-04 | 2026-10-03 | 5 | 15 | MIT | 4/4 | ff794c956186430afd600b5bc4500f3f0faf34b62be6ff98494f4c7f4a6d8597 |
| pino@10.4.0 | [pinojs/pino](https://github.com/pinojs/pino/tree/b29dbe97820630e7128e464c50263b427965ec99) | 2016-02-16 | 2026-11-27 | 18342 | 1045 | MIT | 203/203 | f745d3dee0bddd39f11226335ee6dbbe3d49cc037168f2b31a8cdbe78f0e6216 |
| pino-abstract-transport@3.0.0 | [pinojs/pino-abstract-transport](https://github.com/pinojs/pino-abstract-transport/tree/11556d6e141366ca7cbe1138ce8ddef72eaa2558) | 2021-04-08 | 2026-07-29 | 46 | 18 | MIT | 16/16 | c02acefdad584490119ebd0ce2cdf29dead64971082a7ea74c28d92eef5a3c6a |
| pino-std-serializers@7.1.0 | [pinojs/pino-std-serializers](https://github.com/pinojs/pino-std-serializers/tree/d32587d2006fd7697f04fe91dcb07830807719fe) | 2018-02-21 | 2026-10-04 | 76 | 44 | MIT | 21/21 | c8ee1578a9fd84a929924515d7572eaeb4a3944d38953eaf8eb3dbd165020763 |
| postgres-array@2.0.0 | [bendrucker/postgres-array](https://github.com/bendrucker/postgres-array/tree/3693b1fbf7c77455b9a7a1f3ac1f7f039947e641) | 2015-06-12 | 2025-03-06 | 24 | 5 | MIT | 5/5 | dbf1035c777631d4b0a4b5c035b1f6247dd923db6b2ea115b93b1eabb172b3a0 |
| postgres-bytea@1.0.1 | [bendrucker/postgres-bytea](https://github.com/bendrucker/postgres-bytea/tree/b4726b977d4e2123823cb9b986c4aa8a755ed74a) | 2015-06-14 | 2025-12-17 | 14 | 5 | MIT | 4/4 | 0395e34ecb9945b0003132af6e11463ec7ec8f17fb5cbdbccc5a822bd6807d96 |
| postgres-date@1.0.7 | [bendrucker/postgres-date](https://github.com/bendrucker/postgres-date/tree/edbfe6e2e603c869215e8b98144bf6de2f6ffa50) | 2015-06-13 | 2026-02-08 | 19 | 17 | MIT | 4/4 | a67a8d90e7b8f64041a6f425b102b27a3e86d5854ace7e9414a890912f3adb59 |
| postgres-interval@1.2.0 | [bendrucker/postgres-interval](https://github.com/bendrucker/postgres-interval/tree/c92e936bf6383691b1572f3e85597fb4d0518e96) | 2015-06-14 | 2026-12-05 | 40 | 21 | MIT | 5/5 | e67563626b30aa7d22caf930e38529bb137476146a11eaaa0bb1e07c0a2413b1 |
| process-warning@5.1.1 | [fastify/process-warning](https://github.com/fastify/process-warning/tree/b218315ac16b9ec2c094bea73ab6b32b1b39e48f) | 2020-06-27 | 2026-12-07 | 38 | 13 | MIT | 25/25 | 4d28948634e8d9bda20d268057490ce1d2b63807407974166bee8c11d8d7e04b |
| quick-format-unescaped@4.0.4 | [davidmarkclements/quick-format](https://github.com/davidmarkclements/quick-format/tree/20ebf64c2f2e182f97923a423d468757b9a24a63) | 2016-03-19 | 2022-03-19 | 18 | 13 | MIT | 7/7 | acba54ec5587ffddfb0811b693aad4844366772f01511291302d3380d431a485 |
| real-require@1.0.0 | [pinojs/real-require](https://github.com/pinojs/real-require/tree/c732a11f880ba6876649b090c6374f0e4065b2b4) | 2021-11-05 | 2026-03-14 | 10 | 2 | MIT | 4/4 | 7a12c339665133f4ae2a2f447dfe1521c9969ede6c80dd09e781f600a2da3763 |
| require-from-string@2.0.2 | [floatdrop/require-from-string](https://github.com/floatdrop/require-from-string/tree/d1575a49065eb7a49b86b4de963f04f1a14dfd60) | 2015-07-18 | 2018-04-09 | 300 | 32 | MIT | 4/4 | cb694a4965908f7775a0c757f00cf4e624d193cd71d77988fbcca0f597b88d82 |
| ret@0.5.1 | [fent/ret.js](https://github.com/fent/ret.js/tree/4b6030342a31c29762b38106c8c810f282179f99) | 2011-12-21 | 2026-12-15 | 98 | 22 | MIT | 2/36 | aac8666d14e0b28f987f29895fa204e7f2f509e6097a45793f8106ae1f070b16 |
| reusify@1.1.0 | [mcollina/reusify](https://github.com/mcollina/reusify/tree/b2b16eef390ac330068c1ccea4fdec233f4d0f6a) | 2015-09-08 | 2026-02-09 | 187 | 20 | MIT | 14/14 | 2460004412100eea8e96b98f14d3dfb4e22a6628654e5431d14f974c6201ca18 |
| rfdc@1.4.1 | [davidmarkclements/rfdc](https://github.com/davidmarkclements/rfdc/tree/29ea53f8ccc618495b40cfafba475952b62be847) | 2018-05-19 | 2026-03-19 | 703 | 33 | MIT | 9/9 | 559af1871d927b198ddfa472da35839ba31b01fdf4645206aae279cab91d566a |
| safe-regex2@5.1.2 | [fastify/safe-regex2](https://github.com/fastify/safe-regex2/tree/d90e4be755f60897eb4f3d99611fd4e58f3574fa) | 2019-02-18 | 2026-12-10 | 57 | 7 | MIT | 15/15 | e102fe1f7a3389fc124862eed458fa49decab642ee208c6d24115f45a78619de |
| safe-stable-stringify@2.5.0 | [BridgeAR/safe-stable-stringify](https://github.com/BridgeAR/safe-stable-stringify/tree/0c192c2c1e26676ba5af1f7dbe066b98d76f353f) | 2018-01-22 | 2026-12-09 | 256 | 27 | MIT | 8/8 | acf5b4e0f8e5f0bfd9479eae41a6dd90e175d89eecd98fe1c834eab602073e91 |
| secure-json-parse@4.1.1 | [fastify/secure-json-parse](https://github.com/fastify/secure-json-parse/tree/b5fc694ae2f1407667da651ec8765335994dbd2a) | 2019-04-29 | 2026-12-05 | 253 | 21 | BSD-3-Clause | 20/20 | 35022a4c0b31a2d423f36b36462a2a394d55b12d85fcb6b129b20612abcb10c0 |
| semver@7.8.6 | [npm/node-semver](https://github.com/npm/node-semver/tree/b37b033b585ad5e575afeccadb426ea41bc6cea4) | 2011-02-12 | 2026-12-11 | 5485 | 651 | ISC | 54/54 | c6584c324e8b1e5d0403c6c16ee2b25dd61567c13f0449a58820350c21cd71bf |
| set-cookie-parser@4.1.0 | [nfriedly/set-cookie-parser](https://github.com/nfriedly/set-cookie-parser/tree/5c133839fe837d1743d18e5314e38049d1c7d1f4) | 2015-07-01 | 2026-12-13 | 198 | 28 | MIT | 6/7 | e9350205353bd34dd23b5117b2e32f40b1efcf4bc458c0acac23f16167ea3e25 |
| sonic-boom@4.2.1 | [pinojs/sonic-boom](https://github.com/pinojs/sonic-boom/tree/ada84a68dfccfe9cf1b34f4b3170b6907dd4c468) | 2017-12-13 | 2026-12-07 | 329 | 53 | MIT | 25/25 | bf128eca0c2a2ed9eb9f598a69eb374df08f3886dd9c506c5129935487166b87 |
| split2@4.2.0 | [mcollina/split2](https://github.com/mcollina/split2/tree/919b26b59c9762b817a121f4416ccc44d82043ad) | 2014-03-12 | 2026-07-18 | 298 | 27 | ISC | 6/6 | e0061e7f042fc5ff6dcda8afb66619757d92ab1ff514a28a5904f2ebde27bf54 |
| thread-stream@4.2.1 | [mcollina/thread-stream](https://github.com/mcollina/thread-stream/tree/aed8d4c37feef1d97d8b2f5c959c6d89e9656329) | 2021-03-05 | 2026-11-09 | 262 | 33 | MIT | 74/74 | a61f2b53f274953d607f23fbde2863e0348aa8a25c527492320387ae5fc6f61d |
| toad-cache@3.7.4 | [kibertoad/toad-cache](https://github.com/kibertoad/toad-cache/tree/6020c6ceff2eb8f3a58fc506f62e22cc99e418d6) | 2023-04-02 | 2026-12-01 | 20 | 5 | MIT | 4/7 | fb7f029bae841d6c98fe234c8fa171c1dce6b287a7c4cf9295f772771a30ffc4 |
| xtend@4.0.2 | [Raynos/xtend](https://github.com/Raynos/xtend/tree/37816c0e2e25da2901d584442235946d5cd8c80d) | 2012-05-23 | 2020-08-10 | 307 | 40 | MIT | 7/7 | bd22a01d43c799be7bb53dfa9e775b132045e39525e51efb977528a00041ba48 |

## 数据服务依赖复核（2026-12-22）

- PostgreSQL 驱动 pg 8.23.1、进程内缓存 toad-cache 3.7.4、模型客户端 openai 7.80.0 沿用既有核验记录并在配置加载时比对声明版本。没有用未审核的自然语言生成 SQL 运行时连接数据库。
- [Tencent/WeKnora](https://github.com/Tencent/WeKnora/releases/tag/v0.9.1) v0.9.1，发布提交 71c32af9273482e0dad013d0e3bea2f4d719516c。公开页面约 38.2k Star、5.4k Fork，早期 9 月样本约 26.1k 和 3.5k。两期比例接近，增量显著，未取得完整仓龄、逐日曲线和独立签名证明。核对官方组织、仓库、发行记录、镜像标签、构建提交及层摘要，热度不构成放行依据。
- 镜像索引 sha256:66f26e5349b41acb7c683c32c3bd066121b6b931008b66c2f92304f51d84b426。Linux amd64 清单 sha256:10d54c8d022b1fd852a4a3b7e23b5a4d5fddb002614c4e94fbc3280820141e1d。选取词典、配置、迁移、可执行程序与许可证。归档和解包文件共 552 项经校验及 ClamAV 检查未告警。没有运行原始镜像安装脚本或入口脚本。未选层、恶意逻辑、未知风险与运行时行为不在病毒扫描保证范围。
- 程序及依赖 310 个公开版本条目中 27 个命中 OSV 记录，适用性尚未全部排除。禁止上线、分发或导入真实数据。容器无外网、无业务库、无主机控制挂载，非特权只读根目录。测试模型经定向代理，仅合成文档与测试问题。SQLite 向量检索使用内置 sqlite-vec 和本机词法向量，镜像缺少 FTS5，关键词索引关闭。旧版资料需重建索引。
- [DB-GPT](https://github.com/eosphoros-ai/DB-GPT/tree/v0.8.3) 与 [WrenAI](https://github.com/Canner/WrenAI/tree/wren-v0.19.0) 仅登记候选版本和隔离状态，未安装运行时，未配置业务库连接。更换模型或增加独立向量引擎前须单独复核来源、依赖、许可与数据范围。

## SkillHub 示例解析器（2026-12-23）

- 来源为讯飞组织 [iflytek/skillhub](https://github.com/iflytek/skillhub) 的 [v0.2.32 解析器](https://github.com/iflytek/skillhub/blob/v0.2.32/cli/src/services/skill-examples.ts)。对照主线提交 f47722cc1e5cce70e3a1bade2773d6dac01a477c，GitHub 标记签名已验证。两者文件相同，Git 对象 d845d872fb3cb8015ccf791347f8e86c55bf8a46，SHA-256 为 19b9ae388bfa9602701a6c75b381b9af29dfb552563c181cf7bb24a1b929df76。Apache-2.0 原文和改动声明随 SkillPlus LICENSE 分发，原许可 SHA-256 为 3fe70565009e4b7b70e42b0b51a9b63c504658ed5c8a68b2475a02146f8ff9da。未见根目录 NOTICE。
- 仓库创建于 2026-03-11，本次查询 5,608 星、787 派生，约 14%。12 月 11 日至 19 日有四次服务或客户端发布。关注时间样本接口拒绝匿名读取，无法排除短期突增。核对官方组织、发布标签、主线和文件变更历史，未按关注量放行。
- 仅抽取纯解析及字段校验到 scripts/share.ts，不引入文件发现、安装钩子、服务、认证、网络或第三方包。保留内置哈希实现。查阅上游公告和公开漏洞记录，已知账号、删除及授权问题不在所选代码中。未审查整个发行包，未引入整包。原件、许可证及核对归档通过本地 ClamAV 扫描，未载入可选风险软件签名，不能排除未知威胁。
- 分享预检和仓库状态检查参考上游 [发布命令](https://github.com/iflytek/skillhub/blob/f47722cc1e5cce70e3a1bade2773d6dac01a477c/cli/src/commands/publish.ts) 与 [范围变更服务](https://github.com/iflytek/skillhub/blob/f47722cc1e5cce70e3a1bade2773d6dac01a477c/server/skillhub-domain/src/main/java/com/iflytek/skillhub/domain/skill/service/SkillVisibilityService.java)，由已有授权及审核事务执行，保留两种可见性及显式选择。
