# -*- coding: utf-8 -*-
"""ESP-IDF 分区表：解析、校验、生成。

表项 32 字节：
    0x00  2  magic 0xAA50
    0x02  1  type      0=app 1=data
    0x03  1  subtype
    0x04  4  offset
    0x08  4  size
    0x0C  16 label (NUL 结尾)
    0x1C  4  flags
表尾：0xEB 0xEB + 14 字节 0xFF + 16 字节 MD5(全部表项)
"""
import hashlib
import struct

ENTRY_MAGIC = 0x50AA
ENTRY_LEN = 32
MD5_MARKER = b"\xEB\xEB"
TABLE_MAX = 0x1000

APP_SUBTYPES = {0x00: "factory", 0x10: "ota_0", 0x11: "ota_1", 0x20: "test"}
DATA_SUBTYPES = {
    0x00: "otadata", 0x01: "phy", 0x02: "nvs", 0x03: "coredump",
    0x04: "nvs_keys", 0x05: "efuse", 0x06: "undefined",
    0x80: "esphttpd", 0x81: "fat", 0x82: "spiffs", 0x83: "littlefs",
}


class PartitionError(Exception):
    pass


class PartitionEntry(object):
    __slots__ = ("type", "subtype", "offset", "size", "label", "flags")

    def __init__(self, ptype, subtype, offset, size, label, flags=0):
        self.type = ptype
        self.subtype = subtype
        self.offset = offset
        self.size = size
        self.label = label
        self.flags = flags

    @property
    def type_name(self):
        return {0: "app", 1: "data"}.get(self.type, "0x%X" % self.type)

    @property
    def subtype_name(self):
        table = APP_SUBTYPES if self.type == 0 else DATA_SUBTYPES
        return table.get(self.subtype, "0x%02X" % self.subtype)

    @property
    def end(self):
        return self.offset + self.size

    def pack(self):
        raw = bytearray(ENTRY_LEN)
        struct.pack_into("<HBBII", raw, 0, ENTRY_MAGIC, self.type, self.subtype,
                         self.offset, self.size)
        label = self.label.encode("ascii")[:16]
        raw[0x0C:0x0C + len(label)] = label
        struct.pack_into("<I", raw, 0x1C, self.flags)
        return bytes(raw)

    def __repr__(self):
        return "<%s/%s %s @0x%X +0x%X>" % (
            self.type_name, self.subtype_name, self.label, self.offset, self.size)


class PartitionTable(object):
    def __init__(self, entries, table_offset=0x8000):
        self.entries = list(entries)
        self.table_offset = table_offset
        self.stored_md5 = None
        self.calc_md5 = None

    # ---------- 解析 ----------
    @classmethod
    def parse(cls, buf, table_offset=0x8000):
        entries = []
        pos = table_offset
        while True:
            if pos + ENTRY_LEN > len(buf):
                break
            magic = struct.unpack_from("<H", buf, pos)[0]
            if magic != ENTRY_MAGIC:
                break
            ptype, subtype = buf[pos + 2], buf[pos + 3]
            offset, size = struct.unpack_from("<II", buf, pos + 4)
            label = bytes(buf[pos + 0x0C:pos + 0x1C]).split(b"\x00")[0].decode(
                "ascii", "replace")
            flags = struct.unpack_from("<I", buf, pos + 0x1C)[0]
            entries.append(PartitionEntry(ptype, subtype, offset, size, label, flags))
            pos += ENTRY_LEN

        if not entries:
            raise PartitionError("0x%X 处没有找到分区表（magic 不符）" % table_offset)

        table = cls(entries, table_offset)
        raw = bytes(buf[table_offset:table_offset + ENTRY_LEN * len(entries)])
        table.calc_md5 = hashlib.md5(raw).digest()

        # 表尾
        tail = pos
        if tail + 32 <= len(buf):
            marker = bytes(buf[tail:tail + 2])
            if marker == MD5_MARKER:
                table.stored_md5 = bytes(buf[tail + 16:tail + 32])
        return table

    # ---------- 属性 ----------
    @property
    def md5_ok(self):
        if self.stored_md5 is None:
            return None
        return self.stored_md5 == self.calc_md5

    @property
    def app_entries(self):
        return [e for e in self.entries if e.type == 0]

    @property
    def ota_entries(self):
        return [e for e in self.entries if e.type == 0 and e.subtype >= 0x10]

    @property
    def has_ota(self):
        return len(self.ota_entries) >= 2

    @property
    def has_otadata(self):
        return any(e.type == 1 and e.subtype == 0x00 for e in self.entries)

    @property
    def flash_required(self):
        return max(e.end for e in self.entries)

    def by_label(self, label):
        for e in self.entries:
            if e.label == label:
                return e
        return None

    # ---------- 校验 ----------
    def check(self):
        """返回 (errors, warnings) 列表。"""
        errors, warnings = [], []

        # 1) 重叠
        ordered = sorted(self.entries, key=lambda e: e.offset)
        for prev, cur in zip(ordered, ordered[1:]):
            if cur.offset < prev.end:
                errors.append("分区重叠: %s(0x%X..0x%X) 与 %s(0x%X..0x%X)" % (
                    prev.label, prev.offset, prev.end,
                    cur.label, cur.offset, cur.end))

        # 2) 对齐
        for e in self.entries:
            if e.offset % 0x1000:
                errors.append("%s 偏移 0x%X 未按 4KB 对齐" % (e.label, e.offset))
            if e.size % 0x1000:
                warnings.append("%s 大小 0x%X 未按 4KB 对齐" % (e.label, e.size))
            if e.size == 0:
                errors.append("%s 大小为 0" % e.label)

        # 3) 必须项
        if not self.app_entries:
            errors.append("没有任何 app 分区")
        if self.has_ota and not self.has_otadata:
            warnings.append("有 ota_0/ota_1 但缺少 otadata 分区，OTA 无法工作")
        if self.has_otadata and not self.has_ota:
            warnings.append("有 otadata 但没有 ota_0/ota_1")

        # 4) 名称重复
        seen = set()
        for e in self.entries:
            if e.label in seen:
                errors.append("分区名重复: %s" % e.label)
            seen.add(e.label)

        return errors, warnings

    def to_text(self):
        lines = []
        lines.append("分区表 @0x%X，%d 项，所需 flash >= 0x%X (%.2f MiB)" % (
            self.table_offset, len(self.entries), self.flash_required,
            self.flash_required / 1048576.0))
        if self.stored_md5:
            lines.append("  表尾 MD5 存储 %s / 计算 %s  -> %s" % (
                self.stored_md5.hex(), self.calc_md5.hex(),
                "OK" if self.md5_ok else "不符"))
        else:
            lines.append("  表尾 MD5: 缺失")
        lines.append("")
        lines.append("  %-12s %-6s %-9s %-10s %-10s %s" % (
            "label", "type", "subtype", "offset", "size", "end"))
        for e in self.entries:
            lines.append("  %-12s %-6s %-9s 0x%08X 0x%08X 0x%08X" % (
                e.label, e.type_name, e.subtype_name, e.offset, e.size, e.end))
        return "\n".join(lines)

    def pack(self, table_size=TABLE_MAX):
        body = b"".join(e.pack() for e in self.entries)
        md5 = hashlib.md5(body).digest()
        blob = body + MD5_MARKER + b"\xFF" * 14 + md5
        if len(blob) > table_size:
            raise PartitionError("分区表超出 0x%X 字节" % table_size)
        return blob + b"\xFF" * (table_size - len(blob))

    def write_to(self, buf, table_offset=None):
        off = self.table_offset if table_offset is None else table_offset
        blob = self.pack()
        buf[off:off + len(blob)] = blob
        self.table_offset = off
        body = b"".join(e.pack() for e in self.entries)
        self.calc_md5 = hashlib.md5(body).digest()
        self.stored_md5 = self.calc_md5
        return blob


# --------------------------------------------------------------------------
# 预置布局
# --------------------------------------------------------------------------

def _e(label, ptype, subtype, offset, size_mb=None, size=None):
    s = size if size is not None else int(round(size_mb * 1048576))
    return PartitionEntry(ptype, subtype, offset, s, label)


def layout(name, flash_size=0x1000000):
    """生成预置分区表；装不下就抛 PartitionError，绝不返回越界的表。

    name: 'ota'      双 OTA + 剩余 fat
          'single'   单 factory + 剩余 fat
          'ota-small' 小容量（8MB）
    """
    mb = flash_size
    if name == "auto":
        return auto_layout(mb)
    table = _layout_raw(name, mb)
    _assert_fits(table, name, mb)
    return table


def _assert_fits(table, name, flash_size):
    for entry in table.entries:
        if entry.size <= 0:
            raise PartitionError(
                "布局 %s 在 %s 下装不下：%s 大小算出来是 %d 字节。"
                "换用更小的布局（如 ota-small / single）或增大容量。"
                % (name, _fmt(flash_size), entry.label, entry.size))
        if entry.end > flash_size:
            raise PartitionError(
                "布局 %s 在 %s 下越界：%s 结束于 0x%X，超出 flash 0x%X。"
                "换用更小的布局（如 ota-small / single）或增大容量。"
                % (name, _fmt(flash_size), entry.label, entry.end, flash_size))
    errors, _ = table.check()
    if errors:
        raise PartitionError("布局 %s 在 %s 下不合法：%s"
                             % (name, _fmt(flash_size), "; ".join(errors)))


def _fmt(bytes_size):
    return "%.0fMB" % (bytes_size / 1048576.0) if bytes_size % 1048576 == 0         else "0x%X" % bytes_size


def _layout_raw(name, mb):

    if name == "ota":
        # nvs 20K, otadata 8K, app0 4.5M, app1 4.5M, fat 剩余-64K, coredump 64K
        app_size = 0x480000
        app0 = 0x10000
        app1 = app0 + app_size
        fat = app1 + app_size
        coredump = mb - 0x10000
        return PartitionTable([
            _e("nvs", 1, 0x02, 0x9000, size=0x5000),
            _e("otadata", 1, 0x00, 0xE000, size=0x2000),
            _e("app0", 0, 0x10, app0, size=app_size),
            _e("app1", 0, 0x11, app1, size=app_size),
            _e("ffat", 1, 0x81, fat, size=(coredump - fat)),
            _e("coredump", 1, 0x03, coredump, size=0x10000),
        ])

    if name == "single":
        app_size = 0x480000
        fat = 0x10000 + app_size
        return PartitionTable([
            _e("nvs", 1, 0x02, 0x9000, size=0x5000),
            _e("factory", 0, 0x00, 0x10000, size=app_size),
            _e("ffat", 1, 0x81, fat, size=((mb - fat) & ~0xFFF)),
        ])

    if name == "ota-small":
        # 8MB 用：nvs 20K / otadata 8K / app0 2M / app1 2M / fat 剩余 / coredump 64K
        app_size = 0x200000
        app0 = 0x10000
        app1 = app0 + app_size
        fat = app1 + app_size
        coredump = mb - 0x10000
        return PartitionTable([
            _e("nvs", 1, 0x02, 0x9000, size=0x5000),
            _e("otadata", 1, 0x00, 0xE000, size=0x2000),
            _e("app0", 0, 0x10, app0, size=app_size),
            _e("app1", 0, 0x11, app1, size=app_size),
            _e("ffat", 1, 0x81, fat, size=(coredump - fat)),
            _e("coredump", 1, 0x03, coredump, size=0x10000),
        ])

    raise PartitionError("未知布局: %s" % name)


def auto_layout(mb, app_size_hint=None, prefer="ota"):
    """按容量自动算布局，保证不越界。app 槽大小取「装得下的最大值」。

    app_size_hint: 已知镜像长度，用来保证至少能装下它。
    """
    app0 = 0x10000               # nvs + otadata 占住前 64K
    coredump = 0x10000
    fat_min = 0x80000            # 给文件区至少留 512K
    tail = coredump + fat_min

    usable = mb - app0 - tail
    if usable < 0x80000:
        raise PartitionError(
            "flash 太小（%s），连一个 512K 的 app 槽都放不下" % _fmt(mb))

    slot_cap = 0x480000          # 单个 app 槽上限 4.5MB，与常见的 app5M 方案一致

    def slot_for(dual):
        raw = usable // (2 if dual else 1)
        return min(raw, slot_cap) & ~0xFFFF     # 64K 对齐

    dual = prefer in ("ota", "ota-small")
    slot = slot_for(dual)

    if app_size_hint:
        need = (app_size_hint + 0xFFFF) & ~0xFFFF
        if need > slot:
            if dual and need <= slot_for(False):
                dual = False
                slot = slot_for(False)
            else:
                raise PartitionError(
                    "镜像 %d B 需要至少 %d B 的 app 槽；%s 上最多只能给 %d B"
                    % (app_size_hint, need, _fmt(mb), slot))

    entries = [_e("nvs", 1, 0x02, 0x9000, size=0x5000),
               _e("otadata", 1, 0x00, 0xE000, size=0x2000)]
    if dual:
        entries.append(_e("app0", 0, 0x10, app0, size=slot))
        entries.append(_e("app1", 0, 0x11, app0 + slot, size=slot))
        fat_start = app0 + 2 * slot
    else:
        entries.append(_e("factory", 0, 0x00, app0, size=slot))
        fat_start = app0 + slot

    fat_size = ((mb - coredump) - fat_start) & ~0xFFF
    if fat_size < 0x10000:
        raise PartitionError(
            "布局 auto 在 %s 下没有空间留给文件区（只剩 %d B）" % (_fmt(mb), fat_size))
    entries.append(_e("ffat", 1, 0x81, fat_start, size=fat_size))
    entries.append(_e("coredump", 1, 0x03, mb - coredump, size=coredump))

    table = PartitionTable(entries)
    _assert_fits(table, "auto", mb)
    return table


LAYOUT_NAMES = ["auto", "ota", "single", "ota-small"]
