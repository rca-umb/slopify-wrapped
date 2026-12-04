import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

// The page may load nothing and send nothing: only its own inline style and
// script, and the images it draws for itself.
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Serve one document to this machine only. The address carries a random token,
// so another local user or a web page probing local ports cannot read the stats.
export async function serve(html, { port = 0 } = {}) {
  const token = randomBytes(16).toString('hex');
  const body = Buffer.from(html);
  const server = createServer((request, response) => {
    const local = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`].includes(request.headers.host);
    const status = !local ? 403 : !['GET', 'HEAD'].includes(request.method) ? 405 : request.url !== `/${token}/` ? 404 : 200;
    const content = status === 200 ? body : Buffer.from(`${status}\n`);
    response.writeHead(status, { 'Content-Type': status === 200 ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      'Content-Length': content.length, 'Content-Security-Policy': POLICY, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' });
    response.end(request.method === 'HEAD' ? undefined : content);
  });
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(new Error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use; choose another --port.` : 'Unable to start the local page.')));
    server.listen(port, '127.0.0.1', resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}/${token}/`,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

// Hand the address to the system's default browser. Failure is not an error:
// the address is printed for the person to open themselves.
export function openBrowser(url, platform = process.platform) {
  const [command, args] = platform === 'darwin' ? ['open', [url]]
    : platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]];
  return new Promise(resolve => {
    try {
      const child = spawn(command, args, { stdio: 'ignore', detached: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch { resolve(false); }
  });
}
