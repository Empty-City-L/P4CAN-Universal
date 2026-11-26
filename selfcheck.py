# -*- coding: utf-8 -*-
"""自检: 环境 + 依赖 + 内置样例转换，确认工具本身工作正常。

    python selfcheck.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from p4fw import espimage, flasher, partition


def line(msg):
    print(msg)


def main():
    ok = True
    line("=" * 60)
    line("P4CAN-FwTool 自检")
    line("=" * 60)

    line("")
    line("[1] Python")
    line("    %s" % sys.version.replace("\n", " "))

    line("")
    line("[2] esptool")
    esp = flasher.find_esptool()
    line("    %s" % (esp or "未找到"))
    if not esp:
        ok = False

    line("")
    line("[3] pyserial（抓启动日志用）")
    try:
        import serial
        line("    OK %s" % serial.__version__)
    except Exception:
        line("    缺失（不影响转换和烧录，只影响抓日志）")

    line("")
    line("[4] 串口")
    ports = flasher.list_ports()
    if ports:
        for p in ports:
            line("    %-8s %s" % (p["device"], p["desc"]))
    else:
        line("    没有检测到串口")

    line("")
    line("[5] 模块自检：构造一个最小镜像并往返转换")
    try:
        import struct
        import hashlib
        seg = b"\x01\x02\x03\x04" * 16
        header = bytearray(24)
        header[0] = 0xE9
        header[1] = 1
        header[2] = 0x02
        header[3] = 0x5F
        struct.pack_into("<I", header, 4, 0x4FF20000)
        header[23] = 1
        segtab = struct.pack("<II", 0x4FF20000, len(seg))
        body = bytes(header) + segtab + seg
        ck = 0xEF
        for b in seg:
            ck ^= b
        # 真实 IDF 布局: 段数据 | 补 0 至 (len+1)%16==0 | 校验和 | sha256
        raw = bytearray(body)
        while (len(raw) + 1) % 16:
            raw.append(0)
        raw.append(ck)
        raw += hashlib.sha256(bytes(raw)).digest()
        img = espimage.EspImage(raw, 0)
        line("    解析: segs=%d ck=0x%02X ok=%s hash_ok=%s" % (
            img.segment_count, img.checksum_stored, img.checksum_ok, img.hash_ok))
        espimage.set_flash_config(img, flash_size="16MB")
        espimage.refresh(img)
        line("    改 16MB 后: size=%s ck_ok=%s hash_ok=%s" % (
            img.flash_size, img.checksum_ok, img.hash_ok))
        if not (img.checksum_ok and img.hash_ok and img.flash_size == "16MB"):
            ok = False
            line("    自检失败")
    except Exception as exc:
        ok = False
        line("    异常: %s" % exc)

    line("")
    line("[6] 分区表布局")
    for name in partition.LAYOUT_NAMES:
        try:
            pt = (partition.auto_layout(0x1000000, app_size_hint=0x180000)
                  if name == "auto" else partition.layout(name, 0x1000000))
            errs, _ = pt.check()
            line("    %-10s %d 项 末尾 0x%08X %s" % (
                name, len(pt.entries), pt.flash_required,
                "OK" if not errs else "ERR: " + "; ".join(errs)))
            if errs:
                ok = False
        except Exception as exc:
            ok = False
            line("    %-10s 异常 %s" % (name, exc))

    line("")
    line("=" * 60)
    line("自检结果: %s" % ("通过" if ok else "有问题"))
    line("=" * 60)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())