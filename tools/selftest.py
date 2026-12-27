import urllib.request, json, time
for attempt in range(30):
    try:
        raw = urllib.request.urlopen('http://192.168.4.1/api/system/can-selftest', timeout=10).read()
        data = json.loads(raw.decode('utf-8'))
        print(json.dumps(data, indent=1, ensure_ascii=False))
        break
    except Exception as e:
        print(f'attempt {attempt+1}: {e}')
        time.sleep(3)
