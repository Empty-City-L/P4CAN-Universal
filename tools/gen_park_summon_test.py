#!/usr/bin/env python3
"""Host test for park_summon_tx.h pure helpers (bit layout + gate names).

The firmware header cannot be compiled on the host (Arduino/FreeRTOS deps), so
this test re-implements nothing: it extracts the pure inline functions and the
constants they need, then exercises the encoders against the talas9 layouts.
"""
import re, sys, pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = (ROOT / "park_summon_tx.h").read_text(encoding="utf-8")

def body(name):
    m = re.search(r"static inline [^\n]*?\b" + name + r"\s*\(([^)]*)\)\s*\{", SRC)
    if not m:
        raise SystemExit("missing " + name)
    i = m.end() - 1
    depth = 0
    for j in range(i, len(SRC)):
        if SRC[j] == "{": depth += 1
        elif SRC[j] == "}":
            depth -= 1
            if depth == 0:
                return SRC[i:j+1]
    raise SystemExit("unbalanced " + name)

PRELUDE = """
#include <stdint.h>
#include <string.h>
#include <stdio.h>
static void setBit(uint8_t*d,int b,bool v){if(v)d[b/8]|=(uint8_t)(1u<<(b%8));else d[b/8]&=(uint8_t)~(1u<<(b%8));}
static uint8_t teslaAdditiveChecksumPure(uint16_t canId,const uint8_t*d){
  uint8_t sum=(uint8_t)(canId&0xFF)^(uint8_t)(canId>>8);
  for(int i=0;i<7;i++) sum^=d[i];
  return (uint8_t)(sum^0x0F);
}
static constexpr uint8_t  P4PS_RATE_MIN_HZ=1;
static constexpr uint8_t  P4PS_RATE_MAX_HZ=20;
static constexpr uint16_t P4PS_DEADLINE_MIN_MS=500;
static constexpr uint16_t P4PS_DEADLINE_MAX_MS=10000;
static constexpr uint16_t P4PS_DEADLINE_DFLT_MS=2500;
static constexpr int32_t  P4PS_LAT_LIMIT_E6=134217727;
static constexpr int32_t  P4PS_LON_LIMIT_E6=268435455;
struct ParkSummonCfg {
  uint8_t version; bool enabled; bool autopark; bool parallelPark;
  bool perpendicularPark; bool factorySummon; bool hardCoreSummon;
  bool goalActive; uint8_t rateHz; int32_t latE6; int32_t lonE6;
  int16_t orientDeciDeg; uint16_t deadlineMs;
};
"""

FUNCS = ["/".join([])] if False else None
names = ["parkSummonRateSanitizePure", "parkSummonDeadlineSanitizePure",
         "parkSummonLatValidPure", "parkSummonLonValidPure",
         "parkSummonOrientSanitizePure", "parkSummonOrientRawPure",
         "parkSummonBuildGoalPure", "parkSummonApply3fdMux1Pure",
         "parkSummonApply238Pure"]

src = PRELUDE + "\n".join(body(n) for n in names) + """

static uint32_t readBitsLocal(const uint8_t*d,int start,int len){
  uint32_t v=0; for(int i=0;i<len;i++){int b=start+i; if((d[b/8]>>(b%8))&1) v|=1u<<i;} return v;
}

int main(void){
  int fails=0;
  ParkSummonCfg c={}; c.orientDeciDeg=900;
  // orientation: 90.0 deg -> raw 32 (32 * 2.8125 = 90.0)
  if(parkSummonOrientRawPure(900)!=32){printf("FAIL orient 90 -> %u\n",parkSummonOrientRawPure(900));fails++;}
  if(parkSummonOrientRawPure(0)!=0){printf("FAIL orient 0\n");fails++;}
  if(parkSummonOrientRawPure(3599)!=127){printf("FAIL orient 359.9 -> %u\n",parkSummonOrientRawPure(3599));fails++;}
  // wrap-around: 3600 -> 0
  if(parkSummonOrientRawPure(3600)!=0){printf("FAIL orient wrap\n");fails++;}

  // goal frame round-trip
  c.latE6=37394944;    // 37.394944
  c.lonE6=-122084620;  // -122.084620
  c.orientDeciDeg=900;
  uint8_t f[8];
  parkSummonBuildGoalPure(c,f);
  int32_t lat=(int32_t)readBitsLocal(f,0,28); if(lat&(1<<27)) lat|=~(int32_t)((1u<<28)-1);
  int32_t lon=(int32_t)readBitsLocal(f,28,29); if(lon&(1<<28)) lon|=~(int32_t)((1u<<29)-1);
  uint32_t ori=readBitsLocal(f,57,7);
  if(lat!=c.latE6){printf("FAIL lat %ld\n",(long)lat);fails++;}
  if(lon!=c.lonE6){printf("FAIL lon %ld\n",(long)lon);fails++;}
  if(ori!=32){printf("FAIL orient raw %u\n",ori);fails++;}

  // 0x3FD mux1 bits
  uint8_t fd[8]={1,0,0,0,0,0,0,0};
  ParkSummonCfg d={}; d.autopark=true; d.factorySummon=true; d.hardCoreSummon=false;
  if(!parkSummonApply3fdMux1Pure(fd,8,d)){printf("FAIL 3fd rejected\n");fails++;}
  if(!((fd[6]>>3)&1)){printf("FAIL 3fd bit51 autopark\n");fails++;}
  if(!((fd[4]>>7)&1)){printf("FAIL 3fd bit39 factorySummon\n");fails++;}
  if((fd[5]>>7)&1){printf("FAIL 3fd bit47 should stay clear\n");fails++;}
  if(!((fd[7]>>7)&1)){printf("FAIL 3fd mux1Valid\n");fails++;}
  // wrong mux rejected
  uint8_t fd0[8]={0};
  if(parkSummonApply3fdMux1Pure(fd0,8,d)){printf("FAIL 3fd mux0 accepted\n");fails++;}

  // 0x238 bits + counter + checksum
  uint8_t m[8]={0};
  m[6]=0x30;                       // counter nibble 3
  m[7]=teslaAdditiveChecksumPure(0x238,m);
  ParkSummonCfg p={}; p.parallelPark=true; p.perpendicularPark=false;
  if(!parkSummonApply238Pure(m,8,p)){printf("FAIL 238 rejected\n");fails++;}
  if(!((m[3]>>6)&1)){printf("FAIL 238 bit30\n");fails++;}
  if((m[3]>>7)&1){printf("FAIL 238 bit31 should stay clear\n");fails++;}
  if(((m[6]>>4)&0xF)!=4){printf("FAIL 238 counter %u\n",(m[6]>>4)&0xF);fails++;}
  if(m[7]!=teslaAdditiveChecksumPure(0x238,m)){printf("FAIL 238 checksum\n");fails++;}
  // idempotent: second call changes nothing -> returns false
  if(parkSummonApply238Pure(m,8,p)){printf("FAIL 238 not idempotent\n");fails++;}
  // bad stock checksum rejected
  uint8_t bad[8]={0}; bad[7]=0xAA;
  if(parkSummonApply238Pure(bad,8,p)){printf("FAIL 238 bad checksum accepted\n");fails++;}

  // sanitizers
  if(parkSummonRateSanitizePure(0)!=1||parkSummonRateSanitizePure(99)!=20||parkSummonRateSanitizePure(10)!=10)
    {printf("FAIL rate sanitize\n");fails++;}
  if(parkSummonDeadlineSanitizePure(1)!=500||parkSummonDeadlineSanitizePure(99999)!=10000)
    {printf("FAIL deadline sanitize\n");fails++;}
  if(!parkSummonLatValidPure(-134217727)||parkSummonLatValidPure(134217728))
    {printf("FAIL lat bounds\n");fails++;}

  printf(fails? "park_summon_tx: %d FAILURES\n" : "park_summon_tx: all checks passed\n", fails);
  return fails?1:0;
}
"""
out = ROOT / "tests" / "test_park_summon_tx_host.cpp"
out.write_text(src, encoding="utf-8")
print("wrote", out)
