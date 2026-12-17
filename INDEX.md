# RHD Webmap — Geospatial Infrastructure, Hydrographic & Geotechnical Portal
## Master Codebase Index & Architectural Catalog

> **Institutional Scope**: Roads and Highways Department (RHD), Ministry of Road Transport and Bridges, Government of the People's Republic of Bangladesh.  
> **System Purpose**: Interactive national GIS visualization, geotechnical borehole strata modeling, Point Data hydraulic estimation (SHWL/SLWL), multi-source basemap compositing, and dynamic RHD DESC structural demand spatial coordination.  
> **Codebase Graph Index**: 2,124 Nodes • 11,006 Edges (Synchronized via `codebase-memory-mcp`)  
> **Index Timestamp**: 2026-12-17

---

## 1. Executive Summary & Tech Stack

| Layer | Technology | Key Libraries / Modules |
| :--- | :--- | :--- |
| **Frontend UI** | HTML5, CSS3, Vanilla JavaScript | Leaflet.js 1.9.4 (Per-Pane Canvas), Lazy-Loaded BorelogVisualizer & ExcelJS, Drag-Optimized Glassmorphic CSS |
| **Backend API** | Python 3.14 / FastAPI | Uvicorn, SQLAlchemy (Async), GeoPandas, Rasterio, `mtime` + Pre-Serialized GeoJSON ETag Cache, Non-Blocking DESC Proxy |
| **Database** | PostgreSQL 15+ with PostGIS 3.4 | PostGIS native spatial functions (`ST_SimplifyPreserveTopology`, `ST_AsGeoJSON`, `ST_DWithin`, KNN `<->`) + Disk GeoJSON Fallback |
| **Web Server** | Nginx Alpine (Frontend container) | Gzip compression (62–93% GeoJSON reduction), 30-day `/resources/` cache, reverse proxy for `/api/` & `/maps/` |
| **Interoperability** | RHD DESC (`acqform`) Integration | Live GeoJSON proxying, unified officer SSO (`/api/demands/auth`), `?code=` deep-linking, proxied HTML preview dossiers |

---

## 2. Directory Structure Map

```
d:\System 47\Webmap/
├── backend/                            # FastAPI Asynchronous Application
│   ├── main.py                         # App entrypoint, layer discovery, proxying, IDW calculations
│   └── database.py                     # Async database engine & PostGIS connection pool
├── frontend/                           # Client-side Static Web Application
│   ├── credits/                        # Layer attribution HTML pages (Prosoil, SRTM, USGS, DPM)
│   ├── resources/                      # Self-hosted assets (Fonts, Images, Icons, Leaflet library)
│   │   ├── fonts/                      # Offline WOFF2 font files (Inter, Outfit, ITC Stone Sans)
│   │   └── images/                     # SVGs, icons, and logo assets
│   ├── app.js                          # Core Leaflet map coordinator, legends, search, auth, and IDW
│   ├── BorelogVisualizer.js            # DOM-based geotechnical strata rendering engine
│   ├── index.html                      # Single page application HTML shell
│   └── styles.css                      # Master design tokens, glassmorphism, responsive bottom sheets
├── Maps/                               # Geospatial Data Repository & Manifest
│   ├── map_list.md                     # Master 15-column configuration table (Source of Truth)
│   ├── *.geojson                       # Vector GeoJSON layers (Roads, Rivers, Borelogs, Zones)
│   ├── *.tif / *.png                   # Analytical GeoTIFF rasters and rendered PNG visualization overlays
│   └── *-color_map.txt                 # QGIS discrete color map files for raster legends
├── docker-compose.yml                  # Production multi-container orchestration (db, backend, frontend)
├── Dockerfile                          # Backend container image definition with GDAL dependencies
├── nginx.conf                          # Frontend Nginx routing & reverse proxy configuration
├── import_local_maps.py                # PostGIS vector ingestion and raster metadata extraction pipeline
├── about_us.md                         # Institutional about-us content
├── first_run.sh                        # Automated local setup & database provisioning script
├── start.sh                            # Development startup script
├── update_maps.sh                      # Hot map manifest update script
├── INDEX.md                            # This Master Architecture & System Index
└── README.md                           # Comprehensive Developer & Operational Guide
```

---

## 3. Subsystem Architecture

### A. RHD DESC (`acqform`) Demands Interoperability
- **Unified SSO & Header Decoupling**: Sneaky login via double-click on `#rhd-header-logo` verifies static `.env` accounts (`webmaster`, `ee_bdd1..3`, `sde_bdd1..3`) or live RHD DESC officers via `/api/exchange/webmap/auth-verify` (non-blocking `asyncio.to_thread`).
- **Dynamic Proxying (`/api/layers/demand_bdd_*`)**: Enforces BDD and territorial (`field_division_id` / `field_circle_id` / `field_zone_id`) scoping, proxies live GeoJSON from RHD DESC (`127.0.0.1:8787`, `rhd-acqform:8787`, or `https://acqform.rhdbridge.com`), and normalizes `desc_dossier_url` to match the incoming host origin.
- **Deep-Linking & Preview Dossier**: `?code=...&lat=...&lng=...` resolves via `/api/demands/lookup/{code}`, enables the target demand layer, flies to the feature, and locks its tooltip; `/api/demands/preview/{acq_type}/{item_id}` proxies interactive HTML dossier previews cleanly.

### E. Performance & Resilience Engine (Tier 1 + Tier 2)
- **Backend & Nginx**: `load_base_layers()` (`mtime`-cached `map_list.md` parser decoupled from FastAPI `Header`), `STATIC_LAYER_CACHE` (compact pre-serialized JSON + strong/weak `ETag` `304 Not Modified` + `Cache-Control: public, max-age=3600`, invalidated on `/api/maps/update`), PostGIS → `Maps/*.geojson` disk fallback, and Nginx `gzip` + 30-day `/resources/` cache.
- **Frontend**: Per-pane `L.canvas({ pane, padding: 0.5, tolerance: 5 })` vector rendering, zero-offset Canvas POI halo pulse (`startCanvasHaloPulse`), single delegated `geoLayer.on(...)` listeners + `rAF`-throttled tooltip positioning, drag-paused GPU `backdrop-filter` (`body.map-moving`), and lazy-loaded `BorelogVisualizer.js` + `exceljs.min.js` + `MultiTab_XLSX_Export_Engine.js`.

### B. 'Map from Legends' & Classification Engine
- **Field-Driven Categorization**: When `classify_with` is defined (e.g. `field_division`), features are bucketed by category values rather than color, creating individual chips in the sub-legend and side panel.
- **Interactive Search Dispatch**: When `map_from_legends: true`, clicking a legend item invokes `window.executeLegendSearch`:
  - Syncs the search drawer to the layer and query.
  - Isolates matching features on the map canvas.
  - Applies crimson POI halo pulse animation (`.poi-halo-pulse`).
  - Animates map zoom via `flyToBounds`.
  - Displays match count toast.
  - Toggles off when clicked again to restore all features.

### C. Basemap Opacity & Compositing Engine
- **Single Basemap Opacity Synchronization**: Automatically slides `#single-basemap-opacity-slider` and applies $\text{Opacity \%} = 100 - \text{Transparency}$ on basemap switch.
- **Composite Mode**: Renders Primary basemap in `baseTilePanePrimary` (z-index 200) and Secondary basemap in `baseTilePaneSecondary` (z-index 201) with CSS `mixBlendMode` (`normal`, `multiply`, `overlay`, `screen`).
- **Interactive Swipe Split**: Injects `#basemap-swipe-divider` onto the canvas; mouse and touch dragging dynamically updates `clipPath: polygon(...)`.

### D. Geodesic Point Data Estimator
- **Geodesic Contours**: Samples Static High Water Level (SHWL) and Static Low Water Level (SLWL) contours using PostGIS KNN geodesic distance (`<->`).
- **Inverse Distance Weighting**:
  $$W(p) = \frac{\sum_{i=1}^k \frac{v_i}{d_i^p}}{\sum_{i=1}^k \frac{1}{d_i^p}}$$
- **Bedrock & Seismic Sampling**: Queries 1000-year and 2500-year Peak Ground Acceleration (PGA) grids, 0.2s/1.0s spectral acceleration, and USGS geological formations.

---

## 4. Production Host Configuration

- **Host IP**: `62.171.150.194`
- **Application Directory**: `/opt/webmap`
- **Frontend Container**: `webmap-frontend-1` (port 8002)
- **Backend Container**: `webmap-backend-1` (port 8484)
- **PostGIS Container**: `webmap-db-1` (port 5432 / 5433 host)
- **SSL / Domain**: `https://webmap.rhdbridge.com`
