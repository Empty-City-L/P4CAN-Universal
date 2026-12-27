#pragma once
// ESP32-S3 port of P4-CAN Universal v3.35.2.
// Board: generic ESP32-S3 (16 MB flash, 8 MB QSPI PSRAM), native USB-CDC.
//
// CAN topology on S3 (only one on-chip TWAI controller):
//   CAN 1 BODY    -> MCP2515 #1  (SPI, own CS)      logical bus 0
//   CAN 2 CHASSIS -> on-chip TWAI (S3 native)       logical bus 1  (primary TX bus)
//   CAN 3 PARTY   -> MCP2515 #2  (SPI, own CS)      logical bus 2
//
// The two MCP2515 share one SPI bus (SCK/MOSI/MISO) and use separate CS lines.

// ======== CAN2/CAN3 已对调 ========
// 原 CHASSIS 用片内 TWAI(TX4/RX5), PARTY 用 MCP2515#2(CS8/INT7)。
// 现在对调: CHASSIS 用 MCP2515#2(CS8/INT7), PARTY 用片内 TWAI(TX4/RX5)。
// 这样接到 MCP2515#2 的外部设备会出现在 CHASSIS 总线上。
// ---- On-chip TWAI (现用于 logical bus 2, PARTY) ----
#define CAN_CHASSIS_TX 4   // 现 PARTY TX (保留宏名以兼容)
#define CAN_CHASSIS_RX 5   // 现 PARTY RX

// ---- Shared SPI for both MCP2515 ----
#define SPI_SCK_PIN   12
#define SPI_MOSI_PIN  11
#define SPI_MISO_PIN  13

// ---- MCP2515 #1 -> CAN 1 BODY (logical bus 0) ----
#define MCP_BODY_CS    10
#define MCP_BODY_INT   9

// ---- MCP2515 #2 -> 现 CAN 2 CHASSIS (logical bus 1) ----
#define MCP_PARTY_CS   8
#define MCP_PARTY_INT  7

// Kept for source compatibility with the P4 pin_config users.
// The S3 has no ESP-Hosted co-processor; Wi-Fi/BLE are internal.
#define CAN_BODY_TX    MCP_BODY_CS
#define CAN_BODY_RX    MCP_BODY_INT
#define CAN_PARTY_TX   MCP_PARTY_CS
#define CAN_PARTY_RX   MCP_PARTY_INT

// Hosted (P4 + C6) pin set: unused on S3, defined so legacy references compile.
#define HOSTED_CLK     -1
#define HOSTED_CMD     -1
#define HOSTED_D0      -1
#define HOSTED_D1      -1
#define HOSTED_D2      -1
#define HOSTED_D3      -1
#define HOSTED_RESET   -1
#define HOSTED_C6_BOOT -1

// ---- Debug UART (UART0) ----
// "Serial" is the native USB CDC and carries the CAN USB-logger protocol, so
// boot diagnostics go out on UART0 instead. Wire an FTDI RX to GPIO43.
#define DEBUG_UART_TX 43
#define DEBUG_UART_RX 44
#ifndef P4CAN_DEBUG_UART
#define P4CAN_DEBUG_UART 1
#endif

// MCP2515 crystal, in MHz. Most modules ship 8 MHz; set to 16 for 16 MHz boards.
#ifndef MCP2515_OSC_MHZ
#define MCP2515_OSC_MHZ 8
#endif
// SPI clock for the MCP2515 (8 MHz is safe on short wiring).
#ifndef MCP2515_SPI_HZ
#define MCP2515_SPI_HZ 8000000UL
#endif
