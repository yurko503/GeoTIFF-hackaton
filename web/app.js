/* global Cesium */

import { loadLocalGeoTiff } from "./geotiff-loader.js";

const KIND_LABELS = {
  thermal: "Тепловой",
  elevation: "Рельеф (DEM)",
  rgba: "RGBA",
  rgb: "RGB",
  grayscale: "Оттенки серого",
  multispectral: "Мультиспектр",
  unknown: "Другой",
};

Cesium.Ion.defaultAccessToken = "";

const viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayerPicker: false,
  geocoder: false,
  animation: false,
  timeline: false,
  navigationHelpButton: false,
  fullscreenButton: false,
  infoBox: false,
  selectionIndicator: false,
  homeButton: false,
  sceneModePicker: true,
  baseLayer: createBaseLayer("osm"),
});

viewer.scene.globe.depthTestAgainstTerrain = false;
viewer.camera.percentageChanged = 0.05;

const state = {
  basemapLayer: viewer.imageryLayers.get(0),
  catalog: [],
  localLayers: [],
  activeId: null,
  activeImageryLayer: null,
  activeManifest: null,
  footprintEntity: null,
  opacity: 1,
  showFootprint: true,
  metrics: {
    activatedAt: null,
    ttftMs: null,
    seenTiles: new Set(),
    measuredUrls: new Set(),
    bytesLoaded: 0,
  },
};

const dom = {
  sidebar: document.getElementById("sidebar"),
  resetSizeBtn: document.getElementById("resetSizeBtn"),
  toggleSidebarBtn: document.getElementById("toggleSidebarBtn"),
  resizeRight: document.getElementById("resizeRight"),
  resizeBottom: document.getElementById("resizeBottom"),
  resizeCorner: document.getElementById("resizeCorner"),
  basemapButtons: Array.from(document.querySelectorAll("[data-basemap]")),
  uploadDropzone: document.getElementById("uploadDropzone"),
  geoTiffFileInput: document.getElementById("geoTiffFileInput"),
  pickGeoTiffBtn: document.getElementById("pickGeoTiffBtn"),
  uploadKindSelect: document.getElementById("uploadKindSelect"),
  uploadStatus: document.getElementById("uploadStatus"),
  localLayerList: document.getElementById("localLayerList"),
  refreshCatalogBtn: document.getElementById("refreshCatalogBtn"),
  catalogStatus: document.getElementById("catalogStatus"),
  layerList: document.getElementById("layerList"),
  activeLayerBadge: document.getElementById("activeLayerBadge"),
  opacitySlider: document.getElementById("opacitySlider"),
  opacityValue: document.getElementById("opacityValue"),
  footprintToggle: document.getElementById("footprintToggle"),
  flyToActiveBtn: document.getElementById("flyToActiveBtn"),
  hideActiveBtn: document.getElementById("hideActiveBtn"),
  layerHint: document.getElementById("layerHint"),
  resetMetricsBtn: document.getElementById("resetMetricsBtn"),
  metricFirstLabel: document.getElementById("metricFirstLabel"),
  metricCountLabel: document.getElementById("metricCountLabel"),
  metricTtft: document.getElementById("metricTtft"),
  metricTiles: document.getElementById("metricTiles"),
  metricBytes: document.getElementById("metricBytes"),
  metricQueue: document.getElementById("metricQueue"),
  hudCoords: document.getElementById("hudCoords"),
  hudAltitude: document.getElementById("hudAltitude"),
  hudZoom: document.getElementById("hudZoom"),
};

/** Create one of the Ion-free base layers for the globe. */
function createBaseLayer(kind) {
  let provider;
  if (kind === "satellite") {
    provider = new Cesium.UrlTemplateImageryProvider({
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      maximumLevel: 19,
      credit: "Esri World Imagery",
    });
  } else if (kind === "grid") {
    provider = new Cesium.GridImageryProvider({
      cells: 8,
      color: Cesium.Color.fromCssColorString("#14b8a6").withAlpha(0.35),
      glowColor: Cesium.Color.fromCssColorString("#0d9488").withAlpha(0.15),
      backgroundColor: Cesium.Color.fromCssColorString("#f0fdfa"),
    });
  } else {
    provider = new Cesium.OpenStreetMapImageryProvider({
      url: "https://tile.openstreetmap.org/",
    });
  }
  return new Cesium.ImageryLayer(provider);
}

/** Switch the bottom basemap without removing the active GeoTIFF overlay. */
function switchBasemap(kind) {
  const newBase = createBaseLayer(kind);
  if (state.basemapLayer) {
    viewer.imageryLayers.remove(state.basemapLayer, true);
  }
  viewer.imageryLayers.add(newBase, 0);
  state.basemapLayer = newBase;

  for (const btn of dom.basemapButtons) {
    btn.classList.toggle("active", btn.dataset.basemap === kind);
  }
}

/** Validate manifest fields expected from tiles/<id>/layer.json. */
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Некорректный формат layer.json");
  }
  const { west, south, east, north, minZoom, maxZoom } = manifest;
  const nums = [west, south, east, north];
  if (!nums.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new Error("В layer.json отсутствуют числовые границы west/south/east/north");
  }
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom < minZoom) {
    throw new Error("В layer.json некорректные уровни minZoom/maxZoom");
  }
  return manifest;
}

/** Build a Cesium imagery provider for a published tiles/<id>/layer.json entry. */
function createTileProvider(layerUrl, manifest) {
  const rectangle = Cesium.Rectangle.fromDegrees(
    manifest.west,
    manifest.south,
    manifest.east,
    manifest.north
  );
  const baseDir = new URL(".", new URL(layerUrl, window.location.href));
  const templateUrl = `${baseDir.href}{z}/{x}/{y}.png`;

  return new Cesium.UrlTemplateImageryProvider({
    url: templateUrl,
    tilingScheme: new Cesium.WebMercatorTilingScheme(),
    rectangle,
    minimumLevel: manifest.minZoom,
    maximumLevel: manifest.maxZoom,
    tileWidth: 256,
    tileHeight: 256,
  });
}

/** Wrap provider.requestImage to measure TTFT, loaded tile count, and transfer size. */
function instrumentProvider(provider, baseDirHref) {
  const origRequestImage = provider.requestImage.bind(provider);

  provider.requestImage = function trackedRequestImage(x, y, level, request) {
    const promise = origRequestImage(x, y, level, request);
    if (!promise) {
      return promise;
    }

    const tileKey = `${level}/${x}/${y}`;
    return promise.then((image) => {
      if (state.metrics.ttftMs === null && state.metrics.activatedAt !== null) {
        state.metrics.ttftMs = Math.max(
          1,
          Math.round(performance.now() - state.metrics.activatedAt)
        );
      }
      if (!state.metrics.seenTiles.has(tileKey)) {
        state.metrics.seenTiles.add(tileKey);
      }

      if (baseDirHref) {
        const resolvedUrl = `${baseDirHref}${level}/${x}/${y}.png`;
        setTimeout(() => {
          if (state.metrics.measuredUrls.has(resolvedUrl)) {
            return;
          }
          const entries = performance.getEntriesByName(resolvedUrl, "resource");
          const latest = entries[entries.length - 1];
          if (latest) {
            state.metrics.measuredUrls.add(resolvedUrl);
            const size = latest.transferSize || latest.encodedBodySize || 0;
            state.metrics.bytesLoaded += size;
            renderMetrics();
          }
        }, 0);
      }

      renderMetrics();
      return image;
    });
  };

  return provider;
}

function resetMetrics(keepStartTime = false) {
  performance.clearResourceTimings?.();
  state.metrics.activatedAt = keepStartTime ? performance.now() : null;
  state.metrics.ttftMs = null;
  state.metrics.seenTiles.clear();
  state.metrics.measuredUrls.clear();
  state.metrics.bytesLoaded = 0;
  renderMetrics();
}

function formatBytes(bytes) {
  if (!bytes) {
    return "0 КБ";
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} КБ`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

function renderMetrics() {
  const isLocal = Boolean(state.activeEntry?.isLocal);
  dom.metricFirstLabel.textContent = isLocal ? "Подготовка превью" : "Первый тайл";
  dom.metricCountLabel.textContent = isLocal ? "Превью (кадров)" : "Тайлов загружено";
  dom.metricTtft.textContent =
    state.metrics.ttftMs === null ? "—" : `${state.metrics.ttftMs} мс`;
  dom.metricTiles.textContent = String(state.metrics.seenTiles.size);
  dom.metricBytes.textContent = formatBytes(state.metrics.bytesLoaded);
}

function clearActiveLayer() {
  if (state.activeImageryLayer) {
    viewer.imageryLayers.remove(state.activeImageryLayer, true);
    state.activeImageryLayer = null;
  }
  if (state.footprintEntity) {
    viewer.entities.remove(state.footprintEntity);
    state.footprintEntity = null;
  }
  state.activeId = null;
  state.activeManifest = null;
  state.activeEntry = null;
  updateActiveControls(null);
  renderLocalLayers();
  renderCatalog();
}

function drawFootprint(manifest, title) {
  if (state.footprintEntity) {
    viewer.entities.remove(state.footprintEntity);
    state.footprintEntity = null;
  }
  const rectangle = Cesium.Rectangle.fromDegrees(
    manifest.west,
    manifest.south,
    manifest.east,
    manifest.north
  );
  state.footprintEntity = viewer.entities.add({
    name: title,
    show: state.showFootprint,
    rectangle: {
      coordinates: rectangle,
      material: Cesium.Color.fromCssColorString("#14b8a6").withAlpha(0.08),
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString("#0d9488"),
      outlineWidth: 2,
      height: 0,
    },
  });
}

function flyToManifest(manifest) {
  const rectangle = Cesium.Rectangle.fromDegrees(
    manifest.west,
    manifest.south,
    manifest.east,
    manifest.north
  );
  viewer.camera.flyTo({
    destination: rectangle,
    duration: 1.2,
  });
}

/** Activate a local GeoTIFF, the built-in test layer, or a real catalog layer and optionally fly to it. */
async function activateLayer(entry, shouldFly = true) {
  clearActiveLayer();
  resetMetrics(true);

  try {
    let manifest;
    let provider;

    if (entry.isLocal) {
      manifest = entry.manifest;
      const rectangle = Cesium.Rectangle.fromDegrees(
        manifest.west,
        manifest.south,
        manifest.east,
        manifest.north
      );
      provider = await Cesium.SingleTileImageryProvider.fromUrl(entry.dataUrl, {
        rectangle,
      });
      state.activeEntry = entry;
      state.metrics.ttftMs = entry.prepMs;
      state.metrics.seenTiles.add("local-geotiff");
      renderMetrics();
    } else {
      const response = await fetch(`./${entry.layerUrl}`, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Не удалось загрузить ${entry.layerUrl} (${response.status})`);
      }
      manifest = validateManifest(await response.json());
      const baseDirHref = new URL(".", new URL(entry.layerUrl, window.location.href)).href;
      provider = instrumentProvider(createTileProvider(entry.layerUrl, manifest), baseDirHref);
    }

    const imageryLayer = viewer.imageryLayers.addImageryProvider(provider);
    imageryLayer.alpha = state.opacity;

    state.activeId = entry.id;
    state.activeImageryLayer = imageryLayer;
    state.activeManifest = manifest;
    state.activeEntry = entry;

    drawFootprint(manifest, entry.title);
    updateActiveControls(entry, manifest);
    renderLocalLayers();
    renderCatalog();

    if (shouldFly) {
      flyToManifest(manifest);
    }
  } catch (error) {
    showStatusBanner(error.message || "Ошибка при загрузке слоя", "warning");
    updateActiveControls(null);
  }
}

function updateActiveControls(entry, manifest = null) {
  const isActive = Boolean(entry && manifest);
  dom.opacitySlider.disabled = !isActive;
  dom.flyToActiveBtn.disabled = !isActive;
  dom.hideActiveBtn.disabled = !isActive;

  if (!isActive) {
    dom.activeLayerBadge.textContent = "не выбран";
    dom.activeLayerBadge.className = "badge badge-muted";
    dom.layerHint.textContent =
      "Выберите готовый слой из каталога или загрузите свой GeoTIFF.";
    return;
  }

  dom.activeLayerBadge.textContent = entry.title;
  dom.activeLayerBadge.className = `badge badge-${entry.kind || "unknown"}`;

  updateZoomHint();
}

function showStatusBanner(message, tone = "warning") {
  if (!message) {
    dom.catalogStatus.className = "status-banner hidden";
    dom.catalogStatus.textContent = "";
    return;
  }
  dom.catalogStatus.textContent = message;
  dom.catalogStatus.className = `status-banner ${tone === "info" ? "info" : ""}`.trim();
}

function renderCatalog() {
  dom.layerList.innerHTML = "";

  if (state.catalog.length === 0) {
    return;
  }

  const sorted = [...state.catalog].sort((a, b) => {
    const aReady = Boolean(a.layerUrl);
    const bReady = Boolean(b.layerUrl);
    if (aReady !== bReady) {
      return aReady ? -1 : 1;
    }
    return 0;
  });

  for (const entry of sorted) {
    const isReady = Boolean(entry.layerUrl);
    const isActive = state.activeId === entry.id;

    const li = document.createElement("li");
    li.className = `layer-card ${isReady ? "" : "pending"} ${isActive ? "active" : ""}`.trim();

    const kindLabel = KIND_LABELS[entry.kind] || entry.kind || "Слой";
    const statusText = isReady ? "Готов" : "Ожидает тайлы";
    const statusClass = isReady ? "badge-ready" : "badge-pending";

    li.innerHTML = `
      <div class="layer-card-top">
        <div>
          <div class="layer-title"></div>
          <div class="layer-meta">
            <span class="badge badge-${entry.kind || "unknown"}"></span>
            <span class="badge ${statusClass}">${statusText}</span>
          </div>
        </div>
      </div>
      <div class="layer-actions">
        <button type="button" class="primary-btn toggle-btn" ${isReady ? "" : "disabled"}>
          ${isActive ? "Скрыть" : "Показать"}
        </button>
        <button type="button" class="secondary-btn fly-btn" ${isReady ? "" : "disabled"}>
          К снимку
        </button>
      </div>
    `;

    li.querySelector(".layer-title").textContent = entry.title;
    li.querySelector(`.badge-${entry.kind || "unknown"}`).textContent = kindLabel;

    const toggleBtn = li.querySelector(".toggle-btn");
    const flyBtn = li.querySelector(".fly-btn");

    toggleBtn.addEventListener("click", () => {
      if (state.activeId === entry.id) {
        clearActiveLayer();
      } else {
        activateLayer(entry, true);
      }
    });

    flyBtn.addEventListener("click", () => {
      if (state.activeId === entry.id && state.activeManifest) {
        flyToManifest(state.activeManifest);
      } else {
        activateLayer(entry, true);
      }
    });

    dom.layerList.appendChild(li);
  }
}

async function loadCatalog() {
  showStatusBanner("");
  try {
    const response = await fetch("./catalog.json", { cache: "no-store" });
    if (response.status === 404) {
      state.catalog = [];
      renderCatalog();
      showStatusBanner(
        "Файл catalog.json не найден. Вы можете загрузить свой GeoTIFF выше.",
        "info"
      );
      return;
    }
    if (!response.ok) {
      throw new Error(`Ошибка чтения catalog.json (${response.status})`);
    }

    const data = await response.json();
    if (!Array.isArray(data)) {
      throw new Error("catalog.json должен содержать JSON-массив слоёв");
    }

    state.catalog = data;
    renderCatalog();

    const readyLayers = data.filter((item) => Boolean(item.layerUrl));
    if (readyLayers.length === 0) {
      showStatusBanner(
        `В каталоге ${data.length} снимков, но тайлы пока не опубликованы (layerUrl: null).`,
        "info"
      );
    } else {
      showStatusBanner(
        `Загружен каталог: ${data.length} снимков, готово к показу: ${readyLayers.length}.`,
        "info"
      );
    }
  } catch (error) {
    state.catalog = [];
    renderCatalog();
    showStatusBanner(error.message || "Не удалось загрузить catalog.json", "warning");
  }
}

function estimateZoomFromHeight(heightMeters) {
  if (!Number.isFinite(heightMeters) || heightMeters <= 0) {
    return 0;
  }
  const zoom = Math.log2(591657550.5 / Math.max(heightMeters, 1)) - 2;
  return Math.max(0, Math.min(22, Math.round(zoom)));
}

function updateCameraHud() {
  const cartographic = viewer.camera.positionCartographic;
  if (!cartographic) {
    return;
  }
  const height = cartographic.height;
  const approxZoom = estimateZoomFromHeight(height);
  dom.hudAltitude.textContent =
    height >= 1000 ? `${(height / 1000).toFixed(2)} км` : `${Math.round(height)} м`;
  dom.hudZoom.textContent = String(approxZoom);
  updateZoomHint(approxZoom);
}

function updateZoomHint(approxZoom = estimateZoomFromHeight(viewer.camera.positionCartographic?.height)) {
  if (!state.activeManifest) {
    return;
  }
  if (state.activeEntry?.isLocal) {
    const e = state.activeEntry;
    dom.layerHint.textContent =
      `Локальный GeoTIFF (${e.origSize}, ${e.bands} кан., ${e.crsLabel}), подготовка: ${e.prepMs} мс.`;
    return;
  }
  const { minZoom, maxZoom } = state.activeManifest;
  if (approxZoom < minZoom) {
    dom.layerHint.textContent =
      `Тайлы слоя доступны с зума ${minZoom} по ${maxZoom}. Сейчас зум ≈ ${approxZoom} — приблизьте камеру.`;
  } else {
    dom.layerHint.textContent =
      `Уровни тайлов: ${minZoom}–${maxZoom}. Можно менять прозрачность для сравнения с подложкой.`;
  }
}

function showUploadStatus(message, tone = "info") {
  if (!message) {
    dom.uploadStatus.className = "status-banner hidden";
    dom.uploadStatus.textContent = "";
    return;
  }
  dom.uploadStatus.textContent = message;
  dom.uploadStatus.className = `status-banner ${tone}`.trim();
}

function renderLocalLayers() {
  dom.localLayerList.innerHTML = "";
  for (const entry of state.localLayers) {
    const isActive = state.activeId === entry.id;
    const li = document.createElement("li");
    li.className = `layer-card ${isActive ? "active" : ""}`.trim();
    const kindLabel = KIND_LABELS[entry.kind] || entry.kind;

    li.innerHTML = `
      <div class="layer-card-top">
        <div>
          <div class="layer-title"></div>
          <div class="layer-meta">
            <span class="badge badge-${entry.kind}"></span>
            <span>${entry.origSize}</span>
            <span>${entry.crsLabel}</span>
          </div>
        </div>
        <button type="button" class="ghost-btn remove-btn" title="Удалить слой">✕</button>
      </div>
      <div class="layer-actions">
        <button type="button" class="primary-btn toggle-btn">
          ${isActive ? "Скрыть" : "Показать"}
        </button>
        <button type="button" class="secondary-btn fly-btn">К снимку</button>
      </div>
    `;

    li.querySelector(".layer-title").textContent = entry.title;
    li.querySelector(`.badge-${entry.kind}`).textContent = kindLabel;

    li.querySelector(".toggle-btn").addEventListener("click", () => {
      if (state.activeId === entry.id) {
        clearActiveLayer();
      } else {
        activateLayer(entry, true);
      }
    });

    li.querySelector(".fly-btn").addEventListener("click", () => {
      if (state.activeId === entry.id && state.activeManifest) {
        flyToManifest(state.activeManifest);
      } else {
        activateLayer(entry, true);
      }
    });

    li.querySelector(".remove-btn").addEventListener("click", () => {
      state.localLayers = state.localLayers.filter((item) => item.id !== entry.id);
      if (state.activeId === entry.id) {
        clearActiveLayer();
      } else {
        renderLocalLayers();
      }
    });

    dom.localLayerList.appendChild(li);
  }
}

async function handleGeoTiffFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) {
    return;
  }
  const file = files[0];
  const kindOverride = dom.uploadKindSelect.value;

  showUploadStatus(`Читаю и перепроецирую «${file.name}»...`, "info");
  dom.pickGeoTiffBtn.disabled = true;

  try {
    const entry = await loadLocalGeoTiff(file, kindOverride);
    state.localLayers.unshift(entry);
    renderLocalLayers();
    showUploadStatus(
      `Загружен «${entry.title}» (тип: ${entry.kind}, ${entry.origSize}, ${entry.crsLabel}) за ${entry.prepMs} мс.`,
      "info"
    );
    await activateLayer(entry, true);
  } catch (error) {
    showUploadStatus(error.message || "Не удалось загрузить GeoTIFF.", "error");
  } finally {
    dom.pickGeoTiffBtn.disabled = false;
    dom.geoTiffFileInput.value = "";
  }
}

function setupSidebarResize() {
  const resetSize = () => {
    dom.sidebar.style.width = "";
    dom.sidebar.style.height = "";
  };

  dom.resetSizeBtn.addEventListener("click", resetSize);
  dom.resizeCorner.addEventListener("dblclick", resetSize);

  const attachHandle = (handle, mode) => {
    handle.addEventListener("pointerdown", (startEvent) => {
      if (dom.sidebar.classList.contains("collapsed")) {
        return;
      }
      startEvent.preventDefault();
      dom.sidebar.classList.add("resizing");

      const rect = dom.sidebar.getBoundingClientRect();
      const startX = startEvent.clientX;
      const startY = startEvent.clientY;
      const startW = rect.width;
      const startH = rect.height;

      const onMove = (moveEvent) => {
        if (mode === "x" || mode === "both") {
          const maxW = Math.max(280, window.innerWidth - 32);
          const nextW = Math.min(maxW, Math.max(280, startW + (moveEvent.clientX - startX)));
          dom.sidebar.style.width = `${Math.round(nextW)}px`;
        }
        if (mode === "y" || mode === "both") {
          const maxH = Math.max(220, window.innerHeight - 68);
          const nextH = Math.min(maxH, Math.max(220, startH + (moveEvent.clientY - startY)));
          dom.sidebar.style.height = `${Math.round(nextH)}px`;
        }
      };

      const onUp = () => {
        dom.sidebar.classList.remove("resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  };

  attachHandle(dom.resizeRight, "x");
  attachHandle(dom.resizeBottom, "y");
  attachHandle(dom.resizeCorner, "both");
}

function setupGeoTiffUpload() {
  dom.pickGeoTiffBtn.addEventListener("click", () => dom.geoTiffFileInput.click());

  dom.geoTiffFileInput.addEventListener("change", (event) => {
    handleGeoTiffFiles(event.target.files);
  });

  dom.uploadDropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dom.uploadDropzone.classList.add("dragover");
  });

  dom.uploadDropzone.addEventListener("dragleave", () => {
    dom.uploadDropzone.classList.remove("dragover");
  });

  dom.uploadDropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dom.uploadDropzone.classList.remove("dragover");
    handleGeoTiffFiles(event.dataTransfer?.files);
  });
}

function setupEventListeners() {
  dom.toggleSidebarBtn.addEventListener("click", () => {
    dom.sidebar.classList.toggle("collapsed");
  });

  for (const btn of dom.basemapButtons) {
    btn.addEventListener("click", () => switchBasemap(btn.dataset.basemap));
  }

  dom.refreshCatalogBtn.addEventListener("click", loadCatalog);

  dom.opacitySlider.addEventListener("input", (event) => {
    const value = Number(event.target.value);
    state.opacity = value / 100;
    dom.opacityValue.textContent = `${value}%`;
    if (state.activeImageryLayer) {
      state.activeImageryLayer.alpha = state.opacity;
    }
  });

  dom.footprintToggle.addEventListener("change", (event) => {
    state.showFootprint = event.target.checked;
    if (state.footprintEntity) {
      state.footprintEntity.show = state.showFootprint;
    }
  });

  dom.flyToActiveBtn.addEventListener("click", () => {
    if (state.activeManifest) {
      flyToManifest(state.activeManifest);
    }
  });

  dom.hideActiveBtn.addEventListener("click", clearActiveLayer);

  dom.resetMetricsBtn.addEventListener("click", () => resetMetrics(false));

  viewer.camera.changed.addEventListener(updateCameraHud);
  viewer.scene.globe.tileLoadProgressEvent.addEventListener((queued) => {
    dom.metricQueue.textContent = String(queued);
  });

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((movement) => {
    const cartesian = viewer.camera.pickEllipsoid(
      movement.endPosition,
      viewer.scene.globe.ellipsoid
    );
    if (!cartesian) {
      dom.hudCoords.textContent = "—";
      return;
    }
    const cartographic = Cesium.Cartographic.fromCartesian(cartesian);
    const lat = Cesium.Math.toDegrees(cartographic.latitude).toFixed(5);
    const lon = Cesium.Math.toDegrees(cartographic.longitude).toFixed(5);
    dom.hudCoords.textContent = `${lat}, ${lon}`;
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
}

performance.setResourceTimingBufferSize?.(2000);
setupEventListeners();
setupSidebarResize();
setupGeoTiffUpload();
updateCameraHud();
updateActiveControls(null);
loadCatalog();
