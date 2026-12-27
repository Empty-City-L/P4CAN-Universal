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
    """Same model as tesla_can_fields_pure.h and opendbc car/tesla/teslacan.py:
    (id low byte) + (id high byte) + every data byte except the checksum byte."""
    s = (can_id & 0xFF) + ((can_id >> 8) & 0xFF)
    for b in data[:7]:
        s += b
    return s & 0xFF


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

# ---- 0x3F8 UI_driverAssistControl extras ---------------------------------
ENUM_SNA = 3
DIST_SNA = 63


def apply_self_park(data, heartbeat_en, heartbeat, auto_summon,
                    entry, exit_t, request, reverse_dist, smart_type):
    """Mirror of parkSummonApplySelfParkPure (talas9 msgs 1016 bit positions)."""
    if len(data) != 8:
        return None
    d = bytearray(data)
    changed = False
    if heartbeat_en:
        for i in range(2):
            set_bit(d, 2 + i, (heartbeat & 0x03) >> i & 1)
        changed = True
    if auto_summon and not ((d[1] >> 2) & 1):
        set_bit(d, 10, True)
        changed = True
    if exit_t <= 2:
        for i in range(2):
            set_bit(d, 24 + i, (exit_t >> i) & 1)
        changed = True
    if entry <= 2:
        for i in range(2):
            set_bit(d, 26 + i, (entry >> i) & 1)
        changed = True
    if request != 0 and request <= 12:
        for i in range(4):
            set_bit(d, 28 + i, (request >> i) & 1)
        changed = True
    if reverse_dist <= 62:
        for i in range(6):
            set_bit(d, 32 + i, (reverse_dist >> i) & 1)
        changed = True
    if smart_type <= 2:
        for i in range(2):
            set_bit(d, 58 + i, (smart_type >> i) & 1)
        changed = True
    return bytes(d) if changed else None


stock3f8 = bytes(8)
# everything at SNA: nothing is written, so the vehicle's own values survive
check(apply_self_park(stock3f8, False, 0, False, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA) is None,
      "0x3F8 untouched when every extra is SNA")

# heartbeat is a 2-bit rolling counter at bits 2..3
for hb in (0, 1, 2, 3):
    out = apply_self_park(stock3f8, True, hb, False, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA)
    check(read_bits(out, 2, 2) == hb, "heartbeat %d encodes" % hb)
check(read_bits(apply_self_park(stock3f8, True, 3, False, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA), 2, 2) == 3,
      "heartbeat wraps at 3 (2-bit field)")

# autoSummon is set-only: it never clears a bit the vehicle set
out = apply_self_park(stock3f8, False, 0, True, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA)
check(read_bits(out, 10, 1) == 1, "autoSummonEnable sets bit10")
already = bytearray(8); set_bit(already, 10, True)
out = apply_self_park(bytes(already), False, 0, False, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA)
check(out is None, "autoSummon off never clears bit10")

# entry / exit type, reverse distance, smart summon type
out = apply_self_park(stock3f8, False, 0, False, 2, 1, 0, 12, 1)
check(read_bits(out, 26, 2) == 2, "entryType left turn encodes")
check(read_bits(out, 24, 2) == 1, "exitType right turn encodes")
check(read_bits(out, 32, 6) == 12, "reverseDist 12 encodes")
check(read_bits(out, 58, 2) == 1, "smartSummonType FIND_ME encodes")
check(apply_self_park(stock3f8, False, 0, False, 4, ENUM_SNA, 0, DIST_SNA, ENUM_SNA) is None,
      "entryType 4 is out of range and writes nothing")

# 0x3F8 self-park request table: 1 forward / 2 reverse / 3 abort / 11 smart summon
for req, name in ((1, "SELF_PARK_FORWARD"), (2, "SELF_PARK_REVERSE"),
                  (3, "ABORT"), (11, "SMART_SUMMON")):
    out = apply_self_park(stock3f8, False, 0, False, ENUM_SNA, ENUM_SNA, req, DIST_SNA, ENUM_SNA)
    check(read_bits(out, 28, 4) == req, "0x3F8 request %s encodes" % name)
check(apply_self_park(stock3f8, False, 0, False, ENUM_SNA, ENUM_SNA, 13, DIST_SNA, ENUM_SNA) is None,
      "0x3F8 request 13 rejected")

# non-target bits survive
seed3f8 = bytes([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])
out = apply_self_park(seed3f8, True, 2, False, ENUM_SNA, ENUM_SNA, 0, DIST_SNA, ENUM_SNA)
check(out[0] == ((seed3f8[0] & 0xF3) | ((2 & 0x03) << 2)),
      "heartbeat write only touches bits 2..3 (byte %02X)" % out[0])
check(out[7] == seed3f8[7], "0x3F8 has no checksum: byte 7 untouched")

# ---- 0x293 command frame: counter + checksum must be repaired -------------
def send_request_293(stock, request):
    """Mirror of parkSummonSendRequest293."""
    if len(stock) != 8:
        return None
    if stock[7] != tesla_additive_checksum(0x293, stock):
        return None                    # refuse a stock frame with a bad checksum
    d = bytearray(stock)
    for i in range(4):
        set_bit(d, 28 + i, (request >> i) & 1)
    counter = ((d[6] >> 4) + 1) & 0x0F
    d[6] = (d[6] & 0x0F) | (counter << 4)
    d[7] = tesla_additive_checksum(0x293, d)
    return bytes(d)


stock293 = bytearray(8)
stock293[6] = 0x50                            # counter nibble = 5
stock293[7] = tesla_additive_checksum(0x293, stock293)
cmd = send_request_293(bytes(stock293), 12)    # BEGIN_PARKING
check(cmd is not None, "0x293 accepted a valid stock frame")
check(read_bits(cmd, 28, 4) == 12, "0x293 autoParkRequest encodes")
check(((cmd[6] >> 4) & 0xF) == 6, "0x293 counter advances 5 -> 6")
check(cmd[7] == tesla_additive_checksum(0x293, cmd), "0x293 checksum recomputed after patch")
check(cmd[6] & 0x0F == stock293[6] & 0x0F, "0x293 low nibble (UI_selfParkTune) untouched")
bad293 = bytearray(stock293); bad293[7] = (bad293[7] + 1) & 0xFF
check(send_request_293(bytes(bad293), 12) is None, "0x293 rejects a stock frame with a bad checksum")

# the additive model itself must match opendbc's teslacan.tesla_checksum
check(tesla_additive_checksum(0x293, bytes([1, 2, 3, 4, 5, 6, 7, 0])) ==
      ((0x93 + 0x02 + 1 + 2 + 3 + 4 + 5 + 6 + 7) & 0xFF),
      "checksum model is additive like opendbc")

if fails:
    print("park_summon_tx: %d FAILURES" % len(fails))
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("park_summon_tx: all %d checks passed" % checks[0])