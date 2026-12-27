
#include <stdint.h>
#include <string.h>
#include <stdio.h>
static void setBit(uint8_t*d,int b,bool v){if(v)d[b/8]|=(uint8_t)(1u<<(b%8));else d[b/8]&=(uint8_t)~(1u<<(b%8));}
static uint8_t teslaAdditiveChecksumPure(uint16_t canId,const uint8_t*d){
  // Additive, same as tesla_can_fields_pure.h and opendbc teslacan.tesla_checksum.
  uint16_t sum=(uint16_t)(canId&0xFF)+(uint16_t)(canId>>8);
  for(int i=0;i<7;i++) sum=(uint16_t)(sum+d[i]);
  return (uint8_t)sum;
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
{
  if (rateHz < P4PS_RATE_MIN_HZ) return P4PS_RATE_MIN_HZ;
  if (rateHz > P4PS_RATE_MAX_HZ) return P4PS_RATE_MAX_HZ;
  return rateHz;
}
{
  if (ms < P4PS_DEADLINE_MIN_MS) return P4PS_DEADLINE_MIN_MS;
  if (ms > P4PS_DEADLINE_MAX_MS) return P4PS_DEADLINE_MAX_MS;
  return ms;
}
{
  return latE6 >= -P4PS_LAT_LIMIT_E6 && latE6 <= P4PS_LAT_LIMIT_E6;
}
{
  return lonE6 >= -P4PS_LON_LIMIT_E6 && lonE6 <= P4PS_LON_LIMIT_E6;
}
{
  int32_t v = deciDeg % 3600;
  if (v < 0) v += 3600;
  return (int16_t)v;
}
{
  const int16_t norm = parkSummonOrientSanitizePure(orientDeciDeg);
  const int32_t raw = ((int32_t)norm * 16) / 450;
  return (uint8_t)(raw & 0x7F);
}
{
  memset(out, 0, 8);
  const uint32_t lat = (uint32_t)cfg.latE6 & 0x0FFFFFFFu;   // 28 bits, two's complement
  const uint32_t lon = (uint32_t)cfg.lonE6 & 0x1FFFFFFFu;   // 29 bits
  for (uint8_t i = 0; i < 28; ++i) setBit(out, i, ((lat >> i) & 1u) != 0u);
  for (uint8_t i = 0; i < 29; ++i) setBit(out, 28 + i, ((lon >> i) & 1u) != 0u);
  const uint8_t orient = parkSummonOrientRawPure(cfg.orientDeciDeg);
  for (uint8_t i = 0; i < 7; ++i) setBit(out, 57 + i, ((orient >> i) & 1u) != 0u);
}
{
  if (data == nullptr || dlc != 8u) return false;
  if ((data[0] & 0x07u) != 1u) return false;               // mux1 only
  setBit(data, 39, cfg.factorySummon);                     // byte 4 bit 7
  setBit(data, 47, cfg.hardCoreSummon);                    // byte 5 bit 7
  setBit(data, 51, cfg.autopark);                          // byte 6 bit 3
  setBit(data, 63, true);                                  // mux1 valid
  return true;
}
{
  if (data == nullptr || dlc != 8u) return false;
  // Refuse to touch a frame whose stock checksum does not verify.
  if (data[7] != teslaAdditiveChecksumPure(0x238u, data)) return false;
  const bool wantParallel = cfg.parallelPark;
  const bool wantPerp = cfg.perpendicularPark;
  const bool hasParallel = (data[3] & 0x40u) != 0u;
  const bool hasPerp = (data[3] & 0x80u) != 0u;
  if (wantParallel == hasParallel && wantPerp == hasPerp) return false;  // nothing to do
  setBit(data, 30, wantParallel);
  setBit(data, 31, wantPerp);
  const uint8_t nextCounter = (uint8_t)((((data[6] >> 4) & 0x0Fu) + 1u) & 0x0Fu);
  data[6] = (uint8_t)((data[6] & 0x0Fu) | (nextCounter << 4));
  data[7] = teslaAdditiveChecksumPure(0x238u, data);
  return true;
}

static uint32_t readBitsLocal(const uint8_t*d,int start,int len){
  uint32_t v=0; for(int i=0;i<len;i++){int b=start+i; if((d[b/8]>>(b%8))&1) v|=1u<<i;} return v;
}

int main(void){
  int fails=0;
  ParkSummonCfg c={}; c.orientDeciDeg=900;
  // orientation: 90.0 deg -> raw 32 (32 * 2.8125 = 90.0)
  if(parkSummonOrientRawPure(900)!=32){printf("FAIL orient 90 -> %u
",parkSummonOrientRawPure(900));fails++;}
  if(parkSummonOrientRawPure(0)!=0){printf("FAIL orient 0
");fails++;}
  if(parkSummonOrientRawPure(3599)!=127){printf("FAIL orient 359.9 -> %u
",parkSummonOrientRawPure(3599));fails++;}
  // wrap-around: 3600 -> 0
  if(parkSummonOrientRawPure(3600)!=0){printf("FAIL orient wrap
");fails++;}

  // goal frame round-trip
  c.latE6=37394944;    // 37.394944
  c.lonE6=-122084620;  // -122.084620
  c.orientDeciDeg=900;
  uint8_t f[8];
  parkSummonBuildGoalPure(c,f);
  int32_t lat=(int32_t)readBitsLocal(f,0,28); if(lat&(1<<27)) lat|=~(int32_t)((1u<<28)-1);
  int32_t lon=(int32_t)readBitsLocal(f,28,29); if(lon&(1<<28)) lon|=~(int32_t)((1u<<29)-1);
  uint32_t ori=readBitsLocal(f,57,7);
  if(lat!=c.latE6){printf("FAIL lat %ld
",(long)lat);fails++;}
  if(lon!=c.lonE6){printf("FAIL lon %ld
",(long)lon);fails++;}
  if(ori!=32){printf("FAIL orient raw %u
",ori);fails++;}

  // 0x3FD mux1 bits
  uint8_t fd[8]={1,0,0,0,0,0,0,0};
  ParkSummonCfg d={}; d.autopark=true; d.factorySummon=true; d.hardCoreSummon=false;
  if(!parkSummonApply3fdMux1Pure(fd,8,d)){printf("FAIL 3fd rejected
");fails++;}
  if(!((fd[6]>>3)&1)){printf("FAIL 3fd bit51 autopark
");fails++;}
  if(!((fd[4]>>7)&1)){printf("FAIL 3fd bit39 factorySummon
");fails++;}
  if((fd[5]>>7)&1){printf("FAIL 3fd bit47 should stay clear
");fails++;}
  if(!((fd[7]>>7)&1)){printf("FAIL 3fd mux1Valid
");fails++;}
  // wrong mux rejected
  uint8_t fd0[8]={0};
  if(parkSummonApply3fdMux1Pure(fd0,8,d)){printf("FAIL 3fd mux0 accepted
");fails++;}

  // 0x238 bits + counter + checksum
  uint8_t m[8]={0};
  m[6]=0x30;                       // counter nibble 3
  m[7]=teslaAdditiveChecksumPure(0x238,m);
  ParkSummonCfg p={}; p.parallelPark=true; p.perpendicularPark=false;
  if(!parkSummonApply238Pure(m,8,p)){printf("FAIL 238 rejected
");fails++;}
  if(!((m[3]>>6)&1)){printf("FAIL 238 bit30
");fails++;}
  if((m[3]>>7)&1){printf("FAIL 238 bit31 should stay clear
");fails++;}
  if(((m[6]>>4)&0xF)!=4){printf("FAIL 238 counter %u
",(m[6]>>4)&0xF);fails++;}
  if(m[7]!=teslaAdditiveChecksumPure(0x238,m)){printf("FAIL 238 checksum
");fails++;}
  // idempotent: second call changes nothing -> returns false
  if(parkSummonApply238Pure(m,8,p)){printf("FAIL 238 not idempotent
");fails++;}
  // bad stock checksum rejected
  uint8_t bad[8]={0}; bad[7]=0xAA;
  if(parkSummonApply238Pure(bad,8,p)){printf("FAIL 238 bad checksum accepted
");fails++;}

  // sanitizers
  if(parkSummonRateSanitizePure(0)!=1||parkSummonRateSanitizePure(99)!=20||parkSummonRateSanitizePure(10)!=10)
    {printf("FAIL rate sanitize
");fails++;}
  if(parkSummonDeadlineSanitizePure(1)!=500||parkSummonDeadlineSanitizePure(99999)!=10000)
    {printf("FAIL deadline sanitize
");fails++;}
  if(!parkSummonLatValidPure(-134217727)||parkSummonLatValidPure(134217728))
    {printf("FAIL lat bounds
");fails++;}

  printf(fails? "park_summon_tx: %d FAILURES
" : "park_summon_tx: all checks passed
", fails);
  return fails?1:0;
}
