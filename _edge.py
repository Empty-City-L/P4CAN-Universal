import sys, os
sys.path.insert(0, r"C:\Users\foam\Desktop\P4CAN-FwTool")
from p4fw import validate, flasher

ota = r"C:\Users\foam\Desktop\P4can-unlock-more-v3.29.3-alight-shift-gpio-rebootfix-16MB-ota.bin"
print("== 裸镜像 16MB 对 16MB 目标 ==")
r = validate.check_file(ota, 0x1000000)
print("  ", r.verdict)
for c in r.checks:
    print("  [%s] %-18s %s" % (c.level, c.name, c.message))

print()
print("== 裸镜像 16MB 对 32MB 目标（不应报容量错）==")
r2 = validate.check_file(ota, 0x2000000)
print("  ", r2.verdict, "fails=", len(r2.failures))