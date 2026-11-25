/**
 * src/core/memoriaCompartida.js — Memoria compartida para el pool de workers
 * ==========================================================================
 *
 * Los workers no pueden usar el `ctx` directamente: los objetos con cierres
 * (PRNG, especies) no se pueden estructurar-clonar. Lo que sí se comparte es
 * la memoria de los arrays tipados: un `SharedArrayBuffer` por array, sin
 * copiar 10.000 entidades en cada tick.
 *
 * `aCompartida()` DEVUELVE UN ARRAY NUEVO y se lo asigna al dueño original.
 * Por eso hay que llamarla una sola vez, antes de crear los workers: si el
 * array se reasignara después (por ejemplo al crecer el `EntityManager`), los
 * workers quedarían leyendo el buffer viejo.
 *
 * Si el navegador no da SAB (o estamos en Node), las funciones devuelven los
 * arrays originales y la simulación sigue en un solo hilo.
 */

/** @returns {boolean} */
export function soportaCompartida() {
  try {
    return typeof SharedArrayBuffer !== 'undefined';
  } catch {
    return false;
  }
}

/** @returns {boolean} True si el entorno tiene además workers de módulo. */
export function soportaWorkers() {
  return soportaCompartida() && typeof Worker !== 'undefined';
}

/**
 * Copia un array tipado a un `SharedArrayBuffer` del mismo tamaño.
 * @template {Float32Array|Float64Array|Int8Array|Uint8Array|Int16Array|Uint16Array|Int32Array|Uint32Array} T
 * @param {T} array
 * @returns {T}
 */
export function aCompartida(array) {
  if (!soportaCompartida() || array.buffer instanceof SharedArrayBuffer) return array;
  const copia = new array.constructor(new SharedArrayBuffer(array.byteLength));
  copia.set(array);
  return copia;
}

/**
 * Pasa todas las capas tipadas de una grilla a memoria compartida.
 * @param {import('../world/grid.js').Grid} grid
 */
export const CAPAS_GRILLA = [
  'terreno',
  'planta',
  'especiePlanta',
  'ocupante',
  'altura',
  'aguaDist',
  'aguaDirX',
  'aguaDirY',
  'tierraDist',
  'tierraDirX',
  'tierraDirY',
];

export function compartirGrilla(grid) {
  for (const nombre of CAPAS_GRILLA) grid[nombre] = aCompartida(grid[nombre]);
  if (grid.celdasHabitables !== null) grid.celdasHabitables = aCompartida(grid.celdasHabitables);
  return grid;
}

/** Nombres de los arrays SoA del `EntityManager`. */
export const CAPAS_ENTIDAD = [
  'x',
  'y',
  'dirX',
  'dirY',
  'velocidad',
  'genVelocidad',
  'genTamano',
  'genPercepcion',
  'genConsumo',
  'genReproduccion',
  'hambre',
  'sed',
  'deseoRepro',
  'edad',
  'tipo',
  'ticksParaGiro',
  'cooldown',
  'presa',
  'ticksPersecucion',
  'ticksBusqueda',
  'ticksBusquedaAgua',
  'ticksBusquedaDepredador',
  'estado',
  'vivo',
  'moribundo',
];

/**
 * Asegura capacidad y pasa los arrays SoA a memoria compartida.
 * @param {import('../entities/entityManager.js').EntityManager} manager
 * @param {number} capacidad Capacidad fija: así `reservar()` no reasigna nunca.
 */
export function compartirEntidades(manager, capacidad) {
  manager.reservar(capacidad);
  for (const nombre of CAPAS_ENTIDAD) manager[nombre] = aCompartida(manager[nombre]);
  return manager;
}
