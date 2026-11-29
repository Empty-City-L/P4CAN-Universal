#pragma once
// ESP32-S3 transport layer for P4can-unlock-more v3.29.3.
//
// Upstream binds three on-chip ESP32-P4 TWAI controllers to the three physical
// buses. The S3 has exactly one on-chip controller, so the layout becomes:
//
//   bus 0  BODY     -> MCP2515 #1 (SPI)
//   bus 1  CHASSIS  -> on-chip TWAI (the only native controller)
//   bus 2  PARTY    -> MCP2515 #2 (SPI)
//
// Everything above this header keeps the original P4 API surface:
// p4CanInstall / p4CanUninstall / p4CanReinstall / p4CanStopAll /
// p4CanReceiveRaw / p4CanReadFrame / p4CanSendFrame / p4CanSendB and the whole
// p4Can* counter block. This version has no private R79 priority transport, so
// no driver fork is needed at all.

#include <Arduino.h>
#include <SPI.h>
#include <esp_timer.h>
#include "driver/twai.h"
#include "soc/soc_caps.h"
#include "pin_config.h"
#include "mcp2515_s3.h"

#if !defined(CONFIG_IDF_TARGET_ESP32S3) || SOC_TWAI_CONTROLLER_NUM < 1
#error "This port targets ESP32-S3 (single on-chip TWAI + two MCP2515)"
#endif

// These identities are physical and never change with the vehicle profile.
enum P4CanBus : uint8_t { P4_BODY = 0, P4_CHASSIS = 1, P4_PARTY = 2, P4_CAN_COUNT = 3 };

// On the S3 the MCP2515 buses are addressed by CS line and the native bus by
// TX/RX, so these arrays hold the physically meaningful pin for each bus.
//
// The two MCP2515 entries in p4CanRxPins are placeholders: nothing is wired to
// MCP_BODY_INT / MCP_PARTY_INT on this build and begin() is handed 0xFF below,
// so the driver never touches them. They stay populated only so the web GPIO
// page has a value to show next to each bus.
static int p4CanTxPins[P4_CAN_COUNT] = {MCP_BODY_CS, CAN_CHASSIS_TX, MCP_PARTY_CS};
static int p4CanRxPins[P4_CAN_COUNT] = {MCP_BODY_INT, CAN_CHASSIS_RX, MCP_PARTY_INT};

// Passed to Mcp2515::begin() for the SPI buses: "no INT line". The driver then
// skips pinMode() on it and works purely by polling the SPI status registers.
static constexpr uint8_t P4_CAN_NO_INT_PIN = 0xFF;

static const char *const p4CanNames[] = {"BODY", "CHASSIS", "PARTY"};

// ---- transports -----------------------------------------------------------
// "handle" for a bus: non-null sentinel when that bus is up. Only null/non-null
// is ever inspected by the application layer.
static Mcp2515 p4CanSpi[P4_CAN_COUNT];
static twai_handle_t p4CanNativeHandle = nullptr;
static const twai_handle_t P4_CAN_SENTINEL = (twai_handle_t)1;
static twai_handle_t p4CanHandles[P4_CAN_COUNT] = {};
static const bool p4CanUseSpi[P4_CAN_COUNT] = {true, false, true};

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
static volatile bool p4CanSpiTestBusy[P4_CAN_COUNT] = {};

// Uniform 500 kbit/s on all three buses, as upstream.
static constexpr uint32_t P4CAN_BITRATE = 500000u;
static inline bool p4CanIsSpi(uint8_t bus) { return bus < P4_CAN_COUNT && p4CanUseSpi[bus]; }

// A/B identify existing feature routes, not connectors. YL: A=Party, B=Body
// (formerly VH), extra=Chassis. Other models: A=Body, B=Chassis, extra=Party.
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
static inline bool p4CanAllRunning() {
  return p4CanOnline[0] && p4CanOnline[1] && p4CanOnline[2] && p4CanExtraFresh;
}

struct CanFrame {
  uint32_t can_id = 0;
  uint8_t can_dlc = 0;
  uint8_t data[8] = {};
  uint8_t bus = 0xff;
};

// Timing record for the diagnostics web API.
struct P4CanTimingConfiguration {
  uint32_t bitrate;
  twai_timing_config_t timing;
};
static P4CanTimingConfiguration p4CanConfiguredTiming(uint8_t bus) {
  P4CanTimingConfiguration config = {};
  config.bitrate = P4CAN_BITRATE;
  if (p4CanIsSpi(bus)) {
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

// The two MCP2515 share one SPI bus: bring it up once, before first install.
static bool p4CanBeginSpiBus() {
  SPI.begin(SPI_SCK_PIN, SPI_MISO_PIN, SPI_MOSI_PIN, -1);
  pinMode(MCP_BODY_CS, OUTPUT);
  pinMode(MCP_PARTY_CS, OUTPUT);
  digitalWrite(MCP_BODY_CS, HIGH);
  digitalWrite(MCP_PARTY_CS, HIGH);
  // INT lines are intentionally left alone: poll-only mode, no wire, no pull-up.
  return true;
}

// ---- install / teardown ---------------------------------------------------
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

static bool p4CanInstall(uint8_t bus, bool passive, uint32_t txQueueLength = 32) {
  if (bus >= P4_CAN_COUNT || p4CanHandles[bus]) return false;
  p4CanPassive[bus] = passive;

  if (p4CanIsSpi(bus)) {
    p4CanBeginSpiBus();
    if (!p4CanSpi[bus].begin((uint8_t)p4CanTxPins[bus], P4_CAN_NO_INT_PIN,
                             &SPI, MCP2515_SPI_HZ, P4CAN_BITRATE, passive,
                             MCP2515_OSC_MHZ * 1000000UL)) {
      p4CanInitError[bus] = ESP_FAIL;
      p4CanHandles[bus] = nullptr;
      return false;
    }
    p4CanInitError[bus] = ESP_OK;
    p4CanHandles[bus] = P4_CAN_SENTINEL;
  } else {
    twai_general_config_t g = p4CanNativeGeneral(passive);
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
    p4CanHandles[bus] = P4_CAN_SENTINEL;
  }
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
    // INT pin is not wired, so there is nothing to release for it.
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
    p4CanPassive[bus] = passive;
    if (p4CanSpi[bus].reinstall(passive)) {
      p4CanHandles[bus] = P4_CAN_SENTINEL;
      p4CanOnline[bus] = true;
      p4CanState[bus] = TWAI_STATE_RUNNING;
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

// ---- receive --------------------------------------------------------------
static void p4CanObserveRx(uint8_t bus) {
  __atomic_add_fetch(&p4CanRxCount[bus], 1U, __ATOMIC_RELAXED);
  __atomic_store_n(&p4CanLastRxMs[bus], (uint32_t)millis(), __ATOMIC_RELAXED);
}

static void p4CanPublishStatus(uint8_t bus, const twai_status_info_t &st) {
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

// MCP2515 keeps its error counters in registers; synthesise the same status
// record so the shared supervisor logic is unchanged.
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

// Shared receive. Upstream set no RX flags other than EXT/RTR; keep that.
static esp_err_t p4CanReceiveRaw(uint8_t bus, twai_message_t *out, TickType_t wait = 0) {
  if (!out || bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (!p4CanHandles[bus]) return ESP_ERR_INVALID_STATE;
  __atomic_add_fetch(&p4CanRxPolls[bus], 1U, __ATOMIC_RELAXED);
  out->flags = 0;

  esp_err_t err = ESP_ERR_TIMEOUT;
  if (p4CanIsSpi(bus)) {
    if (p4CanSpiTestBusy[bus]) {
      // Controller is owned by the self-test; report idle instead of racing it.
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
    p4CanObserveRx(bus);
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

// ---- transmit -------------------------------------------------------------
static esp_err_t p4CanTransmit(uint8_t bus, const twai_message_t *f, TickType_t wait) {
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

static esp_err_t p4CanSendFrame(const CanFrame *in) {
  if (!in || in->can_dlc > 8 || (in->can_id & 0x20000000UL)) return ESP_ERR_INVALID_ARG;
  const uint8_t bus = in->bus == 0xff ? p4CanBusA() : in->bus;
  if (bus >= P4_CAN_COUNT || !p4CanHandles[bus] || !p4CanAllRunning()) return ESP_ERR_INVALID_STATE;
  twai_message_t f = {};
  f.extd = (in->can_id & 0x80000000UL) != 0;
  f.rtr = (in->can_id & 0x40000000UL) != 0;
  f.identifier = in->can_id & 0x1fffffffUL;
  if (f.identifier > (f.extd ? 0x1fffffffUL : 0x7ffUL)) return ESP_ERR_INVALID_ARG;
  f.data_length_code = in->can_dlc;
  if (!f.rtr) memcpy(f.data, in->data, in->can_dlc);
  const esp_err_t err = p4CanTransmit(bus, &f, 0);
  if (err == ESP_OK) __atomic_add_fetch(&p4CanTxAccepted[bus], 1U, __ATOMIC_RELAXED);
  else __atomic_add_fetch(&p4CanTxRejected[bus], 1U, __ATOMIC_RELAXED);
  return err;
}

static esp_err_t p4CanSendB(const twai_message_t *f, TickType_t wait = 0) {
  const uint8_t bus = p4CanBusB();
  if (!f || f->data_length_code > 8 || f->identifier > (f->extd ? 0x1fffffffUL : 0x7ffUL)) return ESP_ERR_INVALID_ARG;
  if (!p4CanAllRunning()) return ESP_ERR_INVALID_STATE;
  const esp_err_t err = p4CanTransmit(bus, f, wait);
  if (err == ESP_OK) __atomic_add_fetch(&p4CanTxAccepted[bus], 1U, __ATOMIC_RELAXED);
  else __atomic_add_fetch(&p4CanTxRejected[bus], 1U, __ATOMIC_RELAXED);
  return err;
}

// ---- recovery -------------------------------------------------------------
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

static esp_err_t p4CanClearTxQueue(uint8_t bus) {
  if (bus >= P4_CAN_COUNT) return ESP_ERR_INVALID_ARG;
  if (p4CanIsSpi(bus)) {
    if (!p4CanSpi[bus].installed()) return ESP_ERR_INVALID_STATE;
    p4CanSpi[bus].abortPendingTx();
    return ESP_OK;
  }
  if (!p4CanNativeHandle) return ESP_ERR_INVALID_STATE;
  return twai_clear_transmit_queue_v2(p4CanNativeHandle);
}

// ---- self-test ------------------------------------------------------------
struct P4CanSpiSelfTest {
  bool supported = false;
  bool ok = false;
  uint8_t canctrl = 0, canstat = 0, cnf1 = 0, cnf2 = 0, cnf3 = 0;
  uint8_t oscHz = 0;
  uint8_t tec = 0, rec = 0, eflg = 0;
  const char *failStage = "";
  Mcp2515LoopbackResult loopback;
};

// Internal loopback round-trip: proves SPI write, TX buffer load, RTS trigger
// and RX parsing without a vehicle or termination on the bus.
static P4CanSpiSelfTest p4CanSpiSelfTestRun(uint8_t bus) {
  P4CanSpiSelfTest result;
  if (!p4CanIsSpi(bus) || !p4CanSpi[bus].installed()) {
    result.failStage = "controller not installed";
    return result;
  }
  result.supported = true;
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
  if (!dev.loopbackTransmitVerify(&result.loopback)) {
    result.failStage = (result.loopback.stage && result.loopback.stage[0]) ? result.loopback.stage : "loopback failed";
    return result;
  }
  result.ok = true;
  return result;
}
