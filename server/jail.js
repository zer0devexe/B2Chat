// Jaula para Codex y Antigravity cuando trabaja un usuario aislado. El programa entero se ejecuta dentro de
// bubblewrap: solo existen los programas del sistema, la carpeta del usuario y la sesión del propio programa.
// Los comandos que lanza el modelo van en una segunda jaula que ni siquiera ve esa sesión.
// La red es propia (jailRun.js): hay internet, pero no se llega a los programas del servidor ni a su red privada.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DATA_DIR } from './paths.js';
import { sandboxEnv } from './sandbox.js';
import { withPython } from './pythonShim.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER = path.join(projectRoot, 'server', 'jailRun.js');
const INNER = '/run/bluechat';
const SOCKET = `${INNER}/interno.sock`;
const BASH = '/usr/bin/bash';
// Configuración que un proyecto puede traer consigo y que lanzaría programas fuera de la segunda jaula
const PROJECT_CONFIG = {
  codex: ['.codex'],
  agy: ['.agents', '.agent', '_agents', '_agent', '.gemini', '.antigravity', '.antigravitycli']
};

export const JAIL_MISSING = 'Este servidor no puede aislar esta tarea, así que no se ha ejecutado. El administrador debe instalar bubblewrap y slirp4netns.';

const findBwrap = () => String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  .map(dir => path.join(dir, 'bwrap')).find(file => fs.existsSync(file));

let available;
/** Enchufe por el que una tarea enjaulada pide una contraseña a BlueChat (index.js) */
export const internalSocket = path.join(DATA_DIR, '.tmp', 'interno.sock');

/** ¿Se pueden crear las jaulas y su red en este servidor? */
export function jailAvailable() {
  if (available !== undefined) return available;
  const bwrap = process.platform === 'linux' && findBwrap();
  if (!bwrap || !fs.existsSync(BASH)) return (available = false);
  const base = ['--unshare-user', '--unshare-pid', '--dev', '/dev', '--proc', '/proc'];
  const probe = spawnSync(process.execPath, [LAUNCHER, '--ro-bind', '/', '/', ...base, bwrap, '--ro-bind', '/', '/', ...base, 'true'],
    { stdio: 'ignore', timeout: 12_000 });
  return (available = probe.status === 0);
}

const within = (dir, root) => dir === root || dir.startsWith(root + path.sep);

function writeIfChanged(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.writeFileSync(`${file}.new`, text, { mode });
  fs.renameSync(`${file}.new`, file);
}

/** El DNS del servidor suele estar en 127.0.0.53: dentro se usa el de slirp4netns */
function dnsMount() {
  const resolv = path.join(DATA_DIR, '.tmp', 'jail-resolv.conf');
  writeIfChanged(resolv, 'nameserver 10.0.2.3\n');
  return ['--ro-bind', resolv, fs.realpathSync('/etc/resolv.conf')];
}

/**
 * Claude Code ya aísla los archivos por su cuenta (sandbox.js), pero sus comandos llegan a la red privada del
 * servidor: se le pone solo la red cerrada.
 */
export function networkJail(binary, workspace) {
  return {
    command: process.execPath,
    prefix: [LAUNCHER, '--die-with-parent', '--unshare-user', '--dev-bind', '/', '/', ...dnsMount(), '--chdir', workspace, '--', binary]
  };
}

function systemMounts() {
  const args = ['--ro-bind', '/usr', '/usr'];
  for (const name of ['bin', 'sbin', 'lib', 'lib32', 'lib64']) {
    const dir = '/' + name;
    let stat;
    try { stat = fs.lstatSync(dir); } catch { continue; }
    if (stat.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(dir), dir);
    else args.push('--ro-bind', dir, dir);
  }
  args.push('--ro-bind', '/etc', '/etc', ...dnsMount());
  for (const dir of ['/etc/ssh', '/etc/letsencrypt']) if (fs.existsSync(dir)) args.push('--tmpfs', dir);
  return args;
}

/** Oculta la configuración de proyecto que haya entre la carpeta de trabajo y la del usuario */
function hideProjectConfig(names, workspace, dir) {
  const args = [];
  for (let current = workspace; within(current, dir); current = path.dirname(current)) {
    for (const name of names) {
      const file = path.join(current, name);
      if (fs.existsSync(file)) args.push(...(fs.statSync(file).isDirectory() ? ['--tmpfs', file] : ['--ro-bind', '/dev/null', file]));
    }
    if (current === path.dirname(current)) break;
  }
  return args;
}

function outerJail({ dir, workspace, session, binds, names }) {
  const args = ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    ...systemMounts(), '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', os.homedir(),
    '--bind', session, session];
  for (const [from, to] of binds) args.push('--ro-bind', from, to);
  for (const folder of new Set([dir, workspace])) args.push('--bind', folder, folder);
  return [...args, ...hideProjectConfig(names, workspace, dir), '--chdir', workspace];
}

/** Lo que hay que enseñar para que arranque Codex, venga de la app, de node_modules o del sistema */
function codexProgram(binary) {
  const file = fs.realpathSync(path.isAbsolute(binary) ? binary
    : String(process.env.PATH || '').split(path.delimiter).map(d => path.join(d, binary)).find(f => fs.existsSync(f)) || binary);
  const mark = `${path.sep}node_modules${path.sep}@openai${path.sep}`;
  const at = file.lastIndexOf(mark);
  if (within(file, '/usr')) return { file, binds: [] };
  if (at >= 0) {
    const root = file.slice(0, at + mark.length - 1);
    return { file, binds: [[root, root]] };
  }
  const root = path.dirname(path.dirname(file));
  // Nunca una carpeta que contenga la personal o los datos de BlueChat
  const visible = within(os.homedir(), root) || within(projectRoot, root) ? file : root;
  return { file, binds: [[visible, visible]] };
}

/**
 * @param {string} options.dir - Carpeta del usuario aislado
 * @returns {{command: string, prefix: string[], env: object, permissions: string[]}} `permissions` son los
 *   argumentos -c con el perfil de los comandos: sustituyen a `-s`
 */
export function codexJail({ binary, dir, workspace, readOnly = false }) {
  const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const { file, binds } = codexProgram(binary);
  const mcp = path.join(projectRoot, 'server', 'permissionMcp.js');
  const pkg = path.join(projectRoot, 'package.json');
  binds.push([mcp, mcp], [pkg, pkg]);
  if (fs.existsSync(internalSocket)) binds.push([internalSocket, SOCKET]);
  if (!within(process.execPath, '/usr')) binds.push([process.execPath, process.execPath]);
  const access = readOnly ? 'read' : 'write';
  const files = new Map([[':root', 'read'], ['/tmp', 'write'], [dir, access], [workspace, access], [home, 'deny']]);
  if (fs.existsSync(internalSocket)) files.set(SOCKET, 'deny');
  const table = [...files].map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',');
  return {
    command: process.execPath,
    prefix: [LAUNCHER, ...outerJail({ dir, workspace, session: home, binds, names: PROJECT_CONFIG.codex }), '--', file],
    env: { ...jailEnv(dir), CODEX_HOME: home, BLUECHAT_PERMISSION_SOCKET: SOCKET },
    permissions: ['-c', 'default_permissions="bluechat"',
      '-c', `permissions.bluechat.filesystem={${table}}`,
      '-c', `permissions.bluechat.network.enabled=${!readOnly}`]
  };
}

/** Antigravity no aísla sus comandos: dentro de su jaula, «bash» es un guion que abre la segunda */
export function agyJail({ binary, dir, workspace, readOnly = false }) {
  const home = os.homedir();
  const session = path.join(home, '.gemini');
  const bwrap = findBwrap();
  const shell = path.join(DATA_DIR, '.tmp', 'jail-bash');
  const script = `#!/bin/sh
exec ${bwrap} --die-with-parent --unshare-user --unshare-pid --bind / / --dev /dev --proc /proc --tmpfs /home --tmpfs '${home}' ${within(dir, '/home') || within(dir, home) ? `--bind '${dir}' '${dir}' ` : ''}--ro-bind ${INNER}/bash ${BASH} -- ${BASH} "$@"
`;
  writeIfChanged(shell, script, 0o755);
  const binds = [[BASH, `${INNER}/bash`], [shell, BASH], [fs.realpathSync(binary), `${INNER}/agy`]];
  const allow = [...new Set([dir, workspace])].flatMap(d => readOnly ? [`read_file(${d})`] : [`read_file(${d})`, `write_file(${d})`]);
  if (!readOnly) allow.push('command(*)');
  return {
    command: process.execPath,
    prefix: [LAUNCHER, ...outerJail({ dir, workspace, session, binds, names: PROJECT_CONFIG.agy }), '--', `${INNER}/agy`],
    env: { ...jailEnv(dir), SHELL: '/bin/bash' },
    permissions: ['--settings', JSON.stringify({ permissions: { allow } }), '--add-dir', workspace]
  };
}

const jailEnv = (dir) => withPython(sandboxEnv(process.env, dir), path.join(dir, '.tmp', 'bin'));
