import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// Public sign-in names never replace the owners of existing data.
export function b2Owner(name, admin) {
  switch (String(name).trim().toLowerCase()) {
    case 'blue': return admin;
    case 'beta': return 'betita';
    default: return null;
  }
}

// Private, host-local verification for Saga. No token or account records leave Chat.
export function serveB2Access(directory, verify) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o750 });
  const socket = path.join(directory, 'verify.sock');
  if (fs.existsSync(socket)) {
    if (!fs.lstatSync(socket).isSocket()) throw new Error('Invalid B2 socket path');
    fs.unlinkSync(socket);
  }
  const server = http.createServer({ requestTimeout: 5000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/verify') return res.writeHead(404).end();
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return res.writeHead(413).end();
      }
      const { username, password } = JSON.parse(body);
      const ok = typeof username === 'string' && typeof password === 'string' &&
        password.length > 0 && verify(username, password);
      res.writeHead(ok ? 204 : 401).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(socket, () => fs.chmodSync(socket, 0o660));
  return server;
}
