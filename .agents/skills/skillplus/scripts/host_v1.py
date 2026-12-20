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
                limit = {"/v1/grants/list": 512 * 1024, "/v1/bindings": 64 * 1024}.get(path, 4096)
                return await self._receive(response, limit)
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            if code == 400 and path == "/v1/grants/list":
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
    async def delivery(self, token, *, selecting=False):
        headers = {"Authorization": "Bearer " + token.get_secret_value(), "Accept-Encoding": "identity"}
        try:
            async with asyncio.timeout(10), httpx.AsyncClient(
                base_url=self._origin, trust_env=False, transport=self._transport, follow_redirects=False,
            ) as http:
                yield _Delivery(http, headers, self._receive, selecting)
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
    def __init__(self, http, headers, receive, selecting):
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
        async with self._http.stream("POST", f"/v1/resources/{path}", headers=self._headers, json=payload) as response:
            return await self._receive(response, 64 * 1024 if operation == "authorize" else None, guide=self._selecting)

    async def confirm(self, payload, delivery_id, digest):
        self._http.cookies.clear()
        async with self._http.stream("POST", "/v1/resources/receipt", headers=self._headers, json={
            **payload, "delivery_id": delivery_id, "receipt_digest": digest,
        }) as response:
            return json.loads(await self._receive(response, 4096, guide=False))
