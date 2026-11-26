# -*- coding: utf-8 -*-
"""P4CAN-FwTool -- ESP32 固件镜像转换 / 校验 / 烧录工具链。

模块划分:
    espimage   单镜像 (bootloader / app / OTA app) 的解析、校验、修复
    partition  分区表的解析、校验、生成
    convert    32MB/16MB/8MB 之间的重打包
    validate   整包体检（结构 + 一致性 + 可启动性判定）
    flasher    esptool 封装：探片、擦写、回读比对、串口监视
    gui        Tkinter 图形界面
"""

__version__ = "1.0.0"
__all__ = ["espimage", "partition", "convert", "validate", "flasher"]
