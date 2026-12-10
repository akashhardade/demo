# FloodIntel: National Flood Intelligence Platform (concept demo)

This is a working browser demo of an AI-enabled platform that sits *above* existing hydraulic engines. It automates the parts of national flood modelling that take the most effort:

- terrain processing
- catchment delineation
- mesh planning
- boundary conditions
- QA and peer review
- validation
- reporting
- asset risk
- public communication

Every number is computed live in the browser from authoritative New Zealand data. Results are scored against an independent council flood map.

## Run it

Double-click `index.html` (Chrome, Edge, Firefox, Safari), or serve the folder:

```bash
cd demo && python3 -m http.server 8000   # then open http://localhost:8000
```

Internet access is needed only for the basemap tiles (Esri) and address search (OpenStreetMap Nominatim). All model data is bundled in `data/`.

## Inputs and their sources

| Input | Source |
|---|---|
| Terrain | **LINZ 1 m LiDAR DEMs** (AWS Open Data `nz-elevation`, CC BY 4.0, NZVD2016): Auckland Part 1 2024, Hawke's Bay 2023–24, Dunedin & Mosgiel 2021 + Otago Coastal Catchments 2021. Resampled to 3.8 m. |
| Terrain change | Same surveys compared with the previous LiDAR: Auckland North 2016–18 and Hawke's Bay 2020–21. |
| Design rainfall, Auckland | ARC **TP108** (1999) 24-h design storm, Table 2.1. North Shore P24 = 210 mm (1 % AEP) and 137 mm (10 % AEP). These are interpolated between published TP108 site values (±5 %). |
| Design rainfall, Napier | NIWA HIRDS depths for Napier Nelson Park (*The Climate and Weather of Hawke's Bay*, Table 9). 1 % AEP is extrapolated (Gumbel). |
| Design rainfall, Dunedin | HIRDS v4 depths for Dunedin (NIWA 2019 report for ORC, Tables 4-4 to 4-11). |
| Climate change | **HIRDS v4 Table 6** change factors per °C (Carey-Smith et al. 2018) × 3.8 °C, the scenario Auckland Council uses. Plus +1.0 m sea level and maximum probable development. |
| Rainfall losses | SCS curve number (TP108 method: pervious CN 74 / Ia 5 mm, impervious CN 98). |
| Sea level | LINZ standard-port tide levels and 2026 predictions. Auckland is converted to NZVD2016 via Auckland Council storm-tide levels. |
| Buildings, coastline | OpenStreetMap (ODbL). |
| **Benchmark** | **Auckland Council Flood Plains** (1 % AEP, maximum probable development, MfE 2018 +3.8 °C; council TUFLOW / InfoWorks ICM models) and **Overland Flow Paths**. |

Still approximated: the piped network (a sink sized at half a 10 % AEP design capacity) and culverts (embankment breaches, flagged for review). The Napier and Dunedin datum offsets (MSL taken as 0 m NZVD2016, ±0.2 m) are also approximate. Programme statuses on the first tab are illustrative.

## Accuracy

The QA tab scores every Wairau run against Auckland Council's flood plains, with flood depth at least 0.1 m on the 3.8 m LiDAR grid. Results for the 1 % AEP future scenario:

| Hydraulic grid | Critical success index | Hit rate | Buildings F1 | Council flow paths reproduced (largest classes) |
|---|---|---|---|---|
| 31 m (CPU or GPU) | 0.59 | 76 % | 0.74 | 85–97 % |
| 15 m (GPU) | **0.63** | — | **0.78** | — |

CSI ≥ 0.6 is generally considered good agreement between independent flood models. No model reaches 100 % against another: the council models use 1–4 m grids, full pipe networks, culverts and floor levels. The main remaining gaps here are:

- culverts under road embankments, such as Wairau Creek under the Northern Motorway, which need council asset data
- the coarser hydraulic grid

## Verification and tests

```bash
cd tools && npm install          # dev-only: geotiff (for re-baking LiDAR)
node verify.mjs                  # 13 engine checks against analytical solutions and published values
node ui-test.mjs [outDir]        # headless-Chrome end-to-end test of every tab (add --quick for a short run)
node test-engine.mjs wairau aep1cc /tmp/out 192   # headless pipeline run with preview images
```

`verify.mjs` checks the following:

- **Lake at rest:** water stays still apart from float32 round-off.
- **Mass conservation:** volume is conserved to under 10 ppm.
- **Kinematic-wave sheet flow:** depths are within 8 %; the solver also carries diffusive effects.
- **Positivity:** depths never go negative.
- **Priority-Flood:** pits fill to their spill level, and flow accumulation is conservative.
- **TP108 Table 2.1** is reproduced, and the nested HIRDS storm matches every duration within 0.1 %.
- **HIRDS v4 Table 6 factors** and **SCS runoff** match their published values.
- **NZTM2000** matches LINZ tile corners to 0.01 m.
- **Scoring maths:** the CSI and contingency statistics are correct.
- **Depth downscaling** to the fine terrain is exact.

`gpu-test.html` runs the WebGL2 solver and the CPU solver side by side. Volumes match exactly and depths agree within 0.12 mm.

## How it works

Everything runs client-side, with no build step and no backend.

| File | Role |
|---|---|
| `js/engine.js` | Compute engine (pure functions, also runs in Node). It covers: terrain cleaning; sea and lake classification; Priority-Flood conditioning; D8 catchments; the quadtree plan; TP108 and nested HIRDS storms; SCS losses; and the **2D local-inertial solver** (Bates et al. 2010) with **fully implicit friction**, a positivity limiter and Froude limiting. It also handles hazard, exposure and benchmark scoring. |
| `js/gpu-solver.js` | The same solver in WebGL2 (float32). It is used for 15 m and 7.7 m grids and full 24-hour storms. |
| `js/pipeline.js` | The nine build steps, the agent narrative, the decision register, QA and validation. |
| `js/app.js`, `js/layers.js`, `js/render.js` | UI, map, layers, depth downscaling to the 3.8 m terrain. |
| `js/report.js`, `js/package.js` | Build report (HTML and Markdown) and the engine package (TUFLOW files, adapters, manifest, zip). |
| `data/*.js` | Pre-baked LiDAR, buildings, coastline, change rasters and benchmarks. |
| `tools/` | `fetch-data.mjs`, `fetch-lidar.mjs` and `fetch-benchmark.mjs` (data bakers), plus the tests. |

The hydraulic grid is 31 m by default (about 20 s for a 24-hour storm on integrated graphics). The 15 m grid takes about 3 minutes and the 7.7 m grid 12 minutes or more; discrete GPUs are several times faster. The public view always uses 31 m.

## Five-minute walkthrough

1. **Programme.** Open the *New LiDAR delivered — Auckland 2024* trigger. Its change figures are real: 28.6 % of the area moved by more than 0.15 m since 2016–18.
2. **Model build.** Choose Wairau, *1 % AEP future* and 31 m, then run it. Watch the nine steps; the agent log explains each decision using the computed values.
3. **QA & review.** Look at the accuracy against the council flood plains, and click *Show agreement on map* (teal = both, amber = model only, purple = council only). Accept or flag the review items.
4. **Report.** This is the auto-drafted report, with an accuracy section, figures, the decision register and a downloadable TUFLOW package.
5. **Will I Flood?** Search an address or click a building. You get depths for the 10 %, 1 % and future 1 % storms, with a plain-language verdict.
