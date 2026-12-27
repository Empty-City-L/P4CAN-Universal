#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4CAN 激活码工具（ECDSA P-256 签名版）
=====================================
固件只内置公钥；私钥只在本工具/签发端，提取固件无法伪造激活码。

激活码结构（74 字节 -> Crockford Base32，119 字符）：
  payload = version(1) | flags(1) | days(2,BE) | devHash(4) | serial(2,BE)
  code    = Base32(payload || ECDSA-P256-SHA256(payload))

devHash = SHA-256("P4CAN-LICENSE-V1|" + 设备码)[0:4]

用法：
  python gen_license.py --genkey
  python gen_license.py --device A1B2C3D4E5F6
  python gen_license.py --device A1B2C3D4E5F6 --flags 3 --days 365 --serial 1
  python gen_license.py --device A1B2C3D4E5F6 --code <激活码>     # 校验
  python gen_license.py --file devices.txt --out activations.csv
"""
import argparse
import csv
import hashlib
import os
import re
import secrets
import sys

B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

# P-256 (secp256r1)
P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF
A = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFC
B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B
GX = 0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296
GY = 0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5
N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551

# 不内置任何私钥。签发时通过 --key 或环境变量 P4CAN_LICENSE_PRIVATE_KEY 提供，
# 并先用 --genkey 生成自己的密钥对。以下示例公钥仅用于无密钥时校验示例固件激活码。
EXAMPLE_PUBLIC_KEY = (
    0x1772AE42D0308AB6D5BCC6DE4A039925091EF1D18D718E14B940F2D310A0B68A,
    0x691CFDC2706AE481E27F09C223B351D40CCC44B5E588AA56EF9A5C2176B884E9,
)


def _jac_double(pt):
    X, Y, Z = pt
    if Y == 0:
        return (0, 0, 0)
    Z2 = Z * Z % P
    S = 4 * X * Y * Y % P
    M = 3 * (X - Z2) * (X + Z2) % P  # a = -3
    X2 = (M * M - 2 * S) % P
    Y2 = (M * (S - X2) - 8 * Y * Y * Y * Y) % P
    Z2 = 2 * Y * Z % P
    return (X2, Y2, Z2)


def _jac_add(p1, p2):
    X1, Y1, Z1 = p1
    X2, Y2, Z2 = p2
    if Z1 == 0:
        return p2
    if Z2 == 0:
        return p1
    Z1Z1 = Z1 * Z1 % P
    Z2Z2 = Z2 * Z2 % P
    U1 = X1 * Z2Z2 % P
    U2 = X2 * Z1Z1 % P
    S1 = Y1 * Z2 * Z2Z2 % P
    S2 = Y2 * Z1 * Z1Z1 % P
    if U1 == U2:
        if S1 != S2:
            return (0, 0, 0)
        return _jac_double(p1)
    H = (U2 - U1) % P
    I = (2 * H) ** 2 % P
    J = H * I % P
    r = 2 * (S2 - S1) % P
    V = U1 * I % P
    X3 = (r * r - J - 2 * V) % P
    Y3 = (r * (V - X3) - 2 * S1 * J) % P
    Z3 = ((Z1 + Z2) ** 2 - Z1Z1 - Z2Z2) * H % P
    return (X3, Y3, Z3)


def _jac_mul(k, pt):
    R = (0, 0, 0)
    Q = (pt[0], pt[1], 1)
    while k:
        if k & 1:
            R = _jac_add(R, Q)
        Q = _jac_double(Q)
        k >>= 1
    return R


def _affine(pt):
    X, Y, Z = pt
    if Z == 0:
        return None
    zi = pow(Z, P - 2, P)
    zi2 = zi * zi % P
    return (X * zi2 % P, Y * zi2 * zi % P)


def _pubkey(d):
    return _affine(_jac_mul(d, (GX, GY)))


def _sign(d, msg):
    z = int.from_bytes(hashlib.sha256(msg).digest(), "big")
    while True:
        k = secrets.randbelow(N - 1) + 1
        R = _affine(_jac_mul(k, (GX, GY)))
        r = R[0] % N
        if r == 0:
            continue
        s = pow(k, -1, N) * (z + r * d) % N
        if s == 0:
            continue
        return r.to_bytes(32, "big") + s.to_bytes(32, "big")


def _verify(pub, msg, sig):
    r = int.from_bytes(sig[:32], "big")
    s = int.from_bytes(sig[32:], "big")
    if not (1 <= r < N and 1 <= s < N):
        return False
    z = int.from_bytes(hashlib.sha256(msg).digest(), "big")
    w = pow(s, -1, N)
    u1 = z * w % N
    u2 = r * w % N
    X = _affine(_jac_add(_jac_mul(u1, (GX, GY)), _jac_mul(u2, pub)))
    return X is not None and X[0] % N == r


def normalize_device(text):
    d = re.sub(r"[^0-9A-Fa-f]", "", text).upper()
    if len(d) != 12:
        raise ValueError("设备码应为 12 位十六进制，实际为 %r" % text)
    return d


def device_hash(device_id):
    return hashlib.sha256(("P4CAN-LICENSE-V1|" + device_id).encode("ascii")).digest()[:4]


def b32_encode(data):
    acc = 0
    bits = 0
    out = []
    for byte in data:
        acc = (acc << 8) | byte
        bits += 8
        while bits >= 5:
            bits -= 5
            out.append(B32[(acc >> bits) & 31])
        if bits:
            acc &= (1 << bits) - 1
    if bits:
        out.append(B32[(acc << (5 - bits)) & 31])
    return "".join(out)


def b32_decode(text):
    acc = 0
    bits = 0
    out = bytearray()
    for ch in text.upper():
        if ch in "-_ \t\r\n":
            continue
        if ch in "IL":
            ch = "1"
        if ch == "O":
            ch = "0"
        if ch == "U":
            ch = "V"
        if ch not in B32:
            raise ValueError("非法字符: %r" % ch)
        acc = (acc << 5) | B32.index(ch)
        bits += 5
        while bits >= 8:
            bits -= 8
            out.append((acc >> bits) & 0xFF)
        if bits:
            acc &= (1 << bits) - 1
    if bits >= 5 or (bits and acc):
        raise ValueError("激活码尾部填充错误")
    return bytes(out)


def build_payload(device_id, flags=0, days=0, serial=0):
    return (bytes([1, flags & 0xFF]) + (days & 0xFFFF).to_bytes(2, "big") +
            device_hash(device_id) + (serial & 0xFFFF).to_bytes(2, "big"))


def mint(device_id, private_key, flags=0, days=0, serial=0):
    payload = build_payload(device_id, flags, days, serial)
    sig = _sign(private_key, payload)
    return b32_encode(payload + sig)


def verify_code(device_id, code, pub):
    try:
        raw = b32_decode(code)
    except ValueError:
        return False
    if len(raw) != 74:
        return False
    payload, sig = raw[:10], raw[10:]
    if payload[0] != 1:
        return False
    if payload[4:8] != device_hash(device_id):
        return False
    return _verify(pub, payload, sig)


def main(argv=None):
    ap = argparse.ArgumentParser(description="P4CAN ECDSA 激活码工具")
    ap.add_argument("--genkey", action="store_true", help="生成新的 P-256 密钥对")
    ap.add_argument("--device", help="设备码，12 位十六进制")
    ap.add_argument("--file", help="批量文件，每行一个设备码")
    ap.add_argument("--code", help="校验已有激活码（配合 --device）")
    ap.add_argument("--key", help="签名私钥（64 位 hex）；也可用环境变量 P4CAN_LICENSE_PRIVATE_KEY")
    ap.add_argument("--flags", type=int, default=0, help="功能位 0-255")
    ap.add_argument("--days", type=int, default=0, help="有效天数，0=永久")
    ap.add_argument("--serial", type=int, default=0, help="序号 0-65535")
    ap.add_argument("--out", help="输出 CSV 路径")
    args = ap.parse_args(argv)

    if args.genkey:
        d = secrets.randbelow(N - 1) + 1
        x, y = _pubkey(d)
        print("PRIVATE_KEY=" + d.to_bytes(32, "big").hex())
        print("PUBLIC_X=" + x.to_bytes(32, "big").hex())
        print("PUBLIC_Y=" + y.to_bytes(32, "big").hex())
        print()
        print("把 PUBLIC_X/PUBLIC_Y 按顺序填进 license_pubkey.h 的 P4_LICENSE_PUBKEY[64]。")
        print("私钥只保存在签发机器，不要写进固件或公开仓库。")
        return 0

    if not args.device and not args.file:
        ap.error("需要 --device 或 --file（或用 --genkey）")

    key_text = args.key or os.environ.get("P4CAN_LICENSE_PRIVATE_KEY")
    private_key = None
    if key_text:
        key_hex = re.sub(r"[^0-9A-Fa-f]", "", key_text)
        if len(key_hex) != 64:
            ap.error("--key / P4CAN_LICENSE_PRIVATE_KEY 需要 64 位十六进制")
        private_key = int(key_hex, 16)

    if args.code:
        pub = _pubkey(private_key) if private_key is not None else EXAMPLE_PUBLIC_KEY
        dev = normalize_device(args.device)
        ok = verify_code(dev, args.code, pub)
        print("%s  %s" % (dev, "OK" if ok else "INVALID"))
        return 0 if ok else 1

    if private_key is None:
        ap.error("签发激活码需要 --key 或环境变量 P4CAN_LICENSE_PRIVATE_KEY；可先用 --genkey 生成密钥对")
    pub = _pubkey(private_key)
    rows = []
    if args.device:
        dev = normalize_device(args.device)
        rows.append((dev, mint(dev, private_key, args.flags, args.days, args.serial)))
    else:
        with open(args.file, "r", encoding="utf-8-sig") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                dev = normalize_device(line)
                rows.append((dev, mint(dev, private_key, args.flags, args.days, args.serial)))

    if args.out:
        with open(args.out, "w", newline="", encoding="utf-8-sig") as fh:
            w = csv.writer(fh)
            w.writerow(["device_id", "activation_code"])
            w.writerows(rows)
        print("已写入 %s（%d 条）" % (args.out, len(rows)))
    else:
        for dev, code in rows:
            print("%s  %s" % (dev, code))
    return 0


if __name__ == "__main__":
    sys.exit(main())