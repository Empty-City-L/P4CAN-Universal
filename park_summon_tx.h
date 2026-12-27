// ---------------------------------------------------------------------------
// PARK (Tesla autopark) & Summon CONTROL path.
//
// Companion to park_summon_rx.h (display-only monitor). This module adds the
// transmit side, restricted to three well-defined UI bits plus the summon goal:
//
//   0x3FD UI_autopilotControl  mux1   : bit 39 UI_factorySummonEnable
//                                       bit 47 UI_hardCoreSummon
//                                       bit 51 UI_enableTeslaAutopark
//   0x238 UI_driverAssistMapData      : bit 30 UI_parallelAutoparkEnabled
//                                       bit 31 UI_perpendicularAutoparkEnabled
//   0x3F8 UI_driverAssistControl      : bits 2..3  UI_summonHeartbeat
//                                       bit 10     UI_autoSummonEnable
//                                       bits 24..25/26..27 UI_summonExit/EntryType
//                                       bits 28..31 UI_selfParkRequest
//                                       bits 32..37 UI_summonReverseDist
//                                       bits 58..59 UI_smartSummonType
//   0x293 UI_chassisControl           : bits 28..31 UI_autoParkRequest
//                                       (counter bits 52..55 + checksum 56..63
//                                        are repaired on every command frame)
//   0x3DC UI_summonGoal               : lat 0|28 signed, lon 28|29 signed,
//                                       orientation 57|7 (LSB 2.8125 deg)
//
// Design rules (vehicle motion control, so everything fails closed):
//   * master arm switch, default OFF, persisted in NVS;
//   * goal TX needs a UI keepalive - it stops itself after deadlineMs;
//   * gates: gear PARK confirmed, speed valid and 0, AP inactive, no DI panic,
//     park sequence idle, CAN not in maintenance;
//   * 0x238/0x3FD are echo-modified copies of the stock frame, never invented;
//   * 0x238 carries a counter + additive checksum, so both are recomputed;
//   * every transmitted frame is counted, every rejection has a reason.
// ---------------------------------------------------------------------------
#ifndef PARK_SUMMON_TX_H
#define PARK_SUMMON_TX_H

#include <Arduino.h>
#include <Preferences.h>

#include "park_summon_rx.h"

// ---- limits ---------------------------------------------------------------
static constexpr uint8_t  P4PS_CFG_VERSION      = 2;
static constexpr uint8_t  P4PS_RATE_MIN_HZ      = 1;
static constexpr uint8_t  P4PS_RATE_MAX_HZ      = 20;
static constexpr uint16_t P4PS_DEADLINE_MIN_MS  = 500;
static constexpr uint16_t P4PS_DEADLINE_MAX_MS  = 10000;
static constexpr uint16_t P4PS_DEADLINE_DFLT_MS = 2500;
static constexpr int32_t  P4PS_LAT_LIMIT_E6     = 134217727;   // 28-bit signed
static constexpr int32_t  P4PS_LON_LIMIT_E6     = 268435455;   // 29-bit signed

// ---- gate reasons (stable codes for the UI) -------------------------------
enum ParkSummonGate : uint8_t {
  P4PS_GATE_OK = 0,
  P4PS_GATE_DISABLED,          // master arm off
  P4PS_GATE_NO_GOAL,           // goalActive false
  P4PS_GATE_DEADLINE,          // UI keepalive expired
  P4PS_GATE_MAINTENANCE,       // CAN maintenance / administrative hold
  P4PS_GATE_BUS,               // CAN B is not the chassis bus
  P4PS_GATE_GEAR,              // gear not confirmed PARK
  P4PS_GATE_AP_ACTIVE,         // AP active
  P4PS_GATE_SPEED,             // speed invalid or non-zero
  P4PS_GATE_PANIC,             // DI_summonInPanic
  P4PS_GATE_PARK_ACTIVE,       // park sequence running (mutually exclusive)
  P4PS_GATE_SESSION_MAX,       // summon session exceeded its hard duration
  P4PS_GATE_PANIC_LATCH,       // panic seen during a session; needs a fresh arm
  P4PS_GATE_TX_FAIL            // transmit rejected by the barrier/controller
};

static inline const char *parkSummonGateName(uint8_t gate) {
  switch (gate) {
    case P4PS_GATE_OK: return "OK";
    case P4PS_GATE_DISABLED: return "DISABLED";
    case P4PS_GATE_NO_GOAL: return "NO_GOAL";
    case P4PS_GATE_DEADLINE: return "KEEPALIVE_EXPIRED";
    case P4PS_GATE_MAINTENANCE: return "CAN_MAINTENANCE";
    case P4PS_GATE_BUS: return "BUS_NOT_CHASSIS";
    case P4PS_GATE_GEAR: return "GEAR_NOT_PARK";
    case P4PS_GATE_AP_ACTIVE: return "AP_ACTIVE";
    case P4PS_GATE_SPEED: return "SPEED_NOT_ZERO";
    case P4PS_GATE_PANIC: return "SUMMON_PANIC";
    case P4PS_GATE_PARK_ACTIVE: return "PARK_SEQUENCE_ACTIVE";
    case P4PS_GATE_SESSION_MAX: return "SESSION_TIMEOUT";
    case P4PS_GATE_PANIC_LATCH: return "PANIC_LATCHED";
    case P4PS_GATE_TX_FAIL: return "TX_REJECTED";
    default: return "UNKNOWN";
  }
}

// ---- configuration --------------------------------------------------------
struct ParkSummonCfg {
  uint8_t  version;
  bool     enabled;            // master arm
  bool     autopark;           // 0x3FD m1 bit 51
  bool     parallelPark;       // 0x238 bit 30
  bool     perpendicularPark;  // 0x238 bit 31
  bool     factorySummon;      // 0x3FD m1 bit 39
  bool     hardCoreSummon;     // 0x3FD m1 bit 47
  bool     goalActive;         // 0x3DC transmission armed
  uint8_t  rateHz;             // 0x3DC repetition
  int32_t  latE6;              // goal latitude, degrees * 1e6
  int32_t  lonE6;              // goal longitude, degrees * 1e6
  int16_t  orientDeciDeg;      // goal heading, 0.1 deg (0..3599)
  uint16_t deadlineMs;         // keepalive window
  uint8_t  factorySpeedMph;    // 0x425 APP_factoryGoalSpeed (0..100)
  uint32_t maxSessionMs;       // hard session cap, 0 = unlimited
  bool     autoparkOwned;      // may clear bit51 again when autopark turns off
  uint8_t  autoParkRequest;    // 0x293 bit28 enum (0 NONE .. 12 BEGIN_PARKING)
  uint8_t  selfParkRequest;    // 0x3F8 bit28 enum
  bool     fsdEnableM0;        // 0x3FD mux0 bit 46 UI_enableFullSelfDriving
  bool     fsdHasM0;           // 0x3FD mux0 bit 47 UI_hasFullSelfDriving
  bool     autosteerM0;        // 0x3FD mux0 bit 48 UI_autosteerActivation
  // ---- 0x3F8 UI_driverAssistControl extras (v2) ---------------------------
  bool     autoSummon;         // bit 10 UI_autoSummonEnable  (set-only)
  bool     heartbeatEn;        // bits 2..3 UI_summonHeartbeat rolling counter
  uint8_t  entryType;          // bits 26..27  0 STRAIGHT 1 TURN_RIGHT 2 TURN_LEFT 3 SNA
  uint8_t  exitType;           // bits 24..25  same encoding
  uint8_t  reverseDist;        // bits 32..37  0..62 m, 63 SNA
  uint8_t  smartSummonType;    // bits 58..59  0 PIN_DROP 1 FIND_ME 2 SMART_AUTOPARK 3 SNA
};

static inline uint8_t parkSummonRateSanitizePure(uint8_t rateHz) {
  if (rateHz < P4PS_RATE_MIN_HZ) return P4PS_RATE_MIN_HZ;
  if (rateHz > P4PS_RATE_MAX_HZ) return P4PS_RATE_MAX_HZ;
  return rateHz;
}

static inline uint16_t parkSummonDeadlineSanitizePure(uint16_t ms) {
  if (ms < P4PS_DEADLINE_MIN_MS) return P4PS_DEADLINE_MIN_MS;
  if (ms > P4PS_DEADLINE_MAX_MS) return P4PS_DEADLINE_MAX_MS;
  return ms;
}

static inline bool parkSummonLatValidPure(int32_t latE6) {
  return latE6 >= -P4PS_LAT_LIMIT_E6 && latE6 <= P4PS_LAT_LIMIT_E6;
}
static inline bool parkSummonLonValidPure(int32_t lonE6) {
  return lonE6 >= -P4PS_LON_LIMIT_E6 && lonE6 <= P4PS_LON_LIMIT_E6;
}
static inline int16_t parkSummonOrientSanitizePure(int32_t deciDeg) {
  int32_t v = deciDeg % 3600;
  if (v < 0) v += 3600;
  return (int16_t)v;
}

// 0.1 deg -> 7-bit field with an LSB of 2.8125 deg (= 45/16 deg).
static inline uint8_t parkSummonOrientRawPure(int16_t orientDeciDeg) {
  const int16_t norm = parkSummonOrientSanitizePure(orientDeciDeg);
  const int32_t raw = ((int32_t)norm * 16) / 450;
  return (uint8_t)(raw & 0x7F);
}

// ---- runtime state --------------------------------------------------------
struct ParkSummonStats {
  uint32_t goalTxOk;
  uint32_t goalTxFail;
  uint32_t goalBlocked;
  uint32_t muxOk;
  uint32_t muxFail;
  uint32_t muxSkipped;
  uint32_t gateStops;
  uint8_t  lastGate;
  uint32_t lastGoalMs;
  uint32_t armedMs;
  uint32_t sessionStartMs;
  uint32_t factoryTxOk;
  uint32_t factoryTxFail;
  uint32_t udsTxOk;
  uint32_t udsTxFail;
  uint32_t udsLastMs;
  uint32_t parkReqTxOk;
  uint32_t parkReqTxFail;
  uint32_t parkReqBlocked;
  uint32_t patch238Rejected;   // stock frame had a bad checksum / already matched
  uint32_t selfParkTxOk;       // 0x3F8 frames accepted by the controller
  uint32_t selfParkTxFail;
  uint32_t abortTxOk;          // release / dead-man ABORT frames accepted
  uint32_t holdAccepted;       // hold-to-move calls accepted
  uint32_t holdExpired;        // dead-man window lapsed without a renew
  uint32_t holdBlocked;        // hold stopped by a gate
  bool     armed;
  bool     panicLatched;
};

// 0x3F8 UI_selfParkRequest value table (talas9 2026.26.6.5, message 1016).
// It is NOT the 0x293 UI_autoParkRequest table: same 4-bit field, different
// meaning, and 0x3F8 additionally carries the summon heartbeat.
static constexpr uint8_t P4PS_SELF_PARK_NONE           = 0;
static constexpr uint8_t P4PS_SELF_PARK_FORWARD        = 1;
static constexpr uint8_t P4PS_SELF_PARK_REVERSE        = 2;
static constexpr uint8_t P4PS_SELF_PARK_ABORT          = 3;
static constexpr uint8_t P4PS_SELF_PARK_PRIME          = 4;
static constexpr uint8_t P4PS_SELF_PARK_PAUSE          = 5;
static constexpr uint8_t P4PS_SELF_PARK_RESUME         = 6;
static constexpr uint8_t P4PS_SELF_PARK_AUTO_FORWARD   = 7;
static constexpr uint8_t P4PS_SELF_PARK_AUTO_REVERSE   = 8;
static constexpr uint8_t P4PS_SELF_PARK_AUTO_CANCEL    = 9;
static constexpr uint8_t P4PS_SELF_PARK_AUTO_PRIMED    = 10;
static constexpr uint8_t P4PS_SELF_PARK_SMART_SUMMON   = 11;
static constexpr uint8_t P4PS_SELF_PARK_SMART_NO_OP    = 12;
static constexpr uint8_t P4PS_SELF_PARK_SNA            = 15;

static constexpr uint8_t P4PS_ENUM_SNA   = 3;    // 2-bit "signal not available"
static constexpr uint8_t P4PS_DIST_SNA   = 63;   // 6-bit "signal not available"
static constexpr uint16_t P4PS_HOLD_WINDOW_MS = 700;  // dead-man window for hold-to-move

static ParkSummonCfg parkSummonCfg = {
    P4PS_CFG_VERSION, false, false, false, false, false, false,
    false, 10, 0, 0, 0, P4PS_DEADLINE_DFLT_MS,
    0, 0,
    false, 0, 0,
    false, false, false,
    false, false, P4PS_ENUM_SNA, P4PS_ENUM_SNA, P4PS_DIST_SNA, P4PS_ENUM_SNA};
static ParkSummonStats parkSummonStats = {};
static portMUX_TYPE parkSummonMux = portMUX_INITIALIZER_UNLOCKED;
static uint32_t parkSummonNextTxMs = 0;
static bool parkSummonLoaded = false;

// Hold-to-move (Smart Summon remote): the operator holds a direction button and
// the app re-sends the request faster than P4PS_HOLD_WINDOW_MS. Letting go, or
// any missed window, stops the request and sends one ABORT, so a lost phone or
// a dead app can never leave the car creeping.
static volatile uint8_t  parkSummonHoldDir = 0;        // 0 idle, 1 forward, 2 reverse
static volatile uint32_t parkSummonHoldUntilMs = 0;
static volatile uint8_t  parkSummonAbortTicks = 0;
static uint8_t parkSummonHeartbeat = 0;                // 0..3 rolling counter

// ---- frame builders (pure) ------------------------------------------------
// 0x3DC UI_summonGoal
static inline void parkSummonBuildGoalPure(const ParkSummonCfg &cfg, uint8_t out[8]) {
  memset(out, 0, 8);
  const uint32_t lat = (uint32_t)cfg.latE6 & 0x0FFFFFFFu;   // 28 bits, two's complement
  const uint32_t lon = (uint32_t)cfg.lonE6 & 0x1FFFFFFFu;   // 29 bits
  for (uint8_t i = 0; i < 28; ++i) setBit(out, i, ((lat >> i) & 1u) != 0u);
  for (uint8_t i = 0; i < 29; ++i) setBit(out, 28 + i, ((lon >> i) & 1u) != 0u);
  const uint8_t orient = parkSummonOrientRawPure(cfg.orientDeciDeg);
  for (uint8_t i = 0; i < 7; ++i) setBit(out, 57 + i, ((orient >> i) & 1u) != 0u);
}

// Compose helpers used by the single-echo composers in fsd_settings.h (mux0)
// and vehicle_logic.h (mux1). They patch the caller's copy in place and report
// whether anything changed. Ownership rules:
//   * mux0 bit46 UI_enableFullSelfDriving belongs to the FSD panel while it is
//     enabled - park must not fight it;
//   * mux1 bit47 is set by R79 on every frame, so park may only set it (when
//     Hardcore Summon is requested) and never clears it;
//   * mux1 bits 18/19 belong to R79 and are never touched here.
static bool parkSummonPatchMux0Bits(uint8_t *data) {
  if (data == nullptr) return false;
  if ((data[0] & 0x07u) != 0u) return false;               // mux0 only
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled) return false;
  bool changed = false;
  const bool fsdOwns46 = fsdSettingsEnabled;
  if (!fsdOwns46) {
    if (getBit(data, 46) != cfg.fsdEnableM0) { setBit(data, 46, cfg.fsdEnableM0); changed = true; }
  }
  if (getBit(data, 47) != cfg.fsdHasM0) { setBit(data, 47, cfg.fsdHasM0); changed = true; }
  if (getBit(data, 48) != cfg.autosteerM0) { setBit(data, 48, cfg.autosteerM0); changed = true; }
  if (changed) setBit(data, 63, true);                     // mux0 valid
  return changed;
}

static bool parkSummonPatchMux1Bits(uint8_t *data) {
  if (data == nullptr) return false;
  if ((data[0] & 0x07u) != 1u) return false;               // mux1 only
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled) return false;
  bool changed = false;
  if (getBit(data, 39) != cfg.factorySummon) { setBit(data, 39, cfg.factorySummon); changed = true; }
  if (cfg.autopark && !getBit(data, 51)) { setBit(data, 51, true); changed = true; }
  else if (!cfg.autopark && getBit(data, 51) && cfg.autoparkOwned) { setBit(data, 51, false); changed = true; }
  // bit47: set-only. R79 relies on it being 1.
  if (cfg.hardCoreSummon && !getBit(data, 47)) { setBit(data, 47, true); changed = true; }
  if (changed) setBit(data, 63, true);                     // mux1 valid
  return changed;
}

// 0x425 APP_factorySummonGoal: same lat/lon layout, 7-bit target speed in mph.
static inline void parkSummonBuildFactoryGoalPure(const ParkSummonCfg &cfg, uint8_t out[8]) {
  memset(out, 0, 8);
  const uint32_t lat = (uint32_t)cfg.latE6 & 0x0FFFFFFFu;
  const uint32_t lon = (uint32_t)cfg.lonE6 & 0x1FFFFFFFu;
  for (uint8_t i = 0; i < 28; ++i) setBit(out, i, ((lat >> i) & 1u) != 0u);
  for (uint8_t i = 0; i < 29; ++i) setBit(out, 28 + i, ((lon >> i) & 1u) != 0u);
  const uint8_t speed = (uint8_t)(cfg.factorySpeedMph > 100u ? 100u : cfg.factorySpeedMph);
  for (uint8_t i = 0; i < 7; ++i) setBit(out, 57 + i, ((speed >> i) & 1u) != 0u);
}

// 0x3FD mux0: FSD enable / possession / autosteer activation bits.
static inline bool parkSummonApply3fdMux0Pure(uint8_t data[8], uint8_t dlc,
                                              const ParkSummonCfg &cfg) {
  if (data == nullptr || dlc != 8u) return false;
  if ((data[0] & 0x07u) != 0u) return false;               // mux0 only
  if (!cfg.fsdEnableM0 && !cfg.fsdHasM0 && !cfg.autosteerM0) return false;
  setBit(data, 46, cfg.fsdEnableM0);
  setBit(data, 47, cfg.fsdHasM0);
  setBit(data, 48, cfg.autosteerM0);
  setBit(data, 63, true);                                  // mux0 valid
  return true;
}

static bool parkSummonTransmit(const twai_message_t &msg);   // defined below

// UI_autoParkRequest (0x293) and UI_selfParkRequest (0x3F8) share the 4-bit
// field position at bit 28 but NOT the value table:
//   0x293: 0 NONE, 1 PARK_LEFT_PARALLEL, 2 PARK_LEFT_CROSS, 3 PARK_RIGHT_PARALLEL,
//          4 PARK_RIGHT_CROSS, 5 PULL_OUT_LEFT, 6 PULL_OUT_RIGHT, 7 ABORT,
//          8 COMPLETE, 9 SEARCH, 10 PAUSE, 11 RESUME, 12 BEGIN_PARKING, 15 SNA
//   0x3F8: 1 SELF_PARK_FORWARD, 2 SELF_PARK_REVERSE, 3 ABORT, 4 PRIME, 5 PAUSE,
//          6 RESUME, 7 AUTO_SUMMON_FORWARD, 8 AUTO_SUMMON_REVERSE,
//          9 AUTO_SUMMON_CANCEL, 10 AUTO_SUMMON_PRIMED, 11 SMART_SUMMON,
//          12 SMART_SUMMON_NO_OP, 15 SNA
// Both tables accept 0..12, so the numeric guard is shared.
static inline bool parkSummonRequestValidPure(uint8_t v) { return v <= 12u; }

static inline bool parkSummonEnum2ValidPure(uint8_t v) { return v <= 2u; }
static inline bool parkSummonDistValidPure(uint8_t v) { return v <= 62u; }

static inline void parkSummonFieldPure(uint8_t *data, uint8_t start, uint8_t len,
                                       uint32_t value) {
  for (uint8_t i = 0; i < len; ++i)
    setBit(data, (uint8_t)(start + i), ((value >> i) & 1u) != 0u);
}

static inline bool parkSummonApplyRequestBits(uint8_t *data, uint8_t request) {
  if (data == nullptr || !parkSummonRequestValidPure(request)) return false;
  parkSummonFieldPure(data, 28, 4, request);
  return true;
}

// 0x3F8 UI_driverAssistControl carries no rolling counter and no checksum
// (bit 63 is UI_isaSpeedingChimeMuted), so the fields below can be patched in
// place on a stock copy. Every field left at its SNA value passes the
// vehicle's own value through untouched; autoSummon is set-only so turning the
// switch off never clears a bit the vehicle set itself.
static inline bool parkSummonApplySelfParkPure(uint8_t data[8], uint8_t dlc,
                                               const ParkSummonCfg &cfg,
                                               uint8_t heartbeat,
                                               uint8_t request) {
  if (data == nullptr || dlc != 8u) return false;
  bool changed = false;
  if (cfg.heartbeatEn) {
    parkSummonFieldPure(data, 2, 2, (uint32_t)(heartbeat & 0x03u));
    changed = true;
  }
  if (cfg.autoSummon && !getBit(data, 10)) {
    setBit(data, 10, true);                                // UI_autoSummonEnable
    changed = true;
  }
  if (parkSummonEnum2ValidPure(cfg.exitType)) {            // bits 24..25
    parkSummonFieldPure(data, 24, 2, cfg.exitType);
    changed = true;
  }
  if (parkSummonEnum2ValidPure(cfg.entryType)) {           // bits 26..27
    parkSummonFieldPure(data, 26, 2, cfg.entryType);
    changed = true;
  }
  if (request != 0u) {
    if (parkSummonApplyRequestBits(data, request)) changed = true;
  }
  if (parkSummonDistValidPure(cfg.reverseDist)) {          // bits 32..37
    parkSummonFieldPure(data, 32, 6, cfg.reverseDist);
    changed = true;
  }
  if (parkSummonEnum2ValidPure(cfg.smartSummonType)) {     // bits 58..59
    parkSummonFieldPure(data, 58, 2, cfg.smartSummonType);
    changed = true;
  }
  return changed;
}

// Last stock copies used as templates for the park request command frames.
static uint8_t parkSummonStock293[8] = {};
static bool parkSummonStock293Valid = false;
static uint32_t parkSummonStock293Ms = 0;
static uint8_t parkSummonStock3F8[8] = {};
static bool parkSummonStock3F8Valid = false;
static uint32_t parkSummonStock3F8Ms = 0;

static void parkSummonObserveStock293(const uint8_t *data, uint8_t dlc) {
  if (data == nullptr || dlc < 8u) return;
  portENTER_CRITICAL(&parkSummonMux);
  memcpy(parkSummonStock293, data, 8);
  parkSummonStock293Valid = true;
  parkSummonStock293Ms = (uint32_t)millis();
  portEXIT_CRITICAL(&parkSummonMux);
}

static void parkSummonObserveStock3F8(const uint8_t *data, uint8_t dlc) {
  if (data == nullptr || dlc < 8u) return;
  portENTER_CRITICAL(&parkSummonMux);
  memcpy(parkSummonStock3F8, data, 8);
  parkSummonStock3F8Valid = true;
  parkSummonStock3F8Ms = (uint32_t)millis();
  portEXIT_CRITICAL(&parkSummonMux);
}

// A stock template older than this is not trusted as the base of a command.
static constexpr uint32_t P4PS_STOCK_MAX_AGE_MS = 3000u;

// 0x293 UI_chassisControl carries UI_chassisControlCounter (bits 52..55) and
// UI_chassisControlChecksum (bits 56..63), so a command frame MUST advance the
// counter and refresh the checksum or the gateway drops it. A stock frame whose
// own checksum does not verify is never used as a base.
static bool parkSummonSendRequest293(const uint8_t *stock, bool stockValid,
                                     uint32_t stockMs, uint8_t request, uint32_t now) {
  if (!stockValid || stock == nullptr) return false;
  if ((uint32_t)(now - stockMs) > P4PS_STOCK_MAX_AGE_MS) return false;
  twai_message_t out = {};
  out.identifier = 0x293;
  out.data_length_code = 8;
  out.flags = 0;
  memcpy(out.data, stock, 8);
  if (out.data[7] != teslaAdditiveChecksumPure(0x293u, out.data)) return false;
  if (!parkSummonApplyRequestBits(out.data, request)) return false;
  const uint8_t counter = (uint8_t)((((out.data[6] >> 4) & 0x0Fu) + 1u) & 0x0Fu);
  out.data[6] = (uint8_t)((out.data[6] & 0x0Fu) | (uint8_t)(counter << 4));
  out.data[7] = teslaAdditiveChecksumPure(0x293u, out.data);
  return parkSummonTransmit(out);
}

// 0x3F8 UI_driverAssistControl: heartbeat + auto-summon + entry/exit type +
// reverse distance + smart-summon type + the self-park command, all on a stock
// copy. No checksum to repair on this frame.
static bool parkSummonSendSelfPark(const uint8_t *stock, bool stockValid,
                                   uint32_t stockMs, const ParkSummonCfg &cfg,
                                   uint8_t heartbeat, uint8_t request, uint32_t now) {
  if (!stockValid || stock == nullptr) return false;
  if ((uint32_t)(now - stockMs) > P4PS_STOCK_MAX_AGE_MS) return false;
  twai_message_t out = {};
  out.identifier = 0x3F8;
  out.data_length_code = 8;
  out.flags = 0;
  memcpy(out.data, stock, 8);
  if (!parkSummonApplySelfParkPure(out.data, out.data_length_code, cfg, heartbeat, request))
    return false;
  return parkSummonTransmit(out);
}

// 0x3FD mux1: apply the three UI bits onto a stock copy.
static inline bool parkSummonApply3fdMux1Pure(uint8_t data[8], uint8_t dlc,
                                              const ParkSummonCfg &cfg) {
  if (data == nullptr || dlc != 8u) return false;
  if ((data[0] & 0x07u) != 1u) return false;               // mux1 only
  setBit(data, 39, cfg.factorySummon);                     // byte 4 bit 7
  setBit(data, 47, cfg.hardCoreSummon);                    // byte 5 bit 7
  setBit(data, 51, cfg.autopark);                          // byte 6 bit 3
  setBit(data, 63, true);                                  // mux1 valid
  return true;
}

// 0x238: apply the two autopark bits, then refresh counter + checksum.
static inline bool parkSummonApply238Pure(uint8_t data[8], uint8_t dlc,
                                          const ParkSummonCfg &cfg) {
  if (data == nullptr || dlc != 8u) return false;
  // Refuse to touch a frame whose stock checksum does not verify.
  if (data[7] != teslaAdditiveChecksumPure(0x238u, data)) return false;
  const bool wantParallel = cfg.parallelPark;
  const bool wantPerp = cfg.perpendicularPark;
  const bool hasParallel = (data[3] & 0x40u) != 0u;
  const bool hasPerp = (data[3] & 0x80u) != 0u;
  if (wantParallel == hasParallel && wantPerp == hasPerp) return false;  // nothing to do
  setBit(data, 30, wantParallel);
  setBit(data, 31, wantPerp);
  const uint8_t nextCounter = (uint8_t)((((data[6] >> 4) & 0x0Fu) + 1u) & 0x0Fu);
  data[6] = (uint8_t)((data[6] & 0x0Fu) | (nextCounter << 4));
  data[7] = teslaAdditiveChecksumPure(0x238u, data);
  return true;
}

// ---- NVS ------------------------------------------------------------------
static bool parkSummonLoad() {
  Preferences p;
  if (!p.begin("parksm", true)) return false;
  const uint8_t ver = p.getUChar("ver", 0);
  // v1 stored the same core fields without the 0x3F8 extras; both are readable.
  if (ver == 1u || ver == P4PS_CFG_VERSION) {
    ParkSummonCfg c = {};
    c.version = P4PS_CFG_VERSION;
    // v1 frames have no values here, so the SNA defaults keep every 0x3F8
    // extra at "pass the vehicle's own value through".
    c.autoSummon = false;
    c.heartbeatEn = false;
    c.entryType = P4PS_ENUM_SNA;
    c.exitType = P4PS_ENUM_SNA;
    c.reverseDist = P4PS_DIST_SNA;
    c.smartSummonType = P4PS_ENUM_SNA;
    c.enabled = p.getBool("en", false);
    c.autopark = p.getBool("ap", false);
    c.parallelPark = p.getBool("par", false);
    c.perpendicularPark = p.getBool("per", false);
    c.factorySummon = p.getBool("fs", false);
    c.hardCoreSummon = p.getBool("hc", false);
    c.goalActive = false;                       // never re-arm from storage
    c.rateHz = parkSummonRateSanitizePure(p.getUChar("hz", 10));
    c.latE6 = (int32_t)p.getInt("lat", 0);
    c.lonE6 = (int32_t)p.getInt("lon", 0);
    c.orientDeciDeg = parkSummonOrientSanitizePure((int32_t)p.getShort("ori", 0));
    c.deadlineMs = parkSummonDeadlineSanitizePure((uint16_t)p.getUShort("dl", P4PS_DEADLINE_DFLT_MS));
    if (!parkSummonLatValidPure(c.latE6) || !parkSummonLonValidPure(c.lonE6)) {
      c.latE6 = 0; c.lonE6 = 0;
    }
    if (ver >= 2u) {
      c.autoSummon = p.getBool("as", false);
      c.heartbeatEn = p.getBool("hb", false);
      const uint8_t ent = p.getUChar("ent", P4PS_ENUM_SNA);
      const uint8_t ext = p.getUChar("ext", P4PS_ENUM_SNA);
      const uint8_t rd = p.getUChar("rd", P4PS_DIST_SNA);
      const uint8_t sst = p.getUChar("sst", P4PS_ENUM_SNA);
      c.entryType = ent <= P4PS_ENUM_SNA ? ent : P4PS_ENUM_SNA;
      c.exitType = ext <= P4PS_ENUM_SNA ? ext : P4PS_ENUM_SNA;
      c.reverseDist = rd <= P4PS_DIST_SNA ? rd : P4PS_DIST_SNA;
      c.smartSummonType = sst <= P4PS_ENUM_SNA ? sst : P4PS_ENUM_SNA;
    }
    portENTER_CRITICAL(&parkSummonMux);
    parkSummonCfg = c;
    portEXIT_CRITICAL(&parkSummonMux);
  }
  p.end();
  portENTER_CRITICAL(&parkSummonMux);
  parkSummonLoaded = true;
  portEXIT_CRITICAL(&parkSummonMux);
  return true;
}

static bool parkSummonSave() {
  ParkSummonCfg c;
  portENTER_CRITICAL(&parkSummonMux);
  c = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  Preferences p;
  if (!p.begin("parksm", false)) return false;
  bool ok = true;
  ok = p.putUChar("ver", P4PS_CFG_VERSION) > 0 && ok;
  ok = p.putBool("en", c.enabled) > 0 && ok;
  ok = p.putBool("ap", c.autopark) > 0 && ok;
  ok = p.putBool("par", c.parallelPark) > 0 && ok;
  ok = p.putBool("per", c.perpendicularPark) > 0 && ok;
  ok = p.putBool("fs", c.factorySummon) > 0 && ok;
  ok = p.putBool("hc", c.hardCoreSummon) > 0 && ok;
  ok = p.putUChar("hz", c.rateHz) > 0 && ok;
  ok = p.putInt("lat", c.latE6) > 0 && ok;
  ok = p.putInt("lon", c.lonE6) > 0 && ok;
  ok = p.putShort("ori", c.orientDeciDeg) > 0 && ok;
  ok = p.putUShort("dl", c.deadlineMs) > 0 && ok;
  ok = p.putBool("as", c.autoSummon) > 0 && ok;
  ok = p.putBool("hb", c.heartbeatEn) > 0 && ok;
  ok = p.putUChar("ent", c.entryType) > 0 && ok;
  ok = p.putUChar("ext", c.exitType) > 0 && ok;
  ok = p.putUChar("rd", c.reverseDist) > 0 && ok;
  ok = p.putUChar("sst", c.smartSummonType) > 0 && ok;
  p.end();
  return ok;
}

// Called once from setup after NVS is ready.
static void parkSummonEnsureLoaded() {
  portENTER_CRITICAL(&parkSummonMux);
  const bool loaded = parkSummonLoaded;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!loaded) (void)parkSummonLoad();
}

static void parkSummonSnapshot(ParkSummonCfg &cfg, ParkSummonStats &st) {
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  st = parkSummonStats;
  portEXIT_CRITICAL(&parkSummonMux);
}

// ---- gate evaluation ------------------------------------------------------
// Arm-time preconditions: checked once when the operator starts a summon, so a
// goal can never be armed from a moving or unparked vehicle. Deliberately NOT
// applied per frame - during an active summon the car must move, so a speed
// gate at TX time would abort the very manoeuvre being requested.
static uint8_t parkSummonArmGate(uint32_t now) {
  (void)now;
  if (canMaintenanceActive()) return P4PS_GATE_MAINTENANCE;
  if (!activeCanBIsChassis()) return P4PS_GATE_BUS;
  if (parkRxSnap.diSummonPanic) return P4PS_GATE_PANIC;
  if (gateAPActive) return P4PS_GATE_AP_ACTIVE;
  if (summonConfirmedGearLatch.state != SUMMON_CONFIRMED_GEAR_PARK)
    return P4PS_GATE_GEAR;
  if (!nagCtx.vehicleSpeedValid || nagCtx.vehicleSpeedRaw != 0)
    return P4PS_GATE_SPEED;
  const uint8_t parkStatus = parkRxSnap.pscParkStatus;
  if (parkStatus >= 1u && parkStatus <= 6u) return P4PS_GATE_PARK_ACTIVE;
  return P4PS_GATE_OK;
}

// TX-time gates: only the stop conditions. Returns P4PS_GATE_OK when the goal
// frame may go out this cycle.
static uint8_t parkSummonEvaluateGate(const ParkSummonCfg &cfg, uint32_t now) {
  if (!cfg.enabled) return P4PS_GATE_DISABLED;
  if (canMaintenanceActive()) return P4PS_GATE_MAINTENANCE;
  if (!activeCanBIsChassis()) return P4PS_GATE_BUS;
  if (parkSummonStats.panicLatched) return P4PS_GATE_PANIC_LATCH;
  if (parkRxSnap.diSummonPanic) return P4PS_GATE_PANIC;
  if (gateAPActive) return P4PS_GATE_AP_ACTIVE;
  if (!cfg.goalActive) return P4PS_GATE_NO_GOAL;
  if (!parkSummonStats.armed ||
      (uint32_t)(now - parkSummonStats.armedMs) > cfg.deadlineMs)
    return P4PS_GATE_DEADLINE;
  if (cfg.maxSessionMs != 0u &&
      (uint32_t)(now - parkSummonStats.sessionStartMs) > cfg.maxSessionMs)
    return P4PS_GATE_SESSION_MAX;
  return P4PS_GATE_OK;
}

// Hold-to-move gate: identical hard stops, but no goal and no UI deadline -
// the dead-man window replaces them, and it is owned by the hold state.
static uint8_t parkSummonHoldGate(const ParkSummonCfg &cfg, uint32_t now) {
  if (!cfg.enabled) return P4PS_GATE_DISABLED;
  if (canMaintenanceActive()) return P4PS_GATE_MAINTENANCE;
  if (!activeCanBIsChassis()) return P4PS_GATE_BUS;
  if (parkSummonStats.panicLatched) return P4PS_GATE_PANIC_LATCH;
  if (parkRxSnap.diSummonPanic) return P4PS_GATE_PANIC;
  if (gateAPActive) return P4PS_GATE_AP_ACTIVE;
  if (cfg.maxSessionMs != 0u &&
      (uint32_t)(now - parkSummonStats.sessionStartMs) > cfg.maxSessionMs)
    return P4PS_GATE_SESSION_MAX;
  return P4PS_GATE_OK;
}

// ---- transmit -------------------------------------------------------------
static bool parkSummonTransmit(const twai_message_t &msg) {
  // CH is the VH-role bus; requiring both buses would silently block every
  // frame on a parked car whose Party bus is asleep.
  const uint32_t epoch = canTxEpochSnapshot();
  const esp_err_t err = canTxTwaiTransmitWithMask(&msg, epoch, CAN_TX_FRESH_VH);
  return err == ESP_OK;
}

// Periodic 0x3DC goal frame. Called from the CAN service stage.
// Copies the stock template for one bus id into a caller buffer.
static bool parkSummonStockSnapshot(uint16_t id, uint8_t out[8], uint32_t &msOut) {
  bool valid = false;
  portENTER_CRITICAL(&parkSummonMux);
  if (id == 0x293u) {
    memcpy(out, parkSummonStock293, 8);
    valid = parkSummonStock293Valid;
    msOut = parkSummonStock293Ms;
  } else {
    memcpy(out, parkSummonStock3F8, 8);
    valid = parkSummonStock3F8Valid;
    msOut = parkSummonStock3F8Ms;
  }
  portEXIT_CRITICAL(&parkSummonMux);
  return valid;
}

static void parkSummonTxTick() {
  ParkSummonCfg cfg;
  uint8_t heartbeat;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  heartbeat = parkSummonHeartbeat;
  parkSummonHeartbeat = (uint8_t)((parkSummonHeartbeat + 1u) & 0x03u);
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled) return;

  const uint32_t now = (uint32_t)millis();
  if ((int32_t)(now - parkSummonNextTxMs) < 0) return;

  // Dead-man: a hold window that lapsed without a renew stops the request and
  // queues a short ABORT burst. This is what makes "let go" mean "stop".
  uint8_t holdDir, abortTicks;
  portENTER_CRITICAL(&parkSummonMux);
  if (parkSummonHoldDir != 0u && (int32_t)(now - parkSummonHoldUntilMs) > 0) {
    parkSummonHoldDir = 0u;
    parkSummonHoldUntilMs = 0u;
    parkSummonAbortTicks = 3u;
    parkSummonStats.holdExpired++;
  }
  holdDir = parkSummonHoldDir;
  abortTicks = parkSummonAbortTicks;
  if (abortTicks != 0u) parkSummonAbortTicks = (uint8_t)(abortTicks - 1u);
  portEXIT_CRITICAL(&parkSummonMux);

  const bool holdActive = holdDir != 0u;
  const bool goalActive = cfg.goalActive;
  if (!goalActive && !holdActive && abortTicks == 0u) return;

  // A live session (goal or hold) is gated; a bare ABORT burst only needs the
  // master switch and a usable chassis bus, so a stop is never gated away.
  if (goalActive || holdActive) {
    const uint8_t gate = holdActive ? parkSummonHoldGate(cfg, now)
                                    : parkSummonEvaluateGate(cfg, now);
    if (gate != P4PS_GATE_OK) {
      portENTER_CRITICAL(&parkSummonMux);
      parkSummonStats.goalBlocked++;
      parkSummonStats.lastGate = gate;
      if (holdActive) {
        parkSummonHoldDir = 0u;
        parkSummonHoldUntilMs = 0u;
        parkSummonAbortTicks = 3u;
        parkSummonStats.holdBlocked++;
      }
      if (gate == P4PS_GATE_DEADLINE || gate == P4PS_GATE_SESSION_MAX ||
          gate == P4PS_GATE_PANIC || gate == P4PS_GATE_AP_ACTIVE) {
        parkSummonCfg.goalActive = false;
        parkSummonStats.armed = false;
        parkSummonStats.gateStops++;
        if (gate == P4PS_GATE_PANIC) parkSummonStats.panicLatched = true;
      }
      portEXIT_CRITICAL(&parkSummonMux);
      return;
    }
  }

  // ---- 0x3DC UI_summonGoal / 0x425 APP_factorySummonGoal -------------------
  if (goalActive) {
    // Defense in depth: a null island goal is never a valid summon target.
    if (cfg.latE6 == 0 && cfg.lonE6 == 0) {
      portENTER_CRITICAL(&parkSummonMux);
      parkSummonStats.goalBlocked++;
      parkSummonStats.lastGate = P4PS_GATE_NO_GOAL;
      portEXIT_CRITICAL(&parkSummonMux);
    } else {
      uint8_t data[8];
      parkSummonBuildGoalPure(cfg, data);
      twai_message_t out = {};
      out.identifier = 0x3DC;
      out.data_length_code = 8;
      out.flags = 0;
      memcpy(out.data, data, 8);
      const bool ok = parkSummonTransmit(out);

      // Factory summon path: 0x425 carries the same goal plus a target speed.
      if (cfg.factorySummon) {
        uint8_t fdata[8];
        parkSummonBuildFactoryGoalPure(cfg, fdata);
        twai_message_t fout = {};
        fout.identifier = 0x425;
        fout.data_length_code = 8;
        fout.flags = 0;
        memcpy(fout.data, fdata, 8);
        const bool fok = parkSummonTransmit(fout);
        portENTER_CRITICAL(&parkSummonMux);
        if (fok) parkSummonStats.factoryTxOk++; else parkSummonStats.factoryTxFail++;
        portEXIT_CRITICAL(&parkSummonMux);
      }

      portENTER_CRITICAL(&parkSummonMux);
      if (ok) {
        parkSummonStats.goalTxOk++;
        parkSummonStats.lastGoalMs = now;
        parkSummonStats.lastGate = P4PS_GATE_OK;
      } else {
        parkSummonStats.goalTxFail++;
        parkSummonStats.lastGate = P4PS_GATE_TX_FAIL;
      }
      portEXIT_CRITICAL(&parkSummonMux);
    }
  }

  // ---- 0x293 UI_autoParkRequest (counter + checksum repaired) -------------
  if (cfg.autoParkRequest != 0u) {
    uint8_t stock[8];
    uint32_t stockMs = 0;
    const bool valid = parkSummonStockSnapshot(0x293u, stock, stockMs);
    const bool sent = parkSummonSendRequest293(stock, valid, stockMs,
                                               cfg.autoParkRequest, now);
    portENTER_CRITICAL(&parkSummonMux);
    if (sent) parkSummonStats.parkReqTxOk++; else parkSummonStats.parkReqTxFail++;
    portEXIT_CRITICAL(&parkSummonMux);
  }

  // ---- 0x3F8 UI_selfParkRequest + summon heartbeat ------------------------
  // Hold-to-move overrides the configured enum; a release burst sends ABORT.
  uint8_t req3F8 = cfg.selfParkRequest;
  bool abortFrame = false;
  if (holdDir == 1u) req3F8 = P4PS_SELF_PARK_FORWARD;
  else if (holdDir == 2u) req3F8 = P4PS_SELF_PARK_REVERSE;
  else if (abortTicks != 0u) { req3F8 = P4PS_SELF_PARK_ABORT; abortFrame = true; }

  const bool want3F8 = (goalActive || holdActive || abortFrame) &&
                       (req3F8 != 0u || cfg.heartbeatEn || cfg.autoSummon ||
                        parkSummonEnum2ValidPure(cfg.entryType) ||
                        parkSummonEnum2ValidPure(cfg.exitType) ||
                        parkSummonDistValidPure(cfg.reverseDist) ||
                        parkSummonEnum2ValidPure(cfg.smartSummonType));
  if (want3F8) {
    uint8_t stock[8];
    uint32_t stockMs = 0;
    const bool valid = parkSummonStockSnapshot(0x3F8u, stock, stockMs);
    const bool sent = parkSummonSendSelfPark(stock, valid, stockMs, cfg,
                                             heartbeat, req3F8, now);
    portENTER_CRITICAL(&parkSummonMux);
    if (abortFrame) { if (sent) parkSummonStats.abortTxOk++; }
    else if (sent) parkSummonStats.selfParkTxOk++;
    else parkSummonStats.selfParkTxFail++;
    portEXIT_CRITICAL(&parkSummonMux);
  }

  // Hold sessions get a faster, steady cadence so the dead-man window is always
  // renewed before it lapses; goal-only sessions keep the configured rate.
  const uint8_t effHz = holdActive
      ? (cfg.rateHz < 10u ? 10u : cfg.rateHz)
      : cfg.rateHz;
  parkSummonNextTxMs = now + (1000u / parkSummonRateSanitizePure(effHz));
}

// Legacy standalone mux0 echo: retained for the "no TLSSC, no FSD" case only.
// The normal path is parkSummonPatchMux0Bits() inside fsdSettingsTransmit(),
// which composes every owner into a single replacement frame.
static void parkSummonObserve3fdMux0(const twai_message_t &src, bool claimed) {
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled || claimed) return;
  twai_message_t out = src;
  if (!parkSummonApply3fdMux0Pure(out.data, out.data_length_code, cfg)) return;
  const bool ok = parkSummonTransmit(out);
  portENTER_CRITICAL(&parkSummonMux);
  if (ok) parkSummonStats.muxOk++; else parkSummonStats.muxFail++;
  portEXIT_CRITICAL(&parkSummonMux);
}

// One-shot raw UDS payload on 0x64E (GTW -> PARK). The caller supplies the
// exact bytes: this module never guesses a diagnostic request.
static bool parkSummonSendUds(const uint8_t payload[8]) {
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled || payload == nullptr) return false;
  if (canMaintenanceActive() || !activeCanBIsChassis()) return false;
  twai_message_t out = {};
  out.identifier = 0x64E;
  out.data_length_code = 8;
  out.flags = 0;
  memcpy(out.data, payload, 8);
  const bool ok = parkSummonTransmit(out);
  portENTER_CRITICAL(&parkSummonMux);
  if (ok) { parkSummonStats.udsTxOk++; parkSummonStats.udsLastMs = (uint32_t)millis(); }
  else parkSummonStats.udsTxFail++;
  portEXIT_CRITICAL(&parkSummonMux);
  return ok;
}

// 0x3FD mux1 echo: modify the three UI bits on a stock copy and transmit.
// 'claimed' is true when another feature already echoed this exact frame, so
// only one replacement per stock frame reaches the bus.
static void parkSummonObserve3fdMux1(const twai_message_t &src, bool claimed) {
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled) return;
  if (!cfg.autopark && !cfg.factorySummon && !cfg.hardCoreSummon) return;
  if (claimed) {
    portENTER_CRITICAL(&parkSummonMux);
    parkSummonStats.muxSkipped++;
    portEXIT_CRITICAL(&parkSummonMux);
    return;
  }
  twai_message_t out = src;
  if (!parkSummonApply3fdMux1Pure(out.data, out.data_length_code, cfg)) return;
  const bool ok = parkSummonTransmit(out);
  portENTER_CRITICAL(&parkSummonMux);
  if (ok) parkSummonStats.muxOk++; else parkSummonStats.muxFail++;
  portEXIT_CRITICAL(&parkSummonMux);
}

// 0x238 echo helpers. Patch is separated from transmit so the caller can
// compose with the country override path and emit at most one replacement.
static bool parkSummonPatch238(twai_message_t &msg);   // defined below

static bool parkSummonPatch238Counted(twai_message_t &msg) {
  const bool patched = parkSummonPatch238(msg);
  if (!patched) {
    portENTER_CRITICAL(&parkSummonMux);
    parkSummonStats.patch238Rejected++;
    portEXIT_CRITICAL(&parkSummonMux);
  }
  return patched;
}

static bool parkSummonPatch238(twai_message_t &msg) {
  ParkSummonCfg cfg;
  portENTER_CRITICAL(&parkSummonMux);
  cfg = parkSummonCfg;
  portEXIT_CRITICAL(&parkSummonMux);
  if (!cfg.enabled) return false;
  if (!cfg.parallelPark && !cfg.perpendicularPark) return false;
  return parkSummonApply238Pure(msg.data, msg.data_length_code, cfg);
}

static bool parkSummonTransmit238(const twai_message_t &msg) {
  const bool ok = parkSummonTransmit(msg);
  portENTER_CRITICAL(&parkSummonMux);
  if (ok) parkSummonStats.muxOk++; else parkSummonStats.muxFail++;
  portEXIT_CRITICAL(&parkSummonMux);
  return ok;
}

// ---- control API ----------------------------------------------------------
static bool parkSummonApplyConfig(const ParkSummonCfg &next) {
  if (!parkSummonLatValidPure(next.latE6) || !parkSummonLonValidPure(next.lonE6))
    return false;
  ParkSummonCfg c = next;
  c.version = P4PS_CFG_VERSION;
  c.rateHz = parkSummonRateSanitizePure(next.rateHz);
  c.deadlineMs = parkSummonDeadlineSanitizePure(next.deadlineMs);
  c.orientDeciDeg = parkSummonOrientSanitizePure(next.orientDeciDeg);
  if (c.entryType > P4PS_ENUM_SNA) c.entryType = P4PS_ENUM_SNA;
  if (c.exitType > P4PS_ENUM_SNA) c.exitType = P4PS_ENUM_SNA;
  if (c.reverseDist > P4PS_DIST_SNA) c.reverseDist = P4PS_DIST_SNA;
  if (c.smartSummonType > P4PS_ENUM_SNA) c.smartSummonType = P4PS_ENUM_SNA;
  if (!c.enabled) {
    c.goalActive = false;
    // Dropping the master switch must also drop a live hold request.
    portENTER_CRITICAL(&parkSummonMux);
    if (parkSummonHoldDir != 0u) parkSummonAbortTicks = 3u;
    parkSummonHoldDir = 0u;
    parkSummonHoldUntilMs = 0u;
    portEXIT_CRITICAL(&parkSummonMux);
  }
  portENTER_CRITICAL(&parkSummonMux);
  const bool wasGoal = parkSummonCfg.goalActive;
  parkSummonCfg = c;
  if (!c.goalActive) parkSummonStats.armed = false;
  else if (!wasGoal) {
    parkSummonStats.armed = true;
    parkSummonStats.armedMs = (uint32_t)millis();
  }
  portEXIT_CRITICAL(&parkSummonMux);
  return parkSummonSave();
}

static void parkSummonArmNow() {
  const uint32_t now = (uint32_t)millis();
  portENTER_CRITICAL(&parkSummonMux);
  parkSummonStats.armed = true;
  parkSummonStats.armedMs = now;
  parkSummonStats.sessionStartMs = now;
  // A latch survives until the physical panic condition is gone and the
  // operator explicitly starts again.
  if (!parkRxSnap.diSummonPanic) parkSummonStats.panicLatched = false;
  portEXIT_CRITICAL(&parkSummonMux);
}

static void parkSummonStopGoal() {
  portENTER_CRITICAL(&parkSummonMux);
  parkSummonCfg.goalActive = false;
  parkSummonStats.armed = false;
  portEXIT_CRITICAL(&parkSummonMux);
  (void)parkSummonSave();
}

// Hold-to-move start/renew. Every accepted call extends the dead-man window by
// P4PS_HOLD_WINDOW_MS; the first one also starts a session (and clears any
// panic latch that is no longer physically present) so the operator does not
// have to arm a goal point first.
static bool parkSummonHoldStart(uint8_t dir, uint32_t now) {
  if (dir != 1u && dir != 2u) return false;
  portENTER_CRITICAL(&parkSummonMux);
  const bool wasIdle = parkSummonHoldDir == 0u;
  parkSummonHoldDir = dir;
  parkSummonHoldUntilMs = now + P4PS_HOLD_WINDOW_MS;
  portEXIT_CRITICAL(&parkSummonMux);
  if (wasIdle) parkSummonArmNow();
  return true;
}

// Release: stop the request now and queue a short ABORT burst so the car is
// told to abort even if the last forward/reverse frame was already accepted.
static void parkSummonHoldStop() {
  portENTER_CRITICAL(&parkSummonMux);
  const bool wasActive = parkSummonHoldDir != 0u;
  parkSummonHoldDir = 0u;
  parkSummonHoldUntilMs = 0u;
  if (wasActive) parkSummonAbortTicks = 3u;
  portEXIT_CRITICAL(&parkSummonMux);
}

static uint8_t parkSummonHoldDirSnapshot() {
  portENTER_CRITICAL(&parkSummonMux);
  const uint8_t dir = parkSummonHoldDir;
  portEXIT_CRITICAL(&parkSummonMux);
  return dir;
}

static bool parkSummonHoldActiveSnapshot() {
  portENTER_CRITICAL(&parkSummonMux);
  const uint8_t dir = parkSummonHoldDir;
  const uint32_t until = parkSummonHoldUntilMs;
  portEXIT_CRITICAL(&parkSummonMux);
  if (dir == 0u) return false;
  return (int32_t)((uint32_t)millis() - until) < 0;
}

#endif  // PARK_SUMMON_TX_H