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
#include "license_activation.h"

// 128-bit UUIDs: base 50633420-xxxx-4c41-9f2e-503443414e00 ("P4CAN")
#define P4BLE_SERVICE_UUID  "50633420-0001-4c41-9f2e-503443414e00"
#define P4BLE_REQ_CHAR_UUID "50633420-0002-4c41-9f2e-503443414e00"
#define P4BLE_RSP_CHAR_UUID "50633420-0003-4c41-9f2e-503443414e00"

#define P4BLE_MAX_BODY 16384         // full-body cap before …TRUNC (paged to client)
#define P4BLE_HTTP_TIMEOUT_MS 6000
#define P4BLE_HTTP_IDLE_MS 500

static BLEServer *p4bleServer = nullptr;
static BLECharacteristic *p4bleReqChar = nullptr;
static BLECharacteristic *p4bleRspChar = nullptr;
static volatile bool p4bleClientConnected = false;
static volatile bool p4bleNeedRestartAdv = false;  // deferred adv restart after disconnect
static volatile int p4bleAdvRetryLeft = 30;  // long window: stack teardown can outlast a few retries
static volatile uint32_t p4bleLastActivityMs = 0;  // last GATT activity on this link
static uint16_t p4bleConnId = 0xFFFF;   // peer connection id for MTU lookup
// Cross-onWrite line buffer: clients write commands in 20-byte fragments.
// A client that connects then dies (e.g. the mini program fails during notify
// subscription) leaves the single connection slot occupied forever, so the
// device stops advertising and becomes invisible. Drop such idle links.
#define P4BLE_IDLE_DISCONNECT_MS 45000


// ---------------------------------------------------------------------------
// In-memory BLE event log: serial monitoring is unreliable in the field, so
// diagnostics are also buffered and exposed over /api/ble/log (Wi-Fi).
// ---------------------------------------------------------------------------
#define P4BLE_LOG_CAP 8192
static char p4bleLogBuf[P4BLE_LOG_CAP];
static int p4bleLogLen = 0;


static const char* p4bleGetLog() { return p4bleLogBuf; }
static int p4bleGetLogLen() { return p4bleLogLen; }

static portMUX_TYPE p4bleLogMux = portMUX_INITIALIZER_UNLOCKED;

static void p4bleLog(const char *fmt, ...) {
  char line[200];
  va_list args;
  va_start(args, fmt);
  vsnprintf(line, sizeof(line), fmt, args);
  va_end(args);
  Serial.println(line);
  portENTER_CRITICAL(&p4bleLogMux);
  int len = (int)strlen(line);
  if (p4bleLogLen + len + 2 > P4BLE_LOG_CAP) {
    int cut = p4bleLogLen / 2;
    memmove(p4bleLogBuf, p4bleLogBuf + cut, p4bleLogLen - cut);
    p4bleLogLen -= cut;
  }
  memcpy(p4bleLogBuf + p4bleLogLen, line, len);
  p4bleLogLen += len;
  p4bleLogBuf[p4bleLogLen++] = '\n';
  p4bleLogBuf[p4bleLogLen] = 0;
  portEXIT_CRITICAL(&p4bleLogMux);
}

// ---------------------------------------------------------------------------
// Diagnostic GAP observer: subscription (CCCD) writes, MTU, notify delivery.
// Needed to see what WeChat clients (iOS/Android) actually do on the wire.
// ---------------------------------------------------------------------------
static ble_gap_event_listener p4bleDiagListener;
static bool p4bleDiagReady = false;

static int p4bleDiagObserve(ble_gap_event *event, void *arg) {
  (void)arg;
  switch (event->type) {
    case BLE_GAP_EVENT_SUBSCRIBE:
      p4bleLog("SUBSCRIBE conn=%d attr=%d cur_notify=%d cur_ind=%d",
                    event->subscribe.conn_handle, event->subscribe.attr_handle,
                    event->subscribe.cur_notify, event->subscribe.cur_indicate);
      break;
    case BLE_GAP_EVENT_MTU:
      p4bleLog("MTU conn=%d value=%d",
                    event->mtu.conn_handle, event->mtu.value);
      break;
    case BLE_GAP_EVENT_CONNECT: {
      ble_gap_conn_desc d;
      uint8_t role = (ble_gap_conn_find(event->connect.conn_handle, &d) == 0)
                         ? d.role : 0xFF;
      p4bleLog("GAP connect conn=%d role=%d status=%d",
                    event->connect.conn_handle, role, event->connect.status);
      break;
    }
    case BLE_GAP_EVENT_DISCONNECT:
      p4bleLog("GAP disconnect reason=0x%02x",
                    event->disconnect.reason);
      break;
    case BLE_GAP_EVENT_NOTIFY_TX:
      p4bleLog("notify_tx conn=%d attr=%d status=%d",
               event->notify_tx.conn_handle, event->notify_tx.attr_handle,
               event->notify_tx.status);
      break;
    case BLE_GAP_EVENT_CONN_UPDATE:
      p4bleLog("conn_update conn=%d status=%d",
               event->conn_update.conn_handle, event->conn_update.status);
      break;
    case BLE_GAP_EVENT_CONN_UPDATE_REQ:
      p4bleLog("conn_update_req conn=%d", event->conn_update_req.conn_handle);
      break;
    case BLE_GAP_EVENT_PHY_UPDATE_COMPLETE:
      p4bleLog("phy_update conn=%d status=%d",
               event->phy_updated.conn_handle, event->phy_updated.status);
      break;
    default:
      break;
  }
  return 0;
}
static char p4bleDeviceName[32] = "P4-CAN";
static char p4bleLastError[64] = "";

static bool p4bleIsConnected() { return p4bleClientConnected; }
static const char *p4bleLastErrorText() { return p4bleLastError; }

/**
 * Perform an HTTP request against the device's own web server on loopback.
 * Returns the raw response text (status line + body compressed onto one line).
 */
// ---------------------------------------------------------------------------
// Generic dispatch: BLE can execute ANY web /api handler by path.
// This is what makes the BLE channel behave like Wi-Fi: same handler, same
// validation, same NVS persistence, same response JSON.
// ---------------------------------------------------------------------------
#define P4BLE_METHOD_GET  0
#define P4BLE_METHOD_POST 1

struct P4BleRoute {
  const char *path;
  uint8_t method;
  void (*fn)();
};

static const P4BleRoute P4BLE_ROUTES[] = {
  // ---- Full-feature additions (2026-11-20): pages that were blank over BLE
  // because their endpoints were missing from this table. Large *.csv exports
  // stay Wi-Fi-only on purpose (multi-MB responses would take minutes).
  { "das/stats", P4BLE_METHOD_GET, httpDasTelemetryStats },
  { "lab/driver-window/stats", P4BLE_METHOD_GET, httpDriverWindowLabStats },
  { "lab/driver-window/open", P4BLE_METHOD_POST, httpDriverWindowLabOpen },
  { "lab/summon-heartbeat/stats", P4BLE_METHOD_GET, httpSummonHeartbeatOverrideStats },
  { "lab/summon-heartbeat/update", P4BLE_METHOD_POST, httpSummonHeartbeatOverrideUpdate },
  { "ota/status", P4BLE_METHOD_GET, httpOtaStatus },
  { "r79/timing/status", P4BLE_METHOD_GET, httpP4R79TimingStatus },
  { "r79/timing/start", P4BLE_METHOD_POST, httpP4R79TimingStart },
  { "r79/timing/stop", P4BLE_METHOD_POST, httpP4R79TimingStop },
  { "researchcapture/config", P4BLE_METHOD_POST, httpResearchCaptureConfig },
  { "researchcapture/labels", P4BLE_METHOD_POST, httpResearchCaptureLabels },
  { "researchcapture/mode", P4BLE_METHOD_POST, httpResearchCaptureMode },
  { "researchcapture/reset", P4BLE_METHOD_POST, httpResearchCaptureReset },
  { "researchcapture/start", P4BLE_METHOD_POST, httpResearchCaptureStart },
  { "s3xy/scan", P4BLE_METHOD_POST, httpS3xyScan },
  { "s3xy/pair", P4BLE_METHOD_POST, httpS3xyPair },
  { "s3xy/clear", P4BLE_METHOD_POST, httpS3xyClear },
  { "s3xy/reset-all", P4BLE_METHOD_POST, httpS3xyResetAllBluetooth },
  { "s3xy/device/connect", P4BLE_METHOD_POST, httpS3xyDeviceConnect },
  { "s3xy/device/disconnect", P4BLE_METHOD_POST, httpS3xyDeviceDisconnect },
  { "s3xy/device/forget", P4BLE_METHOD_POST, httpS3xyDeviceForget },
  { "s3xy/device/handshake", P4BLE_METHOD_POST, httpS3xyDeviceHandshake },
  { "s3xy/device/rename", P4BLE_METHOD_POST, httpS3xyDeviceRename },
  { "s3xy/device/auto", P4BLE_METHOD_POST, httpS3xyDeviceAuto },
  { "s3xy/device/action", P4BLE_METHOD_POST, httpS3xyDeviceAction },
  { "system/can-errors.json", P4BLE_METHOD_GET, httpCanErrorsJson },
  { "system/factory-reset", P4BLE_METHOD_POST, httpFactoryReset },
  { "system/reset-nvs-keep-ble", P4BLE_METHOD_POST, httpResetNvsPreserveS3xyBle },
  { "wifi/status", P4BLE_METHOD_GET, httpWifiStatus },
  { "wifi/apply", P4BLE_METHOD_POST, httpWifiApply },
  { "profile/status", P4BLE_METHOD_GET, httpProfileStatus },
  { "profile/select", P4BLE_METHOD_POST, httpProfileSelect },
  { "license/status", P4BLE_METHOD_GET, httpLicenseStatus },
  { "license/activate", P4BLE_METHOD_POST, httpLicenseActivate },
  { "license/deactivate", P4BLE_METHOD_POST, httpLicenseDeactivate },
  { "system/stats", P4BLE_METHOD_GET, httpSystemStats },
  { "system/reboot", P4BLE_METHOD_POST, httpRebootP4Can },
  { "system/reset-stats", P4BLE_METHOD_POST, httpResetRuntimeStats },
  { "system/reinit-can", P4BLE_METHOD_POST, httpCanHardReinit },
  { "system/reset-settings", P4BLE_METHOD_POST, httpResetFirmwareSettings },
  { "system/can-gpio", P4BLE_METHOD_GET, httpCanGpioStatus },
  { "park/stats", P4BLE_METHOD_GET, httpParkRxStats },
  { "park/control", P4BLE_METHOD_GET, httpParkControl },
  { "park/control", P4BLE_METHOD_POST, httpParkControlUpdate },
  { "park/summon", P4BLE_METHOD_POST, httpParkSummonAction },
  { "park/uds", P4BLE_METHOD_POST, httpParkUds },
  { "wifi/recover", P4BLE_METHOD_POST, httpWifiRecover },
  { "system/can-gpio", P4BLE_METHOD_POST, httpCanGpioSet },
  { "features/status", P4BLE_METHOD_GET, httpFeatureStatus },
  { "features/lab", P4BLE_METHOD_POST, httpFeatureLab },
  { "features/preheat", P4BLE_METHOD_POST, httpFeaturePreheat },
  { "features/door-cancel", P4BLE_METHOD_POST, httpFeatureDoorCancel },
  { "features/ap-drive-profile", P4BLE_METHOD_POST, httpFeatureApDriveProfile },
  { "features/s3xy", P4BLE_METHOD_POST, httpFeatureS3xy },
  { "nag/config", P4BLE_METHOD_GET, httpNagConfig },
  { "nag/stats", P4BLE_METHOD_GET, httpNagStats },
  { "nag/update", P4BLE_METHOD_POST, httpNagUpdate },
  { "nag/mode", P4BLE_METHOD_POST, httpNagSetMode },
  { "nag/reset", P4BLE_METHOD_POST, httpNagReset },
  { "nag/h-variant", P4BLE_METHOD_POST, httpNagSetHumanVariant },
  { "nag/h-profile/stats", P4BLE_METHOD_GET, httpNagHumanProfileStats },
  { "nag/h-profile/update", P4BLE_METHOD_POST, httpNagHumanProfileUpdate },
  { "nag/h-profile/reset", P4BLE_METHOD_POST, httpNagHumanProfileReset },
  { "preheat/stats", P4BLE_METHOD_GET, httpPreheatStats },
  { "preheat/set", P4BLE_METHOD_POST, httpPreheatSet },
  { "fsd/stats", P4BLE_METHOD_GET, httpFsdSettingsStats },
  { "fsd/update", P4BLE_METHOD_POST, httpFsdSettingsUpdate },
  { "ulc/stats", P4BLE_METHOD_GET, httpUlcStats },
  { "ulc/update", P4BLE_METHOD_POST, httpUlcUpdate },
  { "label/auto-lane-change/stats", P4BLE_METHOD_GET, httpAutoLaneChangeLabStats },
  { "lab/auto-lane-change/stats", P4BLE_METHOD_GET, httpAutoLaneChangeLabStats },
  { "lab/auto-lane-change/update", P4BLE_METHOD_POST, httpAutoLaneChangeLabUpdate },
  { "vision-control/stats", P4BLE_METHOD_GET, httpVisionControlStats },
  { "vision-control/update", P4BLE_METHOD_POST, httpVisionControlUpdate },
  { "lab/vision-control/stats", P4BLE_METHOD_GET, httpVisionControlStats },
  { "lab/vision-control/update", P4BLE_METHOD_POST, httpVisionControlUpdate },
  { "country/stats", P4BLE_METHOD_GET, httpCountryOverrideStats },
  { "country/update", P4BLE_METHOD_POST, httpCountryOverrideUpdate },
  { "lab/country/stats", P4BLE_METHOD_GET, httpCountryOverrideStats },
  { "lab/country/update", P4BLE_METHOD_POST, httpCountryOverrideUpdate },
  { "continuous-ap/config", P4BLE_METHOD_GET, httpContinuousApControlConfig },
  { "continuous-ap/config", P4BLE_METHOD_POST, httpContinuousApControlUpdate },
  { "driver-monitoring/config", P4BLE_METHOD_GET, httpDriverMonitoringControlConfig },
  { "driver-monitoring/config", P4BLE_METHOD_POST, httpDriverMonitoringControlUpdate },
  { "isa-suppression/config", P4BLE_METHOD_GET, httpIsaSuppressionControlConfig },
  { "isa-suppression/config", P4BLE_METHOD_POST, httpIsaSuppressionControlUpdate },
  { "summon/stats", P4BLE_METHOD_GET, httpSummonStats },
  { "summon/tlssc-enable", P4BLE_METHOD_POST, httpSummonTlsscEnable },
  { "summon/tlssc-disable", P4BLE_METHOD_POST, httpSummonTlsscDisable },
  { "summon/tlssc-highway-gate", P4BLE_METHOD_POST, httpSummonTlsscHighwayGate },
  { "summon/tlssc-noa-block", P4BLE_METHOD_POST, httpSummonTlsscNoaBlock },
  { "blinkA/stats", P4BLE_METHOD_GET, httpBlinkAStats },
  { "blinkA/enable", P4BLE_METHOD_POST, httpBlinkAEnable },
  { "blinkA/disable", P4BLE_METHOD_POST, httpBlinkADisable },
  { "blinkA/delay", P4BLE_METHOD_POST, httpBlinkADelay },
  { "blinkA/timing", P4BLE_METHOD_POST, httpBlinkATiming },
  { "blinkA/tx-mode", P4BLE_METHOD_POST, httpBlinkATxMode },
  { "r79/stats", P4BLE_METHOD_GET, httpR79Stats },
  { "r79/update", P4BLE_METHOD_POST, httpR79Update },
  { "r79/ap-control/stats", P4BLE_METHOD_GET, httpR79ApControlStats },
  { "r79/ap-control/update", P4BLE_METHOD_POST, httpR79ApControlUpdate },
  { "pedalmap/stats", P4BLE_METHOD_GET, httpPedalMapStats },
  { "pedalmap/set", P4BLE_METHOD_POST, httpPedalMapSet },
  { "smartshift/stats", P4BLE_METHOD_GET, httpGearShiftStatus },
  { "smartshift/update", P4BLE_METHOD_POST, httpGearShiftConfig },
  { "service-mode/stats", P4BLE_METHOD_GET, httpServiceSettingsStats },
  { "service-mode/enter", P4BLE_METHOD_POST, httpServiceSettingsEnter },
  { "service-mode/restore", P4BLE_METHOD_POST, httpServiceSettingsRestore },
  { "s3xy/stats", P4BLE_METHOD_GET, httpS3xyStats },
  { "s3xy/bluetooth-enable", P4BLE_METHOD_POST, httpS3xyBluetoothEnable },
  { "s3xy/bluetooth-disable", P4BLE_METHOD_POST, httpS3xyBluetoothDisable },
  { "s3xy/auto-enable", P4BLE_METHOD_POST, httpS3xyAutoEnable },
  { "s3xy/auto-disable", P4BLE_METHOD_POST, httpS3xyAutoDisable },
  { "researchcapture/stats", P4BLE_METHOD_GET, httpResearchCaptureStats },
  { "drivermonitor/stats", P4BLE_METHOD_GET, httpDriverMonitorStats },
  { "drivermonitor/start", P4BLE_METHOD_POST, httpDriverMonitorStart },
  { "drivermonitor/reset", P4BLE_METHOD_POST, httpDriverMonitorReset },
  { "snapshot", P4BLE_METHOD_GET, httpSnapshot },
};

static String p4bleUrlDecode(const String &in) {
  String out;
  out.reserve(in.length());
  for (unsigned int i = 0; i < in.length(); ++i) {
    char c = in[i];
    if (c == '+') { out += ' '; continue; }
    if (c == '%' && i + 2 < in.length()) {
      auto hex = [](char h) -> int {
        if (h >= '0' && h <= '9') return h - '0';
        if (h >= 'A' && h <= 'F') return h - 'A' + 10;
        if (h >= 'a' && h <= 'f') return h - 'a' + 10;
        return -1;
      };
      int hi = hex(in[i + 1]), lo = hex(in[i + 2]);
      if (hi >= 0 && lo >= 0) { out += (char)((hi << 4) | lo); i += 2; continue; }
    }
    out += c;
  }
  return out;
}

static void p4bleParseKv(const String &kv) {
  int start = 0;
  while (start < (int)kv.length()) {
    int amp = kv.indexOf('&', start);
    if (amp < 0) amp = kv.length();
    String pair = kv.substring(start, amp);
    int eq = pair.indexOf('=');
    if (eq > 0) {
      String k = p4bleUrlDecode(pair.substring(0, eq));
      String v = p4bleUrlDecode(pair.substring(eq + 1));
      k.trim();
      v.trim();
      if (k.length()) p4BleInj.add(k, v);
    }
    start = amp + 1;
  }
}

// Defined below, needed by p4bleInvokeHandler.
static String p4blePackPage(int code, const String &body);

/**
 * Execute a web /api handler through the BLE link and return
 * "<httpStatus> <body>" — identical semantics to the HTTP response.
 */
// Raw variant: returns the full (unpaged) handler body. Used by the snapshot
// aggregator, which packs all sub-responses itself.
static bool p4bleInvokeHandlerRaw(const String &rawPath, uint8_t method,
                                  const String &kv, int &codeOut, String &bodyOut) {
  String path = rawPath;
  if (path.startsWith("/api/")) path = path.substring(5);
  else if (path.startsWith("/")) path = path.substring(1);

  const P4BleRoute *hit = nullptr;
  for (size_t i = 0; i < sizeof(P4BLE_ROUTES) / sizeof(P4BLE_ROUTES[0]); ++i) {
    if (path == P4BLE_ROUTES[i].path && P4BLE_ROUTES[i].method == method) {
      hit = &P4BLE_ROUTES[i];
      break;
    }
  }
  if (hit == nullptr) {
    return false;
  }

  // License gate: same policy as the web route wrapper. Activation endpoints
  // and reads are exempt, so a locked device can still be inspected/upgraded.
  if (p4LicenseShouldBlock(String("/api/") + path, method == P4BLE_METHOD_POST)) {
    codeOut = 403;
    bodyOut = "{\"ok\":false,\"error\":\"license-required\"}";
    return true;
  }

  if (p4BleBridgeMutex == nullptr) p4BleBridgeMutex = xSemaphoreCreateMutex();
  if (p4BleBridgeMutex == nullptr) return false;
  if (xSemaphoreTake(p4BleBridgeMutex, pdMS_TO_TICKS(4000)) != pdTRUE) return false;

  p4BleInj.reset();
  p4BleInj.active = true;
  p4bleParseKv(kv);
  hit->fn();
  const int code = p4BleInj.code;
  String body = p4BleInj.body;
  const bool sent = p4BleInj.sent;
  p4BleInj.reset();

  xSemaphoreGive(p4BleBridgeMutex);
  if (!sent) return false;

  body.replace("\r", "");
  body.replace("\n", " ");
  body.trim();
  if (body.length() > P4BLE_MAX_BODY) {
    body = body.substring(0, P4BLE_MAX_BODY);
    body += "…TRUNC";
  }
  codeOut = code;
  bodyOut = body;
  return true;
}

// Aggregated home-page state for slow links: one fetch instead of six.
static String p4bleBuildSnapshot() {
  const char *items[][2] = {
    {"profile", "profile/status"}, {"nag", "nag/config"},
    {"features", "features/status"}, {"r79", "r79/stats"},
    {"summon", "summon/stats"},
    {"s3xy", "s3xy/stats"}, {"blinkA", "blinkA/stats"},
  };
  String out = "{";
  bool first = true;
  for (size_t i = 0; i < sizeof(items) / sizeof(items[0]); ++i) {
    int code = 0; String body;
    const bool ok = p4bleInvokeHandlerRaw(items[i][1], P4BLE_METHOD_GET, "", code, body);
    if (!first) out += ",";
    first = false;
    out += String("\"") + items[i][0] + "\":";
    // Only a JSON object is splice-safe; error text would corrupt the snapshot.
    out += (ok && body.length() > 0 && body[0] == '{') ? body : "{}";
  }
  out += "}";
  if (out.length() > P4BLE_MAX_BODY) {
    out = out.substring(0, P4BLE_MAX_BODY) + "…TRUNC";
  }
  return p4blePackPage(200, out);
}

static String p4bleInvokeHandler(const String &rawPath, uint8_t method, const String &kv) {
  int code = 0; String body;
  if (!p4bleInvokeHandlerRaw(rawPath, method, kv, code, body)) {
    // Report a GET/POST mismatch distinctly from a truly unknown path.
    String path = rawPath;
    if (path.startsWith("/api/")) path = path.substring(5);
    else if (path.startsWith("/")) path = path.substring(1);
    for (size_t i = 0; i < sizeof(P4BLE_ROUTES) / sizeof(P4BLE_ROUTES[0]); ++i) {
      if (path == P4BLE_ROUTES[i].path) return "405 method-not-allowed";
    }
    return "404 not-found";
  }
  return p4blePackPage(code, body);
}

// ---------------------------------------------------------------------------
// Paged responses.
// Empirically the BLE link drops fragments when a single response needs more
// than ~20 notifications (MTU 23 on desktop stacks). So responses are capped at
// P4BLE_PAGE_BYTES; longer bodies are cached and the client pulls the rest with
// "PAGE <offset>". With a negotiated larger MTU the page still fits easily.
// ---------------------------------------------------------------------------
#define P4BLE_PAGE_BYTES 800

static String p4blePagedBody;
static int p4blePagedCode = 0;

static void p4bleClearPage() {
  p4blePagedBody = "";
  p4blePagedCode = 0;
}

/** First response fragment: may end with the …MORE marker. */
static String p4blePackPage(int code, const String &body) {
  if ((int)body.length() <= P4BLE_PAGE_BYTES) {
    p4bleClearPage();
    return String(code) + " " + body;
  }
  p4blePagedBody = body;
  p4blePagedCode = code;
  return String(code) + " " + body.substring(0, P4BLE_PAGE_BYTES) + "::MORE";
}

/** Continuation fragment for "PAGE <offset>". */
static String p4bleNextPage(int offset) {
  if (p4blePagedCode == 0) return "410 no-page";
  if (offset < 0) offset = 0;
  if (offset >= (int)p4blePagedBody.length()) {
    p4bleClearPage();
    return "200 ";
  }
  int end = offset + P4BLE_PAGE_BYTES;
  const bool more = end < (int)p4blePagedBody.length();
  String part = p4blePagedBody.substring(offset, end);
  // Continuation fragments carry NO status prefix — the client counts raw
  // bytes (segment length) to build the next offset, so keep them pure.
  part += "::MORE";
  String out = more ? part : part.substring(0, part.length() - 6);
  if (!more) p4bleClearPage();
  return out;
}

static String p4bleHandleCommand(const String &line) {
  String cmd = line;
  cmd.trim();
  if (cmd.length() == 0) return "ERR empty";

  // ---- Continuation of an oversized response ----
  if (cmd.startsWith("PAGE ")) {
    int off = cmd.substring(5).toInt();
    return p4bleNextPage(off);
  }

  // ---- HTTP-style dispatch: GET <path> | POST <path> [k=v&k2=v2] ----
  {
    int sp1 = cmd.indexOf(' ');
    String head = (sp1 > 0) ? cmd.substring(0, sp1) : cmd;
    head.toUpperCase();
    if (head == "GET" || head == "POST" || head == "SET") {
      uint8_t method = (head == "GET") ? P4BLE_METHOD_GET : P4BLE_METHOD_POST;
      String rest = (sp1 > 0) ? cmd.substring(sp1 + 1) : "";
      rest.trim();
      if (rest.length() == 0) return "ERR missing path";
      int sp2 = rest.indexOf(' ');
      String path = (sp2 > 0) ? rest.substring(0, sp2) : rest;
      String kv = (sp2 > 0) ? rest.substring(sp2 + 1) : "";
      // Allow "path?k=v" form as well.
      int q = path.indexOf('?');
      if (q >= 0) {
        if (kv.length() == 0) kv = path.substring(q + 1);
        path = path.substring(0, q);
      }
      // Aggregated home state: one round-trip for slow links (BLE).
      if (method == P4BLE_METHOD_GET && (path == "snapshot" || path == "api/snapshot")) {
        return p4bleBuildSnapshot();
      }
      // Lightweight live-state snapshot (same JSON the built-in web home page
      // streams): torque / blinker / DAS / AP gate / TX stats in ~1.2 KB.
      if (method == P4BLE_METHOD_GET && (path == "home-fast" || path == "api/home-fast")) {
        return p4blePackPage(200, homeFastSnapshotToJson());
      }
      return p4bleInvokeHandler(path, method, kv);
    }
  }

  // ---- Legacy shorthand commands (kept for compatibility) ----
  if (cmd.equalsIgnoreCase("PING")) {
    return String("OK PONG ") + FW_VERSION;
  }
  if (cmd.equalsIgnoreCase("STATUS")) {
    return p4bleInvokeHandler("features/status", P4BLE_METHOD_GET, "");
  }

  // "<KEY> <0|1>" style toggles that map onto runtime setters.
  int sp = cmd.indexOf(' ');
  String key = (sp > 0) ? cmd.substring(0, sp) : cmd;
  String arg = (sp > 0) ? cmd.substring(sp + 1) : "";
  key.trim();
  key.toUpperCase();
  arg.trim();
  const bool on = (arg == "1" || arg.equalsIgnoreCase("ON") || arg.equalsIgnoreCase("TRUE"));

  // Shorthand toggles mutate device state, so they obey the license gate too.
  if ((key == "NAG" || key == "PREHEAT" || key == "TLSSC") &&
      p4LicenseShouldBlock(String("/api/mutation"), true)) {
    return "403 license-required";
  }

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
  p4bleLog("resp %d B: %s", out.length(), out.substring(0, 90).c_str());
  // The BLE stack truncates notify payloads to (MTU-3) bytes instead of
  // splitting them, so a long JSON response would silently lose data. Chunk it
  // ourselves and let the client reassemble until the trailing newline.
  // NOTE: fragment size is fixed at 20 bytes on purpose. Querying the peer MTU
  // on ESP-Hosted (C6 radio) is unreliable and asking for a large MTU can crash
  // the BLE stack, taking the Wi-Fi AP down with it. 20 bytes is always safe and
  // the paging layer keeps large responses correct.
  const size_t chunk = 20;
  for (size_t i = 0; i < out.length(); i += chunk) {
    size_t len = out.length() - i;
    if (len > chunk) len = chunk;
    p4bleRspChar->setValue((uint8_t *)out.c_str() + i, len);
    p4bleRspChar->notify();
    // The controller needs a real gap between notifications: pushing fragments
    // back-to-back makes the stack coalesce/reuse the value buffer and corrupts
    // the stream (duplicated or partially lost fragments).
    delay(10);
  }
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
// Cross-onWrite line buffer: clients write commands in 20-byte fragments.
static char p4bleRxBuf[P4BLE_CMD_MAX];
static int p4bleRxLen = 0;
static QueueHandle_t p4bleCmdQueue = nullptr;
static TaskHandle_t p4bleWorkerHandle = nullptr;

struct P4BleCmd {
  char text[P4BLE_CMD_MAX];
};

static void p4bleWorkerTask(void *arg) {
  P4BleCmd cmd;
  for (;;) {
    if (xQueueReceive(p4bleCmdQueue, &cmd, pdMS_TO_TICKS(2000)) == pdTRUE) {
      String line(cmd.text);
      line.trim();
      if (line.length() == 0) continue;
  p4bleLog("cmd: %s", cmd.text);
  String resp = p4bleHandleCommand(line);
  p4bleSendResponse(resp);
    } else if (p4bleClientConnected &&
               (millis() - p4bleLastActivityMs) > P4BLE_IDLE_DISCONNECT_MS) {
      // Stale client hogging the only connection slot: drop it so advertising
      // can resume. Without this the device stays invisible until a reboot.
      if (p4bleServer != nullptr && p4bleConnId != 0xFFFF) {
        p4bleServer->disconnect(p4bleConnId);
        Serial.println("[P4BLE] idle client disconnected");
      }
      p4bleLastActivityMs = millis();
    } else if (p4bleNeedRestartAdv && !p4bleClientConnected) {
      // Restart advertising from a normal task, NOT from the BT callback:
      // calling adv->start() inside onDisconnect is silently dropped by the
      // stack, which left the device un-scannable after the first disconnect.
      BLEAdvertising *adv = BLEDevice::getAdvertising();
      if (adv != nullptr) adv->start();
      // Retry a few times; the first attempt can race the stack teardown.
      if (--p4bleAdvRetryLeft <= 0) {
        p4bleNeedRestartAdv = false;
        p4bleAdvRetryLeft = 30;
      }
    }
  }
}

static void p4bleEnsureWorker() {
  if (p4bleCmdQueue == nullptr) {
    p4bleCmdQueue = xQueueCreate(P4BLE_QUEUE_LEN, sizeof(P4BleCmd));
  }
  if (p4bleWorkerHandle == nullptr && p4bleCmdQueue != nullptr) {
    // Large enough to run any /api handler (JSON assembly + NVS writes).
    xTaskCreatePinnedToCore(p4bleWorkerTask, "p4bleWk", 12288, nullptr, 2,
                            &p4bleWorkerHandle, 0);
  }
}

class P4BleServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *srv) override {
    p4bleClientConnected = true;
    p4bleRxLen = 0;  // never carry a half-written command across connections
    if (srv != nullptr) srv->advertiseOnDisconnect(true);
    p4bleConnId = (srv != nullptr) ? srv->getConnId() : 0xFFFF;
    p4bleLastActivityMs = millis();
    // Clear any stale response value so a new client's first notify/read does
    // not see the previous session's leftover payload.
    if (p4bleRspChar != nullptr) {
      p4bleRspChar->setValue((uint8_t *)"", 0);
    }
    p4bleLog("client connected");
  }
  void onDisconnect(BLEServer *srv) override {
    p4bleClientConnected = false;
    p4bleConnId = 0xFFFF;
    p4bleLog("client disconnected");
    // Do NOT start advertising here: the stack drops it when called from the
    // BT callback, leaving the device un-scannable until reboot. Hand it to the
    // worker task instead.
    p4bleNeedRestartAdv = true;
    p4bleAdvRetryLeft = 3;
  }
};

class P4BleReqCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *chr) override {
    // Runs on the NimBLE host task: only copy + enqueue, never block here.
    // Clients (mini program) write commands in 20-byte fragments; a command
    // ends with "\n". Buffer across onWrite calls and only enqueue complete
    // lines — the old "enqueue at end-of-write" logic mis-executed truncated
    // fragments.
    p4bleLastActivityMs = millis();
    String raw = chr->getValue();
    for (unsigned int i = 0; i < raw.length(); ++i) {
      char c = raw[i];
      if (c == '\n' || c == '\r') {
        if (p4bleRxLen > 0) {
          P4BleCmd cmd;
          memcpy(cmd.text, p4bleRxBuf, p4bleRxLen);
          cmd.text[p4bleRxLen] = '\0';
          p4bleRxLen = 0;
          if (p4bleCmdQueue != nullptr) {
            xQueueSend(p4bleCmdQueue, &cmd, 0);
          }
        }
      } else if (p4bleRxLen < P4BLE_CMD_MAX - 1) {
        p4bleRxBuf[p4bleRxLen++] = c;
      } else {
        p4bleRxLen = 0;  // overflow: drop the garbage line
      }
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

  // Preferred MTU 256: with NimBLE, a preferred MTU > 23 makes the host send
  // an ATT Exchange-MTU right after connection. That exchange is what actually
  // activates the ATT data path on ESP-Hosted (C6). iOS clients always send
  // one themselves, so they work either way — but Android (WeChat) relies on
  // the server side and, without it, every GATT write from the phone is
  // silently dropped ("no characteristic" / silent timeouts).
  // NOTE: keep this moderate. 517 also works here (iOS caps at 256), but the
  // crash risk with ESP-Hosted grows with the negotiated value.
  BLEDevice::setMTU(256);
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
  if (!p4bleDiagReady) {
    p4bleDiagReady = (ble_gap_event_listener_register(&p4bleDiagListener,
                                                      p4bleDiagObserve, nullptr) == 0);
  }

  BLEService *svc = p4bleServer->createService(P4BLE_SERVICE_UUID);
  if (svc == nullptr) {
    strncpy(p4bleLastError, "createService failed", sizeof(p4bleLastError) - 1);
    return false;
  }

  // WRITE only (no WRITE_NR): a characteristics that exposes both makes some
  // clients/stacks deliver a single write twice, which duplicated commands in
  // the worker queue and shifted every response by one.
  p4bleReqChar = svc->createCharacteristic(
      P4BLE_REQ_CHAR_UUID,
      BLECharacteristic::PROPERTY_WRITE);
  p4bleReqChar->setCallbacks(&p4bleReqCb);

  p4bleRspChar = svc->createCharacteristic(
      P4BLE_RSP_CHAR_UUID,
      BLECharacteristic::PROPERTY_NOTIFY | BLECharacteristic::PROPERTY_READ);
  p4bleRspChar->addDescriptor(new BLE2902());

  svc->start();

  BLEAdvertising *adv = BLEDevice::getAdvertising();
  if (adv != nullptr) {
    // 128-bit service UUID 占 18 字节，advertising 包放不下 17 字节的设备名，
    // 库会自动把名字移到 scan response；必须启用 scan response，
    // 否则手机只能看到被截断/缺失的名称，看起来像"搜不到模块"。
    adv->addServiceUUID(P4BLE_SERVICE_UUID);
    adv->setScanResponse(true);
    adv->setMinPreferred(0x06);
    adv->setMinPreferred(0x12);
    adv->start();
  }
  p4bleLog("GATT server started as \"%s\"", p4bleDeviceName);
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
