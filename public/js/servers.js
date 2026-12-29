// Un solo dominio y varios VPS: el mismo B2Chat corre en todos y se elige en cuál trabajar con un toque.
// nginx (deploy/nginx-b2chat.conf) guarda la elección en una cookie al abrir /vps/<n> y envía todo a ese
// VPS. Cada uno tiene sus chats y su sesión; las cuentas son las mismas.
export const PUBLIC_URL = 'https://b2chat.zer0dev.es';
const COOKIE = 'bluechat_vps';

export const SERVERS = [
  { id: '1', name: 'Blue', desc: 'zer0devps' },
  { id: '2', name: 'Beta', desc: 'zer0cloud' },
  { id: '3', name: 'Delta', desc: 'zer0cloud3' }
];

/** VPS elegido según la cookie; sin ella (o con un valor desconocido), el principal */
export function vpsFromCookie(cookie) {
  const id = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(cookie || '')?.[1];
  return SERVERS.some(s => s.id === id) ? id : SERVERS[0].id;
}

/** Clave de localStorage de la sesión: una por VPS, para que cambiar no cierre la del otro */
export const tokenKeyFor = (id) => (id === SERVERS[0].id ? 'bluechat_token' : `bluechat_token_vps${id}`);

/** Dirección que cambia a ese VPS y, si se indica, abre allí una conversación */
export const vpsPath = (id, sessionId) => `/vps/${id}${sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''}`;

const onPublicSite = () => location.origin === PUBLIC_URL;
const readVps = () => (onPublicSite() ? vpsFromCookie(document.cookie) : SERVERS[0].id);

// El VPS con el que se abrió esta página: otra pestaña puede cambiar la cookie después
const loadedVps = typeof document === 'undefined' ? SERVERS[0].id : readVps();
export const TOKEN_KEY = tokenKeyFor(loadedVps);

/** ¿Otra pestaña ha cambiado de VPS desde que se abrió esta? */
export const serverChanged = () => readVps() !== loadedVps;

/** Hacer una petición al VPS de esta pestaña aunque otra haya elegido uno distinto */
export async function onLoadedServer(request) {
  const chosen = readVps();
  if (chosen === loadedVps) return request();
  const choose = (id) => { document.cookie = `${COOKIE}=${id}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`; };
  choose(loadedVps);
  try {
    return await request();
  } finally {
    choose(chosen);
  }
}

export const currentServer = () => (onPublicSite() ? SERVERS.find(s => s.id === loadedVps) : null);

const esc = (v) => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Filas para elegir VPS dentro de un contenedor */
export function renderServerSwitch(container) {
  if (!container) return;
  const current = currentServer();
  container.innerHTML = SERVERS.map(s => `
    <a class="server-row${current?.id === s.id ? ' current' : ''}" href="${PUBLIC_URL}${esc(vpsPath(s.id))}" data-server="${esc(s.id)}">
      <img class="server-dot server-dot-vps${esc(s.id)}" src="/logo-mark.png?v=2" alt="" aria-hidden="true">
      <span class="server-text"><span class="server-name">${esc(s.name)}</span><span class="server-desc">${esc(s.desc)}</span></span>
      ${current?.id === s.id ? '<span class="server-here">Aquí</span>' : '<svg class="server-go"><use href="#i-chevron-right"/></svg>'}
    </a>`).join('');
  container.querySelectorAll('.server-row.current').forEach(a => a.addEventListener('click', e => e.preventDefault()));
}
