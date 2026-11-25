/**
 * src/core/workerPool.js — Pool de workers de simulación
 * ======================================================
 *
 * Orquesta N `simWorker.js`. El hilo principal sigue siendo el dueño del
 * tick: envía una fase, espera a los N workers, aplica los eventos devueltos
 * (siempre en orden de índice de worker) y pasa a la fase siguiente.
 *
 * No se usa `Atomics.wait` en el main: los navegadores lo prohíben en el hilo
 * principal. La sincronización es por `postMessage` + Promesas.
 *
 * Los workers leen y escriben DIRECTAMENTE los arrays del `EntityManager` y
 * de la `Grid` (SharedArrayBuffer). Cada tick se copia solo la lista de ids
 * vivos (40 KB con 10.000 entidades) y se devuelven los eventos anotados.
 */

import { CONFIG } from '../config.js';
import { aCompartida, CAPAS_ENTIDAD, CAPAS_GRILLA, compartirEntidades, compartirGrilla, soportaWorkers } from './memoriaCompartida.js';
import { muertesDe, nacimientosDe } from '../systems/eventos.js';

/** @returns {number} Cantidad de workers a crear (1 = modo clásico). */
function cantidadWorkers() {
  const configurado = CONFIG.multinucleo.workers;
  if (configurado >= 1) return Math.min(configurado, CONFIG.multinucleo.maxWorkers);
  if (configurado === 0 && soportaWorkers()) {
    const nucleos = navigator.hardwareConcurrency ?? 2;
    return Math.max(1, Math.min(CONFIG.multinucleo.maxWorkers, nucleos - 1));
  }
  return 1;
}

export class WorkerPool {
  /**
   * @param {object} ctx Contexto de simulación ya sembrado.
   * @param {number} cantidad
   */
  constructor(ctx, cantidad) {
    this.ctx = ctx;
    this.cantidad = cantidad;
    this.activo = false;
    /** @type {Worker[]} */
    this.workers = [];
    this.seed = ctx.prng.getState();
  }

  /**
   * Crea el pool y espera a que todos los workers estén listos.
   * Devuelve `null` si el entorno no puede usar workers.
   * @param {object} ctx
   * @returns {Promise<WorkerPool|null>}
   */
  static async crear(ctx) {
    const cantidad = cantidadWorkers();
    if (cantidad <= 1 || !soportaWorkers()) return null;

    const pool = new WorkerPool(ctx, cantidad);
    try {
      compartirEntidades(ctx.entidades, CONFIG.entidades.maxEntidades);
      compartirGrilla(ctx.grid);
      ctx._plantaMascara = aCompartida(ctx._plantaMascara);
      ctx._edadPlantas = aCompartida(ctx._edadPlantas);

      const entidades = {};
      for (const nombre of CAPAS_ENTIDAD) entidades[nombre] = ctx.entidades[nombre];
      const grid = {};
      for (const nombre of CAPAS_GRILLA) grid[nombre] = ctx.grid[nombre];

      const inicial = {
        cmd: 'init',
        indice: 0,
        cantidadWorkers: cantidad,
        capacidad: ctx.entidades.capacidad,
        mundo: ctx.mundo,
        config: ctx.config,
        seed: pool.seed,
        entidades,
        grid,
        mascara: ctx._plantaMascara,
        edades: ctx._edadPlantas,
      };

      const listos = [];
      for (let i = 0; i < cantidad; i++) {
        const worker = new Worker(new URL('./simWorker.js', import.meta.url), { type: 'module' });
        worker.onerror = (error) => {
          console.error('Worker de simulación:', error.message);
          pool.activo = false;
        };
        pool.workers.push(worker);
        listos.push(
          new Promise((resolve, reject) => {
            worker.addEventListener('message', function listo(evento) {
              if (evento.data.cmd !== 'listo') return;
              worker.removeEventListener('message', listo);
              resolve();
            });
            worker.addEventListener('error', (error) => reject(error), { once: true });
          }),
        );
        worker.postMessage({ ...inicial, indice: i });
      }
      await Promise.all(listos);
      pool.activo = true;
      return pool;
    } catch (error) {
      console.error('No se pudo iniciar el pool de workers:', error);
      pool.cerrar();
      return null;
    }
  }

  /**
   * Ejecuta una fase en todos los workers y espera las N respuestas.
   * @param {'ia'|'vegetacion'} fase
   * @param {number} tick
   * @param {object} extras
   * @returns {Promise<object[]>} Resultados ordenados por índice de worker.
   */
  _fase(fase, tick, extras) {
    return new Promise((resolve, reject) => {
      /** @type {object[]} */
      const resultados = new Array(this.cantidad);
      let recibidos = 0;
      const limpiar = () => {
        for (const worker of this.workers) worker.removeEventListener('message', alMensaje);
      };
      const alMensaje = (evento) => {
        const datos = evento.data;
        if (datos.cmd === 'error') {
          this.activo = false;
          limpiar();
          reject(new Error(`Worker ${datos.fase}: ${datos.mensaje}`));
          return;
        }
        if (datos.cmd !== 'hecho' || datos.fase !== fase || datos.tick !== tick) return;
        if (resultados[datos.indice] !== undefined) return;
        resultados[datos.indice] = datos;
        if (++recibidos === this.cantidad) {
          limpiar();
          resolve(resultados);
        }
      };
      for (const worker of this.workers) worker.addEventListener('message', alMensaje);
      for (const worker of this.workers) worker.postMessage({ ...extras, cmd: fase, tick });
    });
  }

  /**
   * Fase de IA. Copia los eventos de vuelta al ctx para que las funciones
   * existentes (`aplicarMuertes`, `aplicarNacimientos`) sigan siendo las
   * únicas que dan de alta y baja a las entidades.
   * @param {object} ctx
   * @param {number} dt
   */
  async pasoEntidades(ctx, dt) {
    const vivos = Int32Array.from(ctx.entidades.vivos);
    const resultados = await this._fase('ia', ctx.tick, { dt, vivos });

    const muertos = muertesDe(ctx);
    const nacimientos = nacimientosDe(ctx);
    muertos.length = 0;
    nacimientos.length = 0;
    for (const causa of Object.keys(ctx.muertesPorCausa)) ctx.muertesPorCausa[causa] = 0;

    for (const resultado of resultados) {
      for (const id of resultado.muertos) muertos.push(id);
      const eventos = resultado.nacimientos;
      for (let i = 0; i < eventos.length; i++) nacimientos.push(eventos[i]);
      for (const causa of Object.keys(ctx.muertesPorCausa)) {
        ctx.muertesPorCausa[causa] += resultado.causas?.[causa] ?? 0;
      }
    }
  }

  /** Fase de vegetación. Suma los conteos parciales de los workers. */
  async pasoVegetacion(ctx) {
    const resultados = await this._fase('vegetacion', ctx.tick, {});
    let pasto = 0;
    let micelio = 0;
    let desplazamientos = 0;
    let nacidas = 0;
    for (const resultado of resultados) {
      pasto += resultado.pasto;
      micelio += resultado.micelio;
      desplazamientos += resultado.desplazamientos;
      nacidas += resultado.nacidas;
    }
    ctx.desplazamientos = (ctx.desplazamientos ?? 0) + desplazamientos;
    ctx._conteoPlantas = {
      pasto,
      micelio,
      desplazamientos: ctx.desplazamientos,
      tick: ctx.tick,
    };
    ctx.plantasNacidas = nacidas;
  }

  /** Detiene todos los workers. */
  cerrar() {
    for (const worker of this.workers) {
      try {
        worker.postMessage({ cmd: 'cerrar' });
        worker.terminate();
      } catch {
        // Ya estaba cerrado.
      }
    }
    this.workers.length = 0;
    this.activo = false;
  }
}
