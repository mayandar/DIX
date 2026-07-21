from fastapi import APIRouter, Query
from typing import Optional, List
from app.database import fetch_all
from app.config import settings
from app.models import TreeNode

router = APIRouter(prefix="/api/trees", tags=["trees"])


def build_tree(rows, id_field="id", parent_field="parent_id", label_field="name", extra_fields=None):
    extra_fields = extra_fields or []
    nodes = {}
    roots = []

    for r in rows:
        node = TreeNode(
            id=str(r[id_field]),
            label=r[label_field] if r[label_field] else str(r[id_field]),
            parent_id=str(r[parent_field]) if r.get(parent_field) else None,
            extra={f: r.get(f) for f in extra_fields} if extra_fields else None,
        )
        nodes[node.id] = node

    for node in nodes.values():
        if node.parent_id and node.parent_id in nodes:
            nodes[node.parent_id].children.append(node)
        else:
            roots.append(node)

    # sort children/roots alphabetically for stable UI
    def sort_rec(n: TreeNode):
        n.children.sort(key=lambda c: c.label or "")
        for c in n.children:
            sort_rec(c)

    roots.sort(key=lambda n: n.label or "")
    for r in roots:
        sort_rec(r)

    return roots


@router.get("/sectors", response_model=List[TreeNode])
def get_sectors_tree():
    rows = fetch_all(
        "SELECT id, COALESCE(name, '') || ' (' || id || ')' AS name, parent_id "
        "FROM sectors ORDER BY name;"
    )
    return build_tree(rows)


@router.get("/human", response_model=List[TreeNode])
def get_human_tree(
    reg_id: Optional[str] = Query(
        None, description="Region id; defaults to settings.reg_id."
    )
):
    """
    Human-effect options available for a region, grouped by their `type`
    (e.g. deaths, injured, affected). Roots are the distinct types; each
    child is a human-effect (humaneff_id + description) linked to the
    region via the regeffects table. Used by the Sectors panel's "Human" tab.
    """
    rows = fetch_all(
        """
        SELECT humaneff_id, description, type
        FROM regeffects, humaneff
        WHERE reg_id = %s AND humaneff_id = id
        ORDER BY type;
        """,
        (reg_id or settings.reg_id,),
    )

    groups: dict = {}
    roots: List[TreeNode] = []
    for r in rows:
        type_label = r["type"] or "Other"
        gid = f"type:{type_label}"
        if gid not in groups:
            group = TreeNode(id=gid, label=type_label, parent_id=None)
            groups[gid] = group
            roots.append(group)
        groups[gid].children.append(
            TreeNode(
                id=str(r["humaneff_id"]),
                label=r["description"] or str(r["humaneff_id"]),
                parent_id=gid,
            )
        )

    roots.sort(key=lambda n: n.label or "")
    for group in roots:
        group.children.sort(key=lambda c: c.label or "")
    return roots


@router.get("/hips", response_model=List[TreeNode])
def get_hips_tree():
    """
    Tree built from `groups` where cat_id='hips2.1.0', using parent_id
    to establish hierarchy. Label = group name (falls back to fullname/code).
    """
    rows = fetch_all(
        """
        SELECT id, parent_id,
               COALESCE(name, fullname, code) AS name,
               code
        FROM groups
        WHERE cat_id = %s
        ORDER BY COALESCE(name, fullname, code);
        """,
        ("hips2.1.0",),
    )
    return build_tree(rows, extra_fields=["code"])


@router.get("/geography", response_model=List[TreeNode])
def get_geography_tree(
    reg_id: Optional[str] = Query(
        None,
        description="Region id; restricts geography to lay_id LIKE '<reg_id>%'. Defaults to settings.reg_id.",
    ),
    lay_id: Optional[str] = Query(None, description="Optionally restrict to one exact layer"),
):
    """
    Tree built from layer_data using guuid_parent -> guuid hierarchy.
    guuid is the primary key (geo_id used across the app / OGC API).

    By default only the current region's layers are returned
    (lay_id LIKE '<reg_id>%', e.g. 'COL%' matches COL_country/COL_lev1/COL_lev2).
    Passing an explicit lay_id overrides this with an exact match.
    """
    query = """
        SELECT guuid AS id, guuid_parent AS parent_id,
               COALESCE(name, diname, label, code) AS name,
               code, lay_id
        FROM layer_data
    """
    if lay_id:
        query += " WHERE lay_id = %s"
        params: tuple = (lay_id,)
    else:
        query += " WHERE lay_id LIKE %s"
        params = (f"{reg_id or settings.reg_id}%",)
    query += " ORDER BY COALESCE(name, diname, label, code);"

    rows = fetch_all(query, params)
    return build_tree(rows, extra_fields=["code", "lay_id"])


@router.get("/assets")
def get_assets(
    sector_ids: Optional[str] = Query(
        None, description="Comma separated sector ids to filter assets by"
    )
):
    """
    Returns the flat list of assets, optionally filtered by one or more
    sector ids. Used by the frontend to populate the Asset selector
    once a Sector (or several) is chosen in the Sector tree.
    """
    if sector_ids:
        ids = [s.strip() for s in sector_ids.split(",") if s.strip()]
        placeholders = ", ".join(["%s"] * len(ids))
        rows = fetch_all(
            f"""
            SELECT a.id, a.name, a.sector_id, s.name AS sector_name, a.parent_id
            FROM assets a
            JOIN sectors s ON s.id = a.sector_id
            WHERE a.sector_id IN ({placeholders})
            ORDER BY s.name, a.name;
            """,
            tuple(ids),
        )
    else:
        rows = fetch_all(
            """
            SELECT a.id, a.name, a.sector_id, s.name AS sector_name, a.parent_id
            FROM assets a
            LEFT JOIN sectors s ON s.id = a.sector_id
            ORDER BY s.name NULLS LAST, a.name;
            """
        )
    return rows