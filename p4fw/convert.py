# -*- coding: utf-8 -*-
"""跨容量重打包：把为某容量构建的 merged bin 转成目标容量可用的镜像。

典型场景：32MB 的整包 -> 16MB 板子。

流程
  1. 定位 bootloader / app / 分区表
  2. 改两个镜像头的 flash size 字段
  3. 按目标容量重建分区表（app 偏移保持不变，腾出的空间给 fat）
  4. 重算镜像的 appended sha256
  5. 输出，并把所有改动记进 report
"""
import hashlib
import struct

from . import espimage
from . import partition


class ConvertError(Exception):
    pass


class ConversionReport(object):
    def __init__(self):
        self.actions = []
        self.warnings = []
        self.source = None
        self.target = None
        self.data_end = 0

    def act(self, msg):
        self.actions.append(msg)

    def warn(self, msg):
        self.warnings.append(msg)

    def to_text(self):
        lines = ["转换报告"]
        lines.append("  源文件: %s" % self.source)
        lines.append("  输出  : %s" % self.target)
        lines.append("")
        lines.append("  执行的操作:")
        for i, a in enumerate(self.actions, 1):
            lines.append("    %2d. %s" % (i, a))
        if self.warnings:
            lines.append("")
            lines.append("  注意:")
            for w in self.warnings:
                lines.append("    - %s" % w)
        lines.append("")
        lines.append("  数据末尾: 0x%X" % self.data_end)
        return "\n".join(lines)


def _scan_layout(buf):
    """识别整包结构，返回 dict。"""
    info = {}

    # 分区表
    try:
        info["partition"] = partition.PartitionTable.parse(buf, 0x8000)
    except partition.PartitionError as exc:
        raise ConvertError("找不到分区表：%s" % exc)

    pt = info["partition"]

    # bootloader：分区表之前、0x1000..0x8000 之间的镜像
    boot_off = None
    for off in espimage.find_images(buf, 0x1000, 0x8000):
        boot_off = off
        break
    if boot_off is None:
        raise ConvertError("0x1000..0x8000 之间没有找到 bootloader")
    info["bootloader"] = espimage.EspImage(buf, boot_off)

    # app：第一个 app 分区起点
    app_off = None
    for entry in pt.app_entries:
        if buf[entry.offset] == espimage.MAGIC:
            app_off = entry.offset
            break
    if app_off is None:
        raise ConvertError("app 分区里没有有效镜像（magic 0xE9 不符）")
    info["app"] = espimage.EspImage(buf, app_off)

    # 哪块区域有真实数据
    end = max(info["bootloader"].image_end, info["app"].image_end)
    for entry in pt.entries:
        if entry.type == 0:
            seg = buf[entry.offset:entry.end]
            if any(b != 0xFF for b in seg[:0x1000]):
                end = max(end, entry.offset + 0x1000)
    info["data_end"] = end
    return info


def convert(src_path, dst_path, target_size, layout_name="ota",
            patch_bootloader=True, flash_freq="80MHz", flash_mode=None):
    """把 src_path 转成 target_size 字节的 merged bin 写到 dst_path。

    target_size: 目标 flash 字节数，如 0x1000000 (16MB)
    layout_name: 'ota' / 'single'
    """
    with open(src_path, "rb") as fh:
        buf = bytearray(fh.read())

    report = ConversionReport()
    report.source = src_path
    report.target = dst_path

    info = _scan_layout(buf)
    boot, app, pt = info["bootloader"], info["app"], info["partition"]

    report.act("识别到分区表 %d 项，需要 flash >= 0x%X" % (
        len(pt.entries), pt.flash_required))
    report.act("bootloader @0x%X，app @0x%X" % (boot.offset, app.offset))

    if info["data_end"] > target_size:
        raise ConvertError(
            "固件数据到 0x%X，超出目标容量 0x%X，无法装下"
            % (info["data_end"], target_size))

    size_name = espimage.FLASH_SIZES.get(target_size.bit_length() - 21, None)
    if target_size not in (0x100000, 0x200000, 0x400000, 0x800000,
                           0x1000000, 0x2000000, 0x4000000, 0x8000000):
        raise ConvertError("不支持的目标容量: 0x%X" % target_size)
    target_size_label = espimage.FLASH_SIZES[
        {0x100000: 0x0, 0x200000: 0x1, 0x400000: 0x2, 0x800000: 0x3,
         0x1000000: 0x4, 0x2000000: 0x5, 0x4000000: 0x6, 0x8000000: 0x7}[target_size]]

    # ---- 1. 镜像头 flash 配置 ----
    for tag, img in (("bootloader", boot), ("app", app)):
        old, new = espimage.set_flash_config(
            img, flash_size=target_size_label, flash_freq=flash_freq,
            flash_mode=flash_mode)
        report.act("%s 头 flash 配置 0x%02X/0x%02X -> 0x%02X/0x%02X "
                   "(mode=%s size=%s freq=%s)" % (
                       tag, old[0], old[1], new[0], new[1],
                       img.flash_mode, img.flash_size, img.flash_freq))

    # ---- 2. 重建分区表 ----
    new_pt = partition.layout(layout_name, target_size)
    errors, _ = new_pt.check()
    if errors:
        raise ConvertError("生成的分区表不合法: %s" % "; ".join(errors))
    new_pt.write_to(buf, pt.table_offset)
    report.act("分区表重建为 layout=%s，%d 项，末尾 0x%X" % (
        layout_name, len(new_pt.entries), new_pt.flash_required))
    report.act("分区表 MD5 已重算: %s" % new_pt.calc_md5.hex())

    # ---- 3. 镜像自洽 ----
    boot = espimage.EspImage(buf, boot.offset)
    old_ck, new_ck = espimage.fix_checksum(boot)
    report.act("bootloader 校验和 0x%02X -> 0x%02X" % (old_ck, new_ck))
    espimage.fix_hash(boot)
    report.act("bootloader appended sha256 已重算: %s" % boot.hash_stored.hex())

    app = espimage.EspImage(buf, app.offset)
    old_ck, new_ck = espimage.fix_checksum(app)
    report.act("app 校验和 0x%02X -> 0x%02X" % (old_ck, new_ck))
    espimage.fix_hash(app)
    report.act("app appended sha256 已重算: %s" % app.hash_stored.hex())

    # ---- 4. 输出 ----
    out = bytearray(b"\xFF" * target_size)
    n = min(target_size, len(buf))
    out[:n] = buf[:n]

    with open(dst_path, "wb") as fh:
        fh.write(out)

    report.data_end = info["data_end"]
    report.act("输出 %d B (%.2f MiB)" % (len(out), len(out) / 1048576.0))
    return report, new_pt


def convert_ota_image(src_path, dst_path, target_size, flash_freq="80MHz"):
    """裸 app / OTA 镜像：只改 flash size 并重算 hash。"""
    with open(src_path, "rb") as fh:
        buf = bytearray(fh.read())

    img = espimage.EspImage(buf, 0)
    label = espimage.FLASH_SIZES[
        {0x100000: 0x0, 0x200000: 0x1, 0x400000: 0x2, 0x800000: 0x3,
         0x1000000: 0x4, 0x2000000: 0x5, 0x4000000: 0x6, 0x8000000: 0x7}[target_size]]

    report = ConversionReport()
    report.source = src_path
    report.target = dst_path

    old, new = espimage.set_flash_config(
        img, flash_size=label, flash_freq=flash_freq)
    report.act("头 flash 配置 0x%02X/0x%02X -> 0x%02X/0x%02X (size=%s)" % (
        old[0], old[1], new[0], new[1], img.flash_size))

    espimage.fix_checksum(img)
    espimage.fix_hash(img)
    report.act("校验和 0x%02X，appended sha256 已重算" % img.checksum_stored)
    report.act("镜像长度 %d B，未被截断" % len(buf))

    with open(dst_path, "wb") as fh:
        fh.write(buf)
    report.data_end = len(buf)
    return report
