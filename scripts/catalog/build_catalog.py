"""Build the Cesium viewer's layer catalog from GeoTIFF metadata."""

import argparse
import json
import math
import re
import sys
import unicodedata
from pathlib import Path
from tempfile import NamedTemporaryFile


PROJECT_ROOT = Path(__file__).resolve().parents[2]
RGB = ("red", "green", "blue")


def layer_id(path):
    if path.stem.casefold() == "thermal_gray":
        return "thermal"
    ascii_name = unicodedata.normalize("NFKD", path.stem).encode("ascii", "ignore")
    identifier = re.sub(r"[^a-z0-9]+", "-", ascii_name.decode().lower()).strip("-")
    if not identifier:
        raise ValueError(f"Cannot derive a layer id for {path}; add an explicit id")
    return identifier


def raster_kind(path, channels):
    bands = tuple(channel for channel in channels if channel != "alpha")
    if path.stem.casefold() == "thermal_gray" and bands == ("gray",):
        return "thermal"
    folders = {part.casefold() for part in path.parts[:-1]}
    if len(bands) == 1 and "elevation" in folders:
        return "elevation"
    if bands == RGB:
        return "rgba" if "alpha" in channels else "rgb"
    if bands == ("gray",):
        return "grayscale"
    if len(bands) > 1:
        return "multispectral"
    return "unknown"


def valid_manifest(manifest):
    if not isinstance(manifest, dict):
        return False

    west, south, east, north = (manifest.get(key) for key in ("west", "south", "east", "north"))
    bounds = (west, south, east, north)
    if not all(type(value) in (int, float) and math.isfinite(value) for value in bounds):
        return False

    min_zoom, max_zoom = manifest.get("minZoom"), manifest.get("maxZoom")
    return (
        -180 <= west <= 180
        and -180 <= east <= 180
        and west != east
        and -90 <= south < north <= 90
        and type(min_zoom) is int
        and type(max_zoom) is int
        and 0 <= min_zoom <= max_zoom
    )


def has_xyz_tile(layer_dir, zoom):
    for tile in (layer_dir / str(zoom)).glob("*/*.png"):
        x, y = tile.parent.name, tile.stem
        if not (x.isascii() and x.isdecimal() and y.isascii() and y.isdecimal()):
            continue
        if int(x).bit_length() <= zoom and int(y).bit_length() <= zoom:
            if tile.is_file() and tile.stat().st_size > 0:
                return True
    return False


def published_url(web_root, identifier):
    relative_url = Path("tiles") / identifier / "layer.json"
    manifest_path = web_root / relative_url
    if not manifest_path.is_file():
        return None

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not valid_manifest(manifest):
            raise ValueError("invalid bounds or zoom levels")
        if not has_xyz_tile(manifest_path.parent, manifest["minZoom"]):
            raise ValueError("no XYZ PNG found at minZoom")
    except (OSError, ValueError, OverflowError) as error:
        print(f"Warning: {relative_url.as_posix()}: {error}", file=sys.stderr)
        return None

    return relative_url.as_posix()


def build_catalog(source, web_root, open_raster):
    if not source.is_dir():
        raise ValueError(f"GeoTIFF directory does not exist: {source}")
    rasters = sorted(
        path.relative_to(source)
        for path in source.rglob("*")
        if path.suffix.casefold() in {".tif", ".tiff"} and path.is_file()
    )
    if not rasters:
        raise ValueError(f"No .tif or .tiff files found under {source}")

    catalog = []
    sources_by_id = {}
    for path in rasters:
        identifier = layer_id(path)
        if identifier in sources_by_id:
            raise ValueError(f"Duplicate id {identifier!r}: {sources_by_id[identifier]} and {path}")
        sources_by_id[identifier] = path

        with open_raster(source / path) as raster:
            channels = tuple(channel.name for channel in raster.colorinterp)
            kind = raster_kind(path, channels)
            band_info = ", ".join(
                f"{channel}/{dtype}" for channel, dtype in zip(channels, raster.dtypes)
            )
            print(f"{path}: {raster.width} × {raster.height}; {band_info}; {kind}")

        catalog.append({
            "id": identifier,
            "title": path.stem,
            "kind": kind,
            "layerUrl": published_url(web_root, identifier),
        })

    return catalog


def write_catalog(output, catalog):
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(
        mode="w", encoding="utf-8", newline="\n", dir=output.parent, delete=False
    ) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(catalog, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.close()
            temporary.replace(output)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=PROJECT_ROOT / "tiff",
                        help="Directory containing the TIFF files (default: tiff/)")
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "web" / "catalog.json",
                        help="Catalog filename next to tiles/ (default: web/catalog.json)")
    args = parser.parse_args()

    try:
        import rasterio
    except ImportError as error:
        parser.exit(1, f"Cannot load Rasterio: {error}\n"
                       "Install dependencies from scripts/catalog/requirements.txt.\n")

    try:
        catalog = build_catalog(args.source, args.output.parent, rasterio.open)
        write_catalog(args.output, catalog)
    except (OSError, ValueError, rasterio.errors.RasterioError) as error:
        parser.exit(1, f"Catalog generation failed: {error}\n")

    ready = sum(entry["layerUrl"] is not None for entry in catalog)
    print(f"Wrote {args.output}: {len(catalog)} rasters, {ready} published layers")


if __name__ == "__main__":
    main()
