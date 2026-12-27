#pragma once
// ============================================================================
// BLE → HTTP handler bridge
// ----------------------------------------------------------------------------
// Goal: let the BLE control channel execute the EXACT same /api/* handlers as
// the web UI, with zero duplicated business logic.
//
// Two problems to solve:
//   1. Handlers read request args via server.arg()/hasArg(). We need to feed
//      them BLE-supplied parameters instead.
//   2. Handlers write responses via server.send(). There is no socket on the
//      BLE path, so we must capture the response body instead of writing it.
//
// Solution: subclass WebServer. C++ name hiding means that with `server` typed
// as P4BleWebServer, every server.arg()/send() call inside a handler resolves
// to our overrides. When no BLE request is in flight, every override delegates
// straight to the base class, so normal HTTP behaviour is byte-identical.
// ============================================================================

#include <WebServer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include "license_activation.h"

#define P4BLE_INJ_MAX_ARGS 10

struct P4BleInjection {
  bool active;
  int count;
  String names[P4BLE_INJ_MAX_ARGS];
  String values[P4BLE_INJ_MAX_ARGS];
  int code;
  String body;
  bool sent;

  void reset() {
    active = false;
    count = 0;
    code = 0;
    body = "";
    sent = false;
  }
  void add(const String &n, const String &v) {
    if (count < P4BLE_INJ_MAX_ARGS) {
      names[count] = n;
      values[count] = v;
      count++;
    }
  }
  bool has(const String &n) const {
    for (int i = 0; i < count; i++)
      if (names[i] == n) return true;
    return false;
  }
  String get(const String &n) const {
    for (int i = 0; i < count; i++)
      if (names[i] == n) return values[i];
    return String("");
  }
};

static P4BleInjection p4BleInj;

// Serialises handler execution between the web task and the BLE worker so a
// configuration write can never interleave with an HTTP request handler.
static SemaphoreHandle_t p4BleBridgeMutex = nullptr;

class P4BleWebServer : public WebServer {
 public:
  explicit P4BleWebServer(int port) : WebServer(port) {}

  using WebServer::send;
  using WebServer::on;

  // Central license gate: every route registered on `server` is wrapped once
  // here, so no individual handler needs to know about activation. Reads (GET)
  // always pass; mutating requests get 403 until the device is activated.
  // The activation endpoints themselves are exempt (see p4LicenseShouldBlock).
  void on(const Uri &uri, HTTPMethod method, THandlerFunction fn) {
    const String path(uri);
    WebServer::on(uri, method, [this, path, method, fn]() {
      if (p4LicenseShouldBlock(path, method != HTTP_GET)) {
        this->send(403, "application/json",
                   "{\"ok\":false,\"error\":\"license-required\"}");
        return;
      }
      fn();
    });
  }

  String arg(const String &name) const {
    if (p4BleInj.active) return p4BleInj.get(name);
    return WebServer::arg(name);
  }
  String arg(int i) const {
    if (p4BleInj.active) return (i >= 0 && i < p4BleInj.count) ? p4BleInj.values[i] : String("");
    return WebServer::arg(i);
  }
  String argName(int i) const {
    if (p4BleInj.active) return (i >= 0 && i < p4BleInj.count) ? p4BleInj.names[i] : String("");
    return WebServer::argName(i);
  }
  int args() const {
    if (p4BleInj.active) return p4BleInj.count;
    return WebServer::args();
  }
  bool hasArg(const String &name) const {
    if (p4BleInj.active) return p4BleInj.has(name);
    return WebServer::hasArg(name);
  }

  void send(int code, const char *content_type = NULL, const String &content = String("")) {
    if (p4BleInj.active) { capture(code, content); return; }
    WebServer::send(code, content_type, content);
  }
  void send(int code, const String &content_type, const String &content) {
    if (p4BleInj.active) { capture(code, content); return; }
    WebServer::send(code, content_type, content);
  }
  void send(int code, const char *content_type, const char *content) {
    if (p4BleInj.active) { capture(code, String(content ? content : "")); return; }
    WebServer::send(code, content_type, content);
  }
  void send(int code, char *content_type, const String &content) {
    if (p4BleInj.active) { capture(code, content); return; }
    WebServer::send(code, content_type, content);
  }

 private:
  // Only the first send() of a handler is taken: success paths send once, and
  // error paths return immediately after sending.
  void capture(int code, const String &content) {
    if (p4BleInj.sent) return;
    p4BleInj.code = code;
    p4BleInj.body = content;
    p4BleInj.sent = true;
  }
};
