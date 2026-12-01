/* global GeoTIFF, proj4 */

export const ALLOWED_KINDS = new Set([
  "thermal",
  "elevation",
  "rgb",
  "rgba",
  "grayscale",
  "multispectral",
]);

const MAX_PREVIEW_DIM = 1024;
const WARP_GRID = 32;
let sharedTiffPool = null;

function getTiffPool() {
  if (!sharedTiffPool && typeof GeoTIFF?.Pool === "function" && typeof Worker !== "undefined") {
    sharedTiffPool = new GeoTIFF.Pool();
  }
  return sharedTiffPool;
}


/** Register common EPSG projections offline in proj4. */
function ensureProjection(code) {
  const name = `EPSG:${code}`;
  if (proj4.defs(name)) {
    return name;
  }

  if (code === 4326) {
    proj4.defs(name, "+proj=longlat +datum=WGS84 +no_defs");
    return name;
  }
  if (code === 3857 || code === 900913) {
    proj4.defs(
      name,
      "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +no_defs"
    );
    return name;
  }
  if (code === 4269) {
    proj4.defs(name, "+proj=longlat +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +no_defs");
    return name;
  }
  if (code === 4258) {
    proj4.defs(name, "+proj=longlat +ellps=GRS80 +no_defs");
    return name;
  }
  if (code === 4284) {
    proj4.defs(
      name,
      "+proj=longlat +ellps=krass +towgs84=23.57,-140.95,-79.8,0,0.35,0.79,-0.22 +no_defs"
    );
    return name;
  }
  if (code >= 32601 && code <= 32660) {
    const zone = code - 32600;
    proj4.defs(name, `+proj=utm +zone=${zone} +datum=WGS84 +units=m +no_defs`);
    return name;
  }
  if (code >= 32701 && code <= 32760) {
    const zone = code - 32700;
    proj4.defs(name, `+proj=utm +zone=${zone} +south +datum=WGS84 +units=m +no_defs`);
    return name;
  }
  if (code >= 28401 && code <= 28432) {
    const zone = code - 28400;
    const lon0 = zone * 6 - 3;
    const falseEasting = zone * 1000000 + 500000;
    proj4.defs(
      name,
      `+proj=tmerc +lat_0=0 +lon_0=${lon0} +k=1 +x_0=${falseEasting} +y_0=0 +ellps=krass +towgs84=23.57,-140.95,-79.8,0,0.35,0.79,-0.22 +units=m +no_defs`
    );
    return name;
  }
  if (code >= 28461 && code <= 28492) {
    const zone = code - 28460;
    const lon0 = zone * 6 - 3;
    proj4.defs(
      name,
      `+proj=tmerc +lat_0=0 +lon_0=${lon0} +k=1 +x_0=500000 +y_0=0 +ellps=krass +towgs84=23.57,-140.95,-79.8,0,0.35,0.79,-0.22 +units=m +no_defs`
    );
    return name;
  }
  if (code === 31276 || code === 3908) {
    proj4.defs(
      name,
      "+proj=tmerc +lat_0=0 +lon_0=18 +k=0.9999 +x_0=6500000 +y_0=0 +ellps=bessel +towgs84=682,-203,480,0,0,0,0 +units=m +no_defs"
    );
    return name;
  }
  if (code === 3906) {
    proj4.defs(
      name,
      "+proj=longlat +ellps=bessel +towgs84=682,-203,480,0,0,0,0 +no_defs"
    );
    return name;
  }
  return null;
}

function getTag(image, name) {
  const fd = image.fileDirectory;
  if (!fd) {
    return undefined;
  }
  if (typeof fd.getValue === "function") {
    return fd.hasTag?.(name) ? fd.getValue(name) : undefined;
  }
  return fd[name];
}

function buildCustomGeographicCrs(geoKeys) {
  const geogCode = geoKeys.GeographicTypeGeoKey;
  if (geogCode === 4326) {
    return "+datum=WGS84";
  }
  if (geogCode === 4284) {
    return "+ellps=krass +towgs84=23.57,-140.95,-79.8,0,0.35,0.79,-0.22";
  }
  const semiMajor = geoKeys.GeogSemiMajorAxisGeoKey;
  const invFlat = geoKeys.GeogInvFlatteningGeoKey;
  const citation = String(geoKeys.GeogCitationGeoKey || "");
  if (Math.abs((semiMajor || 0) - 6378245) < 1 || /krass/i.test(citation)) {
    return "+ellps=krass +towgs84=23.57,-140.95,-79.8,0,0.35,0.79,-0.22";
  }
  if (Math.abs((semiMajor || 0) - 6377397.155) < 1 || /bessel/i.test(citation)) {
    return "+ellps=bessel +towgs84=682,-203,480,0,0,0,0";
  }
  if (semiMajor && invFlat) {
    return `+a=${semiMajor} +rf=${invFlat}`;
  }
  return "+datum=WGS84";
}

/** Resolve proj4 definition from GeoTIFF GeoKeys, falling back to epsg.io if needed. */
async function resolveSourceCrs(image) {
  const geoKeys = image.getGeoKeys() || {};
  const hasTie = Boolean(getTag(image, "ModelTiepoint") && getTag(image, "ModelPixelScale"));
  const hasMatrix = Boolean(getTag(image, "ModelTransformation"));

  if (!hasTie && !hasMatrix) {
    throw new Error(
      "В файле отсутствует геопривязка (GeoTIFF tags). Загрузите геопривязанный GeoTIFF."
    );
  }

  const projected = geoKeys.GTModelTypeGeoKey === 1 || geoKeys.ProjectedCSTypeGeoKey;
  const code = projected ? geoKeys.ProjectedCSTypeGeoKey : geoKeys.GeographicTypeGeoKey;
  if (code === 32767) {
    if (projected && geoKeys.ProjCoordTransGeoKey === 1 && (!geoKeys.ProjLinearUnitsGeoKey || geoKeys.ProjLinearUnitsGeoKey === 9001)) {
      const lon0 = geoKeys.ProjNatOriginLongGeoKey ?? geoKeys.ProjCenterLongGeoKey ?? 0;
      const lat0 = geoKeys.ProjNatOriginLatGeoKey ?? geoKeys.ProjCenterLatGeoKey ?? 0;
      const k0 = geoKeys.ProjScaleAtNatOriginGeoKey ?? 1;
      const fe = geoKeys.ProjFalseEastingGeoKey ?? 0;
      const fn = geoKeys.ProjFalseNorthingGeoKey ?? 0;
      const datumDef = buildCustomGeographicCrs(geoKeys);
      const crs = `+proj=tmerc +lat_0=${lat0} +lon_0=${lon0} +k=${k0} +x_0=${fe} +y_0=${fn} ${datumDef} +units=m +no_defs`;
      const label = (geoKeys.PCSCitationGeoKey || "Custom TM").replace(/\|+$/, "").trim() || "Custom TM";
      return { crs, label };
    }
    if (!projected) {
      const datumDef = buildCustomGeographicCrs(geoKeys);
      return { crs: `+proj=longlat ${datumDef} +no_defs`, label: "Custom Geographic" };
    }
    throw new Error("Для локальной системы координат нужно точное определение. Перепроецируйте GeoTIFF в EPSG:4326.");
  }

  if (!code) {
    throw new Error("В GeoTIFF не указана система координат.");
  }

  const builtIn = ensureProjection(code);
  if (builtIn) {
    return { crs: builtIn, label: builtIn };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const resp = await fetch(`https://epsg.io/${code}.proj4`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (resp.ok) {
      const def = (await resp.text()).trim();
      if (def.startsWith("+proj=")) {
        const name = `EPSG:${code}`;
        proj4.defs(name, def);
        return { crs: name, label: name };
      }
    }
  } catch {
    // Ignore network lookup failure and report unsupported EPSG below.
  }

  throw new Error(
    `Неподдерживаемая система координат EPSG:${code}. Перепроецируйте файл в WGS84 (EPSG:4326) или UTM.`
  );
}

/** Classify GeoTIFF into our team's exact raster kinds; reject unknown/unsupported ones. */
export function classifyGeoTiff(fileName, image) {
  const samples = image.getSamplesPerPixel();
  const photometric = getTag(image, "PhotometricInterpretation");
  const sampleFormatArr = getTag(image, "SampleFormat");
  const sampleFormat = sampleFormatArr ? sampleFormatArr[0] : 1;
  const bitsArr = getTag(image, "BitsPerSample");
  const bits = bitsArr ? bitsArr[0] : 8;
  const extraSamples = getTag(image, "ExtraSamples");
  const stem = fileName.replace(/\.(tiff?|TIFF?)$/, "").toLowerCase();

  // Palette (3), CMYK (5), YCbCr (6), CIELab (8+) are not among our pipeline types.
  if (samples < 1 || photometric === 3 || (photometric !== undefined && photometric >= 5)) {
    return "unknown";
  }

  if (samples === 1 || (samples === 2 && (extraSamples?.length > 0 || photometric === 0 || photometric === 1))) {
    if (stem.includes("thermal")) {
      return "thermal";
    }
    if (
      /(dem|elev|dsm|dtm|srtm|height)/.test(stem) ||
      stem === "111" ||
      sampleFormat === 2 ||
      sampleFormat === 3
    ) {
      return "elevation";
    }
    if (bits > 8) {
      return "elevation";
    }
    return "grayscale";
  }

  if (samples === 2) {
    return "multispectral";
  }

  if (samples === 3) {
    if (photometric === 2 || photometric === 1 || photometric === undefined) {
      return "rgb";
    }
    return "unknown";
  }

  if (samples === 4) {
    if (photometric === 2 && (extraSamples?.length > 0 || stem.includes("cir") || stem.includes("ortho"))) {
      return "rgba";
    }
    if (photometric === 2 && !extraSamples) {
      return "rgba";
    }
    return "multispectral";
  }

  return "multispectral";
}

function isNoData(value, noData) {
  if (!Number.isFinite(value)) {
    return true;
  }
  if (noData === null || noData === undefined || Number.isNaN(noData)) {
    return false;
  }
  return Math.abs(value - noData) <= 1e-6 * Math.max(1, Math.abs(noData));
}

function computePercentileBounds(band, noData) {
  const samples = [];
  const step = Math.max(1, Math.floor(band.length / 40000));
  for (let i = 0; i < band.length; i += step) {
    const v = band[i];
    if (!isNoData(v, noData)) {
      samples.push(v);
    }
  }
  if (samples.length === 0) {
    return [0, 1];
  }
  samples.sort((a, b) => a - b);
  const lo = samples[Math.floor(samples.length * 0.02)];
  const hi = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.98))];
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

function thermalColor(t) {
  // Inferno-like thermal ramp: dark purple -> magenta -> orange -> bright yellow
  const stops = [
    [18, 12, 46],
    [118, 28, 124],
    [224, 83, 45],
    [252, 181, 31],
    [254, 250, 194],
  ];
  const scaled = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  const a = stops[idx];
  const b = stops[idx + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

function elevationColor(t) {
  // Hypsometric terrain ramp: deep blue-green -> olive -> ochre -> light rock/snow
  const stops = [
    [38, 70, 83],
    [42, 157, 143],
    [233, 196, 106],
    [231, 111, 81],
    [248, 249, 250],
  ];
  const scaled = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  const a = stops[idx];
  const b = stops[idx + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

function sampleBandsToRgba(rasters, width, height, kind, bits, noData) {
  const nPixels = width * height;
  const rgba = new Uint8ClampedArray(nPixels * 4);
  const numBands = rasters.length;

  const normalizeBand = (band) => {
    if (bits === 8 && kind !== "thermal" && kind !== "elevation") {
      return [0, 255];
    }
    return computePercentileBounds(band, noData);
  };

  if (kind === "thermal" || kind === "elevation" || kind === "grayscale") {
    const band = rasters[0];
    const alphaBand = numBands === 2 ? rasters[1] : null;
    const [lo, hi] = computePercentileBounds(band, noData);
    const span = hi - lo;
    const palette =
      kind === "thermal" ? thermalColor : kind === "elevation" ? elevationColor : null;

    for (let i = 0; i < nPixels; i++) {
      const v = band[i];
      if (isNoData(v, noData) || (alphaBand && alphaBand[i] === 0)) {
        continue;
      }
      const t = Math.max(0, Math.min(1, (v - lo) / span));
      const o = i * 4;
      if (palette) {
        const [r, g, b] = palette(t);
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
      } else {
        const gray = Math.round(t * 255);
        rgba[o] = gray;
        rgba[o + 1] = gray;
        rgba[o + 2] = gray;
      }
      rgba[o + 3] = alphaBand ? Math.min(255, Math.round(alphaBand[i])) : 255;
    }
    return rgba;
  }

  // Multi-band (rgb, rgba, multispectral)
  const rIdx = kind === "multispectral" && numBands >= 4 ? numBands - 1 : 0;
  const gIdx = Math.min(1, numBands - 1);
  const bIdx = Math.min(2, numBands - 1);
  const hasAlpha = kind === "rgba" && numBands >= 4;

  const rBand = rasters[rIdx];
  const gBand = rasters[gIdx];
  const bBand = rasters[bIdx];
  const aBand = hasAlpha ? rasters[3] : null;

  const [rLo, rHi] = normalizeBand(rBand);
  const [gLo, gHi] = normalizeBand(gBand);
  const [bLo, bHi] = normalizeBand(bBand);

  for (let i = 0; i < nPixels; i++) {
    const rv = rBand[i];
    const gv = gBand[i];
    const bv = bBand[i];
    if (
      isNoData(rv, noData) ||
      isNoData(gv, noData) ||
      isNoData(bv, noData) ||
      (aBand && aBand[i] === 0)
    ) {
      continue;
    }
    const o = i * 4;
    rgba[o] = Math.max(0, Math.min(255, Math.round(((rv - rLo) / (rHi - rLo)) * 255)));
    rgba[o + 1] = Math.max(0, Math.min(255, Math.round(((gv - gLo) / (gHi - gLo)) * 255)));
    rgba[o + 2] = Math.max(0, Math.min(255, Math.round(((bv - bLo) / (bHi - bLo)) * 255)));
    rgba[o + 3] = aBand ? Math.min(255, Math.round(aBand[i])) : 255;
  }
  return rgba;
}

/** Affine transform from the unit image rectangle (outer edges) to native coordinates. */
function imageTransform(image) {
  const matrix = getTag(image, "ModelTransformation");
  let a, b, c, d, x, y;
  if (matrix) {
    [a, b, , x, c, d, , y] = matrix;
  } else {
    const [i, j, , tieX, tieY] = getTag(image, "ModelTiepoint");
    const [scaleX, scaleY] = getTag(image, "ModelPixelScale");
    a = scaleX;
    b = c = 0;
    d = -scaleY;
    x = tieX - i * a;
    y = tieY - j * d;
  }
  if (image.getGeoKeys().GTRasterTypeGeoKey === 2) {
    x -= (a + b) / 2;
    y -= (c + d) / 2;
  }
  a *= image.getWidth();
  c *= image.getWidth();
  b *= image.getHeight();
  d *= image.getHeight();
  const det = a * d - b * c;
  if (![x, y, a, b, c, d, det].every(Number.isFinite) || det === 0) {
    throw new Error("Некорректная матрица геопривязки GeoTIFF.");
  }
  return {
    forward: (u, v) => [x + a * u + b * v, y + c * u + d * v],
    inverse: (sx, sy) => [(d * (sx - x) - b * (sy - y)) / det,
                            (a * (sy - y) - c * (sx - x)) / det],
  };
}

function warpToWgs84Canvas(srcRgba, srcW, srcH, transform, srcCrs) {
  const projection = proj4(srcCrs, "EPSG:4326");
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;

  for (let i = 0; i <= 32; i++) {
    const t = i / 32;
    for (const [u, v] of [[0, t], [1, t], [t, 0], [t, 1]]) {
      const [lon, lat] = projection.forward(transform.forward(u, v));
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        throw new Error("Не удалось преобразовать границы снимка в WGS84.");
      }
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
  }

  if (
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north) ||
    west < -180 ||
    east > 180 ||
    south < -90 ||
    north > 90 ||
    west >= east ||
    south >= north
  ) {
    throw new Error("Границы GeoTIFF выходят за допустимые координаты WGS84.");
  }

  const aspectLon = (east - west) * Math.cos((((south + north) / 2) * Math.PI) / 180);
  const aspectLat = north - south;
  let outW = srcW;
  let outH = srcH;
  if (aspectLat > 0 && aspectLon > 0) {
    const ratio = aspectLon / aspectLat;
    if (ratio >= 1) {
      outW = Math.min(MAX_PREVIEW_DIM, Math.max(srcW, 256));
      outH = Math.max(64, Math.round(outW / ratio));
    } else {
      outH = Math.min(MAX_PREVIEW_DIM, Math.max(srcH, 256));
      outW = Math.max(64, Math.round(outH * ratio));
    }
  }

  // Build 33x33 inverse lookup grid (WGS84 -> normalized raster u, v) for fast warping
  const gridN = WARP_GRID;
  const gridU = new Float64Array((gridN + 1) * (gridN + 1));
  const gridV = new Float64Array((gridN + 1) * (gridN + 1));

  for (let j = 0; j <= gridN; j++) {
    const lat = north - ((north - south) * j) / gridN;
    for (let i = 0; i <= gridN; i++) {
      const lon = west + ((east - west) * i) / gridN;
      const [sx, sy] = projection.inverse([lon, lat]);
      const [u, v] = transform.inverse(sx, sy);
      const idx = j * (gridN + 1) + i;
      gridU[idx] = u;
      gridV[idx] = v;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  const outImg = ctx.createImageData(outW, outH);
  const outData = outImg.data;
  let visiblePixels = 0;

  for (let py = 0; py < outH; py++) {
    const gy = ((py + 0.5) / outH) * gridN;
    const j0 = Math.min(gridN - 1, Math.floor(gy));
    const fy = gy - j0;
    for (let px = 0; px < outW; px++) {
      const gx = ((px + 0.5) / outW) * gridN;
      const i0 = Math.min(gridN - 1, Math.floor(gx));
      const fx = gx - i0;

      const idx00 = j0 * (gridN + 1) + i0;
      const idx10 = idx00 + 1;
      const idx01 = idx00 + (gridN + 1);
      const idx11 = idx01 + 1;

      const u =
        (gridU[idx00] * (1 - fx) + gridU[idx10] * fx) * (1 - fy) +
        (gridU[idx01] * (1 - fx) + gridU[idx11] * fx) * fy;
      const v =
        (gridV[idx00] * (1 - fx) + gridV[idx10] * fx) * (1 - fy) +
        (gridV[idx01] * (1 - fx) + gridV[idx11] * fx) * fy;

      const ix = Math.floor(u * srcW);
      const iy = Math.floor(v * srcH);
      if (ix < 0 || ix >= srcW || iy < 0 || iy >= srcH) {
        continue;
      }

      const sOff = (iy * srcW + ix) * 4;
      const alpha = srcRgba[sOff + 3];
      if (alpha === 0) {
        continue;
      }
      visiblePixels++;
      const dOff = (py * outW + px) * 4;
      outData[dOff] = srcRgba[sOff];
      outData[dOff + 1] = srcRgba[sOff + 1];
      outData[dOff + 2] = srcRgba[sOff + 2];
      outData[dOff + 3] = alpha;
    }
  }

  if (visiblePixels === 0) {
    throw new Error("В файле нет отображаемых пикселей (все значения равны NoData).");
  }

  ctx.putImageData(outImg, 0, 0);
  return {
    dataUrl: canvas.toDataURL("image/png"),
    manifest: {
      west: Number(west.toFixed(7)),
      south: Number(south.toFixed(7)),
      east: Number(east.toFixed(7)),
      north: Number(north.toFixed(7)),
      minZoom: 0,
      maxZoom: 22,
    },
  };
}

async function pickPreviewImage(tiff, fullImage, maxDim) {
  const imageCount = await tiff.getImageCount();
  if (imageCount <= 1) {
    return fullImage;
  }
  const expectedSamples = fullImage.getSamplesPerPixel();
  let best = fullImage;
  let bestMax = Math.max(fullImage.getWidth(), fullImage.getHeight());
  for (let i = 1; i < imageCount; i++) {
    const candidate = await tiff.getImage(i);
    if (candidate.getSamplesPerPixel() !== expectedSamples) {
      continue;
    }
    const maxSide = Math.max(candidate.getWidth(), candidate.getHeight());
    if (maxSide >= maxDim && maxSide < bestMax) {
      best = candidate;
      bestMax = maxSide;
    }
  }
  return best;
}

/** Validate and load a user-provided GeoTIFF File into a Cesium-ready raster layer. */
export async function loadLocalGeoTiff(file, kindOverride = "auto") {
  const startedAt = performance.now();

  if (!file || !/\.tiff?$/i.test(file.name)) {
    throw new Error(
      "Допустимы только файлы GeoTIFF (.tif, .tiff) наших типов: thermal, elevation, rgb, rgba, grayscale, multispectral."
    );
  }

  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isLeTiff = head[0] === 0x49 && head[1] === 0x49 && (head[2] === 42 || head[2] === 43);
  const isBeTiff = head[0] === 0x4d && head[1] === 0x4d && (head[3] === 42 || head[3] === 43);
  if (!isLeTiff && !isBeTiff) {
    throw new Error("Файл не является корректным TIFF/GeoTIFF (неверный заголовок файла).");
  }

  let tiff;
  let image;
  try {
    tiff = await GeoTIFF.fromBlob(file);
    image = await tiff.getImage();
  } catch (error) {
    throw new Error(`Не удалось прочитать GeoTIFF: ${error.message || "повреждённый файл"}`);
  }

  const detectedKind = classifyGeoTiff(file.name, image);
  if (!ALLOWED_KINDS.has(detectedKind)) {
    throw new Error(
      `Тип файла не поддерживается («${detectedKind}»). Загружайте только наши типы: thermal, elevation, rgb, rgba, grayscale, multispectral.`
    );
  }

  const effectiveKind =
    kindOverride !== "auto" && ALLOWED_KINDS.has(kindOverride) ? kindOverride : detectedKind;

  const { crs, label: crsLabel } = await resolveSourceCrs(image);
  const transform = imageTransform(image);

  const origW = image.getWidth();
  const origH = image.getHeight();
  const previewImage = await pickPreviewImage(tiff, image, MAX_PREVIEW_DIM);
  const srcW = previewImage.getWidth();
  const srcH = previewImage.getHeight();
  const scale = Math.min(1, MAX_PREVIEW_DIM / Math.max(srcW, srcH));
  const readW = Math.max(1, Math.round(srcW * scale));
  const readH = Math.max(1, Math.round(srcH * scale));

  const readOpts = {
    width: readW,
    height: readH,
    resampleMethod: "nearest",
  };
  const pool = getTiffPool();
  if (pool) {
    readOpts.pool = pool;
  }
  const rasters = await previewImage.readRasters(readOpts);

  const bits = getTag(image, "BitsPerSample")?.[0] ?? 8;
  const noData = image.getGDALNoData();
  const srcRgba = sampleBandsToRgba(rasters, readW, readH, effectiveKind, bits, noData);
  const { dataUrl, manifest } = warpToWgs84Canvas(srcRgba, readW, readH, transform, crs);
  const prepMs = Math.max(1, Math.round(performance.now() - startedAt));

  return {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: file.name.replace(/\.(tiff?|TIFF?)$/, ""),
    kind: effectiveKind,
    detectedKind,
    isLocal: true,
    crsLabel,
    origSize: `${origW}×${origH}`,
    bands: image.getSamplesPerPixel(),
    prepMs,
    dataUrl,
    manifest,
  };
}
