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
            "bind": api.bind({}, token), "binding": delivery.binding(task),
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
