#pragma once
// ESP32-S3 port of P4can-unlock-more v3.29.3  --  NewIO / dev-board build.
// Board: ESP32-S3 (16 MB flash, 8 MB OPI PSRAM), native USB-CDC.
//
// CAN topology on S3 (only one on-chip TWAI controller):
//   CAN 1 BODY    -> MCP2515 #1  (SPI, own CS)      logical bus 0
//   CAN 2 CHASSIS -> on-chip TWAI (S3 native)       logical bus 1  (primary TX bus)
//   CAN 3 PARTY   -> MCP2515 #2  (SPI, own CS)      logical bus 2
//
// The two MCP2515 share one SPI bus (SCK/MOSI/MISO) and use separate CS lines.
//
// ---- INT pins are NOT wired on this build -----------------------------------
// Both MCP2515 run in poll mode: p4_can.h hands begin() 0xFF as the INT pin, so
// no pinMode/attachInterrupt is ever performed for it, and the driver drains the
// chip by reading its status/INTF registers over SPI (Mcp2515::poll()).
// GPIO9 (BODY) and GPIO15 (PARTY) below are placeholders only: p4CanRxPins[]
// keeps them so the web GPIO page has something to display, but nothing is
// connected to them on the board.
//
// GPIO15 is the S3 MTDO strapping pin; it is left completely untouched at boot,
// so the strap has no effect here.
//
// ---- crystal -----------------------------------------------------------------
// MCP2515_OSC_MHZ defaults to 8 MHz below. Change it to 16 for 16 MHz modules,
// otherwise the computed CNF1/CNF2/CNF3 produce the wrong bitrate.

// ---- On-chip TWAI (logical bus 1, CHASSIS) ----
// Wired to the external 3.3 V transceiver as TX->GPIO7, RXD<-GPIO6 on this build.
// GPIO7 used to be MCP_PARTY_INT; it was moved to GPIO15 so it is free here.
// Both pins are plain S3 GPIOs: not USB (19/20), not flash/PSRAM (26..37).
#define CAN_CHASSIS_TX 7
#define CAN_CHASSIS_RX 6

// ---- Shared SPI for both MCP2515 ----
#define SPI_SCK_PIN   12
#define SPI_MOSI_PIN  11
#define SPI_MISO_PIN  13

// ---- MCP2515 #1 -> CAN 1 BODY (logical bus 0) ----
#define MCP_BODY_CS    10
// Not wired: placeholder for the web GPIO map only (driver is poll-only).
#define MCP_BODY_INT   9

// ---- MCP2515 #2 -> CAN 3 PARTY (logical bus 2) ----
#define MCP_PARTY_CS   8
// Not wired: placeholder for the web GPIO map only (driver is poll-only).
// Moved from GPIO7 to GPIO15 on this build.
#define MCP_PARTY_INT  15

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

// MCP2515 crystal, in MHz. Both modules on this build are 8 MHz.
#ifndef MCP2515_OSC_MHZ
#define MCP2515_OSC_MHZ 8
#endif
#ifndef MCP2515_SPI_HZ
#define MCP2515_SPI_HZ 8000000UL
#endif
