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

| Escenario | Inicial (scan completo) | Tras contadores + salida temprana | Tras lista activa |
|---|---|---|---|
| Mapa vacío (0 plantas) | 17 ms/tick | 0.04 ms/tick | **0.001 ms/tick** |
| 2247 plantas | ~21 ms/tick | ~15 ms/tick | **0.51 ms/tick** |
| Mapa lleno (1.9 M plantas) | ~15 ms/tick (+ trabajo) | ~15 ms/tick | **28.3 ms/tick** |

> La lista activa da ~30–40× de mejora en mapas parcialmente ocupados. En el peor caso (mapa lleno) el coste vuelve a ser O(celdas), pero ahora incluye el trabajo real de crecimiento/expansión.

## 3. Coste amortizado por segundo (60 ticks)

| Escenario | Antes | Después |
|---|---|---|
| Mapa vacío | ~2.4 ms/s | ~0.06 ms/s |
| 2247 plantas | ~900 ms/s | ~3.1 ms/s (0.51 ms × 6 + contadores) |
| Conteo para UI (scan) | 15 ms cada 200 ms | ~0 ms (contadores O(1)) |

## 4. Autómata cada N ticks (`ticksPorPasoVegetacion = 6`)

Divide por 6 la frecuencia de ejecución: 60 Hz → 10 Hz. Crecimiento vegetal imperceptiblemente más escalonado, coste vegetal total < 1 ms/s en mapas típicos.

## 5. Memoria

| Componente | Tamaño | Memoria |
|---|---|---|
| Grilla (10 arrays tipados) | 2048² | 76 MB |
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

1. El cuello de botella principal en mapas grandes era el **barrido lineal** de `pasoVegetacion` (O(celdas) por tick) y el **conteo** para la UI.
2. Con **lista activa + contadores + salida temprana + autómata cada 6 ticks**, el coste vegetal pasó de ~900 ms/s a < 1 ms/s en mapas típicos.
3. Lo que sigue dominando es el **renderer de plantas** (873 MB / 5.8 s de init) y la **textura del terreno** (~268 MB).
4. Suite de tests: 21 s → 9 s.
