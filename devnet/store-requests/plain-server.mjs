// A plain HTTP server of Node with small JSON answers, as the daemon sends them (/one: head and body together; /two: written in three steps).
import http from 'node:http';
const body = JSON.stringify({ result: { bindings: [{ o: '"x"' }] } });
http.createServer((q, s) => { q.resume(); q.on('end', () => {
  if (q.url === '/two') { s.writeHead(200, { 'content-type': 'application/json' }); s.write(body.slice(0, 5)); s.write(body.slice(5)); s.end(); } else { s.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length }); s.end(body); }
}); }).listen(39001, '127.0.0.1', () => console.log('listening'));
