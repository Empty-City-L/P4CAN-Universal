# -*- coding: utf-8 -*-
"""ESP 镜像（image）结构解析与校验。

覆盖 ESP-IDF 的 bootloader / app / OTA app 三种镜像：

    偏移  长度  字段
    0x00  1      magic 0xE9
    0x01  1      段数 (1..16)
    0x02  1      flash mode: 0=QIO 1=QOUT 2=DIO 3=DOUT
    0x03  1      (flash size << 4) | flash freq
    0x04  4      入口地址
    0x08  1      wp_pin
    0x09  3      spi_pin_drv
    0x0C  2      chip_id
    0x0E  1      min_chip_rev (legacy)
    0x0F  2      min_chip_rev_full
    0x11  2      max_chip_rev_full
    0x13  4      reserved
    0x17  1      hash_appended
    0x18  ...    段表 + 段数据
    ...   1      段数据校验和
    ...   pad    对齐到 16
    ...   32     appended sha256（hash_appended=1 时）
"""
import hashlib
import struct

MAGIC = 0xE9
HEADER_LEN = 24

FLASH_MODES = ["QIO", "QOUT", "DIO", "DOUT"]
FLASH_SIZES = {
    0x0: "1MB", 0x1: "2MB", 0x2: "4MB", 0x3: "8MB",
    0x4: "16MB", 0x5: "32MB", 0x6: "64MB", 0x7: "128MB",
}
FLASH_SIZE_CODES = {v: k for k, v in FLASH_SIZES.items()}

# 容量字节数 -> 镜像头 size code
BYTES_TO_SIZE_CODE = {
    0x100000: 0x0, 0x200000: 0x1, 0x400000: 0x2, 0x800000: 0x3,
    0x1000000: 0x4, 0x2000000: 0x5, 0x4000000: 0x6, 0x8000000: 0x7,
}
SIZE_CODE_TO_BYTES = {v: k for k, v in BYTES_TO_SIZE_CODE.items()}


def size_code_for(bytes_size):
    """容量字节数 -> size code；不认识就抛 ValueError。"""
    if bytes_size not in BYTES_TO_SIZE_CODE:
        raise ValueError(
            "不支持的 flash 容量 0x%X（支持 1/2/4/8/16/32/64/128 MB）" % bytes_size)
    return BYTES_TO_SIZE_CODE[bytes_size]


def size_label_for(bytes_size):
    return FLASH_SIZES[size_code_for(bytes_size)]
FLASH_FREQS = {0x0: "40MHz", 0x1: "26MHz", 0x2: "20MHz", 0xF: "80MHz", 0x4: "80MHz"}
FLASH_FREQ_CODES = {"40MHz": 0x0, "26MHz": 0x1, "20MHz": 0x2, "80MHz": 0xF}

CHIP_IDS = {
    0x00: "ESP32", 0x02: "ESP32-S2", 0x05: "ESP32-C3", 0x09: "ESP32-S3",
    0x0C: "ESP32-C2", 0x0D: "ESP32-C6", 0x10: "ESP32-H2", 0x12: "ESP32-P4",
    0x13: "ESP32-C61", 0x17: "ESP32-C5", 0x18: "ESP32-H4",
}

# app_desc 结构（紧跟在 app 镜像头之后 0x20 处）
APP_DESC_MAGIC = 0xABCD5432
APP_DESC_OFFSET = 0x20


class ImageError(Exception):
    pass


class Segment(object):
    __slots__ = ("index", "load_addr", "length", "file_offset", "data_offset")

    def __init__(self, index, load_addr, length, file_offset):
        self.index = index
        self.load_addr = load_addr
        self.length = length
        self.file_offset = file_offset       # 段表项（8 字节）的文件偏移
        self.data_offset = file_offset + 8

    def __repr__(self):
        return "<Segment %d load=0x%08X len=0x%X>" % (
            self.index, self.load_addr, self.length)


class EspImage(object):
    """单个 ESP 镜像。offset 是它在整个 buffer 中的起始位置。"""

    def __init__(self, buf, offset=0):
        self.buf = buf
        self.offset = offset
        self.segments = []
        self._parse()

    # ---------- 解析 ----------
    def _parse(self):
        buf, off = self.buf, self.offset
        self.segments = []
        if off + HEADER_LEN > len(buf):
            raise ImageError("镜像头越界：文件不够长")
        if buf[off] != MAGIC:
            raise ImageError("magic 不对：0x%02X（应为 0xE9）" % buf[off])
        self.segment_count = buf[off + 1]
        if not 1 <= self.segment_count <= 16:
            raise ImageError("段数非法：%d" % self.segment_count)
        self.flash_mode_raw = buf[off + 2]
        self.flash_config = buf[off + 3]
        self.entry_point = struct.unpack_from("<I", buf, off + 4)[0]
        self.wp_pin = buf[off + 8]
        self.spi_pin_drv = bytes(buf[off + 9:off + 12])
        self.chip_id = struct.unpack_from("<H", buf, off + 12)[0]
        self.min_rev = buf[off + 14]
        self.min_rev_full = struct.unpack_from("<H", buf, off + 15)[0]
        self.max_rev_full = struct.unpack_from("<H", buf, off + 17)[0]
        self.hash_appended = buf[off + 23] == 0x01

        p = off + HEADER_LEN
        for i in range(self.segment_count):
            if p + 8 > len(buf):
                raise ImageError("段表越界")
            load_addr, length = struct.unpack_from("<II", buf, p)
            if load_addr > 0x60000000:
                raise ImageError("段 %d 加载地址可疑：0x%08X" % (i, load_addr))
            if length > 0x2000000:
                raise ImageError("段 %d 长度可疑：0x%X" % (i, length))
            if p + 8 + length > len(buf):
                raise ImageError("段 %d 数据越界" % i)
            self.segments.append(Segment(i, load_addr, length, p))
            p += 8 + length

        self.seg_end = p                       # 段数据结束位置
        self.checksum_calc = self._calc_checksum()

        if self.hash_appended:
            # sha256 起点按 16 字节对齐；校验和字节紧贴其前（IDF 就是这么排的）
            self.hash_offset = (p + 1 + 15) & ~15
            self.checksum_offset = self.hash_offset - 1
            self.hash_stored = bytes(buf[self.hash_offset:self.hash_offset + 32])
            self.image_end = self.hash_offset + 32
            self.padding = bytes(buf[p + 1:self.checksum_offset])
        else:
            self.hash_offset = None
            self.checksum_offset = p
            self.hash_stored = None
            self.image_end = p + 1
            self.padding = b""

        self.checksum_stored = buf[self.checksum_offset]
        self.total_length = self.image_end - off

    def _calc_checksum(self):
        ck = 0xEF
        for seg in self.segments:
            data = self.buf[seg.data_offset:seg.data_offset + seg.length]
            for byte in data:
                ck ^= byte
        return ck

    def calc_hash(self):
        if not self.hash_offset:
            return None
        return hashlib.sha256(bytes(self.buf[self.offset:self.hash_offset])).digest()

    # ---------- 属性 ----------
    @property
    def checksum_ok(self):
        return self.checksum_stored == self.checksum_calc

    @property
    def hash_ok(self):
        if not self.hash_appended:
            return None
        return self.hash_stored == self.calc_hash()

    @property
    def flash_mode(self):
        return FLASH_MODES[self.flash_mode_raw & 0x03]

    @property
    def flash_size_code(self):
        return (self.flash_config >> 4) & 0x0F

    @property
    def flash_size(self):
        return FLASH_SIZES.get(self.flash_size_code, "code=0x%X" % self.flash_size_code)

    @property
    def flash_freq_code(self):
        return self.flash_config & 0x0F

    @property
    def flash_freq(self):
        return FLASH_FREQS.get(self.flash_freq_code,
                               "code=0x%X" % self.flash_freq_code)

    @property
    def chip_name(self):
        return CHIP_IDS.get(self.chip_id, "unknown(0x%X)" % self.chip_id)

    @property
    def is_app(self):
        """app 镜像在 0x20 处有 app_desc"""
        pos = self.offset + APP_DESC_OFFSET
        if pos + 4 > len(self.buf):
            return False
        return struct.unpack_from("<I", self.buf, pos)[0] == APP_DESC_MAGIC

    def app_description(self):
        if not self.is_app:
            return None
        base = self.offset + APP_DESC_OFFSET
        get = lambda o, n: bytes(self.buf[base + o:base + o + n]).decode(
            "ascii", "replace").rstrip("\x00")
        return {
            "magic": "0x%08X" % struct.unpack_from("<I", self.buf, base)[0],
            "secure_version": struct.unpack_from("<I", self.buf, base + 0x04)[0],
            "version": get(0x10, 0x20),
            "project_name": get(0x30, 0x20),
            "time": get(0x50, 0x10),
            "date": get(0x60, 0x10),
            "idf_ver": get(0x70, 0x20),
            "elf_sha256": bytes(self.buf[base + 0x90:base + 0xB0]).hex(),
            "min_efuse_blk_rev_full": self._pack_rev(base + 0xE4),
            "max_efuse_blk_rev_full": self._pack_rev(base + 0xE5),
            "mmu_page_size": struct.unpack_from("<H", self.buf, base + 0xE6)[0],
        }

    def _pack_rev(self, off):
        major = self.buf[off]
        minor = self.buf[off + 1] if off + 1 < len(self.buf) else 0
        return "%d.%d" % (major, minor)

    # ---------- 报告 ----------
    def describe(self):
        lines = []
        lines.append("镜像 @0x%X" % self.offset)
        lines.append("  chip        : %s (id=%d)" % (self.chip_name, self.chip_id))
        lines.append("  段数        : %d" % self.segment_count)
        lines.append("  入口地址    : 0x%08X" % self.entry_point)
        lines.append("  flash mode  : %s (0x%02X)" % (self.flash_mode, self.flash_mode_raw))
        lines.append("  flash size  : %s (code 0x%X)" % (self.flash_size, self.flash_size_code))
        lines.append("  flash freq  : %s (code 0x%X)" % (self.flash_freq, self.flash_freq_code))
        lines.append("  wp_pin      : 0x%02X" % self.wp_pin)
        lines.append("  sigma/rev   : min %d.%d  max %d.%d" % (
            self.min_rev_full >> 8, self.min_rev_full & 0xFF,
            self.max_rev_full >> 8, self.max_rev_full & 0xFF))
        lines.append("  hash_appended: %s" % ("yes" if self.hash_appended else "no"))
        lines.append("  镜像总长    : 0x%X (%d B)" % (self.total_length, self.total_length))
        lines.append("")
        lines.append("  校验和      : 存储 0x%02X / 计算 0x%02X  -> %s" % (
            self.checksum_stored, self.checksum_calc,
            "OK" if self.checksum_ok else "不符"))
        if self.hash_appended:
            lines.append("  appended sha256 -> %s" % ("OK" if self.hash_ok else "不符"))
            lines.append("    存储 %s" % self.hash_stored.hex())
            lines.append("    计算 %s" % self.calc_hash().hex())
        lines.append("")
        lines.append("  段表:")
        lines.append("    #  长度     加载地址     文件偏移")
        for seg in self.segments:
            lines.append("    %d  0x%06X  0x%08X   0x%06X" % (
                seg.index, seg.length, seg.load_addr, seg.data_offset))

        desc = self.app_description()
        if desc:
            lines.append("")
            lines.append("  app 信息:")
            lines.append("    项目      : %s" % desc["project_name"])
            lines.append("    版本      : %s" % desc["version"])
            lines.append("    编译时间  : %s %s" % (desc["date"], desc["time"]))
            lines.append("    IDF 版本  : %s" % desc["idf_ver"])
            lines.append("    ELF sha256: %s" % desc["elf_sha256"])
            lines.append("    secure_version: %d" % desc["secure_version"])
        return "\n".join(lines)

    def to_dict(self):
        return {
            "offset": self.offset,
            "chip": self.chip_name,
            "chip_id": self.chip_id,
            "segments": self.segment_count,
            "entry": self.entry_point,
            "flash_mode": self.flash_mode,
            "flash_size": self.flash_size,
            "flash_size_code": self.flash_size_code,
            "flash_freq": self.flash_freq,
            "flash_freq_code": self.flash_freq_code,
            "total_length": self.total_length,
            "seg_end": self.seg_end,
            "checksum_stored": self.checksum_stored,
            "checksum_calc": self.checksum_calc,
            "checksum_ok": self.checksum_ok,
            "hash_appended": self.hash_appended,
            "hash_ok": self.hash_ok,
            "is_app": self.is_app,
            "app_desc": self.app_description(),
        }


# --------------------------------------------------------------------------
# 写入侧
# --------------------------------------------------------------------------

def set_flash_config(img, flash_size=None, flash_freq=None, flash_mode=None):
    """就地修改镜像头的 flash 配置，返回 (old, new) 便于审计。"""
    buf, off = img.buf, img.offset
    old = (buf[off + 2], buf[off + 3])

    if flash_mode is not None:
        code = FLASH_MODES.index(flash_mode.upper())
        buf[off + 2] = code
    if flash_size is not None or flash_freq is not None:
        size_code = img.flash_size_code if flash_size is None else FLASH_SIZE_CODES[flash_size]
        freq_code = img.flash_freq_code if flash_freq is None else FLASH_FREQ_CODES[flash_freq]
        buf[off + 3] = ((size_code & 0x0F) << 4) | (freq_code & 0x0F)
    return old, (buf[off + 2], buf[off + 3])


def fix_checksum(img):
    """重算并写回段数据校验和。返回 (old, new)。"""
    new = img._calc_checksum()
    old = img.buf[img.checksum_offset]
    img.buf[img.checksum_offset] = new
    img._parse()
    return old, new


def fix_hash(img):
    """重算并写回 appended sha256。padding 放到校验和之前，校验和位置不动。"""
    if not img.hash_appended:
        return None, None
    buf = img.buf
    off = img.offset
    hash_off = (img.seg_end + 1 + 15) & ~15
    ck_off = hash_off - 1
    # 段数据与校验和之间的空隙填 0，校验和字节本身保持原值
    for i in range(img.seg_end + 1, ck_off):
        buf[i] = 0x00
    h = hashlib.sha256(bytes(buf[off:hash_off])).digest()
    buf[hash_off:hash_off + 32] = h
    old = img.hash_stored
    img._parse()
    return old, h


def refresh(img):
    """重算 checksum + hash，让镜像自洽。"""
    fix_checksum(img)
    fix_hash(img)
    return img


# --------------------------------------------------------------------------
# 扫描
# --------------------------------------------------------------------------

def find_images(buf, start=0x0, end=None, limit=64):
    """扫描 buffer，返回所有结构合法的镜像起始偏移。"""
    end = len(buf) if end is None else min(end, len(buf))
    found = []
    pos = start
    while pos < end - HEADER_LEN and len(found) < limit:
        if buf[pos] != MAGIC:
            pos += 1
            continue
        try:
            img = EspImage(buf, pos)
        except ImageError:
            pos += 1
            continue
        found.append(pos)
        pos = max(pos + 1, img.seg_end)
    return found


def load_image(path, offset=0):
    with open(path, "rb") as fh:
        buf = bytearray(fh.read())
    return EspImage(buf, offset)
