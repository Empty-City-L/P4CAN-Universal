# -*- coding: utf-8 -*-
"""esptool / 串口封装。所有硬件相关操作都在这里，GUI 只调这里。
"""
import hashlib
import os
import re
import subprocess
import sys
import time


# --------------------------------------------------------------------------
# 找工具
# --------------------------------------------------------------------------

ESPTOOL_CANDIDATES = [
    os.path.expandvars(r"%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe"),
    os.path.expandvars(r"%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.2.0\esptool.exe"),
    os.path.expandvars(r"%USERPROFILE%\.platformio\packages\tool-esptoolpy\esptool.py"),
    "esptool.exe",
    "esptool.py",
    "esptool",
]


def find_esptool():
    for path in ESPTOOL_CANDIDATES:
        if os.path.isabs(path):
            if os.path.isfile(path):
                return path
        else:
            found = _which(path)
            if found:
                return found
    return None


def _which(name):
    for d in os.environ.get("PATH", "").split(os.pathsep):
        p = os.path.join(d, name)
        if os.path.isfile(p):
            return p
    return None


def _cmd_prefix(esptool):
    if esptool.lower().endswith(".py"):
        return [sys.executable, esptool]
    return [esptool]


def run(args, esptool=None, timeout=300, chip=None):
    esptool = esptool or find_esptool()
    if not esptool:
        raise RuntimeError("找不到 esptool，请安装 esptool 或在设置里指定路径")
    if chip:
        args = ["--chip", chip] + list(args)
    cmd = _cmd_prefix(esptool) + args
    proc = subprocess.run(cmd, capture_output=True, text=True,
                          timeout=timeout, errors="replace")
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


# --------------------------------------------------------------------------
# 串口
# --------------------------------------------------------------------------

def list_ports():
    try:
        import serial.tools.list_ports as lp
    except Exception:
        return []
    ports = []
    for p in lp.comports():
        ports.append({
            "device": p.device,
            "desc": p.description or "",
            "hwid": p.hwid or "",
        })
    return ports


# --------------------------------------------------------------------------
# 探片
# --------------------------------------------------------------------------

FLASH_SIZE_RE = re.compile(r"Detected flash size:\s*(\d+)\s*(MB|KB)", re.I)
CHIP_RE = re.compile(r"(ESP32-[A-Z0-9]+|ESP32)\s*\((?:revision|QFN|.*?)\)", re.I)
CHIP_RE2 = re.compile(r"Detected image type:\s*(\S+)|Chip is\s+(\S+)", re.I)
MAC_RE = re.compile(r"MAC:\s*([0-9a-f:]{17})", re.I)


def probe(port, baud=460800, esptool=None):
    """读芯片信息。返回 dict，失败时抛 RuntimeError。"""
    esptool = esptool or find_esptool()
    rc, out = run(["--port", port, "--baud", str(baud), "flash-id"],
                  esptool=esptool, timeout=120)
    if rc != 0:
        raise RuntimeError("探片失败:\n%s" % out[-2000:])

    info = {"raw": out, "port": port}
    m = FLASH_SIZE_RE.search(out)
    if m:
        val = int(m.group(1))
        info["flash_size"] = val * (1048576 if m.group(2).upper() == "MB" else 1024)
        info["flash_size_text"] = "%s%s" % (m.group(1), m.group(2).upper())
    m = CHIP_RE.search(out)
    if m:
        info["chip"] = m.group(1).upper()
    m = MAC_RE.search(out)
    if m:
        info["mac"] = m.group(1).upper()
    return info


# --------------------------------------------------------------------------
# 烧写
# --------------------------------------------------------------------------

def flash(port, files, baud=921600, erase=False, verify=True,
          esptool=None, progress=None):
    """files: [(offset, path), ...]"""
    esptool = esptool or find_esptool()
    steps = []

    if erase:
        rc, out = run(["--port", port, "--baud", str(baud), "erase-flash"],
                      esptool=esptool, timeout=600)
        steps.append(("erase-flash", rc, out))
        if rc != 0:
            raise RuntimeError("擦除失败:\n%s" % out[-2000:])
        if progress:
            progress("擦除完成")

    args = ["--port", port, "--baud", str(baud), "write-flash", "--no-compress"]
    for offset, path in files:
        args += ["0x%X" % offset, path]
    rc, out = run(args, esptool=esptool, timeout=1800)
    steps.append(("write-flash", rc, out))
    if rc != 0:
        raise RuntimeError("写入失败:\n%s" % out[-3000:])
    if progress:
        progress("写入完成")

    if verify:
        for offset, path in files:
            rc, out = run(["--port", port, "--baud", str(baud), "verify-flash",
                           "0x%X" % offset, path], esptool=esptool, timeout=900)
            steps.append(("verify-flash 0x%X" % offset, rc, out))
            if rc != 0:
                raise RuntimeError("回读校验失败 @0x%X:\n%s" % (offset, out[-3000:]))
        if progress:
            progress("回读校验通过")

    return steps


def read_flash(port, offset, size, dst, baud=921600, esptool=None):
    esptool = esptool or find_esptool()
    rc, out = run(["--port", port, "--baud", str(baud), "read-flash",
                   "0x%X" % offset, "0x%X" % size, dst],
                  esptool=esptool, timeout=1800)
    if rc != 0:
        raise RuntimeError("读取失败:\n%s" % out[-3000:])
    return out


def read_partition_table(port, baud=460800, esptool=None):
    """从设备 0x8000 读分区表并解析。返回 PartitionTable。"""
    import tempfile
    from . import partition

    tmp = os.path.join(tempfile.gettempdir(), "p4fw_dev_pt.bin")
    if os.path.exists(tmp):
        os.remove(tmp)
    read_flash(port, 0x8000, 0x1000, tmp, baud, esptool)
    with open(tmp, "rb") as fh:
        blob = bytearray(fh.read())
    return partition.PartitionTable.parse(blob, 0)


def detect_app_offset(port, baud=460800, esptool=None):
    """找出「应该写 app 的那个分区」的偏移。

    优先 ota_0，其次 factory，再其次第一个 app 分区。
    返回 (offset, label)；读不到分区表时返回 (0x10000, '默认')。
    """
    try:
        table = read_partition_table(port, baud, esptool)
    except Exception:
        return 0x10000, "默认(读不到分区表)"

    # 先按 subtype 找（label 可能被改成 app0/app1，但 subtype 是 0x10/0x00）
    for want_sub, name in ((0x10, "ota_0"), (0x00, "factory")):
        for entry in table.app_entries:
            if entry.subtype == want_sub:
                return entry.offset, "%s(%s)" % (entry.label, name)
    apps = table.app_entries
    if apps:
        return apps[0].offset, apps[0].label
    return 0x10000, "默认(无 app 分区)"


def readback_check(port, offset, path, baud=921600, esptool=None):
    """回读并与本地文件逐字节比对，返回 (ok, detail)。"""
    import tempfile
    with open(path, "rb") as fh:
        want = fh.read()
    tmp = os.path.join(tempfile.gettempdir(), "p4fw_readback.bin")
    if os.path.exists(tmp):
        os.remove(tmp)
    read_flash(port, offset, len(want), tmp, baud, esptool)
    with open(tmp, "rb") as fh:
        got = fh.read()
    if got == want:
        return True, "回读 %d B 与本地文件完全一致 (sha256 %s)" % (
            len(got), hashlib.sha256(got).hexdigest()[:16])
    diff = [i for i in range(min(len(got), len(want))) if got[i] != want[i]]
    return False, "回读不一致：%d 个字节不同，首个 0x%X" % (
        len(diff), diff[0] if diff else 0)


# --------------------------------------------------------------------------
# 串口日志（启动自检）
# --------------------------------------------------------------------------

BOOT_OK_MARKERS = ["boot", "ESP-ROM", "rst:", "load:0x", "entry 0x",
                   "app_main", "Setup", "WiFi", "ready"]
BOOT_FAIL_MARKERS = [
    "invalid magic", "invalid checksum", "checksum failed",
    "Validation hash", "image verification failed", "verify failed",
    "invalid segment", "partition table", "MD5 mismatch",
    "Failed to verify", "esp_image: invalid",
    "Guru Meditation", "abort()", "rst:0xc", "panic'ed",
]


def monitor(port, seconds=12, baud=115200, reset=True):
    """抓串口启动日志，返回 (text, verdict, notes)。"""
    try:
        import serial
    except Exception as exc:
        raise RuntimeError("需要 pyserial 才能抓日志: %s" % exc)

    ser = serial.Serial(port, baud, timeout=0.2)
    try:
        if reset:
            # 用 DTR/RTS 做自动复位（与 esptool 一致的电平序列）
            ser.setDTR(False)
            ser.setRTS(True)
            time.sleep(0.1)
            ser.setRTS(False)
        deadline = time.time() + seconds
        chunks = []
        while time.time() < deadline:
            data = ser.read(4096)
            if data:
                chunks.append(data.decode("utf-8", "replace"))
        text = "".join(chunks)
    finally:
        ser.close()

    verdict, notes = _judge_boot(text)
    return text, verdict, notes


def _judge_boot(text):
    lower = text.lower()
    fails = [m for m in BOOT_FAIL_MARKERS if m.lower() in lower]
    if fails:
        return "FAIL", ["命中失败特征: %s" % ", ".join(fails)]
    if not text.strip():
        return "UNKNOWN", ["串口没有输出（检查波特率 / 是否已复位 / 是否 USB-CDC）"]
    hits = [m for m in BOOT_OK_MARKERS if m.lower() in lower]
    if hits:
        return "PASS", ["命中正常特征: %s" % ", ".join(hits[:6])]
    return "UNKNOWN", ["有输出但没有可识别的启动特征，建议人工查看日志"]
