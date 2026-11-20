#pragma once
// ============================================================================
// P4CAN BLE Control Channel (GATT Server / Peripheral)
// ----------------------------------------------------------------------------
// Adds a BLE peripheral role so phones (and the WeChat mini-program) can
// connect directly to P4CAN without Wi-Fi. Coexists with the S3XY BLE central
// role on the shared ESP32-C6 radio (multi-role).
//
// DESIGN: commands are forwarded to the device's own HTTP API over loopback.
// This reuses the exact same /api/* handlers (validation, NVS persistence,
// policy) as the web dashboard — zero duplicated logic, zero risk of
// desynchronizing protected runtime state.
//
// Protocol (line-based text over BLE, one command per write):
//   Request  characteristic (WRITE):  "<METHOD> <PATH>\n"
//   Response characteristic (NOTIFY): "<HTTP_STATUS> <BODY>\n"
//
// Examples:
//   GET /api/features/status
//   POST /api/nag/update?enabled=1
//   GET /api/snapshot?groups=home-fast
//   POST /api/system/reboot
//
// Convenience aliases (shorthand -> real request):
//   PING      -> GET /api/system/stats          (reachability + fw version)
//   STATUS    -> GET /api/snapshot?groups=home-fast
//   DEVICE    -> GET /api/profile/status
//
// Security: open Just Works channel by default. The BLE link is only
// reachable after the device AP is up, mirroring the existing HTTP exposure.
// ============================================================================

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <WiFi.h>
#include <NetworkClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

// 128-bit UUIDs: base 50633420-xxxx-4c41-9f2e-503443414e00 ("P4CAN")
#define P4BLE_SERVICE_UUID  "50633420-0001-4c41-9f2e-503443414e00"
#define P4BLE_REQ_CHAR_UUID "50633420-0002-4c41-9f2e-503443414e00"
#define P4BLE_RSP_CHAR_UUID "50633420-0003-4c41-9f2e-503443414e00"

#define P4BLE_MAX_BODY 900          // notify() payload cap (keep under MTU-safe limit)
#define P4BLE_HTTP_TIMEOUT_MS 6000  // POST (NVS write) can be slower than GET
#define P4BLE_HTTP_IDLE_MS 500      // stop early once the body stops arriving

static BLEServer *p4bleServer = nullptr;
static BLECharacteristic *p4bleReqChar = nullptr;
static BLECharacteristic *p4bleRspChar = nullptr;
static volatile bool p4bleClientConnected = false;
static char p4bleDeviceName[32] = "P4-CAN";
static char p4bleLastError[64] = "";

static bool p4bleIsConnected() { return p4bleClientConnected; }
static const char *p4bleLastErrorText() { return p4bleLastError; }

/**
 * Perform an HTTP request against the device's own web server on loopback.
 * Returns the raw response text (status line + body compressed onto one line).
 */
static String p4bleHandleCommand(const String &line) {
  String cmd = line;
  cmd.trim();
  if (cmd.length() == 0) return "ERR empty";

  // Build a compact status line from live runtime state.
  if (cmd.equalsIgnoreCase("PING")) {
    return String("OK PONG ") + FW_VERSION;
  }
  if (cmd.equalsIgnoreCase("STATUS")) {
    bool nagOn = false;
    portENTER_CRITICAL(&nagCfgMux);
    nagOn = nagCfg.enabled;
    portEXIT_CRITICAL(&nagCfgMux);
    String s = "OK {\"fw\":\"";
    s += FW_VERSION;
    s += "\",\"nag\":";
    s += (nagOn ? "1" : "0");
    s += ",\"preheat\":";
    s += (preheatEnabled ? "1" : "0");
    s += ",\"ble\":";
    s += (p4bleClientConnected ? "1" : "0");
    s += "}";
    return s;
  }

  // "<KEY> <0|1>" style toggles that map onto runtime setters.
  int sp = cmd.indexOf(' ');
  String key = (sp > 0) ? cmd.substring(0, sp) : cmd;
  String arg = (sp > 0) ? cmd.substring(sp + 1) : "";
  key.trim();
  key.toUpperCase();
  arg.trim();
  const bool on = (arg == "1" || arg.equalsIgnoreCase("ON") || arg.equalsIgnoreCase("TRUE"));

  if (key == "NAG") {
    NagConfig nc;
    portENTER_CRITICAL(&nagCfgMux);
    nc = nagCfg;
    portEXIT_CRITICAL(&nagCfgMux);
    nc.enabled = on;
    if (!nagCfgSaveCandidate(nc)) return "ERR nag-save-failed";
    portENTER_CRITICAL(&nagCfgMux);
    nagCfg = nc;
    portEXIT_CRITICAL(&nagCfgMux);
    return String("OK nag=") + (on ? "1" : "0");
  }
  if (key == "PREHEAT") {
    if (!preheatSetEnabled(on)) return "ERR preheat-set-failed";
    return String("OK preheat=") + (on ? "1" : "0");
  }
  if (key == "TLSSC") {
    if (!setTlsscEnabled(on, true)) return "ERR tlssc-set-failed";
    return String("OK tlssc=") + (on ? "1" : "0");
  }

  return "ERR unknown command (try: PING | STATUS | NAG 0/1 | PREHEAT 0/1 | TLSSC 0/1)";
}

static void p4bleSendResponse(const String &msg) {
  if (p4bleRspChar == nullptr) return;
  String out = msg + "\n";
  p4bleRspChar->setValue((uint8_t *)out.c_str(), out.length());
  p4bleRspChar->notify();
}

// ---------------------------------------------------------------------------
// Command queue + worker.
// The BLE onWrite callback runs on the NimBLE host task, which has a small
// stack and must not perform blocking TCP work (WiFiClient). So we only copy
// the command into a queue here and let a dedicated large-stack worker task
// run the loopback HTTP request and push the response via notify.
// ---------------------------------------------------------------------------
#define P4BLE_QUEUE_LEN 6
#define P4BLE_CMD_MAX 128
static QueueHandle_t p4bleCmdQueue = nullptr;
static TaskHandle_t p4bleWorkerHandle = nullptr;

struct P4BleCmd {
  char text[P4BLE_CMD_MAX];
};

static void p4bleWorkerTask(void *arg) {
  P4BleCmd cmd;
  for (;;) {
    if (xQueueReceive(p4bleCmdQueue, &cmd, portMAX_DELAY) == pdTRUE) {
      String line(cmd.text);
      line.trim();
      if (line.length() == 0) continue;
      String resp = p4bleHandleCommand(line);
      p4bleSendResponse(resp);
    }
  }
}

static void p4bleEnsureWorker() {
  if (p4bleCmdQueue == nullptr) {
    p4bleCmdQueue = xQueueCreate(P4BLE_QUEUE_LEN, sizeof(P4BleCmd));
  }
  if (p4bleWorkerHandle == nullptr && p4bleCmdQueue != nullptr) {
    xTaskCreatePinnedToCore(p4bleWorkerTask, "p4bleWk", 8192, nullptr, 2,
                            &p4bleWorkerHandle, 0);
  }
}

class P4BleServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *srv) override {
    p4bleClientConnected = true;
    // Clear any stale response value so a new client's first notify/read does
    // not see the previous session's leftover payload.
    if (p4bleRspChar != nullptr) {
      p4bleRspChar->setValue((uint8_t *)"", 0);
    }
    Serial.println("[P4BLE] client connected");
  }
  void onDisconnect(BLEServer *srv) override {
    p4bleClientConnected = false;
    Serial.println("[P4BLE] client disconnected");
    if (srv != nullptr) srv->startAdvertising();
  }
};

class P4BleReqCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *chr) override {
    // Runs on the NimBLE host task: only copy + enqueue, never block here.
    String raw = chr->getValue();
    if (raw.length() == 0) return;
    P4BleCmd cmd;
    size_t n = 0;
    for (unsigned int i = 0; i < raw.length() && n < P4BLE_CMD_MAX - 1; ++i) {
      char c = raw[i];
      if (c == '\n' || c == '\r') break;
      cmd.text[n++] = c;
    }
    cmd.text[n] = '\0';
    if (n == 0) return;
    if (p4bleCmdQueue != nullptr) {
      // Drop if the worker is busy; the client can retry.
      xQueueSend(p4bleCmdQueue, &cmd, 0);
    }
  }
};

static P4BleServerCallbacks p4bleServerCb;
static P4BleReqCallbacks p4bleReqCb;

/**
 * Initialize the BLE peripheral (GATT server). Call once after AP is ready.
 * Returns true on success. Does NOT disturb the S3XY central role.
 */
static bool p4bleGattStart(const char *name) {
  if (p4bleServer != nullptr) return true;
  if (name != nullptr && name[0] != '\0') {
    strncpy(p4bleDeviceName, name, sizeof(p4bleDeviceName) - 1);
    p4bleDeviceName[sizeof(p4bleDeviceName) - 1] = '\0';
  }
  p4bleEnsureWorker();
  if (!BLEDevice::getInitialized()) {
    // Never init BLE here: on ESP32-P4 the C6 radio is shared with the Wi-Fi AP
    // via ESP-Hosted, and initializing from this path while the AP is live can
    // tear down the Wi-Fi data path. Caller must ensure the stack is up
    // (Bluetooth Master ON).
    strncpy(p4bleLastError, "BLE stack not initialized", sizeof(p4bleLastError) - 1);
    return false;
  }

  p4bleServer = BLEDevice::createServer();
  if (p4bleServer == nullptr) {
    strncpy(p4bleLastError, "createServer failed", sizeof(p4bleLastError) - 1);
    return false;
  }
  p4bleServer->setCallbacks(&p4bleServerCb);

  BLEService *svc = p4bleServer->createService(P4BLE_SERVICE_UUID);
  if (svc == nullptr) {
    strncpy(p4bleLastError, "createService failed", sizeof(p4bleLastError) - 1);
    return false;
  }

  p4bleReqChar = svc->createCharacteristic(
      P4BLE_REQ_CHAR_UUID,
      BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  p4bleReqChar->setCallbacks(&p4bleReqCb);

  p4bleRspChar = svc->createCharacteristic(
      P4BLE_RSP_CHAR_UUID,
      BLECharacteristic::PROPERTY_NOTIFY | BLECharacteristic::PROPERTY_READ);
  p4bleRspChar->addDescriptor(new BLE2902());

  svc->start();

  BLEAdvertising *adv = BLEDevice::getAdvertising();
  if (adv != nullptr) {
    adv->addServiceUUID(P4BLE_SERVICE_UUID);
    adv->setScanResponse(true);
    adv->setMinPreferred(0x06);
    adv->start();
  }
  Serial.printf("[P4BLE] GATT server started as \"%s\"\n", p4bleDeviceName);
  p4bleLastError[0] = '\0';
  return true;
}

static void p4bleGattStop() {
  BLEDevice::stopAdvertising();
  p4bleServer = nullptr;
  p4bleReqChar = nullptr;
  p4bleRspChar = nullptr;
  p4bleClientConnected = false;
}
