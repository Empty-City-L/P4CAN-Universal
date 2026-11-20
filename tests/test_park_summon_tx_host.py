#!/usr/bin/env python3
"""Host test for the park/summon frame encoders.

Mirrors park_summon_tx.h one-to-one (same constants, same arithmetic, same bit
positions from the talas9 DBC) so the layout can be verified without a host C++
toolchain. The C++ twin in tests/test_park_summon_tx_host.cpp runs the same
assertions where g++ is available; the firmware build itself compile-checks the
header.

Run: python tests/test_park_summon_tx_host.py
"""
import sys

LAT_LIMIT_E6 = 134217727          # 28-bit signed
LON_LIMIT_E6 = 268435455          # 29-bit signed
RATE_MIN, RATE_MAX = 1, 20
DEADLINE_MIN, DEADLINE_MAX, DEADLINE_DFLT = 500, 10000, 2500

fails = []
checks = [0]


def check(cond, msg):
    checks[0] += 1
    if not cond:
        fails.append(msg)


def set_bit(data, bit, val):
    if val:
        data[bit // 8] |= 1 << (bit % 8)
    else:
        data[bit // 8] &= ~(1 << (bit % 8)) & 0xFF


def read_bits(data, start, length):
    v = 0
    for i in range(length):
        b = start + i
        if (data[b // 8] >> (b % 8)) & 1:
            v |= 1 << i
    return v


def sign_extend(v, bits):
    return v - (1 << bits) if v & (1 << (bits - 1)) else v


def tesla_additive_checksum(can_id, data):
    """Same model as tesla_can_fields_pure.h: id bytes XOR data[0..6] XOR 0x0F."""
    s = (can_id & 0xFF) ^ ((can_id >> 8) & 0xFF)
    for b in data[:7]:
        s ^= b
    return s ^ 0x0F


def orient_sanitize(deci_deg):
    v = deci_deg % 3600
    if v < 0:
        v += 3600
    return v


def orient_raw(deci_deg):
    """7-bit field, LSB = 2.8125 deg = 45/16 deg."""
    return ((orient_sanitize(deci_deg) * 16) // 450) & 0x7F


def build_goal(lat_e6, lon_e6, orient_deci):
    out = bytearray(8)
    lat = lat_e6 & 0x0FFFFFFF          # 28 bits two's complement
    lon = lon_e6 & 0x1FFFFFFF          # 29 bits two's complement
    for i in range(28):
        set_bit(out, i, (lat >> i) & 1)
    for i in range(29):
        set_bit(out, 28 + i, (lon >> i) & 1)
    raw = orient_raw(orient_deci)
    for i in range(7):
        set_bit(out, 57 + i, (raw >> i) & 1)
    return bytes(out)


def apply_3fd_mux1(data, autopark, factory_summon, hardcore):
    if len(data) != 8 or (data[0] & 0x07) != 1:
        return None
    d = bytearray(data)
    set_bit(d, 39, factory_summon)     # byte 4 bit 7
    set_bit(d, 47, hardcore)           # byte 5 bit 7
    set_bit(d, 51, autopark)           # byte 6 bit 3
    set_bit(d, 63, True)               # mux1 valid
    return bytes(d)


def apply_238(data, parallel, perpendicular):
    if len(data) != 8:
        return None
    if data[7] != tesla_additive_checksum(0x238, data):
        return None                     # refuse to corrupt a bad stock frame
    d = bytearray(data)
    if bool(d[3] & 0x40) == parallel and bool(d[3] & 0x80) == perpendicular:
        return None                     # already in the requested state
    set_bit(d, 30, parallel)
    set_bit(d, 31, perpendicular)
    counter = ((d[6] >> 4) + 1) & 0x0F
    d[6] = (d[6] & 0x0F) | (counter << 4)
    d[7] = tesla_additive_checksum(0x238, d)
    return bytes(d)


# ---- orientation ----------------------------------------------------------
check(orient_raw(900) == 32, "orient 90.0 deg -> raw 32 (got %d)" % orient_raw(900))
check(orient_raw(0) == 0, "orient 0 -> raw 0")
check(orient_raw(3599) == 127, "orient 359.9 -> raw 127 (got %d)" % orient_raw(3599))
check(orient_raw(3600) == 0, "orient wraps 360 -> 0")
check(orient_sanitize(-100) == 3500, "negative heading normalises")

# ---- 0x3DC goal round-trip ------------------------------------------------
cases = [
    (37394944, -122084620, 900),      # San Francisco, 90 deg
    (-33868800, 151209300, 0),        # Sydney, 0 deg
    (0, 0, 1800),
    (LAT_LIMIT_E6, -LON_LIMIT_E6, 3599),
]
for lat_e6, lon_e6, ori in cases:
    frame = build_goal(lat_e6, lon_e6, ori)
    check(len(frame) == 8, "goal frame is 8 bytes")
    got_lat = sign_extend(read_bits(frame, 0, 28), 28)
    got_lon = sign_extend(read_bits(frame, 28, 29), 29)
    got_ori = read_bits(frame, 57, 7)
    check(got_lat == lat_e6, "lat round-trip %d -> %d" % (lat_e6, got_lat))
    check(got_lon == lon_e6, "lon round-trip %d -> %d" % (lon_e6, got_lon))
    check(got_ori == orient_raw(ori), "orient round-trip %d -> %d" % (orient_raw(ori), got_ori))

# ---- 0x3FD mux1 bits ------------------------------------------------------
base = bytes([0x01, 0, 0, 0, 0, 0, 0, 0])
out = apply_3fd_mux1(base, True, True, False)
check(out is not None, "3fd mux1 accepted")
check((out[6] >> 3) & 1 == 1, "bit51 autopark set")
check((out[4] >> 7) & 1 == 1, "bit39 factorySummon set")
check((out[5] >> 7) & 1 == 0, "bit47 hardCoreSummon stays clear")
check((out[7] >> 7) & 1 == 1, "bit63 mux1Valid kept")
check(apply_3fd_mux1(bytes(8), True, True, True) is None, "3fd mux0 rejected")

# ---- 0x238 bits + counter + checksum -------------------------------------
stock = bytearray(8)
stock[6] = 0x30
stock[7] = tesla_additive_checksum(0x238, stock)
patched = apply_238(bytes(stock), True, False)
check(patched is not None, "238 accepted a valid stock frame")
check((patched[3] >> 6) & 1 == 1, "bit30 parallel set")
check((patched[3] >> 7) & 1 == 0, "bit31 perpendicular stays clear")
check(((patched[6] >> 4) & 0xF) == 4, "counter increments 3 -> 4")
check(patched[7] == tesla_additive_checksum(0x238, patched), "checksum recomputed")
check(apply_238(patched, True, False) is None, "238 is idempotent")
bad = bytearray(8)
bad[7] = 0xAA
check(apply_238(bytes(bad), True, False) is None, "238 rejects a bad stock checksum")

# ---- ranges --------------------------------------------------------------
check(-LAT_LIMIT_E6 >= -(1 << 27), "lat range fits the 28-bit signed field")
check(LAT_LIMIT_E6 <= (1 << 27) - 1, "lat upper bound fits")
check(-LON_LIMIT_E6 >= -(1 << 28), "lon range fits the 29-bit signed field")
check(LON_LIMIT_E6 <= (1 << 28) - 1, "lon upper bound fits")


# ---- park request enum (4 bit at 28) --------------------------------------
def apply_request(data, request):
    if request > 12:
        return None
    d = bytearray(data)
    for i in range(4):
        set_bit(d, 28 + i, (request >> i) & 1)
    return bytes(d)

base293 = bytes(8)
got = apply_request(base293, 12)          # BEGIN_PARKING
check(read_bits(got, 28, 4) == 12, "autoParkRequest BEGIN_PARKING encodes")
got = apply_request(base293, 1)           # PARK_LEFT_PARALLEL
check(read_bits(got, 28, 4) == 1, "autoParkRequest left parallel encodes")
check(apply_request(base293, 13) is None, "request 13 rejected")
check(apply_request(base293, 15) is None, "SNA 15 rejected")
# non-request bits must survive
seed = bytes([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08])
got = apply_request(seed, 9)
check(got[:3] == seed[:3] and got[4:] == seed[4:], "request write leaves other fields intact")

# ---- mux1 ownership: bit47 is set-only (R79 owns it) ----------------------
def patch_mux1(data, factory_summon, autopark, hardcore):
    if (data[0] & 0x07) != 1:
        return None
    d = bytearray(data)
    set_bit(d, 39, factory_summon)
    if autopark:
        set_bit(d, 51, True)
    if hardcore:
        set_bit(d, 47, True)
    return bytes(d)

mux1 = bytes([0x01, 0, 0, 0, 0, 0x80, 0, 0])   # bit47 already set by R79
out = patch_mux1(mux1, False, False, False)
check((out[5] >> 7) & 1 == 1, "patch never clears bit47 that R79 set")
out = patch_mux1(mux1, True, True, True)
check((out[4] >> 7) & 1 == 1, "bit39 factory summon set")
check((out[6] >> 3) & 1 == 1, "bit51 autopark set")

# ---- mux0 ownership: FSD owns bit46 --------------------------------------
def patch_mux0(data, fsd_enable, fsd_has, autosteer, fsd_owns46):
    if (data[0] & 0x07) != 0:
        return None
    d = bytearray(data)
    if not fsd_owns46:
        set_bit(d, 46, fsd_enable)
    set_bit(d, 47, fsd_has)
    set_bit(d, 48, autosteer)
    return bytes(d)

mux0 = bytes(8)
out = patch_mux0(mux0, True, False, False, True)
check((out[5] >> 6) & 1 == 0, "bit46 untouched while FSD owns it")
out = patch_mux0(mux0, True, False, False, False)
check((out[5] >> 6) & 1 == 1, "bit46 written when FSD is off")

if fails:
    print("park_summon_tx: %d FAILURES" % len(fails))
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("park_summon_tx: all %d checks passed" % checks[0])