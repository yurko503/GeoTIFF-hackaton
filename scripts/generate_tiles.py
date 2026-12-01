"""Нарезка цветного GeoTIFF на PNG-тайлы XYZ для Cesium."""

import argparse
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Исходный цветной GeoTIFF")
    parser.add_argument("output", type=Path, help="Новая папка для тайлов")
    args = parser.parse_args()

    if not args.source.is_file():
        parser.error(f"Снимок не найден: {args.source}")
    if args.output.exists():
        parser.error(f"Выбери новую папку: {args.output} уже существует")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent) as temporary:
        tiles = Path(temporary) / "tiles"
        command = [
            "gdal", "raster", "tile",
            "--convention", "xyz",
            "--tiling-scheme", "WebMercatorQuad",
            "--format", "PNG",
            "--min-zoom", "15",
            "--max-zoom", "17",
            "--skip-blank",
            "--webviewer", "none",
            str(args.source.resolve()), str(tiles),
        ]
        try:
            subprocess.run(command, check=True)
        except FileNotFoundError:
            parser.exit(1, "Команда gdal не найдена. Проверь установку GDAL.\n")
        except subprocess.CalledProcessError as error:
            parser.exit(1, f"GDAL завершился с кодом {error.returncode}.\n")
        tiles.rename(args.output)
    print(f"Тайлы готовы: {args.output.resolve()}")


if __name__ == "__main__":
    main()
