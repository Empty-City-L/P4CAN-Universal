// ---------------------------------------------------------------------------
// PARK (auto park assist) & Summon READ-ONLY monitor.
//
// Decodes CH-bus park status (0x21E PARK_pscStatus / 0x31E PARK_status),
// VEH-bus EPBL summon state (0x288 EPBL_internalStatus), CH-bus APB summon
// status (0x258 APB_status) and PARTY...err VEH 0x286 DI_locStatus panic bit.
//
// IMPORTANT: this module is display-only. Nothing here transmits; park/summon
// control paths are intentionally NOT implemented (vehicle motion control is
// out of scope for an injected-signal research board).
//
// Bit layouts from the talas9 signal DB (2026.26.6.5, AllModels CH/VEH DBC),
// marked "layout only / not yet vehicle-verified" — values are informational.
// ---------------------------------------------------------------------------
#ifndef PARK_SUMMON_RX_H
#define PARK_SUMMON_RX_H

#include <Arduino.h>

// ---- Live snapshot (written from CAN RX task, read from web/BLE context) ---
struct ParkRxSnapshot {
  // 0x21E PARK_pscStatus
  uint8_t  pscParkStatus;        // 0..6 enum
  uint8_t  pscAbortReason;       // 0..31 enum
  uint8_t  pscParallelSpace;     // 0..3
  uint8_t  pscCrossSpace;        // 0..3
  uint8_t  pscParallelRight;     // 0..2
  uint8_t  pscParallelLeft;      // 0..2
  uint8_t  pscCrossRight;        // 0..2
  uint8_t  pscCrossLeft;         // 0..2
  uint8_t  pscParkInstruction;   // 0..6 enum
  uint16_t pscMaxVelocityDeci;   // 0.1 kph
  uint16_t pscManeuverDistance;  // cm
  uint16_t pscAngleRequestDeci;  // 0.1 deg, offset -1638.4
  bool     pscAngleActive;
  uint32_t pscFrames;
  uint32_t pscLastMs;

  // 0x31E PARK_status
  uint8_t  parkSysState;
  uint32_t parkStatusFrames;
  uint32_t parkStatusLastMs;

  // 0x288 EPBL_internalStatus (left e-brake; EPBR symmetric ignored here)
  uint8_t  epblSummonState;      // 0..7
  bool     epblSummonEnabled;
  uint8_t  epblSummonFault;      // 0..31
  uint32_t epblLastMs;
  uint32_t epblFrames;

  // 0x258 APB_status
  uint8_t  apbSummonUnavail;     // 0..31
  uint32_t apbLastMs;

  // 0x286 DI_locStatus (PARTY...err VEH id 646; panic bit inside)
  bool     diSummonPanic;
  uint32_t diLastMs;
};

static ParkRxSnapshot parkRxSnap = {};
static portMUX_TYPE parkRxMux = portMUX_INITIALIZER_UNLOCKED;

// Intel bit-order read: bit N = data[N/8] bit (N%8), LSB-first within byte.
static uint32_t parkRxReadBits(const uint8_t *data, uint8_t dlc,
                               uint8_t start, uint8_t len) {
  uint32_t v = 0;
  for (uint8_t i = 0; i < len; ++i) {
    uint8_t bit = start + i;
    if ((bit >> 3) >= dlc) break;
    v |= (uint32_t)((data[bit >> 3] >> (bit & 7)) & 1U) << i;
  }
  return v;
}

// 0x21E PARK_pscStatus
static void parkRxObservePscStatus(const uint8_t *data, uint8_t dlc) {
  if (dlc < 8) return;
  portENTER_CRITICAL(&parkRxMux);
  parkRxSnap.pscParkStatus      = (uint8_t)parkRxReadBits(data, dlc, 0, 3);
  parkRxSnap.pscAbortReason     = (uint8_t)parkRxReadBits(data, dlc, 3, 5);
  parkRxSnap.pscParallelSpace   = (uint8_t)parkRxReadBits(data, dlc, 8, 2);
  parkRxSnap.pscCrossSpace      = (uint8_t)parkRxReadBits(data, dlc, 10, 2);
  parkRxSnap.pscParallelRight   = (uint8_t)parkRxReadBits(data, dlc, 12, 2);
  parkRxSnap.pscParallelLeft    = (uint8_t)parkRxReadBits(data, dlc, 14, 2);
  parkRxSnap.pscCrossRight      = (uint8_t)parkRxReadBits(data, dlc, 16, 2);
  parkRxSnap.pscCrossLeft       = (uint8_t)parkRxReadBits(data, dlc, 24, 2);
  parkRxSnap.pscMaxVelocityDeci = (uint16_t)parkRxReadBits(data, dlc, 18, 6);
  parkRxSnap.pscParkInstruction = (uint8_t)parkRxReadBits(data, dlc, 26, 3);
  parkRxSnap.pscManeuverDistance= (uint16_t)parkRxReadBits(data, dlc, 29, 11);
  parkRxSnap.pscAngleActive     = parkRxReadBits(data, dlc, 40, 1) != 0;
  parkRxSnap.pscAngleRequestDeci= (uint16_t)parkRxReadBits(data, dlc, 41, 15);
  parkRxSnap.pscFrames++;
  parkRxSnap.pscLastMs = millis();
  portEXIT_CRITICAL(&parkRxMux);
}

// 0x31E PARK_status (system state byte 0, informational)
static void parkRxObserveParkStatus(const uint8_t *data, uint8_t dlc) {
  if (dlc < 1) return;
  portENTER_CRITICAL(&parkRxMux);
  parkRxSnap.parkSysState = data[0];
  parkRxSnap.parkStatusFrames++;
  parkRxSnap.parkStatusLastMs = millis();
  portEXIT_CRITICAL(&parkRxMux);
}

// 0x288 EPBL_internalStatus (VEH bus): summonState 8|3, enabled 17|1, fault 24|5
static void parkRxObserveEpblInternal(const uint8_t *data, uint8_t dlc) {
  if (dlc < 4) return;
  portENTER_CRITICAL(&parkRxMux);
  parkRxSnap.epblSummonState   = (uint8_t)parkRxReadBits(data, dlc, 8, 3);
  parkRxSnap.epblSummonEnabled = parkRxReadBits(data, dlc, 17, 1) != 0;
  parkRxSnap.epblSummonFault   = (uint8_t)parkRxReadBits(data, dlc, 24, 5);
  parkRxSnap.epblFrames++;
  parkRxSnap.epblLastMs = millis();
  portEXIT_CRITICAL(&parkRxMux);
}

// 0x258 APB_status (CH bus): APB_summonUnavailableReason 14|5
static void parkRxObserveApbStatus(const uint8_t *data, uint8_t dlc) {
  if (dlc < 3) return;
  portENTER_CRITICAL(&parkRxMux);
  parkRxSnap.apbSummonUnavail = (uint8_t)parkRxReadBits(data, dlc, 14, 5);
  parkRxSnap.apbLastMs = millis();
  portEXIT_CRITICAL(&parkRxMux);
}

// 0x286 DI_locStatus (VEH bus): DI_summonInPanic bit 41
static void parkRxObserveDiLoc(const uint8_t *data, uint8_t dlc) {
  if (dlc < 6) return;
  const bool panic = parkRxReadBits(data, dlc, 41, 1) != 0;
  if (!panic) return;  // only track transitions into panic (rare)
  portENTER_CRITICAL(&parkRxMux);
  parkRxSnap.diSummonPanic = true;
  parkRxSnap.diLastMs = millis();
  portEXIT_CRITICAL(&parkRxMux);
}

// CAN A (VEH bus) unified observe hook — called for every standard frame.
static void parkRxObserveCanA(uint16_t id, uint8_t dlc, const uint8_t *data) {
  if (id == 648)       parkRxObserveEpblInternal(data, dlc);
  else if (id == 646)  parkRxObserveDiLoc(data, dlc);
}

#endif  // PARK_SUMMON_RX_H
