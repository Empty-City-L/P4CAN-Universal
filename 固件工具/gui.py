# -*- coding: utf-8 -*-
"""P4CAN-FwTool 图形界面（Tkinter，无第三方依赖）。

四个页签：
    转换    整包/裸镜像 换容量
    体检    刷之前先看结论
    烧录    探片 -> 写 -> 回读校验 -> 抓启动日志
    日志    全部操作输出
"""
import os
import queue
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from . import convert
from . import flasher
from . import partition
from . import validate

APP_TITLE = "P4CAN 固件工具  ·  转换 / 校验 / 烧录"
SIZE_CHOICES = [
    ("1 MB", 0x100000), ("2 MB", 0x200000), ("4 MB", 0x400000),
    ("8 MB", 0x800000), ("16 MB", 0x1000000), ("32 MB", 0x2000000),
    ("64 MB", 0x4000000),
]
SIZE_LABELS = [c[0] for c in SIZE_CHOICES]
SIZE_MAP = dict(SIZE_CHOICES)
LABEL_TO_BYTES = {k: v for k, v in SIZE_CHOICES}

LEVEL_TAG = {"PASS": "pass", "WARN": "warn", "FAIL": "fail"}


class App(tk.Tk):
    def __init__(self):
        tk.Tk.__init__(self)
        self.title(APP_TITLE)
        self.geometry("1080x760")
        self.minsize(900, 620)

        self.log_queue = queue.Queue()
        self.done_queue = queue.Queue()   # 后台线程 -> 主线程的结果投递
        self.busy = False
        self.esptool = flasher.find_esptool()

        self._build_style()
        self._build_ui()
        self._poll_log()

        self.log("esptool: %s" % (self.esptool or "未找到"))
        ports = flasher.list_ports()
        if ports:
            self.log("检测到串口: %s" % ", ".join(p["device"] for p in ports))
        else:
            self.log("未检测到串口，插上板子后点『刷新串口』")

    # ------------------------------------------------------------------ 样式
    def _build_style(self):
        style = ttk.Style(self)
        try:
            style.theme_use("vista")
        except tk.TclError:
            pass
        style.configure("Title.TLabel", font=("Segoe UI", 13, "bold"))
        style.configure("Hint.TLabel", foreground="#666")
        style.configure("Big.TButton", font=("Segoe UI", 10, "bold"), padding=8)
        style.configure("Verdict.TLabel", font=("Segoe UI", 12, "bold"))

    # ------------------------------------------------------------------ 布局
    def _build_ui(self):
        outer = ttk.Frame(self, padding=10)
        outer.pack(fill="both", expand=True)

        self.nb = ttk.Notebook(outer)
        self.nb.pack(fill="both", expand=True)

        self.tab_convert = ttk.Frame(self.nb, padding=12)
        self.tab_check = ttk.Frame(self.nb, padding=12)
        self.tab_flash = ttk.Frame(self.nb, padding=12)
        self.nb.add(self.tab_convert, text="  转换 / 重打包  ")
        self.nb.add(self.tab_check, text="  体检  ")
        self.nb.add(self.tab_flash, text="  烧录  ")

        self._build_convert_tab()
        self._build_check_tab()
        self._build_flash_tab()

        # 底部日志
        box = ttk.LabelFrame(outer, text="输出", padding=6)
        box.pack(fill="both", expand=False, pady=(10, 0))
        self.log_text = tk.Text(box, height=11, wrap="none",
                                font=("Consolas", 9), bg="#1b1b1b", fg="#d0d0d0",
                                insertbackground="#d0d0d0")
        sb = ttk.Scrollbar(box, command=self.log_text.yview)
        self.log_text.configure(yscrollcommand=sb.set)
        self.log_text.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.log_text.tag_configure("pass", foreground="#6fdc6f")
        self.log_text.tag_configure("warn", foreground="#e8c05a")
        self.log_text.tag_configure("fail", foreground="#ff6b6b")
        self.log_text.tag_configure("head", foreground="#7fc7ff")

        bar = ttk.Frame(outer)
        bar.pack(fill="x", pady=(6, 0))
        self.status = ttk.Label(bar, text="就绪")
        self.status.pack(side="left")
        ttk.Button(bar, text="清空输出", command=self._clear_log).pack(side="right")

    # ------------------------------------------------------------ 转换页
    def _build_convert_tab(self):
        f = self.tab_convert
        self.cv_outdir = tk.StringVar(value="")   # 记住用户选的输出目录
        ttk.Label(f, text="把为某个容量构建的固件改成另一个容量能用的版本",
                  style="Title.TLabel").grid(row=0, column=0, columnspan=4, sticky="w")
        ttk.Label(f, text="不需要源码、不需要重新编译。改镜像头 + 重建分区表 + 重算校验。",
                  style="Hint.TLabel").grid(row=1, column=0, columnspan=4, sticky="w", pady=(2, 12))

        ttk.Label(f, text="源固件").grid(row=2, column=0, sticky="e", padx=6, pady=4)
        self.cv_src = tk.StringVar()
        ttk.Entry(f, textvariable=self.cv_src, width=74).grid(row=2, column=1, columnspan=2, sticky="we")
        ttk.Button(f, text="浏览…", command=self._pick_convert_src).grid(row=2, column=3, padx=4)

        ttk.Label(f, text="输出文件").grid(row=3, column=0, sticky="e", padx=6, pady=4)
        self.cv_dst = tk.StringVar()
        ttk.Entry(f, textvariable=self.cv_dst, width=74).grid(row=3, column=1, columnspan=2, sticky="we")
        ttk.Button(f, text="另存为…", command=self._pick_convert_dst).grid(row=3, column=3, padx=(4, 2))
        ttk.Button(f, text="选目录…", command=self._pick_convert_dir).grid(row=3, column=4, padx=(2, 4))

        ttk.Separator(f, orient="horizontal").grid(row=4, column=0, columnspan=4, sticky="we", pady=12)

        ttk.Label(f, text="目标容量").grid(row=5, column=0, sticky="e", padx=6, pady=4)
        self.cv_size = tk.StringVar(value="16 MB")
        cb = ttk.Combobox(f, textvariable=self.cv_size, values=SIZE_LABELS,
                          state="readonly", width=12)
        cb.grid(row=5, column=1, sticky="w")
        cb.bind("<<ComboboxSelected>>", lambda e: self._auto_suggest_dst())

        ttk.Label(f, text="分区布局").grid(row=6, column=0, sticky="e", padx=6, pady=4)
        self.cv_layout = tk.StringVar(value="auto")
        lay = ttk.Combobox(f, textvariable=self.cv_layout,
                           values=partition.LAYOUT_NAMES, state="readonly", width=12)
        lay.grid(row=6, column=1, sticky="w")
        ttk.Label(f, text="auto = 按容量自适应（推荐）  ota = 双槽 4.5MB  single = 单 app  ota-small = 小槽位",
                  style="Hint.TLabel").grid(row=6, column=2, columnspan=2, sticky="w")

        ttk.Label(f, text="镜像类型").grid(row=7, column=0, sticky="e", padx=6, pady=4)
        self.cv_kind = tk.StringVar(value="auto")
        ttk.Radiobutton(f, text="自动判断", variable=self.cv_kind, value="auto").grid(row=7, column=1, sticky="w")
        ttk.Radiobutton(f, text="强制整包", variable=self.cv_kind, value="merged").grid(row=7, column=2, sticky="w")
        ttk.Radiobutton(f, text="强制裸镜像(OTA)", variable=self.cv_kind, value="single").grid(row=7, column=3, sticky="w")

        self.cv_autocheck = tk.BooleanVar(value=True)
        ttk.Checkbutton(f, text="转换完成后自动体检",
                        variable=self.cv_autocheck)\
            .grid(row=8, column=1, sticky="w", pady=(8, 0))

        btns = ttk.Frame(f)
        btns.grid(row=9, column=0, columnspan=4, sticky="we", pady=14)
        ttk.Button(btns, text="开始转换", style="Big.TButton",
                   command=self._do_convert).pack(side="left")
        ttk.Button(btns, text="打开输出目录",
                   command=self._open_outdir).pack(side="left", padx=8)

        f.columnconfigure(1, weight=1)
        f.columnconfigure(2, weight=1)
        f.columnconfigure(4, weight=0)

    # ------------------------------------------------------------ 体检页
    def _build_check_tab(self):
        f = self.tab_check
        top = ttk.Frame(f)
        top.pack(fill="x")
        ttk.Label(top, text="刷之前先确认：结构、校验、分区、容量、可启动性",
                  style="Title.TLabel").pack(side="left")

        row = ttk.Frame(f)
        row.pack(fill="x", pady=10)
        ttk.Label(row, text="固件").pack(side="left", padx=(0, 6))
        self.ck_path = tk.StringVar()
        ttk.Entry(row, textvariable=self.ck_path).pack(side="left", fill="x", expand=True)
        ttk.Button(row, text="浏览…", command=self._pick_check).pack(side="left", padx=4)

        row2 = ttk.Frame(f)
        row2.pack(fill="x")
        ttk.Label(row2, text="目标 flash").pack(side="left", padx=(0, 6))
        self.ck_size = tk.StringVar(value="16 MB")
        ttk.Combobox(row2, textvariable=self.ck_size, values=SIZE_LABELS,
                     state="readonly", width=10).pack(side="left")
        ttk.Button(row2, text="体检", style="Big.TButton",
                   command=self._do_check).pack(side="left", padx=10)
        self.ck_verdict = ttk.Label(row2, text="", style="Verdict.TLabel")
        self.ck_verdict.pack(side="left", padx=10)

        self.ck_out = tk.Text(f, wrap="none", font=("Consolas", 9),
                              bg="#fbfbfb", fg="#202020")
        sb = ttk.Scrollbar(f, command=self.ck_out.yview)
        self.ck_out.configure(yscrollcommand=sb.set)
        sb.pack(side="right", fill="y", pady=(8, 0))
        self.ck_out.pack(fill="both", expand=True, pady=(8, 0))
        self.ck_out.tag_configure("pass", foreground="#177817")
        self.ck_out.tag_configure("warn", foreground="#a86b00")
        self.ck_out.tag_configure("fail", foreground="#c00000")
        self.ck_out.tag_configure("head", foreground="#00508a",
                                  font=("Consolas", 9, "bold"))

    # ------------------------------------------------------------ 烧录页
    def _build_flash_tab(self):
        f = self.tab_flash

        line1 = ttk.Frame(f)
        line1.pack(fill="x")
        ttk.Label(line1, text="串口").pack(side="left")
        self.fl_port = tk.StringVar()
        self.fl_port_cb = ttk.Combobox(line1, textvariable=self.fl_port, width=24)
        self.fl_port_cb.pack(side="left", padx=6)
        ttk.Button(line1, text="刷新串口", command=self._refresh_ports).pack(side="left")
        ttk.Button(line1, text="探片", command=self._do_probe).pack(side="left", padx=6)
        ttk.Label(line1, text="波特率").pack(side="left", padx=(16, 4))
        self.fl_baud = tk.StringVar(value="921600")
        ttk.Combobox(line1, textvariable=self.fl_baud,
                     values=["115200", "460800", "921600", "1500000"],
                     width=10).pack(side="left")

        self.fl_chip = ttk.Label(f, text="芯片信息：未探测", style="Hint.TLabel")
        self.fl_chip.pack(anchor="w", pady=(6, 10))

        box = ttk.LabelFrame(f, text="烧写内容", padding=8)
        box.pack(fill="x")

        self.fl_mode = tk.StringVar(value="full")
        ttk.Radiobutton(box, text="整片写入（从 0x0，会先擦除）", variable=self.fl_mode,
                        value="full", command=self._flash_mode_changed)\
            .grid(row=0, column=0, columnspan=3, sticky="w")
        ttk.Radiobutton(box, text="只写 app 分区（保留分区表 / NVS / 用户数据）", variable=self.fl_mode,
                        value="app", command=self._flash_mode_changed)\
            .grid(row=1, column=0, columnspan=3, sticky="w")

        ttk.Label(box, text="固件文件").grid(row=2, column=0, sticky="e", pady=(10, 4), padx=4)
        self.fl_file = tk.StringVar()
        ttk.Entry(box, textvariable=self.fl_file).grid(row=2, column=1, sticky="we")
        ttk.Button(box, text="浏览…", command=self._pick_flash_file).grid(row=2, column=2, padx=6)

        ttk.Label(box, text="写入偏移").grid(row=3, column=0, sticky="e", pady=4, padx=4)
        self.fl_offset = tk.StringVar(value="0x0")
        ttk.Entry(box, textvariable=self.fl_offset, width=14).grid(row=3, column=1, sticky="w")

        box.columnconfigure(1, weight=1)

        opts = ttk.Frame(f)
        opts.pack(fill="x", pady=10)
        self.fl_erase = tk.BooleanVar(value=True)
        self.fl_verify = tk.BooleanVar(value=True)
        self.fl_bootlog = tk.BooleanVar(value=True)
        ttk.Checkbutton(opts, text="写入前整片擦除", variable=self.fl_erase).pack(side="left")
        ttk.Checkbutton(opts, text="回读逐字节校验", variable=self.fl_verify).pack(side="left", padx=14)
        ttk.Checkbutton(opts, text="烧完抓启动日志", variable=self.fl_bootlog).pack(side="left")

        btns = ttk.Frame(f)
        btns.pack(fill="x")
        self.btn_flash = ttk.Button(btns, text="开始烧录", style="Big.TButton",
                                    command=self._do_flash)
        self.btn_flash.pack(side="left")
        ttk.Button(btns, text="备份当前 flash", command=self._do_backup).pack(side="left", padx=8)
        ttk.Button(btns, text="自检", command=self._do_selfcheck).pack(side="left")

        self.fl_verdict = ttk.Label(f, text="", style="Verdict.TLabel")
        self.fl_verdict.pack(anchor="w", pady=(12, 0))

        self.fl_log = tk.Text(f, height=12, wrap="none", font=("Consolas", 9),
                              bg="#fbfbfb", fg="#202020")
        sb = ttk.Scrollbar(f, command=self.fl_log.yview)
        self.fl_log.configure(yscrollcommand=sb.set)
        sb.pack(side="right", fill="y")
        self.fl_log.pack(fill="both", expand=True, pady=(8, 0))

    # ------------------------------------------------------------------ 日志
    def log(self, msg, tag=None):
        self.log_queue.put((msg, tag))

    def _poll_log(self):
        # 日志
        try:
            while True:
                msg, tag = self.log_queue.get_nowait()
                self.log_text.insert("end", msg.rstrip() + "\n", tag or ())
                self.log_text.see("end")
        except queue.Empty:
            pass
        # 后台任务结果（必须在主线程完成，不能从子线程碰 tk）
        try:
            while True:
                result, err, on_done = self.done_queue.get_nowait()
                self._finish(result, err, on_done)
        except queue.Empty:
            pass
        self.after(60, self._poll_log)

    def _clear_log(self):
        self.log_text.delete("1.0", "end")

    def _set_status(self, txt):
        self.status.configure(text=txt)

    # ------------------------------------------------------------------ 后台线程
    def _run_bg(self, fn, on_done=None):
        if self.busy:
            messagebox.showinfo("请稍候", "上一个任务还在运行")
            return
        self.busy = True
        self._set_status("运行中…")

        def worker():
            try:
                result = fn()
                err = None
            except Exception as exc:      # noqa: BLE001
                result, err = None, exc
            self.done_queue.put((result, err, on_done))

        threading.Thread(target=worker, daemon=True).start()

    def _finish(self, result, err, on_done):
        self.busy = False
        self._set_status("就绪" if not err else "出错")
        if err:
            self.log("")
            self.log("ERROR: %s" % err, "fail")
            messagebox.showerror("出错", str(err))
            return
        if on_done:
            on_done(result)

    # ------------------------------------------------------------ 转换逻辑
    def _pick_convert_src(self):
        path = filedialog.askopenfilename(
            title="选择源固件",
            filetypes=[("固件镜像", "*.bin"), ("所有文件", "*.*")])
        if path:
            self.cv_src.set(path)
            # 用户没手动选过输出目录时，默认跟随源目录
            if not self.cv_outdir.get():
                self.cv_outdir.set(os.path.dirname(path))
            self._auto_suggest_dst()

    def _pick_convert_dst(self):
        """精确指定输出文件（完整路径）。"""
        initial = self.cv_outdir.get() or None
        path = filedialog.asksaveasfilename(
            title="输出文件（完整路径）", defaultextension=".bin",
            initialdir=initial, filetypes=[("固件镜像", "*.bin")])
        if path:
            self.cv_dst.set(path)
            self.cv_outdir.set(os.path.dirname(path))   # 记住这个目录

    def _pick_convert_dir(self):
        """选一个输出目录，文件名按规则自动生成。"""
        initial = self.cv_outdir.get() or None
        folder = filedialog.askdirectory(
            title="选择输出目录（文件名自动生成）", initialdir=initial)
        if not folder:
            return
        self.cv_outdir.set(folder)
        self._auto_suggest_dst()
        self.log("输出目录: %s" % folder)

    def _auto_suggest_dst(self):
        """按源文件名 + 目标容量生成输出路径，目录优先用用户选的。"""
        src = self.cv_src.get()
        if not src:
            return
        base, ext = os.path.splitext(os.path.basename(src))
        size = self.cv_size.get().replace(" ", "")
        cand = "%s-%s%s" % (base, size, ext)
        outdir = self.cv_outdir.get() or os.path.dirname(src)
        self.cv_dst.set(os.path.join(outdir, cand) if outdir else cand)

    def _open_outdir(self):
        dst = self.cv_dst.get()
        if dst and os.path.isdir(os.path.dirname(dst)):
            os.startfile(os.path.dirname(dst))

    def _do_convert(self):
        src, dst = self.cv_src.get(), self.cv_dst.get()
        if not src or not os.path.isfile(src):
            messagebox.showwarning("提示", "请选择源固件")
            return
        if not dst:
            messagebox.showwarning("提示", "请选择输出位置")
            return
        target = LABEL_TO_BYTES[self.cv_size.get()]
        layout = self.cv_layout.get()
        kind = self.cv_kind.get()

        def job():
            with open(src, "rb") as fh:
                head = fh.read(1)
            is_merged = head != bytes([0xE9])
            if kind == "merged":
                is_merged = True
            elif kind == "single":
                is_merged = False

            self.log("")
            self.log("=" * 60, "head")
            self.log("转换: %s" % os.path.basename(src), "head")
            self.log("  目标容量 %s，布局 %s，类型 %s" % (
                self.cv_size.get(), layout, "整包" if is_merged else "裸镜像"))

            if is_merged:
                report, _pt = convert.convert(src, dst, target, layout)
            else:
                report = convert.convert_ota_image(src, dst, target)
            self.log(report.to_text())
            return dst, is_merged

        def done(res):
            out, is_merged = res
            self.log("转换完成: %s" % out, "pass")
            self.cv_dst.set(out)
            if self.cv_autocheck.get():
                self.ck_path.set(out)
                self.ck_size.set(self.cv_size.get())
                self.nb.select(self.tab_check)
                self._do_check()
            else:
                messagebox.showinfo("完成", "转换完成：\n%s" % out)

        self._run_bg(job, done)

    # ------------------------------------------------------------ 体检逻辑
    def _pick_check(self):
        path = filedialog.askopenfilename(
            title="选择固件", filetypes=[("固件镜像", "*.bin"), ("所有文件", "*.*")])
        if path:
            self.ck_path.set(path)

    def _do_check(self):
        path = self.ck_path.get()
        if not path or not os.path.isfile(path):
            messagebox.showwarning("提示", "请选择固件文件")
            return
        target = LABEL_TO_BYTES.get(self.ck_size.get())

        def job():
            return validate.check_file(path, target)

        def done(rpt):
            self.ck_out.delete("1.0", "end")
            self._render_report(rpt)
            color = {"可用": "#177817", "可用（有隐患）": "#a86b00",
                     "不可用": "#c00000"}.get(rpt.verdict, "#202020")
            self.ck_verdict.configure(text="结论：%s" % rpt.verdict, foreground=color)
            self.log("")
            self.log(rpt.to_text(), None)
            self._set_status("体检完成: %s" % rpt.verdict)

        self._run_bg(job, done)

    def _render_report(self, rpt):
        t = self.ck_out
        t.insert("end", "文件    : %s\n" % rpt.file_path, "head")
        t.insert("end", "大小    : %d B (%.2f MiB)\n" % (
            rpt.file_size, rpt.file_size / 1048576.0), "head")
        t.insert("end", "SHA256  : %s\n\n" % rpt.sha256, "head")
        for key, val in rpt.info.items():
            t.insert("end", "%-10s: %s\n" % (key, val))
        t.insert("end", "\n检查项:\n")
        for c in rpt.checks:
            mark = {"PASS": "[ OK ]", "WARN": "[WARN]", "FAIL": "[FAIL]"}[c.level]
            tag = LEVEL_TAG[c.level]
            t.insert("end", "  %s %-22s %s\n" % (mark, c.name, c.message), tag)
            if c.detail:
                for line in c.detail.splitlines():
                    t.insert("end", "         %s\n" % line)

    # ------------------------------------------------------------ 烧录逻辑
    def _refresh_ports(self):
        ports = flasher.list_ports()
        values = ["%s  (%s)" % (p["device"], p["desc"][:28]) if p["desc"] else p["device"]
                  for p in ports]
        self.fl_port_cb["values"] = values
        if values and not self.fl_port.get():
            self.fl_port.set(values[0])
        self.log("串口: %s" % (", ".join(values) if values else "无"))

    def _current_port(self):
        raw = self.fl_port.get().strip()
        if not raw:
            raise RuntimeError("请选择串口")
        return raw.split()[0]

    def _do_probe(self):
        def job():
            return flasher.probe(self._current_port(), esptool=self.esptool)

        def done(info):
            txt = "芯片 %s   flash %s   MAC %s" % (
                info.get("chip", "?"),
                info.get("flash_size_text", "?"),
                info.get("mac", "?"))
            self.fl_chip.configure(text="芯片信息：" + txt)
            self.log("探片结果: " + txt, "pass")
            if "flash_size" in info:
                for label, val in SIZE_CHOICES:
                    if val == info["flash_size"]:
                        self.ck_size.set(label)
                        self.cv_size.set(label)
            self.log(info["raw"])

        self._run_bg(job, done)

    def _pick_flash_file(self):
        path = filedialog.askopenfilename(
            title="选择要烧写的固件",
            filetypes=[("固件镜像", "*.bin"), ("所有文件", "*.*")])
        if not path:
            return
        self.fl_file.set(path)
        # 自动判断：裸镜像 -> 只写 app 模式 + 偏移 0x10000
        with open(path, "rb") as fh:
            head = fh.read(1)
        if head == bytes([0xE9]):
            self.fl_mode.set("app")
            self.fl_offset.set("0x10000")
            self.fl_erase.set(False)
            self.log("识别为裸镜像，已切到『只写 app』模式，偏移 0x10000")
            self._detect_offset_from_device()
        else:
            self.fl_mode.set("full")
            self.fl_offset.set("0x0")
            self.fl_erase.set(True)
            self.log("识别为整包，已切到『整片写入』模式，偏移 0x0")

    def _detect_offset_from_device(self):
        """连设备读分区表，把偏移对齐到真实的 ota_0 / factory。失败就保持默认。"""
        try:
            port = self._current_port()
        except Exception:
            self.log("  未选串口，偏移沿用 0x10000（可点『探片』自动确认）")
            return

        def job():
            return flasher.detect_app_offset(port, esptool=self.esptool)

        def done(res):
            offset, label = res
            self.fl_offset.set("0x%X" % offset)
            self.log("  设备分区表: app 应写到 %s @0x%X" % (label, offset), "pass")
            if label.startswith("默认"):
                self.log("  （读分区表失败，使用默认偏移）", "warn")

        self._run_bg(job, done)

    def _flash_mode_changed(self):
        if self.fl_mode.get() == "full":
            self.fl_offset.set("0x0")
            self.fl_erase.set(True)
        else:
            self.fl_offset.set("0x10000")
            self.fl_erase.set(False)

    def _do_flash(self):
        path = self.fl_file.get()
        if not path or not os.path.isfile(path):
            messagebox.showwarning("提示", "请选择固件文件")
            return
        try:
            offset = int(self.fl_offset.get(), 0)
        except ValueError:
            messagebox.showwarning("提示", "写入偏移格式不对，例：0x0 / 0x10000")
            return
        port = self._current_port()
        baud = int(self.fl_baud.get())
        erase = self.fl_erase.get()
        verify = self.fl_verify.get()
        want_bootlog = self.fl_bootlog.get()

        # 烧之前强制体检一遍
        target = LABEL_TO_BYTES.get(self.ck_size.get())

        def job():
            self.log("")
            self.log("=" * 60, "head")
            self.log("烧录前体检…", "head")
            rpt = validate.check_file(path, target)
            self.log(rpt.to_text())
            if rpt.failures:
                raise RuntimeError(
                    "体检不通过，已中止烧录：\n" +
                    "\n".join(c.message for c in rpt.failures))

            self.log("")
            self.log("开始烧录 %s @0x%X  port=%s baud=%d" % (
                os.path.basename(path), offset, port, baud), "head")
            steps = flasher.flash(port, [(offset, path)], baud=baud,
                                  erase=erase, verify=verify,
                                  esptool=self.esptool,
                                  progress=lambda m: self.log("  " + m, "pass"))
            for name, rc, out in steps:
                self.log("  [%s] rc=%d" % (name, rc))
                tail = "\n".join(out.strip().splitlines()[-8:])
                self.log("    " + tail.replace("\n", "\n    "))

            verdict = "写入完成"
            notes = []
            if want_bootlog:
                self.log("")
                self.log("抓启动日志（12 秒）…", "head")
                text, v, nts = flasher.monitor(port, seconds=12, baud=115200)
                self.log("------ 串口输出 ------")
                self.log(text if text.strip() else "(无输出)")
                verdict = v
                notes = nts
            return verdict, notes

        def done(res):
            verdict, notes = res
            color = {"PASS": "#177817", "FAIL": "#c00000"}.get(verdict, "#a86b00")
            label = {"PASS": "启动正常", "FAIL": "启动异常",
                     "UNKNOWN": "无法判定"}.get(verdict, verdict)
            self.fl_verdict.configure(text="结果：%s  %s" % (
                label, "；".join(notes)), foreground=color)
            if verdict == "PASS":
                self.log("启动日志判定: 正常", "pass")
            elif verdict == "FAIL":
                self.log("启动日志判定: 异常 -> %s" % "；".join(notes), "fail")
            else:
                self.log("启动日志判定: 无法判定 -> %s" % "；".join(notes), "warn")

        self._run_bg(job, done)

    def _do_selfcheck(self):
        def job():
            results = []
            esp = flasher.find_esptool()
            results.append(("esptool", bool(esp), esp or "未找到"))
            try:
                import serial
                results.append(("pyserial", True, serial.__version__))
            except Exception:
                results.append(("pyserial", False, "缺失（只影响抓日志）"))
            ports = flasher.list_ports()
            results.append(("串口", bool(ports),
                            ", ".join(p["device"] for p in ports) or "无"))
            for name in partition.LAYOUT_NAMES:
                pt = (partition.auto_layout(0x1000000, app_size_hint=0x180000)
                      if name == "auto" else partition.layout(name, 0x1000000))
                errs, _ = pt.check()
                results.append(("布局 " + name, not errs,
                                "末尾 0x%X" % pt.flash_required if not errs
                                else "; ".join(errs)))
            return results

        def done(results):
            self.log("")
            self.log("=" * 50, "head")
            self.log("自检", "head")
            bad = 0
            for name, okflag, detail in results:
                tag = "pass" if okflag else "fail"
                if not okflag:
                    bad += 1
                self.log("  %s %-16s %s" % ("[ OK ]" if okflag else "[FAIL]",
                                            name, detail), tag)
            self.log("自检%s" % ("通过" if not bad else "发现 %d 项问题" % bad),
                     "pass" if not bad else "fail")
            self._set_status("自检完成")

        self._run_bg(job, done)

    def _do_backup(self):
        def job():
            port = self._current_port()
            info = flasher.probe(port, esptool=self.esptool)
            size = info.get("flash_size", 0x1000000)
            src = self.fl_file.get()
            base_dir = os.path.dirname(src) if src else os.getcwd()
            if not base_dir:
                base_dir = os.getcwd()
            dst = os.path.join(base_dir, "flash_backup_0x%X.bin" % size)
            flasher.read_flash(port, 0, size, dst, esptool=self.esptool)
            return dst, size

        def done(res):
            dst, size = res
            self.log("备份完成: %s (%d B)" % (dst, size), "pass")
            messagebox.showinfo("完成", "已备份到\n%s" % dst)

        self._run_bg(job, done)


def main():
    app = App()
    app._refresh_ports()
    app.mainloop()


if __name__ == "__main__":
    main()
