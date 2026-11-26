# -*- coding: utf-8 -*-
"""整包体检：把“能不能刷、刷了能不能启动”拆成一组可判定的检查项。

检查分三个等级：
    PASS  通过
    WARN  可以刷，但有隐患（例如 fat 分区挂载时会越界）
    FAIL  不能刷 / 刷了起不来
"""
import hashlib

from . import espimage
from . import filesystem
from . import partition


class Check(object):
    def __init__(self, name, level, message, detail=""):
        self.name = name
        self.level = level        # PASS / WARN / FAIL
        self.message = message
        self.detail = detail

    def __repr__(self):
        return "[%s] %s: %s" % (self.level, self.name, self.message)


class Report(object):
    def __init__(self):
        self.checks = []
        self.info = {}
        self.file_path = None
        self.file_size = 0
        self.sha256 = None

    def add(self, name, level, message, detail=""):
        self.checks.append(Check(name, level, message, detail))

    @property
    def failures(self):
        return [c for c in self.checks if c.level == "FAIL"]

    @property
    def warnings(self):
        return [c for c in self.checks if c.level == "WARN"]

    @property
    def ok(self):
        return not self.failures

    @property
    def verdict(self):
        if self.failures:
            return "不可用"
        if self.warnings:
            return "可用（有隐患）"
        return "可用"

    def to_text(self, verbose=True):
        lines = []
        lines.append("=" * 68)
        lines.append("固件体检报告")
        lines.append("=" * 68)
        lines.append("文件    : %s" % self.file_path)
        lines.append("大小    : %d B (%.2f MiB)" % (
            self.file_size, self.file_size / 1048576.0))
        lines.append("SHA256  : %s" % self.sha256)
        lines.append("")

        # 概要
        lines.append("结构识别:")
        for key in ("type", "chip", "bootloader", "app", "partition"):
            if key in self.info:
                lines.append("  %-12s %s" % (key + ":", self.info[key]))
        lines.append("")

        # 检查项
        lines.append("检查项:")
        width = max([len(c.name) for c in self.checks] + [8])
        for c in self.checks:
            mark = {"PASS": "[ OK ]", "WARN": "[WARN]", "FAIL": "[FAIL]"}[c.level]
            lines.append("  %s %-*s %s" % (mark, width, c.name, c.message))
            if verbose and c.detail:
                for line in c.detail.splitlines():
                    lines.append("          %s" % line)
        lines.append("")

        # 结论
        lines.append("-" * 68)
        lines.append("结论: %s   (FAIL %d / WARN %d)" % (
            self.verdict, len(self.failures), len(self.warnings)))
        lines.append("-" * 68)
        return "\n".join(lines)


# --------------------------------------------------------------------------

def check_file(path, target_flash=None, verbose=True):
    with open(path, "rb") as fh:
        buf = bytearray(fh.read())

    rpt = Report()
    rpt.file_path = path
    rpt.file_size = len(buf)
    rpt.sha256 = hashlib.sha256(bytes(buf)).hexdigest()

    # ---- 是整包还是裸镜像 ----
    if buf[0] == espimage.MAGIC:
        rpt.info["type"] = "裸镜像 (app/bootloader，需写到指定偏移)"
        _check_single_image(buf, rpt, target_flash)
    elif len(buf) > 0x8000 and buf[0] == 0xFF:
        rpt.info["type"] = "整包 merged bin (从 0x0 写入)"
        _check_merged(buf, rpt, target_flash)
    else:
        rpt.add("文件类型", "FAIL", "既不是 0xE9 镜像也不是 0xFF 开头的整包")

    # ---- 尾部填充 ----
    last = len(buf) - 1
    while last >= 0 and buf[last] == 0xFF:
        last -= 1
    first = 0
    while first < len(buf) and buf[first] == 0xFF:
        first += 1
    rpt.add("数据范围", "PASS" if last > 0 else "FAIL",
            "0x%X .. 0x%X（其余为 0xFF 填充）" % (first, last))

    # ---- 容量匹配（只对整包有意义；裸镜像写到分区里，大小由分区决定）----
    if target_flash and rpt.info.get("type", "").startswith("整包"):
        if len(buf) > target_flash:
            rpt.add("容量匹配", "FAIL",
                    "文件 %d B 大于目标 flash %d B" % (len(buf), target_flash))
        elif len(buf) < target_flash:
            rpt.add("容量匹配", "WARN",
                    "文件 %d B 小于目标 flash %d B，写入后剩余区域保持原值"
                    % (len(buf), target_flash))
        else:
            rpt.add("容量匹配", "PASS",
                    "文件大小与目标 flash 一致 (%d B)" % target_flash)
    elif target_flash:
        rpt.add("容量匹配", "PASS",
                "裸镜像 %d B，目标 flash %d B，写入指定分区" % (len(buf), target_flash))
    return rpt


def _check_single_image(buf, rpt, target_flash):
    try:
        img = espimage.EspImage(buf, 0)
    except espimage.ImageError as exc:
        rpt.add("镜像结构", "FAIL", str(exc))
        return
    rpt.info["chip"] = "%s (id=%d)" % (img.chip_name, img.chip_id)
    rpt.info["app"] = "%s  segs=%d  entry=0x%08X  len=%d B" % (
        "app" if img.is_app else "bootloader/app",
        img.segment_count, img.entry_point, img.total_length)

    rpt.add("镜像结构", "PASS",
            "段数 %d，总长 0x%X" % (img.segment_count, img.total_length))

    # 完整性
    rpt.add("段校验和", "PASS" if img.checksum_ok else "FAIL",
            "存储 0x%02X / 计算 0x%02X" % (img.checksum_stored, img.checksum_calc))
    if img.hash_appended:
        rpt.add("追加 SHA256", "PASS" if img.hash_ok else "FAIL",
                "镜像内部哈希%s" % ("自洽" if img.hash_ok else "不符（被改过但没重算）"),
                detail=("存储 %s\n计算 %s" % (img.hash_stored.hex(),
                                              img.calc_hash().hex())) if not img.hash_ok else "")
    else:
        rpt.add("追加 SHA256", "WARN", "镜像没有 appended sha256，bootloader 只校验段校验和")

    # flash size 与目标是否一致
    if target_flash:
        want_code = espimage.size_code_for(target_flash)
        if img.flash_size_code == want_code:
            rpt.add("头 flash size", "PASS", "%s 与目标一致" % img.flash_size)
        else:
            rpt.add("头 flash size", "WARN",
                    "头里写 %s，目标是 %s" % (
                        img.flash_size,
                        espimage.FLASH_SIZES[want_code]),
                    detail="不致命（IDF 只按头配置 MMU 映射范围），但建议改成一致")

    # app_desc
    desc = img.app_description()
    if desc:
        rpt.add("app 描述", "PASS",
                "%s / %s / IDF %s" % (desc["project_name"], desc["version"],
                                      desc["idf_ver"]))
        if desc["secure_version"]:
            rpt.add("secure version", "WARN",
                    "secure_version=%d，若设备 eFuse 已烧高版本会被拒" % desc["secure_version"])

    # 裸镜像没有分区表，但 app 自身的能力/依赖同样要说清楚
    _check_app_capabilities(bytes(buf[:img.image_end]), img, rpt)


def _check_app_capabilities(app_bytes, img, rpt):
    """裸镜像专属：说明 app 自身的 OTA / 文件系统依赖与最小分区要求。

    这些检查不需要分区表，所以裸镜像和整包都能给；整包多出来的是
    「分区表 / bootloader / 槽位 / otadata / 越界」那些物理上只有整包才有的项。
    """
    if not app_bytes:
        return

    # 1) OTA 逻辑
    has_ota = (b"esp_ota_begin" in app_bytes and
               b"esp_ota_get_next_update_partition" in app_bytes)
    if has_ota:
        rpt.add("OTA 逻辑", "PASS",
                "固件带 OTA；目标分区表必须有 2 个 OTA 槽 + otadata 才能持续更新")
    else:
        rpt.add("OTA 逻辑", "PASS", "固件不含 OTA 逻辑，单槽 factory 即可")

    # 2) 文件系统依赖
    linked = filesystem.linked_filesystems(app_bytes)
    if linked:
        rpt.add("文件系统依赖", "PASS",
                "app 链接了 %s；目标分区表需提供对应数据分区，否则挂载失败" %
                "、".join(linked))
    else:
        rpt.add("文件系统依赖", "PASS", "app 未链接文件系统，不需要额外数据分区")

    # 3) 最小 app 分区
    rpt.add("最小 app 分区", "PASS",
            "app 占 %d B (%.2f MiB)，目标 app 分区至少要有这么大" %
            (img.total_length, img.total_length / 1048576.0))


def _check_merged(buf, rpt, target_flash):
    # 分区表
    try:
        pt = partition.PartitionTable.parse(buf, 0x8000)
    except partition.PartitionError as exc:
        rpt.add("分区表", "FAIL", str(exc))
        return

    rpt.info["partition"] = "%d 项，末尾 0x%X (%.2f MiB)，MD5 %s" % (
        len(pt.entries), pt.flash_required, pt.flash_required / 1048576.0,
        pt.calc_md5.hex()[:16])

    if pt.md5_ok is None:
        rpt.add("分区表 MD5", "WARN", "表尾没有 MD5 标记")
    else:
        rpt.add("分区表 MD5", "PASS" if pt.md5_ok else "FAIL",
                "存储 %s / 计算 %s" % (pt.stored_md5.hex()[:16],
                                      pt.calc_md5.hex()[:16]))

    errors, warnings = pt.check()
    if errors:
        rpt.add("分区表合法性", "FAIL", "; ".join(errors))
    else:
        rpt.add("分区表合法性", "PASS", "无重叠、对齐正确、必需项齐全")
    for w in warnings:
        rpt.add("分区表提示", "WARN", w)

    # 分区表 vs 文件大小
    if pt.flash_required > len(buf):
        rpt.add("分区表 vs 容量", "FAIL",
                "分区表要求 0x%X，文件只有 0x%X" % (pt.flash_required, len(buf)))
    else:
        rpt.add("分区表 vs 容量", "PASS",
                "分区表末尾 0x%X <= 文件 0x%X" % (pt.flash_required, len(buf)))

    # 分区表 vs 目标 flash
    if target_flash:
        if pt.flash_required > target_flash:
            rpt.add("分区表 vs 目标", "FAIL",
                    "分区表需要 0x%X，目标 flash 只有 0x%X —— 越界分区在启动时会被丢弃"
                    % (pt.flash_required, target_flash),
                    detail="需要重建分区表（用本工具的转换功能）")
        else:
            rpt.add("分区表 vs 目标", "PASS",
                    "全部 %d 项都落在 0x%X 以内" % (len(pt.entries), target_flash))

    # bootloader
    boot_off = None
    for off in espimage.find_images(buf, 0x1000, 0x8000):
        boot_off = off
        break
    if boot_off is None:
        rpt.add("bootloader", "FAIL", "0x1000..0x8000 之间没有有效镜像")
    else:
        boot = espimage.EspImage(buf, boot_off)
        rpt.info["bootloader"] = "@0x%X  %s  segs=%d  len=%d B" % (
            boot_off, boot.chip_name, boot.segment_count, boot.total_length)
        ok = boot.checksum_ok and (boot.hash_ok is not False)
        rpt.add("bootloader 完整性", "PASS" if ok else "FAIL",
                "校验和 0x%02X %s，sha256 %s" % (
                    boot.checksum_stored,
                    "OK" if boot.checksum_ok else "不符",
                    "OK" if boot.hash_ok else ("不符" if boot.hash_ok is False else "无")))
        if target_flash:
            want = espimage.size_code_for(target_flash)
            if boot.flash_size_code != want:
                rpt.add("bootloader 头 size", "WARN",
                        "写的是 %s，目标 %s" % (
                            boot.flash_size, espimage.FLASH_SIZES[want]))
            else:
                rpt.add("bootloader 头 size", "PASS", boot.flash_size)

    # app
    app_off = None
    for entry in pt.app_entries:
        if len(buf) > entry.offset and buf[entry.offset] == espimage.MAGIC:
            app_off = entry.offset
            rpt.info["app"] = "%s @0x%X (%s)" % (entry.label, entry.offset, entry.subtype_name)
            break
    if app_off is None:
        rpt.add("app 镜像", "FAIL", "所有 app 分区都是空的（0xFF），刷了起不来")
    else:
        app = espimage.EspImage(buf, app_off)
        ok = app.checksum_ok and (app.hash_ok is not False)
        rpt.add("app 完整性", "PASS" if ok else "FAIL",
                "校验和 0x%02X %s，sha256 %s" % (
                    app.checksum_stored,
                    "OK" if app.checksum_ok else "不符",
                    "OK" if app.hash_ok else ("不符" if app.hash_ok is False else "无")))
        # app 是否装得下分区
        for e in pt.app_entries:
            if e.offset == app_off:
                if app.total_length > e.size:
                    rpt.add("app vs 分区", "FAIL",
                            "app %d B 大于分区 %s 的 %d B" % (
                                app.total_length, e.label, e.size))
                else:
                    rpt.add("app vs 分区", "PASS",
                            "app %d B / 分区 %s %d B（余 %d B）" % (
                                app.total_length, e.label, e.size,
                                e.size - app.total_length))
                break
        desc = app.app_description()
        if desc:
            rpt.add("app 版本", "PASS", "%s / %s / %s %s / IDF %s" % (
                desc["project_name"], desc["version"], desc["date"],
                desc["time"], desc["idf_ver"]))

    # OTA 持续更新能力：这是"能不能一直升级"的判定，不只是"能不能启动"
    _check_ota_capability(buf, pt, rpt)

    # 文件系统分区：先看固件到底有没有链接文件系统，再看内容
    _check_filesystem_partition(buf, pt, rpt, app_off)
    return


def _check_ota_capability(buf, pt, rpt):
    """判定固件能否持续 OTA 更新（双槽 + otadata 才能交替升级、失败可回滚）。"""
    ota_slots = [e for e in pt.app_entries if e.subtype >= 0x10]
    ota_slots.sort(key=lambda e: e.offset)
    otadata = pt.by_label("otadata") or next(
        (e for e in pt.entries if e.type == 1 and e.subtype == 0), None)

    # 1) 固件是否真的带 OTA 逻辑（只有 app 里找得到 esp_ota_* 才谈得上 OTA）
    app_off = None
    for e in pt.app_entries:
        if len(buf) > e.offset and buf[e.offset] == espimage.MAGIC:
            app_off = e.offset
            break
    app_bytes = b""
    if app_off is not None:
        try:
            app_bytes = bytes(buf[app_off:espimage.EspImage(buf, app_off).image_end])
        except espimage.ImageError:
            pass
    has_ota_code = (b"esp_ota_begin" in app_bytes and
                    b"esp_ota_get_next_update_partition" in app_bytes)

    if not has_ota_code:
        rpt.add("OTA 能力", "PASS", "固件不含 OTA 逻辑，无需双槽")
        return

    # 2) 固件带 OTA，就必须有双槽 + otadata
    if len(ota_slots) < 2:
        rpt.add("OTA 能力", "FAIL",
                "固件带 OTA 但只有 %d 个 OTA 槽 —— 单槽更新失败会变砖，"
                "无法交替升级/回滚。必须用双槽布局（ota/auto）"
                % len(ota_slots))
        return

    if otadata is None:
        rpt.add("OTA 能力", "FAIL",
                "有双 OTA 槽但缺 otadata 分区，OTA 无法记录启动槽。"
                "必须用带 otadata 的布局")
        return

    # 3) 双槽齐全，模拟 IDF 选槽逻辑
    seq = None
    if len(buf) > otadata.offset + 4:
        head = bytes(buf[otadata.offset:otadata.offset + 32])
        if head != b"\xFF" * 32:
            seq = int.from_bytes(head[:4], "little")
    cur = {1: ota_slots[0], 2: ota_slots[1]}.get(seq, ota_slots[0])
    nxt = ota_slots[1] if cur is ota_slots[0] else ota_slots[0]

    if seq is None:
        rpt.add("OTA 能力", "PASS",
                "双槽完整（%s @0x%X + %s @0x%X）+ otadata；"
                "首次启动选 %s，之后交替更新" % (
                    ota_slots[0].label, ota_slots[0].offset,
                    ota_slots[1].label, ota_slots[1].offset,
                    ota_slots[0].label))
    else:
        rpt.add("OTA 能力", "PASS",
                "双槽完整 + otadata；当前启动 %s，下次 OTA 写入 %s @0x%X，"
                "可一直更新且失败可回滚" % (cur.label, nxt.label, nxt.offset))


def _check_filesystem_partition(buf, pt, rpt, app_off):
    """fat/spiffs/littlefs 分区：结合固件的文件系统链接情况给结论。

    关键逻辑：分区存在 ≠ 固件会用。app 里没有 FatFS 符号的分区是死区，
    缩小它不会丢数据，不该吓人。
    """
    fs_entries = [e for e in pt.entries
                  if e.type == 1 and e.subtype in (0x81, 0x82, 0x83)]
    if not fs_entries:
        return

    # app 镜像的字节区间用于符号扫描
    app_bytes = b""
    if app_off is not None:
        try:
            img = espimage.EspImage(buf, app_off)
            app_bytes = bytes(buf[app_off:img.image_end])
        except espimage.ImageError:
            app_bytes = b""

    linked = filesystem.linked_filesystems(app_bytes) if app_bytes else []

    for entry in fs_entries:
        if entry.end > len(buf):
            rpt.add("%s 分区" % entry.label, "FAIL",
                    "分区 0x%X..0x%X 超出文件范围" % (entry.offset, entry.end))
            continue

        head = bytes(buf[entry.offset:entry.offset + 512])
        blank = head == b"\xFF" * 512
        fs_kind = {0x81: "fatfs", 0x82: "spiffs", 0x83: "littlefs"}.get(
            entry.subtype, "?")

        if app_bytes and fs_kind not in linked:
            # 固件没链接对应文件系统 —— 这个分区是死区
            rpt.add("%s 分区" % entry.label, "PASS",
                    "固件未链接 %s，此分区不会被挂载（死区，%s）" % (
                        fs_kind,
                        "内容为空" if blank else "有残留数据但无人读取"))
            rpt.add("%s 使用" % entry.label, "PASS",
                    "该分区 %d KB 为死区，可整块回收给别的分区，不丢文件"
                    % (entry.size // 1024))
            continue

        # 固件确实链接了文件系统，这才需要关心内容
        if blank:
            rpt.add("%s 分区" % entry.label, "WARN",
                    "固件已链接 %s，但 %s 未格式化（全 0xFF）；"
                    "首次挂载会格式化，原有数据为空不丢东西" % (fs_kind, entry.label))
        else:
            rpt.add("%s 分区" % entry.label, "PASS",
                    "固件已链接 %s，分区内有文件系统数据" % fs_kind)
            rpt.add("%s 数据" % entry.label, "WARN",
                    "该分区有 %d KB 实际数据；如果转换时缩小它，这些文件会丢" % (
                        entry.size // 1024))


def check_pair(app_path, full_path):
    """检查 app 镜像与整包的 app 段是否一致。"""
    with open(app_path, "rb") as fh:
        app = fh.read()
    with open(full_path, "rb") as fh:
        full = fh.read()
    try:
        pt = partition.PartitionTable.parse(bytearray(full), 0x8000)
    except partition.PartitionError:
        return False, "整包里没有分区表"
    for e in pt.app_entries:
        if full[e.offset:e.offset + len(app)] == app:
            return True, "app 与整包 %s 段逐字节一致 @0x%X" % (e.label, e.offset)
    return False, "app 与整包任何 app 段都不一致"
