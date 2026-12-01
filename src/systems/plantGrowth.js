/**
 * src/systems/plantGrowth.js — Plantas: crecimiento y autómata celular (T27-T31)
 * ==============================================================================
 *
 * Las plantas NO son entidades: viven en la capa `planta` del `Uint8Array` de
 * la grilla. 65.536 plantas como objetos serían GC destructor; como bytes son
 * 64 KiB y se recorren linealmente.
 *
 * Ciclo de vida (contrato §3):
 *
 *   NADA → SEMILLA → JOVEN → ADULTA → MUERTA → NADA
 *
 * Reglas del autómata (T28/T29/T30):
 * - Una `SEMILLA` en tierra crece a `JOVEN` tras `ticksSemillaAJoven` ticks.
 * - Una `JOVEN` crece a `ADULTA` tras `ticksJovenAAdulta` ticks.
 * - Una `ADULTA` sortea al madurar cuántos pasos esperar y **se expande** a
 *   una celda de tierra vecina vacía al vencer la cuenta (nace una SEMILLA).
 *   La espera media es `1 / probExpansion`, así la tasa es la misma que con
 *   un sorteo por tick pero se llama mucho menos al PRNG.
 * - Una `ADULTA` que cumple `ticksVidaAdulta` ticks **muere por edad** (T30):
 *   pasa a `MUERTA` y al tick siguiente la celda queda como `NADA`. La cuenta
 *   arranca en 0 al llegar a adulta, no desde que nació la semilla.
 * - Fuera de tierra, la planta no se sostiene: pasa a `MUERTA` y al tick
 *   siguiente la celda queda como `NADA`.
 *
 * Determinismo: TODO el azar sale del `ctx.prng` (nada de `Math.random()`).
 * El recorrido es por índices contiguos en orden fijo, así que la misma seed
 * da exactamente el mismo resultado tick a tick.
 *
 * Sin `new` en el bucle: la edad y el buffer de nacimientos son typed arrays
 * que se crean una sola vez y quedan cacheados en el contexto.
 */

import { ESPECIE_PLANTA, PLANTA, TERRENO } from '../world/cell.js';

/**
 * Configuración propia de una especie vegetal.
 * @param {object} config Configuración global (`ctx.config`).
 * @param {number} especie Uno de `ESPECIE_PLANTA`.
 */
function configEspecie(config, especie) {
  return especie === ESPECIE_PLANTA.MICELIO ? config.micelio : config.plantas;
}

/**
 * Regla efectiva de una especie: valor de su configuración, con fallback a la
 * configuración base de plantas (pasto/global) para claves compartidas.
 * @param {object} config
 * @param {number} especie Uno de `ESPECIE_PLANTA`.
 * @param {string} clave
 */
function regla(config, especie, clave) {
  const cfg = configEspecie(config, especie);
  if (cfg !== undefined && cfg[clave] !== undefined) return cfg[clave];
  return config.plantas[clave];
}

/** Devuelve la especie de una celda (grillas viejas/sin capa ⇒ pasto). */
function especieEn(grid, i) {
  return grid.especiePlanta === undefined ? ESPECIE_PLANTA.PASTO : grid.especiePlanta[i];
}

/** Tope de la espera entre expansiones: la capa es `Int16Array` (32767 máx). */
const MAX_ESPERA_EXPANSION = 32767;

/**
 * Plan de expansión de una especie para este paso del autómata.
 *
 * En vez de tirar `prng.float()` por cada adulta en cada tick, la adulta
 * sortea **una vez** cuántos pasos esperar hasta su próxima expansión. Así la
 * tasa media se mantiene (`1 / probExpansion`) y el PRNG se llama ~12 veces
 * menos en un mapa lleno.
 *
 * `modo`:
 * - `0`: nunca se expande (`probExpansion <= 0`).
 * - `1`: se expande en cada paso (`probExpansion >= 1`).
 * - `2`: cuenta atrás aleatoria en `[min, max)`.
 *
 * @param {object} config
 * @param {number} especie Uno de `ESPECIE_PLANTA`.
 * @param {number} dispersion Fracción de la media usada como jitter (0..1).
 * @returns {{modo: number, min: number, max: number}}
 */
function planExpansion(config, especie, dispersion) {
  const probabilidad = regla(config, especie, 'probExpansion');
  if (!(probabilidad > 0)) return { modo: 0, min: 0, max: 0 };
  if (probabilidad >= 1) return { modo: 1, min: 0, max: 0 };

  const espera = 1 / probabilidad;
  const min = Math.min(
    MAX_ESPERA_EXPANSION,
    Math.max(1, Math.round(espera * (1 - dispersion))),
  );
  // `int(min, max)` excluye el máximo: +1 para que la media quede en `espera`.
  const max = Math.min(
    MAX_ESPERA_EXPANSION + 1,
    Math.max(min + 1, Math.round(espera * (1 + dispersion)) + 1),
  );
  return { modo: 2, min, max };
}

/** Desplazamientos ortogonales (vecindad 4), en orden fijo. */
const VECINOS_4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** Desplazamientos con diagonales (vecindad 8), en orden fijo. */
const VECINOS_8 = [...VECINOS_4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

/**
 * Devuelve (y crea la primera vez) la capa de edad de las plantas.
 * Es un `Int32Array` paralelo a la grilla: cuántos ticks lleva la celda en
 * su estado actual. Se reinicia a 0 en cada cambio de estado.
 *
 * No es `Uint8Array`: con vidas de varios minutos el contador de un byte
 * desbordaría a 0 en 256 ticks y la planta nunca envejecería.
 * @param {object} ctx
 * @returns {Int32Array}
 */
export function asegurarConteo(ctx, grid) {
  if (!grid) return;
  // Si los contadores no coinciden con la lista activa, recalcular (cubre
  // ediciones manuales de la grilla en tests).
  const activos = ctx._nActivas ?? 0;
  const contados = (ctx._pastoVivos ?? 0) + (ctx._micelioVivos ?? 0) + (ctx._plantasMuertas ?? 0);
  const inconsistente = ctx._pastoVivos === undefined || ctx._activas === undefined || contados !== activos;
  if (ctx._plantasGridTotal !== grid.total || inconsistente) {
    let pasto = 0;
    let micelio = 0;
    let muertas = 0;
    const planta = grid.planta;
    const especies = grid.especiePlanta;
    for (let i = 0; i < grid.total; i++) {
      const e = planta[i];
      if (e === PLANTA.NADA) continue;
      if (e === PLANTA.MUERTA) {
        muertas++;
        continue;
      }
      if (especies !== undefined && especies[i] === ESPECIE_PLANTA.MICELIO) micelio++;
      else pasto++;
    }
    ctx._pastoVivos = pasto;
    ctx._micelioVivos = micelio;
    ctx._plantasMuertas = muertas;
    ctx._plantasGridTotal = grid.total;
  }
}

export function asegurarActivas(ctx, grid) {
  if (!grid) return;
  let need = ctx._activas === undefined || ctx._posActiva === undefined || ctx._activas.length !== grid.total || ctx._activasGridTotal !== grid.total;
  // Detectar ediciones manuales (tests) en grillas pequeñas sin coste en producción.
  if (!need && grid.total <= 10000) {
    const contados = (ctx._pastoVivos ?? 0) + (ctx._micelioVivos ?? 0) + (ctx._plantasMuertas ?? 0);
    if (contados !== ctx._nActivas) need = true;
    else {
      // verificar que la lista apunte a celdas no-NADA
      for (let v = 0; v < ctx._nActivas; v++) {
        if (grid.planta[ctx._activas[v]] === PLANTA.NADA) { need = true; break; }
      }
    }
  }
  if (need) {
    ctx._activas = new Int32Array(grid.total);
    ctx._posActiva = new Int32Array(grid.total);
    ctx._posActiva.fill(-1);
    ctx._nActivas = 0;
    const planta = grid.planta;
    for (let i = 0; i < grid.total; i++) {
      if (planta[i] !== PLANTA.NADA) {
        ctx._posActiva[i] = ctx._nActivas;
        ctx._activas[ctx._nActivas++] = i;
      }
    }
    ctx._activasGridTotal = grid.total;
  } else if (ctx._activasGridTotal !== grid.total) {
    ctx._posActiva.fill(-1);
    ctx._nActivas = 0;
    const planta = grid.planta;
    for (let i = 0; i < grid.total; i++) {
      if (planta[i] !== PLANTA.NADA) {
        ctx._posActiva[i] = ctx._nActivas;
        ctx._activas[ctx._nActivas++] = i;
      }
    }
    ctx._activasGridTotal = grid.total;
  }
}

function capaEdad(ctx) {
  if (ctx._edadPlantas === undefined || ctx._edadPlantas.length !== ctx.grid.total) {
    ctx._edadPlantas = new Int32Array(ctx.grid.total);
  }
  return ctx._edadPlantas;
}

/**
 * Capa de cuenta atrás hasta la próxima expansión de cada celda.
 * `Int16Array` porque la espera máxima útil ronda la decena de ticks: 2 bytes
 * por celda (2048² ⇒ 8 MiB) en vez de los 4 de un `Int32Array`.
 * @param {object} ctx
 * @returns {Int16Array}
 */
function capaTicksExpansion(ctx) {
  if (ctx._ticksExpansion === undefined || ctx._ticksExpansion.length !== ctx.grid.total) {
    ctx._ticksExpansion = new Int16Array(ctx.grid.total);
  }
  return ctx._ticksExpansion;
}

/**
 * Siembra la vegetación inicial sobre las celdas de tierra (T31).
 *
 * Siembra **exactamente** `cantidad` semillas en celdas de tierra elegidas al
 * azar. Si no se indica cantidad, usa `config.entidadesEstaticas.poblacionInicial`.
 * En todos los casos todo el azar sale de `ctx.prng`, así que la misma seed
 * da el mismo mapa.
 *
 * @param {object} ctx Contexto con `{ prng, grid, config }`.
 * @param {number} [cantidad] Semillas exactas deseadas (se limita a las celdas de tierra).
 */
export function sembrarVegetacion(ctx, cantidad) {
  const { grid, prng } = ctx;
  if (!grid) return;

  grid.planta.fill(PLANTA.NADA);
  // La capa de especie puede no existir en una grilla creada antes de F8.
  grid.especiePlanta?.fill(ESPECIE_PLANTA.PASTO);

  if (cantidad === undefined || cantidad === null) {
    cantidad = ctx.config.entidadesEstaticas.poblacionInicial;
  }

  {
    // Array de celdas de tierra, cacheado y rellenado en cada generación.
    // Se reutiliza en vez de crear uno nuevo por mapa (misma regla que el
    // resto del sistema: sin `new` en el bucle caliente).
    if (ctx._tierras === undefined || ctx._tierras.length !== grid.total) {
      ctx._tierras = new Int32Array(grid.total);
    }
    const tierras = ctx._tierras;
    let n = 0;
    for (let i = 0; i < grid.total; i++) {
      if (grid.terreno[i] === TERRENO.TIERRA) tierras[n++] = i;
    }

    const aSembrar = Math.min(Math.max(0, Math.floor(cantidad)), n);
    const fraccionMicelio = ctx.config.micelio.fraccionInicial;
    // Fisher-Yates parcial: solo se barajan las primeras `aSembrar` posiciones.
    // Cada celda elegida se siembra una sola vez (sin duplicados).
    for (let k = 0; k < aSembrar; k++) {
      const j = k + prng.int(0, n - k);
      const temporal = tierras[k];
      tierras[k] = tierras[j];
      tierras[j] = temporal;
      const destino = tierras[k];
      grid.planta[destino] = PLANTA.SEMILLA;
      if (grid.especiePlanta !== undefined && prng.float() < fraccionMicelio) {
        grid.especiePlanta[destino] = ESPECIE_PLANTA.MICELIO;
      }
    }
  }

  // La vegetación regenerada arranca con edad 0 y sin esperas pendientes.
  capaEdad(ctx).fill(0);
  capaTicksExpansion(ctx).fill(0);
  asegurarConteo(ctx, grid);
  asegurarActivas(ctx, grid);
}

/**
 * Avanza el autómata de vegetación un tick (T28/T29/T30).
 *
 * La expansión se escribe en un buffer de nacimientos y se aplica al final,
 * para no procesar en el mismo tick a las plantas recién nacidas (lo que
 * daría un crecimiento en cascada dependiente del orden de recorrido).
 *
 * @param {object} ctx Contexto con `{ prng, grid, config }`.
 * @returns {number} Cuántas semillas nuevas nacieron por expansión este tick.
 */
export function pasoVegetacion(ctx) {
  const { grid, prng } = ctx;
  if (!grid) return 0;

  asegurarActivas(ctx, grid);
  asegurarConteo(ctx, grid);

  // Mapa sin plantas vivas ni materia muerta: no hay nada que actualizar.
  if (ctx._pastoVivos + ctx._micelioVivos === 0 && ctx._plantasMuertas === 0) {
    return 0;
  }

  const config = ctx.config;
  const umbralVecindadDiagonal = config.entidadesEstaticas.umbralVecindadDiagonal;
  const total = grid.total;
  const ancho = grid.ancho;
  const alto = grid.alto;
  const terreno = grid.terreno;
  const planta = grid.planta;
  const especies = grid.especiePlanta;
  const edades = capaEdad(ctx);
  const esperas = capaTicksExpansion(ctx);
  const dispersion = config.entidadesEstaticas.dispersionExpansion ?? 0.5;
  const expPasto = planExpansion(config, ESPECIE_PLANTA.PASTO, dispersion);
  const expMicelio = planExpansion(config, ESPECIE_PLANTA.MICELIO, dispersion);

  if (ctx._bufferPlantas === undefined || ctx._bufferPlantas.length !== total) {
    ctx._bufferPlantas = new Int32Array(total);
  }
  const buffer = ctx._bufferPlantas;
  let nacimientos = 0;

  const activas = ctx._activas;
  const pos = ctx._posActiva;
  const antes = ctx._nActivas;
  const remover = [];
  const agregar = [];
  for (let k = 0; k < antes; k++) {
    const i = activas[k];
    if (i < 0 || i >= grid.total) continue;
    const estado = planta[i];
    if (estado === 0) continue; // PLANTA.NADA
    if (estado === PLANTA.MUERTA) {
      // La materia muerta se descompone: la celda vuelve a estar disponible.
      planta[i] = PLANTA.NADA;
      edades[i] = 0;
      esperas[i] = 0;
      if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
      ctx._plantasMuertas = Math.max(0, ctx._plantasMuertas - 1);
      remover.push(i);
      continue;
    }

    // Fuera de tierra la planta no puede sostenerse (T28/T30).
    if (terreno[i] !== TERRENO.TIERRA) {
      const tipoMuerte = especieEn(grid, i);
      if (tipoMuerte === ESPECIE_PLANTA.MICELIO) ctx._micelioVivos = Math.max(0, ctx._micelioVivos - 1);
      else ctx._pastoVivos = Math.max(0, ctx._pastoVivos - 1);
      ctx._plantasMuertas++;
      planta[i] = PLANTA.MUERTA;
      edades[i] = 0;
      esperas[i] = 0;
      if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
      continue;
    }

    // F8/T65: las reglas dependen de la especie de la celda.
    const tipo = especieEn(grid, i);

    if (estado === PLANTA.SEMILLA) {
      if (++edades[i] >= regla(config, tipo, 'ticksSemillaAJoven')) {
        planta[i] = PLANTA.JOVEN;
        edades[i] = 0;
      }
    } else if (estado === PLANTA.JOVEN) {
      if (++edades[i] >= regla(config, tipo, 'ticksJovenAAdulta')) {
        planta[i] = PLANTA.ADULTA;
        edades[i] = 0;
        // Al llegar a adulta se sortea UNA vez cuánto esperar para expandirse.
        // `0` en modo 1 es "expandir ya"; en modo 0 no importa.
        const plan = tipo === ESPECIE_PLANTA.MICELIO ? expMicelio : expPasto;
        esperas[i] = plan.modo === 2 ? prng.int(plan.min, plan.max) : 0;
      }
    } else {
      // ADULTA: envejece desde que llegó a adulta (T30).
      if (++edades[i] >= regla(config, tipo, 'ticksVidaAdulta')) {
        if (tipo === ESPECIE_PLANTA.MICELIO) ctx._micelioVivos = Math.max(0, ctx._micelioVivos - 1);
        else ctx._pastoVivos = Math.max(0, ctx._pastoVivos - 1);
        ctx._plantasMuertas++;
        planta[i] = PLANTA.MUERTA;
        edades[i] = 0;
        esperas[i] = 0;
        if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
        continue;
      }

      // ADULTA: intenta colonizar una vecina con su propia vecindad.
      const plan = tipo === ESPECIE_PLANTA.MICELIO ? expMicelio : expPasto;
      let intentar = false;
      if (plan.modo === 1) {
        intentar = true;
      } else if (plan.modo === 2) {
        let t = esperas[i];
        if (t > 0) t--;
        if (t <= 0) {
          intentar = true;
          // Próxima espera sorteada antes del intento: si no hay vecina libre
          // igualmente hay que esperar otro intervalo.
          esperas[i] = prng.int(plan.min, plan.max);
        } else {
          esperas[i] = t;
        }
      }

      if (intentar) {
        const vecinos =
          regla(config, tipo, 'radioExpansion') >= umbralVecindadDiagonal ? VECINOS_8 : VECINOS_4;
        const destino = buscarVecinaLibre(
          i,
          ancho,
          alto,
          terreno,
          planta,
          especies,
          vecinos,
          prng,
          tipo,
          regla(config, tipo, 'probDesplazamiento'),
        );
        if (destino !== -1 && nacimientos < buffer.length) {
          // `destino >= 0`: celda libre. `-2 - j`: desplaza al pasto de `j`.
          const desplaza = destino < -1;
          const j = desplaza ? -2 - destino : destino;
          // Reserva INMEDIATA: sin esto dos adultas pueden elegir la misma
          // vecina, `nacimientos` cuenta 2 y el mapa termina con 1 semilla.
          const prevPlanta = planta[j];
          const prevTipo = especies !== undefined ? especies[j] : ESPECIE_PLANTA.PASTO;
          planta[j] = PLANTA.SEMILLA;
          edades[j] = 0;
          esperas[j] = 0;
          if (especies !== undefined) especies[j] = tipo;
          if (desplaza) ctx.desplazamientos = (ctx.desplazamientos ?? 0) + 1;
          buffer[nacimientos++] = j;

          // Contadores incrementales: la nueva semilla suma; si reemplaza
          // a una planta viva o muerta, resta lo correspondiente.
          if (prevPlanta === PLANTA.MUERTA) {
            ctx._plantasMuertas = Math.max(0, ctx._plantasMuertas - 1);
          } else if (prevPlanta !== PLANTA.NADA) {
            if (prevTipo === ESPECIE_PLANTA.MICELIO) ctx._micelioVivos = Math.max(0, ctx._micelioVivos - 1);
            else ctx._pastoVivos = Math.max(0, ctx._pastoVivos - 1);
          }
          if (tipo === ESPECIE_PLANTA.MICELIO) ctx._micelioVivos++;
          else ctx._pastoVivos++;
          if (prevPlanta === PLANTA.NADA) agregar.push(j);
        }
      }
    }
  }

  // Aplicar remociones (swap-remove) de celdas que quedaron en NADA.
  for (let r = 0; r < remover.length; r++) {
    const i = remover[r];
    const p = pos[i];
    if (p === -1) continue;
    const last = activas[--ctx._nActivas];
    activas[p] = last;
    if (last !== i) pos[last] = p;
    pos[i] = -1;
  }

  // Aplicar adiciones de nuevas semillas.
  for (let a = 0; a < agregar.length; a++) {
    const j = agregar[a];
    if (pos[j] !== -1) continue;
    pos[j] = ctx._nActivas;
    activas[ctx._nActivas++] = j;
  }

  return nacimientos;
}

/**
 * Busca una celda vecina de tierra y vacía para una semilla nueva.
 * Arranca en un vecino al azar y recorre en círculo, así la expansión no
 * siempre va hacia el mismo lado (lo que daría crecimiento en cruz).
 * @returns {number} Índice plano de la vecina elegida, o -1 si no hay.
 */
function buscarVecinaLibre(
  i,
  ancho,
  alto,
  terreno,
  planta,
  especies,
  vecinos,
  prng,
  tipo,
  probDesplazamiento,
) {
  const x = i % ancho;
  const y = (i / ancho) | 0;
  const inicio = prng.int(0, vecinos.length);

  for (let n = 0; n < vecinos.length; n++) {
    const [dx, dy] = vecinos[(inicio + n) % vecinos.length];
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= ancho || ny >= alto) continue;
    const j = ny * ancho + nx;
    if (terreno[j] !== TERRENO.TIERRA) continue;
    if (planta[j] !== PLANTA.NADA) continue;
    return j;
  }

  // T66: competencia territorial. Si no hay celda libre, el micelio puede
  // arrebatarle una celda al pasto. Se codifica como `-2 - j` para no crear
  // objetos en el bucle (un entero negativo no puede confundirse con un índice).
  if (tipo !== ESPECIE_PLANTA.MICELIO || probDesplazamiento <= 0 || especies === undefined) {
    return -1;
  }
  const inicioDesplazamiento = prng.int(0, vecinos.length);
  for (let n = 0; n < vecinos.length; n++) {
    const [dx, dy] = vecinos[(inicioDesplazamiento + n) % vecinos.length];
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= ancho || ny >= alto) continue;
    const j = ny * ancho + nx;
    if (terreno[j] !== TERRENO.TIERRA) continue;
    if (especies[j] !== ESPECIE_PLANTA.PASTO) continue;
    if (planta[j] === PLANTA.NADA || planta[j] === PLANTA.MUERTA) continue;
    if (prng.float() >= probDesplazamiento) continue;
    return -2 - j;
  }
  return -1;
}

/**
 * Un herbívoro muerde la planta de una celda (T37).
 *
 * El contrato §2 dice que P2 **no** escribe la capa `planta`. Por eso el
 * bocado no se hace desde la IA: se pide por acá, que es la API del sistema
 * de vegetación. La planta desaparece (`NADA`) y devolvemos si el bocado se
 * pudo hacer (hubo una planta comestible).
 *
 * @param {object} ctx
 * @param {number} indice Índice plano `y * ancho + x` de la celda.
 * @returns {boolean} `true` si hubo planta comestible y se consumió.
 */
export function comerPlanta(ctx, indice) {
  const grid = ctx.grid;
  if (!grid) return false;

  const estado = grid.planta[indice];
  if (estado !== PLANTA.ADULTA && estado !== PLANTA.JOVEN) return false;

  asegurarConteo(ctx, grid);
  asegurarActivas(ctx, grid);
  const tipo = especieEn(grid, indice);
  if (tipo === ESPECIE_PLANTA.MICELIO) ctx._micelioVivos = Math.max(0, ctx._micelioVivos - 1);
  else ctx._pastoVivos = Math.max(0, ctx._pastoVivos - 1);

  // remover de lista activa
  const pos = ctx._posActiva;
  const activas = ctx._activas;
  const p = pos[indice];
  if (p !== -1) {
    const last = activas[--ctx._nActivas];
    activas[p] = last;
    if (last !== indice) pos[last] = p;
    pos[indice] = -1;
  }

  grid.planta[indice] = PLANTA.NADA;
  if (grid.especiePlanta !== undefined) grid.especiePlanta[indice] = ESPECIE_PLANTA.PASTO;
  capaEdad(ctx)[indice] = 0;
  capaTicksExpansion(ctx)[indice] = 0;

  return true;
}

/**
 * Cuenta las celdas con vegetación viva (cualquier estado salvo NADA/MUERTA).
 * @param {object} ctx
 * @returns {number}
 */
export function contarPlantas(ctx) {
  const grid = ctx.grid;
  if (!grid) return 0;
  const planta = grid.planta;
  let n = 0;
  for (let i = 0; i < grid.total; i++) {
    const e = planta[i];
    if (e !== PLANTA.NADA && e !== PLANTA.MUERTA) n++;
  }
  return n;
}

/**
 * Cuenta las plantas vivas separadas por especie (F8/T65) y los desplazamientos
 * acumulados (T66). Devuelve un objeto nuevo: se llama desde la UI, una vez
 * por segundo, nunca desde el bucle caliente.
 * @param {object} ctx
 * @returns {{pasto: number, micelio: number, desplazamientos: number}}
 */
export function contarPlantasPorEspecie(ctx) {
  const grid = ctx.grid;
  const resultado = { pasto: 0, micelio: 0, desplazamientos: ctx?.desplazamientos ?? 0 };
  if (!grid) return resultado;
  const planta = grid.planta;
  for (let i = 0; i < grid.total; i++) {
    const e = planta[i];
    if (e === PLANTA.NADA || e === PLANTA.MUERTA) continue;
    if (especieEn(grid, i) === ESPECIE_PLANTA.MICELIO) resultado.micelio++;
    else resultado.pasto++;
  }
  return resultado;
}
