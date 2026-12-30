"""SkillPlus 受信 Python 宿主入口。普通 Agent 直接运行 skillplus.ts，不导入此模块。"""

import asyncio
import base64
import json
import os
import re
from contextlib import asynccontextmanager

import httpx
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
from pydantic import SecretStr, ValidationError

API_VERSION = 1


def openskill_origin(origin: str) -> str:
    """在发起连接前核对服务地址，避免底层异步连接因端口越界抛出异常组。"""
    if not isinstance(origin, str):
        raise ValueError("请配置 OpenSkill 的 HTTPS 服务源地址")
    try:
        url = httpx.URL(origin)
    except httpx.InvalidURL:
        raise ValueError("请配置 OpenSkill 的 HTTPS 服务源地址") from None
    if (url.scheme != "https" or not url.host or url.userinfo or url.raw_path != b"/"
            or url.fragment or "\\" in origin or (url.port is not None and not 1 <= url.port <= 65535)):
        raise ValueError("请配置 OpenSkill 的 HTTPS 服务源地址")
    return str(url).rstrip("/")


def _bytes(value: dict | list) -> bytes:
    # 对象只有固定的 ASCII 字段名，数值仅限安全整数，与 OpenSkill 递归排序后摘要一致。
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def valid_offer(intent, url):
    return url == f"/v1/database-offers/{intent}/confirm"


class Signer:
    """仅受信宿主可用。签名私钥只从当前应用进程取得。"""

    def __init__(self, authority, clock):
        try:
            key = serialization.load_pem_private_key(os.getenv("OPENSKILL_SIGNING_KEY", "").encode(), password=None)
        except (ValueError, TypeError, UnsupportedAlgorithm):
            key = None
        if not isinstance(key, Ed25519PrivateKey):
            raise ValueError("请配置 OpenSkill 应用签名密钥")
        self._key = key
        self._authority = authority
        self._clock = clock

    def sign(self, fields: dict, expires_at: int | None = None) -> tuple[SecretStr, int]:
        actor = self._authority
        issued = self._clock() // 1000
        exp = issued + 60
        if expires_at is not None:
            exp = min(exp, expires_at // 1000)
        if exp <= issued:
            raise ValueError("请重新授权本次任务")
        header = _encode(_bytes({"alg": "EdDSA", "typ": "openskill+jwt"}))
        claims = _encode(_bytes({
            "iss": actor.app, "sub": actor.subject, "owner_version": actor.owner_version,
            "aud": "openskill", "iat": issued, "exp": exp, **fields,
        }))
        value = f"{header}.{claims}"
        return SecretStr(value + "." + _encode(self._key.sign(value.encode()))), exp * 1000

class Catalog:
    supports_channel = True

    def __init__(self, origin, transport=None, *, channel="public"):
        self.channel = channel
        try:
            self.origin = openskill_origin(origin)
        except ValueError:
            raise HTTPException(503, "尚未连接技能目录，请稍后重试") from None
        self.transport = transport

    async def _get(self, app, path, max_bytes, **params):
        params.update(channel=self.channel, purpose="learn", app=app)
        try:
            async with asyncio.timeout(10), httpx.AsyncClient(
                base_url=self.origin, transport=self.transport, follow_redirects=False, trust_env=False,
            ) as client, client.stream("GET", path, params=params) as response:
                if response.status_code in (400, 404, 409):
                    raise HTTPException(response.status_code, "该版本已变化，请刷新技能目录")
                response.raise_for_status()
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > max_bytes:
                        raise HTTPException(502, "返回的内容超出当前格式限制，请重新选择")
                    data.extend(chunk)
                return bytes(data)
        except (httpx.HTTPError, TimeoutError) as exc:
            raise HTTPException(503, "暂时未取得技能，请稍后重试") from exc

    async def catalog(self, app, cursor, limit):
        params = {"cursor": cursor} if cursor else {}
        return await self._get(app, "/v1/catalog", 4 * 1024 * 1024, limit=limit, **params)

    @staticmethod
    def _segment(value):
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}", value):
            raise ValueError("请核对技能标识及版本")
        return value

    async def resolve(self, app, skill):
        return await self._get(app, f"/v1/skills/{self._segment(skill)}", 65536)

    async def replay(self, app, skill, version, package_digest, manifest_digest):
        raw = await self._get(
            app, f"/v1/skills/{self._segment(skill)}/{self._segment(version)}/replay", 256,
            package_digest=package_digest, manifest_digest=manifest_digest,
        )
        result = json.loads(raw)
        return isinstance(result, dict) and result.get("replay") is True

    async def download(self, app, skill, version, package_digest):
        return await self._get(
            app, f"/v1/skills/{self._segment(skill)}/{self._segment(version)}/package", 8192,
            package_digest=package_digest,
        )


def _data_error(factory, code):
    """兼容宿主 v1 的四类异常，原协议状态单独保留，绝不转发响应正文。"""
    status=403 if code in (401,403,404,410) else 409 if code in (400,409,413,422) else 503 if code in (408,429) or code>=500 else 502
    error=factory(status)
    if hasattr(error,"__dict__"):
        error.data_status=code
    return error

class Client:
    """操作集合固定，不接受任意请求路径。异常由宿主注入，避免转发敏感回包。"""

    def __init__(self, origin, *, transport=None, error, account_required):
        self._origin = openskill_origin(origin)
        self._transport = transport
        self._error = error
        self._account_required = account_required

    def _check_account(self, status: int, content: bytes):
        if status != 401 or len(content) > 4096:
            return
        try:
            data = json.loads(content)
        except (ValueError, RecursionError):
            return
        if isinstance(data, dict) and data.get("code") == "OPENSKILL_ACCOUNT_REQUIRED":
            # 登录地址只认配置的独立站同源固定入口，不转发上游消息或任意跳转。
            target = self._origin + "/login"
            raise self._account_required(target if data.get("login_url") == target else None) from None

    async def manage(self, payload, token):
        return await self._signed_post("/v1/data/manage", payload, token)

    @asynccontextmanager
    async def data_session(self, concurrency=32):
        """每个服务和事件循环建一个专用会话。只有传输连接复用，签名、账号和请求逐次传入。"""
        if type(concurrency) is not int or not 1 <= concurrency <= 128:
            raise ValueError("请核对并发数")
        transport = self._transport or httpx.AsyncHTTPTransport(trust_env=False, retries=0)
        async with transport:
            yield DataSession(self, transport, concurrency)

    async def bind(self, intent, token):
        return await self._signed_post("/v1/bindings", intent, token)

    async def task(self, action, task_id, body, token):
        if action == "submit" and task_id is None:
            path = "/v1/tasks"
        elif action in ("renew", "status", "cancel") and re.fullmatch(r"[a-f0-9-]{36}", task_id or ""):
            path = f"/v1/tasks/{task_id}/{action}"
        else:
            raise ValueError("请核对任务编号和操作")
        return await self._signed_post(path, body, token)

    async def login(self, token: SecretStr) -> bytes:
        return await self._signed_post("/v1/app/session", {}, token)

    async def grants(self, query: dict, token: SecretStr) -> bytes:
        return await self._signed_post("/v1/grants/list", query, token)

    async def _receive(
        self, response: httpx.Response, limit: int | None, *, guide: bool = True,
    ) -> bytes:
        if not response.is_success:
            # 普通拒绝不需要读正文，只有关联失效才接收短登录指引。
            if not guide or response.status_code != 401:
                response.raise_for_status()
            limit = 4096
        if limit is None:
            # 成功读库可能含长题面或整页材料，保留原有正文合同。
            return await response.aread()
        if response.headers.get("Content-Encoding", "identity").strip().lower() != "identity":
            response.raise_for_status()
            raise self._error(502)
        data = bytearray()
        async for block in response.aiter_bytes():
            if len(data) + len(block) > limit:
                response.raise_for_status()
                raise self._error(502)
            data.extend(block)
        content = bytes(data)
        if not response.is_success:
            self._check_account(response.status_code, content)
            response.raise_for_status()
        return content

    async def _signed_post(self, path: str, intent: dict, token: SecretStr) -> bytes:
        try:
            async with asyncio.timeout(10), httpx.AsyncClient(
                base_url=self._origin, trust_env=False, transport=self._transport, follow_redirects=False,
            ) as http, http.stream("POST", path, json=intent, headers={
                "Authorization": "Bearer " + token.get_secret_value(), "Accept-Encoding": "identity",
            }) as response:
                # 一页至多 20 条单章节授权，按 512 字符标签的 JSON 转义上界预留。
                limit = {"/v1/app/workspace": 65536, "/mcp": 131072, "/v1/data/manage": 65536, "/v1/grants/list": 512 * 1024, "/v1/bindings": 64 * 1024}.get(path, 4096)
                return await self._receive(response, limit)
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            if path in ("/v1/data/manage", "/v1/app/workspace"):
                raise _data_error(self._error,code) from None
            elif code == 400 and path == "/v1/grants/list":
                status = 409
            elif code in (401, 403, 404, 410):
                status = 403
            else:
                status = 409 if code == 409 else 503 if code in (408, 429) or code >= 500 else 502
        except (TimeoutError, httpx.RequestError):
            status = 503
        except (ValidationError, ValueError, RecursionError):
            status = 502
        raise self._error(status)

    @asynccontextmanager
    async def delivery(self, token, *, selecting=False, resource_version=1):
        if type(resource_version) is not int or resource_version not in (1,2):
            raise ValueError("请核对数据交付版本")
        headers = {"Authorization": "Bearer " + token.get_secret_value(), "Accept-Encoding": "identity"}
        try:
            async with asyncio.timeout(10), httpx.AsyncClient(
                base_url=self._origin, trust_env=False, transport=self._transport, follow_redirects=False,
            ) as http:
                yield _Delivery(http, headers, self._receive, selecting, resource_version)
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            if code in (401, 403, 404, 410):
                raise DeliveryDenied() from None
            status = 409 if code == 409 else 503 if code in (408, 429) or code >= 500 else 502
        except (TimeoutError, httpx.RequestError):
            status = 503
        else:
            return
        raise self._error(status)


class DeliveryDenied(Exception):
    """授权已拒绝，不得返回暂存内容。"""


class _Delivery:
    def __init__(self, http, headers, receive, selecting, version=1):
        self._version = version
        self._http = http
        self._headers = headers
        self._receive = receive
        self._selecting = selecting

    async def binding(self, binding_id):
        if not re.fullmatch(r"[a-f0-9-]{36}", binding_id):
            raise ValueError("请核对绑定编号")
        async with self._http.stream("GET", f"/v1/bindings/{binding_id}", headers=self._headers) as response:
            return json.loads(await self._receive(response, 64 * 1024, guide=self._selecting))

    async def fetch(self, operation, payload):
        path = {"papers": "interview-papers", "read": "read", "authorize": "authorize"}[operation]
        self._http.cookies.clear()
        async with self._http.stream("POST", f"/v{1 if operation == 'papers' else self._version}/resources/{path}", headers=self._headers, json=payload) as response:
            return await self._receive(response, 64 * 1024 if operation == "authorize" else None, guide=self._selecting)

    async def confirm(self, payload, delivery_id, digest):
        self._http.cookies.clear()
        async with self._http.stream("POST", f"/v{self._version}/resources/receipt", headers=self._headers, json={
            **payload, "delivery_id": delivery_id, "receipt_digest": digest,
        }) as response:
            return json.loads(await self._receive(response, 4096, guide=False))


class DataSession:
    def __init__(self, client, transport, concurrency):
        self._api = client
        self._transport = transport
        self._limit = asyncio.Semaphore(concurrency)

    async def manage(self, payload, token):
        # 直接用 HTTPX 的传输接口，无共享 Cookie、隐式代理或自动跳转。
        req = httpx.Request("POST", self._api._origin + "/v1/data/manage", json=payload,
            headers={"Authorization":"Bearer "+token.get_secret_value(), "Accept-Encoding":"identity"},
            extensions={"timeout":dict(connect=4, read=20, write=5, pool=4)})
        try:
            async with asyncio.timeout(25), self._limit:
                response = await self._transport.handle_async_request(req)
                try:
                    response.request = req
                    return await self._api._receive(response, 65536)
                finally:
                    await response.aclose()
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            raise _data_error(self._api._error,code) from None
        except (TimeoutError, httpx.RequestError):
            status = 503
        raise self._api._error(status)

"""仅负责版本化数据任务与短文档打包。传入已校验的 SkillPlus 客户端和宿主签发回调。"""
from hashlib import sha256
from uuid import uuid4
import json

CONTRACT = {"skill_id":"data-management","version":"1.0.0","purpose":"learn","capability":"data.manage.v1"}

def content_digest(value):
    raw = json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(",",":"),allow_nan=False)
    return sha256(raw.encode()).hexdigest()

def pack_document(title, markdown):
    if not title.strip() or len(title)>128 or not markdown.strip() or len(markdown)>400:
        raise ValueError("请核对短文档标题与内容长度")
    return {"title":title,"content":markdown}, content_digest([title,markdown])

def prepare(app, channel, command, operation=None, reviewed=None):
    command=json.loads(json.dumps(command,allow_nan=False))
    if command["action"] in ("grant","revoke","update","rollback") or (command["action"]=="artifact" and command.get("op") not in ("describe","play","source","chunk")):
        if reviewed!=content_digest(command):
            raise ValueError("请确认本次操作、版本、用途和摘要")
    if command["action"] in ("create","update"):
        _, expected=pack_document(command["title"],command["content"])
        if command["action"]=="create" and reviewed!=expected:
            raise ValueError("请先核对要上传的文档摘要")
    return dict(**CONTRACT,app=app,channel=channel,package_digest=content_digest(CONTRACT),
                operation=operation or str(uuid4()),input_ref=content_digest(command),command=command)

def validate_reply(c, result):
    def require(value):
        if not value:
            raise ValueError("请核对数据回执的版本、用途和资源")
    require(isinstance(result,dict) and result.get("version")==1)
    engine=result.get("engine")
    action=c["action"]
    if action=="batch":
        items=result.get("items")
        require(engine=="batch" and isinstance(items,list) and len(items)==len(c["items"]))
        for index,v in enumerate(items):
            if isinstance(v,dict) and set(v)=={"error"}:
                require(v["error"] in (400,401,403,404,409,413,422,429,503))
            else:
                validate_reply(c["items"][index],v)
        return
    if action=="artifact_identity":
        require(engine==action and set(result)=={"version","engine","actor"}
                and re.fullmatch("[a-f0-9]{64}", result.get("actor","")))
        return
    if action=="library":
        require(set(result)=={"engine","kind","version","offset","items","total"})
        items=result.get("items")
        require(engine=="library" and result.get("kind")==c["kind"] and result.get("offset")==c["offset"]
                and type(result.get("total")) is int and result["total"]>=0
                and isinstance(items,list) and len(items)==min(c["limit"],max(0,result["total"]-c["offset"])))
        for row in items:
            require(isinstance(row,dict) and row.get("kind")==c["kind"] and row.get("name"))
            if "target" in c:
                require(row.get("skill_id")==c["target"]["skill_id"] and row.get("skill_version")==c["target"]["version"])
            keys={"kind","name","origin","state"}
            if c["kind"]=="scene":
                require(row.get("runtime")=="scene-v1" and row.get("origin") in ("private","shared")
                        and row.get("state")=="published" and type(row.get("epoch")) is int and row["epoch"]>0)
                keys.update(("doc","epoch","sha","runtime"))
                if "skill_id" in row:
                    keys.update(("skill_id","skill_version","skill_name"))
            elif row.get("origin")=="skill":
                require(row.get("state")=="published")
                keys.update(("skill_id","skill_version","database_id","sha","data_version","count","formats"))
                require(type(row.get("count")) is int and row["count"]>=0 and isinstance(row.get("formats"),list)
                        and bool(row["count"])==bool(row["formats"]) and len(row["formats"])<=4 and all(v in ("choice-v1","short-answer-v1","written-v1","multi-blank-v1")
                        for v in row["formats"]))
            else:
                require(row.get("origin")=="private" and row.get("state") in ("processing","stored"))
                keys.add("data_version")
            require(set(row)==keys and all(isinstance(row[k],str) and 0<len(row[k])<=512 for k in keys-{"epoch","count","formats"}))
            if "sha" in row:
                require(re.fullmatch("[a-f0-9]{64}",row["sha"]))
        return
    if action=="query":
        if engine=="router":
            require(result.get("state")=="clarify")
            return
        joint=bool(c.get("document") and c.get("dataset") and any(x in c["question"] for x in ";；"))
        require((engine=="combined")==joint)
        require((engine=="comparison")==bool(c.get("datasets")))
        if engine=="comparison":
            require(c.get("datasets") and len(result.get("summaries",[]))==len(c["datasets"]) and type(result.get("distinct")) is int)
            return
        if engine in ("statistics","combined"):
            require(c.get("dataset") and type(result.get("metrics",{}).get("total")) is int)
            if engine=="statistics":
                require(not c.get("document") or not any(x in c["question"] for x in ";；"))
                return
            result=result.get("evidence",{})
            require(isinstance(result,dict))
        else:
            require(engine=="wiki")
        doc=c.get("document",{})
        require(doc and doc.get("doc")==result.get("doc") and doc.get("epoch")==result.get("epoch"))
        require(result.get("state") in ("answered","no_evidence"))
        return
    if action=="artifact":
        require(engine=="artifact" and result.get("doc")==c["doc"])
        op=c["op"]
        if op=="stage":
            require(result.get("state")=="staged" and result.get("sha")==content_digest(c["bundle"]))
        elif op not in ("chunk","describe","play","source"):
            require(result.get("epoch")==c["epoch"]+1 and result.get("state")==op)
            if "sha" in c:require(result.get("sha")==c["sha"])
        elif op!="describe":require(result.get("epoch")==c["epoch"])
        return
    require(engine=="wiki")
    if action=="create":
        require(result.get("state")=="accepted" and result.get("sha256")==content_digest([c["title"],c["content"]])
                and re.fullmatch("[a-f0-9]{64}",result.get("doc","")))
        return
    require(c.get("doc")==result.get("doc"))
    state=result.get("state")
    if action=="inspect":
        require(state in ("processing","ready","failed","index_pending") and type(result.get("epoch")) is int)
        return
    if action in ("update","rollback"):
        if state in ("failed","processing"):return
        require(result.get("sha256")== (c.get("target_sha") or content_digest([c["title"],c["content"]])))
    require(state=={"update":"updated","rollback":"restored"}.get(action,action) and result.get("epoch")==c["epoch"]+1)

async def manage_data(client, sign, request):
    payload=json.loads(json.dumps(request,allow_nan=False))
    ticket=sign(payload)
    result=json.loads(await client.manage(payload,ticket))
    validate_reply(payload["command"],result)
    return result

# 调用方提供受信宿主、登录配置和已校验安装目录。Agent 只选择操作和已审核的内容。
class DataManager:
    def __init__(self, *, app=None, channel=None, client=None, sign=None,
                 installation=None, origin=None, profile=None, archive_sha256=None):
        self.app=app
        self.channel=channel
        self.client=client
        self.sign=sign
        self.installation=installation
        self.archive_sha256=archive_sha256
        self.origin=origin
        self.profile=profile

    async def execute(self, action, *, resource=None, reviewed=None, operation=None, **fields):
        if resource in ('dataset','skill') and action!='query':
            return await self._author(resource,action,reviewed,**fields)
        if action not in ('artifact_identity','library','query','create','inspect','update','grant','revoke','artifact','rollback') or resource not in (None,'document','dataset'):
            raise ValueError("请核对资源和操作")
        if not all((self.app,self.channel,self.client,self.sign)):
            raise ValueError("请配置受信的 SkillPlus 宿主")
        if (action in ('create','update','rollback','grant','revoke') or (action=='artifact' and fields.get('op') in
                ('stage','promote','grant','revoke','withdraw','rollback'))) and not operation:
            raise ValueError("首次写入前请保存操作号，超时或等待索引时使用同一操作号")
        req=prepare(self.app,self.channel,dict(action=action,**fields),operation,reviewed)
        return await manage_data(self.client,self.sign,req)

    async def skill_resources(self, manifest, kind, *, offset=0, limit=20):
        """使用已验证的下载清单，在服务端按包摘要锁定本版配套资源。"""
        if not isinstance(manifest,dict) or kind not in ("bank","scene"):
            raise ValueError("请核对下载清单与资源类型")
        target={key:manifest.get(key) for key in ("skill_id","version","package_digest")}
        if (not all(isinstance(v,str) and 0<len(v)<=512 for v in target.values())
                or not re.fullmatch("[0-9a-f]{64}",target["package_digest"])
                or type(offset) is not int or not 0<=offset<=100000 or type(limit) is not int or not 1<=limit<=20):
            raise ValueError("请核对技能标识、版本、包摘要及页码")
        return await self.query_tool(dict(action="library",kind=kind,query="",offset=offset,limit=limit,target=target))

    async def read_artifact(self, doc, epoch, sha, *, scope="play"):
        """返回经过核验的单个文件。播放器只消费受限的 JSON，源码保留为不可执行文本。"""
        if scope not in ("play","source"):
            raise ValueError("请确认演示用途")
        receipt=await self.execute("artifact",doc=doc,epoch=epoch,op=scope)
        count=receipt.get("count")
        if (receipt.get("doc")!=doc or receipt.get("scope")!=scope or receipt.get("epoch")!=epoch
                or receipt.get("sha")!=sha or type(count) is not int or not 1<=count<=120):
            raise ValueError("请核对演示版本")
        parts=[]
        for index in range(count):
            part=await self.execute("artifact",doc=doc,epoch=epoch,op="chunk",
                                    ticket=receipt["ticket"],index=index)
            content=part.get("content")
            if (part.get("epoch")!=epoch or part.get("doc")!=doc or part.get("sha")!=sha
                    or part.get("count")!=count or part.get("index")!=index or not isinstance(content,str)
                    or sha256(content.encode()).hexdigest()!=part.get("digest")):
                raise ValueError("分段内容已改变")
            parts.append(content)
        text="".join(parts)
        if sha256(text.encode()).hexdigest()!=receipt["sha256"]:
            raise ValueError("请核对文件摘要")
        return json.loads(text) if scope=="play" else text

    async def query_tool(self, command):
        """只读 MCP。令牌通过 HTTP 请求头提供，不进入工具参数、结果或终端输出。"""
        if (not self.sign or not self.app or not self.channel or not isinstance(self.client,Client)
                or not isinstance(command,dict) or command.get("action") not in ("inspect","query","library")):
            raise ValueError("请为只读数据工具配置受信的 SkillPlus 客户端")
        payload=prepare(self.app,self.channel,command)
        ticket=self.sign(payload)
        call={"jsonrpc":"2.0","method":"tools/call","id":str(uuid4()),
              "params":{"name":"data.query","arguments":payload}}
        envelope=json.loads(await self.client._signed_post("/mcp",call,ticket))
        reply=envelope.get("result")
        if (envelope.get("id")!=call["id"] or envelope.get("jsonrpc")!="2.0" or "error" in envelope
                or not isinstance(reply,dict) or reply.get("isError") or not isinstance(reply.get("structuredContent"),dict)):
            raise ValueError("请核对当前身份、版本与数据工具授权")
        result=reply["structuredContent"]
        validate_reply(payload["command"],result)
        return result

    async def query_many(self, commands):
        """同一受信主体的小批只读。保留顺序、逐项状态和单次签名，文档推理及变更独立调用。"""
        if not self.sign or not self.client or not self.app or not self.channel:
            raise ValueError("请配置已授权宿主")
        items=json.loads(json.dumps(commands,allow_nan=False))
        if not isinstance(items,list) or not 1<=len(items)<=32 or any(
            not isinstance(i,dict) or i.get("action") not in {"inspect","query"} or
            "document" in i or "datasets" in i for i in items):
            raise ValueError("一批最多 32 个同用户的索引或统计查询")
        command={"action":"batch","items":items}
        payload=prepare(self.app,self.channel,command)
        result=await manage_data(self.client,self.sign,payload)
        if result["engine"]!="batch" or not isinstance(result.get("items"),list) or len(result["items"])!=len(items):
            raise ValueError("请核对批读回执")
        return result["items"]

    async def _author(self, resource, action, reviewed, *, target, root=None, base_file=None,
                      base=None, base_digest=None, visibility=None, member=None, dry_run=False,
                      examples_file=None, examples_digest=None, example_id=None, example_locale=None):
        import asyncio
        from pathlib import Path
        from zipfile import ZipFile
        from urllib.parse import urlsplit
        from contextlib import suppress
        if not self.installation:
            raise ValueError("请配置已核验的 SkillPlus 目录")
        dist=Path(self.installation).resolve(strict=True)
        archive=dist/'skillplus.zip'
        if sha256(archive.read_bytes()).hexdigest()!=self.archive_sha256:
            raise ValueError("请核对客户端发行摘要")
        module=dist/'skillplus'/'scripts'
        with ZipFile(archive) as z:
            for name in ['skillplus.ts','account.ts','share.ts','assist.ts','privacy.ts','bundles.ts','host_v1.py']:
                file=module/name
                if file.is_symlink() or file.read_bytes()!=z.read('skillplus/scripts/'+name):
                    raise ValueError("请核对已安装的客户端")
        if not isinstance(target,str) or not target or target.startswith('-'):
            raise ValueError("请指定已确认的文件或版本")
        if type(dry_run) is not bool or (dry_run and action!='share'):
            raise ValueError("仅分享支持预检")
        selecting=any(v is not None for v in (examples_file,examples_digest,example_id,example_locale))
        if selecting and (action!='pack' or resource!='skill' or not (examples_file and examples_digest and example_id)):
            raise ValueError("请在打包时提供示例文件、摘要和编号")
        if action!='share' and (visibility is not None or member is not None):
            raise ValueError("请仅在分享时指定可见性或成员")
        if action=='preview' and resource=='dataset':
            if not base_file:raise ValueError("请提供原库文件")
            args=['data-preview',target,'--base-file',str(base_file)]
        elif action=='pack':
            if not root: raise ValueError("请指定本机输出目录")
            args=['pack',target,'--root',str(root)]
            if base_file:args.extend(['--base-file',str(base_file)])
            if selecting:
                args.extend(['--examples-file',str(examples_file),'--examples-digest',examples_digest,'--example-id',example_id])
                if example_locale is not None:args.extend(['--example-locale',example_locale])
        else:
            choices={'create':'save','new_version':'save','reuse':'reuse','submit':'submit','withdraw':'withdraw'}
            if resource=='skill':choices.update(repository='repo-get',configure='repo-set',shared_version='shared-reuse',share='share',context='context')
            if resource=='dataset':choices.update(append='append',cancel='cancel')
            if action not in choices: raise ValueError("请明确选择创建新版本或追加记录")
            url=urlsplit(self.origin or '')
            if url.scheme!='https' or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ('','/'):
                raise ValueError("请指定可信 HTTPS 服务")
            cmd=('data-' if resource=='dataset' else '')+choices[action]
            args=[cmd,target,'--origin',self.origin]
            if self.profile:args.extend(['--profile',self.profile])
            if action=='share':
                if visibility not in ('public','private') or not reviewed:
                    raise ValueError("请指定分享范围和清单摘要")
                args.extend(['--'+visibility,'--reviewed',reviewed])
                if dry_run:args.append('--dry-run')
                if member is not None:
                    if visibility!='private' or not isinstance(member,str) or not re.fullmatch('[a-f0-9]{64}',member):
                        raise ValueError("请核对私有仓库成员")
                    args.extend(['--member',member])
            if action=='configure':
                if not base_file or not reviewed:raise ValueError("请提供已核对的仓库设置文件和摘要")
                args.extend(['--base-file',str(base_file),'--reviewed',reviewed])
            if action in ('create','new_version','append','cancel','submit','context'):
                if not reviewed:raise ValueError("请确认内容摘要")
                args.extend(['--reviewed',reviewed])
            if action in ('append','cancel'):
                if not (base and base_digest):raise ValueError("请核对原库回执和摘要")
                args.extend(['--base',base,'--base-digest',base_digest])
            if resource=='skill' and (action=='submit' or (action=='share' and visibility=='public')):
                if not (self.channel and self.app):raise ValueError("请选择提交渠道和应用")
                args.extend(['--channel',self.channel,'--app',self.app])
        process=await asyncio.create_subprocess_exec('node',str(module/'skillplus.ts'),*args,
            stdin=asyncio.subprocess.DEVNULL,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE,
            limit=33554432)
        try:
            out,_=await asyncio.wait_for(process.communicate(),90)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):process.terminate()
                await process.wait()
        if process.returncode:
            raise ValueError("请核对登录授权、原版本和内容摘要，更新前先检查原操作回执")
        return json.loads(out)


def receive_creator(frozen, fetch):
    """按冻结目录从宿主读取创作包。只核对字节，不安装或执行下载的代码。"""
    files = frozen["files"]
    if not files or content_digest(files) != frozen["package_digest"]:
        raise ValueError("请核对工具目录摘要")
    seen = set()
    manifest = None
    for item in files:
        name = item["path"]
        if name in seen or "\\" in name or set(name.split("/")) & {"", ".", ".."}:
            raise ValueError("请核对工具文件名称")
        seen.add(name)
        data = fetch(name)
        if sha256(data).hexdigest() != item["sha256"]:
            raise ValueError("创作包内容已变更")
        if name == "skill.json":
            manifest = json.loads(data)
    if not manifest or manifest.get("version") != frozen["version"] or manifest.get("id", manifest.get("skill_id")) != frozen["skill_id"]:
        raise ValueError("请重新确认创作包和版本")
    return manifest


async def pack_session(summary):
    """只传入已脱敏的教学方法。沿用 pack 校验，子进程不继承宿主凭据。"""
    from pathlib import Path
    from tempfile import TemporaryDirectory
    if set(summary) - {"skill_id", "version", "name", "description", "materials", "steps",
                       "database_notes", "output", "example", "recovery", "sources"}:
        raise ValueError("请移除会话原文和额外字段")
    source = dict(summary, source="session", publisher="self", category="business")
    raw = _bytes(source)
    if len(raw) > 65536:
        raise ValueError("请精简技能正文")
    with TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        path = root / "input.json"
        path.write_bytes(raw)
        script = Path(__file__).resolve().with_name("skillplus.ts")
        proc = await asyncio.create_subprocess_exec(
            "node", str(script), "pack", str(path), "--root", str(root), cwd=root,
            env={k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), 20)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        if proc.returncode:
            raise ValueError("请核对已脱敏的会话摘要、来源与正文长度")
        file = json.loads(out)["draft"]
        target = Path(file["path"]).resolve(strict=True)
        if not target.is_relative_to(root) or target.name != "draft.json":
            raise ValueError("请核对打包输出")
        data = target.read_bytes()
        if sha256(data).hexdigest() != file["sha256"]:
            raise ValueError("请核对打包摘要")
        return json.loads(data)


async def store_session(client, signer, draft):
    """只写本人私库。相同包重试时读回已有版本的扫描进度。"""
    body = {"draft": draft}
    token, _ = signer.sign({"kind": "session_private", "digest": content_digest(body)})
    result = json.loads(await client._signed_post("/v1/app/private-sessions", body, token))
    manifest = draft["manifest"]
    if (not isinstance(result, dict) or result.get("visibility") != "private"
            or result.get("scan") not in ("pending","checking","clean","error","infected")
            or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", str(result.get("id")))
            or not re.fullmatch(r"[0-9a-f]{64}", str(result.get("manifest_digest")))
            or set(result) != {"id","visibility","scan","manifest_digest","skill_id","version","package_digest"}
            or any(result.get(k) != manifest[k] for k in ("skill_id","version","package_digest"))
            or sha256(draft["archive"].encode()).hexdigest() != result["package_digest"]):
        raise ValueError("请核对私存回执")
    return result


async def workspace(client, signer, command):
    """管理本人私有资源。相同版本重试须使用原命令。"""
    token, _ = signer.sign({"kind": "workspace_private", "digest": content_digest(command)})
    result = json.loads(await client._signed_post("/v1/app/workspace", command, token))
    if not isinstance(result, dict):
        raise ValueError("资源响应无效")
    return result
