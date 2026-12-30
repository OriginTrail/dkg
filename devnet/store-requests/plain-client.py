import http.client, time
for route in ('one', 'two'):
    c = http.client.HTTPConnection('127.0.0.1', 39001); t = []
    for _ in range(160):
        a = time.perf_counter(); c.request('POST', '/' + route, b'{"a":1}', {'content-type': 'application/json'}); c.getresponse().read(); t.append((time.perf_counter() - a) * 1000)
    print(f'Node server, /{route}, Python http.client: middle {sorted(t)[80]:.2f} ms, over 30 ms {sum(x > 30 for x in t)} of 160')
