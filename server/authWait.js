import { setTimeout as delay } from 'node:timers/promises';

export const AUTH_WAIT_MS = 2 * 60 * 1000;

/**
 * Repite una renovación de sesión mientras falle por algo pasajero (red, proveedor caído), para que la tarea
 * que espera siga sola en cuanto se recupere. Devuelve el último resultado.
 * @param {() => Promise<any>} attempt - Un intento de renovación
 * @param {(result: any) => boolean} isTemporary - ¿Ese resultado merece otro intento?
 */
export async function retryWhileTemporary(attempt, isTemporary, { isCanceled = () => false, waitMs = AUTH_WAIT_MS, retryMs = 3000 } = {}) {
  const deadline = Date.now() + waitMs;
  let result = await attempt();
  while (isTemporary(result) && !isCanceled() && Date.now() < deadline) {
    await delay(retryMs);
    if (isCanceled()) break;
    result = await attempt();
  }
  return result;
}
