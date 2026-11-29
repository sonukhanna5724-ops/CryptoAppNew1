"""Bounded local configuration. Exchange access is public."""
import os
from dataclasses import dataclass
from pathlib import Path

SYMBOL = "BTCUSD"
HORIZONS = (5, 15)
FEATURE_VERSION = "ohlcv-v1"
POLICY_VERSION = "research-v1"


def env_int(name: str, default: int, low: int, high: int) -> int:
    value = int(os.environ.get(name, str(default)))
    if not low <= value <= high:
        raise ValueError(f"{name} must be between {low} and {high}")
    return value


@dataclass(frozen=True)
class Config:
    database: Path
    lookback_days: int
    event_days: int
    stale_seconds: int
    paper_capital: int
    train_minutes: int
    paper_risk_bps: int = 50
    paper_exposure_pct: int = 20

    @classmethod
    def load(cls) -> "Config":
        return cls(
            Path(os.environ.get("QUANT_DB", ".quant-data/signals.sqlite3")),
            env_int("QUANT_LOOKBACK_DAYS", 14, 1, 90),
            env_int("QUANT_EVENT_DAYS", 2, 1, 14),
            env_int("QUANT_STALE_SECONDS", 150, 60, 600),
            env_int("QUANT_PAPER_CAPITAL", 10_000, 100, 1_000_000_000),
            env_int("QUANT_TRAIN_MINUTES", 1440, 60, 10_080),
            env_int("QUANT_PAPER_RISK_BPS", 50, 1, 150),
            env_int("QUANT_PAPER_EXPOSURE_PCT", 20, 1, 50),
        )
