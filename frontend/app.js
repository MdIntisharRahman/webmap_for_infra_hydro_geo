/**
 * GEOSPATIAL MAP VISUALIZATION APPLICATION
 * Interactive Leaflet.js-based map for viewing layered geographical data
 * Supports real-time tooltips, coordinate lookups, and water level estimation
 */

// ============================================================================
// MAP INITIALIZATION
// ============================================================================

const isLocalEnvironment = (
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.protocol === "file:"
);

const API_BASE_URL = (isLocalEnvironment && window.location.port !== "8484")
    ? `http://${window.location.hostname || "localhost"}:8484/api`
    : "/api";

const STATIC_BASE_URL = (isLocalEnvironment && window.location.port !== "8484")
    ? `http://${window.location.hostname || "localhost"}:8484`
    : "";

window.rasterMetadata = {};

const map = L.map("map", {
    zoomControl: false,
    attributionControl: false,
}).setView([23.685, 90.3563], 7);

L.control.zoom({ position: "bottomright" }).addTo(map);

L.control
    .attribution({ position: "bottomleft" })
    .addTo(map);

// Dedicated panes for basemap compositing (hybrid, overlay, and swipe split)
map.createPane('baseTilePanePrimary');
map.getPane('baseTilePanePrimary').style.zIndex = '200';

map.createPane('baseTilePaneSecondary');
map.getPane('baseTilePaneSecondary').style.zIndex = '201';

// ============================================================================
// PERFORMANCE ENGINE: SHARED VECTOR CANVAS RENDERER, MAP-MOVING GUARD & LAZY LOADER
// ============================================================================

// Single shared Canvas pane for ALL vector layers (sits above raster panes ~400-440,
// below markers 600 / tooltips 650 / popups 700).
// Using one shared L.canvas() instead of per-pane canvases ensures Leaflet hit-tests
// every active vector layer on mousemove/click (stacked <canvas> elements otherwise
// cause the topmost canvas to swallow all pointer events for lower panes) and cuts
// GPU framebuffer memory by ~15-20x.
map.createPane('vectorCanvasPane');
map.getPane('vectorCanvasPane').style.zIndex = '480';

// Dedicated pane for live user GPS pointer & accuracy ring (above vectors/markers, below tooltips/popups)
map.createPane('userLocationPane');
map.getPane('userLocationPane').style.zIndex = '620';

const sharedVectorCanvasRenderer = L.canvas({
    pane: 'vectorCanvasPane',
    padding: 0.5,
    tolerance: 5
});
window.sharedVectorCanvasRenderer = sharedVectorCanvasRenderer;

function getLayerGeomTier(layerInfo, data) {
    if (layerInfo && layerInfo.tab === 'Demands') return 3;
    const features = data && Array.isArray(data.features) ? data.features : [];
    for (let k = 0; k < features.length; k++) {
        const gType = features[k] && features[k].geometry && features[k].geometry.type;
        if (!gType) continue;
        if (gType.includes('Point')) return 2;
        if (gType.includes('Line')) return 1;
        if (gType.includes('Polygon')) return 0;
    }
    return 1;
}

function reorderVectorCanvasLayers() {
    if (typeof loadedLayers !== 'object' || !loadedLayers) return;
    const activeVectorLayers = [];
    Object.values(loadedLayers).forEach((lyr) => {
        if (!lyr || !lyr._isSharedVectorCanvas) return;
        if (map.hasLayer(lyr)) {
            activeVectorLayers.push(lyr);
        }
    });
    // Draw/hit-test bottom-to-top: Polygons (0) -> Lines (1) -> Points (2) -> Demands (3).
    // Within each tier, higher map_list index draws first and lower index sits on top.
    activeVectorLayers.sort((a, b) => {
        const tierDiff = (a._geomTier ?? 1) - (b._geomTier ?? 1);
        if (tierDiff !== 0) return tierDiff;
        return (b._layerOrderIndex ?? 0) - (a._layerOrderIndex ?? 0);
    });
    activeVectorLayers.forEach((lyr) => {
        if (typeof lyr.bringToFront === 'function') {
            lyr.bringToFront();
        }
    });
}
window.reorderVectorCanvasLayers = reorderVectorCanvasLayers;

// Pause GPU backdrop-filter recompositing while actively panning or zooming
let _mapMoveIdleTimer = null;
map.on('movestart zoomstart', () => {
    if (_mapMoveIdleTimer) {
        clearTimeout(_mapMoveIdleTimer);
        _mapMoveIdleTimer = null;
    }
    document.body.classList.add('map-moving');
});
map.on('moveend zoomend', () => {
    if (_mapMoveIdleTimer) clearTimeout(_mapMoveIdleTimer);
    _mapMoveIdleTimer = setTimeout(() => {
        document.body.classList.remove('map-moving');
        _mapMoveIdleTimer = null;
    }, 80);
});

// Global non-blocking status toast (used for layer load/unload & live GPS status)
let _globalStatusToastTimer = null;
window.showStatusToast = function (message, isError = false) {
    let toast = document.getElementById("location-status-toast");
    if (!toast) {
        toast = document.createElement("div");
        toast.id = "location-status-toast";
        toast.className = "location-status-toast";
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.toggle("is-error", Boolean(isError));
    toast.classList.add("visible");
    if (_globalStatusToastTimer) clearTimeout(_globalStatusToastTimer);
    _globalStatusToastTimer = setTimeout(() => {
        toast.classList.remove("visible");
    }, isError ? 4200 : 2400);
};

// On-demand script loader (keeps ~1.13 MB of borelog/XLSX libraries off initial boot)
window._loadedScripts = {};
window.loadScriptOnce = function(src) {
    if (window._loadedScripts[src]) return window._loadedScripts[src];
    window._loadedScripts[src] = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = () => resolve(true);
        script.onerror = (err) => {
            delete window._loadedScripts[src];
            reject(err);
        };
        document.head.appendChild(script);
    });
    return window._loadedScripts[src];
};

window.ensureBorelogVisualizerLoaded = function() {
    if (typeof window.renderBorelogChart === 'function') return Promise.resolve(true);
    return window.loadScriptOnce('resources/BorelogVisualizer.js?v=17');
};

window.ensureXlsxExportLoaded = async function() {
    if (typeof window.ExcelJS === 'undefined') {
        await window.loadScriptOnce('resources/exceljs.min.js');
    }
    if (typeof window.exportBorelogToXLSX !== 'function') {
        await window.loadScriptOnce('resources/MultiTab_XLSX_Export_Engine.js?v=18');
    }
    return true;
};

// Shared rAF-throttled tooltip positioning & feature tooltip builder (eliminates per-feature closures)
let _tooltipRafId = null;
let _tooltipNextX = 0;
let _tooltipNextY = 0;
function scheduleTooltipPosition(pageX, pageY) {
    _tooltipNextX = pageX + 15;
    _tooltipNextY = pageY + 15;
    if (_tooltipRafId !== null) return;
    _tooltipRafId = requestAnimationFrame(() => {
        _tooltipRafId = null;
        const tooltip = document.getElementById("tooltip");
        if (tooltip && !window.featureTooltipLocked) {
            tooltip.style.transform = `translate3d(${_tooltipNextX}px, ${_tooltipNextY}px, 0)`;
        }
    });
}

function populateFeatureTooltip(feature, layerInfo) {
    const props = (feature && feature.properties) || {};
    let headerValue = " ";
    let displayKeys = null;

    if (props.keys) {
        let parsedKeys = [];
        try {
            let keysStr = props.keys;
            if (typeof keysStr === "string") {
                let regex = /\[(.*?)\]/g;
                let match;
                while ((match = regex.exec(keysStr)) !== null) {
                    let content = match[1].trim();
                    let splitIndex = -1;
                    let configEnd = content.lastIndexOf('=>)');
                    if (configEnd !== -1) {
                        splitIndex = content.indexOf(',', configEnd);
                    } else {
                        splitIndex = content.indexOf(',');
                    }
                    if (splitIndex !== -1) {
                        let keyPart = content.substring(0, splitIndex).trim();
                        let label = content.substring(splitIndex + 1).trim();
                        parsedKeys.push([keyPart, label]);
                    }
                }
            } else {
                parsedKeys = keysStr;
            }
        } catch (err) { }
        if (parsedKeys && parsedKeys.length > 0) {
            let hasNameInKeys = false;
            for (let k = 0; k < parsedKeys.length; k++) {
                const fieldName = parsedKeys[k][0].toLowerCase();
                if (["name", "title", "road_name", "river_name", "locality", "borelog_name"].includes(fieldName)) {
                    hasNameInKeys = true;
                    break;
                }
            }

            if (hasNameInKeys) {
                let hVal = props[parsedKeys[0][0]];
                headerValue = hVal !== undefined && hVal !== null && hVal !== "" ? hVal : " ";
                displayKeys = parsedKeys.slice(1);
            } else if (props.Name || props.name || props.borelog_name || props.road_name || props.river_name || props.locality) {
                headerValue = props.Name || props.name || props.borelog_name || props.road_name || props.river_name || props.locality;
                displayKeys = parsedKeys;
            } else {
                let hVal = props[parsedKeys[0][0]];
                headerValue = hVal !== undefined && hVal !== null && hVal !== "" ? hVal : " ";
                displayKeys = parsedKeys.slice(1);
            }
        }
    } else {
        headerValue = props.contour !== undefined && props.contour !== null ? `Contour: ${props.contour} m` : props.name || props.borelog_name || props.road_name || props.river_name || props.locality || " ";
    }

    const tooltipName = document.getElementById("tooltip-name");
    const tooltipLayer = document.getElementById("tooltip-layer");
    const tooltipRef = document.getElementById("tooltip-ref");
    const tooltip = document.getElementById("tooltip");
    if (tooltipName) tooltipName.textContent = headerValue;
    if (tooltipLayer) tooltipLayer.textContent = layerInfo.name;
    if (tooltipRef) {
        if ((layerInfo.tab === "Demands" || props.acquisition_type) && props.code) {
            tooltipRef.textContent = props.code;
            tooltipRef.style.display = "inline-flex";
        } else {
            tooltipRef.style.display = "none";
        }
    }
    renderTooltipProps(props, displayKeys, layerInfo);
    if (tooltip) {
        tooltip.classList.remove("hidden");
        tooltip.classList.add("visible");
    }
}


// ============================================================================
// BASEMAP COMPOSITE MANAGER
// ============================================================================

window.basemapCompositeManager = {
    mode: 'single', // 'single' | 'composite'
    basemapConfigs: [],
    primaryConfig: null,
    secondaryConfig: null,
    primaryTileLayer: null,
    secondaryTileLayer: null,
    opacity: 0.8,
    blendMode: 'normal',
    isSwipeActive: false,
    swipePercent: 50,
    swipeDividerEl: null,

    init(basemapConfigs) {
        this.basemapConfigs = basemapConfigs || [];
        this.initSwipeControl();
        this.initUI();
    },

    initSwipeControl() {
        if (this.swipeDividerEl) return;
        const mapEl = document.getElementById("map");
        if (!mapEl) return;
        const divider = document.createElement("div");
        divider.id = "basemap-swipe-divider";
        divider.style.display = "none";
        divider.style.left = "50%";
        divider.innerHTML = '<div class="swipe-divider-handle">&#x25C0;&#x25B6;</div>';
        mapEl.appendChild(divider);
        this.swipeDividerEl = divider;

        let isDragging = false;
        const updateSwipe = (clientX) => {
            const rect = mapEl.getBoundingClientRect();
            const x = clientX - rect.left;
            const pct = Math.max(0, Math.min(100, (x / rect.width) * 100));
            this.swipePercent = pct;
            divider.style.left = `${pct}%`;
            const secPane = map.getPane('baseTilePaneSecondary');
            if (secPane && this.isSwipeActive) {
                secPane.style.clipPath = `polygon(${pct}% 0, 100% 0, 100% 100%, ${pct}% 100%)`;
            }
        };

        divider.addEventListener('mousedown', (e) => {
            isDragging = true;
            divider.classList.add('dragging');
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
            if (!isDragging) return;
            updateSwipe(e.clientX);
        });
        window.addEventListener('mouseup', () => {
            if (isDragging) {
                isDragging = false;
                divider.classList.remove('dragging');
            }
        });

        divider.addEventListener('touchstart', () => {
            isDragging = true;
            divider.classList.add('dragging');
        }, { passive: true });
        window.addEventListener('touchmove', (e) => {
            if (!isDragging || !e.touches || !e.touches[0]) return;
            updateSwipe(e.touches[0].clientX);
        }, { passive: true });
        window.addEventListener('touchend', () => {
            if (isDragging) {
                isDragging = false;
                divider.classList.remove('dragging');
            }
        });
    },

    initUI() {
        const baseSelect = document.getElementById("composite-base-select");
        const overlaySelect = document.getElementById("composite-overlay-select");
        const opacitySlider = document.getElementById("composite-opacity-slider");
        const opacityVal = document.getElementById("composite-opacity-val");
        // const blendSelect = document.getElementById("composite-blend-select");
        // const swipeToggle = document.getElementById("composite-swipe-toggle");
        const modeBtns = document.querySelectorAll(".basemap-mode-btn");

        if (baseSelect && overlaySelect && this.basemapConfigs.length > 0) {
            baseSelect.innerHTML = "";
            overlaySelect.innerHTML = "";
            this.basemapConfigs.forEach(cfg => {
                const opt1 = document.createElement("option");
                opt1.value = cfg.name;
                opt1.textContent = cfg.name;
                baseSelect.appendChild(opt1);

                const opt2 = document.createElement("option");
                opt2.value = cfg.name;
                opt2.textContent = cfg.name;
                overlaySelect.appendChild(opt2);
            });

            // Default selections: Base -> Satellite Imagery (or first), Overlay -> ESRI Transportation (or second)
            const sat = this.basemapConfigs.find(c => c.name.toLowerCase().includes("satellite")) || this.basemapConfigs[0];
            const trans = this.basemapConfigs.find(c => c.name.toLowerCase().includes("transportation") || c.name.toLowerCase().includes("road")) || this.basemapConfigs[1] || this.basemapConfigs[0];
            
            if (sat) baseSelect.value = sat.name;
            if (trans) overlaySelect.value = trans.name;

            baseSelect.addEventListener("change", () => {
                this.setPrimary(baseSelect.value);
            });
            overlaySelect.addEventListener("change", () => {
                this.setSecondary(overlaySelect.value);
            });
        }

        if (opacitySlider && opacityVal) {
            opacitySlider.addEventListener("input", (e) => {
                const val = parseInt(e.target.value, 10);
                opacityVal.textContent = `${val}%`;
                this.setOpacity(val / 100);
            });
        }

        // if (blendSelect) {
        //     blendSelect.addEventListener("change", (e) => {
        //         this.setBlendMode(e.target.value);
        //     });
        // }

        // if (swipeToggle) {
        //     swipeToggle.addEventListener("change", (e) => {
        //         this.setSwipe(e.target.checked);
        //     });
        // }

        modeBtns.forEach(btn => {
            btn.addEventListener("click", () => {
                modeBtns.forEach(b => b.classList.remove("active"));
                btn.classList.add("active");
                this.setMode(btn.dataset.mode);
            });
        });

        // Presets
        // document.querySelectorAll(".composite-preset-badge").forEach(badge => {
        //     badge.addEventListener("click", () => {
        //         this.applyPreset(badge.dataset.preset);
        //     });
        // });
    },

    setMode(newMode) {
        this.mode = newMode;
        const singleContainer = document.getElementById("single-basemaps-card");
        const compositeCard = document.getElementById("basemap-composite-card");
        
        if (newMode === 'composite') {
            if (singleContainer) singleContainer.style.display = 'none';
            if (compositeCard) compositeCard.style.display = 'flex';
            
            // Remove single active basemap from map
            if (window.activeBasemapLayer) {
                map.removeLayer(window.activeBasemapLayer);
            }

            const baseSelect = document.getElementById("composite-base-select");
            const overlaySelect = document.getElementById("composite-overlay-select");
            if (baseSelect) this.setPrimary(baseSelect.value);
            if (overlaySelect) this.setSecondary(overlaySelect.value);
            this.setBlendMode(this.blendMode);
            this.setOpacity(this.opacity);
            if (this.isSwipeActive) this.setSwipe(true);
        } else {
            if (singleContainer) singleContainer.style.display = 'block';
            if (compositeCard) compositeCard.style.display = 'none';
            
            // Remove secondary layer and swipe
            if (this.secondaryTileLayer) {
                map.removeLayer(this.secondaryTileLayer);
                this.secondaryTileLayer = null;
            }
            if (this.primaryTileLayer) {
                map.removeLayer(this.primaryTileLayer);
                this.primaryTileLayer = null;
            }
            this.setSwipe(false);

            // Restore active single basemap
            if (window.activeBasemapLayer) {
                if (typeof window.singleBasemapOpacity === 'number' && typeof window.activeBasemapLayer.setOpacity === 'function') {
                    window.activeBasemapLayer.setOpacity(window.singleBasemapOpacity);
                }
                window.activeBasemapLayer.addTo(map);
                window.activeBasemapLayer.bringToBack();
            } else {
                // Trigger checked radio
                const checkedRadio = singleContainer ? singleContainer.querySelector(".layer-load-cb:checked") : null;
                if (checkedRadio) checkedRadio.dispatchEvent(new Event("change"));
            }
        }
    },

    getAttribution(cfg) {
        if (!cfg || !cfg.credit_page) return '';
        const match = cfg.credit_page.match(/^(.*?)\s*\[(.*?)\]$/);
        if (match) return `&copy; <a href="${match[1].trim()}" target="_blank">${match[2].trim()}</a>`;
        return cfg.credit_page;
    },

    setPrimary(layerName) {
        const cfg = this.basemapConfigs.find(c => c.name === layerName);
        if (!cfg) return;
        this.primaryConfig = cfg;
        if (this.primaryTileLayer) map.removeLayer(this.primaryTileLayer);

        const maxZoom = parseInt(cfg.zoom_level, 10) || 19;
        this.primaryTileLayer = L.tileLayer(cfg.filename, {
            maxZoom: maxZoom,
            attribution: this.getAttribution(cfg),
            pane: 'baseTilePanePrimary'
        });
        if (this.mode === 'composite') {
            this.primaryTileLayer.addTo(map);
            this.primaryTileLayer.bringToBack();
        }
    },

    setSecondary(layerName) {
        const cfg = this.basemapConfigs.find(c => c.name === layerName);
        if (!cfg) return;
        this.secondaryConfig = cfg;
        if (this.secondaryTileLayer) map.removeLayer(this.secondaryTileLayer);

        const maxZoom = parseInt(cfg.zoom_level, 10) || 19;
        this.secondaryTileLayer = L.tileLayer(cfg.filename, {
            maxZoom: maxZoom,
            attribution: this.getAttribution(cfg),
            pane: 'baseTilePaneSecondary',
            opacity: this.opacity
        });
        if (this.mode === 'composite') {
            this.secondaryTileLayer.addTo(map);
            const secPane = map.getPane('baseTilePaneSecondary');
            if (secPane) {
                secPane.style.mixBlendMode = this.blendMode;
                if (this.isSwipeActive) {
                    secPane.style.clipPath = `polygon(${this.swipePercent}% 0, 100% 0, 100% 100%, ${this.swipePercent}% 100%)`;
                } else {
                    secPane.style.clipPath = '';
                }
            }
        }
    },

    setOpacity(val) {
        this.opacity = val;
        if (this.secondaryTileLayer) {
            this.secondaryTileLayer.setOpacity(val);
        }
    },

    setBlendMode(mode) {
        this.blendMode = mode;
        const secPane = map.getPane('baseTilePaneSecondary');
        if (secPane) {
            secPane.style.mixBlendMode = mode;
        }
    },

    setSwipe(active) {
        this.isSwipeActive = active;
        const secPane = map.getPane('baseTilePaneSecondary');
        if (active) {
            if (this.swipeDividerEl) this.swipeDividerEl.style.display = 'block';
            if (secPane) {
                secPane.style.clipPath = `polygon(${this.swipePercent}% 0, 100% 0, 100% 100%, ${this.swipePercent}% 100%)`;
            }
        } else {
            if (this.swipeDividerEl) this.swipeDividerEl.style.display = 'none';
            if (secPane) {
                secPane.style.clipPath = '';
            }
        }
    },

    applyPreset(presetKey) {
        const baseSelect = document.getElementById("composite-base-select");
        const overlaySelect = document.getElementById("composite-overlay-select");
        const opacitySlider = document.getElementById("composite-opacity-slider");
        const opacityVal = document.getElementById("composite-opacity-val");
        const blendSelect = document.getElementById("composite-blend-select");

        let baseName = "";
        let overlayName = "";
        let op = 0.8;
        let blend = "normal";

        if (presetKey === "sat_roads") {
            baseName = "Satellite Imagery";
            overlayName = "ESRI Transportation";
            op = 1.0;
            blend = "normal";
        } else if (presetKey === "topo_roads") {
            baseName = "ESRI Topographic";
            overlayName = "ESRI Transportation";
            op = 0.9;
            blend = "normal";
        } else if (presetKey === "sat_topo") {
            baseName = "Satellite Imagery";
            overlayName = "ESRI Topographic";
            op = 0.65;
            blend = "multiply";
        } else if (presetKey === "cycle_roads") {
            baseName = "Satellite Imagery";
            overlayName = "CycleOSM";
            op = 0.75;
            blend = "overlay";
        }

        const hasBase = this.basemapConfigs.some(c => c.name === baseName);
        const hasOverlay = this.basemapConfigs.some(c => c.name === overlayName);
        if (hasBase && baseSelect) baseSelect.value = baseName;
        if (hasOverlay && overlaySelect) overlaySelect.value = overlayName;
        if (opacitySlider) opacitySlider.value = Math.round(op * 100);
        if (opacityVal) opacityVal.textContent = `${Math.round(op * 100)}%`;
        if (blendSelect) blendSelect.value = blend;

        this.setPrimary(hasBase ? baseName : (baseSelect ? baseSelect.value : ""));
        this.setSecondary(hasOverlay ? overlayName : (overlaySelect ? overlaySelect.value : ""));
        this.setOpacity(op);
        this.setBlendMode(blend);
    }
};



// ============================================================================
// UI ELEMENT REFERENCES
// ============================================================================

window.allLayerConfigs = [];
window.activeBasemapLayer = null;
window.activeBasemapItem = null;
const tabsContainerEl = document.getElementById("dynamic-tabs-container");
const tabContentAreaEl = document.getElementById("tab-content-area");
const tooltip = document.getElementById("tooltip");
const tooltipRef = document.getElementById("tooltip-ref");
const tooltipLayer = document.getElementById("tooltip-layer");
const tooltipName = document.getElementById("tooltip-name");
const tooltipDetails = document.getElementById("tooltip-details");

// ============================================================================
// COLOR PALETTE & LAYER STORAGE
// ============================================================================

const engineeringColors = [
    "#1d46e9",
    "#4a90e2",
    "#76c33b",
    "#ffe734",
    "#9f7aea",
    "#ed8936",
    "#00b5d8",
    "#3b82f6",
    "#f59e0b",
    "#f11e1e",
    "#616874",
    "#10b981",
];

const loadedLayers = {};

// ============================================================================
// PANEL PIN BUTTONS (KEEP PANELS VISIBLE)
// ============================================================================

const pinBtn = document.getElementById("pin-btn");
const panelContainer = document.querySelector(".side-panel-container");

if (pinBtn && panelContainer) {
    pinBtn.addEventListener("click", () => {
        panelContainer.classList.toggle("pinned");
        pinBtn.classList.toggle("pinned-active");
    });
}

// Right panel pin close button
const rightPinBtn = document.getElementById("right-pin-btn");
const rightPanelContainer = document.getElementById("right-panel-container");
if (rightPinBtn && rightPanelContainer) {
    rightPinBtn.addEventListener("click", () => {
        rightPanelContainer.classList.remove("pinned");
    });
}

window.parseSearchOn = function(searchOnStr) {
    if (!searchOnStr || !searchOnStr.trim()) return [];
    const results = [];
    const bracketRegex = /\[\s*([^,\]]+?)\s*(?:,\s*([^\]]+?)\s*)?\]/g;
    let match;
    let hasBrackets = false;
    while ((match = bracketRegex.exec(searchOnStr)) !== null) {
        hasBrackets = true;
        const fieldName = match[1].trim();
        const maskName = match[2] ? match[2].trim() : fieldName;
        if (fieldName) {
            results.push({ field: fieldName, mask: maskName });
        }
    }
    if (!hasBrackets) {
        searchOnStr.split(",").forEach(item => {
            const trimmed = item.trim();
            if (trimmed) {
                results.push({ field: trimmed, mask: trimmed });
            }
        });
    }
    return results;
};

window.openRightLegendPanel = function(layerInfo, classEntries) {
    const rightPanelTitle = document.getElementById("right-panel-title");
    const rightPanelContent = document.getElementById("right-panel-content");
    const rightPanelContainer = document.getElementById("right-panel-container");
    if (rightPanelTitle) rightPanelTitle.textContent = layerInfo.name;
    if (rightPanelContent) {
        rightPanelContent.innerHTML = "";
        const isMapFromLegends = !!layerInfo.map_from_legends;
        for (const [cName, cData] of classEntries) {
            const itemEl = document.createElement("div");
            itemEl.className = `right-legend-item ${isMapFromLegends ? "clickable-legend-search" : ""}`;
            if (isMapFromLegends) {
                itemEl.title = `Click to filter/search ${layerInfo.name} for "${cName}"`;
            }
            itemEl.innerHTML = `
                <div class="right-legend-color" style="background: ${cData};"></div>
                <span class="right-legend-name" style="flex: 1; word-break: break-word;">${cName}</span>
                ${isMapFromLegends ? `
                    <span class="legend-search-hint" style="font-size: 10px; font-weight: 600; color: #1c508c; display: flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 4px; background: rgba(28, 80, 140, 0.08);">
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                        Filter
                    </span>
                ` : ""}
            `;
            if (isMapFromLegends) {
                itemEl.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (typeof window.executeLegendSearch === "function") {
                        window.executeLegendSearch(layerInfo.name, cName, itemEl);
                    }
                });
            }
            rightPanelContent.appendChild(itemEl);
        }
    }
    if (rightPanelContainer) rightPanelContainer.classList.add("pinned");
};

// ============================================================================
// PANEL HOVER STATE (PREVENT MAP INTERACTION BLEED)
// ============================================================================
window.isOverPanel = false;
document.querySelectorAll('.side-panel-container, .right-panel-container, #search-container, #search-modal').forEach(panel => {
    panel.addEventListener('mouseenter', () => { window.isOverPanel = true; });
    panel.addEventListener('mouseleave', () => { window.isOverPanel = false; });
});

// ============================================================================
// FEATURE STYLING FUNCTIONS
// ============================================================================

const getFeatureStyle = (feature, defaultColor, layerTransparency = null) => {
    let color = defaultColor;
    let weight = 1.5;

    // Check if data-driven styling is available
    if (feature.properties) {
        let fc = feature.properties.color || feature.properties.f_class_color;
        if (!fc) {
            const acqType = (feature.properties.acquisition_type || feature.properties.structure_type || "").toLowerCase();
            if (acqType.includes("bridge")) fc = "#112047";
            else if (acqType.includes("culvert")) fc = "#1c508c";
        }
        if (fc) {
            if (!fc.startsWith('#') && !fc.startsWith('rgb')) fc = '#' + fc;
            color = fc;
        }
    }

    if (!feature.geometry) return {}; // Handle features with null geometry
    const geomType = feature.geometry.type;
    const isPolygon = geomType.includes("Polygon");
    const isPoint = geomType.includes("Point");

    // Handle weight from feature properties if exists
    if (
        feature.properties &&
        feature.properties.f_class_weight !== undefined &&
        feature.properties.f_class_weight !== null
    ) {
        let pct = parseFloat(feature.properties.f_class_weight);
        if (pct === 0) {
            return { weight: 0, opacity: 0, fillOpacity: 0, color: "transparent" };
        }
        weight = isPolygon ? (0.75 * pct) / 100 : isPoint ? (1 * pct) / 100 : (1.5 * pct) / 100;
    } else {
        weight = isPolygon ? 0.75 : isPoint ? 1 : 1.5;
    }

    if (layerTransparency !== null && layerTransparency < 0) {
        return { weight: 0, opacity: 0, fillOpacity: 0, color: "transparent", interactive: false };
    }

    let finalOpacity = 0.8;
    let finalFillOpacity = isPolygon ? 0.3 : isPoint ? 0.8 : 1;

    let t = null;
    if (layerTransparency !== null && layerTransparency > 0) {
        t = parseFloat(layerTransparency);
    } else if (
        feature.properties &&
        feature.properties.f_class_transparency !== undefined &&
        feature.properties.f_class_transparency !== null &&
        feature.properties.f_class_transparency !== ""
    ) {
        t = parseFloat(feature.properties.f_class_transparency);
    }

    if (t !== null && !isNaN(t)) {
        finalOpacity = (100 - t) / 100;
        finalFillOpacity = isPolygon ? Math.min(0.3, finalOpacity) : isPoint ? Math.min(0.8, finalOpacity) : finalOpacity;
    }

    return {
        color: isPoint ? "#1e293b" : color,
        fillColor: color,
        weight: isPoint ? 0.5 : weight,
        fillOpacity: finalFillOpacity,
        opacity: finalOpacity,
        lineCap: "round",
        radius: isPoint ? 3.5 : undefined,
    };
};

const getHighlightStyle = (feature, color) => {
    const isPolygon = feature.geometry.type.includes("Polygon");
    const isPoint = feature.geometry.type.includes("Point");
    const isDemand = (feature.properties && feature.properties.acquisition_type) || (feature.properties && feature.properties.stage);
    if (isDemand) {
        return {
            weight: 3.5,
            color: "#95d4e5", // Arctic Ice Halo Accent from palette
            fillColor: feature.properties.color || color,
            fillOpacity: 1,
            opacity: 1,
            radius: 10
        };
    }
    return {
        weight: isPolygon ? 1.5 : isPoint ? 2 : 2.5,
        color: "#4a5568",
        fillOpacity: isPolygon ? 0.6 : isPoint ? 1 : 1,
        opacity: 1,
        radius: isPoint ? 3.5 : undefined,
    };
};

// ============================================================================
// TOOLTIP RENDERING
// ============================================================================

window.openImodal = function (targetID, val, options={isAwaitingBorelog:false, isApprovedBorelog:true}) {
    if (targetID === 'borelog-modal' && typeof window.openBorelogVisualizer === 'function') {
        window.openBorelogVisualizer(val, options);
    } else {
        const modal = document.getElementById(targetID) || document.getElementById('iframe-modal');
        if (modal) {
            const iframe = modal.querySelector('iframe');
            if (iframe) {
                let finalUrl = val;
                if (val && typeof val === 'string') {
                    if (val.startsWith("/api/demands/preview")) {
                        finalUrl = `${STATIC_BASE_URL}${val}`;
                    } else if (val.startsWith("/api/exchange")) {
                        finalUrl = (isLocalEnvironment ? `http://${window.location.hostname || "localhost"}:8787` : "https://acqform.rhdbridge.com") + val;
                    }
                }
                iframe.src = finalUrl;
            }
            modal.classList.remove('hidden');
        }
    }
};

const renderTooltipProps = (props, displayKeys, layerInfo) => {
    tooltipDetails.innerHTML = "";

    const otherPropsContainer = document.createElement("div");
    otherPropsContainer.className = "other-props-container";
    otherPropsContainer.style.display = "none";
    otherPropsContainer.style.flexDirection = "column";
    otherPropsContainer.style.gap = "8px";
    otherPropsContainer.style.marginTop = "8px";
    otherPropsContainer.style.borderTop = "1px dashed #e2e8f0";
    otherPropsContainer.style.paddingTop = "8px";

    let count = 0;

    const formatValue = (keyLabel, value) => {
        if (typeof value === "string") {
            const trimmed = value.trim();
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                const linkText = (keyLabel && keyLabel.toLowerCase().includes("see more"))
                    ? "Open Link"
                    : "See More";
                return `<a href="${trimmed}" target="_blank" rel="noopener noreferrer" class="detail-link" title="${trimmed}">${linkText}</a>`;
            }
            const isBorelogLayer = layerInfo && (
                (layerInfo.datatype && layerInfo.datatype.trim().toLowerCase() === 'borelogs') ||
                (layerInfo.table && layerInfo.table.toLowerCase().includes('borelog')) ||
                (layerInfo.name && layerInfo.name.toLowerCase().includes('borelog'))
            );
            if (isBorelogLayer && trimmed.toLowerCase().endsWith('.json')) {
                const isAwaitingBorelogFlag = (layerInfo && layerInfo.name && layerInfo.name.toLowerCase().includes("awaiting")) || trimmed.includes('/staged/');
                const isApprovedBorelogFlag = layerInfo && layerInfo.name && layerInfo.name.toLowerCase().includes("approved");
                const needsReviewFlag = layerInfo && layerInfo.name && layerInfo.name.toLowerCase().includes("review");
                return `<a href="javascript:void(0)" onclick="if(window.openBorelogVisualizer) { window.openBorelogVisualizer('${trimmed}', ${JSON.stringify({ isAwaitingBorelog: isAwaitingBorelogFlag, isApprovedBorelog: isApprovedBorelogFlag, needsReview: needsReviewFlag }).replace(/\"/g, '&quot;')}) } 
                else { alert('Visualizer not loaded.') }" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">See Borelog</a>`;
            }
            if (trimmed.toLowerCase().endsWith('.pdf')) {
                return `<a href="${trimmed}" target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${trimmed}</a>`;
            }
        }
        return value;
    };

    if (displayKeys) {
        // Data-driven keys logic
        for (const pair of displayKeys) {
            let fieldConfig = pair[0];
            const label = pair[1];

            let baseField = fieldConfig;
            let configStr = null;
            if (fieldConfig.includes('(=>') && fieldConfig.endsWith('=>)')) {
                let parts = fieldConfig.split('(=>');
                baseField = parts[0].trim();
                configStr = parts[1].replace('=>)', '').trim();
            }

            const val = props[baseField];

            if (val === undefined || val === null || val === "") continue;

            let formattedVal = formatValue(label, val);

            if (configStr) {
                let match = configStr.match(/^(\{.*?\})\s*,\s*(.*)$/);
                if (match) {
                    let typeFormat = {};
                    try {
                        let tfStr = match[1].replace(/^[{\s]+|[}\s]+$/g, '');
                        let kvPairs = tfStr.match(/(?:`[^`]*`|'[^']*'|"[^"]*"|[^,])+/g) || [];
                        kvPairs.forEach(kv => {
                            let colonIdx = kv.indexOf(':');
                            if (colonIdx !== -1) {
                                let k = kv.slice(0, colonIdx).trim();
                                let rawV = kv.slice(colonIdx + 1).trim();
                                let cleanV = rawV.replace(/^[`'"]+|[`'"]+$/g, '').trim();
                                typeFormat[k] = cleanV;
                            } else {
                                let valCandidate = kv.trim().replace(/^[`'"]+|[`'"]+$/g, '').trim();
                                if (valCandidate.includes('/') || valCandidate.startsWith('.')) {
                                    typeFormat['location'] = valCandidate;
                                }
                            }
                        });
                    } catch (e) { }

                    let remainingStr = match[2];
                    let rParts = remainingStr.split(',').map(s => s.trim());
                    let mask = rParts[0] || '';
                    let target = rParts[1] ? rParts[1].toLowerCase().trim() : '';
                    let targetID = rParts[2] ? rParts[2].trim() : '';

                    let linkText = mask ? mask : val;
                    let options = {isAwaitingBorelog: false, isApprovedBorelog: true, needsReview: false};

                    let fileUrl = val;

                    // Determine item type: 'file' or 'link' / 'weblink'
                    let rawType = (typeFormat.type || '').toLowerCase().trim();
                    let rawFormat = (typeFormat.format || '').toLowerCase().trim();

                    let itemType = 'file';
                    if (rawType === 'link' || rawType === 'weblink' || rawFormat === 'weblink') {
                        itemType = 'link';
                    } else if (rawType === 'file') {
                        itemType = 'file';
                    } else if (typeFormat.location || rawFormat || (typeof val === 'string' && val.includes('.'))) {
                        itemType = 'file';
                    } else if (typeof val === 'string' && (val.startsWith('http://') || val.startsWith('https://'))) {
                        itemType = 'link';
                    }

                    if (itemType === 'file') {
                        // Check [location]: If location is present (it may either be available locally or online)
                        if (typeFormat.location) {
                            let loc = typeFormat.location.trim();
                            if (loc.startsWith("http://") || loc.startsWith("https://")) {
                                // Online location
                                if (!loc.endsWith('/') && !val.startsWith('/')) {
                                    loc += '/';
                                }
                                fileUrl = `${loc}${val}`;
                            } else {
                                // Local location
                                loc = loc.replace(/^\.\//, '');
                                if (loc.toLowerCase().startsWith("maps/")) {
                                    loc = loc.slice(5);
                                } else if (loc.toLowerCase().startsWith("/maps/")) {
                                    loc = loc.slice(6);
                                }
                                if (loc && !loc.endsWith('/')) {
                                    loc += '/';
                                }

                                const basePath = STATIC_BASE_URL;
                                if (loc.startsWith("/")) {
                                    fileUrl = `${basePath}/maps${loc}${val}`;
                                } else {
                                    fileUrl = `${basePath}/maps/${loc}${val}`;
                                }
                            }
                        } else {
                            // Location not explicitly specified
                            if (typeof val === 'string' && (val.startsWith("http://") || val.startsWith("https://"))) {
                                fileUrl = val;
                            } else if (typeof val === 'string' && val.startsWith("/api/")) {
                                fileUrl = `${STATIC_BASE_URL}${val}`;
                            } else {
                                const basePath = STATIC_BASE_URL;
                                fileUrl = `${basePath}/maps/${val}`;
                            }
                        }

                        // Check [Datapoint type]: If 'borelogs' datatype
                        const isBorelogDatatype = (
                            (layerInfo && layerInfo.datatype && layerInfo.datatype.trim().toLowerCase() === 'borelogs') ||
                            (layerInfo && layerInfo.table && layerInfo.table.toLowerCase().includes('borelog')) ||
                            (layerInfo && layerInfo.name && layerInfo.name.toLowerCase().includes('borelog')) ||
                            fileUrl.toLowerCase().includes('borelog')
                        );

                        const rawFormat = (typeFormat.format || '').toLowerCase().trim();
                        const ext = (fileUrl.split('?')[0].split('.').pop() || '').toLowerCase();
                        const isJson = rawFormat === 'json' || ext === 'json';
                        const isPdf = rawFormat === 'pdf' || ext === 'pdf';

                        if (isBorelogDatatype) {
                            if (isJson) {
                                // [format:JSON] then IModal => [Opens in Borelog Visualizer]
                                let isAwaitingBorelogFlag = (layerInfo && layerInfo.name && layerInfo.name.toLowerCase().includes("awaiting")) || fileUrl.includes('/staged/');
                                options.isAwaitingBorelog = isAwaitingBorelogFlag;
                                formattedVal = `<a href="javascript:void(0)" onclick="openImodal('borelog-modal', '${fileUrl}', ${JSON.stringify(options).replace(/"/g, '&quot;')})" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            } else if (isPdf) {
                                // [format:pdf] then open in newtab
                                formattedVal = `<a href="${fileUrl}" target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            } else {
                                // [format: other types] then download
                                formattedVal = `<a href="${fileUrl}" download target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            }
                        } else {
                            // If other datatypes
                            if (target === 'newtab') {
                                // - [newtab] open in newtab
                                formattedVal = `<a href="${fileUrl}" target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            } else if (target === 'imodal' && targetID && targetID !== 'borelog-modal') {
                                formattedVal = `<a href="javascript:void(0)" onclick="openImodal('${targetID}', '${fileUrl}', ${JSON.stringify(options).replace(/"/g, '&quot;')})" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            } else {
                                // - [default] download it
                                formattedVal = `<a href="${fileUrl}" download target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                            }
                        }
                    } else if (itemType === 'link') {
                        // if [type:link] ---> Check [newtab] : open in newtab, [default]: open it directly
                        if (target === 'newtab') {
                            formattedVal = `<a href="${fileUrl}" target="_blank" rel="noopener noreferrer" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                        } else {
                            formattedVal = `<a href="${fileUrl}" class="detail-link" style="color:var(--accent-blue); text-decoration:underline; cursor:pointer;">${linkText}</a>`;
                        }
                    }
                }
            }

            const row = document.createElement("div");
            row.className = "detail-row";
            row.innerHTML = `<span class="detail-key">${label}</span><span class="detail-val">${formattedVal}</span>`;

            const isDemandFeature = Boolean(
                (layerInfo && (layerInfo.tab === "Demands" || layerInfo.datatype === "Demands")) ||
                props.acquisition_type
            );
            const visibleThreshold = isDemandFeature ? 6 : 3;

            if (count < visibleThreshold) tooltipDetails.appendChild(row);
            else otherPropsContainer.appendChild(row);
            count++;
        }
    } else {
        // Fallback logic for layers without 'keys'
        const skipKeys = [
            "id",
            "original_id",
            "fid",
            "objectid",
            "type",
            "name",
            "road_name",
            "river_name",
            "rhd_ref",
            "shape_leng",
            "shape_length",
            "shape_area",
            "st_area(shape)",
            "st_length(shape)",
            "class_lad",
            "re_class",
            "objectid_1",
            "objectid_12",
            "bridge_sif",
            "contour",
            "rmms_link",
            "keys",
            "f_class_name",
            "f_class_color",
            "f_class_weight",
        ];

        for (const [key, value] of Object.entries(props)) {
            if (
                skipKeys.includes(key.toLowerCase()) ||
                value === null ||
                value === undefined ||
                value === ""
            )
                continue;

            const label = key.replace(/_/g, " ");
            const formattedVal = formatValue(label, value);

            const row = document.createElement("div");
            row.className = "detail-row";
            row.innerHTML = `<span class="detail-key">${label}</span><span class="detail-val">${formattedVal}</span>`;

            const isDemandFeature = Boolean(
                (layerInfo && (layerInfo.tab === "Demands" || layerInfo.datatype === "Demands")) ||
                props.acquisition_type
            );
            const visibleThreshold = isDemandFeature ? 6 : 3;

            if (count < visibleThreshold) tooltipDetails.appendChild(row);
            else otherPropsContainer.appendChild(row);
            count++;
        }
    }

    // Add "See More" button if there are hidden properties
    if (otherPropsContainer.children.length > 0) {
        tooltipDetails.appendChild(otherPropsContainer);

        const seeMoreBtn = document.createElement("button");
        seeMoreBtn.className = "see-more-btn";
        seeMoreBtn.textContent = "See more ▼";
        seeMoreBtn.onclick = (e) => {
            e.stopPropagation();
            if (otherPropsContainer.style.display === "none") {
                otherPropsContainer.style.display = "flex";
                seeMoreBtn.textContent = "See less ▲";
            } else {
                otherPropsContainer.style.display = "none";
                seeMoreBtn.textContent = "See more ▼";
            }
        };
        tooltipDetails.appendChild(seeMoreBtn);
    }

    if (tooltipDetails.children.length === 0) {
        tooltipDetails.style.display = "none";
    } else {
        tooltipDetails.style.display = "flex";
    }
};

tooltip.addEventListener("mouseenter", () => {
    if (window.tooltipHideTimeout) clearTimeout(window.tooltipHideTimeout);
});
tooltip.addEventListener("mouseleave", () => {
    if (!window.featureTooltipLocked) {
        tooltip.classList.remove("visible");
        tooltip.classList.add("hidden");
        tooltip.style.transform = "translate3d(-9999px, -9999px, 0)";
    }
});
L.DomEvent.disableClickPropagation(tooltip);
L.DomEvent.disableScrollPropagation(tooltip);

// Ensure tooltip starts hidden off-screen to avoid ghost text hit-testing
tooltip.classList.add("hidden");
tooltip.style.transform = "translate3d(-9999px, -9999px, 0)";

// Dismiss unlocked hover tooltip immediately when map pan begins
map.on("dragstart", () => {
    if (!window.featureTooltipLocked) {
        if (window.tooltipHideTimeout) clearTimeout(window.tooltipHideTimeout);
        tooltip.classList.remove("visible");
        tooltip.classList.add("hidden");
        tooltip.style.transform = "translate3d(-9999px, -9999px, 0)";
    }
});

window.featureTooltipLocked = false;
window.activeFeatureLayer = null;

map.on("click", (e) => {
    // Check if Target Mode is active for Level Estimator
    const targetBtn = document.getElementById("target-btn");
    if (targetBtn && targetBtn.classList.contains("active")) {
        const lat = e.latlng.lat.toFixed(6);
        const lng = e.latlng.lng.toFixed(6);
        document.getElementById("coord-input").value = `${lat}, ${lng}`;

        targetBtn.classList.remove("active");
        document.getElementById("map").classList.remove("crosshair-cursor");
        document.getElementById("coord-marker-btn").click(); // Auto-estimate!
        return;
    }

    if (
        e.originalEvent &&
        e.originalEvent.target &&
        (e.originalEvent.target.closest("#tooltip") || e.originalEvent.target.closest("#gps-tooltip"))
    ) {
        return;
    }

    if (window.userLocationManager && typeof window.userLocationManager.closeTooltip === "function") {
        window.userLocationManager.closeTooltip();
    }

    if (window.featureTooltipLocked) {
        window.featureTooltipLocked = false;
        tooltip.classList.remove("visible");
        tooltip.classList.add("hidden");
        tooltip.style.transform = "translate3d(-9999px, -9999px, 0)";
        if (window.activeFeatureLayer && window.activeFeatureLayer.resetStyleFunc) {
            window.activeFeatureLayer.resetStyleFunc();
        }
        window.activeFeatureLayer = null;
    }
});

map.on('move', () => {
    if (window.featureTooltipLocked && window.lockedLatLng) {
        // Calculate the map container offset to align with pageX/pageY
        const mapRect = document.getElementById("map").getBoundingClientRect();
        const pt = map.latLngToContainerPoint(window.lockedLatLng);
        tooltip.style.transform = `translate3d(${mapRect.left + pt.x + 15}px, ${mapRect.top + pt.y + 15}px, 0)`;
    }
    if (window.userLocationManager && typeof window.userLocationManager.repositionTooltip === "function") {
        window.userLocationManager.repositionTooltip();
    }
});

// ============================================================================
// LAYER FETCHING AND RENDERING
// ============================================================================

async function fetchAndRenderLayers() {
    try {
        // Fix Race Condition: Wait for raster metadata before processing layers
        try {
            const rMetaRes = await fetch(`${API_BASE_URL.replace("/api", "")}/maps/raster_metadata.json`);
            if (rMetaRes.ok) {
                window.rasterMetadata = await rMetaRes.json();
            }
        } catch (e) {
            console.warn("No raster metadata:", e);
        }

        const authHash = window.adminCredentials || sessionStorage.getItem('adminCredentials');
        const reqHeaders = authHash ? { 'Authorization': 'Basic ' + authHash } : {};

        const response = await fetch(`${API_BASE_URL}/layers`, { headers: reqHeaders });
        const layers = await response.json();
        window.allLayerConfigs = layers;

        // Update header authentication status chip
        if (typeof window.updateWebmasterHeaderStatus === 'function') {
            window.updateWebmasterHeaderStatus();
        }

        // Build Tabs
        let uniqueTabs = [
            ...new Set(layers.map((l) => l.tab || "Uncategorized")),
        ].filter(t => t.toLowerCase() !== "hidden");
        uniqueTabs.push("Control Tools");
        uniqueTabs.push("About Us");

        tabsContainerEl.innerHTML = "";
        tabContentAreaEl.innerHTML = "";

        const tabContentWrappers = {};

        uniqueTabs.forEach((tabName, idx) => {
            const slug = tabName.toLowerCase().replace(/[^a-z0-9]/g, "-");

            // Create tab button
            const tabBtn = document.createElement("div");
            tabBtn.className = `tab ${idx === 0 ? "active" : ""}`;
            tabBtn.textContent = tabName;
            tabBtn.dataset.target = `tab-content-${slug}`;
            tabsContainerEl.appendChild(tabBtn);

            // Create tab content container
            const tabContent = document.createElement("div");
            tabContent.id = `tab-content-${slug}`;
            tabContent.className = `tab-content ${idx === 0 ? "active" : ""}`;
            tabContentAreaEl.appendChild(tabContent);

            tabContentWrappers[tabName] = tabContent;
        });

        // Add tab slider
        const slider = document.createElement("div");
        slider.className = "tab-slider";
        tabsContainerEl.appendChild(slider);

        // Tab switching logic
        const updateSlider = (activeTab) => {
            if (window.innerWidth <= 767) {
                slider.style.height = "3px";
                slider.style.width = activeTab.offsetWidth + "px";
                slider.style.transform = `translateX(${activeTab.offsetLeft}px)`;
                slider.style.top = "auto";
                slider.style.bottom = "-1px";
                slider.style.right = "auto";
                slider.style.left = "0";
            } else {
                slider.style.width = "3px";
                slider.style.height = activeTab.offsetHeight + "px";
                slider.style.transform = `translateY(${activeTab.offsetTop}px)`;
                slider.style.top = "0";
                slider.style.bottom = "auto";
                slider.style.right = "-2px";
                slider.style.left = "auto";
            }
        };

        window.addEventListener('resize', () => {
            const activeTab = tabsContainerEl.querySelector(".tab.active");
            if (activeTab) updateSlider(activeTab);
        });

        tabsContainerEl.addEventListener("click", (e) => {
            if (e.target.classList.contains("tab")) {
                // Remove active from all tabs
                tabsContainerEl
                    .querySelectorAll(".tab")
                    .forEach((t) => t.classList.remove("active"));
                tabContentAreaEl
                    .querySelectorAll(".tab-content")
                    .forEach((c) => c.classList.remove("active"));

                // Add active to clicked
                e.target.classList.add("active");
                const targetId = e.target.dataset.target;
                document.getElementById(targetId).classList.add("active");

                if (targetId === "tab-content-about-us") {
                    tabContentAreaEl.classList.add("no-scrollbar");
                } else {
                    tabContentAreaEl.classList.remove("no-scrollbar");
                }

                updateSlider(e.target);
            }
        });

        // Initial slider positioning (wait for DOM to settle)
        setTimeout(() => {
            const activeTab = tabsContainerEl.querySelector(".tab.active");
            if (activeTab) {
                updateSlider(activeTab);
                if (activeTab.dataset.target === "tab-content-about-us") {
                    tabContentAreaEl.classList.add("no-scrollbar");
                }
            }
        }, 100);

        // Fetch About Us content
        if (tabContentWrappers["About Us"]) {
            fetch(`${API_BASE_URL}/about_us`)
                .then((res) => res.json())
                .then((data) => {
                    tabContentWrappers["About Us"].innerHTML =
                        `<div id="about-us-content">${marked.parse ? marked.parse(data.content, { breaks: true }) : data.content}</div>`;
                })
                .catch((err) => {
                    tabContentWrappers["About Us"].innerHTML =
                        `<div id="about-us-content">Could not load About Us.</div>`;
                });
        }


        if (tabContentWrappers["Control Tools"]) {
            tabContentWrappers["Control Tools"].innerHTML = `
                <div style="padding: 15px; font-family: var(--font-body-special);">
                    <h3 style="margin-top:0; color:#1e293b; font-size:14px;">Borelog Management</h3>
                    <p style="color:#475569; font-size:12px; margin:11px 0px 11px 0px;">Submit and review geotechnical borelog records.</p>
                    <button onclick="window.open('borelog-entry.html', '_blank')" class="management-btn submit-btn blue_button">
                        Submit Borelog
                    </button>
                    <button onclick="openApprovalLogin()" class="management-btn approve-btn violet_button">
                        Approve Borelogs
                    </button>
                    
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;">
                    
                    <h3 style="margin-top:0; color:#1e293b; font-size:14px;">Map Management</h3>
                    <p style="color:#475569; font-size:12px; margin:11px 0px 11px 0px;">Submit map layers and trigger server database builds.</p>
                    <button disabled="true" class="management-btn submit-btn blue_button">
                        Submit Feature
                    </button>
                    <button disabled="true" class="management-btn approve-btn orange_button">
                        Approve Features
                    </button>
                    <button onclick="openUpdateMapsLogin()" class="management-btn teal_button">
                        Update Maps
                    </button>
                </div>
            `;
        }

        let singleBasemapsContainer = null;
        if (tabContentWrappers["Basemaps"]) {
            tabContentWrappers["Basemaps"].innerHTML = `
                <div class="basemap-tab-header">
                    <div class="basemap-mode-switch">
                        <button type="button" class="basemap-mode-btn active" data-mode="single">Standard Single</button>
                        <button type="button" class="basemap-mode-btn" data-mode="composite">Composite Mode</button>
                    </div>
                </div>
                <div id="basemap-composite-card" class="basemap-composite-card" style="display: none;">
                    <div class="basemap-composite-row">
                        <label><span>Primary Base Layer</span></label>
                        <select id="composite-base-select" class="composite-select"></select>
                    </div>
                    <div class="basemap-composite-row">
                        <label><span>Overlay / Blend Layer</span></label>
                        <select id="composite-overlay-select" class="composite-select"></select>
                    </div>
                    <!-- <div class="basemap-composite-row">
                        <label><span>Quick Presets</span></label>
                        <div class="composite-presets-container">
                            <span class="composite-preset-badge" data-preset="sat_roads">Sat + Roads</span>
                            <span class="composite-preset-badge" data-preset="topo_roads">Topo + Roads</span>
                            <span class="composite-preset-badge" data-preset="sat_topo">Sat + Topo Relief</span>
                            <span class="composite-preset-badge" data-preset="cycle_roads">Cycle + Roads</span>
                        </div>
                    </div> -->
                    <div class="basemap-composite-row">
                        <label>
                            <span>Overlay Opacity</span>
                            <span id="composite-opacity-val" class="composite-opacity-badge">80%</span>
                        </label>
                        <div class="composite-slider-container">
                            <input type="range" id="composite-opacity-slider" class="composite-range-slider" min="0" max="100" value="80" />
                        </div>
                    </div>
                    <div class="basemap-composite-row">
                        <label><span>Blend Mode</span></label>
                        <select id="composite-blend-select" class="composite-select">
                            <option value="normal" selected>Normal (Standard Opacity)</option>
                            <option value="multiply">Multiply (Terrain/Relief Darkening)</option>
                            <option value="overlay">Overlay (Contrast Blend)</option>
                            <option value="screen">Screen (Light Highlights)</option>
                            <option value="luminosity">Luminosity (Monochrome Shading)</option>
                        </select>
                    </div>
                    <!-- <div class="basemap-composite-row">
                        <label class="swipe-toggle-label">
                            <input type="checkbox" id="composite-swipe-toggle" />
                            <span>Interactive Split / Swipe Divider</span>
                        </label>
                    </div> -->
                </div>
                <div id="single-basemaps-card">
                    <div id="single-basemaps-list" class="single-basemaps-list"></div>
                    <div id="single-basemap-opacity-card" class="single-basemap-opacity-card">
                        <label class="single-basemap-opacity-label">
                            <span class="opacity-title-group">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <circle cx="12" cy="12" r="10"></circle>
                                    <path d="M12 2a10 10 0 0 1 0 20z" fill="currentColor"></path>
                                </svg>
                                <span>Basemap Opacity</span>
                            </span>
                            <span id="single-basemap-opacity-val" class="composite-opacity-badge">100%</span>
                        </label>
                        <div class="composite-slider-container">
                            <input type="range" id="single-basemap-opacity-slider" class="composite-range-slider" min="0" max="100" value="100" />
                        </div>
                    </div>
                </div>
            `;
            singleBasemapsContainer = tabContentWrappers["Basemaps"].querySelector("#single-basemaps-list");
        }

        for (let i = 0; i < layers.length; i++) {
            const layerInfo = layers[i];
            const color = engineeringColors[i % engineeringColors.length];

            const item = document.createElement("div");
            item.className = "layer-item";
            item.dataset.table = layerInfo.table;

            if (layerInfo.transparency !== null && layerInfo.transparency < 0) {
                item.style.display = "none";
                layerInfo.show_first = true; // force load
            }

            let isVisuallyActive = layerInfo.show_first !== false;
            let isLoaded = layerInfo.show_first !== false;

            if (isVisuallyActive) {
                item.classList.add("active");
            }

            const isBasemap = layerInfo.type && layerInfo.type.toLowerCase() === 'basemap';

            let creditBtnUI = "";
            if (layerInfo.credit_page && layerInfo.credit_page.trim() !== '' && !isBasemap) {
                creditBtnUI = `<div class="credit-btn" data-url="credits/${layerInfo.credit_page}" title="View Credits">Cr</div>`;
            }

            const checkboxId = `cb-${i}`;
            const isChecked = isLoaded ? 'checked' : '';
            const inputType = isBasemap ? 'radio' : 'checkbox';
            const inputName = isBasemap ? 'name="basemap-group"' : '';
            const classExtras = isBasemap ? 'basemap-radio layer-load-cb' : 'layer-load-cb';

            checkboxUI = `
                <label class="ios-checkbox">
                  <input id="${checkboxId}" class="${classExtras}" ${inputName} type="${inputType}" ${isChecked} />
                  <div class="checkbox-wrapper">
                    <div class="checkbox-bg"></div>
                    <svg fill="none" viewBox="0 0 24 24" class="checkbox-icon">
                      <path stroke-linejoin="round" stroke-linecap="round" stroke-width="4" stroke="currentColor" d="M4 12L10 18L20 6" class="check-path"></path>
                    </svg>
                  </div>
                </label>
            `;

            // Restore v6 layout structure
            item.innerHTML = `
                <div class="layer-info-container" style="display: flex; flex-direction: column; gap: 4px; flex: 1; margin-right: 12px; min-width: 0;">
                    <div class="layer-info" style="display: flex; align-items: center; gap: 10px;">
                        ${checkboxUI}
                        <div class="layer-color-ui" style="display:flex; align-items:center; flex-shrink:0;"><div style="width: 1em; height: 1em; border-radius: 50%; background: #cbd5e1;"></div></div>
                        <div class="sliding-name-container" style="flex: 1; overflow: hidden; white-space: nowrap; display: flex; align-items: center; min-width: 0; position: relative;">
                            <span class="layer-name sliding-name" style="display: inline-block; transition: transform 0.3s ease; overflow: visible; flex-shrink: 0;" title="${layerInfo.name}">${layerInfo.name}</span>
                        </div>
                        ${creditBtnUI}
                    </div>
                    <div class="sub-legend-ui" style="display: flex; gap: 6px; align-items: center; margin-left: 50px; width: calc(100% - 50px); font-size: 9px; color: var(--text-dim); font-weight: 600;"></div>
                </div>
                <div class="toggle-switch" style="flex-shrink: 0;"></div>
            `;

            const toggleSwitch = item.querySelector('.toggle-switch');
            const loadCb = item.querySelector('.layer-load-cb');
            const colorUI = item.querySelector('.layer-color-ui');
            const subLegendUI = item.querySelector('.sub-legend-ui');

            const crBtn = item.querySelector(".credit-btn");
            if (crBtn) {
                crBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    const modal = document.getElementById('iframe-modal');
                    const frame = document.getElementById('iframe-modal-frame');
                    frame.src = crBtn.dataset.url;
                    modal.classList.remove('hidden');
                });
            }

            const container = item.querySelector('.sliding-name-container');
            const nameEl = item.querySelector('.sliding-name');
            const handleSlide = () => {
                const diff = nameEl.scrollWidth - container.clientWidth;
                if (diff > 0) {
                    nameEl.style.transition = `transform ${diff * 0.02}s linear`;
                    nameEl.style.transform = `translateX(-${diff + 5}px)`;
                }
            };
            const handleReset = () => {
                nameEl.style.transition = `transform 0.3s ease`;
                nameEl.style.transform = `translateX(0)`;
            };

            item.addEventListener('mouseenter', handleSlide);
            item.addEventListener('mouseleave', handleReset);
            item.addEventListener('touchstart', handleSlide, { passive: true });
            item.addEventListener('touchend', () => { setTimeout(handleReset, 1500); }, { passive: true });

            let targetTab = layerInfo.tab || "Uncategorized";
            if (targetTab === "Basemaps" && singleBasemapsContainer) {
                singleBasemapsContainer.appendChild(item);
            } else if (tabContentWrappers[targetTab]) {
                tabContentWrappers[targetTab].appendChild(item);
            }

            let geoLayer = null;

            const loadLayerData = async () => {
                toggleSwitch.classList.add('loading');
                try {
                    const paneName = "pane_" + i;
                    if (layerInfo.type && layerInfo.type.toLowerCase() === "raster" && !map.getPane(paneName)) {
                        map.createPane(paneName);
                        map.getPane(paneName).style.zIndex = 400 + (layers.length - i);
                    }

                    if (layerInfo.type && layerInfo.type.toLowerCase() === "basemap") {
                        let attributionHtml = '';
                        if (layerInfo.credit_page) {
                            const match = layerInfo.credit_page.match(/^(.*?)\s*\[(.*?)\]$/);
                            if (match) {
                                attributionHtml = `&copy; <a href="${match[1].trim()}" target="_blank">${match[2].trim()}</a>`;
                            } else {
                                attributionHtml = layerInfo.credit_page;
                            }
                        }

                        let maxZoom = 19;
                        if (layerInfo.zoom_level) {
                            maxZoom = parseInt(layerInfo.zoom_level, 10) || 19;
                        }

                        geoLayer = L.tileLayer(layerInfo.filename, {
                            maxZoom: maxZoom,
                            attribution: attributionHtml,
                            pane: "baseTilePanePrimary"
                        });

                        colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: #cbd5e1; flex-shrink:0;"></div>`;
                    } else if (layerInfo.type && layerInfo.type.toLowerCase() === "raster") {
                        const rMeta = window.rasterMetadata && window.rasterMetadata[layerInfo.filename];

                        let rasterOpacity = 0.7;
                        if (layerInfo.transparency !== null) {
                            if (layerInfo.transparency < 0) {
                                rasterOpacity = 0;
                            } else {
                                rasterOpacity = (100 - layerInfo.transparency) / 100;
                            }
                        }

                        if (rMeta) {
                            const imageUrl = API_BASE_URL.replace("/api", "") + rMeta.png_url + "?v=" + new Date().getTime();
                            geoLayer = L.imageOverlay(imageUrl, rMeta.bounds, {
                                opacity: rasterOpacity,
                                pane: paneName
                            });

                            // Because raster images don't download until added to the map, 
                            // we must manage the spinner independently via Leaflet events
                            geoLayer.on('add', () => { toggleSwitch.classList.add('loading'); });
                            geoLayer.on('load', () => { toggleSwitch.classList.remove('loading'); });
                            geoLayer.on('error', () => {
                                toggleSwitch.classList.remove('loading');
                                console.error("Raster failed to load:", imageUrl);
                            });

                        } else {
                            console.warn("No metadata found for raster:", layerInfo.filename);
                            geoLayer = L.imageOverlay("", [[0, 0], [0, 0]], { opacity: 0 }); // dummy
                        }

                        if (layerInfo.color_map && layerInfo.color_map.length > 0) {
                            const classEntries = layerInfo.color_map.map(cm => [cm.label, cm.color]);
                            let gradientParts = [];
                            let pct = 100 / classEntries.length;
                            for (let i = 0; i < classEntries.length; i++) {
                                let c = classEntries[i][1];
                                gradientParts.push(`${c} ${i * pct}% ${(i + 1) * pct}%`);
                            }
                            let bg = `conic-gradient(${gradientParts.join(', ')})`;
                            colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: ${bg}; flex-shrink:0;"></div>`;
                            subLegendUI.innerHTML = "";
                            const renderLegends = () => {
                                const containerWidth = subLegendUI.clientWidth || 200;
                                let available = containerWidth - 26; // for +X button
                                let subHTML = `<div style="display: flex; gap: 8px; overflow: hidden; white-space: nowrap; flex: 1;">`;
                                let count = 0;
                                let rendered = 0;
                                for (const [cName, cColor] of classEntries) {
                                    let estWidth = 12 + (cName.length * 5.5);
                                    if (estWidth > 95) estWidth = 95;

                                    if (available - estWidth >= 0) {
                                        subHTML += `<span style="display: flex; align-items: center; gap: 3px; flex-shrink: 0;" title="${cName}"><div style="width: 6px; height: 6px; border-radius: 50%; background: ${cColor}; flex-shrink: 0;"></div><span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 80px;">${cName}</span></span>`;
                                        available -= (estWidth + 8);
                                        rendered++;
                                    } else {
                                        break;
                                    }
                                    count++;
                                }
                                subHTML += `</div>`;

                                const remaining = classEntries.length - rendered;
                                if (remaining > 0) {
                                    subHTML += `<div class="legend-more-btn" title="See all classes" style="flex-shrink: 0; width: 24px; height: 18px; border-radius: 10px; background: #e2e8f0; color: var(--text-dim); font-size: 10px; font-weight: bold; display: flex; align-items: center; justify-content: center; cursor: pointer;">+${remaining}</div>`;
                                }
                                subLegendUI.innerHTML = subHTML;

                                const moreBtn = subLegendUI.querySelector('.legend-more-btn');
                                if (moreBtn) {
                                    moreBtn.addEventListener("click", (e) => {
                                        e.stopPropagation();
                                        window.openRightLegendPanel(layerInfo, classEntries);
                                    });
                                }
                            };

                            subLegendUI.style.cursor = "pointer";
                            subLegendUI.title = "Click to open legend side panel";
                            subLegendUI.onclick = (e) => {
                                e.stopPropagation();
                                window.openRightLegendPanel(layerInfo, classEntries);
                            };

                            setTimeout(renderLegends, 50);

                            const ro = new ResizeObserver(() => {
                                if (subLegendUI.clientWidth > 0 && Math.abs(subLegendUI.clientWidth - (subLegendUI._lastWidth || 0)) > 10) {
                                    subLegendUI._lastWidth = subLegendUI.clientWidth;
                                    renderLegends();
                                }
                            });
                            ro.observe(subLegendUI);
                        } else {
                            colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: #9aa5b1; flex-shrink:0;"></div>`;
                        }
                    } else {
                        let data = null;
                        const isDemandTable = layerInfo.table && layerInfo.table.startsWith("demand_bdd_");
                        try {
                            const curAuth = window.adminCredentials || sessionStorage.getItem('adminCredentials');
                            const fetchHdr = curAuth ? { 'Authorization': 'Basic ' + curAuth } : {};
                            const layerDataRes = await fetch(`${API_BASE_URL}/layers/${layerInfo.table}`, { headers: fetchHdr });
                            if (layerDataRes.ok) {
                                data = await layerDataRes.json();
                            }
                        } catch (fetchErr) {
                            console.warn(`Direct API fetch failed for layer ${layerInfo.table}:`, fetchErr);
                        }

                        // Resilient Fallback: For non-demand static vector layers, fall back to GeoJSON in /maps/ if API fails or returns empty
                        if (!isDemandTable && (!data || !data.features || data.features.length === 0 || data.detail) && layerInfo.filename && layerInfo.filename.toLowerCase().endsWith('.geojson')) {
                            try {
                                const fallbackRes = await fetch(`${STATIC_BASE_URL}/maps/${layerInfo.filename}`);
                                if (fallbackRes.ok) {
                                    data = await fallbackRes.json();
                                }
                            } catch (fbErr) {
                                console.warn(`Fallback fetch failed for ${layerInfo.filename}:`, fbErr);
                            }
                        }

                        if (!data) data = { type: "FeatureCollection", features: [] };

                        let performClassification = true;
                        let explicitClassifyWith = null;
                        if (layerInfo.classify_with) {
                            let val = layerInfo.classify_with.trim();
                            if (val.toLowerCase() === 'no') {
                                performClassification = false;
                            } else if (val !== '') {
                                explicitClassifyWith = val;
                            }
                        } else if (layerInfo.map_from_legends && layerInfo.search_on) {
                            const sFields = window.parseSearchOn(layerInfo.search_on);
                            if (sFields.length > 0) {
                                explicitClassifyWith = sFields[0].field;
                            }
                        }

                        let classEntries = [];
                        if (performClassification && data.features && data.features.length > 0) {
                            if (explicitClassifyWith) {
                                const catMap = new Map();
                                for (const feat of data.features) {
                                    if (feat.properties) {
                                        let val = feat.properties[explicitClassifyWith];
                                        if (val === undefined || val === null || String(val).trim() === '') {
                                            if (explicitClassifyWith === 'division' && feat.properties.field_division) {
                                                val = feat.properties.field_division;
                                            } else if (explicitClassifyWith === 'field_division' && feat.properties.division) {
                                                val = feat.properties.division;
                                            }
                                        }
                                        if (val !== undefined && val !== null && String(val).trim() !== '') {
                                            const catName = String(val).trim();
                                            let clr = feat.properties.color || feat.properties.f_class_color || feat.properties.structure_color || null;
                                            if (!catMap.has(catName)) {
                                                catMap.set(catName, clr);
                                            } else if (!catMap.get(catName) && clr) {
                                                catMap.set(catName, clr);
                                            }
                                        }
                                    }
                                }

                                const sortedCats = Array.from(catMap.keys()).sort((a, b) => {
                                    const numA = parseFloat(a); const numB = parseFloat(b);
                                    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
                                    return a.localeCompare(b);
                                });

                                const uniqueExplicitColors = new Set(Array.from(catMap.values()).filter(Boolean));
                                sortedCats.forEach((catName, idx) => {
                                    let catColor = catMap.get(catName);
                                    if (!catColor || uniqueExplicitColors.size <= 1) {
                                        catColor = engineeringColors[idx % engineeringColors.length];
                                    } else if (!catColor.startsWith('#') && !catColor.startsWith('rgb')) {
                                        catColor = '#' + catColor;
                                    }
                                    classEntries.push([catName, catColor]);
                                });
                            } else {
                                const colorGroups = new Map();
                                for (const feat of data.features) {
                                    if (feat.properties) {
                                        let clr = feat.properties.color || feat.properties.f_class_color || feat.properties.stroke_color || null;
                                        if (clr || feat.properties.f_class_name) {
                                            clr = clr || '#9aa5b1';
                                            if (clr && !clr.startsWith('#') && !clr.startsWith('rgb')) clr = '#' + clr;
                                            let name = feat.properties.f_class_name;
                                            if (name === undefined || name === null) {
                                                for (const key in feat.properties) {
                                                    if (!['keys', 'original_id', 'f_class_color', 'color', 'stroke_color', 'fill_color'].includes(key)) {
                                                        name = feat.properties[key];
                                                        break;
                                                    }
                                                }
                                            }
                                            if (name !== undefined && name !== null) {
                                                if (!colorGroups.has(clr)) colorGroups.set(clr, new Set());
                                                colorGroups.get(clr).add(String(name));
                                            }
                                        }
                                    }
                                }
                                for (const [clr, namesSet] of colorGroups.entries()) {
                                    let arr = Array.from(namesSet);
                                    arr.sort((a, b) => {
                                        let numA = parseFloat(a); let numB = parseFloat(b);
                                        if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
                                        return a.localeCompare(b);
                                    });
                                    classEntries.push([arr.join(', '), clr]);
                                }
                            }
                        }

                        const hasClasses = classEntries.length > 0;
                        if (hasClasses) {
                            let gradientParts = [];
                            let pct = 100 / classEntries.length;
                            for (let i = 0; i < classEntries.length; i++) {
                                let c = classEntries[i][1];
                                gradientParts.push(`${c} ${i * pct}% ${(i + 1) * pct}%`);
                            }
                            let bg = `conic-gradient(${gradientParts.join(', ')})`;
                            colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: ${bg}; flex-shrink:0;"></div>`;
                            subLegendUI.innerHTML = "";
                            const renderLegends = () => {
                                const containerWidth = subLegendUI.clientWidth || 200;
                                let available = containerWidth - 26; // for +X button
                                let subHTML = `<div style="display: flex; gap: 8px; overflow: hidden; white-space: nowrap; flex: 1;">`;
                                let count = 0;
                                let rendered = 0;
                                for (const [cName, cColor] of classEntries) {
                                    // Estimate width: 12px for dot/gap + ~5.5px per char
                                    let estWidth = 12 + (cName.length * 5.5);
                                    if (estWidth > 95) estWidth = 95; // max-width is 80px + 15px

                                    if (available - estWidth >= 0) {
                                        subHTML += `<span style="display: flex; align-items: center; gap: 3px; flex-shrink: 0;" title="${cName}"><div style="width: 6px; height: 6px; border-radius: 50%; background: ${cColor}; flex-shrink: 0;"></div><span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 80px;">${cName}</span></span>`;
                                        available -= (estWidth + 8); // gap
                                        rendered++;
                                    } else {
                                        break;
                                    }
                                    count++;
                                }
                                subHTML += `</div>`;

                                const remaining = classEntries.length - rendered;
                                if (remaining > 0) {
                                    subHTML += `<div class="legend-more-btn" title="See all classes in side panel" style="flex-shrink: 0; width: 24px; height: 18px; border-radius: 10px; background: #e2e8f0; color: var(--text-dim); font-size: 10px; font-weight: bold; display: flex; align-items: center; justify-content: center; cursor: pointer;">+${remaining}</div>`;
                                }
                                subLegendUI.innerHTML = subHTML;

                                const moreBtn = subLegendUI.querySelector('.legend-more-btn');
                                if (moreBtn) {
                                    moreBtn.addEventListener("click", (e) => {
                                        e.stopPropagation();
                                        window.openRightLegendPanel(layerInfo, classEntries);
                                    });
                                }
                            };

                            subLegendUI.style.cursor = "pointer";
                            subLegendUI.title = "Click to open full legend panel";
                            subLegendUI.onclick = (e) => {
                                e.stopPropagation();
                                window.openRightLegendPanel(layerInfo, classEntries);
                            };

                            // Initial render (might have 0 clientWidth if display is none, so setTimeout)
                            setTimeout(renderLegends, 50);

                            // Re-render on resize
                            const ro = new ResizeObserver(() => {
                                // Only re-render if width changed significantly to avoid infinite loops
                                if (subLegendUI.clientWidth > 0 && Math.abs(subLegendUI.clientWidth - (subLegendUI._lastWidth || 0)) > 10) {
                                    subLegendUI._lastWidth = subLegendUI.clientWidth;
                                    renderLegends();
                                }
                            });
                            ro.observe(subLegendUI);

                            // Cleanup observer when item is removed or unchecked
                            item._ro = ro;
                        } else {
                            let singleColor = color;
                            if (data.features && data.features.length > 0) {
                                const fp = data.features[0].properties;
                                if (fp) {
                                    let clr = fp.color || fp.f_class_color;
                                    if (clr) {
                                        if (!clr.startsWith('#') && !clr.startsWith('rgb')) clr = '#' + clr;
                                        singleColor = clr;
                                    }
                                }
                            }
                            colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: ${singleColor}; flex-shrink:0;"></div>`;
                        }

                        geoLayer = L.geoJSON(data, {
                            pane: 'vectorCanvasPane',
                            renderer: sharedVectorCanvasRenderer,
                            pointToLayer: (feature, latlng) => {
                                const isDemandLayer = (layerInfo.tab === "Demands") || (feature.properties && (feature.properties.acquisition_type || feature.properties.stage));
                                if (isDemandLayer) {
                                    const ptColor = (feature.properties && (feature.properties.color || feature.properties.f_class_color)) || color;
                                    return L.circleMarker(latlng, {
                                        pane: 'vectorCanvasPane',
                                        renderer: sharedVectorCanvasRenderer,
                                        radius: 8,
                                        fillColor: ptColor,
                                        color: "#ffffff",
                                        weight: 2,
                                        opacity: 1,
                                        fillOpacity: 0.94
                                    });
                                }
                                return L.circleMarker(latlng, {
                                    ...getFeatureStyle(feature, color, layerInfo.transparency),
                                    pane: 'vectorCanvasPane',
                                    renderer: sharedVectorCanvasRenderer
                                });
                            },
                            filter: function (feature) {
                                const name = (feature.properties.name || feature.properties.river_name || feature.properties.locality || "").toLowerCase();
                                if (name.includes("bay of bengal")) return false;
                                return true;
                            },
                            style: (feature) => getFeatureStyle(feature, color, layerInfo.transparency),
                        });
                        geoLayer._isSharedVectorCanvas = true;
                        geoLayer._geomTier = getLayerGeomTier(layerInfo, data);
                        geoLayer._layerOrderIndex = i;

                        // Single delegated listener per layer (replaces thousands of per-feature closures)
                        const resetOrPreserveHighlight = (targetLayer) => {
                            if (targetLayer._searchHighlighted) {
                                const isPt = Boolean(targetLayer.getLatLng && !targetLayer.getBounds);
                                const origW = (targetLayer._searchOriginalStyle && typeof targetLayer._searchOriginalStyle.weight === 'number')
                                    ? targetLayer._searchOriginalStyle.weight
                                    : (isPt ? 0.5 : 1.5);
                                targetLayer.setStyle({
                                    ...targetLayer._searchOriginalStyle,
                                    color: '#dc143c',
                                    weight: isPt ? Math.max(origW * 2, 2.0) : Math.max(origW * 2, 2.5),
                                    opacity: 0.95
                                });
                            } else {
                                geoLayer.resetStyle(targetLayer);
                            }
                        };

                        geoLayer.on({
                            click: (e) => {
                                const layer = e.layer;
                                if (!layer || !layer.feature) return;
                                if (typeof isCoordPickModeActive === 'function' && isCoordPickModeActive()) return;
                                L.DomEvent.stopPropagation(e);
                                if (window.activeFeatureLayer && window.activeFeatureLayer !== layer && window.activeFeatureLayer.resetStyleFunc) {
                                    window.activeFeatureLayer.resetStyleFunc();
                                }
                                window.featureTooltipLocked = true;
                                window.activeFeatureLayer = layer;
                                window.lockedLatLng = e.latlng;
                                layer.resetStyleFunc = () => resetOrPreserveHighlight(layer);
                                layer.setStyle(getHighlightStyle(layer.feature, color, layerInfo.transparency));
                                if (layer instanceof L.CircleMarker) {
                                    layer.bringToFront();
                                }
                                populateFeatureTooltip(layer.feature, layerInfo);
                                const tooltip = document.getElementById("tooltip");
                                if (tooltip && e.originalEvent) {
                                    tooltip.style.transform = `translate3d(${e.originalEvent.pageX + 15}px, ${e.originalEvent.pageY + 15}px, 0)`;
                                }
                            },
                            mouseover: (e) => {
                                const layer = e.layer;
                                if (!layer || !layer.feature) return;
                                if (typeof isCoordPickModeActive === 'function' && isCoordPickModeActive()) return;
                                if (window.featureTooltipLocked || window.isOverPanel) return;
                                if (window.tooltipHideTimeout) clearTimeout(window.tooltipHideTimeout);
                                if (window.activeFeatureLayer && window.activeFeatureLayer !== layer && window.activeFeatureLayer.resetStyleFunc) {
                                    window.activeFeatureLayer.resetStyleFunc();
                                }
                                layer.setStyle(getHighlightStyle(layer.feature, color, layerInfo.transparency));
                                if (layer instanceof L.CircleMarker) {
                                    layer.bringToFront();
                                }
                                window.activeFeatureLayer = layer;
                                layer.resetStyleFunc = () => resetOrPreserveHighlight(layer);
                                populateFeatureTooltip(layer.feature, layerInfo);
                            },
                            mouseout: (e) => {
                                const layer = e.layer;
                                if (!layer) return;
                                if (typeof isCoordPickModeActive === 'function' && isCoordPickModeActive()) return;
                                if (window.featureTooltipLocked || window.isOverPanel) return;
                                resetOrPreserveHighlight(layer);
                                window.tooltipHideTimeout = setTimeout(() => {
                                    if (!window.featureTooltipLocked) {
                                        const tooltip = document.getElementById("tooltip");
                                        if (tooltip) {
                                            tooltip.classList.remove("visible");
                                            tooltip.classList.add("hidden");
                                            tooltip.style.transform = "translate3d(-9999px, -9999px, 0)";
                                        }
                                        window.activeFeatureLayer = null;
                                    }
                                }, 250);
                            },
                            mousemove: (e) => {
                                if (typeof isCoordPickModeActive === 'function' && isCoordPickModeActive()) return;
                                if (window.featureTooltipLocked || window.isOverPanel || !e.originalEvent) return;
                                scheduleTooltipPosition(e.originalEvent.pageX, e.originalEvent.pageY);
                            },
                        });
                    }
                    loadedLayers[layerInfo.name] = geoLayer;
                    if (geoLayer && typeof geoLayer.getLayers === 'function') {
                        geoLayer.allFeatureLayers = geoLayer.getLayers();
                    }
                } catch (e) {
                    console.error("Error loading layer:", e);
                }
                toggleSwitch.classList.remove('loading');
            };

            if (isBasemap) {
                const applyBasemapTransparency = () => {
                    let targetOpacityPct = 100;
                    if (layerInfo.transparency !== null && layerInfo.transparency !== undefined && !isNaN(parseFloat(layerInfo.transparency))) {
                        targetOpacityPct = Math.max(0, Math.min(100, Math.round(100 - parseFloat(layerInfo.transparency))));
                    }
                    const singleOpacitySlider = document.getElementById("single-basemap-opacity-slider");
                    const singleOpacityVal = document.getElementById("single-basemap-opacity-val");
                    if (singleOpacitySlider && singleOpacityVal) {
                        singleOpacitySlider.value = targetOpacityPct;
                        singleOpacityVal.textContent = `${targetOpacityPct}%`;
                        window.singleBasemapOpacity = targetOpacityPct / 100;
                    }
                    if (geoLayer && typeof geoLayer.setOpacity === 'function') {
                        geoLayer.setOpacity(window.singleBasemapOpacity);
                    }
                };

                loadCb.addEventListener('change', async (e) => {
                    console.log("Basemap radio changed for:", layerInfo.name, "checked:", loadCb.checked);
                    if (loadCb.checked) {
                        if (window.activeBasemapLayer && window.activeBasemapLayer !== geoLayer) {
                            console.log("Removing previous basemap");
                            map.removeLayer(window.activeBasemapLayer);
                        }
                        if (window.activeBasemapItem && window.activeBasemapItem !== item) {
                            window.activeBasemapItem.classList.remove('active');
                        }

                        if (!geoLayer) {
                            console.log("Loading basemap data...");
                            if (typeof window.showStatusToast === 'function') {
                                window.showStatusToast(`Loading ${layerInfo.name}…`);
                            }
                            await loadLayerData();
                        }

                        if (geoLayer) {
                            console.log("Adding new basemap to map");
                            applyBasemapTransparency();
                            geoLayer.addTo(map);
                            geoLayer.bringToBack();
                            item.classList.add('active');
                            window.activeBasemapLayer = geoLayer;
                            window.activeBasemapItem = item;
                            if (typeof window.showStatusToast === 'function') {
                                window.showStatusToast(`${layerInfo.name} Loaded`);
                            }
                        }
                        isVisuallyActive = true;
                    }
                });

                item.addEventListener("click", () => {
                    if (!loadCb.checked) {
                        loadCb.checked = true;
                        loadCb.dispatchEvent(new Event('change'));
                    }
                });

                if (isLoaded) {
                    loadLayerData().then(() => {
                        if (isVisuallyActive && geoLayer) {
                            if (!window.activeBasemapLayer) {
                                applyBasemapTransparency();
                                geoLayer.addTo(map);
                                geoLayer.bringToBack();
                                window.activeBasemapLayer = geoLayer;
                                window.activeBasemapItem = item;
                            } else {
                                loadCb.checked = false;
                                item.classList.remove('active');
                                isVisuallyActive = false;
                            }
                        }
                    });
                }
            } else {
                loadCb.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    if (loadCb.checked) {
                        if (typeof window.showStatusToast === 'function') {
                            window.showStatusToast(`Loading ${layerInfo.name}…`);
                        }
                        await loadLayerData();
                        if (isVisuallyActive && geoLayer) {
                            geoLayer.addTo(map);
                            if (geoLayer._isSharedVectorCanvas) reorderVectorCanvasLayers();
                            item.classList.add('active');
                            if (typeof window.showStatusToast === 'function') {
                                window.showStatusToast(`${layerInfo.name} Loaded`);
                            }
                        }
                    } else {
                        if (geoLayer) {
                            map.removeLayer(geoLayer);
                            geoLayer = null;
                        }
                        item.classList.remove('active');
                        colorUI.innerHTML = `<div style="width: 1em; height: 1em; border-radius: 50%; background: #cbd5e1; flex-shrink:0;"></div>`;
                        subLegendUI.innerHTML = '';
                        delete loadedLayers[layerInfo.name];
                        if (typeof clearSearchHighlights === 'function' && typeof activeSearchLayerName !== 'undefined' && activeSearchLayerName === layerInfo.name) {
                            clearSearchHighlights();
                        }
                        if (typeof window.showStatusToast === 'function') {
                            window.showStatusToast(`${layerInfo.name} Unloaded`);
                        }
                    }
                });

                item.addEventListener("click", () => {
                    if (!loadCb.checked) return;
                    isVisuallyActive = !isVisuallyActive;
                    if (isVisuallyActive) {
                        item.classList.add("active");
                        if (geoLayer) {
                            geoLayer.addTo(map);
                            if (geoLayer._isSharedVectorCanvas) reorderVectorCanvasLayers();
                        }
                        if (typeof window.showStatusToast === 'function') {
                            window.showStatusToast(`${layerInfo.name} Shown`);
                        }
                    } else {
                        item.classList.remove("active");
                        if (geoLayer) map.removeLayer(geoLayer);
                        if (typeof clearSearchHighlights === 'function' && typeof activeSearchLayerName !== 'undefined' && activeSearchLayerName === layerInfo.name) {
                            clearSearchHighlights();
                        }
                        if (typeof window.showStatusToast === 'function') {
                            window.showStatusToast(`${layerInfo.name} Hidden`);
                        }
                    }
                });

                if (isLoaded) {
                    loadLayerData().then(() => {
                        if (isVisuallyActive && geoLayer) {
                            geoLayer.addTo(map);
                            if (geoLayer._isSharedVectorCanvas) reorderVectorCanvasLayers();
                        }
                    });
                }
            }
        }

        if (window.basemapCompositeManager) {
            const basemapLayers = layers.filter(l => l.type && l.type.toLowerCase() === 'basemap');
            window.basemapCompositeManager.init(basemapLayers);
        }

        // Initialize single basemap opacity slider
        const singleOpacitySlider = document.getElementById("single-basemap-opacity-slider");
        const singleOpacityVal = document.getElementById("single-basemap-opacity-val");
        if (singleOpacitySlider && singleOpacityVal) {
            window.singleBasemapOpacity = parseFloat(singleOpacitySlider.value) / 100;
            singleOpacitySlider.addEventListener("input", (e) => {
                const val = parseInt(e.target.value, 10);
                singleOpacityVal.textContent = `${val}%`;
                window.singleBasemapOpacity = val / 100;
                if (window.activeBasemapLayer && typeof window.activeBasemapLayer.setOpacity === 'function') {
                    window.activeBasemapLayer.setOpacity(window.singleBasemapOpacity);
                }
            });
        }

        // Resolve deep-linked structure/coordinates from URL query (?code=...&lat=...&lng=...)
        if (typeof window.focusDeepLinkedDemandPoint === 'function') {
            window.focusDeepLinkedDemandPoint();
        }
    } catch (error) {
        console.error("Error fetching layers data:", error);
        if (typeof tabContentAreaEl !== 'undefined' && tabContentAreaEl) {
            tabContentAreaEl.innerHTML = `<div class="loading-state" style="color: #ef4444; padding: 20px; font-family: sans-serif;">
                <b>Critical Error:</b> Cannot connect to the Backend API (localhost:8484).<br><br>
                It looks like the FastAPI server failed to start or crashed. Please check your terminal logs for errors in uvicorn or backend.main.
            </div>`;
        }
    }
}

window.adminCredentials = null;

window.updateWebmasterHeaderStatus = async function() {
    const container = document.getElementById("auth-header-action");
    if (!container) return;
    const authHash = window.adminCredentials || sessionStorage.getItem('adminCredentials');
    if (!authHash) {
        container.innerHTML = "";
        return;
    }

    try {
        const res = await fetch(`${API_BASE_URL}/demands/auth`, { headers: { 'Authorization': 'Basic ' + authHash } });
        if (res.ok) {
            const data = await res.json();
            const role = data.role || "WEBMASTER";
            const bdd = data.bdd_division;
            let label = "Webmaster";
            if (role === "WEBMASTER") {
                label = data.desc_role === "SUPREME" ? "Supreme" : (data.desc_role && data.desc_role !== "WEBMASTER" ? data.desc_role.replace("_", " ") : "Webmaster");
            } else if (role === "FIELD_DIVISION") {
                label = data.field_division_name ? `${data.field_division_name} Div` : `Field (BDD-${bdd})`;
            } else if (role === "FIELD_CIRCLE") {
                label = data.field_circle_name ? `${data.field_circle_name} Circle` : `Circle (BDD-${bdd})`;
            } else if (role === "FIELD_ZONE") {
                label = data.field_zone_name ? `${data.field_zone_name}` : `Zone (BDD-${bdd})`;
            } else {
                label = `BDD-${bdd}`;
            }
            const pillClass = role === "WEBMASTER" ? "auth-pill-webmaster" : "auth-pill-bdd";
            const titleAttr = data.designation ? `title="${data.full_name || data.username} — ${data.designation}"` : "";
            container.innerHTML = `
                <span class="auth-pill ${pillClass}" ${titleAttr}>
                    ${label}
                </span>
                <button onclick="handleWebmasterLogout()" class="auth-logout-btn" title="Log out of authenticated session">Logout</button>
            `;
        } else {
            sessionStorage.removeItem('adminCredentials');
            window.adminCredentials = null;
            container.innerHTML = "";
        }
    } catch (e) {
        container.innerHTML = "";
    }
};

window.handleWebmasterLogout = function() {
    sessionStorage.removeItem('adminCredentials');
    window.adminCredentials = null;
    
    // Remove any active demand layers from the map
    if (typeof loadedLayers === 'object' && loadedLayers) {
        Object.keys(loadedLayers).forEach(name => {
            if (name.includes("Design Division")) {
                const lyr = loadedLayers[name];
                if (lyr && map.hasLayer(lyr)) {
                    map.removeLayer(lyr);
                }
                delete loadedLayers[name];
            }
        });
    }

    fetchAndRenderLayers();
    updateWebmasterHeaderStatus();
};

window._deepLinkHandledCode = null;
window.focusDeepLinkedDemandPoint = async function() {
    const params = new URLSearchParams(window.location.search || "");
    const rawCode = (params.get("code") || "").trim();
    const rawLat = parseFloat(params.get("lat"));
    const rawLng = parseFloat(params.get("lng"));

    // Fly to explicit coordinates immediately if present on first visit
    if (!window._initialUrlCoordsApplied && !isNaN(rawLat) && !isNaN(rawLng)) {
        window._initialUrlCoordsApplied = true;
        map.flyTo([rawLat, rawLng], 14, { duration: 1.1 });
    }

    if (!rawCode) return;
    const authHash = window.adminCredentials || sessionStorage.getItem('adminCredentials');
    if (!authHash) {
        // Prompt RHD DESC / Webmaster sign-in once so protected Demands layer can load the initialized point
        if (!window._promptedLoginForCode) {
            window._promptedLoginForCode = true;
            if (typeof window.openApprovalLogin === "function") {
                window.openApprovalLogin();
            }
        }
        return;
    }

    if (window._deepLinkHandledCode === rawCode) return;

    try {
        const res = await fetch(`${API_BASE_URL}/demands/lookup/${encodeURIComponent(rawCode)}`, {
            headers: { 'Authorization': 'Basic ' + authHash }
        });
        if (!res.ok) return;
        const info = await res.json();
        window._deepLinkHandledCode = rawCode;

        // Switch sidebar tab to Demands if present
        const demandsTabBtn = Array.from(document.querySelectorAll("#dynamic-tabs-container .tab"))
            .find(t => t.textContent.trim() === "Demands");
        if (demandsTabBtn && !demandsTabBtn.classList.contains("active")) {
            demandsTabBtn.click();
        }

        // Ensure target demand layer is checked & loaded
        const layerItem = document.querySelector(`.layer-item[data-table="${info.layer_table}"]`);
        if (layerItem) {
            const cb = layerItem.querySelector(".layer-load-cb");
            if (cb && !cb.checked) {
                cb.click();
            } else if (!layerItem.classList.contains("active")) {
                layerItem.click();
            }
        }

        // Poll briefly for the GeoJSON layer to finish loading, then fly to & lock tooltip on the initialized point
        let attempts = 0;
        const locateMarker = () => {
            attempts++;
            const cfg = (window.allLayerConfigs || []).find(l => l.table === info.layer_table);
            const geoLayer = cfg ? loadedLayers[cfg.name] : null;
            if (geoLayer && typeof geoLayer.getLayers === 'function') {
                const subLayers = geoLayer.allFeatureLayers || geoLayer.getLayers();
                const match = subLayers.find(l => {
                    const p = l.feature && l.feature.properties;
                    return p && String(p.code || "").toUpperCase() === String(info.code || "").toUpperCase();
                });
                if (match) {
                    const ll = match.getLatLng ? match.getLatLng() : L.latLng(info.lat, info.lng);
                    map.flyTo(ll, 14, { duration: 1.0 });
                    setTimeout(() => {
                        const mapRect = document.getElementById("map").getBoundingClientRect();
                        const pt = map.latLngToContainerPoint(ll);
                        match.fire("click", {
                            latlng: ll,
                            originalEvent: {
                                pageX: mapRect.left + pt.x,
                                pageY: mapRect.top + pt.y
                            }
                        }, true);
                    }, 1050);
                    return;
                }
            }
            if (attempts < 20) {
                setTimeout(locateMarker, 200);
            } else if (info.lat && info.lng) {
                map.flyTo([info.lat, info.lng], 14, { duration: 1.0 });
            }
        };
        setTimeout(locateMarker, 250);
    } catch (err) {
        console.warn("Deep-linked demand point lookup notice:", err);
    }
};

window.setupSneakyLogoLogin = function() {
    const logoEl = document.getElementById("rhd-header-logo") || document.querySelector(".logo");
    if (!logoEl) return;

    logoEl.style.userSelect = "none";
    logoEl.style.webkitUserSelect = "none";
    logoEl.style.cursor = "default";

    let lastTapTime = 0;

    logoEl.ondblclick = function(e) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof window.openApprovalLogin === "function") {
            window.openApprovalLogin();
        }
    };

    logoEl.ontouchend = function(e) {
        const now = Date.now();
        if (now - lastTapTime < 350 && now - lastTapTime > 40) {
            e.preventDefault();
            e.stopPropagation();
            if (typeof window.openApprovalLogin === "function") {
                window.openApprovalLogin();
            }
            lastTapTime = 0;
        } else {
            lastTapTime = now;
        }
    };
};

setupSneakyLogoLogin();

fetchAndRenderLayers();

// ============================================================================
// COORDINATE LOOKUP TOOL
// ============================================================================

let currentMarker = null;
window.closeEstimatorMarker = () => {
    if (currentMarker) {
        map.removeLayer(currentMarker);
        currentMarker = null;
    }
};

function parseDMS(input) {
    const parts = input.split(",");
    if (parts.length !== 2) return null;

    function parsePart(str) {
        str = str.trim();
        if (/^-?\d+(\.\d+)?$/.test(str)) return parseFloat(str);

        let clean = str
            .replace(/\\degree/g, " ")
            .replace(/d/g, " ")
            .replace(/m/g, " ")
            .replace(/s/g, " ")
            .replace(/deg/g, " ")
            .replace(/min/g, " ")
            .replace(/sec/g, " ")
            .replace(/°/g, " ")
            .replace(/''/g, " ")
            .replace(/'/g, " ")
            .replace(/"/g, " ");

        let nums = clean.trim().split(/\s+/).map(Number);
        if (nums.length === 0 || nums.some(isNaN)) return NaN;

        let d = nums[0] || 0;
        let m = nums[1] || 0;
        let s = nums[2] || 0;
        let sign = d < 0 ? -1 : 1;

        return sign * (Math.abs(d) + m / 60 + s / 3600);
    }

    const lat = parsePart(parts[0]);
    const lng = parsePart(parts[1]);

    if (isNaN(lat) || isNaN(lng)) return null;
    return { lat, lng };
}

const ESTIMATOR_DEFAULT_ZOOM = 13;

function isCoordPickModeActive() {
    const btn = document.getElementById("target-btn");
    return Boolean(btn && btn.classList.contains("active"));
}

function navigateToEstimatorPoint(lat, lng) {
    const targetLatLng = L.latLng(lat, lng);
    if (map.getZoom() > ESTIMATOR_DEFAULT_ZOOM && map.getBounds().contains(targetLatLng)) {
        // Already zoomed in closer than default and point is visible in current viewport:
        // smoothly pan to the point while preserving the user's current zoom level.
        map.panTo(targetLatLng, { animate: true, duration: 0.45, easeLinearity: 0.29 });
    } else {
        map.flyTo([lat, lng], ESTIMATOR_DEFAULT_ZOOM, { easeLinearity: 0.29 });
    }
}

document.getElementById("coord-marker-btn").addEventListener("click", async () => {
    const rawInput = document.getElementById("coord-input").value;
    const coords = parseDMS(rawInput);

    if (!coords) {
        alert(
            "Please enter a valid coordinate (e.g. '23.66, 91.06' or '23 45 33, 91 07 45' or '23d 45m 33s, 91d 07m 45s')",
        );
        return;
    }

    const { lat, lng } = coords;

    if (currentMarker) map.removeLayer(currentMarker);

    const customIcon = L.icon({
        iconUrl: "resources/images/placemarker.svg",
        iconSize: [78, 78],
        iconAnchor: [39, 63],
        tooltipAnchor: [0, -63],
        popupAnchor: [0, -63],
    });

    currentMarker = L.marker([lat, lng], { icon: customIcon }).addTo(map);
    navigateToEstimatorPoint(lat, lng);

    try {
        let activeTables = Array.from(document.querySelectorAll('.layer-load-cb:checked'))
            .map(cb => cb.closest('.layer-item').dataset.table)
            .filter(Boolean);

        if (window.allLayerConfigs) {
            window.allLayerConfigs.forEach(layer => {
                if (layer.transparency !== null && layer.transparency < 0) {
                    if (!activeTables.includes(layer.table)) {
                        activeTables.push(layer.table);
                    }
                }
            });
        }

        activeTables = activeTables.join(',');
        const res = await fetch(
            `${API_BASE_URL}/estimate_water_levels?lat=${lat}&lng=${lng}&active_tables=${activeTables}`,
        );
        const data = await res.json();
        
        if (data.error) {
            const errorRows = `<div class="est-row" style="border-bottom: none; padding: 15px 0;"><div class="est-val text-val" style="text-align: center; width: 100%; color: #ef4444; font-weight: 600;">${data.error}</div></div>`;
            const popupContent = `
            <div class="est-header" style="display: flex; justify-content: space-between; align-items: center;">
                <span>Point Data Estimator</span>
                <img class="est-close-btn" src="resources/images/cross-nrm.svg" alt="Close" title="Close Marker" style="cursor: pointer; transition: content 0.2s; height: 1.07em;" onmouseover="this.src='resources/images/cross-cls.svg';" onmouseout="this.src='resources/images/cross-nrm.svg';" onclick="window.closeEstimatorMarker();">
            </div>
            ${errorRows}
            `;
            currentMarker
                .bindPopup(popupContent, {
                    className: "custom-estimator-popup",
                    closeButton: false,
                    offset: [0, 10],
                    autoPan: false
                })
                .openPopup();
            return;
        }

        let allRows = [];

        if (data.estimates) {
            for (const [label, val] of Object.entries(data.estimates)) {
                let text = "N/A";
                if (val !== null && typeof val === "object" && val.value !== undefined) {
                    text = val.value !== null ? `${Number(val.value).toFixed(2)} ${val.unit}`.trim() : "N/A";
                } else if (val !== null && typeof val === "number") {
                    text = val.toFixed(2);
                } else if (val !== null) {
                    text = val;
                }
                allRows.push(`<div class="est-row"><div class="est-key">${label}:</div><div class="est-val">${text}</div></div>`);
            }
        }

        if (data.nearby) {
            for (const [layerName, features] of Object.entries(data.nearby)) {
                allRows.push(`<div class="est-row"><div class="est-key">${layerName}:</div><div class="est-val text-val">${features}</div></div>`);
            }
        }

        const visibleRows = allRows.slice(0, 3).join("");
        const hiddenRows = allRows.slice(3).join("");

        let seeMoreHTML = "";
        if (hiddenRows.length > 0) {
            seeMoreHTML = `
                <div class="est-hidden-rows">${hiddenRows}</div>
                <button class="see-more-btn" onclick="this.previousElementSibling.classList.toggle('show'); this.textContent = this.textContent === 'See more ▼' ? 'See less ▲' : 'See more ▼';">See more ▼</button>
            `;
        }

        const popupContent = `
        <div class="est-header" style="display: flex; justify-content: space-between; align-items: center;">
            <span>Point Data Estimator</span>
            <img class="est-close-btn" src="resources/images/cross-nrm.svg" alt="Close" title="Close Marker" style="cursor: pointer; transition: content 0.2s; height: 1.07em;" onmouseover="this.src='resources/images/cross-cls.svg';" onmouseout="this.src='resources/images/cross-nrm.svg';" onclick="window.closeEstimatorMarker();">
        </div>
        ${visibleRows}
        ${seeMoreHTML}
        `;

        currentMarker
            .bindPopup(popupContent, {
                className: "custom-estimator-popup",
                closeButton: false,
                offset: [0, 10],
                autoPan: false
            })
            .openPopup();
    } catch (err) {
        console.error("Estimation failed:", err);
        currentMarker.bindPopup("Error calculating estimation.", { closeButton: false }).openPopup();
    }
});

document.getElementById("coord-zoom-btn").addEventListener("click", async () => {
    const rawInput = document.getElementById("coord-input").value;
    const coords = parseDMS(rawInput);

    if (!coords) {
        alert(
            "Please enter a valid coordinate (e.g. '23.66, 91.06' or '23 45 33, 91 07 45' or '23d 45m 33s, 91d 07m 45s')",
        );
        return;
    }

    const { lat, lng } = coords;

    if (currentMarker) map.removeLayer(currentMarker);

    // currentMarker = L.marker([lat, lng], { icon: customIcon }).addTo(map);
    navigateToEstimatorPoint(lat, lng);

});

// Target Mode Logic
const targetBtn = document.getElementById("target-btn");
if (targetBtn) {
    targetBtn.addEventListener("click", () => {
        const isActive = targetBtn.classList.contains("active");
        if (!isActive) {
            targetBtn.classList.add("active");
            document.getElementById("map").classList.add("crosshair-cursor");
            // Dismiss any open feature highlight/tooltip so coordinate picking is unobstructed
            if (window.tooltipHideTimeout) clearTimeout(window.tooltipHideTimeout);
            window.featureTooltipLocked = false;
            if (window.activeFeatureLayer && window.activeFeatureLayer.resetStyleFunc) {
                window.activeFeatureLayer.resetStyleFunc();
            }
            window.activeFeatureLayer = null;
            const tip = document.getElementById("tooltip");
            if (tip) {
                tip.classList.remove("visible");
                tip.classList.add("hidden");
                tip.style.transform = "translate3d(-9999px, -9999px, 0)";
            }
            if (window.userLocationManager && typeof window.userLocationManager.closeTooltip === "function") {
                window.userLocationManager.closeTooltip();
            }
        } else {
            targetBtn.classList.remove("active");
            document.getElementById("map").classList.remove("crosshair-cursor");
        }
    });
}

// ============================================================================
// LIVE USER LOCATION & COMPASS DIRECTION POINTER (ArrowCircle.svg + #position-btn)
// ============================================================================
(function initUserLocationEngine() {
    const LOCATE_DEFAULT_ZOOM = 16;
    const MAX_DISPLAY_ACCURACY_M = 5000;
    const COMPASS_STALE_MS = 3500;
    const MIN_BEARING_MOVE_M = 3.0;

    let state = "off"; // 'off' | 'locating' | 'following' | 'passive'
    let watchId = null;
    let userMarker = null;
    let accuracyCircle = null;
    let lastFix = null;
    let prevBearingFix = null;
    let smoothedHeading = null;
    let compassLastTs = 0;
    let hasAbsoluteCompass = false;
    let headingSource = "none"; // 'none' | 'compass' | 'gps'
    let orientationAttached = false;
    let pendingZoomOnFix = false;
    let headingRafId = null;
    let gpsTooltipOpen = false;
    let toastTimer = null;
    let locateCtrlBtn = null;

    const positionBtn = document.getElementById("position-btn");
    const gpsTooltip = document.getElementById("gps-tooltip");
    const gpsTooltipClose = document.getElementById("gps-tooltip-close");
    const gpsLatEl = document.getElementById("gps-val-lat");
    const gpsLngEl = document.getElementById("gps-val-lng");
    const gpsEstimateBtn = document.getElementById("gps-estimate-here-btn");
    const gpsStopBtn = document.getElementById("gps-stop-btn");

    function normalizeDeg(deg) {
        return ((deg % 360) + 360) % 360;
    }

    function shortestAngleDelta(fromDeg, toDeg) {
        return ((toDeg - fromDeg + 540) % 360) - 180;
    }

    function formatCardinal(deg) {
        const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
        return dirs[Math.round(normalizeDeg(deg) / 45) % 8];
    }

    function getScreenOrientationAngle() {
        if (window.screen && window.screen.orientation && typeof window.screen.orientation.angle === "number") {
            return window.screen.orientation.angle;
        }
        if (typeof window.orientation === "number") {
            return window.orientation;
        }
        return 0;
    }

    function computeDistanceAndBearing(lat1, lng1, lat2, lng2) {
        const toRad = (v) => (v * Math.PI) / 180;
        const p1 = toRad(lat1);
        const p2 = toRad(lat2);
        const dp = toRad(lat2 - lat1);
        const dl = toRad(lng2 - lng1);

        const a = Math.sin(dp / 2) * Math.sin(dp / 2) +
            Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
        const distM = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

        const y = Math.sin(dl) * Math.cos(p2);
        const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
        const bearingDeg = normalizeDeg((Math.atan2(y, x) * 180) / Math.PI);
        return { distM, bearingDeg };
    }

    function showLocationToast(message, isError = false) {
        if (typeof window.showStatusToast === "function") {
            window.showStatusToast(message, isError);
        }
    }

    function triggerPopAnimation(el) {
        if (!el) return;
        el.classList.remove("pop-anim");
        void el.offsetWidth;
        el.classList.add("pop-anim");
    }

    function syncButtonStates() {
        const isActive = state === "following" || state === "locating";
        const isPassive = state === "passive";
        const isLocating = state === "locating";

        if (positionBtn) {
            positionBtn.classList.toggle("active", isActive || isPassive);
            positionBtn.classList.toggle("is-locating", isLocating);
            positionBtn.title = state === "off"
                ? "Zoom to my current location"
                : "Stop live GPS tracking";
        }
        if (locateCtrlBtn) {
            locateCtrlBtn.classList.toggle("is-following", state === "following");
            locateCtrlBtn.classList.toggle("is-passive", isPassive);
            locateCtrlBtn.classList.toggle("is-locating", isLocating);
            if (state === "off") {
                locateCtrlBtn.title = "Show my current location";
            } else if (state === "passive") {
                locateCtrlBtn.title = "Re-center on my location";
            } else {
                locateCtrlBtn.title = "Tracking active (click to stop)";
            }
        }
    }

    function renderHeadingTransform() {
        headingRafId = null;
        if (!userMarker || document.hidden || smoothedHeading === null) return;
        const markerEl = userMarker.getElement ? userMarker.getElement() : null;
        if (!markerEl) return;
        const rotator = markerEl.querySelector(".user-loc-pointer-rotator");
        if (rotator) {
            rotator.style.transform = `rotate(${smoothedHeading.toFixed(1)}deg)`;
        }
    }

    function applyHeading(rawDeg, source) {
        if (typeof rawDeg !== "number" || isNaN(rawDeg) || !isFinite(rawDeg)) return;
        const normalized = normalizeDeg(rawDeg);
        if (smoothedHeading === null) {
            smoothedHeading = normalized;
        } else {
            const delta = shortestAngleDelta(smoothedHeading, normalized);
            smoothedHeading = normalizeDeg(smoothedHeading + delta * 0.28);
        }
        headingSource = source;
        if (!headingRafId) {
            headingRafId = requestAnimationFrame(renderHeadingTransform);
        }
        if (gpsTooltipOpen) {
            updateTooltipContent();
        }
    }

    function handleDeviceOrientation(event) {
        if (state === "off") return;
        let deg = null;

        // 1. iOS Safari true-North compass heading
        if (typeof event.webkitCompassHeading === "number" && !isNaN(event.webkitCompassHeading)) {
            deg = event.webkitCompassHeading;
            hasAbsoluteCompass = true;
        } else if (typeof event.alpha === "number" && !isNaN(event.alpha)) {
            const isAbs = event.type === "deviceorientationabsolute" || event.absolute === true;
            if (isAbs) {
                hasAbsoluteCompass = true;
                deg = normalizeDeg(360 - event.alpha + getScreenOrientationAngle());
            } else if (!hasAbsoluteCompass) {
                // Fallback when absolute orientation event isn't supported
                deg = normalizeDeg(360 - event.alpha + getScreenOrientationAngle());
            }
        }

        if (deg !== null) {
            compassLastTs = Date.now();
            applyHeading(deg, "compass");
        }
    }

    function attachOrientationListeners() {
        if (orientationAttached) return;
        orientationAttached = true;
        window.addEventListener("deviceorientationabsolute", handleDeviceOrientation, true);
        window.addEventListener("deviceorientation", handleDeviceOrientation, true);
    }

    function detachOrientationListeners() {
        if (!orientationAttached) return;
        orientationAttached = false;
        window.removeEventListener("deviceorientationabsolute", handleDeviceOrientation, true);
        window.removeEventListener("deviceorientation", handleDeviceOrientation, true);
    }

    function requestCompassPermissionFromGesture() {
        try {
            if (
                typeof DeviceOrientationEvent !== "undefined" &&
                typeof DeviceOrientationEvent.requestPermission === "function"
            ) {
                DeviceOrientationEvent.requestPermission()
                    .then((resp) => {
                        if (resp === "granted" && state !== "off") {
                            attachOrientationListeners();
                        }
                    })
                    .catch(() => {
                        // Continue with GPS-only location if user declines motion permission
                    });
            } else {
                attachOrientationListeners();
            }
        } catch (e) {
            attachOrientationListeners();
        }
    }

    function ensureMarker(lat, lng) {
        if (!userMarker) {
            const pointerIcon = L.divIcon({
                className: "user-loc-div-icon",
                html: `<div class="user-loc-marker-wrap" title="Click for GPS readout &amp; Estimate Here">
                    <div class="user-loc-pulse"></div>
                    <div class="user-loc-pointer-rotator">
                        <img src="resources/images/ArrowCircle.svg" class="user-loc-arrow-img" alt="Current location pointer" draggable="false" />
                    </div>
                </div>`,
                iconSize: [44, 44],
                iconAnchor: [22, 22]
            });

            userMarker = L.marker([lat, lng], {
                icon: pointerIcon,
                pane: "userLocationPane",
                zIndexOffset: 1000
            }).addTo(map);

            userMarker.on("click", (e) => {
                if (typeof isCoordPickModeActive === "function" && isCoordPickModeActive()) return;
                L.DomEvent.stopPropagation(e);
                if (gpsTooltipOpen) {
                    closeTooltip();
                } else {
                    openTooltip();
                }
            });

            if (smoothedHeading !== null) {
                requestAnimationFrame(renderHeadingTransform);
            }
        } else {
            userMarker.setLatLng([lat, lng]);
        }
    }

    function updateAccuracyCircle(lat, lng, accuracy) {
        if (typeof accuracy === "number" && isFinite(accuracy) && accuracy > 0 && accuracy <= MAX_DISPLAY_ACCURACY_M) {
            if (!accuracyCircle) {
                accuracyCircle = L.circle([lat, lng], {
                    radius: accuracy,
                    pane: "userLocationPane",
                    interactive: false,
                    className: "user-loc-accuracy-circle",
                    color: "#025ec7",
                    weight: 1,
                    opacity: 0.45,
                    fillColor: "#81d2f8",
                    fillOpacity: 0.16
                }).addTo(map);
                accuracyCircle.bringToBack();
            } else {
                accuracyCircle.setLatLng([lat, lng]);
                accuracyCircle.setRadius(accuracy);
            }
        } else if (accuracyCircle) {
            map.removeLayer(accuracyCircle);
            accuracyCircle = null;
        }
    }

    function updateTooltipContent() {
        if (!lastFix) return;
        if (gpsLatEl) gpsLatEl.textContent = `${lastFix.lat.toFixed(6)}°`;
        if (gpsLngEl) gpsLngEl.textContent = `${lastFix.lng.toFixed(6)}°`;
    }

    function repositionTooltip() {
        if (!gpsTooltipOpen || !gpsTooltip || !lastFix) return;
        const mapEl = document.getElementById("map");
        if (!mapEl) return;
        const mapRect = mapEl.getBoundingClientRect();
        const pt = map.latLngToContainerPoint([lastFix.lat, lastFix.lng]);

        const tipW = gpsTooltip.offsetWidth || 235;
        const tipH = gpsTooltip.offsetHeight || 190;
        const margin = 12;

        // Place neatly above the pointer, or below if near top edge
        let x = mapRect.left + pt.x - tipW / 2;
        let y = mapRect.top + pt.y - tipH - 30;
        if (y < margin) {
            y = mapRect.top + pt.y + 30;
        }

        x = Math.max(margin, Math.min(x, window.innerWidth - tipW - margin));
        y = Math.max(margin, Math.min(y, window.innerHeight - tipH - margin));
        gpsTooltip.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    }

    function openTooltip() {
        if (!gpsTooltip || !lastFix) return;
        // Close any open feature tooltip so only one modal-like tooltip is visible
        if (window.featureTooltipLocked) {
            window.featureTooltipLocked = false;
            if (window.activeFeatureLayer && window.activeFeatureLayer.resetStyleFunc) {
                window.activeFeatureLayer.resetStyleFunc();
            }
            window.activeFeatureLayer = null;
        }
        const featureTip = document.getElementById("tooltip");
        if (featureTip) {
            featureTip.classList.remove("visible");
            featureTip.classList.add("hidden");
            featureTip.style.transform = "translate3d(-9999px, -9999px, 0)";
        }

        gpsTooltipOpen = true;
        updateTooltipContent();
        gpsTooltip.classList.remove("hidden");
        gpsTooltip.classList.add("visible");
        requestAnimationFrame(repositionTooltip);
    }

    function closeTooltip() {
        gpsTooltipOpen = false;
        if (!gpsTooltip) return;
        gpsTooltip.classList.remove("visible");
        gpsTooltip.classList.add("hidden");
        gpsTooltip.style.transform = "translate3d(-9999px, -9999px, 0)";
    }

    function handlePositionSuccess(pos) {
        if (state === "off") return;
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = pos.coords.accuracy;
        const speed = pos.coords.speed;
        const gpsHeading = pos.coords.heading;

        lastFix = { lat, lng, accuracy, speed, heading: gpsHeading, timestamp: pos.timestamp || Date.now() };
        ensureMarker(lat, lng);
        updateAccuracyCircle(lat, lng, accuracy);

        // Fallback heading from GPS movement if magnetometer hasn't updated recently
        const compassIsFresh = (Date.now() - compassLastTs) < COMPASS_STALE_MS;
        if (!compassIsFresh) {
            if (typeof gpsHeading === "number" && !isNaN(gpsHeading) && (typeof speed !== "number" || speed >= 0.5)) {
                applyHeading(gpsHeading, "gps");
            } else if (prevBearingFix) {
                const { distM, bearingDeg } = computeDistanceAndBearing(prevBearingFix.lat, prevBearingFix.lng, lat, lng);
                if (distM >= MIN_BEARING_MOVE_M) {
                    applyHeading(bearingDeg, "gps");
                    prevBearingFix = { lat, lng };
                }
            }
        }
        if (!prevBearingFix) {
            prevBearingFix = { lat, lng };
        }

        if (pendingZoomOnFix || state === "locating") {
            pendingZoomOnFix = false;
            state = "following";
            const targetZoom = Math.max(map.getZoom(), LOCATE_DEFAULT_ZOOM);
            map.flyTo([lat, lng], targetZoom, { duration: 0.9, easeLinearity: 0.29 });
        } else if (state === "following") {
            map.panTo([lat, lng], { animate: true, duration: 0.4 });
        }

        syncButtonStates();
        if (gpsTooltipOpen) {
            updateTooltipContent();
            repositionTooltip();
        }
    }

    function handlePositionError(err) {
        let msg = "Unable to retrieve your current location.";
        if (err && err.code === 1) {
            msg = "Location permission denied. Allow location access in your browser settings.";
            stop(false);
        } else if (err && err.code === 2) {
            msg = "Location unavailable. Check that GPS / location services are enabled.";
        } else if (err && err.code === 3) {
            msg = "Location request timed out. Retrying…";
        }
        showLocationToast(msg, true);
        if (state === "locating" && err && err.code !== 3) {
            stop(false);
        }
    }

    function startTracking(shouldZoom = true) {
        if (!navigator.geolocation) {
            showLocationToast("Geolocation is not supported by this browser.", true);
            return;
        }
        if (!window.isSecureContext && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") {
            showLocationToast("Live location requires an HTTPS connection.", true);
            return;
        }

        requestCompassPermissionFromGesture();

        if (watchId !== null) {
            state = "following";
            syncButtonStates();
            if (lastFix && shouldZoom) {
                const targetZoom = Math.max(map.getZoom(), LOCATE_DEFAULT_ZOOM);
                map.flyTo([lastFix.lat, lastFix.lng], targetZoom, { duration: 0.8, easeLinearity: 0.29 });
            } else {
                pendingZoomOnFix = shouldZoom;
            }
            return;
        }

        state = "locating";
        pendingZoomOnFix = shouldZoom;
        syncButtonStates();
        showLocationToast("Locating your position…", false);

        watchId = navigator.geolocation.watchPosition(
            handlePositionSuccess,
            handlePositionError,
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
        );
    }

    function stop(notify = false) {
        if (watchId !== null && navigator.geolocation) {
            navigator.geolocation.clearWatch(watchId);
            watchId = null;
        }
        detachOrientationListeners();
        if (headingRafId) {
            cancelAnimationFrame(headingRafId);
            headingRafId = null;
        }
        closeTooltip();
        if (userMarker) {
            map.removeLayer(userMarker);
            userMarker = null;
        }
        if (accuracyCircle) {
            map.removeLayer(accuracyCircle);
            accuracyCircle = null;
        }
        state = "off";
        lastFix = null;
        prevBearingFix = null;
        smoothedHeading = null;
        compassLastTs = 0;
        hasAbsoluteCompass = false;
        headingSource = "none";
        pendingZoomOnFix = false;
        syncButtonStates();
        if (notify) {
            showLocationToast("Live location tracking stopped.", false);
        }
    }

    function locateAndZoom() {
        startTracking(true);
    }

    // If user drags map manually while following, drop cleanly into passive mode
    map.on("dragstart", () => {
        if (state === "following") {
            state = "passive";
            syncButtonStates();
        }
    });

    // Wire #position-btn beside #target-btn (pop animation; click toggles GPS on/zoom <-> off)
    if (positionBtn) {
        positionBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            triggerPopAnimation(positionBtn);
            if (state === "off") {
                locateAndZoom();
            } else {
                stop(true);
            }
        });
    }

    // Wire GPS readout tooltip controls
    if (gpsTooltipClose) {
        gpsTooltipClose.addEventListener("click", (e) => {
            e.stopPropagation();
            closeTooltip();
        });
    }
    if (gpsEstimateBtn) {
        gpsEstimateBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (!lastFix) return;
            const coordInput = document.getElementById("coord-input");
            const markerBtn = document.getElementById("coord-marker-btn");
            if (coordInput) {
                coordInput.value = `${lastFix.lat.toFixed(6)}, ${lastFix.lng.toFixed(6)}`;
            }
            closeTooltip();
            if (markerBtn) markerBtn.click();
        });
    }
    if (gpsStopBtn) {
        gpsStopBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            stop(true);
        });
    }

    // Floating Leaflet Locate Control above the bottom-right Zoom stack (accessible when panel is collapsed)
    const UserLocateControl = L.Control.extend({
        options: { position: "bottomright" },
        onAdd: function () {
            const container = L.DomUtil.create("div", "leaflet-bar leaflet-control leaflet-control-locate");
            const btn = L.DomUtil.create("a", "leaflet-locate-btn", container);
            btn.href = "#";
            btn.role = "button";
            btn.title = "Show my current location";
            btn.setAttribute("aria-label", "Show my current location");
            btn.innerHTML = `<img src="resources/images/location-man.svg" alt="Locate me" width="18" height="18" draggable="false" />`;
            locateCtrlBtn = btn;

            L.DomEvent.disableClickPropagation(container);
            L.DomEvent.on(btn, "click", (ev) => {
                L.DomEvent.preventDefault(ev);
                triggerPopAnimation(btn);
                if (state === "off" || state === "passive") {
                    locateAndZoom();
                } else {
                    stop(true);
                }
            });
            return container;
        }
    });
    const locateControl = new UserLocateControl().addTo(map);
    // Position the locate button cleanly above the zoom control so mobile bottom-sheet clearance stays intact
    const locateContainer = locateControl.getContainer();
    if (locateContainer && locateContainer.parentNode) {
        locateContainer.parentNode.insertBefore(locateContainer, locateContainer.parentNode.firstChild);
    }

    window.userLocationManager = {
        locateAndZoom,
        stop,
        openTooltip,
        closeTooltip,
        repositionTooltip,
        getState: () => ({ state, lastFix, smoothedHeading, headingSource })
    };
})();

// Hover scrolling for tabs
let tabScrollInterval;
tabsContainerEl.addEventListener("mousemove", (e) => {
    const rect = tabsContainerEl.getBoundingClientRect();
    const hoverY = e.clientY - rect.top;

    clearInterval(tabScrollInterval);
    if (hoverY < 20) {
        tabScrollInterval = setInterval(() => {
            tabsContainerEl.scrollTop -= 2;
        }, 16);
    } else if (hoverY > rect.height - 20) {
        tabScrollInterval = setInterval(() => {
            tabsContainerEl.scrollTop += 2;
        }, 16);
    }
});
tabsContainerEl.addEventListener("mouseleave", () => {
    clearInterval(tabScrollInterval);
});

// Modal close handlers
const iframeModal = document.getElementById('iframe-modal');
const iframeClose = document.getElementById('iframe-modal-close');
const iframeBackdrop = document.getElementById('iframe-modal-backdrop');



if (iframeModal) {
    const closeModal = () => {
        iframeModal.classList.add('hidden');
        document.getElementById('iframe-modal-frame').src = '';
    };
    iframeClose.addEventListener('click', closeModal);
    iframeBackdrop.addEventListener('click', closeModal);

    // Mount the borelog React root in this modal instead of the separate modal.
    // const borelogModalHeaderClose = document.getElementById('close-btn-container');
    // if (borelogModalHeaderClose) {
    //     const iframeFrame = document.getElementById('iframe-modal-frame');
    //     if (iframeFrame) iframeFrame.insertAdjacentElement('afterend', borelogModalHeaderClose);
    //     else iframeModal.appendChild(borelogModalHeaderClose);
    // }
}




window.openBorelogVisualizer = async (f_file, options = {}) => {
    document.getElementById('borelog-modal').classList.remove('hidden');
    const modalContent = document.querySelector('#borelog-modal .approval-modal-content');
    // if (modalContent) modalContent.style.overflowY = 'hidden';
    const closeBtnOuter = document.querySelector('#borelog-modal .absolute-close-btn');
    if (closeBtnOuter) closeBtnOuter.style.display = 'none';

    const rootNode = document.getElementById('borelog-react-root');
    rootNode.innerHTML = "<div style='padding: 20px;'>Loading borelog data...</div>";

    try {
        let fetchPath;
        if (f_file.startsWith('/') || f_file.startsWith('http://') || f_file.startsWith('https://')) {
            fetchPath = f_file;
        } else {
            const isAwaiting = options && options.isAwaitingBorelog;
            fetchPath = isAwaiting ? `${API_BASE_URL.replace("/api", "")}/staged-borelogs/${f_file}` : `${API_BASE_URL.replace("/api", "")}/borelogs/${f_file}`;
        }
        const [res] = await Promise.all([
            fetch(fetchPath),
            window.ensureBorelogVisualizerLoaded()
        ]);

        // Bulletproof Fallback: if we get a 404, try the other directory automatically!
        // if (!res.ok) {
        //     fetchPath = options.isAwaitingBorelog ? `${API_BASE_URL.replace("/api", "")}/borelogs/${f_file}` : `${API_BASE_URL.replace("/api", "")}/staged-borelogs/${f_file}`;
        //     res = await fetch(fetchPath);
        //     if (res.ok) {
        //         // If we found it in the alternate directory, update the isAwaiting flag so the Approve button logic correctly follows!
        //         isAwaiting = fetchPath.includes('staged-borelogs');
        //     }
        // }

        if (!res.ok) throw new Error("Could not fetch " + f_file + " (HTTP " + res.status + ")");
        const data = await res.json();
        const cleanFileName = f_file.split('/').pop();
        const uid = cleanFileName.replace(/\.json$/i, "");

        rootNode.innerHTML = document.getElementById("borelog-visualizer-template").innerHTML;

        document.getElementById("export-json-btn").onclick = () => {
            if (data) {
                window.open(fetchPath, '_blank'); // Open the JSON file in a new tab
            } else {
                alert("JSON file could not load.");
            }
        };

        document.getElementById("export-xlsx-btn").onclick = async (ev) => {
            const btn = ev.currentTarget;
            const prevLabel = btn ? btn.textContent : "Export XLSX";
            try {
                if (btn) {
                    btn.disabled = true;
                    btn.textContent = "Loading XLSX...";
                }
                await window.ensureXlsxExportLoaded();
                if (window.exportBorelogToXLSX) {
                    window.exportBorelogToXLSX(data, uid);
                } else {
                    alert("XLSX export engine could not load.");
                }
            } catch (err) {
                console.error("Failed to lazy-load XLSX export engine:", err);
                alert("XLSX export engine could not load.");
            } finally {
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = prevLabel;
                }
            }
        };

        document.getElementById("export-graphic-btn").onclick = () => {
            if (window.downloadBorelogSVG) {
                window.downloadBorelogSVG(data, uid);
            } else {
                alert("SVG exporter not could not load.");
            }
        };

        if (window.renderBorelogChart) {
            window.renderBorelogChart("borelog-visualizer-container", data);
        } else {
            document.getElementById("borelog-visualizer-container").innerHTML = "<p style='color:red;'>Chart renderer not loaded.</p>";
        }

        if (options && options.isAwaitingBorelog) {
            const btnContainer = rootNode.querySelector('#visualizer-action-buttons');
            if (btnContainer) {
                const approveDiv = document.createElement('div');
                approveDiv.className = "approve-buttons";
                const approveBtn = document.createElement('button');
                approveBtn.className = "green_button approve-button";
                approveBtn.innerText = "Approve";
                // approveBtn.style.backgroundColor = "#10b981"; // vibrant green
                // approveBtn.style.padding = "6px 12px";
                approveBtn.style.background = "transparent";
                approveBtn.style.color = "#0f832c";
                approveBtn.style.border = "1px solid #43eb6d";
                approveBtn.style.boxSizing = "border-box";
                // approveBtn.style.border = "1px solid #42eb6c";
                // approveBtn.style.borderRadius = "0px";
                // approveBtn.style.fontSize = "12px";
                // approveBtn.style.fontWeight = "600";
                // approveBtn.style.cursor = "pointer";
                // approveBtn.style.transition = "0.2s";
                approveBtn.style.marginLeft = "7rem";
                approveBtn.onmouseover = () => {
                    approveBtn.style.backgroundColor = '#dff2e4';
                    approveBtn.style.borderColor = '#0f832c';
                };
                // approveBtn.onmouseout = () => {
                //     approveBtn.style.backgroundColor = 'transparent';
                //     approveBtn.style.borderColor = '#43eb6d';
                // };
                approveBtn.onclick = (e) => window.handleApproveFromMap(f_file, e);
                // btnContainer.appendChild(approveBtn)
                approveDiv.appendChild(approveBtn);
                btnContainer.appendChild(approveDiv);
            }
        }
        
    } catch (e) {
        console.error("Error loading borelog data:", e);
        rootNode.innerHTML = `
            <div class="borelog-error-container" 
                 onclick="document.getElementById('borelog-modal').classList.add('hidden')" 
                 style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; min-height: 320px; padding: 40px 20px; text-align: center; box-sizing: border-box; cursor: pointer; user-select: none;">
                <div style="width: 58px; height: 58px; border-radius: 50%; background: #fee2e2; display: flex; align-items: center; justify-content: center; margin-bottom: 16px;">
                    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="10"></circle>
                        <line x1="12" y1="8" x2="12" y2="12"></line>
                        <line x1="12" y1="16" x2="12.01" y2="16"></line>
                    </svg>
                </div>
                <h3 style="margin: 0 0 8px 0; font-size: 19px; font-weight: 700; color: #dc2626;">Error Loading Data</h3>
                <p style="margin: 0 0 20px 0; font-size: 14px; color: #64748b; max-width: 440px; line-height: 1.5;">
                    The requested borelog could not be found or contains invalid data.
                </p>
                <button type="button" class="blue_button" style="width: auto; padding: 11px 39px; font-weight: 600; cursor: pointer; border-radius: 4px; font-size: 14px;">
                    ✕ click to close
                </button>
            </div>
        `;
    }
};

window.openApprovalLogin = async () => {
    const storedHash = sessionStorage.getItem('adminCredentials');
    if (storedHash) {
        try {
            const res = await fetch(`${API_BASE_URL}/demands/auth`, { headers: { 'Authorization': 'Basic ' + storedHash } });
            if (res.ok) {
                const authData = await res.json();
                window.adminCredentials = storedHash;
                updateWebmasterHeaderStatus();
                if (authData.role === "WEBMASTER") {
                    document.getElementById('borelog-modal').classList.remove('hidden');
                    renderAdminDashboard();
                } else {
                    fetchAndRenderLayers();
                }
                return;
            } else {
                sessionStorage.removeItem('adminCredentials');
            }
        } catch (e) {
            console.error(e);
        }
    }

    document.getElementById('borelog-modal').classList.remove('hidden');
    const modalContent = document.querySelector('#borelog-modal .approval-modal-content');
    if (modalContent) modalContent.style.overflowY = 'auto';
    const closeBtnOuter = document.querySelector('#borelog-modal .absolute-close-btn');
    if (closeBtnOuter) closeBtnOuter.style.display = 'flex';

    const rootNode = document.getElementById('borelog-react-root');
    rootNode.innerHTML = `
        <div style="max-width: 380px; margin: 60px auto; font-family: 'Outfit', sans-serif; background: #ffffff; padding: 40px; border-radius: 16px; box-shadow: 0 8px 24px rgba(0,0,0,0.05); border: 1px solid #eaeaea; text-align: center;">
            <img src="resources/images/RHD_Logo.png" alt="RHD Logo" style="width: 52px; height: 52px; object-fit: contain; margin: 0 auto 14px auto; display: block;" />
            <h2 style="margin: 0; color: #111; font-size: 24px; font-weight: 700; letter-spacing: -0.3px;">RHD DESC &amp; Webmaster Login</h2>
            <p style="margin: 6px 0 25px 0; color: #555; font-size: 13px; font-family: 'SmartGothic', sans-serif;">Sign in with your RHD DESC officer account (Field Division, BDD-1/2/3, or Webmaster) to view Demands points</p>
            
            <div style="margin-bottom: 16px; text-align: left;">
                <input type="text" id="admin-user" placeholder="Username (e.g. ee_bdd1, sde_bdd1, sde1_dhaka, webmaster)" style="width: 100%; box-sizing: border-box; padding: 14px; border: 1px solid #e2e8f0; border-radius: 12px; font-size: 14px; font-family: 'SmartGothic', sans-serif; outline: none; transition: border 0.2s;" onfocus="this.style.borderColor='#112047'" onblur="this.style.borderColor='#e2e8f0'">
            </div>
            <div style="margin-bottom: 24px; text-align: left;">
                <input type="password" id="admin-pass" placeholder="Password" style="width: 100%; box-sizing: border-box; padding: 14px; border: 1px solid #e2e8f0; border-radius: 12px; font-size: 14px; font-family: 'SmartGothic', sans-serif; outline: none; transition: border 0.2s;" onfocus="this.style.borderColor='#112047'" onblur="this.style.borderColor='#e2e8f0'">
            </div>
            
            <button id="admin-login-btn" style="width: 100%; padding: 14px; background: #112047; color: #ffffff; border: none; border-radius: 12px; font-size: 15px; font-weight: 600; font-family: 'Outfit', sans-serif; cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='#1c508c'" onmouseout="this.style.background='#112047'">Sign In</button>
            
            <p id="admin-error" style="color: #ef4444; margin-top: 15px; text-align: center; font-family: 'SmartGothic', sans-serif; font-size: 14px; min-height: 20px;"></p>
        </div>
    `;

    const userInp = document.getElementById('admin-user');
    const passInp = document.getElementById('admin-pass');
    const loginBtn = document.getElementById('admin-login-btn');

    setTimeout(() => {
        if (userInp) userInp.focus();
    }, 120);

    const doLogin = async () => {
        const u = userInp ? userInp.value.trim() : "";
        const p = passInp ? passInp.value.trim() : "";
        if (!u || !p) {
            document.getElementById('admin-error').innerText = "Please enter both username and password.";
            return;
        }
        loginBtn.innerText = "Verifying...";
        loginBtn.disabled = true;
        const hash = btoa(u + ":" + p);
        try {
            const res = await fetch(`${API_BASE_URL}/demands/auth`, { headers: { 'Authorization': 'Basic ' + hash } });
            if (res.ok) {
                const authData = await res.json();
                window.adminCredentials = hash;
                sessionStorage.setItem('adminCredentials', hash);
                window._deepLinkHandledCode = null;
                fetchAndRenderLayers();
                updateWebmasterHeaderStatus();
                const hasDeepLinkCode = new URLSearchParams(window.location.search || "").has("code");
                if (authData.role === "WEBMASTER" && !hasDeepLinkCode && !authData.desc_role) {
                    renderAdminDashboard();
                } else {
                    document.getElementById('borelog-modal').classList.add('hidden');
                }
            } else {
                document.getElementById('admin-error').innerText = "Invalid credentials.";
                loginBtn.innerText = "Sign In";
                loginBtn.disabled = false;
            }
        } catch (e) {
            document.getElementById('admin-error').innerText = "Network error.";
            loginBtn.innerText = "Sign In";
            loginBtn.disabled = false;
        }
    };

    if (loginBtn) loginBtn.onclick = doLogin;

    const handleKeyEnter = (e) => {
        if (e.key === 'Enter') {
            doLogin();
        }
    };
    if (userInp) userInp.addEventListener('keydown', handleKeyEnter);
    if (passInp) passInp.addEventListener('keydown', handleKeyEnter);
};

window.renderAdminDashboard = async () => {
    const rootNode = document.getElementById('borelog-react-root');
    rootNode.innerHTML = "<div style='padding:20px;'>Loading staged borelogs...</div>";
    try {
        const res = await fetch(`${API_BASE_URL}/borelog/staged_list`, { headers: { 'Authorization': 'Basic ' + window.adminCredentials } });
        if (!res.ok) throw new Error("Failed to fetch list");
        const data = await res.json();
        const files = data.files;

        if (files.length === 0) {
            rootNode.innerHTML = `
                <div style="padding: 60px 20px; text-align: center; font-family: 'Inter', sans-serif;">
                    <div style="width: 64px; height: 64px; border-radius: 50%; background: #fdfbf7; border: 1px solid #e2e8f0; display: flex; align-items: center; justify-content: center; margin: 0 auto 24px auto; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
                        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#2d5e7c" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline>
                        </svg>
                    </div>
                    <h3 style="font-family: 'Outfit', sans-serif; font-size: 24px; font-weight: 700; color: #0d2838; margin: 0 0 12px 0; letter-spacing: -0.5px;">All Caught Up</h3>
                    <p style="color: #69707a; font-size: 15px; max-width: 400px; margin: 0 auto; line-height: 1.5;">There are currently no borelogs awaiting your authorization. You can close this panel and return to the map.</p>
                </div>
            `;
            return;
        }

        /* background: rgba(144, 205, 244, 0.15); */
        let html = `
            <div style="padding: 10px 20px; font-family: 'Inter', sans-serif; color: #313845;">
                <div style="display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 30px; border-bottom: 2px solid #fdfbf7; padding-bottom: 16px;">
                    <div>
                        <h2 style="font-family: 'Outfit', sans-serif; font-size: 28px; font-weight: 700; color: #0d2838; margin: 0 0 8px 0; letter-spacing: -0.5px;">Pending Approvals</h2>
                        <p style="margin: 0; color: #69707a; font-size: 14px;">Review and authorize submitted geotechnical borelog records.</p>
                    </div>
                    <div style="color: #078915; padding: 6px 12px; border-radius: 0px; font-family: 'JetBrains Mono', monospace; font-size: 12px; font-weight: 600; border: none;">
                        ${files.length} AWAITING
                    </div>
                </div>
                
                <div class="approval-table-container" style="border: 1px solid #e2e8f0; border-radius: 0px; overflow-x: auto; -webkit-overflow-scrolling: touch; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.01);">
                    <table style="width: 100%; border-collapse: collapse; text-align: left;">
                        <thead>
                            <tr style="background: #f1fffe; border-bottom: 1px solid #e2e8f0;">
                                <th style="padding: 16px 24px; font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #69707a; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Borelog ID</th>
                                <th style="padding: 16px 24px; font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #69707a; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Project</th>
                                <th style="padding: 16px 24px; font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #69707a; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">File Reference</th>
                                <th style="padding: 16px 24px; font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #69707a; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; text-align: right;">Action</th>
                            </tr>
                        </thead>
                        <tbody>
        `;

        files.forEach((f, i) => {
            const bg = i % 2 === 0 ? '#ffffff' : '#fafafa';
            html += `
                <tr style="background: ${bg}; border-bottom: 1px solid #f1f5f9; transition: background 0.2s;" onmouseover="this.style.backgroundColor='#f1f5f9'" onmouseout="this.style.backgroundColor='${bg}'">
                    <td style="padding: 16px 24px; font-weight: 600; color: #0d2838; font-size: 15px;">
                        ${f.properties.borelog_id || 'N/A'}
                        <div style="margin-top: 8px; display: flex; gap: 8px;">
                            <button onclick="adminAction('${f.f_file}', 'reject')" style="padding: 6px 12px; background: transparent; color: #ef4444; border: 1px solid #fca5a5; border-radius: 0px; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.2s;" onmouseover="this.style.backgroundColor='#fef2f2'; this.style.borderColor='#ef4444'" onmouseout="this.style.backgroundColor='transparent'; this.style.borderColor='#fca5a5'">Reject</button>
                            <button onclick="adminAction('${f.f_file}', 'approve')" style="padding: 6px 12px; background: transparent; color: #0f832c; border: 1px solid #2ca64a; border-radius: 0px; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.2s;" onmouseover="this.style.backgroundColor='#dff2e4'; this.style.borderColor='#0f832c'" onmouseout="this.style.backgroundColor='transparent'; this.style.borderColor='#43eb6d'">Approve</button>
                        </div>
                    </td>
                    <td style="padding: 16px 24px; color: #475569; font-size: 14px;">
                        ${f.properties.project || 'N/A'}
                    </td>
                    <td style="padding: 16px 24px; font-family: 'JetBrains Mono', monospace; font-size: 13px; color: #69707a;">
                        ${f.f_file}
                    </td>
                    <td style="padding: 16px 24px; text-align: right;">
                        <div style="display: inline-flex; gap: 8px;">
                            <button onclick="window.open(STATIC_BASE_URL + '/maps/borelogs/staged/${f.f_file}', '_blank')" style="padding: 8px 16px; background: #f8fafc; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 0px; font-size: 13px; font-weight: 600; cursor: pointer; transition: all 0.2s;" onmouseover="this.style.backgroundColor='#e2e8f0'" onmouseout="this.style.backgroundColor='#f8fafc'">JSON</button>
                            <button onclick="window.open('borelog-entry.html?view_staged=${f.f_file}', '_blank')" style="padding: 8px 16px; background: #2563eb; color: white; border: none; border-radius: 0px; font-size: 13px; font-weight: 600; cursor: pointer; transition: background 0.2s; box-shadow: 0 1px 2px rgba(0,0,0,0.1);" onmouseover="this.style.backgroundColor='#1d4ed8'" onmouseout="this.style.backgroundColor='#2563eb'">View</button>
                        </div>
                    </td>
                </tr>
            `;
        });

        html += `
                        </tbody>
                    </table>
                </div>
            </div>
        `;
        rootNode.innerHTML = html;

    } catch (e) {
        rootNode.innerHTML = "<div style='padding:20px; color:red;'>Error loading dashboard.</div>";
    }
};

window.adminAction = async (f_file, action) => {
    if (!confirm(`Are you sure you want to ${action} ${f_file}?`)) return;
    try {
        const res = await fetch(`${API_BASE_URL}/borelog/${action}/${f_file}`, {
            method: 'POST',
            headers: { 'Authorization': 'Basic ' + window.adminCredentials }
        });
        if (res.ok) {
            alert(`Successfully ${action}d ${f_file}`);
            renderAdminDashboard(); // refresh
        } else {
            alert(`Failed to ${action} ${f_file}`);
        }
    } catch (e) {
        alert("Network error.");
    }
};

window.updateAllMaps = async () => {
    const btn = document.getElementById("update-maps-btn");
    if (btn) {
        btn.disabled = true;
        btn.textContent = "Updating...";
    }

    try {
        const res = await fetch(`${API_BASE_URL}/maps/update`, {
            method: 'POST',
            headers: { 'Authorization': 'Basic ' + window.adminCredentials }
        });
        if (res.ok) {
            alert("Map update has been started in the background. It may take a few moments to finish processing.");
        } else {
            alert("Failed to start map update. Check server logs.");
        }
    } catch (e) {
        alert("Network error while trying to update maps.");
    }

    if (btn) {
        btn.disabled = false;
        btn.textContent = "Update All Maps";
    }
};

window.openUpdateMapsLogin = async () => {
    const storedHash = sessionStorage.getItem('adminCredentials');
    if (storedHash) {
        try {
            const res = await fetch(`${API_BASE_URL}/borelog/auth`, { headers: { 'Authorization': 'Basic ' + storedHash } });
            if (res.ok) {
                window.adminCredentials = storedHash;
                document.getElementById('borelog-modal').classList.remove('hidden');
                openUpdateMapsLogWindow();
                return;
            } else {
                sessionStorage.removeItem('adminCredentials');
            }
        } catch (e) {
            console.error(e);
        }
    }

    document.getElementById('borelog-modal').classList.remove('hidden');
    const modalContent = document.querySelector('#borelog-modal .approval-modal-content');
    if (modalContent) modalContent.style.overflowY = 'auto';
    const closeBtnOuter = document.querySelector('#borelog-modal .absolute-close-btn');
    if (closeBtnOuter) closeBtnOuter.style.display = 'flex';
    const rootNode = document.getElementById('borelog-react-root');
    rootNode.innerHTML = `
        <div style="max-width: 380px; margin: 60px auto; font-family: 'Outfit', sans-serif; background: #ffffff; padding: 40px; border-radius: 16px; box-shadow: 0 8px 24px rgba(0,0,0,0.05); border: 1px solid #eaeaea;">
            <h2 style="margin: 0; color: #111; font-size: 32px; font-weight: 700;">Webmaster Login</h2>
            <p style="margin: 5px 0 35px 0; color: #555; font-size: 16px; font-family: 'SmartGothic', sans-serif;">to update static maps</p>
            
            <div style="margin-bottom: 20px;">
                <input type="text" id="admin-user-map" placeholder="Username" style="width: 100%; box-sizing: border-box; padding: 16px; border: 1px solid #e2e8f0; border-radius: 12px; font-size: 15px; font-family: 'SmartGothic', sans-serif; outline: none; transition: border 0.2s;" onfocus="this.style.borderColor='#001ecc'" onblur="this.style.borderColor='#e2e8f0'">
            </div>
            <div style="margin-bottom: 30px;">
                <input type="password" id="admin-pass-map" placeholder="Password" style="width: 100%; box-sizing: border-box; padding: 16px; border: 1px solid #e2e8f0; border-radius: 12px; font-size: 15px; font-family: 'SmartGothic', sans-serif; outline: none; transition: border 0.2s;" onfocus="this.style.borderColor='#001ecc'" onblur="this.style.borderColor='#e2e8f0'">
            </div>
            
            <button id="admin-login-btn-map" style="width: 100%; padding: 16px; background: #001ecc; color: #ffffff; border: none; border-radius: 12px; font-size: 16px; font-weight: 600; font-family: 'Outfit', sans-serif; cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='#0019a8'" onmouseout="this.style.background='#001ecc'">Continue</button>
            
            <p id="admin-error-map" style="color: #ef4444; margin-top: 15px; text-align: center; font-family: 'SmartGothic', sans-serif; font-size: 14px;"></p>
        </div>
    `;

    document.getElementById('admin-login-btn-map').onclick = async () => {
        const u = document.getElementById('admin-user-map').value;
        const p = document.getElementById('admin-pass-map').value;
        const hash = btoa(u + ":" + p);
        try {
            const res = await fetch(`${API_BASE_URL}/borelog/auth`, { headers: { 'Authorization': 'Basic ' + hash } });
            if (res.ok) {
                window.adminCredentials = hash;
                sessionStorage.setItem('adminCredentials', hash);
                openUpdateMapsLogWindow();
            } else {
                document.getElementById('admin-error-map').innerText = "Invalid credentials.";
            }
        } catch (e) {
            document.getElementById('admin-error-map').innerText = "Network error.";
        }
    };
};

window.openUpdateMapsLogWindow = async () => {
    const rootNode = document.getElementById('borelog-react-root');
    rootNode.innerHTML = `
        <div style="max-width: 800px; margin: 40px auto; background: #0f172a; padding: 20px; border-radius: 12px; box-shadow: 0 10px 25px rgba(0,0,0,0.2);">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; border-bottom: 1px solid #334155; padding-bottom: 12px;">
                <h2 style="margin: 0; color: #f8fafc; font-size: 18px; font-family: 'JetBrains Mono', monospace;">import_local_maps.py Logs</h2>
                <div id="update-status" style="color: #38bdf8; font-size: 14px; font-weight: bold; font-family: 'JetBrains Mono', monospace;">Running...</div>
            </div>
            <pre id="update-logs-container" style="background: #020617; color: #a5b4fc; padding: 16px; border-radius: 8px; font-family: 'JetBrains Mono', monospace; font-size: 13px; height: 400px; overflow-y: auto; white-space: pre-wrap; margin: 0;"></pre>
            <div style="margin-top: 16px; display: flex; justify-content: flex-end;">
                <button id="close-logs-btn" style="padding: 10px 20px; background: #334155; color: white; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: not-allowed; opacity: 0.5; font-family: 'Outfit', sans-serif;">Close</button>
            </div>
        </div>
    `;

    const logsContainer = document.getElementById('update-logs-container');
    const closeBtn = document.getElementById('close-logs-btn');
    const statusText = document.getElementById('update-status');

    closeBtn.onclick = () => {
        if (!closeBtn.disabled) {
            document.getElementById('borelog-modal').classList.add('hidden');
        }
    };
    closeBtn.disabled = true;

    try {
        const response = await fetch(`${API_BASE_URL}/maps/update`, {
            method: 'POST',
            headers: { 'Authorization': 'Basic ' + window.adminCredentials }
        });

        if (!response.ok) {
            logsContainer.textContent += "\\nError: HTTP " + response.status;
            statusText.textContent = "Failed";
            statusText.style.color = "#ef4444";
        } else {
            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                const chunk = decoder.decode(value, { stream: true });
                logsContainer.textContent += chunk;
                logsContainer.scrollTop = logsContainer.scrollHeight;
            }
            statusText.textContent = "Completed";
            statusText.style.color = "#10b981";
        }
    } catch (e) {
        logsContainer.textContent += "\\n\\nNetwork error: " + e.message;
        statusText.textContent = "Error";
        statusText.style.color = "#ef4444";
    }

    closeBtn.disabled = false;
    closeBtn.style.cursor = "pointer";
    closeBtn.style.opacity = "1";
    closeBtn.style.background = "#2563eb";
    closeBtn.onmouseover = () => closeBtn.style.background = "#1d4ed8";
    closeBtn.onmouseout = () => closeBtn.style.background = "#2563eb";
};











window.handleApproveFromMap = async (f_file, event) => {
    const cleanFileName = f_file ? f_file.split('/').pop() : f_file;
    let storedHash = window.adminCredentials;
    if (!storedHash) {
        const pass = prompt("Admin Password required to approve this borelog:");
        if (!pass) return;
        storedHash = btoa("admin:" + pass);
    }

    const approveBtn = event.target;
    const originalText = approveBtn.innerText;
    approveBtn.innerText = "Approving...";
    approveBtn.disabled = true;

    try {
        const authRes = await fetch(`${API_BASE_URL}/borelog/auth`, { headers: { 'Authorization': 'Basic ' + storedHash } });
        if (!authRes.ok) {
            alert("Invalid admin password.");
            approveBtn.innerText = originalText;
            approveBtn.disabled = false;
            return;
        }
        window.adminCredentials = storedHash;

        const res = await fetch(`${API_BASE_URL}/borelog/approve/${cleanFileName}`, {
            method: "POST",
            headers: { 'Authorization': 'Basic ' + storedHash }
        });

        if (res.ok) {
            document.getElementById('borelog-modal').classList.add('hidden');
            window.location.reload();
        } else {
            const e = await res.json();
            alert("Approval failed: " + (e.detail || "Unknown error"));
            approveBtn.innerText = originalText;
            approveBtn.disabled = false;
        }
    } catch (e) {
        alert("Error approving borelog: " + e.message);
        approveBtn.innerText = originalText;
        approveBtn.disabled = false;
    }
};

// ============================================================================
// SEARCH FUNCTIONALITY
// ============================================================================

document.addEventListener("DOMContentLoaded", () => {
    if (typeof window.setupSneakyLogoLogin === "function") {
        window.setupSneakyLogoLogin();
    }
    const searchFloatingBtn = document.getElementById("search-floating-btn");
    const searchModal = document.getElementById("search-modal");
    const searchDrawerToggle = document.getElementById("search-drawer-toggle");
    const searchDrawer = document.getElementById("search-drawer");
    const searchLayerList = document.getElementById("search-layer-list");
    const searchFieldsList = document.getElementById("search-fields-list");
    const searchFieldsCheckboxes = document.getElementById("search-fields-checkboxes");
    const searchInput = document.getElementById("search-input");
    const searchSuggestions = document.getElementById("search-suggestions");
    const searchContainerStyle = document.getElementById("search-container").style

    let activeSearchLayerName = null;

    // Toggle Modal
    if (searchFloatingBtn) {
        searchFloatingBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const willOpen = searchModal.classList.contains("hidden");
            searchModal.classList.toggle("hidden");
            if (willOpen) {
                populateSearchLayers();
                setTimeout(() => { if (searchInput) searchInput.focus(); }, 150);
            } else {
                if (searchSuggestions) searchSuggestions.classList.add("hidden");
            }
        });
    }

    // Close Modal on outside click
    document.addEventListener("click", (e) => {
        if (!searchModal.classList.contains("hidden") && 
            !searchModal.contains(e.target) && 
            !searchFloatingBtn.contains(e.target)) {
            searchModal.classList.add("hidden");
            if (searchSuggestions) searchSuggestions.classList.add("hidden");
        }
    });

    // Toggle Drawer
    if (searchDrawerToggle) {
        searchDrawerToggle.addEventListener("click", () => {
            searchDrawer.classList.toggle("hidden");
            searchDrawerToggle.classList.toggle("expanded");
            searchContainerStyle.borderBottomLeftRadius=
                (searchContainerStyle.borderBottomLeftRadius==="0px") ? searchContainerStyle.borderTopLeftRadius : "0px";
            document.querySelector('.search-modal-content').classList.toggle("drawer-open");
        });
    }

    function populateSearchLayers() {
        searchLayerList.innerHTML = "";
        const loadedLayerNames = Object.keys(loadedLayers);
        let hasSearchableLayers = false;

        loadedLayerNames.forEach((layerName, index) => {
            const config = window.allLayerConfigs.find(c => c.name === layerName);
            if (config && config.search_on && config.search_on.trim() !== "") {
                hasSearchableLayers = true;
                const wrapper = document.createElement("div");
                wrapper.className = "radio-wrapper-27";
                
                const radioId = "search-layer-" + index + "-" + layerName.replace(/[^a-zA-Z0-9_-]/g, "_");
                const radio = document.createElement("input");
                radio.id = radioId;
                radio.type = "radio";
                radio.name = "searchLayer";
                radio.value = layerName;
                if (activeSearchLayerName === layerName) {
                    radio.checked = true;
                }
                radio.addEventListener("change", () => {
                    activeSearchLayerName = layerName;
                    populateSearchFields(config);
                    resetLayerSearch(layerName);
                });

                const label = document.createElement("label");
                label.htmlFor = radioId;
                label.textContent = layerName;

                wrapper.appendChild(radio);
                wrapper.appendChild(label);
                searchLayerList.appendChild(wrapper);
            }
        });

        if (!hasSearchableLayers) {
            searchLayerList.innerHTML = "<p style='font-size: 12px; color: #888;'>No loaded layers have search configured.</p>";
        }
    }

    function parseSearchOn(searchOnStr) {
        if (!searchOnStr || !searchOnStr.trim()) return [];
        const results = [];
        const bracketRegex = /\[\s*([^,\]]+?)\s*(?:,\s*([^\]]+?)\s*)?\]/g;
        let match;
        let hasBrackets = false;
        while ((match = bracketRegex.exec(searchOnStr)) !== null) {
            hasBrackets = true;
            const fieldName = match[1].trim();
            const maskName = match[2] ? match[2].trim() : fieldName;
            if (fieldName) {
                results.push({ field: fieldName, mask: maskName });
            }
        }
        if (!hasBrackets) {
            searchOnStr.split(",").forEach(item => {
                const trimmed = item.trim();
                if (trimmed) {
                    results.push({ field: trimmed, mask: trimmed });
                }
            });
        }
        return results;
    }

    let currentSearchFieldsConfig = [];

    function parseSearchQuery(query) {
        if (!query) return null;
        let trimmed = query.trim();
        let targetFieldMask = null;

        // Check for field-specific prefix, e.g. "Construction Year: 2000..2010" or "spans: >= 5"
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx > 0 && colonIdx < 35) {
            const potentialMask = trimmed.substring(0, colonIdx).trim().toLowerCase();
            const remainder = trimmed.substring(colonIdx + 1).trim();
            if (remainder) {
                targetFieldMask = potentialMask;
                trimmed = remainder;
            }
        }

        // Comparison operator: >=, <=, >, <, =, ==, !=
        const opMatch = trimmed.match(/^([><]=?|==?|!=)\s*([+-]?\d+(?:\.\d+)?)$/);
        if (opMatch) {
            return {
                type: "operator",
                operator: opMatch[1] === "==" ? "=" : opMatch[1],
                value: parseFloat(opMatch[2]),
                targetMask: targetFieldMask,
                raw: query.trim()
            };
        }

        // Range between two numbers with ".." or "to"
        const rangeMatch1 = trimmed.match(/^([+-]?\d+(?:\.\d+)?)\s*(?:\.\.|\s+to\s+)\s*([+-]?\d+(?:\.\d+)?)$/i);
        if (rangeMatch1) {
            const v1 = parseFloat(rangeMatch1[1]);
            const v2 = parseFloat(rangeMatch1[2]);
            return {
                type: "range",
                min: Math.min(v1, v2),
                max: Math.max(v1, v2),
                targetMask: targetFieldMask,
                raw: query.trim()
            };
        }

        // Range with hyphen: "2000 - 2010" or "10-20"
        const rangeMatch2 = trimmed.match(/^([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)$/);
        if (rangeMatch2) {
            const v1 = parseFloat(rangeMatch2[1]);
            const v2 = parseFloat(rangeMatch2[2]);
            return {
                type: "range",
                min: Math.min(v1, v2),
                max: Math.max(v1, v2),
                targetMask: targetFieldMask,
                raw: query.trim()
            };
        }

        // Plain text substring
        return {
            type: "text",
            text: trimmed.toLowerCase(),
            targetMask: targetFieldMask,
            raw: query.trim()
        };
    }

    function inspectFieldStats(geoLayer, fieldsConfig) {
        const stats = {};
        fieldsConfig.forEach(({ field, mask }) => {
            stats[field] = {
                field: field,
                mask: mask || field,
                isNumeric: false,
                min: Infinity,
                max: -Infinity,
                totalCount: 0,
                numCount: 0
            };
        });

        if (!geoLayer) return stats;
        if (!geoLayer.allFeatureLayers) {
            geoLayer.allFeatureLayers = geoLayer.getLayers ? geoLayer.getLayers() : [];
        }

        geoLayer.allFeatureLayers.forEach(layer => {
            const props = layer.feature && layer.feature.properties;
            if (!props) return;
            fieldsConfig.forEach(({ field }) => {
                const val = props[field];
                if (val !== undefined && val !== null && String(val).trim() !== '') {
                    stats[field].totalCount++;
                    const cleanStr = String(val).trim();
                    const num = parseFloat(cleanStr);
                    if (!isNaN(num) && isFinite(num) && /^[+-]?\d+(?:\.\d+)?$/.test(cleanStr)) {
                        stats[field].numCount++;
                        if (num < stats[field].min) stats[field].min = num;
                        if (num > stats[field].max) stats[field].max = num;
                    }
                }
            });
        });

        fieldsConfig.forEach(({ field }) => {
            const s = stats[field];
            if (s.totalCount > 0 && (s.numCount / s.totalCount) >= 0.5 && s.min !== Infinity) {
                s.isNumeric = true;
            }
        });

        return stats;
    }

    function showSearchToast(count, query) {
        let existingToast = document.querySelector(".search-result-toast");
        if (existingToast) existingToast.remove();

        const toast = document.createElement("div");
        toast.className = "search-result-toast";
        if (count > 0) {
            toast.innerHTML = `Found <strong>${count}</strong> feature${count > 1 ? 's' : ''} matching "${query}"`;
        } else {
            toast.style.background = "rgba(185, 28, 28, 0.95)";
            toast.innerHTML = `No features found matching "<em>${query}</em>". Restoring layer.`;
        }
        document.body.appendChild(toast);
        setTimeout(() => {
            toast.style.opacity = "0";
            setTimeout(() => toast.remove(), 350);
        }, 3200);
    }

    function populateSearchFields(config) {
        searchFieldsCheckboxes.innerHTML = "";
        searchFieldsList.classList.remove("hidden");
        currentSearchFieldsConfig = parseSearchOn(config.search_on);

        // Ensure classify_with field is included in search config if defined and not already present
        if (config.classify_with && config.classify_with.toLowerCase() !== 'no' && !currentSearchFieldsConfig.some(f => f.field === config.classify_with)) {
            currentSearchFieldsConfig.unshift({ field: config.classify_with, mask: config.classify_with });
        }
        if (config.tab === "Demands" || config.datatype === "Demands") {
            if (!currentSearchFieldsConfig.some(f => f.field === "field_division")) {
                currentSearchFieldsConfig.unshift({ field: "field_division", mask: "Division" });
            }
            if (!currentSearchFieldsConfig.some(f => f.field === "division")) {
                currentSearchFieldsConfig.unshift({ field: "division", mask: "Division" });
            }
        }
        
        const geoLayer = loadedLayers[activeSearchLayerName];
        const fieldStats = inspectFieldStats(geoLayer, currentSearchFieldsConfig);
        
        currentSearchFieldsConfig.forEach(({ field, mask }) => {
            const stats = fieldStats[field] || {};
            const isNum = stats.isNumeric;

            const itemContainer = document.createElement("div");
            itemContainer.className = "search-field-item-container";

            const row = document.createElement("div");
            row.className = "search-field-row";

            const label = document.createElement("label");
            label.className = "search-field-option";

            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.value = field;
            checkbox.checked = true; // default to checked
            checkbox.dataset.mask = mask;

            label.appendChild(checkbox);
            label.appendChild(document.createTextNode(mask));
            row.appendChild(label);

            // if (isNum && stats.min !== Infinity && stats.max !== -Infinity) {
            //     const boundsBadge = document.createElement("span");
            //     boundsBadge.className = "range-bounds-badge";
            //     boundsBadge.title = `Data range: ${stats.min} to ${stats.max}`;
            //     boundsBadge.textContent = `${stats.min} – ${stats.max}`;
            //     row.appendChild(boundsBadge);
            // }

            itemContainer.appendChild(row);
            searchFieldsCheckboxes.appendChild(itemContainer);
        });
    }

    function getSelectedFields() {
        const checkboxes = searchFieldsCheckboxes.querySelectorAll("input[type='checkbox']:checked");
        return Array.from(checkboxes).map(cb => cb.value);
    }

    let currentHighlightedLayers = [];
    let canvasHaloRafId = null;
    let canvasHaloStartTs = 0;
    let canvasHaloLastFrameTs = 0;

    function stopCanvasHaloPulse() {
        if (canvasHaloRafId !== null) {
            cancelAnimationFrame(canvasHaloRafId);
            canvasHaloRafId = null;
        }
    }

    function startCanvasHaloPulse() {
        stopCanvasHaloPulse();
        const canvasTargets = currentHighlightedLayers.filter(l => !(l.getElement && l.getElement()));
        if (canvasTargets.length === 0) return;

        canvasHaloStartTs = performance.now();
        canvasHaloLastFrameTs = 0;

        const tick = (now) => {
            if (!currentHighlightedLayers || currentHighlightedLayers.length === 0) {
                canvasHaloRafId = null;
                return;
            }
            // Pause redraws while tab is hidden or map is actively dragging; throttle to ~20fps
            if (!document.hidden && !document.body.classList.contains('map-moving') && (now - canvasHaloLastFrameTs) >= 50) {
                canvasHaloLastFrameTs = now;
                // Smooth 5-second ease-in-out pulse matching .poi-halo-pulse (0 -> 1 -> 0)
                const phase = ((now - canvasHaloStartTs) % 5000) / 5000;
                const wave = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);

                const ptWeight = 1.0 + wave * 2.0;        // 1px -> 3px
                const ptOpacity = 0.33 + wave * 0.58;     // 0.33 -> 0.91
                const pathOpacity = 0.95 - wave * 0.50;   // 0.95 -> 0.45

                for (let idx = 0; idx < canvasTargets.length; idx++) {
                    const layer = canvasTargets[idx];
                    if (layer === window.activeFeatureLayer) continue;
                    const isPoint = Boolean(layer.getLatLng && !layer.getBounds);
                    if (isPoint) {
                        layer.setStyle({
                            color: '#dc143c',
                            weight: ptWeight,
                            opacity: ptOpacity
                        });
                    } else {
                        const baseW = (layer._searchOriginalStyle && typeof layer._searchOriginalStyle.weight === 'number')
                            ? layer._searchOriginalStyle.weight
                            : 1.5;
                        layer.setStyle({
                            color: '#dc143c',
                            weight: Math.max(baseW * 2, 2.5),
                            opacity: pathOpacity
                        });
                    }
                }
            }
            canvasHaloRafId = requestAnimationFrame(tick);
        };
        canvasHaloRafId = requestAnimationFrame(tick);
    }

    function clearSearchHighlights(targetGeoLayer) {
        stopCanvasHaloPulse();
        if (currentHighlightedLayers.length > 0) {
            currentHighlightedLayers.forEach(layer => {
                delete layer._searchHighlighted;
                if (layer._searchOriginalStyle) {
                    layer.setStyle(layer._searchOriginalStyle);
                    delete layer._searchOriginalStyle;
                }
                const el = layer.getElement ? layer.getElement() : null;
                if (el) {
                    el.classList.remove('poi-halo-pulse');
                    el.classList.remove('poi-path-halo-pulse');
                }
            });
            currentHighlightedLayers = [];
        }
    }

    function applySearchHighlights(matchedLayers, geoLayer) {
        clearSearchHighlights(geoLayer);
        if (!matchedLayers || matchedLayers.length === 0) return;

        currentHighlightedLayers = matchedLayers;

        matchedLayers.forEach(layer => {
            layer._searchHighlighted = true;
            // Save original styles once
            if (!layer._searchOriginalStyle && layer.options) {
                layer._searchOriginalStyle = {
                    color: layer.options.color,
                    weight: layer.options.weight,
                    fillColor: layer.options.fillColor,
                    fillOpacity: layer.options.fillOpacity,
                    opacity: layer.options.opacity,
                    radius: layer.options.radius
                };
            }

            const isPoint = Boolean(layer.getLatLng && !layer.getBounds);
            const className = isPoint ? 'poi-halo-pulse' : 'poi-path-halo-pulse';

            if (isPoint) {
                // Point feature (CircleMarker): elevate stroke to crimson and twice standard width
                const origWeight = (layer.options && typeof layer.options.weight === 'number') ? layer.options.weight : 0.5;
                const haloWeight = Math.max(origWeight * 2, 2.0);
                layer.setStyle({
                    color: '#dc143c',
                    weight: haloWeight
                });
            } else if (layer.getBounds && layer.getBounds().isValid()) {
                // Line or Polygon feature: elevate stroke to twice feature stroke
                const origWeight = (layer.options && typeof layer.options.weight === 'number') ? layer.options.weight : 1.5;
                const haloWeight = Math.max(origWeight * 2, 2.5);
                layer.setStyle({
                    color: '#dc143c',
                    weight: haloWeight,
                    opacity: 0.95
                });
            }

            // Target the POI element directly if SVG; Canvas features pulse via startCanvasHaloPulse()
            const el = layer.getElement ? layer.getElement() : null;
            if (el) {
                el.classList.add(className);
            }
        });

        startCanvasHaloPulse();
    }

    // Keep POI halo classes synced across zoom events (for any SVG layers)
    map.on('zoomend', () => {
        if (currentHighlightedLayers && currentHighlightedLayers.length > 0) {
            currentHighlightedLayers.forEach(layer => {
                const isPoint = Boolean(layer.getLatLng && !layer.getBounds);
                const className = isPoint ? 'poi-halo-pulse' : 'poi-path-halo-pulse';
                const el = layer.getElement ? layer.getElement() : null;
                if (el && !el.classList.contains(className)) {
                    el.classList.add(className);
                }
            });
        }
    });

    function resetLayerSearch(layerName) {
        document.querySelectorAll(".active-legend-filter").forEach(el => el.classList.remove("active-legend-filter"));
        const geoLayer = loadedLayers[layerName];
        clearSearchHighlights(geoLayer);
        if (!geoLayer) return;
        if (geoLayer.allFeatureLayers) {
            geoLayer.clearLayers();
            geoLayer.allFeatureLayers.forEach(l => {
                delete l._searchHighlighted;
                if (l._searchOriginalStyle) {
                    l.setStyle(l._searchOriginalStyle);
                    delete l._searchOriginalStyle;
                }
                const el = l.getElement ? l.getElement() : null;
                if (el) {
                    el.classList.remove('poi-halo-pulse');
                    el.classList.remove('poi-path-halo-pulse');
                }
                geoLayer.addLayer(l);
            });
            if (geoLayer._isSharedVectorCanvas) reorderVectorCanvasLayers();
        }
        searchInput.value = "";
        const resetBtn = document.getElementById("search-reset-btn");
        if (resetBtn) resetBtn.classList.add("hidden");
    }

    const searchResetBtn = document.getElementById("search-reset-btn");
    if (searchResetBtn) {
        searchResetBtn.addEventListener("click", () => {
            searchInput.value = "";
            searchResetBtn.classList.add("hidden");
            if (searchSuggestions) searchSuggestions.classList.add("hidden");
            if (activeSearchLayerName) {
                resetLayerSearch(activeSearchLayerName);
            }
            searchInput.focus();
        });
    }

    // Handle typing and suggestions
    if (searchInput) {
        searchInput.addEventListener("input", (e) => {
            const rawVal = e.target.value.trim();
            if (searchResetBtn) {
                if (rawVal) searchResetBtn.classList.remove("hidden");
                else searchResetBtn.classList.add("hidden");
            }
            
            if (!rawVal || !activeSearchLayerName) {
                searchSuggestions.classList.add("hidden");
                if (activeSearchLayerName) resetLayerSearch(activeSearchLayerName);
                return;
            }

            const selectedFields = getSelectedFields();
            if (selectedFields.length === 0) return;

            const geoLayer = loadedLayers[activeSearchLayerName];
            if (!geoLayer) return;

            if (!geoLayer.allFeatureLayers) {
                geoLayer.allFeatureLayers = geoLayer.getLayers ? geoLayer.getLayers() : [];
            }

            const fieldMaskMap = {};
            currentSearchFieldsConfig.forEach(item => {
                fieldMaskMap[item.field] = item.mask;
            });

            const parsed = parseSearchQuery(rawVal);
            
            if (parsed.type === "range" || parsed.type === "operator") {
                const rangeSuggestions = [];
                selectedFields.forEach(field => {
                    const mask = fieldMaskMap[field] || field;
                    if (parsed.targetMask && mask.toLowerCase() !== parsed.targetMask && field.toLowerCase() !== parsed.targetMask) {
                        return;
                    }
                    let count = 0;
                    geoLayer.allFeatureLayers.forEach(layer => {
                        const props = layer.feature && layer.feature.properties;
                        if (!props) return;
                        const val = props[field];
                        if (val !== undefined && val !== null && String(val).trim() !== "") {
                            const num = parseFloat(val);
                            if (!isNaN(num) && isFinite(num)) {
                                if (parsed.type === "range") {
                                    if (num >= parsed.min && num <= parsed.max) count++;
                                } else if (parsed.type === "operator") {
                                    if (parsed.operator === ">=" && num >= parsed.value) count++;
                                    else if (parsed.operator === "<=" && num <= parsed.value) count++;
                                    else if (parsed.operator === ">" && num > parsed.value) count++;
                                    else if (parsed.operator === "<" && num < parsed.value) count++;
                                    else if (parsed.operator === "=" && num === parsed.value) count++;
                                    else if (parsed.operator === "!=" && num !== parsed.value) count++;
                                }
                            }
                        }
                    });
                    if (count > 0) {
                        rangeSuggestions.push({
                            isRange: true,
                            mask: mask,
                            field: field,
                            count: count,
                            query: rawVal,
                            displayText: `${mask}: ${count} feature${count > 1 ? 's' : ''} in range (${parsed.type === 'range' ? `${parsed.min} to ${parsed.max}` : `${parsed.operator} ${parsed.value}`})`
                        });
                    }
                });
                
                renderSuggestions(rangeSuggestions);
                return;
            }

            // Standard text suggestions
            const query = rawVal.toLowerCase();
            const suggestions = new Set();
            geoLayer.allFeatureLayers.forEach(layer => {
                const props = layer.feature && layer.feature.properties;
                if (!props) return;
                selectedFields.forEach(field => {
                    const val = props[field];
                    if (val !== undefined && val !== null) {
                        const strVal = String(val);
                        if (strVal.toLowerCase().includes(query)) {
                            const mask = fieldMaskMap[field] || field;
                            suggestions.add(`${mask}:::${strVal}`);
                        }
                    }
                });
            });

            renderSuggestions(Array.from(suggestions).slice(0, 10));
        });

        searchInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                searchSuggestions.classList.add("hidden");
                executeSearch(searchInput.value);
            }
        });
    }

    function renderSuggestions(suggestionsList) {
        if (!suggestionsList || suggestionsList.length === 0) {
            searchSuggestions.classList.add("hidden");
            return;
        }

        searchSuggestions.innerHTML = "";
        suggestionsList.forEach(item => {
            const div = document.createElement("div");
            div.className = "suggestion-item";

            if (typeof item === "object" && item.isRange) {
                div.classList.add("range-suggestion");
                div.innerHTML = `<span class="field-icon"></span>${item.displayText}`;
                div.addEventListener("click", () => {
                    searchInput.value = item.query;
                    if (searchResetBtn) searchResetBtn.classList.remove("hidden");
                    searchSuggestions.classList.add("hidden");
                    executeSearch(item.query);
                });
            } else {
                const parts = item.split(":::");
                const maskPart = parts[0];
                const valPart = parts.slice(1).join(":::");
                div.innerHTML = `<span class="field-name">${maskPart}:</span>${valPart}`;
                div.addEventListener("click", () => {
                    searchInput.value = valPart;
                    if (searchResetBtn) searchResetBtn.classList.remove("hidden");
                    searchSuggestions.classList.add("hidden");
                    executeSearch(valPart);
                });
            }
            searchSuggestions.appendChild(div);
        });
        searchSuggestions.classList.remove("hidden");
    }

    function executeSearch(query) {
        if (!query) return;
        const parsed = parseSearchQuery(query);
        if (!parsed || !activeSearchLayerName) return;

        const geoLayer = loadedLayers[activeSearchLayerName];
        if (!geoLayer) return;
        if (!geoLayer.allFeatureLayers && typeof geoLayer.getLayers === 'function') {
            geoLayer.allFeatureLayers = geoLayer.getLayers();
        }
        if (!geoLayer.allFeatureLayers) return;

        const selectedFields = getSelectedFields();
        if (selectedFields.length === 0) return;

        const fieldMaskMap = {};
        currentSearchFieldsConfig.forEach(item => {
            fieldMaskMap[item.field] = item.mask;
        });

        let matchCount = 0;
        clearSearchHighlights(geoLayer);
        geoLayer.clearLayers();

        const matchedFeatureLayers = [];

        geoLayer.allFeatureLayers.forEach(layer => {
            let isMatch = false;
            const props = layer.feature && layer.feature.properties;
            if (!props) return;

            for (let i = 0; i < selectedFields.length; i++) {
                const field = selectedFields[i];
                const mask = fieldMaskMap[field] || field;

                // If a targeted prefix was supplied (e.g. "Construction Year: ..."), only test that field
                if (parsed.targetMask && mask.toLowerCase() !== parsed.targetMask && field.toLowerCase() !== parsed.targetMask) {
                    continue;
                }

                const val = props[field];
                if (val === undefined || val === null || String(val).trim() === "") continue;

                if (parsed.type === "range" || parsed.type === "operator") {
                    const num = parseFloat(String(val).trim());
                    if (!isNaN(num) && isFinite(num)) {
                        if (parsed.type === "range") {
                            if (num >= parsed.min && num <= parsed.max) {
                                isMatch = true;
                                break;
                            }
                        } else if (parsed.type === "operator") {
                            if (parsed.operator === ">=" && num >= parsed.value) { isMatch = true; break; }
                            else if (parsed.operator === "<=" && num <= parsed.value) { isMatch = true; break; }
                            else if (parsed.operator === ">" && num > parsed.value) { isMatch = true; break; }
                            else if (parsed.operator === "<" && num < parsed.value) { isMatch = true; break; }
                            else if (parsed.operator === "=" && num === parsed.value) { isMatch = true; break; }
                            else if (parsed.operator === "!=" && num !== parsed.value) { isMatch = true; break; }
                        }
                    }
                } else if (parsed.type === "text") {
                    if (String(val).toLowerCase().includes(parsed.text)) {
                        isMatch = true;
                        break;
                    }
                }
            }

            if (isMatch) {
                geoLayer.addLayer(layer);
                matchedFeatureLayers.push(layer);
                matchCount++;
            }
        });

        showSearchToast(matchCount, query);

        if (matchCount === 0) {
            // Restore all features on zero matches
            resetLayerSearch(activeSearchLayerName);
        } else {
            if (geoLayer._isSharedVectorCanvas) reorderVectorCanvasLayers();
            applySearchHighlights(matchedFeatureLayers, geoLayer);
            try {
                if (geoLayer.getBounds && geoLayer.getBounds().isValid()) {
                    map.flyToBounds(geoLayer.getBounds(), { maxZoom: 14, duration: 1.2 });
                }
            } catch(e) {}
        }
    }

    window.resetLayerSearch = resetLayerSearch;

    window.executeLegendSearch = function(layerName, categoryText, itemEl) {
        const geoLayer = loadedLayers[layerName];
        if (!geoLayer) {
            console.warn(`Layer "${layerName}" is not currently loaded on the map.`);
            return;
        }

        if (!geoLayer.allFeatureLayers && typeof geoLayer.getLayers === 'function') {
            geoLayer.allFeatureLayers = geoLayer.getLayers();
        }

        // Toggle behavior: If clicking the currently active legend filter, deactivate and reset
        if (itemEl && itemEl.classList.contains("active-legend-filter")) {
            itemEl.classList.remove("active-legend-filter");
            resetLayerSearch(layerName);
            if (searchInput) searchInput.value = "";
            if (searchResetBtn) searchResetBtn.classList.add("hidden");
            return;
        }

        // Deactivate any previous active legend filter across panels
        document.querySelectorAll(".active-legend-filter").forEach(el => el.classList.remove("active-legend-filter"));
        if (itemEl) itemEl.classList.add("active-legend-filter");

        // Set active search layer
        activeSearchLayerName = layerName;

        // Ensure the search modal layer list has this layer selected
        const config = (window.allLayerConfigs || []).find(c => c.name === layerName);
        populateSearchLayers();
        const radio = searchLayerList ? searchLayerList.querySelector(`input[name="searchLayer"][value="${CSS.escape(layerName)}"]`) : null;
        if (radio) radio.checked = true;

        if (config) {
            populateSearchFields(config);
        }

        if (searchInput) {
            searchInput.value = categoryText;
        }
        if (searchResetBtn) {
            searchResetBtn.classList.remove("hidden");
        }

        executeSearch(categoryText);
    };
});
