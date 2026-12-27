"""仅在隔离测试进程中替换外部依赖，记录真实宿主构造的请求，不建立网络连接。"""
import asyncio
import json
from pathlib import Path
import runpy
import sys
from unittest.mock import MagicMock

for name in ("httpx", "cryptography", "cryptography.exceptions", "cryptography.hazmat",
             "cryptography.hazmat.primitives", "cryptography.hazmat.primitives.asymmetric",
             "cryptography.hazmat.primitives.asymmetric.ed25519", "fastapi", "pydantic"):
    sys.modules[name] = MagicMock()
sys.modules["pydantic"].ValidationError = ValueError
host = runpy.run_path(str(Path(__file__).resolve().parents[1] / ".agents/skills/skillplus/scripts/host_v1.py"))
assert host["API_VERSION"] == 1
http = MagicMock()
transport = sys.modules["httpx"]
transport.AsyncClient.return_value.__aenter__.return_value = http
transport.HTTPError = transport.HTTPStatusError = transport.RequestError = OSError

token = MagicMock()
token.get_secret_value.return_value = "synthetic"


class Captured(BaseException):
    pass


def capture(method, path, **kwargs):
    raise Captured(method + " " + path)


async def probe():
    http.stream.side_effect = capture
    catalog = host["Catalog"].__new__(host["Catalog"])
    catalog.origin, catalog.transport, catalog.channel = "https://test.example", None, "public"
    api = host["Client"].__new__(host["Client"])
    api._origin, api._transport = catalog.origin, None
    task = "a" * 36
    async with api.delivery(token) as delivery:
        calls = {
            "catalog": catalog.catalog("web", None, 1),
            "resolve": catalog.resolve("web", "math"),
            "download": catalog.download("web", "math", "1", "hash"),
            "replay": catalog.replay("web", "math", "1", "hash", "digest"),
            "manage": api.manage({}, token), "bind": api.bind({}, token), "binding": delivery.binding(task),
            "login": api.login(token), "grants": api.grants({}, token),
            "submit": api.task("submit", None, {}, token),
            "receipt": delivery.confirm({}, "id", "digest"),
            **{a: api.task(a, task, {}, token) for a in ("renew", "status", "cancel")},
            **{a: delivery.fetch(a, {}) for a in ("papers", "authorize", "read")},
        }
        paths = {}
        for operation, request in calls.items():
            try:
                await request
            except Captured as result:
                paths[operation] = str(result)
            else:
                raise AssertionError(operation)
    assert host["valid_offer"]("id", "/v1/database-offers/id/confirm")
    print(json.dumps(paths))


asyncio.run(probe())

import hashlib
asset = {"action":"artifact","op":"promote","doc":"example","sha":"a"*64,"epoch":0}
try:
    host["prepare"]("web","public",asset)
except ValueError:
    pass
else:
    raise AssertionError("未核对变更摘要")
verified = host["prepare"]("web","public",asset,reviewed=host["content_digest"](asset))
assert verified["input_ref"]==host["content_digest"](asset)
assert hasattr(host["DataManager"],"read_artifact")

change={"action":"grant","doc":"a"*64,"epoch":1,"reader":"one"}
for changed in [dict(change,reader="other"),dict(change,epoch=2),dict(change,doc="b"*64)]:
    try:
        host["prepare"]("web","public",changed,reviewed=host["content_digest"](change))
    except ValueError:pass
    else:raise AssertionError("变更目标未重新核对")
for receipt in [{"version":1,"engine":"statistics"},{"version":1,"engine":"wiki","doc":"a"*64,"state":"grant","epoch":1}]:
    try:
        host["validate_reply"](change,receipt)
    except ValueError:pass
    else:raise AssertionError("混淆的回执不能发给宿主")

class HostError(Exception):
    def __init__(self, status):
        assert status in (403,409,502,503)
        self.status_code=status
for code,status in [(400,409),(422,409),(404,403),(429,503),(503,503)]:
    error=host["_data_error"](HostError,code)
    assert error.status_code==status and error.data_status==code

async def tool_probe():
    user=host["Client"].__new__(host["Client"])
    def sign(value):
        assert value["command"]=={"action":"inspect","doc":"b"*64}
        return token
    async def respond(path,body,ticket):
        assert path=="/mcp" and ticket is token and body["params"]["name"]=="data.query"
        assert body["jsonrpc"]=="2.0" and body["method"]=="tools/call"
        return json.dumps({"id":body["id"],"jsonrpc":"2.0","result":{"structuredContent":
            {"version":1,"engine":"wiki","doc":"b"*64,"epoch":5,"state":"ready"}}}).encode()
    user._signed_post=respond
    manager=host["DataManager"](app="web",channel="public",sign=sign,client=user)
    check=await manager.query_tool({"action":"inspect","doc":"b"*64})
    assert check["epoch"]==5
    try:await manager.query_tool({"action":"grant","doc":"b"*64})
    except ValueError:pass
    else:raise AssertionError("只读工具禁止写")
asyncio.run(tool_probe())

q={"action":"query","dataset":{"task_id":"t","binding_id":"b","scope":"s"},"document":{"doc":"d","epoch":3},"question":"手册如何处置？；单选题量？"}
wiki={"version":1,"engine":"wiki","doc":"d","epoch":3,"state":"answered"}
stats={"version":1,"engine":"statistics","metrics":{"total":2}}
reply={"version":1,"engine":"combined","evidence":wiki,"metrics":stats["metrics"]}
host["validate_reply"](q,reply)
for incomplete in [wiki,stats,dict(reply,metrics={}),dict(reply,evidence={})]:
    try:host["validate_reply"](q,incomplete)
    except ValueError:pass
    else:raise AssertionError("联合查询不可丢失一个来源")
async def retry_check():
    operations=[]
    class Transport:
        async def manage(self,data,token):
            operations.append(data["operation"])
            if len(operations)==1:raise TimeoutError()
            return json.dumps({"version":1,"engine":"wiki","doc":"a"*64,"state":"processing"})
    api=host["DataManager"](app="web",channel="public",client=Transport(),sign=lambda body:token)
    change=dict(action="update",doc="a"*64,base_sha="b"*64,epoch=2,title="示例",content="验证")
    options=dict(**change,reviewed=host["content_digest"](change))
    try:await api.execute(**options)
    except ValueError:pass
    else:raise AssertionError("写入必须保留操作号")
    saved="a"*36
    try:await api.execute(**options,operation=saved)
    except TimeoutError:pass
    for i in range(2):
        assert (await api.execute(**options,operation=saved))["state"]=="processing"
    assert operations==[saved]*3
asyncio.run(retry_check())

async def check_resource_versions():
    async def receive(*args, **kwargs):
        return b"{}"
    for version in (1, 2):
        request = MagicMock()
        delivery = host["_Delivery"](request, {}, receive, False, *([2] if version == 2 else []))
        for operation in ("authorize", "read", "papers"):
            await delivery.fetch(operation, {})
        await delivery.confirm({}, "delivery", "digest")
        assert [item.args[1] for item in request.stream.call_args_list] == [
            f"/v{version}/resources/authorize", f"/v{version}/resources/read",
            "/v1/resources/interview-papers", f"/v{version}/resources/receipt",
        ]

asyncio.run(check_resource_versions())

async def check_share_commands():
    from hashlib import sha256
    from tempfile import TemporaryDirectory
    from unittest.mock import AsyncMock, patch
    from zipfile import ZipFile
    with TemporaryDirectory() as folder:
        base = Path(folder)
        scripts = Path(__file__).resolve().parents[1] / ".agents/skills/skillplus/scripts"
        archive = base / "skillplus.zip"
        with ZipFile(archive, "w") as z:
            for name in ["skillplus.ts", "account.ts", "share.ts", "assist.ts", "privacy.ts", "bundles.ts", "host_v1.py"]:
                data = (scripts / name).read_bytes()
                file = base / "skillplus/scripts" / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
                z.writestr("skillplus/scripts/" + name, data)
        manager = host["DataManager"](installation=base, archive_sha256=sha256(archive.read_bytes()).hexdigest(),
            origin="https://example.org", app="web", channel="public", profile="c"*32)
        target = "a0000000-0000-4000-8000-000000000000"
        proc = MagicMock(returncode=0)
        proc.communicate = AsyncMock(return_value=(b"{}", b""))
        with patch("asyncio.create_subprocess_exec", return_value=proc) as launch:
            for visibility in ["public", "private"]:
                options = {"member":"a"*64} if visibility == "private" else {}
                await manager.execute("share", resource="skill", reviewed="b"*64, target=target, visibility=visibility, **options)
                args = launch.call_args.args[2:]
                assert args[:2] == ("share", target)
                assert ("--private" in args) == ("--member" in args) == (visibility == "private")
                assert ("--public" in args) == ("--channel" in args) == (visibility == "public")
            for params in [{}, {"visibility":"internal"}, {"visibility":"public","member":"a"*64}]:
                try:
                    await manager.execute("share", resource="skill", reviewed="b"*64, target=target, **params)
                except ValueError:
                    pass
                else:
                    raise AssertionError("必须明确选择允许的分享范围")
            assert launch.call_count == 2
            await manager.execute("context", resource="skill", target=str(base / "request.json"), reviewed="b"*64)
            assert list(launch.call_args.args[2:]) == [
                "context", str(base / "request.json"), "--origin", "https://example.org",
                "--profile", "c"*32, "--reviewed", "b"*64]
            await manager.execute("share", resource="skill", reviewed="b"*64, target=target, visibility="public", dry_run=True)
            assert "--dry-run" in launch.call_args.args
            await manager.execute("pack", resource="skill", target=target, root=folder, examples_file="examples.json",
                                  examples_digest="a"*64, example_id="basic", example_locale="zh-CN")
            assert launch.call_args.args[-8:] == ("--examples-file","examples.json","--examples-digest","a"*64,
                                                 "--example-id","basic","--example-locale","zh-CN")

asyncio.run(check_share_commands())
