/**
 * src/core/simWorker.js — Hilo de simulación
 * ==========================================
 *
 * Un worker procesa una PARTICIÓN de las entidades y una PARTICIÓN de la
 * máscara de vegetación. No tiene un `ctx` propio con estado global: recibe
 * los arrays tipados compartidos (SharedArrayBuffer) en `init` y construye
 * alrededor un ctx equivalente al del hilo principal.
 *
 * Determinismo: el azar NO sale del PRNG del main (ese se deja para las fases
 * que siguen en el main). Cada worker usa `ctx.prng.fork(indice + 1)`, así que
 * la misma seed y el mismo número de workers dan siempre la misma corrida.
 * El orden de los eventos se reconstruye en el main por índice de worker, no
 * por orden de llegada de los mensajes.
 *
 * Dos reglas que evitan condiciones de carrera:
 * - El hash es LOCAL de cada worker: se reconstruye antes de mover a nadie,
 *   así que todos ven las posiciones del cierre del tick anterior.
 * - Cada worker escribe solo su rango de palabras de la máscara de plantas,
 *   incluidas las semillas que crea. No hay dos hilos escribiendo la misma
 *   palabra y por eso no hacen falta Atomics en la máscara.
 */

import { PRNG } from './prng.js';
import { crearContexto } from './contexto.js';
import { EntityManager } from '../entities/entityManager.js';
import { Grid } from '../world/grid.js';
import { SpatialHash } from '../systems/spatialHash.js';
import { actualizarEntidad } from '../systems/simulacion.js';
import { pasoVegetacion } from '../systems/plantGrowth.js';

/** @type {object|null} */
let ctx = null;
let indice = 0;
let cantidadWorkers = 1;

function inicializar(datos) {
  indice = datos.indice;
  cantidadWorkers = datos.cantidadWorkers;

  const manager = new EntityManager(datos.capacidad);
  Object.assign(manager, datos.entidades);
  manager.libres = [];
  manager.vivos = [];
  manager.porTipo = new Map();
  manager._especie = [];

  const grid = new Grid(datos.mundo.ancho, datos.mundo.alto);
  Object.assign(grid, datos.grid);

  const prng = new PRNG(datos.seed).fork(indice + 1);
  ctx = crearContexto({ prng, mundo: datos.mundo, config: datos.config });
  ctx.entidades = manager;
  ctx.grid = grid;
  ctx.hash = new SpatialHash(manager, datos.mundo.ancho, datos.mundo.alto, datos.config.percepcion.celdaHash);
  ctx._plantaMascara = datos.mascara;
  ctx._edadPlantas = datos.edades;
}

function faseEntidades(datos) {
  const a = ctx.entidades;
  ctx.tick = datos.tick;
  a.vivos = datos.vivos;
  ctx._muertos = [];
  ctx._nacimientos = [];
  // El hash se construye ANTES de mover: todos los workers ven el mismo
  // estado observable del tick anterior.
  ctx.hash.reconstruirDesde(datos.vivos);

  for (let k = indice; k < datos.vivos.length; k += cantidadWorkers) {
    const id = datos.vivos[k];
    if (!a.vivo[id]) continue;
    if (a.moribundo[id] === 1) continue;
    actualizarEntidad(id, datos.dt, ctx);
  }

  self.postMessage({
    cmd: 'hecho',
    indice,
    fase: 'ia',
    tick: datos.tick,
    muertos: Int32Array.from(ctx._muertos),
    nacimientos: Int32Array.from(ctx._nacimientos),
    causas: { ...ctx.muertesPorCausa },
  });
}

function faseVegetacion(datos) {
  ctx.tick = datos.tick;
  const palabras = ctx._plantaMascara.length;
  const porWorker = Math.ceil(palabras / cantidadWorkers);
  const palabraInicio = indice * porWorker;
  const palabraFin = Math.min(palabras, palabraInicio + porWorker);

  const nacidas = pasoVegetacion(ctx, { palabraInicio, palabraFin });
  const conteo = ctx._conteoPlantas ?? { pasto: 0, micelio: 0 };

  self.postMessage({
    cmd: 'hecho',
    indice,
    fase: 'vegetacion',
    tick: datos.tick,
    pasto: conteo.pasto,
    micelio: conteo.micelio,
    desplazamientos: ctx.desplazamientos ?? 0,
    nacidas,
  });
}

self.onmessage = (evento) => {
  const datos = evento.data;
  try {
    if (datos.cmd === 'init') {
      inicializar(datos);
      self.postMessage({ cmd: 'listo' });
    } else if (datos.cmd === 'ia') {
      faseEntidades(datos);
    } else if (datos.cmd === 'vegetacion') {
      faseVegetacion(datos);
    } else if (datos.cmd === 'cerrar') {
      self.close();
    }
  } catch (error) {
    self.postMessage({
      cmd: 'error',
      fase: datos.cmd,
      mensaje: error?.stack ?? String(error),
    });
  }
};
