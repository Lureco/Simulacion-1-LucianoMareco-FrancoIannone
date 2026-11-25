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
 * - Una `ADULTA` intenta **expandirse** a una celda de tierra vecina vacía
 *   con probabilidad `probExpansion` por tick (nace una SEMILLA).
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
function capaEdad(ctx) {
  if (ctx._edadPlantas === undefined || ctx._edadPlantas.length !== ctx.grid.total) {
    ctx._edadPlantas = new Int32Array(ctx.grid.total);
  }
  return ctx._edadPlantas;
}

/**
 * Máscara de celdas con vegetación (viva o muerta), un bit por celda.
 *
 * El mundo de 2048×2048 tiene 4,19 M celdas: recorrerlas todas en cada tick
 * para encontrar unas decenas de miles de plantas es desperdicio. La máscara
 * permite saltar los bloques de 32 celdas vacías y recorrer solo las activas,
 * en orden de índice ascendente (el mismo que el barrido original, así que
 * el PRNG se consume en el mismo orden).
 *
 * Se reconstruye desde `grid.planta` la primera vez y al cambiar de grilla.
 * @param {object} ctx
 * @returns {Uint32Array}
 */
function capaMascara(ctx) {
  const total = ctx.grid.total;
  const palabras = (total + 31) >>> 5;
  if (ctx._plantaMascara === undefined || ctx._plantaMascara.length !== palabras) {
    const mascara = new Uint32Array(palabras);
    const planta = ctx.grid.planta;
    for (let i = 0; i < total; i++) {
      if (planta[i] !== PLANTA.NADA) mascara[i >>> 5] |= 1 << (i & 31);
    }
    ctx._plantaMascara = mascara;
  }
  return ctx._plantaMascara;
}

/**
 * Vista `Int32Array` de la máscara para operaciones Atomics. Se cachea por
 * array: crear una vista nueva en cada planta sería más caro que la carrera
 * que queremos evitar.
 * @param {Uint32Array} mascara
 * @returns {Int32Array}
 */
function vistaAtomica(mascara) {
  let vista = VISTAS_ATOMICAS.get(mascara);
  if (vista === undefined) {
    vista = new Int32Array(mascara.buffer, mascara.byteOffset, mascara.length);
    VISTAS_ATOMICAS.set(mascara, vista);
  }
  return vista;
}
const VISTAS_ATOMICAS = new WeakMap();

/** @param {Uint32Array} mascara @param {number} i */
function activar(mascara, i) {
  const palabra = i >>> 5;
  const bit = 1 << (i & 31);
  if (typeof SharedArrayBuffer !== 'undefined' && mascara.buffer instanceof SharedArrayBuffer) {
    Atomics.or(vistaAtomica(mascara), palabra, bit);
  } else {
    mascara[palabra] |= bit;
  }
}

/** @param {Uint32Array} mascara @param {number} i */
function desactivar(mascara, i) {
  const palabra = i >>> 5;
  const bit = ~(1 << (i & 31));
  if (typeof SharedArrayBuffer !== 'undefined' && mascara.buffer instanceof SharedArrayBuffer) {
    Atomics.and(vistaAtomica(mascara), palabra, bit);
  } else {
    mascara[palabra] &= bit;
  }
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

  // La vegetación regenerada arranca con edad 0 y se reconstruye su máscara.
  // El conteo cacheado de la UI deja de ser válido.
  ctx._conteoPlantas = undefined;
  capaEdad(ctx).fill(0);
  const mascara = new Uint32Array((grid.total + 31) >>> 5);
  for (let i = 0; i < grid.total; i++) {
    if (grid.planta[i] !== PLANTA.NADA) activar(mascara, i);
  }
  ctx._plantaMascara = mascara;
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
export function pasoVegetacion(ctx, rango) {
  const { grid, prng } = ctx;
  if (!grid) return 0;

  const config = ctx.config;
  const umbralVecindadDiagonal = config.entidadesEstaticas.umbralVecindadDiagonal;
  const total = grid.total;
  const ancho = grid.ancho;
  const alto = grid.alto;
  const terreno = grid.terreno;
  const planta = grid.planta;
  const especies = grid.especiePlanta;
  const edades = capaEdad(ctx);

  // Resolver las reglas una sola vez por especie: dentro del bucle son
  // cientos de miles de llamadas a `regla()` por tick con el mundo grande.
  const reglas = [null, null];
  for (const tipo of [ESPECIE_PLANTA.PASTO, ESPECIE_PLANTA.MICELIO]) {
    reglas[tipo] = {
      semilla: regla(config, tipo, 'ticksSemillaAJoven'),
      joven: regla(config, tipo, 'ticksJovenAAdulta'),
      vida: regla(config, tipo, 'ticksVidaAdulta'),
      radio: regla(config, tipo, 'radioExpansion'),
      expansion: regla(config, tipo, 'probExpansion'),
      desplazamiento: regla(config, tipo, 'probDesplazamiento'),
    };
  }

  if (ctx._bufferPlantas === undefined) {
    // No hace falta reservar una entrada por celda (4,19 M en el mundo grande):
    // el buffer solo anota semillas nuevas, acotadas por la cadencia de
    // expansión. Con 65.536 por hilo sobra incluso en el peor caso real.
    ctx._bufferPlantas = new Int32Array(Math.min(total, 65536));
  }
  const buffer = ctx._bufferPlantas;
  const mascara = capaMascara(ctx);
  // Un worker procesa solo su rango de palabras de la máscara. Como cada
  // escritor se queda en sus palabras, no hay solapamiento ni need de Atomics.
  const palabraInicio = rango?.palabraInicio ?? 0;
  const palabraFin = rango?.palabraFin ?? mascara.length;
  let nacimientos = 0;
  // El HUD necesita el conteo por especie. Se acumula acá, en el mismo
  // recorrido, para no barrer las 4,19 M celdas (ni las decenas de miles
  // activas) una segunda vez desde `main.js`.
  let pastoVivas = 0;
  let micelioVivas = 0;

  // Solo celdas activas, en orden ascendente (mismo orden que el barrido
  // original, así que la secuencia del PRNG no cambia por usar la máscara).
  for (let w = palabraInicio; w < palabraFin; w++) {
    let bits = mascara[w];
    while (bits !== 0) {
      const bajo = bits & -bits;
      const i = (w << 5) + (31 - Math.clz32(bajo));
      bits ^= bajo;
      if (i >= total) continue;

      const estado = planta[i];

      if (estado === PLANTA.NADA) {
        desactivar(mascara, i);
        continue;
      }
      if (estado === PLANTA.MUERTA) {
        // La materia muerta se descompone: la celda vuelve a estar disponible.
        planta[i] = PLANTA.NADA;
        desactivar(mascara, i);
        edades[i] = 0;
        if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
        continue;
      }

      // Fuera de tierra la planta no puede sostenerse (T28/T30).
      if (terreno[i] !== TERRENO.TIERRA) {
        planta[i] = PLANTA.MUERTA;
        edades[i] = 0;
        if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
        continue;
      }

      // F8/T65: las reglas dependen de la especie de la celda.
      const tipo = especieEn(grid, i);
      if (tipo === ESPECIE_PLANTA.MICELIO) micelioVivas++;
      else pastoVivas++;
      const r = reglas[tipo];

      if (estado === PLANTA.SEMILLA) {
        if (++edades[i] >= r.semilla) {
          planta[i] = PLANTA.JOVEN;
          edades[i] = 0;
        }
      } else if (estado === PLANTA.JOVEN) {
        if (++edades[i] >= r.joven) {
          planta[i] = PLANTA.ADULTA;
          edades[i] = 0;
        }
      } else {
        // ADULTA: envejece desde que llegó a adulta (T30).
        if (++edades[i] >= r.vida) {
          planta[i] = PLANTA.MUERTA;
          edades[i] = 0;
          if (especies !== undefined) especies[i] = ESPECIE_PLANTA.PASTO;
          continue;
        }

        // ADULTA: intenta colonizar una vecina con su propia vecindad.
        const vecinos = r.radio >= umbralVecindadDiagonal ? VECINOS_8 : VECINOS_4;
        if (prng.float() < r.expansion) {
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
            r.desplazamiento,
            rango,
          );
          if (destino !== -1 && nacimientos < buffer.length) {
            // `destino >= 0`: celda libre. `-2 - j`: desplaza al pasto de `j`.
            const desplaza = destino < -1;
            const j = desplaza ? -2 - destino : destino;
            // Reserva INMEDIATA: sin esto dos adultas pueden elegir la misma
            // vecina, `nacimientos` cuenta 2 y el mapa termina con 1 semilla.
            planta[j] = PLANTA.SEMILLA;
            activar(mascara, j);
            edades[j] = 0;
            if (especies !== undefined) especies[j] = tipo;
            if (desplaza) ctx.desplazamientos = (ctx.desplazamientos ?? 0) + 1;
            buffer[nacimientos++] = j;
          }
        }
      }
    }
  }

  ctx._conteoPlantas = {
    pasto: pastoVivas,
    micelio: micelioVivas,
    desplazamientos: ctx.desplazamientos ?? 0,
    tick: ctx.tick,
  };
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
  rango,
) {
  const x = i % ancho;
  const y = (i / ancho) | 0;
  // En modo worker una semilla no puede cruzar al rango de otro hilo: se
  // descarta y se prueba el siguiente vecino (mismo PRNG, mismo orden).
  const limiteInicio = rango === undefined ? 0 : rango.palabraInicio * 32;
  const limiteFin = rango === undefined ? Infinity : rango.palabraFin * 32;
  const inicio = prng.int(0, vecinos.length);

  for (let n = 0; n < vecinos.length; n++) {
    const [dx, dy] = vecinos[(inicio + n) % vecinos.length];
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= ancho || ny >= alto) continue;
    const j = ny * ancho + nx;
    if (j < limiteInicio || j >= limiteFin) continue;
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
    if (j < limiteInicio || j >= limiteFin) continue;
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

  // La máscara se crea ANTES de mutatear: si todavía no existía, debe incluir
  // esta planta para poder sacarla del bit correspondiente.
  const mascara = capaMascara(ctx);
  ctx._conteoPlantas = undefined;
  grid.planta[indice] = PLANTA.NADA;
  desactivar(mascara, indice);
  if (grid.especiePlanta !== undefined) grid.especiePlanta[indice] = ESPECIE_PLANTA.PASTO;
  capaEdad(ctx)[indice] = 0;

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
  const mascara = capaMascara(ctx);
  const total = grid.total;
  let n = 0;
  for (let w = 0; w < mascara.length; w++) {
    let bits = mascara[w];
    while (bits !== 0) {
      const bajo = bits & -bits;
      const i = (w << 5) + (31 - Math.clz32(bajo));
      bits ^= bajo;
      if (i >= total) break;
      const e = planta[i];
      if (e !== PLANTA.NADA && e !== PLANTA.MUERTA) n++;
    }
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
  // `pasoVegetacion` ya recorrió las celdas activas en este tick: reutilizar
  // su conteo evita el segundo barrido del HUD.
  const cache = ctx?._conteoPlantas;
  if (cache !== undefined && cache.tick === ctx?.tick) {
    return { pasto: cache.pasto, micelio: cache.micelio, desplazamientos: cache.desplazamientos };
  }
  const planta = grid.planta;
  const especies = grid.especiePlanta;
  const mascara = capaMascara(ctx);
  const total = grid.total;
  for (let w = 0; w < mascara.length; w++) {
    let bits = mascara[w];
    while (bits !== 0) {
      const bajo = bits & -bits;
      const i = (w << 5) + (31 - Math.clz32(bajo));
      bits ^= bajo;
      if (i >= total) break;
      const e = planta[i];
      if (e === PLANTA.NADA || e === PLANTA.MUERTA) continue;
      if (especies !== undefined && especies[i] === ESPECIE_PLANTA.MICELIO) resultado.micelio++;
      else resultado.pasto++;
    }
  }
  if (ctx !== undefined) {
    ctx._conteoPlantas = { ...resultado, tick: ctx.tick };
  }
  return resultado;
}
