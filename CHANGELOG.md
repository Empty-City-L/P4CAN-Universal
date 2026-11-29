# NewIO 分支（开发板）— 2026-11-29 续

- CAN 2 CHASSIS 的片上 TWAI 引脚从 GPIO4/5 改为 **GPIO7(TX) / GPIO6(RX)**，与实测接线一致；
  原来的 GPIO7 是 MCP_PARTY_INT 占位脚，已挪到 GPIO15，正好腾出来。
- 新增 CAN2 启动诊断：setup() 打印一次 TWAI 状态，loop() 在 8 s / 30 s 各补一次
  （第一次常被 USB CDC 枚举吞掉）。字段：state / tec / rec / busErr / arbLost / rxQueue / rxCount。
- 新增 `tools/probe_can2_pins` 引脚探针（上拉/下拉电平判定 + 边沿计数），
  和 `docs/CAN2-CHASSIS-排查.md` 实测记录。
- 实测结论：GPIO6 被收发器 RXD 驱动为高、8 秒近零边沿、TWAI 计数全 0，而同期 BODY/PARTY
  各 400+ 帧 → 硬件与固件这侧正常，问题在取信号的 CANH/CANL 段。

# NewIO 分支（开发板）— 2026-11-29

- 从 `P4CAN_NoReboot_S3` 复制出独立工程，独立 Git 仓库，不改动原工程。
- IO 调整：MCP2515 #2（CAN 3 PARTY）的 INT 占位脚由 GPIO7 调到 **GPIO15**；
  MCP2515 #1（CAN 1 BODY）保持 GPIO9。两片的 CS 不变：BODY=GPIO10、PARTY=GPIO8；
  共用 SPI 不变：SCK=12 / MOSI=11 / MISO=13。
- INT 彻底退出驱动：`p4_can.h` 给 `Mcp2515::begin()` 传 `P4_CAN_NO_INT_PIN`（0xFF），
  `p4CanBeginSpiBus()` 与 `p4CanUninstall()` 都不再对 INT 脚做 `pinMode`。收帧仍然
  完全靠 `poll()` 读 SPI 状态寄存器，没有 `digitalRead`/`attachInterrupt`。
- `p4CanRxPins[]` 保留 GPIO9 / GPIO15 作为 Web GPIO 页的显示值。
- 晶振确认 8 MHz（`MCP2515_OSC_MHZ 8`），SPI 8 MHz，总线 500 kbit/s。
- 启动日志把 SPI 总线标成 `MCP2515(INT n/c)`，避免把占位脚当成故障点。

# P4-CAN Universal v3.29.3 — 2026-10-27

- Backport Espressif's complete P4 TinyCrypt ECC fix (`9fd7cb7e606a06111e1b14be7f4e00d77d9cf3dd`) as package-owned C objects. Correct native/peripheral conversion and regularized 257-bit ECDH handling associated with peer DHKey Check Failed (`1291`). Keep Secure Connections, native randomness and bonding enabled.
- Check the actual linked NimBLE DHKey path with the Bluetooth Core known-answer vector before allowing BLE operations. A failure stops the host and blocks pairing for the boot; API statistics retain the check result.
- Verify final ELF/map ownership and reject the old SDK ECC archive members before OTA artifact publication. Add actual-C arithmetic regressions, original-code failure evidence and failure-path lifecycle checks.
- Retain the v3.29.2 discovery speed improvements and bounded security behavior. Preserve the user-confirmed net2 wiring, CAN policies, NVS schema and dashboard bytes. The installed SDK and completed packages are unchanged.

# P4-CAN Universal v3.29.2 — 2026-10-27

- Repair the P4 NimBLE security flow with one native owner, actual-encryption verification, a bounded and cancellable ten-second security wait, one confirmed missing-key repair, and detailed failure codes. Preserve native SC bonding while preventing Arduino GATT errors from reentering its unbounded security helper.
- Stop manual discovery promptly after Pair selection, reuse recent typed discovery addresses and retain the fresh-scan fallback for missing or expired observations. Keep multi-candidate selection and existing dashboard interactions.
- Drain host callbacks before clearing scan results or reusing BLE state. Retain operational and probe diagnostics independently of heavy logging.
- Preserve the user-selected net2 CAN pin map, YL/other vehicle routes, CAN/NVS implementation and editable dashboard bytes. Create fresh paired artifacts rather than reusing the original archive's older BIN.

# Changements du portage P4 — 25 octobre 2026

## Correctif réseau et diagnostics — net2

- Séquence réseau reprise du sketch fonctionnel fourni : GPIO6 en entrée, initialisation SDIO avant Wi-Fi, contrôle des erreurs, IP 192.168.4.1, aucune désactivation Hosted au démarrage et Bluetooth autorisé après le premier point d'accès réussi.
- Messages de démarrage avant le journal USB ; conservation des identifiants NVS lors d'un échec temporaire.
- Démarrage TWAI dans l'ordre physique 0/1/2 ; réception native non bloquante commune aux trois bus et comptage avant les traitements véhicule.
- Échantillonnage des états à 100 ms ; Diagnostics / Recovery présente BODY, CHASSIS et PARTY avec erreurs, appels RX et files indépendantes.
- Aucun flash ni essai matériel ; la cause unique de l'absence de RX rapportée reste à confirmer sur la carte.

## Portage initial

- Trois contrôleurs TWAI natifs, bus physiques BODY 20/21, CHASSIS 22/23, PARTY 26/27.
- Tous les profils utilisent les trois bus ; ancien VH Y L raccordé à BODY.
- ESP-Hosted C6 par SDIO, configuré avant Wi-Fi et Bluetooth.
- Réception, récupération, maintenance et écoute seule couvrent les trois contrôleurs.
- Accueil web à trois bus, télémétrie physique, captures de recherche et USB protocole 2.
- Suppression du pilote CAN externe et de son ancien transport matériel.
- Les anciennes notes de validation et l'historique du projet initial sont préservés dans l'archive de sauvegarde externe créée avant modification. Leurs résultats ne constituent pas une validation du P4.

- Nom P4-CAN dans le projet, le dashboard, le SSID par défaut, le BLE, les exports et les identifiants internes.
- Retrait de 19 en-têtes inaccessibles depuis le sketch et les tests, ainsi que de la prévisualisation ancienne et des binaires préliminaires. Les deux en-têtes de structure toujours utilisés sont renommés.
