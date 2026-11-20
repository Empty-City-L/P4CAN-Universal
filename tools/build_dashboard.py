"""Build the editable dashboard as deterministic embedded gzip bytes.

Usage:
    python tools/build_dashboard.py                       # English baseline
    python tools/build_dashboard.py --source zh-CN/dashboard_source.zh-CN.html
"""
import argparse
from pathlib import Path
import gzip

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'dashboard_source.html'
HEADER = ROOT / 'index_html.h'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', default=str(SOURCE))
    parser.add_argument('--header', default=str(HEADER))
    args = parser.parse_args()
    source_path = Path(args.source)
    if not source_path.is_absolute():
        source_path = ROOT / source_path
    header_path = Path(args.header)
    if not header_path.is_absolute():
        header_path = ROOT / header_path
    source = source_path.read_bytes()
    data = gzip.compress(source, mtime=0)
    lines = [', '.join(f'0x{x:02X}' for x in data[i:i + 16]) for i in range(0, len(data), 16)]
    content = ('#pragma once\n#include <Arduino.h>\n'
               '// Generated from ' + source_path.name + '\n'
               'static const uint8_t INDEX_HTML_GZ[] PROGMEM = {\n' +
               ',\n'.join(lines) + '\n};\nstatic const size_t INDEX_HTML_GZ_LEN = ' + str(len(data)) + ';\n')
    if not header_path.is_file() or header_path.read_text() != content:
        header_path.write_text(content, encoding='utf8')
    print(f'Dashboard source={source_path.name} raw={len(source)} gzip={len(data)} bytes -> {header_path.name}')


if __name__ == '__main__':
    main()