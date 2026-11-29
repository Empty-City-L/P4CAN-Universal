import urllib.request, json, time, gzip, re

BASE = 'http://192.168.4.1'

def get(p, t=12):
    return json.loads(urllib.request.urlopen(BASE + p, timeout=t).read().decode('utf-8'))

ok = False
for i in range(30):
    try:
        get('/api/profile/status', 6); ok = True; break
    except Exception:
        time.sleep(3)
if not ok:
    raise SystemExit('device unreachable')

st = get('/api/profile/status')
print('setupMode =', st.get('setupMode'), 'profile =', st.get('profile'), st.get('profileName'))
for n in (1,2,3):
    print(f"  CAN{n} {st.get(f'can{n}Name',''):8s} ready={st.get(f'can{n}Ready')} rx={st.get(f'can{n}RxCount')}")

try:
    t = get('/api/system/can-selftest', 25)
    print('--- selftest ---')
    for b in t['buses']:
        if b['transport'] == 'mcp2515':
            print(f"  {b['name']:6s} ok={b['ok']} cnf={b['cnf1']}/{b['cnf2']}/{b['cnf3']} loop={b['loopbackOk']} tx={b['txData']} rx={b['rxData']}")
        else:
            print(f"  {b['name']:6s} native (no loopback)")
except Exception as e:
    print('selftest err', e)

raw = urllib.request.urlopen(BASE + '/', timeout=15).read()
html = gzip.decompress(raw).decode('utf-8','replace') if raw[:2]==b'\x1f\x8b' else raw.decode('utf-8','replace')
print('dashboard cjk =', sum(1 for c in html if '\u4e00' <= c <= '\u9fff'))
