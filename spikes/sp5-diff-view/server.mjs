// Serves the spike as the application router would: static files, the backend behind it, and
// the content security policy on every answer.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join, normalize } from 'node:path';

const root = new URL('./webapp/', import.meta.url).pathname;
const backend = { host: '127.0.0.1', port: Number(process.env.ECF_BACKEND_PORT ?? 4004) };
const user = process.env.ECF_SPIKE_USER ?? 'viewer';
const UI5 = 'https://ui5.sap.com';
// `ECF_SPIKE_POLICY=blob` adds what the editor asks for when it is not told where its worker is.
const worker = process.env.ECF_SPIKE_POLICY === 'blob' ? "'self' blob:" : "'self'";
const policy = [
  "default-src 'self'",
  `script-src 'self' ${UI5}`,
  // `ECF_SPIKE_POLICY=nostyle` withholds inline styles, to see who needs them.
  `style-src 'self' ${UI5}${process.env.ECF_SPIKE_POLICY === 'nostyle' ? '' : " 'unsafe-inline'"}`,
  `font-src 'self' ${UI5} data:`,
  `img-src 'self' ${UI5} data:`,
  `connect-src 'self' ${UI5}`,
  `worker-src ${worker}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.properties': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
};

createServer((incoming, answer) => {
  const url = new URL(incoming.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/odata/')) {
    const forwarded = request(
      {
        ...backend,
        method: incoming.method,
        path: incoming.url,
        headers: {
          ...incoming.headers,
          host: `${backend.host}:${backend.port}`,
          authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}`,
        },
      },
      (response) => {
        answer.writeHead(response.statusCode ?? 502, { ...response.headers, 'content-security-policy': policy });
        response.pipe(answer);
      },
    );
    forwarded.on('error', (error) => {
      answer.writeHead(502, { 'content-type': 'text/plain' });
      answer.end(`The backend does not answer: ${error.message}`);
    });
    incoming.pipe(forwarded);
    return;
  }
  const path = normalize(join(root, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!path.startsWith(root) || !existsSync(path) || !statSync(path).isFile()) {
    answer.writeHead(404, { 'content-type': 'text/plain', 'content-security-policy': policy });
    answer.end('Not found');
    return;
  }
  answer.writeHead(200, {
    'content-type': types[extname(path)] ?? 'application/octet-stream',
    'content-security-policy': policy,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  createReadStream(path).pipe(answer);
}).listen(Number(process.env.PORT ?? 4010), '127.0.0.1', () => {
  console.log(`spike on http://localhost:${process.env.PORT ?? 4010}  worker-src ${worker}`);
});
