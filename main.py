# -*- coding: utf-8 -*-
"""P4CAN-FwTool 命令行入口。

用法:
    python main.py                          # 打开图形界面
    python main.py gui                      # 同上
    python main.py info   <file>            # 打印镜像/分区表详情
    python main.py check  <file> [--flash 16M]
    python main.py convert <src> <dst> --flash 16M --layout ota
    python main.py otaconv <src> <dst> --flash 16M
    python main.py ports
    python main.py probe  <COMx>
    python main.py flash  <COMx> <file> [--offset 0x0] [--erase] [--no-verify]
"""
import argparse
import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from 固件工具 import convert, espimage, flasher, partition, validate


def _parse_size(txt):
    txt = str(txt).strip().upper().replace(" ", "")
    if txt.startswith("0X"):
        return int(txt, 16)
    units = {"KB": 1024, "K": 1024, "MB": 1048576, "M": 1048576,
             "GB": 1073741824, "G": 1073741824, "B": 1}
    for suffix, mult in sorted(units.items(), key=lambda kv: -len(kv[0])):
        if txt.endswith(suffix) and txt[:-len(suffix)]:
            return int(float(txt[:-len(suffix)]) * mult)
    return int(float(txt))


def cmd_info(args):
    with open(args.file, "rb") as fh:
        buf = bytearray(fh.read())
    print("文件: %s" % args.file)
    print("大小: %d B (%.2f MiB)" % (len(buf), len(buf) / 1048576.0))
    print("SHA256: %s" % hashlib.sha256(bytes(buf)).hexdigest())
    print("")

    if buf[0] == espimage.MAGIC:
        print("类型: 裸镜像")
        print(espimage.EspImage(buf, 0).describe())
        return

    print("类型: 整包 merged bin")
    try:
        pt = partition.PartitionTable.parse(buf, 0x8000)
        print(pt.to_text())
        print("")
    except partition.PartitionError as exc:
        print("分区表解析失败: %s" % exc)
        return
    for off in espimage.find_images(buf, 0x1000, 0x8000):
        print(espimage.EspImage(buf, off).describe())
        print("")
    for e in pt.app_entries:
        if len(buf) > e.offset and buf[e.offset] == espimage.MAGIC:
            print(espimage.EspImage(buf, e.offset).describe())


def cmd_check(args):
    target = _parse_size(args.flash) if args.flash else None
    rpt = validate.check_file(args.file, target)
    print(rpt.to_text())
    sys.exit(0 if rpt.ok else 1)


def cmd_convert(args):
    target = _parse_size(args.flash)
    with open(args.src, "rb") as fh:
        head = fh.read(1)
    if head == bytes([0xE9]) and not args.force_merged:
        rpt = convert.convert_ota_image(args.src, args.dst, target)
    else:
        rpt, pt = convert.convert(args.src, args.dst, target, args.layout)
    print(rpt.to_text())
    print("")
    chk = validate.check_file(args.dst, target)
    print(chk.to_text())
    sys.exit(0 if chk.ok else 1)


def cmd_ports(args):
    ports = flasher.list_ports()
    if not ports:
        print("没有检测到串口")
        return
    for p in ports:
        print("%-10s %s" % (p["device"], p["desc"]))


def cmd_probe(args):
    info = flasher.probe(args.port)
    for k, v in info.items():
        if k != "raw":
            print("%-12s %s" % (k, v))
    print()
    print(info["raw"])


def cmd_flash(args):
    offset = int(args.offset, 0)
    if args.auto_offset:
        off, label = flasher.detect_app_offset(args.port)
        print("设备分区表定位: %s @0x%X" % (label, off))
        offset = off
    print("烧录前体检…")
    rpt = validate.check_file(args.file, None)
    print(rpt.to_text())
    if rpt.failures:
        print("\n体检不通过，已中止")
        sys.exit(2)
    steps = flasher.flash(args.port, [(offset, args.file)],
                          baud=args.baud, erase=args.erase,
                          verify=not args.no_verify,
                          progress=lambda m: print("  " + m))
    for name, rc, out in steps:
        print("[%s] rc=%d" % (name, rc))
    print("完成")
    if args.bootlog:
        print("\n抓启动日志…")
        text, verdict, notes = flasher.monitor(args.port, 12)
        print(text)
        print("判定: %s  %s" % (verdict, "；".join(notes)))


def main():
    ap = argparse.ArgumentParser(prog="p4fw", description="ESP32 固件转换/校验/烧录工具")
    sub = ap.add_subparsers(dest="cmd")

    p = sub.add_parser("gui", help="打开图形界面")
    p.set_defaults(func=lambda a: __import__("固件工具.gui", fromlist=["main"]).main())

    p = sub.add_parser("info", help="查看镜像/分区表")
    p.add_argument("file")
    p.set_defaults(func=cmd_info)

    p = sub.add_parser("check", help="体检")
    p.add_argument("file")
    p.add_argument("--flash", default=None, help="目标容量，如 16M")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("convert", help="整包换容量")
    p.add_argument("src")
    p.add_argument("dst")
    p.add_argument("--flash", required=True)
    p.add_argument("--layout", default="auto", choices=partition.LAYOUT_NAMES)
    p.add_argument("--force-merged", action="store_true")
    p.set_defaults(func=cmd_convert)

    p = sub.add_parser("otaconv", help="裸 app 镜像换容量")
    p.add_argument("src")
    p.add_argument("dst")
    p.add_argument("--flash", required=True)
    p.set_defaults(func=lambda a: cmd_convert(argparse.Namespace(
        src=a.src, dst=a.dst, flash=a.flash, layout="auto", force_merged=False)))

    p = sub.add_parser("ports", help="列串口")
    p.set_defaults(func=cmd_ports)

    p = sub.add_parser("probe", help="探片")
    p.add_argument("port")
    p.set_defaults(func=cmd_probe)

    p = sub.add_parser("flash", help="烧录")
    p.add_argument("port")
    p.add_argument("file")
    p.add_argument("--offset", default="0x0", help="写入偏移；写 app 用 0x10000")
    p.add_argument("--auto-offset", action="store_true",
                   help="连设备读分区表，自动定位 app 分区偏移")
    p.add_argument("--baud", type=int, default=921600)
    p.add_argument("--erase", action="store_true")
    p.add_argument("--no-verify", action="store_true")
    p.add_argument("--bootlog", action="store_true")
    p.set_defaults(func=cmd_flash)

    args = ap.parse_args()
    if not getattr(args, "func", None):
        args.func = lambda a: __import__("固件工具.gui", fromlist=["main"]).main()
    args.func(args)


if __name__ == "__main__":
    main()
