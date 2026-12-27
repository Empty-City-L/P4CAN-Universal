#pragma once
// ESP32-S3 transport layer for P4-CAN Universal v3.35.2.
//
// The upstream firmware binds three on-chip ESP32-P4 TWAI controllers to the
// three physical buses. The S3 has exactly one on-chip TWAI controller, so the
// physical layout becomes:
//
//   bus 0  BODY     -> MCP2515 #1 (SPI)
//   bus 1  CHASSIS  -> on-chip TWAI (the only native controller)
//   bus 2  PARTY    -> MCP2515 #2 (SPI)
//
// Everything above this header keeps using the original P4 API surface:
// p4CanInstall / p4CanUninstall / p4CanReinstall / p4CanStopAll /
// p4CanReceiveRaw / p4CanReadFrame / p4CanSendFrame / p4CanSendB /
// p4CanSendR79B / p4CanSendMux1B and the whole p4Can* counter block.
//
// The upstream R79 priority transport (p4_twai_driver.c, a patched private
// copy of the P4 TWAI driver, including its RX-origin metadata chain) has no
// equivalent on the S3. R79 frames therefore travel through the ordinary
// MCP2515 TX path while all application-level R79 authorization gates in
// vehicle_logic.h stay exactly as they are.

#include <Arduino.h>
#include <SPI.h>
#include "driver/twai.h"
#include "soc/soc_caps.h"
#include "pin_config.h"
#include "can_error_diag_macros.h"
#include "p4_twai_diag.h"
#include "mcp2515_s3.h"
#include "p4_can_mode_pure.h"

#ifndef P4_R79_TIMING_RX
#define P4_R79_TIMING_RX(bus, frame) ((void)0)
#define P4_R79_TIMING_TX_BEGIN(bus, frame, wait) 0u
#define P4_R79_TIMING_TX_END(token, frame, result, called) ((void)(token))
#endif
#ifndef P4_R79_TIMING_GATE_REJECTED
#define P4_R79_TIMING_GATE_REJECTED(bus, frame, wait, result) ((void)0)
#endif
#ifndef P4_R79_TIMING_GATE_REASON
#define P4_R79_TIMING_GATE_REASON(bus, frame, wait, result, reason) P4_R79_TIMING_GATE_REJECTED(bus, frame, wait, result)
#endif

#if !defined(CONFIG_IDF_TARGET_ESP32S3) || SOC_TWAI_CONTROLLER_NUM < 1
#error "This port targets ESP32-S3 (single on-chip TWAI + two MCP2515)"
#endif

// ---------------------------------------------------------------- R79 guard
// Application-side structure, kept binary-compatible with the fields the R79
// composers in vehicle_logic.h initialise and read.
struct p4_twai_priority_guard_t {
  const volatile uint32_t *generation;
  uint32_t expected_generation;
  const volatile uint32_t *cancel_generation;
  uint32_t expected_cancel_generation;
  const volatile bool *administrative_hold;
  bool has_deadline;
  uint32_t deadline_ms;
  uint8_t source;
  const volatile uint32_t *permission_deadline_ms;
  bool preserve_pending;
  uint32_t rx_sequence;
  uint64_t rx_observed_us;
  uint64_t rx_dequeued_us;
  const volatile uint32_t *retry_generation;
  uint32_t expected_retry_generation;
};

typedef struct {
  uint64_t observed_us, dequeued_us;
  uint32_t sequence;
} p4_twai_rx_metadata_t;

// These identities are physical and never change with the vehicle profile.
enum P4CanBus : uint8_t { P4_BODY = 0, P4_CHASSIS = 1, P4_PARTY = 2, P4_CAN_COUNT = 3 };

// GPIO bookkeeping. On the S3 the MCP2515 buses are addressed by CS line and
// the native bus by TX/RX, so the "pin" arrays hold the physically meaningful
// pin for each bus: CS for the SPI controllers, TX/RX for the native one.
// CAN2/CAN3 对调后的引脚:
// bus0 BODY    = MCP2515#1 (CS=10, INT=9), SPI
// bus1 CHASSIS = MCP2515#2 (CS=8,  INT=7), SPI   <- 原 PARTY 那片
// bus2 PARTY   = 片内TWAI  (TX=4,  RX=5), 原生   <- 原 CHASSIS
static int p4CanTxPins[] = {MCP_BODY_CS, MCP_PARTY_CS, CAN_CHASSIS_TX};
static int p4CanRxPins[] = {MCP_BODY_INT, MCP_PARTY_INT, CAN_CHASSIS_RX};
static bool p4CanGpioValid = true;

static const char *const p4CanNames[] = {"BODY", "CHASSIS", "PARTY"};
static inline const char *p4CanRoleName(uint8_t bus) {
  if (bus >= P4_CAN_COUNT) return "UNKNOWN";
  if (activeProfileIsYl()) return bus == 0 ? "VEHICLE" : bus == 1 ? "BODY" : "PARTY";
  return p4CanNames[bus];
}

// --------------------------------------------------------------- transports
// "handle" for a bus: the Mcp2515 instance for SPI buses, or a non-null
// sentinel for the native controller. Only null/non-null is ever inspected by
// the application layer.
static Mcp2515 p4CanSpi[P4_CAN_COUNT];
static twai_handle_t p4CanNativeHandle = nullptr;
static const twai_handle_t P4_CAN_NATIVE_SENTINEL = (twai_handle_t)1;
static twai_handle_t p4CanHandles[P4_CAN_COUNT] = {};
// CAN2/CAN3 对调: bus1(CHASSIS) 现在走 SPI(MCP2515#2), bus2(PARTY) 走片内TWAI
static bool p4CanUseSpi[P4_CAN_COUNT] = {true, true, false};

static p4_twai_rx_metadata_t p4CanMux1Origin[P4_CAN_COUNT] = {};
static volatile bool p4CanOnline[P4_CAN_COUNT] = {};
static volatile uint8_t p4CanState[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanRxCount[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanLastRxMs[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanTxAccepted[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanTxRejected[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanBusOffCount[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanMissed[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanOverrun[P4_CAN_COUNT] = {};
static volatile int32_t p4CanInitError[P4_CAN_COUNT] = {ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_STATE};
static volatile int32_t p4CanLastRxResult[P4_CAN_COUNT] = {ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_STATE};
static volatile uint32_t p4CanRxPolls[P4_CAN_COUNT] = {};
static volatile bool p4CanPassive[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanTec[P4_CAN_COUNT] = {}, p4CanRec[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanTxQueued[P4_CAN_COUNT] = {}, p4CanRxQueued[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanBusErrors[P4_CAN_COUNT] = {}, p4CanArbLost[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanDriverTxFailed[P4_CAN_COUNT] = {}, p4CanStatusMs[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanRecoveries[P4_CAN_COUNT] = {}, p4CanRecoveryFailures[P4_CAN_COUNT] = {};
// Set while the web task owns an SPI controller for the loopback self-test.
// The CAN RX/TX tasks must not touch that controller meanwhile: the test
// switches the chip into loopback and reads its own frame back, so a
// concurrent poll() would either steal the test frame or lose a bus frame.
static volatile bool p4CanSpiTestBusy[P4_CAN_COUNT] = {};
static volatile uint32_t p4CanSpiTestSkipped[P4_CAN_COUNT] = {};

// Physical bus -> profile route mapping, unchanged from upstream.
static inline uint8_t p4CanBusA() { return activeProfileIsYl() ? P4_PARTY : P4_BODY; }
static inline uint8_t p4CanBusB() { return activeProfileIsYl() ? P4_BODY : P4_CHASSIS; }
static inline uint8_t p4CanBusExtra() { return activeProfileIsYl() ? P4_CHASSIS : P4_PARTY; }
static inline uint8_t p4CanLogicalBus(uint8_t route) {
  return route == 0 ? p4CanBusA() : route == 1 ? p4CanBusB() : p4CanBusExtra();
}
static inline const char *p4CanPhysicalName(uint8_t bus) {
  return bus == P4_BODY ? "CAN 1" : bus == P4_CHASSIS ? "CAN 2" : "CAN 3";
}
static inline twai_handle_t p4CanHandleB() { return p4CanHandles[p4CanBusB()]; }
static volatile bool p4CanExtraFresh = false;
static inline uint32_t p4CanReadinessMask() {
  return (p4CanOnline[0] ? 1u : 0u) | (p4CanOnline[1] ? 2u : 0u) |
      (p4CanOnline[2] ? 4u : 0u) | (p4CanExtraFresh ? 8u : 0u);
}
static inline bool p4CanAllRunning() {
  return p4CanOnline[0] && p4CanOnline[1] && p4CanOnline[2] && p4CanExtraFresh;
}

struct CanFrame {
  uint32_t can_id = 0;
  uint8_t can_dlc = 0;
  uint8_t data[8] = {};
  uint8_t bus = 0xff;
};

// Both buses run 500 kbit/s, as in the upstream P4 configuration.
static constexpr uint32_t P4CAN_BITRATE = 500000u;
static inline bool p4CanIsSpi(uint8_t bus) { return bus < P4_CAN_COUNT && p4CanUseSpi[bus]; }

// Timing record consumed by the diagnostics web API. On the S3 the SPI buses
// derive their bit timing from the MCP2515 CNF registers; the native bus comes
// straight from the IDF timing macro. Both are reported in the same shape the
// dashboard already understands.
struct P4CanTimingConfiguration {
  uint32_t bitrate;
  twai_timing_config_t timing;
};

// MCP2515 timing at MCP2515_OSC_MHZ for a 500 kbit/s bus:
//   2 * (BRP+1) * (1 + PRSEG+1 + PS1+1 + PS2+1) / Fosc
// With 8 MHz the driver picks BRP=0, PROP=2, PS1=6, PS2=1 (16 TQ, 87.5 %),
// i.e. a 8 MHz / 16 = 500 kHz quanta base.
static P4CanTimingConfiguration p4CanConfiguredTiming(uint8_t bus) {
  P4CanTimingConfiguration config = {};
  config.bitrate = P4CAN_BITRATE;
  if (p4CanIsSpi(bus)) {
    // Quanta clock the MCP2515 actually divides down from its crystal.
    config.timing.quanta_resolution_hz = (uint32_t)(MCP2515_OSC_MHZ * 1000000UL) / 2u;
    config.timing.brp = 0u;
    config.timing.prop_seg = 1u;
    config.timing.tseg_1 = 5u;
    config.timing.tseg_2 = 1u;
    config.timing.sjw = 1u;
  } else {
    const twai_timing_config_t native = TWAI_TIMING_CONFIG_500KBITS();
    config.timing = native;
  }
  return config;
}

static uint32_t p4CanConfiguredBitrate(uint8_t bus) {
  return bus < P4_CAN_COUNT ? p4CanConfiguredTiming(bus).bitrate : 0u;
}

// The two MCP2515 share one SPI bus. It must be brought up once, before the
// first controller is installed, with the pins from pin_config.h.
static bool p4CanBeginSpiBus() {
  SPI.begin(SPI_SCK_PIN, SPI_MISO_PIN, SPI_MOSI_PIN, -1);
  // Both chip selects idle high so neither part drives MISO.
  pinMode(MCP_BODY_CS, OUTPUT);
  pinMode(MCP_PARTY_CS, OUTPUT);
  digitalWrite(MCP_BODY_CS, HIGH);
  digitalWrite(MCP_PARTY_CS, HIGH);
  pinMode(MCP_BODY_INT, INPUT_PULLUP);
  pinMode(MCP_PARTY_INT, INPUT_PULLUP);
  return true;
}

// -------------------------------------------------------------- native TWAI
static twai_general_config_t p4CanNativeGeneral(bool passive) {
  twai_general_config_t g = TWAI_GENERAL_CONFIG_DEFAULT_V2(
      0, (gpio_num_t)CAN_CHASSIS_TX, (gpio_num_t)CAN_CHASSIS_RX,
      passive ? TWAI_MODE_LISTEN_ONLY : TWAI_MODE_NORMAL);
  g.rx_queue_len = 128;
  g.tx_queue_len = 32;
  g.alerts_enabled = TWAI_ALERT_TX_FAILED | TWAI_ALERT_ERR_PASS |
      TWAI_ALERT_BUS_ERROR | TWAI_ALERT_BUS_OFF | TWAI_ALERT_RX_QUEUE_FULL;
  return g;
}

// ------------------------------------------------------------------ install
static bool p4CanInstallSpi(uint8_t bus, bool passive) {
  if (!p4CanSpi[bus].begin((uint8_t)p4CanTxPins[bus], (uint8_t)p4CanRxPins[bus],
                           &SPI, MCP2515_SPI_HZ, P4CAN_BITRATE, passive,
                           MCP2515_OSC_MHZ * 1000000UL)) {
    p4CanInitError[bus] = ESP_FAIL;
    p4CanHandles[bus] = nullptr;
    return false;
  }
  p4CanHandles[bus] = P4_CAN_NATIVE_SENTINEL;
  p4CanInitError[bus] = ESP_OK;
  return true;
}

static bool p4CanInstall(uint8_t bus, bool passive, uint32_t txQueueLength = 32) {
  if (bus >= P4_CAN_COUNT || p4CanHandles[bus]) return false;
  if (!p4CanGpioValid) { p4CanInitError[bus] = ESP_ERR_INVALID_STATE; return false; }
  const bool effectivePassive = p4CanReceiveOnlyPure(activeProfileIsYl(), bus, passive);
  p4CanPassive[bus] = effectivePassive;
  P4_CAN_DIAG_RX_CONFIG(bus, activeProfileIsYl() && bus == P4_CHASSIS);

  if (p4CanIsSpi(bus)) {
    p4CanBeginSpiBus();
    if (!p4CanInstallSpi(bus, effectivePassive)) return false;
  } else {
    twai_general_config_t g = p4CanNativeGeneral(effectivePassive);
    g.tx_queue_len = txQueueLength;
    twai_timing_config_t t = TWAI_TIMING_CONFIG_500KBITS();
    twai_filter_config_t f = TWAI_FILTER_CONFIG_ACCEPT_ALL();
    p4CanInitError[bus] = twai_driver_install_v2(&g, &t, &f, &p4CanNativeHandle);
    if (p4CanInitError[bus] != ESP_OK) { p4CanHandles[bus] = nullptr; return false; }
    p4CanInitError[bus] = twai_start_v2(p4CanNativeHandle);
    if (p4CanInitError[bus] != ESP_OK) {
      if (twai_driver_uninstall_v2(p4CanNativeHandle) == ESP_OK) p4CanNativeHandle = nullptr;
      p4CanHandles[bus] = nullptr;
      return false;
    }
    p4CanHandles[bus] = P4_CAN_NATIVE_SENTINEL;
  }
  P4_CAN_DIAG_EPOCH(bus);
  if (bus == p4CanBusExtra()) p4CanExtraFresh = false;
  p4CanState[bus] = TWAI_STATE_RUNNING;
  p4CanOnline[bus] = true;
  p4CanLastRxMs[bus] = 0;
  p4CanMissed[bus] = 0;
  p4CanOverrun[bus] = 0;
  return true;
}

static bool p4CanUninstall(uint8_t bus) {
  if (bus >= P4_CAN_COUNT) return false;
  p4CanOnline[bus] = false;
  if (!p4CanHandles[bus]) return true;
  if (p4CanIsSpi(bus)) {
    p4CanSpi[bus].end();
    p4CanHandles[bus] = nullptr;
    p4CanState[bus] = TWAI_STATE_STOPPED;
    pinMode(p4CanTxPins[bus], OUTPUT);
    digitalWrite(p4CanTxPins[bus], HIGH);
    return true;
  }
  if (!p4CanNativeHandle) { p4CanHandles[bus] = nullptr; return true; }
  twai_status_info_t st = {};
  if (twai_get_status_info_v2(p4CanNativeHandle, &st) != ESP_OK) return false;
  if (st.state == TWAI_STATE_RUNNING && twai_stop_v2(p4CanNativeHandle) != ESP_OK) return false;
  if (st.state == TWAI_STATE_RECOVERING) return false;
  if (twai_driver_uninstall_v2(p4CanNativeHandle) != ESP_OK) return false;
  p4CanNativeHandle = nullptr;
  p4CanHandles[bus] = nullptr;
  p4CanState[bus] = TWAI_STATE_STOPPED;
  pinMode(p4CanTxPins[bus], INPUT);
  pinMode(p4CanRxPins[bus], INPUT);
  return true;
}

static bool p4CanReinstall(uint8_t bus, bool passive, uint32_t txQueueLength = 32) {
  if (bus >= P4_CAN_COUNT) return false;
  if (!p4CanIsSpi(bus) && p4CanNativeHandle) {
    const uint32_t start = millis();
    while (p4CanNativeHandle) {
      twai_status_info_t st = {};
      if (twai_get_status_info_v2(p4CanNativeHandle, &st) != ESP_OK) return false;
      if (st.state != TWAI_STATE_RECOVERING) break;
      if ((uint32_t)(millis() - start) >= 1800) return false;
      delay(5);
    }
  }
  if (p4CanIsSpi(bus) && p4CanSpi[bus].installed()) {
    const bool effectivePassive = p4CanReceiveOnlyPure(activeProfileIsYl(), bus, passive);
    p4CanPassive[bus] = effectivePassive;
    if (p4CanSpi[bus].reinstall(effectivePassive)) {
      p4CanHandles[bus] = P4_CAN_NATIVE_SENTINEL;
      p4CanOnline[bus] = true;
      p4CanState[bus] = TWAI_STATE_RUNNING;
      P4_CAN_DIAG_EPOCH(bus);
      return true;
    }
    p4CanInitError[bus] = ESP_FAIL;
    return false;
  }
  return p4CanUninstall(bus) && p4CanInstall(bus, passive, txQueueLength);
}

static bool p4CanStopAll() {
  bool ok = true;
  for (uint8_t bus = 0; bus < P4_CAN_COUNT; ++bus) {
    const bool stopped = p4CanUninstall(bus);
    ok = stopped && ok;
  }
  return ok;
}

// ----------------------------------------------------------------- receive
static void p4CanObserveRx(uint8_t bus) {
  __atomic_add_fetch(&p4CanRxCount[bus], 1U, __ATOMIC_RELAXED);
  __atomic_store_n(&p4CanLastRxMs[bus], (uint32_t)millis(), __ATOMIC_RELAXED);
}

static void p4CanPublishStatus(uint8_t bus, const twai_status_info_t &st) {
  P4_CAN_DIAG_STATUS(bus, st, 0u);
  p4CanState[bus] = (uint8_t)st.state;
  p4CanMissed[bus] = st.rx_missed_count;
  p4CanOverrun[bus] = st.rx_overrun_count;
  p4CanTec[bus] = st.tx_error_counter;
  p4CanRec[bus] = st.rx_error_counter;
  p4CanTxQueued[bus] = st.msgs_to_tx;
  p4CanRxQueued[bus] = st.msgs_to_rx;
  p4CanBusErrors[bus] = st.bus_error_count;
  p4CanArbLost[bus] = st.arb_lost_count;
  p4CanDriverTxFailed[bus] = st.tx_failed_count;
  p4CanStatusMs[bus] = millis();
}

// The SPI controllers keep their own error counters in MCP2515 registers; this
// synthesises the same status record so the shared supervisor logic is
// unchanged.
static bool p4CanSpiStatus(uint8_t bus, twai_status_info_t *out) {
  if (!out || !p4CanIsSpi(bus) || !p4CanSpi[bus].installed()) return false;
  Mcp2515 &dev = p4CanSpi[bus];
  const uint8_t eflg = dev.eflg();
  out->state = (eflg & 0x20) ? TWAI_STATE_BUS_OFF : TWAI_STATE_RUNNING;
  out->tx_error_counter = dev.tec();
  out->rx_error_counter = dev.rec();
  out->msgs_to_tx = dev.txBusy() ? 1u : 0u;
  out->msgs_to_rx = dev.pending();
  out->tx_failed_count = p4CanDriverTxFailed[bus];
  out->rx_missed_count = p4CanMissed[bus];
  out->rx_overrun_count = p4CanOverrun[bus];
  out->arb_lost_count = p4CanArbLost[bus];
  out->bus_error_count = p4CanBusErrors[bus];
  return true;
}

static esp_err_t p4CanGetStatus(uint8_t bus, twai_status_info_t *out) {
  if (!out || bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (p4CanIsSpi(bus)) return p4CanSpiStatus(bus, out) ? ESP_OK : ESP_ERR_INVALID_STATE;
  if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
  return twai_get_status_info_v2(p4CanNativeHandle, out);
}

// Shared native receive. The SPI buses use the same signature so every upper
// layer call site stays unchanged.
static esp_err_t p4CanReceiveRaw(uint8_t bus, twai_message_t *out, TickType_t wait = 0) {
  if (!out || bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (!p4CanHandles[bus]) return ESP_ERR_INVALID_STATE;
  __atomic_add_fetch(&p4CanRxPolls[bus], 1U, __ATOMIC_RELAXED);
  out->flags = 0;

  esp_err_t err = ESP_ERR_TIMEOUT;
  if (p4CanIsSpi(bus)) {
    if (p4CanSpiTestBusy[bus]) {
      // Controller is owned by the self-test; report an idle read instead of
      // racing it. The supervisor treats this as "no frame", not a fault.
      __atomic_add_fetch(&p4CanSpiTestSkipped[bus], 1U, __ATOMIC_RELAXED);
      p4CanLastRxResult[bus] = ESP_ERR_TIMEOUT;
      return ESP_ERR_TIMEOUT;
    }
    Mcp2515 &dev = p4CanSpi[bus];
    const uint32_t start = millis();
    for (;;) {
      dev.poll();
      Mcp2515Frame frame;
      if (dev.pop(&frame)) {
        out->extd = frame.ext;
        out->rtr = frame.rtr;
        out->identifier = frame.id;
        out->data_length_code = frame.dlc;
        if (!frame.rtr) memcpy(out->data, frame.data, frame.dlc);
        err = ESP_OK;
        break;
      }
      const TickType_t elapsed = pdMS_TO_TICKS((uint32_t)(millis() - start));
      if (wait == 0 || elapsed >= wait) break;
      vTaskDelay(1);
    }
  } else {
    if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
    err = twai_receive_v2(p4CanNativeHandle, out, wait);
  }
  p4CanLastRxResult[bus] = err;
  if (err == ESP_OK) {
    out->flags &= TWAI_MSG_FLAG_EXTD | TWAI_MSG_FLAG_RTR;
    if (!out->extd && !out->rtr && out->identifier == 0x3FD &&
        out->data_length_code == 8 && (out->data[0] & 7) == 1) {
      // No private RX-origin chain on the S3; publish a monotonic token so the
      // R79 input-current/done bookkeeping still has a usable sequence.
      p4_twai_rx_metadata_t meta = {};
      meta.sequence = (uint32_t)(millis() | 1u);
      meta.observed_us = (uint64_t)(esp_timer_get_time());
      meta.dequeued_us = meta.observed_us;
      p4CanMux1Origin[bus] = meta;
    }
    P4_CAN_DIAG_RX(bus);
    p4CanObserveRx(bus);
    P4_R79_TIMING_RX(bus, *out);
  }
  return err;
}

static esp_err_t p4CanReadFrame(uint8_t bus, CanFrame *out) {
  if (!out || bus >= P4_CAN_COUNT || !p4CanHandles[bus]) return ESP_ERR_INVALID_ARG;
  twai_message_t f = {};
  const esp_err_t err = p4CanReceiveRaw(bus, &f);
  if (err != ESP_OK) return err;
  if (f.data_length_code > 8 || f.identifier > (f.extd ? 0x1fffffffUL : 0x7ffUL))
    return ESP_ERR_INVALID_ARG;
  *out = {};
  out->bus = bus;
  out->can_id = f.identifier | (f.extd ? 0x80000000UL : 0) | (f.rtr ? 0x40000000UL : 0);
  out->can_dlc = f.data_length_code;
  if (!f.rtr) memcpy(out->data, f.data, f.data_length_code);
  return ESP_OK;
}
static esp_err_t p4CanReadFrameA(CanFrame *out) { return p4CanReadFrame(p4CanBusA(), out); }

// ---------------------------------------------------------------- transmit
static esp_err_t p4CanTransmit(uint8_t bus, const twai_message_t *f, TickType_t wait) {
  (void)wait;
  if (!p4CanIsSpi(bus)) {
    if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
    return twai_transmit_v2(p4CanNativeHandle, f, wait);
  }
  if (p4CanSpiTestBusy[bus]) return ESP_ERR_INVALID_STATE;
  Mcp2515Frame frame;
  frame.id = f->identifier;
  frame.ext = f->extd;
  frame.rtr = f->rtr;
  frame.dlc = f->data_length_code;
  if (!f->rtr) memcpy(frame.data, f->data, f->data_length_code);
  return p4CanSpi[bus].transmit(frame) ? ESP_OK : ESP_ERR_TIMEOUT;
}

static esp_err_t p4CanSendFrame(const CanFrame *in, uint8_t source = 0u) {
  (void)source;
  if (!in || in->can_dlc > 8 || (in->can_id & 0x20000000UL)) return ESP_ERR_INVALID_ARG;
  const uint8_t bus = in->bus == 0xff ? p4CanBusA() : in->bus;
  if (bus >= P4_CAN_COUNT || !p4CanHandles[bus] || !p4CanAllRunning()) {
    if (in->can_id == 0x3FDu && in->can_dlc == 8u) {
      twai_message_t rejected = {};
      rejected.identifier = in->can_id;
      rejected.data_length_code = in->can_dlc;
      memcpy(rejected.data, in->data, 8);
      P4_R79_TIMING_GATE_REASON(bus, &rejected, 0, ESP_ERR_INVALID_STATE, 0);
    }
    twai_message_t rejectedDiag = {};
    rejectedDiag.identifier = in->can_id & 0x1fffffffUL;
    rejectedDiag.extd = (in->can_id & 0x80000000UL) != 0;
    rejectedDiag.rtr = (in->can_id & 0x40000000UL) != 0;
    rejectedDiag.data_length_code = in->can_dlc;
    memcpy(rejectedDiag.data, in->data, in->can_dlc);
    P4_CAN_DIAG_TX(bus, &rejectedDiag, ESP_ERR_INVALID_STATE, false, source);
    return ESP_ERR_INVALID_STATE;
  }
  twai_message_t f = {};
  f.extd = (in->can_id & 0x80000000UL) != 0;
  f.rtr = (in->can_id & 0x40000000UL) != 0;
  f.identifier = in->can_id & 0x1fffffffUL;
  if (f.identifier > (f.extd ? 0x1fffffffUL : 0x7ffUL)) return ESP_ERR_INVALID_ARG;
  f.data_length_code = in->can_dlc;
  if (!f.rtr) memcpy(f.data, in->data, in->can_dlc);
  const auto timingToken = P4_R79_TIMING_TX_BEGIN(bus, &f, 0);
  const auto diagToken = P4_CAN_DIAG_TX_BEGIN(bus, &f, source);
  const esp_err_t err = p4CanTransmit(bus, &f, 0);
  P4_R79_TIMING_TX_END(timingToken, &f, err, true);
  P4_CAN_DIAG_TX_END(bus, diagToken, &f, err, source);
  if (err == ESP_OK) __atomic_add_fetch(&p4CanTxAccepted[bus], 1U, __ATOMIC_RELAXED);
  else __atomic_add_fetch(&p4CanTxRejected[bus], 1U, __ATOMIC_RELAXED);
  return err;
}

static esp_err_t p4CanSendB(const twai_message_t *f, TickType_t wait = 0, uint8_t source = 0u,
    const p4_twai_priority_guard_t *priority = nullptr, bool mux1ImmediateOnly = false) {
  (void)priority;
  (void)mux1ImmediateOnly;
  const uint8_t bus = p4CanBusB();
  if (!f || f->data_length_code > 8 || f->identifier > (f->extd ? 0x1fffffffUL : 0x7ffUL)) {
    return ESP_ERR_INVALID_ARG;
  }
  const bool ready = priority && activeProfileIsYl()
      ? p4CanOnline[p4CanBusA()] && p4CanOnline[bus] && p4CanHandles[bus]
      : p4CanAllRunning();
  if (!ready) {
    P4_R79_TIMING_GATE_REASON(bus, f, wait, ESP_ERR_INVALID_STATE, 0);
    P4_CAN_DIAG_TX(bus, f, ESP_ERR_INVALID_STATE, false, source);
    return ESP_ERR_INVALID_STATE;
  }
  const auto timingToken = P4_R79_TIMING_TX_BEGIN(bus, f, wait);
  const auto diagToken = P4_CAN_DIAG_TX_BEGIN(bus, f, source);
  const esp_err_t err = p4CanTransmit(bus, f, wait);
  P4_R79_TIMING_TX_END(timingToken, f, err, true);
  P4_CAN_DIAG_TX_END(bus, diagToken, f, err, source);
  if (err == ESP_OK) __atomic_add_fetch(&p4CanTxAccepted[bus], 1U, __ATOMIC_RELAXED);
  else __atomic_add_fetch(&p4CanTxRejected[bus], 1U, __ATOMIC_RELAXED);
  return err;
}

// No private priority transport on the S3: the application gates in
// vehicle_logic.h still run, then the frame uses the ordinary bus B path.
static bool p4CanR79InputCurrent() {
  const uint32_t origin = p4CanMux1Origin[p4CanBusB()].sequence;
  if (!origin) return false;
  return (uint32_t)(millis() - origin) < 200u;
}
static void p4CanR79InputDone() {}

static esp_err_t p4CanSendR79B(const twai_message_t *f, const p4_twai_priority_guard_t &guard) {
  (void)guard;
  return p4CanSendB(f, 0u, 0u, nullptr, false);
}

static esp_err_t p4CanSendMux1B(const twai_message_t *f) {
  return p4CanSendB(f, 0u, 0u, nullptr, true);
}

// ----------------------------------------------------------- recovery hooks
// Called by the supervisor when a controller reports bus-off. The SPI parts
// need an explicit mode round-trip; the native part uses the driver call.
static esp_err_t p4CanInitiateRecovery(uint8_t bus) {
  if (bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (p4CanIsSpi(bus)) {
    if (!p4CanSpi[bus].installed()) return ESP_ERR_INVALID_STATE;
    return p4CanSpi[bus].recover() ? ESP_OK : ESP_FAIL;
  }
  if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
  return twai_initiate_recovery_v2(p4CanNativeHandle);
}

static esp_err_t p4CanStartController(uint8_t bus) {
  if (bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (p4CanIsSpi(bus)) {
    if (!p4CanSpi[bus].installed()) return ESP_ERR_INVALID_STATE;
    return p4CanSpi[bus].recover() ? ESP_OK : ESP_FAIL;
  }
  if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
  return twai_start_v2(p4CanNativeHandle);
}

// ------------------------------------------------------------ self-test API
// Diagnostic surface for the SPI controllers. The MCP2515 has a loopback mode
// that routes its own TX back into its RX buffers without touching the bus, so
// SPI writes, register reads, TX buffer loading and RX buffer parsing can all
// be verified on a board that is not wired to a vehicle.
struct P4CanSpiSelfTest {
  bool supported = false;
  bool ok = false;
  uint8_t canctrl = 0, canstat = 0, cnf1 = 0, cnf2 = 0, cnf3 = 0;
  uint8_t oscHz = 0;
  Mcp2515LoopbackResult loopback;
  uint8_t tec = 0, rec = 0, eflg = 0;
  const char *failStage = "";
};

// Requires the controller to be in CONFIG/NORMAL with no traffic in flight;
// call only from the web task while the bus is idle.
static P4CanSpiSelfTest p4CanSpiSelfTestRun(uint8_t bus) {
  P4CanSpiSelfTest result;
  if (!p4CanIsSpi(bus) || !p4CanSpi[bus].installed()) {
    result.failStage = "controller not installed";
    return result;
  }
  result.supported = true;
  // Take exclusive ownership; the RX path and TX path both check this flag.
  if (__atomic_exchange_n(&p4CanSpiTestBusy[bus], true, __ATOMIC_ACQ_REL)) {
    result.failStage = "self-test already running";
    return result;
  }
  struct BusyGuard {
    volatile bool *flag;
    ~BusyGuard() { __atomic_store_n(flag, false, __ATOMIC_RELEASE); }
  } busyGuard{&p4CanSpiTestBusy[bus]};
  Mcp2515 &dev = p4CanSpi[bus];
  result.oscHz = MCP2515_OSC_MHZ;
  result.canctrl = dev.readCanCtrl();
  result.canstat = dev.readCanStat();
  if (!dev.readConfigRegisters(&result.cnf1, &result.cnf2, &result.cnf3)) {
    result.failStage = "register read failed";
    return result;
  }
  result.tec = dev.tec();
  result.rec = dev.rec();
  result.eflg = dev.eflg();

  // Loopback: the controller acknowledges itself, so this works with no other
  // node on the bus and no 120 ohm termination.
  if (!dev.loopbackTransmitVerify(&result.loopback)) {
    result.failStage = "loopback frame not received";
    return result;
  }
  result.ok = true;
  return result;
}

static esp_err_t p4CanReadAlerts(uint8_t bus, uint32_t *alerts) {
  if (!alerts) return ESP_ERR_INVALID_ARG;
  *alerts = 0;
  if (p4CanIsSpi(bus)) {
    if (!p4CanSpi[bus].installed()) return ESP_ERR_INVALID_STATE;
    const uint8_t eflg = p4CanSpi[bus].eflg();
    if (eflg & 0x20) *alerts |= TWAI_ALERT_BUS_OFF;
    if (eflg & 0x40) *alerts |= TWAI_ALERT_ERR_PASS;
    if (eflg & 0x1C) *alerts |= TWAI_ALERT_BUS_ERROR;
    return ESP_OK;
  }
  if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
  return twai_read_alerts_v2(p4CanNativeHandle, alerts, 0);
}
