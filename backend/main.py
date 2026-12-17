import asyncio
import hashlib
import json
import os
import string
import random
from datetime import datetime

import re
import base64
import urllib.request
from contextlib import asynccontextmanager
from typing import AsyncGenerator, Optional, Dict, Any, List, Tuple
import rasterio

from fastapi import Depends, FastAPI, HTTPException, Request, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

# Import your GIS loading function here
# Example: from load_gis_data import load_all_gis_layers


import sys
import subprocess

async def run_data_ingestion():
    """Background task to load spatial data into PostGIS without delaying port startup."""
    print("Starting background GIS data ingestion...")
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "import_local_maps.py",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT
        )
        # Log the output so we can see progress in the deployment logs
        while True:
            line = await process.stdout.readline()
            if not line:
                break
            print(line.decode("utf-8").strip())
            
        await process.wait()
        print(f"Background data ingestion completed with code {process.returncode}")
        invalidate_layer_caches()
    except Exception as e:
            print(f"Error during background data ingestion: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: spawn data ingestion as a background task
    asyncio.create_task(run_data_ingestion())
    yield
    # Shutdown logic (if any)


app = FastAPI(title="Bangladesh Webmap API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Handle DATABASE_URL natively injected by Render or setup_db.py
env_db_url = os.getenv("DATABASE_URL")
if env_db_url:
    # SQLAlchemy asyncpg requires 'postgresql+asyncpg://' instead of 'postgres://' or 'postgresql://'
    if env_db_url.startswith("postgres://"):
        DATABASE_URL = env_db_url.replace("postgres://", "postgresql+asyncpg://", 1)
    elif env_db_url.startswith("postgresql://"):
        DATABASE_URL = env_db_url.replace("postgresql://", "postgresql+asyncpg://", 1)
    else:
        DATABASE_URL = env_db_url
else:
    # Fallback to manual construction
    DB_USER = os.getenv("POSTGRES_USER", "postgres")
    DB_PASS = os.getenv("POSTGRES_PASSWORD", "postgres")
    DB_HOST = os.getenv("POSTGRES_HOST", "localhost")
    DB_PORT = os.getenv("POSTGRES_PORT", "5432")
    DB_NAME = os.getenv("POSTGRES_DB", "webmap")
    DATABASE_URL = f"postgresql+asyncpg://{DB_USER}:{DB_PASS}@{DB_HOST}:{DB_PORT}/{DB_NAME}"

engine = create_async_engine(
    DATABASE_URL, 
    pool_pre_ping=True,
    pool_recycle=300,
    pool_size=10,
    max_overflow=20,
    connect_args={
        "command_timeout": 60
    },
    echo=False
)

# Standardized SQLAlchemy 2.0 Async Session Factory
async_session_maker = async_sessionmaker(engine, expire_on_commit=False)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with async_session_maker() as session:
        yield session


def slugify(text_val: str) -> str:
    text_val = text_val.strip().lower()
    text_val = re.sub(r"[^a-z0-9]+", "_", text_val)
    return text_val.strip("_")


# RHD DESC (Data Exchange System for Coordination) Server Interoperability
def get_desc_candidate_urls() -> List[str]:
    """Ordered candidate base URLs for RHD DESC backend (explicit env, local dev, Docker mesh, production)."""
    candidates = []
    explicit = os.getenv("DESC_BASE_URL") or os.getenv("ADDS_BASE_URL")
    if explicit:
        candidates.append(explicit.strip().rstrip("/"))
    # Local development & Docker internal bridge fallbacks
    for fallback in (
        "http://127.0.0.1:8787",
        "http://rhd-acqform:8787",
        "https://acqform.rhdbridge.com",
    ):
        if fallback not in candidates:
            candidates.append(fallback)
    return candidates

DESC_BASE_URL = get_desc_candidate_urls()[0]
ADDS_BASE_URL = DESC_BASE_URL

def fetch_from_desc(path: str, method: str = "GET", json_body: Optional[Dict[str, Any]] = None, timeout: int = 8) -> Tuple[int, bytes, str]:
    """Resilient HTTP client targeting RHD DESC across candidate local/Docker/production endpoints."""
    last_err = None
    data_bytes = json.dumps(json_body).encode("utf-8") if json_body is not None else None
    for base in get_desc_candidate_urls():
        url = f"{base}{path}"
        headers = {"User-Agent": "RHD-Webmap-Portal"}
        if data_bytes is not None:
            headers["Content-Type"] = "application/json"
        try:
            req = urllib.request.Request(url, data=data_bytes, headers=headers, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return (resp.status, resp.read(), base)
        except urllib.error.HTTPError as he:
            # Definitive HTTP status from an active DESC server (e.g. 401 or 404) - do not try unrelated hosts
            return (he.code, he.read(), base)
        except Exception as e:
            last_err = e
            continue
    raise RuntimeError(f"Could not reach RHD DESC server ({path}): {last_err}")

async def fetch_from_desc_async(path: str, method: str = "GET", json_body: Optional[Dict[str, Any]] = None, timeout: int = 8) -> Tuple[int, bytes, str]:
    """Non-blocking wrapper around fetch_from_desc so FastAPI's asyncio event loop never stalls."""
    return await asyncio.to_thread(fetch_from_desc, path, method, json_body, timeout)

def load_auth_accounts() -> Dict[str, Dict[str, Any]]:
    """Loads authenticated accounts for Webmaster and Bridge Design Divisions 1, 2, and 3 (unified with RHD DESC)."""
    accounts = {
        "webmaster": {
            "password": "webmaster_password_now",
            "role": "WEBMASTER",
            "bdd_division": None,
            "full_name": "RHD Central Webmaster",
            "designation": "Webmaster",
        },
        "ee_bdd1": {
            "password": "ee_bdd1_rhd_bridge_2026",
            "role": "BDD_1",
            "desc_role": "BDD_EE",
            "bdd_division": 1,
            "full_name": "Executive Engineer, Bridge Design Division-1",
            "designation": "Executive Engineer, Bridge Design Division-1",
        },
        "sde_bdd1": {
            "password": "sde_bdd1_rhd_bridge_2026",
            "role": "BDD_1",
            "desc_role": "BDD_SDE",
            "bdd_division": 1,
            "full_name": "Sub-Divisional Engineer, Bridge Design Division-1",
            "designation": "Sub-Divisional Engineer, Bridge Design Division-1",
        },
        "ee_bdd2": {
            "password": "bdd2_rhd_bridge_2026",
            "role": "BDD_2",
            "desc_role": "BDD_EE",
            "bdd_division": 2,
            "full_name": "Executive Engineer, Bridge Design Division-2",
            "designation": "Executive Engineer, Bridge Design Division-2",
        },
        "sde_bdd2": {
            "password": "sde_bdd2_rhd_bridge_2026",
            "role": "BDD_2",
            "desc_role": "BDD_SDE",
            "bdd_division": 2,
            "full_name": "Sub-Divisional Engineer, Bridge Design Division-2",
            "designation": "Sub-Divisional Engineer, Bridge Design Division-2",
        },
        "ee_bdd3": {
            "password": "bdd3_rhd_bridge_2026",
            "role": "BDD_3",
            "desc_role": "BDD_EE",
            "bdd_division": 3,
            "full_name": "Executive Engineer, Bridge Design Division-3",
            "designation": "Executive Engineer, Bridge Design Division-3",
        },
        "sde_bdd3": {
            "password": "sde_bdd3_rhd_bridge_2026",
            "role": "BDD_3",
            "desc_role": "BDD_SDE",
            "bdd_division": 3,
            "full_name": "Sub-Divisional Engineer, Bridge Design Division-3",
            "designation": "Sub-Divisional Engineer, Bridge Design Division-3",
        },
    }

    env_bdd_specs = [
        ("EE_BDD1_USERNAME", "EE_BDD1_PASSWORD", "BDD_1", "BDD_EE", 1, "Executive Engineer, Bridge Design Division-1"),
        ("SDE_BDD1_USERNAME", "SDE_BDD1_PASSWORD", "BDD_1", "BDD_SDE", 1, "Sub-Divisional Engineer, Bridge Design Division-1"),
        ("EE_BDD2_USERNAME", "EE_BDD2_PASSWORD", "BDD_2", "BDD_EE", 2, "Executive Engineer, Bridge Design Division-2"),
        ("SDE_BDD2_USERNAME", "SDE_BDD2_PASSWORD", "BDD_2", "BDD_SDE", 2, "Sub-Divisional Engineer, Bridge Design Division-2"),
        ("EE_BDD3_USERNAME", "EE_BDD3_PASSWORD", "BDD_3", "BDD_EE", 3, "Executive Engineer, Bridge Design Division-3"),
        ("SDE_BDD3_USERNAME", "SDE_BDD3_PASSWORD", "BDD_3", "BDD_SDE", 3, "Sub-Divisional Engineer, Bridge Design Division-3"),
    ]

    # Read from os.environ
    if os.getenv("WEBMASTER_USERNAME"):
        u = os.getenv("WEBMASTER_USERNAME")
        p = os.getenv("WEBMASTER_PASSWORD", "")
        accounts[u] = {"password": p, "role": "WEBMASTER", "bdd_division": None, "full_name": "RHD Central Webmaster", "designation": "Webmaster"}
    for u_key, p_key, role_name, desc_role, bdd_num, desig in env_bdd_specs:
        if os.getenv(u_key):
            accounts[os.getenv(u_key)] = {
                "password": os.getenv(p_key, ""),
                "role": role_name,
                "desc_role": desc_role,
                "bdd_division": bdd_num,
                "full_name": desig,
                "designation": desig,
            }

    # Read from .env file directly for resilience
    env_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".env"))
    if os.path.exists(env_path):
        try:
            with open(env_path, "r", encoding="utf-8") as ef:
                kv = {}
                for line in ef:
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    if "=" in line:
                        k, v = line.split("=", 1)
                        kv[k.strip().upper()] = v.strip().strip("'").strip('"')

                if "WEBMASTER_USERNAME" in kv and "WEBMASTER_PASSWORD" in kv:
                    accounts[kv["WEBMASTER_USERNAME"]] = {
                        "password": kv["WEBMASTER_PASSWORD"],
                        "role": "WEBMASTER",
                        "bdd_division": None,
                        "full_name": "RHD Central Webmaster",
                        "designation": "Webmaster",
                    }
                for u_key, p_key, role_name, desc_role, bdd_num, desig in env_bdd_specs:
                    if u_key in kv and p_key in kv:
                        accounts[kv[u_key]] = {
                            "password": kv[p_key],
                            "role": role_name,
                            "desc_role": desc_role,
                            "bdd_division": bdd_num,
                            "full_name": desig,
                            "designation": desig,
                        }
        except Exception:
            pass

    return accounts

def get_auth_user_from_header(auth_header: Optional[str]) -> Optional[Dict[str, Any]]:
    """
    Decodes Basic Auth header and authenticates either:
      1. Built-in Webmap static accounts (webmaster, bdd_1, bdd_2, bdd_3 from .env)
      2. Active RHD DESC officer accounts via /api/exchange/webmap/auth-verify
         (Supreme, Webmaster, BDD EE/SDE, Circle/Zone leaders, and Field Division officers).
    """
    if not isinstance(auth_header, str) or not auth_header.startswith("Basic "):
        return None
    try:
        encoded = auth_header.split(" ", 1)[1].strip()
        decoded = base64.b64decode(encoded).decode("utf-8")
        username, password = decoded.split(":", 1)
    except Exception:
        return None

    # 1. Check Webmap static / .env accounts first
    accounts = load_auth_accounts()
    user_info = accounts.get(username)
    if user_info and user_info["password"] == password:
        return {"username": username, **user_info}

    # 2. Verify live against RHD DESC officer directory
    try:
        status_code, body, _ = fetch_from_desc(
            "/api/exchange/webmap/auth-verify",
            method="POST",
            json_body={"username": username, "password": password},
            timeout=5
        )
        if status_code == 200:
            desc_user = json.loads(body.decode("utf-8"))
            if desc_user.get("status") == "AUTHENTICATED":
                return desc_user
    except Exception as e:
        print(f"Notice: RHD DESC credential verification skipped/unavailable: {e}")

    return None

async def get_auth_user_from_header_async(auth_header: Optional[str]) -> Optional[Dict[str, Any]]:
    """Non-blocking auth check (avoids blocking the event loop on remote DESC verification)."""
    return await asyncio.to_thread(get_auth_user_from_header, auth_header)

CACHED_LAYERS = None
CACHED_LAYERS_MTIME: Optional[float] = None
STATIC_LAYER_CACHE: Dict[str, Tuple[bytes, str]] = {}
DYNAMIC_VECTOR_TABLES = {"awaiting_borelogs", "appended_borelogs"}

def invalidate_layer_caches() -> None:
    """Clears in-memory layer manifest and pre-serialized GeoJSON caches."""
    global CACHED_LAYERS, CACHED_LAYERS_MTIME
    CACHED_LAYERS = None
    CACHED_LAYERS_MTIME = None
    STATIC_LAYER_CACHE.clear()

def load_base_layers() -> List[Dict[str, Any]]:
    """Parses Maps/map_list.md into the base layer catalog (mtime-cached, no FastAPI Header dependencies)."""
    global CACHED_LAYERS, CACHED_LAYERS_MTIME
    md_path = os.path.join(
        os.path.dirname(__file__),
        "..",
        "Maps",
        "map_list.md",
    )
    current_mtime = os.path.getmtime(md_path) if os.path.exists(md_path) else None
    if CACHED_LAYERS is not None and current_mtime == CACHED_LAYERS_MTIME:
        return CACHED_LAYERS
    layers = []
    if os.path.exists(md_path):
        with open(md_path, "r", encoding="utf-8") as f:
            lines = f.readlines()
        for line in lines:
            line = line.strip()
            if (
                not line
                or line.lower().startswith("| file name")
                or line.lower().startswith("|file name")
                or line.startswith("|-") or "---" in line
                or not line.startswith("|")
            ):
                continue
            parts = [p.strip() for p in line.split("|")[1:-1]]
            if len(parts) >= 2:
                layer_name = parts[1]
                table_name = slugify(layer_name)
                tab_name = parts[2] if len(parts) >= 3 and parts[2] else "Uncategorized"
                show_first = (parts[3].strip().lower() in ["yes", "y"]) if len(parts) >= 4 else False
                layer_type = parts[4].strip() if len(parts) >= 5 else "Vector"
                data_type = parts[5].strip() if len(parts) >= 6 else ""
                transparency_str = parts[6].strip() if len(parts) >= 7 else ""
                transparency = None
                if transparency_str:
                    try:
                        transparency = float(transparency_str)
                    except ValueError:
                        pass
                
                derive = parts[7].strip() if len(parts) >= 8 else ""
                units = parts[8].strip() if len(parts) >= 9 else ""
                estimate = (parts[9].strip().lower() in ["yes", "y"]) if len(parts) >= 10 else False
                credit_page = parts[10].strip() if len(parts) >= 11 else ""
                zoom_level = parts[11].strip() if len(parts) >= 12 else ""
                classify_with = parts[12].strip() if len(parts) >= 13 else ""
                search_on = parts[13].strip() if len(parts) >= 14 else ""
                map_from_legends = (parts[14].strip().lower() in ["yes", "y", "true", "1"]) if len(parts) >= 15 else False
                
                filename = parts[0]
                rendered_filename = None
                color_map = []
                
                if layer_type.lower() == "raster":
                    maps_dir = os.path.join(os.path.dirname(__file__), "..", "Maps")
                    base_name, _ = os.path.splitext(filename)
                    base_norm = base_name.replace("_", " ")
                    if os.path.exists(maps_dir):
                        for f in os.listdir(maps_dir):
                            f_norm = f.replace("_", " ")
                            if f_norm.startswith(base_norm + "-Rendered"):
                                rendered_filename = f
                                break
                    if not rendered_filename:
                        rendered_filename = base_name + "-Rendered.tif"
                        
                    # Parse color map if exists
                    color_map_path = os.path.join(maps_dir, base_name + "-color_map.txt")
                    if os.path.exists(color_map_path):
                        with open(color_map_path, "r", encoding="utf-8") as cmf:
                            lines_cm = cmf.readlines()
                            passed_interp = False
                            for cm_line in lines_cm:
                                cm_line = cm_line.strip()
                                if not cm_line or cm_line.startswith("#"):
                                    continue
                                if cm_line.startswith("INTERPOLATION:"):
                                    passed_interp = True
                                    continue
                                if passed_interp:
                                    cm_parts = cm_line.split(",")
                                    if len(cm_parts) >= 6:
                                        r, g, b, a = cm_parts[1].strip(), cm_parts[2].strip(), cm_parts[3].strip(), cm_parts[4].strip()
                                        legend_name = ",".join(cm_parts[5:]).strip()
                                        color_map.append({
                                            "color": f"rgba({r}, {g}, {b}, {float(a)/255:.2f})",
                                            "label": legend_name
                                        })
                
                layers.append({
                    "name": layer_name, 
                    "table": table_name, 
                    "tab": tab_name, 
                    "show_first": show_first,
                    "type": layer_type,
                    "datatype": data_type,
                    "transparency": transparency,
                    "derive": derive,
                    "units": units,
                    "estimate": estimate,
                    "filename": filename,
                    "rendered_filename": rendered_filename,
                    "color_map": color_map if layer_type.lower() == "raster" else None,
                    "credit_page": credit_page,
                    "zoom_level": zoom_level,
                    "classify_with": classify_with,
                    "search_on": search_on,
                    "map_from_legends": map_from_legends
                })
    base_layers = list(layers)
    CACHED_LAYERS = base_layers
    CACHED_LAYERS_MTIME = current_mtime
    return base_layers

@app.get("/api/layers")
async def get_layers(authorization: Optional[str] = Header(None)):
    base_layers = load_base_layers()

    # Check if caller is authenticated (Webmaster, BDD-1/2/3, or RHD DESC Field Division / Circle / Zone officer)
    user = await get_auth_user_from_header_async(authorization)
    demand_layers = []
    if user:
        try:
            status_code, body, _ = await fetch_from_desc_async("/api/exchange/webmap/layers", timeout=6)
            if status_code == 200:
                raw_dl = json.loads(body.decode("utf-8"))
                if user.get("role") == "WEBMASTER":
                    demand_layers = raw_dl
                elif user.get("bdd_division") in (1, 2, 3):
                    demand_layers = [l for l in raw_dl if l.get("bdd_division") == user["bdd_division"]]
        except Exception as e:
            print(f"Notice: Failed to fetch demand layers from RHD DESC: {e}")

    return base_layers + demand_layers

@app.get("/api/about_us")
async def get_about_us():
    file_path = os.path.join(os.path.dirname(__file__), "..", "about_us.md")
    if os.path.exists(file_path):
        with open(file_path, "r", encoding="utf-8") as f:
            return {"content": f.read()}
    return {"content": "About us content not found."}

@app.get("/api/demands/auth")
async def verify_demands_auth(authorization: Optional[str] = Header(None)):
    user = await get_auth_user_from_header_async(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid credentials")
    return {
        "status": "AUTHENTICATED",
        "username": user["username"],
        "full_name": user.get("full_name"),
        "designation": user.get("designation"),
        "role": user["role"],
        "desc_role": user.get("desc_role"),
        "bdd_division": user.get("bdd_division"),
        "field_division_id": user.get("field_division_id"),
        "field_division_name": user.get("field_division_name"),
        "field_circle_id": user.get("field_circle_id"),
        "field_circle_name": user.get("field_circle_name"),
        "field_zone_id": user.get("field_zone_id"),
        "field_zone_name": user.get("field_zone_name"),
    }

@app.get("/api/demands/lookup/{code}")
async def lookup_demand_point(code: str, authorization: Optional[str] = Header(None)):
    user = await get_auth_user_from_header_async(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required to locate Demands points")
    safe_code = re.sub(r"[^a-zA-Z0-9_\-]", "", code or "")
    try:
        status_code, body, _ = await fetch_from_desc_async(f"/api/exchange/webmap/lookup/{safe_code}", timeout=6)
        if status_code == 200:
            info = json.loads(body.decode("utf-8"))
            if user["role"] != "WEBMASTER" and user.get("bdd_division") and info.get("bdd_division") != user.get("bdd_division"):
                raise HTTPException(status_code=403, detail="Unauthorized for this structure's vested Bridge Design Division")
            return info
        raise HTTPException(status_code=status_code, detail="Structure tracking code not found")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach RHD DESC lookup service: {e}")

def resolve_public_desc_base(request: Request) -> str:
    """Resolves the browser-facing RHD DESC origin matching the incoming Webmap request host."""
    explicit = os.getenv("DESC_PUBLIC_URL", "").strip().rstrip("/")
    if explicit:
        return explicit
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
    if "localhost" in host or "127.0.0.1" in host:
        hostname_only = host.split(":")[0]
        return f"http://{hostname_only}:8787"
    return "https://acqform.rhdbridge.com"

@app.get("/api/demands/preview/{acq_type}/{item_id}", response_class=HTMLResponse)
async def proxy_demand_preview(acq_type: str, item_id: int, request: Request):
    """Proxies the interactive HTML demand dossier preview from RHD DESC so local & production iframes always resolve cleanly."""
    if acq_type.lower() not in ("bridge", "culvert"):
        raise HTTPException(status_code=400, detail="Invalid structure type")
    public_desc = resolve_public_desc_base(request)
    try:
        import urllib.parse
        qs = urllib.parse.urlencode({"desc_base": public_desc})
        status_code, body, _ = await fetch_from_desc_async(f"/api/exchange/webmap/preview/{acq_type.lower()}/{item_id}?{qs}", timeout=8)
        if status_code == 200:
            return HTMLResponse(content=body.decode("utf-8"))
        raise HTTPException(status_code=status_code, detail="Demand preview not found")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not load demand dossier preview: {e}")

@app.get("/api/layers/{table_name}")
async def get_layer_data(
    table_name: str,
    request: Request,
    include_examples: bool = False,
    authorization: Optional[str] = Header(None),
    db: AsyncSession = Depends(get_db)
):
    if not re.match(r"^[a-z0-9_]+$", table_name):
        raise HTTPException(status_code=400, detail="Invalid table name")

    if table_name.startswith("demand_bdd_"):
        user = await get_auth_user_from_header_async(authorization)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required for Demands layers")
        m = re.match(r"^demand_bdd_([123])_", table_name)
        if m and user["role"] != "WEBMASTER" and user.get("bdd_division") != int(m.group(1)):
            raise HTTPException(status_code=403, detail="Unauthorized for this Bridge Design Division")

        import urllib.parse
        q_params: Dict[str, Any] = {"include_examples": "true" if include_examples else "false"}
        if user.get("field_division_id") is not None:
            q_params["field_division_id"] = user["field_division_id"]
        elif user.get("field_circle_id") is not None:
            q_params["field_circle_id"] = user["field_circle_id"]
        elif user.get("field_zone_id") is not None:
            q_params["field_zone_id"] = user["field_zone_id"]

        qs = urllib.parse.urlencode(q_params)
        public_desc = resolve_public_desc_base(request)
        try:
            status_code, body, _ = await fetch_from_desc_async(f"/api/exchange/webmap/geojson/{table_name}?{qs}", timeout=10)
            if status_code == 200:
                geojson_payload = json.loads(body.decode("utf-8"))
                # Normalize browser deep-link URLs to match the incoming Webmap host origin
                for feat in geojson_payload.get("features", []):
                    props = feat.get("properties") or {}
                    for url_key in ("desc_dossier_url", "adds_dossier_url"):
                        val = props.get(url_key)
                        if isinstance(val, str):
                            props[url_key] = re.sub(r"^https?://[^/]+", public_desc, val)
                return geojson_payload
            print(f"Warning: RHD DESC returned HTTP {status_code} for demand layer {table_name}")
            return {"type": "FeatureCollection", "features": []}
        except Exception as e:
            print(f"Error proxying demand layer {table_name} from RHD DESC: {e}")
            return {"type": "FeatureCollection", "features": []}

    layers = load_base_layers()
    layer = next((l for l in layers if l["table"] == table_name), None)
    if layer and layer["type"].lower() == "raster":
        return {"type": "FeatureCollection", "features": []}

    is_cacheable = table_name not in DYNAMIC_VECTOR_TABLES
    if is_cacheable and table_name in STATIC_LAYER_CACHE:
        cached_bytes, cached_etag = STATIC_LAYER_CACHE[table_name]
        cache_headers = {"ETag": cached_etag, "Cache-Control": "public, max-age=3600"}
        inm = (request.headers.get("if-none-match") or "").strip()
        if inm and (inm == cached_etag or inm.removeprefix("W/") == cached_etag.removeprefix("W/")):
            return Response(status_code=304, headers=cache_headers)
        return Response(content=cached_bytes, media_type="application/json", headers=cache_headers)

    query = text(f"""
        SELECT jsonb_build_object(
            'type',     'FeatureCollection',
            'features', coalesce(jsonb_agg(features.feature), '[]'::jsonb)
        )
        FROM (
            SELECT jsonb_build_object(
                'type',       'Feature',
                'id',         id,
                -- 'geometry',   ST_AsGeoJSON(geom)::jsonb,
                -- 'properties', to_jsonb(inputs) - 'geom' - 'id'
                'geometry',   ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, 0.001))::jsonb,
                'properties', to_jsonb(inputs) - 'geom' - 'id'
            ) AS feature
            FROM (SELECT * FROM "{table_name}") inputs
        ) features;
    """)

    geojson = None
    try:
        result = await db.execute(query)
        db_geojson = result.scalar()
        if db_geojson and db_geojson.get("features") and len(db_geojson.get("features")) > 0:
            geojson = db_geojson
    except Exception as e:
        print(f"Notice: Database query for layer '{table_name}' failed ({e}). Falling back to GeoJSON file...")

    # Fallback: Load GeoJSON file directly from Maps directory
    if geojson is None and layer and layer.get("filename"):
        maps_dir = os.path.join(os.path.dirname(__file__), "..", "Maps")
        geojson_path = os.path.join(maps_dir, layer["filename"])
        if os.path.exists(geojson_path) and layer["filename"].lower().endswith(".geojson"):
            try:
                def _read_geojson_file(p: str):
                    with open(p, "r", encoding="utf-8") as f:
                        return json.load(f)
                geojson = await asyncio.to_thread(_read_geojson_file, geojson_path)
            except Exception as fe:
                print(f"Error reading fallback GeoJSON file '{geojson_path}': {fe}")

    if geojson is None:
        return {"type": "FeatureCollection", "features": []}

    if is_cacheable and geojson.get("features"):
        payload_bytes = json.dumps(geojson, separators=(",", ":")).encode("utf-8")
        etag = f'"{hashlib.md5(payload_bytes).hexdigest()}"'
        STATIC_LAYER_CACHE[table_name] = (payload_bytes, etag)
        cache_headers = {"ETag": etag, "Cache-Control": "public, max-age=3600"}
        inm = (request.headers.get("if-none-match") or "").strip()
        if inm and (inm == etag or inm.removeprefix("W/") == etag.removeprefix("W/")):
            return Response(status_code=304, headers=cache_headers)
        return Response(content=payload_bytes, media_type="application/json", headers=cache_headers)

    return geojson


async def estimate_level(db: AsyncSession, table_name: str, lat: float, lng: float, field: str):
    query = text(f"""
        SELECT "{field}", 
        ST_Distance(geom::geography, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326)::geography) as dist
        FROM "{table_name}"
        WHERE "{field}" IS NOT NULL
        ORDER BY geom::geography <-> ST_SetSRID(ST_MakePoint(:lng, :lat), 4326)::geography
        LIMIT 5
    """)
    result = await db.execute(query, {"lat": lat, "lng": lng})
    rows = result.fetchall()

    if not rows:
        return None

    num = 0.0
    den = 0.0
    for row in rows:
        val, dist = row
        # Convert meters to km
        d = dist / 1000.0

        # Division-by-Zero Protection
        if d == 0.0:
            return val

        weight = 1.0 / (d**2)
        num += weight * float(val)
        den += weight

    if den == 0:
        return None
    return num / den


import asyncio

@app.get("/api/estimate_water_levels")
async def get_estimate(lat: float, lng: float, active_tables: str = "", db: AsyncSession = Depends(get_db)):
    active_tables_list = active_tables.split(",") if active_tables else []
    try:
        layers = load_base_layers()
        
        # Check bounds first
        bounds_table = None
        for lyr in layers:
            if lyr.get("datatype", "").strip().lower() == "bounds":
                bounds_table = lyr["table"]
                break
                
        if bounds_table:
            bounds_query = text(f"""
                SELECT EXISTS(
                    SELECT 1 FROM "{bounds_table}"
                    WHERE ST_Intersects(geom, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326))
                )
            """)
            try:
                # We use begin_nested in case of transaction issues if table is missing
                async with db.begin_nested():
                    is_inside = await db.scalar(bounds_query, {"lat": lat, "lng": lng})
                if not is_inside:
                    return {"error": "This point is outside national bounds."}
            except Exception as e:
                print("Error checking bounds:", e)

        estimates = {}
        nearby_features = {}
        
        for lyr in layers:
            if active_tables_list and lyr["table"] not in active_tables_list:
                continue
            derive_str = lyr.get("derive", "")
            is_estimate = lyr.get("estimate", False)
            layer_type = lyr.get("type", "Vector").lower()
            table = lyr["table"]
            filename = lyr.get("filename", "")
            
            # Parse Derive string e.g. [contour, SHWL] or [contour, SHWL], [depth, SLWL]
            derive_list = []
            if derive_str:
                matches = re.findall(r'\[(.*?), *(.*?)\]', derive_str)
                if matches:
                    derive_list = [(m[0].strip(), m[1].strip()) for m in matches]
            if not derive_list:
                derive_list = [(None, lyr["name"])]
                
            units_list = [u.strip() for u in lyr.get("units", "").split(",")] if lyr.get("units") else []
            if "WindSpeed" in lyr.get("filename", ""):
                print("DEBUG UNITS for", lyr.get("filename"), "is:", repr(lyr.get("units")), "list:", units_list)
            
            if is_estimate:
                if layer_type == "raster":
                    # Query raster directly via rasterio
                    tif_path = os.path.join(os.path.dirname(__file__), "..", "Maps", filename)
                    val = None
                    if os.path.exists(tif_path):
                        with rasterio.open(tif_path) as src:
                            try:
                                sample_lon, sample_lat = lng, lat
                                # If bounds are in meters (e.g. EPSG:3857), convert lat/lng to Web Mercator
                                if abs(src.bounds.left) > 180 or abs(src.bounds.right) > 180:
                                    import math
                                    sample_lon = lng * (math.pi / 180.0) * 6378137.0
                                    sample_lat = math.log(math.tan((90.0 + lat) * (math.pi / 360.0))) * 6378137.0

                                for v in src.sample([(sample_lon, sample_lat)]):
                                    val = float(v[0])
                                    # For elevation missing values, handle nodata if needed
                                    if val < -9000:
                                        val = None
                                    break
                            except Exception:
                                pass
                    if val is not None:
                        for i, (field, display) in enumerate(derive_list):
                            unit_str = units_list[i] if i < len(units_list) else (units_list[-1] if units_list else "")
                            estimates[display] = {"value": val, "unit": unit_str}
                elif layer_type == "vector":
                    for i, (field, display) in enumerate(derive_list):
                        if field:
                            val = await estimate_level(db, table, lat, lng, field)
                            if val is not None:
                                unit_str = units_list[i] if i < len(units_list) else (units_list[-1] if units_list else "")
                                estimates[display] = {"value": val, "unit": unit_str}
            elif layer_type == "vector":
                # Find nearest overlapping/nearby feature
                try:
                    query = text(f"""
                        SELECT to_jsonb(inputs) - 'geom' - 'id' as props
                        FROM "{table}" inputs
                        WHERE ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326)::geography, 100)
                        LIMIT 10
                    """)
                    async with db.begin_nested():
                        res = await db.execute(query, {"lat": lat, "lng": lng})
                        rows = res.fetchall()
                except Exception:
                    rows = []
                
                if rows:
                    for i, (field, display) in enumerate(derive_list):
                        feature_names = set()
                        unit_str = units_list[i] if i < len(units_list) else (units_list[-1] if units_list else "")
                        for r in rows:
                            props = r[0]
                            if not props: continue
                            if field:
                                val = props.get(field)
                            else:
                                val = props.get("f_class_name") or props.get("name") or props.get("Type") or props.get("type") or props.get("feature_name") or props.get("road_name") or props.get("river_name")
                            if val:
                                val_str = str(val)
                                print("DEBUG NEARBY val:", repr(val_str), "unit:", repr(unit_str))
                                if unit_str:
                                    val_str = f"{val_str} {unit_str}"
                                feature_names.add(val_str)
                        if feature_names:
                            nearby_features[display] = ", <br>".join(feature_names)
                        
        return {"estimates": estimates, "nearby": nearby_features}
    except Exception as e:
        import traceback
        traceback.print_exc()
        print("Error estimating levels:", e)
        raise HTTPException(status_code=500, detail="Error calculating estimations")


# Mount static assets at root (placed last so dynamic routes take precedence)
tiles_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "tiles")
os.makedirs(tiles_dir, exist_ok=True)
app.mount("/tiles", StaticFiles(directory=tiles_dir), name="tiles")


app.mount("/maps", StaticFiles(directory=os.path.join(os.path.dirname(__file__), "..", "Maps")), name="maps")
app.mount("/borelogs", StaticFiles(directory=os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "published")), name="borelogs")
app.mount("/staged-borelogs", StaticFiles(directory=os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "staged")), name="staged-borelogs")


import base64
from fastapi.security import HTTPBasic, HTTPBasicCredentials
import shutil

security = HTTPBasic()

def check_admin(credentials: HTTPBasicCredentials = Depends(security)):
    accounts = load_auth_accounts()
    user_info = accounts.get(credentials.username)
    if not user_info or user_info["password"] != credentials.password:
        raise HTTPException(status_code=401, detail="Invalid credentials")
    return credentials.username

def generate_borelog_id():
    return "".join(random.choices(string.ascii_letters + string.digits, k=8))

def validate_borelog_payload(payload: dict) -> list[str]:
    errors = []
    props = payload.get("properties") or {}
    geom = payload.get("geometry") or {}
    coords = geom.get("coordinates") or [0, 0]

    try:
        lat = float(coords[0])
        lng = float(coords[1])
    except (ValueError, TypeError, IndexError):
        lat, lng = None, None

    # 1. Mandatory Metadata Checks
    borelog_name = str(props.get("borelog_name") or props.get("name") or "").strip()
    if not borelog_name:
        errors.append("Borelog Name is required.")

    eng_team = str(props.get("engineering_team") or props.get("drilling_team") or "").strip()
    if not eng_team:
        errors.append("Engineering Team (or Drilling Team) is required.")

    location = str(props.get("location") or "").strip()
    if not location:
        errors.append("Location is required.")

    date_start = str(props.get("date_of_starting_boring") or "").strip()
    if not date_start:
        errors.append("Date of Starting Boring is required.")

    date_end = str(props.get("date_of_ending_boring") or "").strip()
    if date_start and date_end:
        try:
            d_start = datetime.strptime(date_start[:10], "%Y-%m-%d")
            d_end = datetime.strptime(date_end[:10], "%Y-%m-%d")
            if d_end < d_start:
                errors.append(f"Date of Completion ({date_end}) cannot be earlier than Date of Starting ({date_start}).")
        except Exception:
            pass

    if lat is None or lng is None or (lat == 0 and lng == 0):
        errors.append("Valid borehole Coordinates (Latitude, Longitude) must be specified.")
    else:
        if not (-90 <= lat <= 90):
            errors.append(f"Latitude ({lat}) must be between -90 and 90 degrees.")
        if not (-180 <= lng <= 180):
            errors.append(f"Longitude ({lng}) must be between -180 and 180 degrees.")

    # Reduced Level (RL)
    rl = props.get("rl_m")
    if rl is None or rl == "":
        errors.append("Reduced Level (RL in m) must be specified.")
    else:
        try:
            float(rl)
        except (ValueError, TypeError):
            errors.append("Reduced Level (RL in m) must be a valid number.")

    # Total Depth
    total_depth = None
    depth_val = props.get("depth_m")
    if depth_val is None or depth_val == "":
        errors.append("Total Borehole Depth (m) must be specified and strictly greater than 0.")
    else:
        try:
            total_depth = float(depth_val)
            if total_depth <= 0:
                errors.append("Total Borehole Depth (m) must be strictly greater than 0.")
        except (ValueError, TypeError):
            errors.append("Total Borehole Depth (m) must be a valid number.")

    # Water Table
    wt = props.get("water_table_m")
    if wt is not None and wt != "":
        try:
            if float(wt) < 0:
                errors.append(f"Water Table Depth ({wt} m) cannot be negative.")
        except (ValueError, TypeError):
            pass

    # 2. Sounding / Geotechnical Minimum Existence Rule
    strata = props.get("strata") or []
    spt = props.get("spt_data") or []
    cpt = props.get("cpt_data") or []

    if not strata:
        errors.append("At least one Stratigraphy layer must be provided.")
    if not spt and not cpt:
        errors.append("Sounding data missing: At least one in-situ sounding test (SPT or CPT data) must be provided alongside Stratigraphy.")

    def check_non_neg(val, name, ctx):
        if val is not None and val != "":
            try:
                f = float(val)
                if f < 0:
                    errors.append(f"{ctx}: {name} ({val}) cannot be negative.")
            except (ValueError, TypeError):
                pass

    def check_depth(d, ctx):
        if d is not None and d != "":
            try:
                f = float(d)
                if f < 0:
                    errors.append(f"{ctx}: Depth ({f} m) cannot be negative.")
                elif total_depth is not None and total_depth > 0 and f > (total_depth + 0.05):
                    errors.append(f"{ctx}: Depth ({f} m) exceeds total borehole depth ({total_depth} m).")
            except (ValueError, TypeError):
                pass

    # 3. Stratigraphy Integrity
    if strata:
        try:
            first_top = float(strata[0].get("top_m", 0))
            if abs(first_top) > 0.001:
                errors.append(f"Stratigraphy must begin at ground surface (0.0 m). First layer starts at {first_top} m.")
        except (ValueError, TypeError):
            pass

        for i, layer in enumerate(strata):
            l_num = i + 1
            try:
                top = float(layer.get("top_m", 0))
                bottom = float(layer.get("bottom_m", 0))
                if bottom <= top:
                    errors.append(f"Stratigraphy Layer {l_num}: Bottom depth ({bottom} m) must be strictly greater than top depth ({top} m).")
                if total_depth is not None and total_depth > 0 and bottom > (total_depth + 0.05):
                    errors.append(f"Stratigraphy Layer {l_num}: Bottom depth ({bottom} m) exceeds total borehole depth ({total_depth} m).")
                if i > 0:
                    prev_bottom = float(strata[i-1].get("bottom_m", 0))
                    if abs(top - prev_bottom) > 0.01:
                        errors.append(f"Stratigraphy discontinuity: Layer {l_num} starts at {top} m, but Layer {l_num-1} ends at {prev_bottom} m.")
            except (ValueError, TypeError):
                errors.append(f"Stratigraphy Layer {l_num}: Top and Bottom depths must be numeric.")

    # 4. SPT Data Validation
    for idx, row in enumerate(spt):
        ctx = f"SPT Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("blows_0_150"), "Blows (0-150mm)", ctx)
        check_non_neg(row.get("blows_150_300"), "Blows (150-300mm)", ctx)
        check_non_neg(row.get("blows_300_450"), "Blows (300-450mm)", ctx)
        n_val = row.get("n_value")
        if n_val is not None and str(n_val).strip() != "":
            try:
                if float(n_val) < 0:
                    errors.append(f"{ctx}: N-value ({n_val}) cannot be negative.")
            except (ValueError, TypeError):
                pass

    # 5. Atterberg Limits Validation
    for idx, row in enumerate(props.get("atterberg_test_data") or []):
        ctx = f"Atterberg Limits Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        gr = row.get("gr") if row.get("gr") is not None else (row.get("g") if row.get("g") is not None else row.get("specific_gravity"))
        check_non_neg(gr, "Specific Gravity", ctx)
        check_non_neg(row.get("wc"), "Water Content", ctx)
        check_non_neg(row.get("ll"), "Liquid Limit", ctx)
        check_non_neg(row.get("pl"), "Plastic Limit", ctx)

        ll = row.get("ll")
        pl = row.get("pl")
        if ll is not None and pl is not None and ll != "" and pl != "":
            try:
                f_ll = float(ll)
                f_pl = float(pl)
                if (f_ll > 0 or f_pl > 0) and f_ll <= f_pl:
                    errors.append(f"{ctx}: Liquid Limit ({f_ll}%) must be strictly greater than Plastic Limit ({f_pl}%).")
            except (ValueError, TypeError):
                pass

    # 6. Grain Size Analysis Validation
    for idx, row in enumerate(props.get("grain_size_analysis_data") or []):
        ctx = f"Grain Size Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("gravel"), "Gravel %", ctx)
        check_non_neg(row.get("sand"), "Sand %", ctx)
        check_non_neg(row.get("silt"), "Silt %", ctx)
        check_non_neg(row.get("clay"), "Clay %", ctx)
        try:
            gravel = float(row.get("gravel") or 0)
            sand = float(row.get("sand") or 0)
            silt = float(row.get("silt") or 0)
            clay = float(row.get("clay") or 0)
            if gravel > 100 or sand > 100 or silt > 100 or clay > 100:
                errors.append(f"{ctx}: Individual particle fractions cannot exceed 100%.")
            if (gravel + sand + silt + clay) > 105:
                errors.append(f"{ctx}: Sum of fractions ({gravel + sand + silt + clay:.1f}%) exceeds 100%.")
        except (ValueError, TypeError):
            pass

    # 7. CPT Data Validation
    for idx, row in enumerate(cpt):
        ctx = f"CPT Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("qc_mpa"), "Tip Resistance qc", ctx)
        check_non_neg(row.get("fs_kpa"), "Sleeve Friction fs", ctx)
        check_non_neg(row.get("rf_percent"), "Friction Ratio Rf", ctx)

    # 8. Direct Shear Test Validation
    for idx, row in enumerate(props.get("direct_shear_test_data") or []):
        ctx = f"Direct Shear Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("normal_stress_kpa"), "Normal Stress", ctx)
        check_non_neg(row.get("shear_stress_kpa"), "Shear Stress", ctx)
        check_non_neg(row.get("cohesion_kpa"), "Cohesion c", ctx)
        check_non_neg(row.get("friction_angle_deg"), "Friction Angle φ", ctx)
        fa = row.get("friction_angle_deg")
        if fa is not None and fa != "":
            try:
                if float(fa) > 90:
                    errors.append(f"{ctx}: Friction angle ({fa}°) cannot exceed 90°.")
            except (ValueError, TypeError):
                pass

    # 9. 1-D Consolidation Test Validation
    for idx, row in enumerate(props.get("consolidation_test_data") or []):
        ctx = f"Consolidation Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("vertical_effective_stress_kpa"), "Vertical Effective Stress", ctx)
        check_non_neg(row.get("constrained_modulus_eoed_mpa"), "Constrained Modulus", ctx)
        check_non_neg(row.get("compression_index"), "Compression Index Cc", ctx)
        check_non_neg(row.get("recompression_index"), "Recompression Index Cr", ctx)
        check_non_neg(row.get("preconsolidation_pressure_kpa"), "Preconsolidation Pressure", ctx)

        cc = row.get("compression_index")
        cr = row.get("recompression_index")
        if cc is not None and cr is not None and cc != "" and cr != "":
            try:
                f_cc = float(cc)
                f_cr = float(cr)
                if f_cc > 0 and f_cr > 0 and f_cr >= f_cc:
                    errors.append(f"{ctx}: Recompression Index Cr ({f_cr}) must be strictly less than Compression Index Cc ({f_cc}).")
            except (ValueError, TypeError):
                pass

    # 10. Triaxial Test Validation
    for idx, row in enumerate(props.get("triaxial_test_data") or []):
        ctx = f"Triaxial Row {idx + 1}"
        check_depth(row.get("depth_m"), ctx)
        check_non_neg(row.get("effective_confining_stress_kpa"), "Confining Stress", ctx)
        check_non_neg(row.get("peak_deviator_stress_kpa"), "Deviator Stress", ctx)
        check_non_neg(row.get("secant_modulus_e50_mpa"), "Secant Modulus E50", ctx)

    return errors

@app.post("/api/borelog/stage")
async def stage_borelog(request: Request, db: AsyncSession = Depends(get_db)):
    payload = await request.json()
    
    # Enforce Geotechnical Validation Rules
    validation_errors = validate_borelog_payload(payload)
    if validation_errors:
        raise HTTPException(status_code=422, detail=validation_errors)
    
    props = payload.get("properties", {})
    original_borelog_name = str(props.get("borelog_name", props.get("name", "UNKNOWN")))
    
    # 1. Parse Name
    b_name = re.sub(r'[\\/*?:"<>|]', '_', original_borelog_name)
    if len(b_name) > 38:
        b_name = b_name[:38]
    elif len(b_name) < 38:
        needed = 38 - len(b_name)
        if needed == 1:
            b_name = b_name + "-"
        else:
            b_name = b_name + "-" + "".join(random.choices(string.ascii_letters + string.digits, k=needed - 1))
            
    # 2. Date in ddMMyyyy
    date_str = datetime.now().strftime("%d%m%Y")
    
    staged_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "staged")
    pub_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "published")
    os.makedirs(staged_dir, exist_ok=True)
    os.makedirs(pub_dir, exist_ok=True)
    
    # 3. Random 8 chars + Duplication Check
    while True:
        rand_str = generate_borelog_id()
        new_borelog_id = date_str + rand_str
        uid = f"{b_name}-{date_str}-{rand_str}"
        f_file = f"{uid}.JSON"
        file_path = os.path.join(staged_dir, f_file)
        pub_path = os.path.join(pub_dir, f_file)
        
        if not os.path.exists(file_path) and not os.path.exists(pub_path):
            break
            
    # Update payload
    payload["properties"]["borelog_name"] = b_name
    payload["properties"]["borelog_id"] = new_borelog_id
    payload["properties"]["uid"] = uid
    borelog_id = new_borelog_id
    
    with open(file_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
        
    coords = payload.get("geometry", {}).get("coordinates", [0, 0])
    lat, lon = coords[0], coords[1]
    
    project = props.get("project", "")
    client = props.get("client", "")
    
    # Static Keys Convention
    keys_str = "'[borelog_name, Borelog Name], [borelog_id, ID], [xcoord, Easting], [ycoord, Northing], [f_file(=>{type:file, format:JSON, location: `./Maps/borelogs/staged/`}, See Borelog, imodal, borelog-modal=>),Details]'"

    f_class_color = "#ff4053"
    
    query = text("""
        INSERT INTO awaiting_borelogs (geom, borelog_id, project, client, f_file, borelog_name, "keys", f_class_color, xcoord, ycoord, uid)
        VALUES (
            ST_SetSRID(ST_MakePoint(:lon, :lat), 4326),
            :borelog_id, :project, :client, :f_file, :borelog_name, :keys, :f_class_color, :lon, :lat, :uid
        )
    """)
    await db.execute(query, {
        "lon": lon,
        "lat": lat,
        "borelog_id": borelog_id,
        "project": project,
        "client": client,
        "f_file": f_file,
        "borelog_name": b_name,
        "uid": uid,
        "keys": keys_str,
        "f_class_color": f_class_color
    })
    await db.commit()

    # Sync with awaiting_borelogs.geojson
    awaiting_path = os.path.join(os.path.dirname(__file__), "..", "Maps", "awaiting_borelogs.geojson")
    if os.path.exists(awaiting_path):
        try:
            with open(awaiting_path, "r", encoding="utf-8") as f:
                awaiting_data = json.load(f)
                
            awaiting_data.setdefault("features", []).append({
                "type": "Feature",
                "properties": {
                    "borelog_id": borelog_id,
                    "project": project,
                    "client": client,
                    "borelog_name": b_name,
                    "xcoord": lon,
                    "ycoord": lat,
                    "keys": keys_str,
                    "f_class_color": f_class_color,
                    "uid": uid,
                    "f_file": f_file
                },
                "geometry": {
                    "type": "Point",
                    "coordinates": [lon, lat]
                }
            })
            
            with open(awaiting_path, "w", encoding="utf-8") as f:
                json.dump(awaiting_data, f, indent=2)
        except Exception as e:
            print(f"Warning: Failed to sync awaiting_borelogs.geojson: {e}")

    return {"status": "ok", "f_file": f_file, "uid": uid}

# ============================================================================
# RHD DESC (ACQFORM) <-> WEBMAP BORELOG SERVER-TO-SERVER SYNC API
# ============================================================================

def get_desc_sync_secret() -> str:
    secret = os.getenv("DESC_WEBMAP_SHARED_SECRET", "").strip()
    if secret:
        return secret
    env_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".env"))
    if os.path.exists(env_path):
        try:
            with open(env_path, "r", encoding="utf-8") as ef:
                for line in ef:
                    line = line.strip()
                    if line.startswith("DESC_WEBMAP_SHARED_SECRET="):
                        return line.split("=", 1)[1].strip().strip("'").strip('"')
        except Exception:
            pass
    return "rhd-desc-webmap-borelog-sync-2026"

def verify_desc_sync_secret(x_desc_sync_secret: Optional[str] = Header(None)):
    expected = get_desc_sync_secret()
    if not isinstance(x_desc_sync_secret, str) or x_desc_sync_secret.strip() != expected:
        raise HTTPException(status_code=401, detail="Invalid or missing DESC sync secret")
    return True

def _normalize_borelog_uid(original_name: str, staged_dir: str, pub_dir: str, existing_uid: Optional[str] = None) -> Tuple[str, str, str, str]:
    """
    Returns (b_name, borelog_id, uid, f_file) following the 56-char RHD borelog convention.
    Reuses existing_uid when updating an existing borehole (upsert-in-place).
    """
    if existing_uid:
        clean_uid = re.sub(r'[^A-Za-z0-9_\-]', '_', existing_uid.strip())
        if len(clean_uid) >= 20:
            parts = clean_uid.split("-")
            if len(parts) >= 3:
                b_name = "-".join(parts[:-2])[:38]
                borelog_id = parts[-2] + parts[-1]
            else:
                b_name = clean_uid[:38]
                borelog_id = clean_uid[-16:]
            return b_name, borelog_id, clean_uid, f"{clean_uid}.JSON"

    b_name = re.sub(r'[\\/*?:"<>|]', '_', original_name or "UNKNOWN")
    if len(b_name) > 38:
        b_name = b_name[:38]
    elif len(b_name) < 38:
        needed = 38 - len(b_name)
        if needed == 1:
            b_name = b_name + "-"
        else:
            b_name = b_name + "-" + "".join(random.choices(string.ascii_letters + string.digits, k=needed - 1))

    date_str = datetime.now().strftime("%d%m%Y")
    while True:
        rand_str = generate_borelog_id()
        borelog_id = date_str + rand_str
        uid = f"{b_name}-{date_str}-{rand_str}"
        f_file = f"{uid}.JSON"
        if not os.path.exists(os.path.join(staged_dir, f_file)) and not os.path.exists(os.path.join(pub_dir, f_file)):
            return b_name, borelog_id, uid, f_file

def _upsert_feature_in_geojson(geojson_path: str, feature: Dict[str, Any], uid: str) -> None:
    data = {"type": "FeatureCollection", "features": []}
    if os.path.exists(geojson_path):
        try:
            with open(geojson_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    data = loaded
        except Exception:
            pass
    feats = [
        ft for ft in data.get("features", [])
        if ft.get("properties", {}).get("uid") != uid
    ]
    feats.append(feature)
    data["type"] = "FeatureCollection"
    data["features"] = feats
    with open(geojson_path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)

def _remove_feature_from_geojson(geojson_path: str, uid: str) -> None:
    if not os.path.exists(geojson_path):
        return
    try:
        with open(geojson_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        feats = data.get("features", [])
        new_feats = [ft for ft in feats if ft.get("properties", {}).get("uid") != uid]
        if len(new_feats) != len(feats):
            data["features"] = new_feats
            with open(geojson_path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
    except Exception as e:
        print(f"Warning: Failed removing uid '{uid}' from {geojson_path}: {e}")

@app.post("/api/borelog/ingest-from-desc")
async def ingest_borelog_from_desc(
    request: Request,
    db: AsyncSession = Depends(get_db),
    _: bool = Depends(verify_desc_sync_secret)
):
    """
    Receives a canonical Webmap Borelog GeoJSON Feature from RHD DESC (acqform),
    validates it with the exact same geotechnical rules, and upserts it into either
    awaiting_borelogs (staged) or appended_borelogs (published) with zero duplicate pins.
    """
    body = await request.json()
    payload = body.get("payload")
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Missing canonical borelog 'payload' object")

    publish_mode = str(body.get("publish_mode", "staged")).strip().lower()
    if publish_mode not in ("staged", "published"):
        publish_mode = "staged"

    validation_errors = validate_borelog_payload(payload)
    if validation_errors:
        raise HTTPException(status_code=422, detail=validation_errors)

    props = payload.setdefault("properties", {})
    original_name = str(props.get("borelog_name") or props.get("name") or body.get("structure_code") or "DESC-BH")

    maps_root = os.path.join(os.path.dirname(__file__), "..", "Maps")
    staged_dir = os.path.join(maps_root, "borelogs", "staged")
    pub_dir = os.path.join(maps_root, "borelogs", "published")
    os.makedirs(staged_dir, exist_ok=True)
    os.makedirs(pub_dir, exist_ok=True)

    b_name, borelog_id, uid, f_file = _normalize_borelog_uid(
        original_name=original_name,
        staged_dir=staged_dir,
        pub_dir=pub_dir,
        existing_uid=body.get("uid") or props.get("uid"),
    )

    # Stamp canonical metadata & DESC linkage onto payload properties
    props["borelog_name"] = b_name
    props["borelog_id"] = borelog_id
    props["uid"] = uid
    if body.get("structure_code"):
        props["desc_structure_code"] = body["structure_code"]
    if body.get("acquisition_type"):
        props["desc_acquisition_type"] = body["acquisition_type"]
    if body.get("acquisition_id") is not None:
        props["desc_acquisition_id"] = body["acquisition_id"]
    if body.get("borehole_no") is not None:
        props["borehole_no"] = body["borehole_no"]

    is_published = (publish_mode == "published")
    target_dir = pub_dir if is_published else staged_dir
    other_dir = staged_dir if is_published else pub_dir
    target_file_path = os.path.join(target_dir, f_file)
    other_file_path = os.path.join(other_dir, f_file)

    with open(target_file_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    if os.path.exists(other_file_path):
        try:
            os.remove(other_file_path)
        except Exception:
            pass

    coords = payload.get("geometry", {}).get("coordinates", [0, 0])
    lat, lon = float(coords[0]), float(coords[1])
    if lat > lon:
        lat, lon = lon, lat

    project = str(props.get("project") or body.get("structure_code") or "")
    client = str(props.get("client") or "RHD")

    if is_published:
        target_table = "appended_borelogs"
        keys_str = "'[borelog_name, Borelog Name], [borelog_id, ID], [xcoord, Easting], [ycoord, Northing], [f_file(=>{type:file, format:JSON, location: `./Maps/borelogs/published/`}, See Borelog, imodal, borelog-modal=>),Details]'"
        f_class_color = "#3b82f6"
    else:
        target_table = "awaiting_borelogs"
        keys_str = "'[borelog_name, Borelog Name], [borelog_id, ID], [xcoord, Easting], [ycoord, Northing], [f_file(=>{type:file, format:JSON, location: `./Maps/borelogs/staged/`}, See Borelog, imodal, borelog-modal=>),Details]'"
        f_class_color = "#ff4053"

    # Upsert in PostGIS (remove any previous row with this UID across both tables first)
    try:
        await db.execute(text("DELETE FROM awaiting_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": uid, "f_file": f_file})
        await db.execute(text("DELETE FROM appended_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": uid, "f_file": f_file})
        insert_q = text(f"""
            INSERT INTO {target_table} (geom, borelog_id, project, client, f_file, borelog_name, "keys", f_class_color, xcoord, ycoord, uid)
            VALUES (
                ST_SetSRID(ST_MakePoint(:lon, :lat), 4326),
                :borelog_id, :project, :client, :f_file, :borelog_name, :keys, :f_class_color, :lon, :lat, :uid
            )
        """)
        await db.execute(insert_q, {
            "lon": lon,
            "lat": lat,
            "borelog_id": borelog_id,
            "project": project,
            "client": client,
            "f_file": f_file,
            "borelog_name": b_name,
            "uid": uid,
            "keys": keys_str,
            "f_class_color": f_class_color,
        })
        await db.commit()
    except Exception as db_err:
        print(f"Notice: PostGIS borelog upsert skipped/failed for {uid} ({db_err}); GeoJSON files remain synced.")

    feature_record = {
        "type": "Feature",
        "properties": {
            "borelog_id": borelog_id,
            "project": project,
            "client": client,
            "borelog_name": b_name,
            "xcoord": lon,
            "ycoord": lat,
            "keys": keys_str,
            "f_class_color": f_class_color,
            "uid": uid,
            "f_file": f_file,
            "desc_structure_code": props.get("desc_structure_code"),
        },
        "geometry": {
            "type": "Point",
            "coordinates": [lon, lat],
        },
    }

    awaiting_geojson = os.path.join(maps_root, "awaiting_borelogs.geojson")
    appended_geojson = os.path.join(maps_root, "appended_borelogs.geojson")
    if is_published:
        _remove_feature_from_geojson(awaiting_geojson, uid)
        _upsert_feature_in_geojson(appended_geojson, feature_record, uid)
    else:
        _remove_feature_from_geojson(appended_geojson, uid)
        _upsert_feature_in_geojson(awaiting_geojson, feature_record, uid)

    return {
        "status": "ok",
        "uid": uid,
        "borelog_id": borelog_id,
        "f_file": f_file,
        "layer": target_table,
        "publish_mode": publish_mode,
    }

@app.post("/api/borelog/promote-from-desc/{uid}")
async def promote_borelog_from_desc(
    uid: str,
    db: AsyncSession = Depends(get_db),
    _: bool = Depends(verify_desc_sync_secret)
):
    """
    Option 1C workflow hook: promotes a DESC-originated borelog from Awaiting Borelogs (staged)
    to Appended Borelogs (published) when the parent DESC demand is transmitted/approved into BDD.
    """
    safe_uid = re.sub(r'[^A-Za-z0-9_\-]', '_', uid.strip())
    f_file = f"{safe_uid}.JSON"
    maps_root = os.path.join(os.path.dirname(__file__), "..", "Maps")
    staged_path = os.path.join(maps_root, "borelogs", "staged", f_file)
    pub_path = os.path.join(maps_root, "borelogs", "published", f_file)

    if os.path.exists(pub_path) and not os.path.exists(staged_path):
        return {"status": "ok", "uid": safe_uid, "f_file": f_file, "layer": "appended_borelogs", "already_published": True}

    if not os.path.exists(staged_path):
        raise HTTPException(status_code=404, detail=f"Staged borelog not found for UID '{safe_uid}'")

    with open(staged_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    os.makedirs(os.path.dirname(pub_path), exist_ok=True)
    shutil.move(staged_path, pub_path)

    props = data.get("properties", {})
    borelog_id = props.get("borelog_id", safe_uid[-16:])
    project = props.get("project", "")
    client = props.get("client", "RHD")
    b_name = props.get("borelog_name", safe_uid[:38])
    coords = data.get("geometry", {}).get("coordinates", [0, 0])
    lat, lon = float(coords[0]), float(coords[1])
    if lat > lon:
        lat, lon = lon, lat

    keys_str = "'[borelog_name, Borelog Name], [borelog_id, ID], [xcoord, Easting], [ycoord, Northing], [f_file(=>{type:file, format:JSON, location: `./Maps/borelogs/published/`}, See Borelog, imodal, borelog-modal=>),Details]'"
    f_class_color = "#3b82f6"

    try:
        await db.execute(text("DELETE FROM awaiting_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": safe_uid, "f_file": f_file})
        await db.execute(text("DELETE FROM appended_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": safe_uid, "f_file": f_file})
        await db.execute(text("""
            INSERT INTO appended_borelogs (geom, borelog_id, project, client, f_file, borelog_name, "keys", f_class_color, xcoord, ycoord, uid)
            VALUES (
                ST_SetSRID(ST_MakePoint(:lon, :lat), 4326),
                :borelog_id, :project, :client, :f_file, :borelog_name, :keys, :f_class_color, :lon, :lat, :uid
            )
        """), {
            "lon": lon,
            "lat": lat,
            "borelog_id": borelog_id,
            "project": project,
            "client": client,
            "f_file": f_file,
            "borelog_name": b_name,
            "uid": safe_uid,
            "keys": keys_str,
            "f_class_color": f_class_color,
        })
        await db.commit()
    except Exception as db_err:
        print(f"Notice: PostGIS borelog promotion skipped/failed for {safe_uid} ({db_err}); GeoJSON files remain synced.")

    feature_record = {
        "type": "Feature",
        "properties": {
            "borelog_id": borelog_id,
            "project": project,
            "client": client,
            "borelog_name": b_name,
            "xcoord": lon,
            "ycoord": lat,
            "keys": keys_str,
            "f_class_color": f_class_color,
            "uid": safe_uid,
            "f_file": f_file,
            "desc_structure_code": props.get("desc_structure_code"),
        },
        "geometry": {
            "type": "Point",
            "coordinates": [lon, lat],
        },
    }
    _remove_feature_from_geojson(os.path.join(maps_root, "awaiting_borelogs.geojson"), safe_uid)
    _upsert_feature_in_geojson(os.path.join(maps_root, "appended_borelogs.geojson"), feature_record, safe_uid)

    return {"status": "ok", "uid": safe_uid, "f_file": f_file, "layer": "appended_borelogs", "publish_mode": "published"}

@app.delete("/api/borelog/from-desc/{uid}")
async def delete_borelog_from_desc(
    uid: str,
    db: AsyncSession = Depends(get_db),
    _: bool = Depends(verify_desc_sync_secret)
):
    """Removes a DESC-linked borelog from staged/published directories, PostGIS, and GeoJSON layers."""
    safe_uid = re.sub(r'[^A-Za-z0-9_\-]', '_', uid.strip())
    f_file = f"{safe_uid}.JSON"
    maps_root = os.path.join(os.path.dirname(__file__), "..", "Maps")
    for sub in ("staged", "published"):
        p = os.path.join(maps_root, "borelogs", sub, f_file)
        if os.path.exists(p):
            try:
                os.remove(p)
            except Exception:
                pass
    try:
        await db.execute(text("DELETE FROM awaiting_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": safe_uid, "f_file": f_file})
        await db.execute(text("DELETE FROM appended_borelogs WHERE uid = :uid OR f_file = :f_file"), {"uid": safe_uid, "f_file": f_file})
        await db.commit()
    except Exception:
        pass
    _remove_feature_from_geojson(os.path.join(maps_root, "awaiting_borelogs.geojson"), safe_uid)
    _remove_feature_from_geojson(os.path.join(maps_root, "appended_borelogs.geojson"), safe_uid)
    return {"status": "ok", "uid": safe_uid}

@app.get("/api/borelog/auth")
async def verify_auth(username: str = Depends(check_admin)):
    return {"status": "success"}

@app.get("/api/borelog/staged_list")
async def get_staged_borelogs(username: str = Depends(check_admin)):
    staged_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "staged")
    files = []
    if os.path.exists(staged_dir):
        for f in os.listdir(staged_dir):
            if f.endswith(".JSON"):
                try:
                    with open(os.path.join(staged_dir, f), "r", encoding="utf-8") as jf:
                        data = json.load(jf)
                        files.append({"f_file": f, "properties": data.get("properties", {})})
                except: pass
    return {"files": files}

@app.post("/api/borelog/approve/{f_file}")
async def approve_staged_borelog(f_file: str, db: AsyncSession = Depends(get_db), username: str = Depends(check_admin)):
    staged_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "staged")
    published_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "published")
    file_path = os.path.join(staged_dir, f_file)
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File not found")
        
    with open(file_path, "r", encoding="utf-8") as f:
        data = json.load(f)
        
    props = data.get("properties", {})
    borelog_id = props.get("borelog_id", "Unknown")
    project = props.get("project", "")
    client = props.get("client", "")
    coords = data.get("geometry", {}).get("coordinates", [0, 0])
    lat, lon = coords[0], coords[1]
    
    uid = re.sub(r'\.json$', '', f_file, flags=re.IGNORECASE)
    b_name = props.get("borelog_name", uid[:38])
    
    # check collision and move
    if os.path.exists(os.path.join(published_dir, f_file)):
        # base_name_and_date should have 38 + 1 + 8 chars
        parts = uid.split("-")
        base_name_and_date = "-".join(parts[:-1])
        date_str = parts[-2] if len(parts) >= 2 else datetime.now().strftime("%d%m%Y")
        
        while True:
            new_rand = generate_borelog_id()
            new_uid = f"{base_name_and_date}-{new_rand}"
            new_f_file = f"{new_uid}.JSON"
            if not os.path.exists(os.path.join(published_dir, new_f_file)):
                break
                
        f_file = new_f_file
        uid = new_uid
        borelog_id = date_str + new_rand
        data["properties"]["borelog_id"] = borelog_id
        data["properties"]["uid"] = uid
        data["properties"]["borelog_name"] = b_name
        
        with open(os.path.join(published_dir, f_file), "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.remove(file_path)
    else:
        shutil.move(file_path, os.path.join(published_dir, f_file))
    
    keys_str = "'[borelog_name, Borelog Name], [borelog_id, ID], [xcoord, Easting], [ycoord, Northing], [f_file(=>{type:file, format:JSON, location: `./Maps/borelogs/published/`}, See Borelog, imodal, borelog-modal=>),Details]'"
    f_class_color = "#3b82f6"

    # update db
    await db.execute(text("DELETE FROM awaiting_borelogs WHERE f_file = :f_file"), {"f_file": f_file})
    query = text("""
        INSERT INTO appended_borelogs (geom, borelog_id, project, client, f_file, borelog_name, "keys", f_class_color, xcoord, ycoord, uid)
        VALUES (
            ST_SetSRID(ST_MakePoint(:lon, :lat), 4326),
            :borelog_id, :project, :client, :f_file, :borelog_name, :keys, :f_class_color, :lon, :lat, :uid
        )
    """)
    await db.execute(query, {
        "lon": lon,
        "lat": lat,
        "borelog_id": borelog_id,
        "project": project,
        "client": client,
        "f_file": f_file,
        "borelog_name": b_name,
        "uid": uid,
        "keys": keys_str,
        "f_class_color": f_class_color
    })
    await db.commit()

    # 1. Remove from awaiting_borelogs.geojson
    awaiting_path = os.path.join(os.path.dirname(__file__), "..", "Maps", "awaiting_borelogs.geojson")
    if os.path.exists(awaiting_path):
        try:
            with open(awaiting_path, "r", encoding="utf-8") as f:
                awaiting_data = json.load(f)
            awaiting_data["features"] = [feat for feat in awaiting_data.get("features", []) 
                                         if feat.get("properties", {}).get("f_file") != f_file]
            with open(awaiting_path, "w", encoding="utf-8") as f:
                json.dump(awaiting_data, f, indent=2)
        except Exception as e:
            print(f"Warning: Failed to sync awaiting_borelogs.geojson: {e}")

    # 2. Add to appended_borelogs.geojson
    appended_path = os.path.join(os.path.dirname(__file__), "..", "Maps", "appended_borelogs.geojson")
    if os.path.exists(appended_path):
        try:
            with open(appended_path, "r", encoding="utf-8") as f:
                appended_data = json.load(f)
                
            appended_data.setdefault("features", []).append({
                "type": "Feature",
                "properties": {
                    "borelog_id": borelog_id,
                    "project": project,
                    "client": client,
                    "borelog_name": b_name,
                    "xcoord": lon,
                    "ycoord": lat,
                    "keys": keys_str,
                    "f_class_color": f_class_color,
                    "uid": uid,
                    "f_file": f_file
                },
                "geometry": {
                    "type": "Point",
                    "coordinates": [lon, lat]
                }
            })
            with open(appended_path, "w", encoding="utf-8") as f:
                json.dump(appended_data, f, indent=2)
        except Exception as e:
            print(f"Warning: Failed to sync appended_borelogs.geojson: {e}")

    return {"status": "success"}

@app.post("/api/borelog/reject/{f_file}")
async def reject_staged_borelog(f_file: str, db: AsyncSession = Depends(get_db), username: str = Depends(check_admin)):
    staged_dir = os.path.join(os.path.dirname(__file__), "..", "Maps", "borelogs", "staged")
    file_path = os.path.join(staged_dir, f_file)
    if os.path.exists(file_path):
        os.remove(file_path)
    
    await db.execute(text("DELETE FROM awaiting_borelogs WHERE f_file = :f_file"), {"f_file": f_file})
    await db.commit()

    # Sync: Remove from awaiting_borelogs.geojson
    awaiting_path = os.path.join(os.path.dirname(__file__), "..", "Maps", "awaiting_borelogs.geojson")
    if os.path.exists(awaiting_path):
        try:
            with open(awaiting_path, "r", encoding="utf-8") as f:
                awaiting_data = json.load(f)
            awaiting_data["features"] = [feat for feat in awaiting_data.get("features", []) 
                                         if feat.get("properties", {}).get("f_file") != f_file]
            with open(awaiting_path, "w", encoding="utf-8") as f:
                json.dump(awaiting_data, f, indent=2)
        except Exception as e:
            print(f"Warning: Failed to sync awaiting_borelogs.geojson on reject: {e}")

    return {"status": "success"}

import sys
import subprocess
import asyncio
from fastapi.responses import StreamingResponse

@app.post("/api/maps/update")
async def update_maps(username: str = Depends(check_admin)):
    async def log_generator():
        process = await asyncio.create_subprocess_exec(
            sys.executable, "import_local_maps.py",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT
        )
        while True:
            line = await process.stdout.readline()
            if not line:
                break
            yield line.decode("utf-8")
        await process.wait()
        invalidate_layer_caches()
        yield f"\n[Process exited with code {process.returncode}]\n"
        
    return StreamingResponse(log_generator(), media_type="text/plain")

app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")





