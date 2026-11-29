// Standalone pin probe for the CAN 2 CHASSIS wiring question.
// NOT part of the firmware build. Flash it on its own, read the USB serial
// output, then reflash P4CAN_NoReboot_S3_NewIO.
//
// Build/flash with the same FQBN as the firmware so the partition table and
// NVS layout are untouched:
//   esp32:esp32:esp32s3:FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,PSRAM=opi,USBMode=hwcdc,CDCOnBoot=cdc,FlashMode=qio,CPUFreq=240
//
// Two readings per pin, both non-invasive (no dominant bits are driven):
//   pullup / pulldown -> the pin's own level under each internal resistor.
//     1 / 1  a real push-pull driver holds it high  -> transceiver RXD is on it
//     1 / 0  floating, only the internal resistor   -> nothing is wired there
//     0 / 0  something holds it low
//   edges -> CHANGE interrupts over 2 s windows; non-zero means live CAN traffic
//            is reaching that pin.

#include <Arduino.h>

struct Probe { uint8_t pin; const char *label; volatile uint32_t edges; };

static Probe probes[] = {
  { 4,  "G4-oldTX ", 0 },
  { 5,  "G5-oldRX ", 0 },
  { 6,  "G6-newRX ", 0 },
  { 7,  "G7-newTX ", 0 },
  { 9,  "G9-BODY  ", 0 },
  { 15, "G15-PARTY", 0 },
};
static const size_t PROBE_COUNT = sizeof(probes) / sizeof(probes[0]);

static void IRAM_ATTR onChange(void *arg) { ++(*(volatile uint32_t *)arg); }

void setup() {
  Serial.begin(115200);
  delay(1200);
  Serial.println();
  Serial.println("@PROBE,boot");
  for (size_t i = 0; i < PROBE_COUNT; ++i) {
    pinMode(probes[i].pin, INPUT_PULLUP);
    delay(2);
    const int hi = digitalRead(probes[i].pin);
    pinMode(probes[i].pin, INPUT_PULLDOWN);
    delay(2);
    const int lo = digitalRead(probes[i].pin);
    Serial.printf("@LEVEL,%s,pullup=%d,pulldown=%d,verdict=%s\n", probes[i].label, hi, lo,
                  (hi == 1 && lo == 1) ? "driven-high(connected)" :
                  (hi == 1 && lo == 0) ? "floating(no wire)" :
                  (hi == 0 && lo == 0) ? "driven-low" : "activity");
    pinMode(probes[i].pin, INPUT_PULLUP);
    attachInterruptArg(digitalPinToInterrupt(probes[i].pin), onChange,
                       (void *)&probes[i].edges, CHANGE);
  }
}

void loop() {
  static uint32_t last = 0;
  static uint8_t round = 0;
  if (!last) last = millis();
  if (millis() - last >= 2000) {
    last = millis();
    ++round;
    Serial.printf("@PROBE,%u", (unsigned)round);
    for (size_t i = 0; i < PROBE_COUNT; ++i)
      Serial.printf(",%s=%lu", probes[i].label, (unsigned long)probes[i].edges);
    Serial.println();
  }
}
