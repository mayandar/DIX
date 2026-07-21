from pydantic import BaseModel, Field
from typing import Optional, List


class TreeNode(BaseModel):
    id: str
    label: str
    parent_id: Optional[str] = None
    extra: Optional[dict] = None
    children: List["TreeNode"] = Field(default_factory=list)


TreeNode.model_rebuild()


class FilterParams(BaseModel):
    sector_ids: Optional[List[str]] = None
    asset_ids: Optional[List[str]] = None
    hips_ids: Optional[List[str]] = None
    geo_ids: Optional[List[str]] = None
    date_from: Optional[str] = None
    date_to: Optional[str] = None
    reg_id: Optional[str] = None