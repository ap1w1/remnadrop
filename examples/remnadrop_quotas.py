"""Клиент для Telegram-бота. Python 3.10+, httpx. См. QUOTAS_BOT.md."""
import hashlib
import hmac
import json
from datetime import datetime
from uuid import UUID

import httpx

GIB = 1024**3
QUOTA_EVENTS = {"node_quota.threshold", "node_quota.exhausted", "node_quota.reset"}


def package(template_uuid: str, limit_bytes: int) -> dict:
    if type(limit_bytes) is not int or not 0 <= limit_bytes <= 2**63 - 1:
        raise ValueError("Объём задаётся целым числом байт от 0 до 2^63−1")
    return {"templateUuid": str(UUID(template_uuid)), "limitBytes": str(limit_bytes)}


def remaining(group: dict) -> int:
    return max(0, int(group["limit_bytes"]) - int(group["used_bytes"]))


def find_group(groups: list[dict], template_uuid: str) -> dict | None:
    key = str(UUID(template_uuid))
    return next((g for g in groups if g.get("template_uuid") == key), None)


def verify_webhook(raw: bytes, signature: str, timestamp: str, secret: str) -> dict | None:
    """Вызывать до обработки тела. Сохраняйте id в БД для защиты от повторов."""
    if not secret or not signature or not signature.isascii():
        raise ValueError("Нет секрета или подписи")
    expected = hmac.new(secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature):
        raise ValueError("Неверная подпись")
    event = json.loads(raw)
    if event.get("scope") != "node_quota" or event.get("event") not in QUOTA_EVENTS:
        return None  # Общий URL панели принимает и другие события.
    if not timestamp or event.get("timestamp") != timestamp:
        raise ValueError("Время заголовка отличается от времени подписанного события")
    if not event.get("id") or not event.get("data", {}).get("user", {}).get("uuid"):
        raise ValueError("Событие без ID или пользователя")
    return event


class Quotas:
    """Используйте один клиент на процесс бота. Адрес панели берите из конфигурации."""

    def __init__(self, http: httpx.AsyncClient, origin: str, token: str):
        self.http = http
        url = httpx.URL(origin)
        if (url.scheme != "https" or not url.host or url.path != "/" or url.userinfo
                or url.query or url.fragment or not token):
            raise ValueError("Нужны HTTPS-адрес панели без /api и отдельный токен")
        self.base = str(url).rstrip("/") + "/api"
        self.headers = {"Authorization": f"Bearer {token}"}

    async def _request(self, method: str, path: str, body: dict | None = None):
        result = await self.http.request(
            method, self.base + path, headers=self.headers, follow_redirects=False,
            **({"json": body} if body is not None else {}),
        )
        result.raise_for_status()
        return result.json()["response"]

    @staticmethod
    def _path(user_uuid: str) -> str:
        return f"/users/{UUID(user_uuid)}/node-quotas"

    async def templates(self) -> list[dict]:
        return await self._request("GET", "/node-quotas/templates")

    async def create_user(self, username: str, telegram_id: int, expire_at: str,
                          squad_uuids: list[str], packages: list[dict]) -> dict:
        return await self._request("POST", "/users", {
            "username": username, "telegramId": telegram_id, "expireAt": expire_at,
            "trafficLimitBytes": 0, "activeInternalSquads": squad_uuids, "nodeQuotaGroups": packages,
        })

    async def groups(self, user_uuid: str) -> list[dict]:
        return await self._request("GET", self._path(user_uuid) + "/groups")

    async def status(self, user_uuid: str) -> dict:
        return await self._request("GET", self._path(user_uuid) + "/status")

    async def assign(self, user_uuid: str, template_uuid: str, limit_bytes: int) -> str:
        """Только новый пакет. Для старого лимита используйте перенос в панели."""
        result = await self._request("POST", self._path(user_uuid) + "/groups",
                                     package(template_uuid, limit_bytes))
        return result["id"]

    async def set_limit(self, user_uuid: str, group_uuid: str, template_uuid: str,
                        total_bytes: int) -> dict:
        return await self._request("PUT", self._path(user_uuid) + f"/groups/{UUID(group_uuid)}",
                                   package(template_uuid, total_bytes))

    async def extend(self, user_uuid: str, new_expiry: str) -> dict:
        if datetime.fromisoformat(new_expiry.replace("Z", "+00:00")).tzinfo is None:
            raise ValueError("Время продления должно содержать часовой пояс")
        return await self._request("PATCH", "/users", {
            "uuid": str(UUID(user_uuid)), "expireAt": new_expiry,
        })

    async def reset_group(self, user_uuid: str, group_uuid: str) -> dict:
        return await self._request("POST", self._path(user_uuid) + f"/groups/{UUID(group_uuid)}/reset")

    async def remove_group(self, user_uuid: str, group_uuid: str) -> dict:
        return await self._request("DELETE", self._path(user_uuid) + f"/groups/{UUID(group_uuid)}")
