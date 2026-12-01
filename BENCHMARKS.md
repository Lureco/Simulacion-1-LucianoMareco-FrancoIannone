# Benchmarks de rendimiento

Medidos en Node.js (`--expose-gc`) sobre el código de `src/`. Mapa base 2048×2048 (4.19 M celdas) salvo indicación.

## 1. Generación de terreno

| Tamaño | Tiempo | Memoria (grilla, 10 arrays) |
|---|---|---|
| 256×256 | 48 ms | 1.2 MB |
| 512×512 | 153 ms | 4.8 MB |
| 1024×1024 | 691 ms | 19 MB |
| 2048×2048 | 2.76 s | 76 MB |

## 2. Vegetación (`pasoVegetacion`) — evolución

Tiempo medio por paso del autómata (la vegetación corre cada `ticksPorPasoVegetacion = 6` ticks):

| Escenario | Barrido de 4.19 M celdas | + contadores y salida temprana | + lista activa | + intervalo `Int16` |
|---|---|---|---|---|
| Mapa vacío (0 plantas) | 17 ms | 0.04 ms | 0.001 ms | **0.001 ms** |
| 2247 semillas (solo envejecer) | ~21 ms | ~15 ms | 0.51 ms | **~0.5 ms** ¹ |
| 2247 semillas → ~23 k vivas (200 pasos) | — | — | 2.94 ms | **2.20 ms** |
| Mapa lleno (1.9 M adultas) | — | — | ~265 ms | **~88 ms** |

¹ El intervalo solo aplica a adultas: envejecer semillas cuesta lo mismo que antes.

> **Corrección:** el valor de 28.3 ms/tick para el mapa lleno que figuraba antes era incorrecto: el banco de prueba llenaba la grilla a mano sin reconstruir la lista activa, así que el bucle no recorría ninguna planta. Con la lista bien armada, el mapa lleno costaba ~265 ms/tick y ahora ~88 ms/tick.

### Intervalo de expansión con contador `Int16`

Antes, cada adulta tiraba `prng.float()` **en cada paso** para decidir si se expandía. Ahora, al llegar a adulta, sortea **una vez** cuántos pasos esperar, entre `ticksExpansionMin` y `ticksExpansionMax` (ambos incluidos). El PRNG se llama ~12× menos por adulta.

| Escenario | PRNG antes | PRNG ahora | Mejora de tiempo |
|---|---|---|---|
| 2247 semillas → ~23 k vivas | 9.821 llamadas/paso | 1.505 llamadas/paso | 1.34× |
| Mapa lleno (1.9 M adultas) | 2.090.386 llamadas/paso | 100.262 llamadas/paso | **2.9–3.1×** |

## 3. Coste amortizado por segundo (60 ticks, vegetación cada 6)

| Escenario | Antes | Después |
|---|---|---|
| Mapa vacío | ~2.4 ms/s | ~0.01 ms/s |
| 2247 semillas | ~900 ms/s | ~3 ms/s |
| Mapa lleno (1.9 M adultas) | ~2.650 ms/s | ~880 ms/s |
| Conteo para UI (scan) | 15 ms cada 200 ms | ~0 ms (contadores O(1)) |

## 4. Autómata cada N ticks (`ticksPorPasoVegetacion = 6`)

Divide por 6 la frecuencia de ejecución: 60 Hz → 10 Hz. El crecimiento se ve igual de fluido a escala humana y el coste vegetal total baja ~6×.

## 5. Memoria

| Componente | Tamaño | Memoria |
|---|---|---|
| Grilla (10 arrays tipados) | 2048² | 76 MB |
| Capa de edad (`Int32Array`) | 2048² | 16 MB |
| Buffer de nacimientos (`Int32Array`) | 2048² | 16 MB |
| Lista activa + índice inverso (`Int32Array` ×2) | 2048² | 32 MB |
| Espera de expansión (`Int16Array`) | 2048² | **8 MB** |
| `PlantRenderer` pool (4.19 M `Particle`) | 2048² | ~873 MB |
| Textura marching squares (estimado, 4×) | 2048² | ~268 MB |
| Entidades SoA (4000) | — | ~0.03 MB |

## 6. CPU — otros componentes

| Operación | Tamaño | Tiempo |
|---|---|---|
| `PlantRenderer` init (pool 4.19 M) | 2048² | 5.84 s |
| `generarTerreno` | 2048² | 2.76 s |
| `SpatialHash.reconstruir` | 4000 entidades | 0.53 ms |
| `sembrar` 4000 entidades | 256² | 4.2 ms |

## Conclusiones

1. El cuello de botella original era el **barrido lineal** de `pasoVegetacion` (O(celdas) por tick) y el **conteo** para la UI.
2. Con **lista activa + contadores + salida temprana + autómata cada 6 ticks**, el coste vegetal en mapas típicos pasó de cientos de ms/s a pocos ms/s.
3. El **intervalo de expansión con `Int16`** reduce ~12× las llamadas al PRNG por adulta y da ~3× de mejora en el peor caso (mapa lleno), por 8 MB extra.
4. Aun así, un mapa 2048² **completamente lleno** sigue costando ~880 ms/s de vegetación: el siguiente paso sería un sharding espacial o repartir el barrido entre workers.
5. Lo que sigue dominando en memoria es el **renderer de plantas** (873 MB / 5.8 s de init) y la **textura del terreno** (~268 MB).
6. Suite de tests: 21 s → ~9 s.
