# -*- coding: utf-8 -*-
"""回归测试：用真实固件跑一遍转换 + 体检，锁死关键结论。

运行：  python 测试\全部测试.py

样本取自桌面（P4can-...-full.bin / -ota.bin），找不到会自动跳过相关用例。
"""
import hashlib
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from 固件工具 import convert, espimage, partition, validate

DESKTOP = os.path.join(os.path.expanduser("~"), "Desktop")
FULL32 = os.path.join(DESKTOP, "P4can-unlock-more-v3.29.3-alight-shift-gpio-rebootfix-full.bin")
OTA32 = os.path.join(DESKTOP, "P4can-unlock-more-v3.29.3-alight-shift-gpio-rebootfix-ota.bin")

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  [ OK ] %s" % name)
    else:
        FAIL += 1
        print("  [FAIL] %s  %s" % (name, detail))


def test_image_parse():
    print("\n== 镜像解析 ==")
    if not os.path.isfile(OTA32):
        print("  跳过（样本不存在）")
        return
    img = espimage.load_image(OTA32)
    check("magic 正确", img.buf[0] == 0xE9)
    check("段数 8", img.segment_count == 8, img.segment_count)
    check("chip 是 P4", img.chip_name == "ESP32-P4", img.chip_name)
    check("校验和自洽", img.checksum_ok,
          "stored=0x%02X calc=0x%02X" % (img.checksum_stored, img.checksum_calc))
    check("sha256 自洽", img.hash_ok is True)
    check("flash size 读到 32MB", img.flash_size == "32MB", img.flash_size)
    check("识别为 app", img.is_app)
    desc = img.app_description()
    check("app 版本可读", desc and desc["version"] != "",
          desc["version"] if desc else "None")


def test_partition_parse():
    print("\n== 分区表解析 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    with open(FULL32, "rb") as fh:
        buf = bytearray(fh.read(0x10000))
    pt = partition.PartitionTable.parse(buf, 0x8000)
    check("6 项", len(pt.entries) == 6, len(pt.entries))
    check("MD5 自洽", pt.md5_ok is True)
    check("末尾 0x2000000", pt.flash_required == 0x2000000,
          hex(pt.flash_required))
    errors, _ = pt.check()
    check("合法性检查通过", not errors, errors)
    check("有双 OTA", pt.has_ota)
    check("定位到 ffat", pt.by_label("ffat") is not None)


def test_convert_16mb():
    print("\n== 32MB -> 16MB 转换 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    dst = os.path.join(tempfile.gettempdir(), "p4fw_test16.bin")
    report, pt = convert.convert(FULL32, dst, 0x1000000, "ota")

    with open(dst, "rb") as fh:
        out = fh.read()
    check("输出 16MB", len(out) == 0x1000000, len(out))
    check("SHA256 与已知结果一致",
          hashlib.sha256(out).hexdigest() ==
          "46c699f8fb5280ccc7446eb78dca3250c8480e037eca41172678cebf891ee438",
          hashlib.sha256(out).hexdigest())
    check("分区表末尾 0x1000000", pt.flash_required == 0x1000000,
          hex(pt.flash_required))

    boot = espimage.EspImage(bytearray(out), 0x2000)
    check("bootloader 头 16MB", boot.flash_size == "16MB", boot.flash_size)
    check("bootloader 校验和 OK", boot.checksum_ok)
    check("bootloader sha256 OK", boot.hash_ok is True)

    app = espimage.EspImage(bytearray(out), 0x10000)
    check("app 头 16MB", app.flash_size == "16MB", app.flash_size)
    check("app 校验和 OK", app.checksum_ok)
    check("app sha256 OK", app.hash_ok is True)
    check("app 数据未被改动",
          bytes(out[0x10000 + 0x18:0x10000 + 0x7AA84]) ==
          bytes(open(FULL32, "rb").read()[0x10000 + 0x18:0x10000 + 0x7AA84]))


def test_filesystem_detection():
    print("\n== 文件系统链接探测 ==")
    from 固件工具 import filesystem
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    with open(FULL32, "rb") as fh:
        full = fh.read()
    app = full[0x10000:0x10000 + 1521920]
    linked = filesystem.linked_filesystems(app)
    check("P4 固件未链接 fatfs", "fatfs" not in linked, linked)
    check("P4 固件未链接 spiffs", "spiffs" not in linked, linked)

    # 构造一个假的「链接了 fatfs」的字节流
    fake = b"\x00" * 100 + b"esp_vfs_fat_spiflash_mount" + b"\x00" * 100
    check("能认出 fatfs 链接", "fatfs" in filesystem.linked_filesystems(fake))

    # elf_write 不应误判成 FAT 的 f_write
    fake2 = b"elf_write_core_dump_info" * 4
    check("elf_write 不误判为 fatfs", "fatfs" not in filesystem.linked_filesystems(fake2))


def test_auto_layout():
    print("\n== auto 布局自适应 ==")
    for size in (0x2000000, 0x1000000, 0x800000, 0x400000):
        pt = partition.auto_layout(size, app_size_hint=1521920)
        errs, _ = pt.check()
        check("%s auto 布局合法" % hex(size), not errs, errs)
        check("%s auto 末尾不越界" % hex(size), pt.flash_required <= size,
              hex(pt.flash_required))

    # 16MB auto 必须与已验证方案完全等价
    import tempfile
    if os.path.isfile(FULL32):
        dst = os.path.join(tempfile.gettempdir(), "p4fw_auto16.bin")
        convert.convert(FULL32, dst, 0x1000000, "auto")
        with open(dst, "rb") as fh:
            data = fh.read()
        check("16MB auto 与已知方案字节一致",
              hashlib.sha256(data).hexdigest() ==
              "46c699f8fb5280ccc7446eb78dca3250c8480e037eca41172678cebf891ee438")

    # 装不下要明确报错
    try:
        partition.layout("ota", 0x400000)
        check("4MB 用 ota 应报错", False, "没有抛异常")
    except partition.PartitionError:
        check("4MB 用 ota 明确报错", True)


def test_24_sizes():
    print("\n== 多容量转换 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    for size in (0x1000000, 0x2000000):
        dst = os.path.join(tempfile.gettempdir(), "p4fw_sz_%X.bin" % size)
        report, pt = convert.convert(FULL32, dst, size, "ota")
        with open(dst, "rb") as fh:
            data = bytearray(fh.read())
        check("%s 输出大小正确" % hex(size), len(data) == size, len(data))
        app = espimage.EspImage(data, 0x10000)
        check("%s app 自洽" % hex(size), app.checksum_ok and app.hash_ok)
        check("%s 分区表在范围内" % hex(size), pt.flash_required <= size)


def test_ota_image_convert():
    print("\n== 裸 OTA 镜像换容量 ==")
    if not os.path.isfile(OTA32):
        print("  跳过")
        return
    dst = os.path.join(tempfile.gettempdir(), "p4fw_ota16.bin")
    convert.convert_ota_image(OTA32, dst, 0x1000000)
    with open(dst, "rb") as fh:
        data = bytearray(fh.read())
    img = espimage.EspImage(data, 0)
    check("头 16MB", img.flash_size == "16MB", img.flash_size)
    check("校验和 OK", img.checksum_ok)
    check("sha256 OK", img.hash_ok is True)
    check("长度未变", len(data) == 1521920, len(data))
    check("sha256 与已知结果一致",
          hashlib.sha256(data).hexdigest() ==
          "3c9f604f1d331572942e10ffe61f6990a28ec0045fc41e1050513eeb6bd5fa5d")


def test_validate_catches_overflow():
    print("\n== 体检能抓出越界 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    rpt = validate.check_file(FULL32, 0x1000000)
    check("32MB 包对 16MB 目标判为不可用", not rpt.ok, rpt.verdict)
    names = [c.name for c in rpt.failures]
    check("命中了分区越界", any("目标" in n for n in names), names)


def test_validate_passes_converted():
    print("\n== 转换后体检通过 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    dst = os.path.join(tempfile.gettempdir(), "p4fw_test16b.bin")
    convert.convert(FULL32, dst, 0x1000000, "ota")
    rpt = validate.check_file(dst, 0x1000000)
    check("无 FAIL", rpt.ok, [c.message for c in rpt.failures])


def test_dead_zone_no_warn():
    print("\n== 死区分区不再误报 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    import tempfile
    dst = os.path.join(tempfile.gettempdir(), "p4fw_deadzone.bin")
    convert.convert(FULL32, dst, 0x1000000, "auto")
    rpt = validate.check_file(dst, 0x1000000)
    fat_warns = [c for c in rpt.warnings if "ffat" in c.name]
    check("转换后无 ffat 警告", not fat_warns,
          [c.message for c in fat_warns])
    check("转换后无任何 WARN", not rpt.warnings,
          [c.message for c in rpt.warnings])
    check("结论是可用", rpt.verdict == "可用", rpt.verdict)


def test_ota_capability():
    print("\n== OTA 持续更新能力 ==")
    if not os.path.isfile(FULL32):
        print("  跳过")
        return
    import tempfile
    from 固件工具 import validate

    # 双槽的 16MB 包: 应识别为可一直更新
    dst = os.path.join(tempfile.gettempdir(), "p4fw_ota_ok.bin")
    convert.convert(FULL32, dst, 0x1000000, "ota")
    rpt = validate.check_file(dst, 0x1000000)
    ota_checks = [c for c in rpt.checks if c.name == "OTA 能力"]
    check("OTA 包有 OTA 能力检查", len(ota_checks) == 1)
    if ota_checks:
        check("OTA 包结论通过", ota_checks[0].level == "PASS",
              ota_checks[0].message)
        check("OTA 包提到双槽",
              "双槽" in ota_checks[0].message or "更新" in ota_checks[0].message,
              ota_checks[0].message)

    # 单槽的 16MB 包: 应警告不能更新
    single = os.path.join(tempfile.gettempdir(), "p4fw_ota_single.bin")
    convert.convert(FULL32, single, 0x1000000, "single")
    rpt2 = validate.check_file(single, 0x1000000)
    ota2 = [c for c in rpt2.checks if c.name == "OTA 能力"]
    check("single 布局被识别为不能 OTA",
          bool(ota2) and ota2[0].level == "FAIL",
          [c.message for c in ota2])


def test_bare_image_capabilities():
    print("\n== 裸镜像能力检查 ==")
    if not os.path.isfile(OTA32):
        print("  跳过")
        return
    from 固件工具 import validate

    # 裸 app: 应有 OTA 逻辑 / 文件系统依赖 / 最小分区三项
    rpt = validate.check_file(OTA32, 0x1000000)
    names = [c.name for c in rpt.checks]
    check("裸镜像有 OTA 逻辑项", "OTA 逻辑" in names, names)
    check("裸镜像有文件系统依赖项",
          "文件系统依赖" in names, names)
    check("裸镜像有最小分区项",
          "最小 app 分区" in names, names)
    check("裸镜像结论可用", rpt.ok, rpt.verdict)

    # 具体内容: P4 固件带 OTA、不带文件系统
    ota = next(c for c in rpt.checks if c.name == "OTA 逻辑")
    check("P4 裸镜像识别为带 OTA", "OTA" in ota.message, ota.message)
    fs = next(c for c in rpt.checks if c.name == "文件系统依赖")
    check("P4 裸镜像无文件系统",
          "未链接" in fs.message, fs.message)


def test_corruption_detected():
    print("\n== 篡改能被抓出来 ==")
    if not os.path.isfile(OTA32):
        print("  跳过")
        return
    with open(OTA32, "rb") as fh:
        data = bytearray(fh.read())
    data[0x1000] ^= 0xFF          # 改段数据
    img = espimage.EspImage(data, 0)
    check("校验和不再自洽", not img.checksum_ok,
          "stored=0x%02X calc=0x%02X" % (img.checksum_stored, img.checksum_calc))
    check("sha256 不再自洽", img.hash_ok is False)

    # 修复后应恢复
    espimage.refresh(img)
    check("修复后校验和 OK", img.checksum_ok)
    check("修复后 sha256 OK", img.hash_ok is True)


def test_byte3_only():
    print("\n== 只改 1 字节也要重算哈希 ==")
    if not os.path.isfile(OTA32):
        print("  跳过")
        return
    with open(OTA32, "rb") as fh:
        data = bytearray(fh.read())
    img = espimage.EspImage(data, 0)
    espimage.set_flash_config(img, flash_size="16MB")
    img._parse()
    check("头已变 16MB", img.flash_size == "16MB")
    check("此时 sha256 失效", img.hash_ok is False)
    espimage.fix_hash(img)
    check("重算后 sha256 恢复", img.hash_ok is True)
    check("hash 起点仍是 0x1738E0", img.hash_offset == 0x1738E0,
          hex(img.hash_offset))


def main():
    tests = [test_image_parse, test_partition_parse, test_convert_16mb,
             test_filesystem_detection, test_auto_layout, test_24_sizes,
             test_ota_image_convert,
             test_validate_catches_overflow, test_validate_passes_converted,
             test_dead_zone_no_warn, test_ota_capability,
             test_bare_image_capabilities, test_corruption_detected, test_byte3_only]
    print("=" * 60)
    print("P4CAN-FwTool 回归测试")
    print("=" * 60)
    for fn in tests:
        try:
            fn()
        except Exception as exc:      # noqa: BLE001
            global FAIL
            FAIL += 1
            print("  [FAIL] %s 抛异常: %s" % (fn.__name__, exc))
    print("\n" + "=" * 60)
    print("通过 %d / 失败 %d" % (PASS, FAIL))
    print("=" * 60)
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
