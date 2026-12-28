"""应用配置"""
from pydantic_settings import BaseSettings
from typing import List, Dict
import os


class Settings(BaseSettings):
    # Football-Data.org API
    football_api_key: str = ""
    football_api_base_url: str = "https://api.football-data.org/v4"

    # 关注的联赛
    league_ids: str = "2021,2002,2014,2019,2015,2017"

    # 数据库
    database_url: str = "sqlite:///data/football.db"

    # 预测参数（全局默认值）
    poisson_recent_matches: int = 10  # Poisson 模型考虑的近期场次数（v3：由 5 调到 10）
    poisson_half_life: float = 10.0   # 指数衰减半衰期（场）
    elo_initial_rating: float = 1500.0
    elo_home_advantage: float = 100.0  # 默认主场优势
    elo_k_factor: float = 32.0

    # 联赛特定参数表（与 docs/data/leagues.json 保持一致）
    # v3：无泄露 walk-forward 回测（2024-25 选参、2025-26 验证）后确定
    #   rho=-0.30（标准 DC，4 项 τ），poisson_weight=0.40（射正泊松+Elo）
    #   poisson_fallback_weight=0.25（射正缺失回退进球泊松），temperature=1.0
    league_params: Dict[int, dict] = {
        2021: {
            "name": "Premier League",
            "elo_home_advantage": 80,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
        2002: {
            "name": "Bundesliga",
            "elo_home_advantage": 115,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
        2014: {
            "name": "La Liga",
            "elo_home_advantage": 115,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
        2019: {
            "name": "Serie A",
            "elo_home_advantage": 60,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
        2015: {
            "name": "Ligue 1",
            "elo_home_advantage": 75,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
        2017: {
            "name": "Primeira Liga",
            "elo_home_advantage": 100,
            "dixon_coles_rho": -0.30,
            "poisson_weight": 0.40,
            "poisson_fallback_weight": 0.25,
            "temperature": 1.0,
        },
    }

    @property
    def league_id_list(self) -> List[int]:
        return [int(x.strip()) for x in self.league_ids.split(",") if x.strip()]

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"


settings = Settings()

# 如果 .env 不存在，尝试从环境变量读取
if not settings.football_api_key:
    settings.football_api_key = os.getenv("FOOTBALL_API_KEY", "")
