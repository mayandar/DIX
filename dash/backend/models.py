from pydantic import BaseModel, Field
from typing import Optional, List
from datetime import date


class SectorNode(BaseModel):
    id: str
    name: str
    parent_id: Optional[str] = None
    children: List["SectorNode"] = []


SectorNode.model_rebuild()


class HipNode(BaseModel):
    id: str
    code: Optional[str] = None
    name: Optional[str] = None
    fullname: Optional[str] = None
    parent_id: Optional[str] = None
    level: Optional[int] = None
    children: List["HipNode"] = []


HipNode.model_rebuild()


class GeoNode(BaseModel):
    guuid: str
    name: Optional[str] = None
    code: Optional[str] = None
    dicode: Optional[str] = None
    diname: Optional[str] = None
    guuid_parent: Optional[str] = None
    lay_id: Optional[str] = None
    children: List["GeoNode"] = []


GeoNode.model_rebuild()


class AssetOption(BaseModel):
    id: str
    name: str
    sector_id: Optional[str] = None
    parent_id: Optional[str] = None


class DamageFilter(BaseModel):
    reg_id: Optional[str] = None
    sector_ids: Optional[List[str]] = None
    asset_ids: Optional[List[str]] = None
    hips_ids: Optional[List[str]] = None
    geo_ids: Optional[List[str]] = None
    date_from: Optional[date] = None
    date_to: Optional[date] = None
    bbox: Optional[List[float]] = None  # [minx, miny, maxx, maxy]


class DamageRecord(BaseModel):
    record_id: str
    sector: Optional[str]
    asset_id: str
    asset: Optional[str]
    from_date: Optional[date]
    duration: Optional[int]
    hips_code: Optional[str]
    hips_name: Optional[str]
    geo_id: Optional[str]
    geo_name: Optional[str]
    total: Optional[float]
    damage: Optional[float]
    destroyed: Optional[float]
    economic: Optional[float]


class AggregatedResult(BaseModel):
    asset_id: str
    asset_name: str
    sector_id: Optional[str] = None
    sector_name: Optional[str] = None
    geo_id: Optional[str] = None
    geo_name: Optional[str] = None
    hips_code: Optional[str] = None
    hips_name: Optional[str] = None
    period: Optional[str] = None
    total_sum: float = 0
    damaged_sum: float = 0
    destroyed_sum: float = 0
    economic_sum: float = 0
    record_count: int = 0