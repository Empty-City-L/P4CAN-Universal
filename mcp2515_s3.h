#pragma once
// MCP2515 (SPI -> classic CAN) driver for the ESP32-S3 port of P4-CAN.
// Register-level implementation, no third-party library.
// Two instances share one SPI bus and are separated by their own CS lines.

#include <Arduino.h>
#include <SPI.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <string.h>

// ------------------------------------------------------------- registers
#define MCP_RXM0SIDH 0x20
#define MCP_RXM1SIDH 0x24
#define MCP_CNF3     0x28
#define MCP_CNF2     0x29
#define MCP_CNF1     0x2A
#define MCP_CANINTE  0x2B
#define MCP_CANINTF  0x2C
#define MCP_EFLG     0x2D
#define MCP_TXB0CTRL 0x30
#define MCP_CANSTAT  0x0E
#define MCP_CANCTRL  0x0F
#define MCP_TEC      0x1C
#define MCP_REC      0x1D

// -------------------------------------------------------------- commands
#define MCP_CMD_RESET       0xC0
#define MCP_CMD_READ        0x03
#define MCP_CMD_READ_RX0    0x90
#define MCP_CMD_READ_RX1    0x94
#define MCP_CMD_WRITE       0x02
#define MCP_CMD_LOAD_TX0    0x40
#define MCP_CMD_LOAD_TX1    0x42
#define MCP_CMD_LOAD_TX2    0x44
#define MCP_CMD_RTS_TX0     0x81
#define MCP_CMD_RTS_TX1     0x82
#define MCP_CMD_RTS_TX2     0x84
#define MCP_CMD_READ_STATUS 0xA0
#define MCP_CMD_BITMOD      0x05

// -------------------------------------------------------------- op modes
#define MCP_MODE_NORMAL   0x00
#define MCP_MODE_SLEEP    0x20
#define MCP_MODE_LOOPBACK 0x40
#define MCP_MODE_LISTEN   0x60
#define MCP_MODE_CONFIG   0x80

#ifndef MCP2515_RX_CAPACITY
#define MCP2515_RX_CAPACITY 512
#endif

// One mutex for the whole SPI bus: both MCP2515 share SCK/MOSI/MISO.
inline SemaphoreHandle_t mcp2515SpiMutex() {
  static SemaphoreHandle_t mutex = nullptr;
  if (!mutex) mutex = xSemaphoreCreateMutex();
  return mutex;
}

struct Mcp2515Frame {
  uint32_t id = 0;
  bool ext = false;
  bool rtr = false;
  uint8_t dlc = 0;
  uint8_t data[8] = {};
};

// Result of the internal loopback round-trip used by the self-test endpoint.
struct Mcp2515LoopbackResult {
  uint32_t txId = 0, rxId = 0;
  uint8_t txDlc = 0, rxDlc = 0;
  bool rxExt = false;
  uint8_t txData[8] = {}, rxData[8] = {};
  // Per-stage diagnostics: where the round-trip stopped and what the chip said.
  const char *stage = "not started";
  uint8_t canctrl = 0, canstat = 0, canintf = 0, eflg = 0;
  uint8_t txb0ctrl = 0, status = 0;
  uint8_t pollRounds = 0;
};

class Mcp2515 {
 public:
  bool begin(uint8_t csPin, uint8_t intPin, SPIClass *bus, uint32_t spiHz,
             uint32_t bitrate, bool listenOnly, uint32_t oscHz) {
    cs_ = csPin;
    intPin_ = intPin;
    bus_ = bus;
    spiHz_ = spiHz ? spiHz : 8000000UL;
    listenOnly_ = listenOnly;
    pinMode(cs_, OUTPUT);
    digitalWrite(cs_, HIGH);
    if (intPin_ != 0xFF) pinMode(intPin_, INPUT_PULLUP);
    if (!bus_ || !ensureMutex()) return false;

    mcpReset();
    delay(3);
    if (!setMode(MCP_MODE_CONFIG, 60)) return false;

    if (!calcTiming(oscHz, bitrate, &bitrate_)) return false;
    writeReg(MCP_CNF1, (uint8_t)cnf1_);
    writeReg(MCP_CNF2, (uint8_t)cnf2_);
    writeReg(MCP_CNF3, (uint8_t)cnf3_);

    // Both mask registers cleared = every acceptance filter is "don't care".
    for (uint8_t i = 0; i < 4; ++i) {
      writeReg((uint8_t)(MCP_RXM0SIDH + i), 0x00);
      writeReg((uint8_t)(MCP_RXM1SIDH + i), 0x00);
    }
    // RXB0 rolls over into RXB1 instead of dropping when RXB0 is occupied.
    bitModify(0x60, 0x64, 0x04);
    bitModify(0x70, 0x60, 0x00);
    writeReg(MCP_CANINTE, 0x00);
    writeReg(MCP_CANINTF, 0x00);

    if (!setMode(listenOnly_ ? MCP_MODE_LISTEN : MCP_MODE_NORMAL, 60)) return false;
    installed_ = true;
    resetRing();
    return true;
  }

  void end() {
    if (!installed_) return;
    setMode(MCP_MODE_CONFIG, 30);
    installed_ = false;
  }

  bool installed() const { return installed_; }
  bool listenOnly() const { return listenOnly_; }
  uint32_t bitrate() const { return bitrate_; }
  bool canSend() const { return installed_ && !listenOnly_; }

  // Drain both hardware RX buffers into the software ring.
  void poll() {
    if (!installed_) return;
    uint8_t status = readStatusCommand();
    for (uint8_t guard = 0; guard < 6; ++guard) {
      const bool rxb1 = (status & 0x02) != 0 || (status & 0x80) != 0;
      const bool rxb0 = (status & 0x01) != 0 || (status & 0x40) != 0;
      if (!rxb0 && !rxb1) break;
      Mcp2515Frame frame;
      readRxBuffer(rxb0 ? 0 : 1, &frame);
      push(frame);
      status = readStatusCommand();
    }
  }

  bool pop(Mcp2515Frame *out) {
    if (!out) return false;
    bool ok = false;
    portENTER_CRITICAL(&ringMux_);
    if (rxCount_ > 0) {
      *out = ring_[rxTail_];
      rxTail_ = (uint16_t)((rxTail_ + 1) % MCP2515_RX_CAPACITY);
      --rxCount_;
      ok = true;
    }
    portEXIT_CRITICAL(&ringMux_);
    return ok;
  }

  uint32_t pending() { return rxCount_; }
  uint32_t dropped() { return rxDropped_; }

  // True when one of the three TX buffers accepted the frame.
  bool transmit(const Mcp2515Frame &frame) {
    if (!installed_ || listenOnly_) return false;
    if (frame.dlc > 8) return false;
    int8_t slot = -1;
    for (uint8_t attempt = 0; attempt < 4 && slot < 0; ++attempt) {
      for (uint8_t n = 0; n < 3; ++n) {
        if ((readReg((uint8_t)(MCP_TXB0CTRL + n * 0x10)) & 0x08) == 0) {
          slot = (int8_t)n;
          break;
        }
      }
      if (slot < 0) delayMicroseconds(150);
    }
    if (slot < 0) return false;
    loadTxBuffer((uint8_t)slot, frame);
    return true;
  }

  bool txBusy() {
    for (uint8_t n = 0; n < 3; ++n)
      if (readReg((uint8_t)(MCP_TXB0CTRL + n * 0x10)) & 0x08) return true;
    return false;
  }

  uint8_t tec() { return readReg(MCP_TEC); }
  uint8_t rec() { return readReg(MCP_REC); }
  uint8_t eflg() { return readReg(MCP_EFLG); }
  // EFLG bit5 = TXBO (bus-off), bit6 = TXEP, bit7 = RXEP.
  bool busOff() { return (eflg() & 0x20) != 0; }
  bool errorPassive() { return (eflg() & 0x60) != 0; }
  uint8_t opMode() { return (uint8_t)(readReg(MCP_CANSTAT) & 0xE0); }

  // Drop every queued TX request without touching an in-flight frame slot.
  // TXBnCTRL.TXREQ (bit3) is the abort bit in this chip: clearing it while the
  // buffer is still pending cancels that transmission.
  void abortPendingTx() {
    if (!installed_) return;
    for (uint8_t n = 0; n < 3; ++n) {
      const uint8_t ctrl = (uint8_t)(MCP_TXB0CTRL + n * 0x10);
      if (readReg(ctrl) & 0x08) bitModify(ctrl, 0x08, 0x00);
    }
  }

  // Bus-off recovery. The MCP2515 leaves bus-off by itself after 128 x 11
  // recessive bits, but the latched EFLG/INTF flags need an explicit mode
  // round-trip, otherwise the diagnostics keep reporting an old bus-off.
  bool recover() {
    if (!installed_) return false;
    if (!setMode(MCP_MODE_CONFIG, 60)) return false;
    writeReg(MCP_EFLG, 0x00);
    writeReg(MCP_CANINTF, 0x00);
    return setMode(listenOnly_ ? MCP_MODE_LISTEN : MCP_MODE_NORMAL, 60);
  }

  // Full re-initialisation after a wiring fault or a controller lock-up.
  bool reinstall(bool listenOnly) {
    listenOnly_ = listenOnly;
    end();
    delay(2);
    mcpReset();
    delay(3);
    if (!setMode(MCP_MODE_CONFIG, 60)) return false;
    writeReg(MCP_CNF1, (uint8_t)cnf1_);
    writeReg(MCP_CNF2, (uint8_t)cnf2_);
    writeReg(MCP_CNF3, (uint8_t)cnf3_);
    for (uint8_t i = 0; i < 4; ++i) {
      writeReg((uint8_t)(MCP_RXM0SIDH + i), 0x00);
      writeReg((uint8_t)(MCP_RXM1SIDH + i), 0x00);
    }
    bitModify(0x60, 0x64, 0x04);
    writeReg(MCP_CANINTE, 0x00);
    writeReg(MCP_CANINTF, 0x00);
    if (!setMode(listenOnly_ ? MCP_MODE_LISTEN : MCP_MODE_NORMAL, 60)) return false;
    installed_ = true;
    resetRing();
    return true;
  }

  uint8_t readCanCtrl() { return readReg(MCP_CANCTRL); }
  uint8_t readCanStat() { return readReg(MCP_CANSTAT); }

  bool readConfigRegisters(uint8_t *cnf1, uint8_t *cnf2, uint8_t *cnf3) {
    if (!cnf1 || !cnf2 || !cnf3) return false;
    *cnf1 = readReg(MCP_CNF1);
    *cnf2 = readReg(MCP_CNF2);
    *cnf3 = readReg(MCP_CNF3);
    // A floating MISO reads back 0xFF everywhere; the CNF values this driver
    // programs are never all-ones, so this catches a dead SPI link.
    return !(*cnf1 == 0xFF && *cnf2 == 0xFF && *cnf3 == 0xFF);
  }

  // Loopback (not listen-only) transmit: the controller feeds its own frame
  // back into RXB0/RXB1, proving SPI write, TX buffer load, arbitration and
  // RX buffer parsing without needing another CAN node.
  bool loopbackTransmitVerify(Mcp2515LoopbackResult *o) {
    if (!installed_ || !o) return false;
    o->stage = "enter loopback";
    if (!setMode(MCP_MODE_LOOPBACK, 60)) { o->canstat = readReg(MCP_CANSTAT); leaveLoopback(); return false; }
    o->canctrl = readReg(MCP_CANCTRL);
    o->canstat = readReg(MCP_CANSTAT);
    flushRxBuffers();

    Mcp2515Frame tx;
    tx.id = 0x321;
    tx.ext = false;
    tx.rtr = false;
    tx.dlc = 8;
    for (uint8_t i = 0; i < 8; ++i) tx.data[i] = (uint8_t)(0xA0 + i);
    o->txId = tx.id;
    o->txDlc = tx.dlc;
    memcpy(o->txData, tx.data, 8);

    o->stage = "tx buffer unavailable";
    if (!transmit(tx)) {
      o->txb0ctrl = readReg(MCP_TXB0CTRL);
      leaveLoopback();
      return false;
    }
    o->txb0ctrl = readReg(MCP_TXB0CTRL);
    o->stage = "waiting for loopback frame";

    Mcp2515Frame rx;
    bool got = false;
    const uint32_t start = millis();
    while ((uint32_t)(millis() - start) < 60u) {
      ++o->pollRounds;
      o->status = readStatusCommand();
      poll();
      if (pop(&rx)) { got = true; break; }
      delayMicroseconds(300);
    }
    o->canintf = readReg(MCP_CANINTF);
    o->eflg = readReg(MCP_EFLG);
    o->txb0ctrl = readReg(MCP_TXB0CTRL);
    leaveLoopback();
    if (!got) { o->stage = "no frame received"; return false; }

    o->rxId = rx.id;
    o->rxDlc = rx.dlc;
    o->rxExt = rx.ext;
    memcpy(o->rxData, rx.data, 8);

    if (rx.ext || rx.id != tx.id || rx.dlc != 8) { o->stage = "header mismatch"; return false; }
    for (uint8_t i = 0; i < 8; ++i)
      if (rx.data[i] != tx.data[i]) { o->stage = "payload mismatch"; return false; }
    o->stage = "ok";
    return true;
  }

 private:
  void flushRxBuffers() {
    bitModify(MCP_CANINTF, 0x03, 0x00);
    // Reading both buffers releases them.
    Mcp2515Frame scratch;
    for (uint8_t i = 0; i < 2; ++i) {
      uint8_t status = readStatusCommand();
      if ((status & 0x01) || (status & 0x40)) readRxBuffer(0, &scratch);
      else if ((status & 0x02) || (status & 0x80)) readRxBuffer(1, &scratch);
      else break;
    }
    resetRing();
  }

  void leaveLoopback() {
    setMode(listenOnly_ ? MCP_MODE_LISTEN : MCP_MODE_NORMAL, 60);
  }

  bool ensureMutex() { return mcp2515SpiMutex() != nullptr; }

  void select() {
    xSemaphoreTake(mcp2515SpiMutex(), portMAX_DELAY);
    bus_->beginTransaction(SPISettings(spiHz_, MSBFIRST, SPI_MODE0));
    digitalWrite(cs_, LOW);
  }
  void deselect() {
    digitalWrite(cs_, HIGH);
    bus_->endTransaction();
    xSemaphoreGive(mcp2515SpiMutex());
  }

  void mcpReset() {
    select();
    bus_->transfer(MCP_CMD_RESET);
    deselect();
  }

  uint8_t readReg(uint8_t reg) {
    select();
    bus_->transfer(MCP_CMD_READ);
    bus_->transfer(reg);
    const uint8_t v = bus_->transfer(0x00);
    deselect();
    return v;
  }

  void writeReg(uint8_t reg, uint8_t value) {
    select();
    bus_->transfer(MCP_CMD_WRITE);
    bus_->transfer(reg);
    bus_->transfer(value);
    deselect();
  }

  void bitModify(uint8_t reg, uint8_t mask, uint8_t value) {
    select();
    bus_->transfer(MCP_CMD_BITMOD);
    bus_->transfer(reg);
    bus_->transfer(mask);
    bus_->transfer(value);
    deselect();
  }

  uint8_t readStatusCommand() {
    select();
    bus_->transfer(MCP_CMD_READ_STATUS);
    const uint8_t s = bus_->transfer(0x00);
    deselect();
    return s;
  }

  bool setMode(uint8_t mode, uint16_t timeoutMs) {
    bitModify(MCP_CANCTRL, 0xE0, mode);
    const uint32_t start = millis();
    while ((uint32_t)(millis() - start) <= timeoutMs) {
      if ((readReg(MCP_CANSTAT) & 0xE0) == mode) return true;
      delayMicroseconds(200);
    }
    return false;
  }

  // RX buffer layout: SIDH, SIDL, EID8, EID0, DLC, D0..D7 (13 bytes).
  void readRxBuffer(uint8_t which, Mcp2515Frame *out) {
    uint8_t raw[13];
    select();
    bus_->transfer(which == 0 ? MCP_CMD_READ_RX0 : MCP_CMD_READ_RX1);
    for (uint8_t i = 0; i < 13; ++i) raw[i] = bus_->transfer(0x00);
    deselect();

    const uint32_t sid = ((uint32_t)raw[0] << 3) | ((uint32_t)raw[1] >> 5);
    const bool ext = (raw[1] & 0x08) != 0;
    const bool rtr = (raw[1] & 0x10) != 0;
    uint32_t id = sid;
    if (ext) {
      id = (sid << 21) | ((uint32_t)(raw[1] & 0x03) << 16) |
           ((uint32_t)raw[2] << 8) | (uint32_t)raw[3];
      id &= 0x1FFFFFFFUL;
    } else {
      id &= 0x7FFUL;
    }
    out->id = id;
    out->ext = ext;
    out->rtr = rtr;
    uint8_t dlc = (uint8_t)(raw[4] & 0x0F);
    if (dlc > 8) dlc = 8;
    out->dlc = rtr ? 0 : dlc;
    memset(out->data, 0, sizeof(out->data));
    if (!rtr) memcpy(out->data, &raw[5], dlc);

    bitModify(MCP_CANINTF, which == 0 ? 0x01 : 0x02, 0x00);
  }

  void loadTxBuffer(uint8_t n, const Mcp2515Frame &frame) {
    uint8_t raw[13] = {};
    if (frame.ext) {
      const uint32_t id = frame.id & 0x1FFFFFFFUL;
      raw[0] = (uint8_t)(id >> 21);
      raw[1] = (uint8_t)(((id >> 13) & 0xE0) | 0x08 |
                         (frame.rtr ? 0x10 : 0x00) | ((id >> 16) & 0x03));
      raw[2] = (uint8_t)((id >> 8) & 0xFF);
      raw[3] = (uint8_t)(id & 0xFF);
    } else {
      const uint32_t id = frame.id & 0x7FFUL;
      raw[0] = (uint8_t)(id >> 3);
      raw[1] = (uint8_t)((id & 0x07) << 5) | (frame.rtr ? 0x10 : 0x00);
    }
    raw[4] = (uint8_t)(frame.dlc & 0x0F);
    memcpy(&raw[5], frame.data, frame.dlc);

    // LOAD TX BUFFER is a fixed 13-byte instruction, so the RTS byte must be a
    // separate CS frame. Appending RTS inside the same frame makes the chip
    // discard it: the buffer is loaded but TXREQ is never raised.
    select();
    bus_->transfer(n == 0 ? MCP_CMD_LOAD_TX0 : n == 1 ? MCP_CMD_LOAD_TX1 : MCP_CMD_LOAD_TX2);
    for (uint8_t i = 0; i < 13; ++i) bus_->transfer(raw[i]);
    deselect();

    select();
    bus_->transfer(n == 0 ? MCP_CMD_RTS_TX0 : n == 1 ? MCP_CMD_RTS_TX1 : MCP_CMD_RTS_TX2);
    deselect();
  }

  void push(const Mcp2515Frame &frame) {
    portENTER_CRITICAL(&ringMux_);
    if (rxCount_ >= MCP2515_RX_CAPACITY) {
      // Vehicle decoders care about freshness, so drop the oldest frame.
      rxTail_ = (uint16_t)((rxTail_ + 1) % MCP2515_RX_CAPACITY);
      --rxCount_;
      ++rxDropped_;
    }
    ring_[rxHead_] = frame;
    rxHead_ = (uint16_t)((rxHead_ + 1) % MCP2515_RX_CAPACITY);
    ++rxCount_;
    portEXIT_CRITICAL(&ringMux_);
  }

  void resetRing() {
    portENTER_CRITICAL(&ringMux_);
    rxHead_ = rxTail_ = 0;
    rxCount_ = 0;
    rxDropped_ = 0;
    portEXIT_CRITICAL(&ringMux_);
  }

  // Brute-force CNF1..CNF3 for the requested bitrate at this crystal.
  // Bit time = 2 * (BRP+1) * (1 + PRSEG+1 + PS1+1 + PS2+1) / Fosc.
  bool calcTiming(uint32_t oscHz, uint32_t targetBitrate, uint32_t *outBitrate) {
    if (!oscHz || !targetBitrate) return false;
    const uint64_t tolerance = (uint64_t)targetBitrate / 40u;  // 2.5 %
    uint64_t bestError = ~0ull;
    int bestSamplePointError = 0x7FFFFFFF;
    uint32_t bestBrp = 0, bestProp = 0, bestPs1 = 0, bestPs2 = 0;

    for (uint32_t brp = 0; brp < 64; ++brp) {
      for (uint32_t prop = 0; prop < 8; ++prop) {
        for (uint32_t ps1 = 0; ps1 < 8; ++ps1) {
          for (uint32_t ps2 = 1; ps2 < 8; ++ps2) {
            const uint32_t quanta = 1u + (prop + 1u) + (ps1 + 1u) + (ps2 + 1u);
            const uint64_t denominator = 2ull * (uint64_t)(brp + 1u) * quanta;
            const uint64_t bitrate = (uint64_t)oscHz / denominator;
            const uint64_t error =
                bitrate > targetBitrate ? bitrate - targetBitrate : targetBitrate - bitrate;
            if (error > tolerance) continue;
            const int samplePoint = (int)((1000ull * (1u + (prop + 1u) + (ps1 + 1u))) / quanta);
            int spError = samplePoint - 875;
            if (spError < 0) spError = -spError;
            if (error < bestError || (error == bestError && spError < bestSamplePointError)) {
              bestError = error;
              bestSamplePointError = spError;
              bestBrp = brp; bestProp = prop; bestPs1 = ps1; bestPs2 = ps2;
            }
          }
        }
      }
    }
    if (bestError == ~0ull) return false;
    // SJW = 1 TQ (maximum allowed by PS2 >= 2 TQ).
    cnf1_ = (uint8_t)(bestBrp & 0x3F);
    cnf2_ = (uint8_t)(0x80u | ((bestPs1 & 0x07) << 3) | (bestProp & 0x07));
    cnf3_ = (uint8_t)(bestPs2 & 0x07);
    if (outBitrate) *outBitrate = targetBitrate;
    return true;
  }

  uint8_t cs_ = 0xFF;
  uint8_t intPin_ = 0xFF;
  SPIClass *bus_ = nullptr;
  uint32_t spiHz_ = 8000000UL;
  bool listenOnly_ = false;
  bool installed_ = false;
  uint32_t bitrate_ = 500000UL;
  uint8_t cnf1_ = 0, cnf2_ = 0, cnf3_ = 0;

  Mcp2515Frame ring_[MCP2515_RX_CAPACITY];
  volatile uint16_t rxHead_ = 0;
  volatile uint16_t rxTail_ = 0;
  volatile uint16_t rxCount_ = 0;
  volatile uint32_t rxDropped_ = 0;
  portMUX_TYPE ringMux_ = portMUX_INITIALIZER_UNLOCKED;
};
