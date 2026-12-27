#pragma once
// ============================================================================
// P4CAN license / activation  (ECDSA P-256 signed)
// ----------------------------------------------------------------------------
// Device-bound, offline activation with an asymmetric signature:
//
//   payload = version(1) | flags(1) | days(2,BE) | devHash(4) | serial(2,BE)
//   code    = CrockfordBase32(payload || ECDSA-P256-SHA256(payload))
//
// The firmware embeds only the PUBLIC key. The private key never leaves the
// signing machine, so extracting the firmware cannot mint activation codes.
//
// Every boot re-verifies the stored (payload, signature) against the public
// key and the current device hash. A bare "activated" flag in NVS is not
// trusted, and copying the NVS image to another board fails the device-hash
// check.
//
// Enforcement: while not activated, the control plane is read-only. GET
// endpoints stay available; mutating POSTs get 403 except the recovery paths
// listed in p4LicenseShouldBlock(). CAN traffic is never gated.
//
// Build-time switch: -DP4CAN_LICENSE_ENFORCE=0 disables enforcement.
// ============================================================================

#include <Arduino.h>
#include <Preferences.h>
#include <string.h>
#include <esp_mac.h>
#include "mbedtls/ecdsa.h"
#include "mbedtls/ecp.h"
#include "mbedtls/sha256.h"
#include "mbedtls/bignum.h"

#if __has_include("license_pubkey.h")
#define P4_LICENSE_PUBKEY_CUSTOM 1
#include "license_pubkey.h"
#endif
#ifndef P4_LICENSE_PUBKEY_CUSTOM
// Example public key. Replace via license_pubkey.h before release.
static const uint8_t P4_LICENSE_PUBKEY[64] = {
  0x17,0x72,0xae,0x42,0xd0,0x30,0x8a,0xb6,0xd5,0xbc,0xc6,0xde,0x4a,0x03,0x99,0x25,
  0x09,0x1e,0xf1,0xd1,0x8d,0x71,0x8e,0x14,0xb9,0x40,0xf2,0xd3,0x10,0xa0,0xb6,0x8a,
  0x69,0x1c,0xfd,0xc2,0x70,0x6a,0xe4,0x81,0xe2,0x7f,0x09,0xc2,0x23,0xb3,0x51,0xd4,
  0x0c,0xcc,0x44,0xb5,0xe5,0x88,0xaa,0x56,0xef,0x9a,0x5c,0x21,0x76,0xb8,0x84,0xe9
};
#endif

#ifndef P4CAN_LICENSE_ENFORCE
#define P4CAN_LICENSE_ENFORCE 1
#endif

static const char *P4_LICENSE_NS = "license";
static const char *P4_LICENSE_B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static const size_t P4_LICENSE_PAYLOAD_LEN = 10;
static const size_t P4_LICENSE_SIG_LEN = 64;
static const size_t P4_LICENSE_CODE_LEN = P4_LICENSE_PAYLOAD_LEN + P4_LICENSE_SIG_LEN;

static volatile bool p4LicenseActivated = false;
static bool p4LicenseBootLoaded = false;
static uint8_t p4LicensePayload[P4_LICENSE_PAYLOAD_LEN] = {0};
static bool p4LicensePayloadValid = false;

// Stable device code: 12 uppercase hex chars from the factory MAC.
static void p4LicenseDeviceId(char out[13]) {
  uint8_t mac[6] = {0, 0, 0, 0, 0, 0};
  if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) {
    (void)esp_read_mac(mac, ESP_MAC_BASE);
  }
  snprintf(out, 13, "%02X%02X%02X%02X%02X%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

// Device hash bound into every license: SHA-256("P4CAN-LICENSE-V1|<mac>")[0..4].
static void p4LicenseDevHash(uint8_t out[4]) {
  char dev[13];
  char msg[48];
  p4LicenseDeviceId(dev);
  snprintf(msg, sizeof(msg), "P4CAN-LICENSE-V1|%s", dev);
  uint8_t digest[32];
  mbedtls_sha256((const unsigned char *)msg, strlen(msg), digest, 0);
  memcpy(out, digest, 4);
}

static int p4LicenseB32Value(char c) {
  if (c >= 'a' && c <= 'z') c = (char)(c - 'a' + 'A');
  if (c == 'I' || c == 'L') c = '1';
  if (c == 'O') c = '0';
  if (c == 'U') c = 'V';
  const char *p = strchr(P4_LICENSE_B32, c);
  return p ? (int)(p - P4_LICENSE_B32) : -1;
}

// Decode Crockford Base32 into bytes. Trailing padding must be zero.
static bool p4LicenseDecodeBytes(const char *code, uint8_t *out, size_t cap,
                                 size_t *outLen) {
  uint32_t acc = 0;
  int bits = 0;
  size_t n = 0;
  for (const char *p = code; *p; ++p) {
    if (*p == '-' || *p == ' ' || *p == '_' || *p == '\t' ||
        *p == '\n' || *p == '\r') continue;
    const int v = p4LicenseB32Value(*p);
    if (v < 0) return false;
    acc = (acc << 5) | (uint32_t)v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      if (n >= cap) return false;
      out[n++] = (uint8_t)((acc >> bits) & 0xFF);
    }
    if (bits > 0) acc &= (1u << bits) - 1u;
  }
  if (bits >= 5) return false;          // stray full group
  if (bits > 0 && acc != 0) return false;  // non-zero padding = corruption
  *outLen = n;
  return true;
}

// ECDSA P-256 / SHA-256 verification against the embedded public key.
static bool p4LicenseEcdsaVerify(const uint8_t *msg, size_t mlen,
                                 const uint8_t sig[P4_LICENSE_SIG_LEN]) {
  mbedtls_ecp_group grp;
  mbedtls_ecp_point Q;
  mbedtls_mpi r;
  mbedtls_mpi s;
  mbedtls_ecp_group_init(&grp);
  mbedtls_ecp_point_init(&Q);
  mbedtls_mpi_init(&r);
  mbedtls_mpi_init(&s);
  bool ok = false;
  do {
    if (mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_SECP256R1) != 0) break;
    if (mbedtls_mpi_read_binary(&Q.X, P4_LICENSE_PUBKEY, 32) != 0) break;
    if (mbedtls_mpi_read_binary(&Q.Y, P4_LICENSE_PUBKEY + 32, 32) != 0) break;
    if (mbedtls_mpi_lset(&Q.Z, 1) != 0) break;
    if (mbedtls_ecp_check_pubkey(&grp, &Q) != 0) break;
    if (mbedtls_mpi_read_binary(&r, sig, 32) != 0) break;
    if (mbedtls_mpi_read_binary(&s, sig + 32, 32) != 0) break;
    uint8_t hash[32];
    mbedtls_sha256(msg, mlen, hash, 0);
    ok = (mbedtls_ecdsa_verify(&grp, hash, sizeof(hash), &Q, &r, &s) == 0);
  } while (0);
  mbedtls_mpi_free(&r);
  mbedtls_mpi_free(&s);
  mbedtls_ecp_point_free(&Q);
  mbedtls_ecp_group_free(&grp);
  return ok;
}

static bool p4LicensePayloadMatchesDevice(const uint8_t *payload) {
  uint8_t want[4];
  p4LicenseDevHash(want);
  return memcmp(payload + 4, want, 4) == 0;
}

static bool p4LicenseInit() {
  p4LicenseActivated = false;
  p4LicensePayloadValid = false;
  p4LicenseBootLoaded = true;
  memset(p4LicensePayload, 0, sizeof(p4LicensePayload));

  Preferences p;
  if (!p.begin(P4_LICENSE_NS, true)) return false;
  const size_t plen = p.getBytesLength("payload");
  const size_t slen = p.getBytesLength("sig");
  if (plen == P4_LICENSE_PAYLOAD_LEN && slen == P4_LICENSE_SIG_LEN) {
    uint8_t payload[P4_LICENSE_PAYLOAD_LEN];
    uint8_t sig[P4_LICENSE_SIG_LEN];
    if (p.getBytes("payload", payload, sizeof(payload)) == sizeof(payload) &&
        p.getBytes("sig", sig, sizeof(sig)) == sizeof(sig) &&
        payload[0] == 1 && p4LicensePayloadMatchesDevice(payload) &&
        p4LicenseEcdsaVerify(payload, sizeof(payload), sig)) {
      memcpy(p4LicensePayload, payload, sizeof(payload));
      p4LicensePayloadValid = true;
      p4LicenseActivated = true;
    }
  }
  p.end();
  return p4LicenseActivated;
}

static bool p4LicenseIsActivated() { return p4LicenseActivated; }

static bool p4LicenseActivate(const String &code, String &error) {
  uint8_t raw[P4_LICENSE_CODE_LEN];
  size_t len = 0;
  if (!p4LicenseDecodeBytes(code.c_str(), raw, sizeof(raw), &len) ||
      len != P4_LICENSE_CODE_LEN) {
    error = "invalid-format";
    return false;
  }
  const uint8_t *payload = raw;
  const uint8_t *sig = raw + P4_LICENSE_PAYLOAD_LEN;
  if (payload[0] != 1) {
    error = "unsupported-version";
    return false;
  }
  if (!p4LicensePayloadMatchesDevice(payload)) {
    error = "wrong-device";
    return false;
  }
  if (!p4LicenseEcdsaVerify(payload, P4_LICENSE_PAYLOAD_LEN, sig)) {
    error = "bad-signature";
    return false;
  }

  Preferences p;
  if (!p.begin(P4_LICENSE_NS, false)) {
    error = "nvs-open-failed";
    return false;
  }
  bool ok = p.putBytes("payload", payload, P4_LICENSE_PAYLOAD_LEN) == P4_LICENSE_PAYLOAD_LEN;
  ok = ok && p.putBytes("sig", sig, P4_LICENSE_SIG_LEN) == P4_LICENSE_SIG_LEN;
  p.end();
  if (!ok) {
    error = "nvs-write-failed";
    return false;
  }
  memcpy(p4LicensePayload, payload, sizeof(p4LicensePayload));
  p4LicensePayloadValid = true;
  p4LicenseActivated = true;
  return true;
}

static bool p4LicenseDeactivate() {
  p4LicenseActivated = false;
  p4LicensePayloadValid = false;
  memset(p4LicensePayload, 0, sizeof(p4LicensePayload));
  Preferences p;
  if (!p.begin(P4_LICENSE_NS, false)) return false;
  p.remove("payload");
  p.remove("sig");
  p.end();
  return true;
}

static String p4LicenseStatusJson() {
  char dev[13];
  char pretty[20];
  p4LicenseDeviceId(dev);
  snprintf(pretty, sizeof(pretty), "%.4s-%.4s-%.4s", dev, dev + 4, dev + 8);
  String j = "{";
  j += "\"required\":";
  j += (P4CAN_LICENSE_ENFORCE ? "true" : "false");
  j += ",\"activated\":";
  j += (p4LicenseActivated ? "true" : "false");
  j += ",\"deviceId\":\"";
  j += dev;
  j += "\",\"deviceCode\":\"";
  j += pretty;
  j += "\",\"bootLoaded\":";
  j += (p4LicenseBootLoaded ? "true" : "false");
  j += ",\"suite\":\"ecdsa-p256\"";
  if (p4LicensePayloadValid) {
    j += ",\"flags\":";
    j += String((unsigned)p4LicensePayload[1]);
    j += ",\"days\":";
    j += String((unsigned)((p4LicensePayload[2] << 8) | p4LicensePayload[3]));
    j += ",\"serial\":";
    j += String((unsigned)((p4LicensePayload[8] << 8) | p4LicensePayload[9]));
  }
  j += "}";
  return j;
}

// Control-plane gate. Only mutating requests are blocked; reads stay open so a
// locked device can still show status, fetch telemetry and be activated.
static bool p4LicenseShouldBlock(const String &uri, bool writeMethod) {
#if !P4CAN_LICENSE_ENFORCE
  (void)uri;
  (void)writeMethod;
  return false;
#else
  if (p4LicenseIsActivated()) return false;
  if (!writeMethod) return false;
  // Recovery / provisioning paths must always work, otherwise a locked device
  // could never be set up, re-flashed or brought back online.
  if (uri.startsWith("/api/license/")) return false;
  if (uri == "/update" || uri == "/api/ota/status") return false;
  if (uri == "/api/system/reboot") return false;
  if (uri == "/api/profile/select") return false;
  if (uri == "/api/wifi/apply" || uri == "/api/wifi/recover") return false;
  if (uri == "/api/system/can-gpio") return false;
  return true;
#endif
}
