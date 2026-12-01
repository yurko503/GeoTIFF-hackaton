// Run with node tests/upload-alignment.mjs (requires GDAL on PATH).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { loadLocalGeoTiff } from "../web/geotiff-loader.js";

const require = createRequire(import.meta.url);
const decoder = require("../web/vendor/geotiff.js");
globalThis.proj4 = require("../web/vendor/proj4.js");
globalThis.GeoTIFF = { fromBlob: async file => decoder.fromArrayBuffer(await file.arrayBuffer()) };
let output;
globalThis.document = {
  createElement: () => ({
    getContext: () => ({
      createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: image => { output = image; },
    }),
    toDataURL: () => "preview",
  }),
};

const dir = mkdtempSync(join(tmpdir(), "upload-alignment-"));
try {
  const size = 80;
  const pixels = Buffer.alloc(size * size * 3);
  const markers = [[15, 23], [61, 58]];
  for (const [cx, cy] of markers) {
    for (let y = cy - 3; y <= cy + 3; y++)
      for (let x = cx - 3; x <= cx + 3; x++) pixels[(y * size + x) * 3] = 255;
  }
  const input = join(dir, "markers.ppm");
  writeFileSync(input, Buffer.concat([Buffer.from("P6\n80 80\n255\n"), pixels]));
  for (const rasterType of ["Area", "Point"]) {
    const tif = join(dir, "rotated.tif");
    execFileSync("gdal_translate", ["-q", "-a_srs", "EPSG:4326", "-a_gt",
      "17", "0.0001", "0.00007", "45", "0.00004", "-0.0001",
      "-mo", "AREA_OR_POINT=" + rasterType, input, tif]);
    const file = new File([readFileSync(tif)], "markers.tif");
    const { manifest: m } = await loadLocalGeoTiff(file);
    for (const [cx, cy] of markers) {
      const lon = 17 + (cx + 0.5) * 0.0001 + (cy + 0.5) * 0.00007;
      const lat = 45 + (cx + 0.5) * 0.00004 - (cy + 0.5) * 0.0001;
      const x = Math.floor((lon - m.west) / (m.east - m.west) * output.width);
      const y = Math.floor((m.north - lat) / (m.north - m.south) * output.height);
      assert.equal(output.data[(y * output.width + x) * 4], 255, rasterType);
    }
    assert.equal(output.data[3], 0, "Outside rotated footprint must be transparent");
  }
  console.log("Upload alignment OK");
} finally {
  rmSync(dir, {recursive: true, force: true});
}
