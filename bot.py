from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import aiohttp
import discord
from discord import app_commands
from discord.ext import commands

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
LOGGER = logging.getLogger("discord-sheets-railway")
MAX_AMOUNT = 1_000_000_000


class ConfigError(RuntimeError):
    pass


class StoreError(RuntimeError):
    pass


def required_env(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ConfigError(f"Не заполнена переменная {name}")
    return value


def env_int(name: str, default: int = 0) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} должна быть целым числом") from exc


def env_float(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw.replace(",", "."))
    except ValueError as exc:
        raise ConfigError(f"{name} должна быть числом") from exc


def env_ids(name: str) -> set[int]:
    raw = os.getenv(name, "").strip()
    if not raw:
        return set()
    result: set[int] = set()
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        try:
            result.add(int(item))
        except ValueError as exc:
            raise ConfigError(f"Неверный Discord ID в {name}: {item}") from exc
    return result


def normalize(value: str) -> str:
    return re.sub(r"\s+", " ", value.strip()).casefold()


def money(value: float | int | None) -> str:
    number = float(value or 0)
    if number.is_integer():
        return f"{int(number):,}".replace(",", " ")
    return f"{number:,.2f}".replace(",", " ")


@dataclass(frozen=True)
class Settings:
    discord_token: str
    guild_id: int
    channel_id: int
    allowed_roles: set[int]
    apps_script_url: str
    apps_script_secret: str
    timezone: ZoneInfo
    employee_share: float
    expected_year: int
    expected_month: int

    @classmethod
    def load(cls) -> "Settings":
        try:
            timezone = ZoneInfo(os.getenv("TIMEZONE", "Europe/Berlin").strip())
        except ZoneInfoNotFoundError as exc:
            raise ConfigError("Неверная TIMEZONE") from exc

        share = env_float("EMPLOYEE_SHARE", 0.40)
        if not 0 <= share <= 1:
            raise ConfigError("EMPLOYEE_SHARE должна быть от 0 до 1")

        guild_id = env_int("DISCORD_GUILD_ID")
        channel_id = env_int("DISCORD_CHANNEL_ID")
        if guild_id <= 0 or channel_id <= 0:
            raise ConfigError("DISCORD_GUILD_ID и DISCORD_CHANNEL_ID должны быть заполнены")

        url = required_env("APPS_SCRIPT_URL")
        if not url.startswith("https://script.google.com/") or not url.endswith("/exec"):
            raise ConfigError("APPS_SCRIPT_URL должен начинаться с https://script.google.com/ и оканчиваться /exec")

        return cls(
            discord_token=required_env("DISCORD_TOKEN"),
            guild_id=guild_id,
            channel_id=channel_id,
            allowed_roles=env_ids("ALLOWED_ROLE_IDS"),
            apps_script_url=url,
            apps_script_secret=required_env("APPS_SCRIPT_SECRET"),
            timezone=timezone,
            employee_share=share,
            expected_year=env_int("EXPECTED_YEAR", 0),
            expected_month=env_int("EXPECTED_MONTH", 0),
        )


class AppsScriptClient:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.session: aiohttp.ClientSession | None = None
        self.write_lock = asyncio.Lock()

    async def start(self) -> None:
        timeout = aiohttp.ClientTimeout(total=30)
        self.session = aiohttp.ClientSession(timeout=timeout, headers={"User-Agent": "DiscordSheetsRailwayBot/1.0"})

    async def close(self) -> None:
        if self.session and not self.session.closed:
            await self.session.close()

    async def request(self, action: str, **payload: Any) -> dict[str, Any]:
        if self.session is None:
            raise StoreError("HTTP-клиент ещё не запущен")

        body = {
            "secret": self.settings.apps_script_secret,
            "action": action,
            **payload,
        }
        try:
            async with self.session.post(
                self.settings.apps_script_url,
                json=body,
                allow_redirects=True,
            ) as response:
                text = await response.text()
                if response.status >= 400:
                    raise StoreError(f"Apps Script вернул HTTP {response.status}: {text[:180]}")
        except asyncio.TimeoutError as exc:
            raise StoreError("Google Apps Script не ответил за 30 секунд") from exc
        except aiohttp.ClientError as exc:
            raise StoreError("Не удалось соединиться с Google Apps Script") from exc

        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            raise StoreError(f"Apps Script вернул не JSON: {text[:180]}") from exc

        if not isinstance(data, dict):
            raise StoreError("Apps Script вернул неправильный формат")
        if not data.get("ok"):
            raise StoreError(str(data.get("error") or "Неизвестная ошибка Apps Script"))
        return data

    def base_payload(self, interaction: discord.Interaction, now: datetime) -> dict[str, Any]:
        return {
            "interactionId": str(interaction.id),
            "guildId": str(interaction.guild_id or ""),
            "channelId": str(interaction.channel_id or ""),
            "userId": str(interaction.user.id),
            "userName": getattr(interaction.user, "global_name", None) or str(interaction.user),
            "date": {
                "year": now.year,
                "month": now.month,
                "day": now.day,
                "iso": now.strftime("%Y-%m-%d"),
                "timeZone": str(self.settings.timezone),
            },
            "employeeShare": self.settings.employee_share,
            "expectedYear": self.settings.expected_year or now.year,
            "expectedMonth": self.settings.expected_month or now.month,
        }

    async def add(self, interaction: discord.Interaction, player: str, amount: int, comment: str) -> dict[str, Any]:
        now = datetime.now(self.settings.timezone)
        payload = self.base_payload(interaction, now)
        payload.update(player=player, amount=amount, comment=comment)
        async with self.write_lock:
            return await self.request("add", **payload)

    async def total(self, interaction: discord.Interaction, player: str) -> dict[str, Any]:
        now = datetime.now(self.settings.timezone)
        payload = self.base_payload(interaction, now)
        payload.update(player=player)
        return await self.request("total", **payload)

    async def status(self, interaction: discord.Interaction | None = None) -> dict[str, Any]:
        now = datetime.now(self.settings.timezone)
        if interaction is None:
            payload = {
                "interactionId": "startup-check",
                "guildId": str(self.settings.guild_id),
                "channelId": str(self.settings.channel_id),
                "userId": "startup",
                "userName": "startup",
                "date": {"year": now.year, "month": now.month, "day": now.day},
                "employeeShare": self.settings.employee_share,
                "expectedYear": self.settings.expected_year or now.year,
                "expectedMonth": self.settings.expected_month or now.month,
            }
        else:
            payload = self.base_payload(interaction, now)
        return await self.request("status", **payload)


def load_players() -> list[str]:
    path = Path(__file__).with_name("players.json")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError("Не удалось прочитать players.json") from exc
    if not isinstance(data, list):
        raise ConfigError("players.json должен содержать JSON-массив")
    players = [str(item).strip() for item in data if str(item).strip()]
    if not players:
        raise ConfigError("players.json пуст")
    return players


settings = Settings.load()
players = load_players()
store = AppsScriptClient(settings)


class SheetsBot(commands.Bot):
    def __init__(self) -> None:
        intents = discord.Intents.none()
        intents.guilds = True
        super().__init__(command_prefix=commands.when_mentioned, intents=intents)

    async def setup_hook(self) -> None:
        await store.start()
        await store.status()
        guild = discord.Object(id=settings.guild_id)
        self.tree.copy_global_to(guild=guild)
        synced = await self.tree.sync(guild=guild)
        LOGGER.info("Синхронизировано slash-команд: %d", len(synced))

    async def close(self) -> None:
        await store.close()
        await super().close()


bot = SheetsBot()


async def allowed(interaction: discord.Interaction) -> bool:
    if interaction.guild_id != settings.guild_id:
        await interaction.response.send_message("❌ Эта команда работает только на настроенном сервере.", ephemeral=True)
        return False
    if interaction.channel_id != settings.channel_id:
        await interaction.response.send_message(
            f"❌ Используй команду только в канале <#{settings.channel_id}>.",
            ephemeral=True,
        )
        return False
    if settings.allowed_roles:
        member_roles = {role.id for role in getattr(interaction.user, "roles", [])}
        if not member_roles.intersection(settings.allowed_roles):
            await interaction.response.send_message("❌ У тебя нет разрешённой роли.", ephemeral=True)
            return False
    return True


async def player_choices(current: str) -> list[app_commands.Choice[str]]:
    query = normalize(current)
    result = [name for name in players if not query or query in normalize(name)]
    return [app_commands.Choice(name=name[:100], value=name) for name in result[:25]]


@bot.tree.command(name="работа", description="Прибавить сумму игроку за сегодняшний день")
@app_commands.describe(
    player="Выбери ник игрока",
    amount="Сумма, которая прибавится к текущей сумме за день",
    comment="Необязательный комментарий для журнала",
)
@app_commands.rename(player="игрок", amount="сумма", comment="комментарий")
async def work(
    interaction: discord.Interaction,
    player: str,
    amount: app_commands.Range[int, 1, MAX_AMOUNT],
    comment: str = "",
) -> None:
    if not await allowed(interaction):
        return
    if player not in players:
        await interaction.response.send_message("❌ Выбери игрока из подсказанного списка.", ephemeral=True)
        return

    await interaction.response.defer(ephemeral=True, thinking=True)
    try:
        result = await store.add(interaction, player, int(amount), comment.strip())
    except StoreError as exc:
        LOGGER.exception("Ошибка записи")
        await interaction.followup.send(f"❌ {exc}", ephemeral=True)
        return

    prefix = "⚠️ Эта операция уже была обработана — повторно сумма не добавлена." if result.get("duplicate") else "✅ Сумма добавлена."
    await interaction.followup.send(
        "\n".join([
            prefix,
            f"**Игрок:** {player}",
            f"**Добавлено:** {money(result.get('addedAmount', amount))}",
            f"**Было за день:** {money(result.get('oldTotal'))}",
            f"**Стало за день:** {money(result.get('newTotal'))}",
            f"**Сотруднику 40%:** {money(result.get('employeeAmount'))}",
            f"**Всего за месяц:** {money(result.get('monthTotal'))}",
            f"**Ячейка:** `{result.get('cell', '?')}`",
        ]),
        ephemeral=True,
    )


@work.autocomplete("player")
async def work_autocomplete(interaction: discord.Interaction, current: str) -> list[app_commands.Choice[str]]:
    return await player_choices(current)


@bot.tree.command(name="итог", description="Показать итог игрока за сегодня и за месяц")
@app_commands.describe(player="Выбери ник игрока")
@app_commands.rename(player="игрок")
async def total(interaction: discord.Interaction, player: str) -> None:
    if not await allowed(interaction):
        return
    if player not in players:
        await interaction.response.send_message("❌ Выбери игрока из подсказанного списка.", ephemeral=True)
        return

    await interaction.response.defer(ephemeral=True, thinking=True)
    try:
        result = await store.total(interaction, player)
    except StoreError as exc:
        await interaction.followup.send(f"❌ {exc}", ephemeral=True)
        return

    await interaction.followup.send(
        "\n".join([
            f"📊 **Итог: {player}**",
            f"**За сегодня:** {money(result.get('dayTotal'))}",
            f"**Сотруднику 40% за сегодня:** {money(result.get('employeeDayAmount'))}",
            f"**За месяц:** {money(result.get('monthTotal'))}",
            f"**Сотруднику 40% за месяц:** {money(result.get('employeeMonthAmount'))}",
            f"**Ячейка:** `{result.get('cell', '?')}`",
        ]),
        ephemeral=True,
    )


@total.autocomplete("player")
async def total_autocomplete(interaction: discord.Interaction, current: str) -> list[app_commands.Choice[str]]:
    return await player_choices(current)


@bot.tree.command(name="состояние", description="Проверить Discord-бота и соединение с Google Таблицей")
async def status(interaction: discord.Interaction) -> None:
    if not await allowed(interaction):
        return
    await interaction.response.defer(ephemeral=True, thinking=True)
    try:
        result = await store.status(interaction)
    except StoreError as exc:
        await interaction.followup.send(f"❌ {exc}", ephemeral=True)
        return
    await interaction.followup.send(
        "\n".join([
            "✅ **Бот работает.**",
            f"**Google Таблица:** {result.get('spreadsheetName', 'подключена')}",
            f"**Лист:** {result.get('workSheetName', 'Учёт работы')}",
            f"**Часовой пояс:** {settings.timezone}",
        ]),
        ephemeral=True,
    )


@bot.event
async def on_ready() -> None:
    LOGGER.info("Бот вошёл как %s (ID: %s)", bot.user, getattr(bot.user, "id", "?"))


if __name__ == "__main__":
    try:
        bot.run(settings.discord_token, log_handler=None)
    except ConfigError:
        LOGGER.exception("Ошибка настроек")
        raise
