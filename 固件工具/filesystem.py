# -*- coding: utf-8 -*-
"""探测固件二进制里是否链接了文件系统（FatFS / SPIFFS / LittleFS）。

为什么需要：分区表里存在 fat 分区，不代表固件会去用它。
如果 app 里连 FatFs 的符号都没有，那个分区分明是死区——
挂载不会发生，缩小它也不会丢文件，不该报「会被自动格式化」这种吓人的警告。
"""
# 每个文件系统认这些符号（命中任一即认为可能被使用）
FS_SIGNATURES = {
    "fatfs": [
        b"esp_vfs_fat", b"vfs_fat", b"ff_diskio", b"ffconf.h",
        b"format_if_mount_failed", b"esp_vfs_fat_spiflash",
        b"components/fatfs", b"FFat", b"FATFS", b"f_mount", b"f_open",
        b"f_read", b"f_write", b"f_mkfs",
    ],
    # 只认真实 API 符号。裸 "SPIFFS"/"LITTLEFS" 会命中 IDF 的分区类型名表
    # （那串是 "FAT SPIFFS LITTLEFS" 并列的显示用字符串），属误报。
    "spiffs": [
        b"esp_spiffs_register", b"esp_spiffs_mount", b"esp_spiffs_info",
        b"SPIFFS_mount", b"spiffs_mount", b"spiffs_config",
    ],
    "littlefs": [
        b"esp_littlefs", b"lfs_file_open", b"lfs_mount", b"littlefs_mount",
    ],
}

# 排除误报：这些字符串里包含 f_write 之类的子串但不是文件系统
FALSE_POSITIVE_CONTEXT = [
    b"elf_write", b"elf_read", b"elf_", b"coredump",
    b"ESPHTTPD",        # 分区类型名表里的 FAT/SPIFFS 并列显示
]


def _has(buffer, needle, context_exclude=True):
    pos = 0
    while True:
        idx = buffer.find(needle, pos)
        if idx < 0:
            return False
        if not context_exclude:
            return True
        # 看前后 16 字节，若在 elf_ 之类上下文里就跳过
        window = buffer[max(0, idx - 16):idx + len(needle) + 16]
        if not any(fp in window for fp in FALSE_POSITIVE_CONTEXT
                   if fp not in needle):
            return True
        pos = idx + 1


def detect(buffer):
    """返回 {文件系统名: (是否链接, 命中的特征)}。"""
    result = {}
    for name, sigs in FS_SIGNATURES.items():
        hits = []
        for sig in sigs:
            if _has(buffer, sig):
                hits.append(sig.decode("latin1", "replace"))
        result[name] = (bool(hits), hits)
    return result


def linked_filesystems(buffer):
    """只要名字列表，便于判断。"""
    return [name for name, (ok, _) in detect(buffer).items() if ok]


def describe(buffer):
    lines = []
    for name, (ok, hits) in detect(buffer).items():
        if ok:
            lines.append("%s: 已链接（特征: %s）" % (name, ", ".join(hits[:5])))
        else:
            lines.append("%s: 未链接" % name)
    return "\n".join(lines)
