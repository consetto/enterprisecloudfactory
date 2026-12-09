// For looking at the UI as one of the test users, without the browser asking for a sign-in:
// stands in front of the local backend and signs every request in as that user.
//
//   node dev/ui-as.mjs contributor 4010     then open http://localhost:4010/ui/
//
// Only for a backend with the test users of the configuration file; it listens on this machine.
import { createServer, request } from 'node:http';

const user = process.argv[2] ?? 'viewer';
const port = Number(process.argv[3] ?? 4010);
const backend = { host: '127.0.0.1', port: Number(process.env.ECF_BACKEND_PORT ?? 4004) };

createServer((incoming, answer) => {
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
      answer.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(answer);
    },
  );
  forwarded.on('error', (error) => {
    answer.writeHead(502, { 'content-type': 'text/plain' });
    answer.end(`The backend does not answer: ${error.message}`);
  });
  incoming.pipe(forwarded);
}).listen(port, '127.0.0.1', () => {
  console.log(`the UI as ${user}: http://localhost:${port}/ui/`);
});
