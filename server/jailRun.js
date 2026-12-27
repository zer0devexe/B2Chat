// Arranca una jaula (jail.js) con su propia red: sale a internet por slirp4netns, pero no llega a los programas del
// servidor, a su red local, a Tailscale ni a los metadatos de la nube.
// Uso: node jailRun.js <argumentos de bwrap de la jaula>
import { spawn, spawnSync } from 'child_process';
import os from 'os';

// 10.0.2.0/24 (la red de slirp4netns) sigue funcionando: su ruta es más concreta
const PRIVATE = ['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16'];
// Un servidor con la IP pública en la propia máquina también se alcanza por ella
const own = Object.values(os.networkInterfaces()).flat()
  .filter(a => a.family === 'IPv4' && !a.internal).map(a => `${a.address}/32`);

process.env.PATH = [process.env.PATH, '/usr/sbin', '/sbin'].filter(Boolean).join(':');

// La capa exterior solo crea la red. Su «root» no es el del servidor y se pierde al entrar en la jaula (el núcleo
// exige CAP_SETFCAP para pasar de ese root al usuario normal)
const jail = spawn('bwrap', ['--die-with-parent', '--unshare-user', '--uid', '0', '--gid', '0', '--cap-add', 'CAP_SETFCAP', '--unshare-net',
  '--dev-bind', '/', '/', '--info-fd', '3', '--block-fd', '4', '--',
  'bwrap', '--uid', String(process.getuid()), '--gid', String(process.getgid()), ...process.argv.slice(2)],
{ stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'] });
let network;
let pid;

// Sin la red bien cerrada no se ejecuta nada
const fail = (reason) => {
  // Primero lo de dentro: si solo muere bwrap, podría seguir adelante sin esperar a la red
  if (pid) try { process.kill(Number(pid), 'SIGKILL'); } catch {}
  jail.kill('SIGKILL');
  network?.kill();
  console.error(`No se pudo aislar la red de la tarea: ${reason}`);
  process.exit(125);
};
const timeout = setTimeout(() => fail('tiempo agotado'), 10_000);

let info = '';
jail.stdio[3].on('data', chunk => {
  info += chunk;
  try { pid = String(JSON.parse(info)['child-pid']); } catch { return; }
  let log = '';
  // exit-fd: si este proceso muere, slirp4netns termina con él
  network = spawn('slirp4netns', ['--configure', '--mtu=65520', '--disable-host-loopback', '--ready-fd=3', '--exit-fd=4', pid, 'tap0'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  network.stderr.on('data', data => { log += data; });
  network.on('error', err => fail(err.message));
  network.on('exit', () => { if (jail.exitCode === null && jail.signalCode === null) fail(log.trim() || 'slirp4netns se ha cerrado'); });
  network.stdio[4].on('error', () => {});
  network.stdio[3].once('data', () => {
    const routes = spawnSync('nsenter', ['--preserve-credentials', '-U', '-n', '-t', pid, 'ip', '-batch', '-'],
      { input: [...PRIVATE, ...new Set(own)].map(net => `route add blackhole ${net}\n`).join(''), encoding: 'utf8' });
    if (routes.status !== 0) return fail(routes.stderr || routes.error?.message);
    clearTimeout(timeout);
    jail.stdio[4].end('1');
  });
});
jail.stdio[4].on('error', () => {});
jail.on('error', err => fail(err.message));
jail.on('close', (code, signal) => {
  network?.removeAllListeners('exit');
  network?.kill();
  process.exit(code ?? (signal ? 143 : 1));
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => jail.kill(signal));
