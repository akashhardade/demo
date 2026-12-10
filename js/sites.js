/* Demo site configuration, design scenarios, and illustrative programme data. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NFIP_CONFIG = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Design inputs with sources. Heights are NZVD2016 (the LiDAR datum). 24-h nested design storms peak at 12:00.
  const SITES = {
    wairau: {
      id: 'wairau',
      name: 'Wairau Valley',
      region: 'Auckland · North Shore',
      council: 'Auckland',
      lat: -36.7655, lon: 174.735, z: 14, span: 3,
      rain: {
        standard: 'TP108', p24: { aep10: 137, aep1: 210 }, ccMethod: 'uniform24',
        source: 'Auckland Regional Council TP108 (1999) 24-h design storm, Table 2.1. North Shore P24 interpolated between published TP108 site values (Māngere 186, worked example 200, Milldale 225 mm for 1% AEP; 10% AEP = 0.65 × 1% per the TP108 example). Uncertainty about ±5 %.',
      },
      loss: { cnP: 74, iaP: 5, note: 'TP108 SCS method: pervious CN 74, Ia 5 mm (Auckland clay soils); impervious CN 98, Ia 0' },
      tide: { mhws: 1.33, source: 'LINZ standard port levels for Auckland (MHWS 3.37 m, MSL 1.94 m above chart datum), converted to NZVD2016 with Auckland Council storm-tide levels (NIWA 2013)' },
      benchmarkScenario: 'aep1cc',
      blurb: 'Urban stream catchment draining to Milford. Commercial valley floor with residential slopes.',
    },
    napier: {
      id: 'napier',
      name: 'Napier South',
      region: "Hawke's Bay · Napier",
      council: "Hawke's Bay",
      lat: -39.503, lon: 176.893, z: 14, span: 3,
      rain: {
        standard: 'HIRDS', ccMethod: 'hirds',
        ddf: {
          aep10: { 10: 9, 20: 13, 30: 17, 60: 26, 120: 36, 360: 61, 720: 85, 1440: 119 },
          aep1: { 10: 16.3, 20: 24.8, 30: 31.5, 60: 49.6, 120: 66.8, 360: 110.9, 720: 152.2, 1440: 208 },
        },
        source: "NIWA (2013) The Climate and Weather of Hawke's Bay, Table 9: HIRDS depths for Napier Nelson Park. 1% AEP extrapolated from the 20- and 50-year depths (Gumbel).",
      },
      loss: { cnP: 74, iaP: 5, note: 'SCS method; pervious CN 74, Ia 5 mm assumed for former lagoon-bed silts; impervious CN 98' },
      tide: { mhws: 0.8, source: 'LINZ 2026 tide predictions for Napier: MHWS ≈ 0.80 m above mean sea level; MSL taken as 0 m NZVD2016 (±0.2 m, datum offset not verified)' },
      blurb: 'Very flat, low-lying suburbs reclaimed after 1931. Ponding-dominated, pumped drainage in reality.',
    },
    dunedin: {
      id: 'dunedin',
      name: 'South Dunedin',
      region: 'Otago · Dunedin',
      council: 'Otago',
      lat: -45.9, lon: 170.515, z: 14, span: 3,
      rain: {
        standard: 'HIRDS', ccMethod: 'hirds',
        ddf: {
          aep10: { 10: 5.4, 20: 7.9, 30: 10.3, 60: 15.7, 120: 22.4, 360: 39.3, 720: 54.8, 1440: 74.6 },
          aep1: { 10: 10.5, 20: 16, 30: 20.3, 60: 32, 120: 44.8, 360: 76.2, 720: 105, 1440: 141 },
        },
        source: 'NIWA (2019) Climate change projections for the Otago Region, Tables 4-4 to 4-11: HIRDS v4 historic depths for Dunedin. 10% AEP from a Gumbel fit to the 50- and 100-year depths; sub-hourly depths from Napier HIRDS ratios.',
      },
      loss: { cnP: 80, iaP: 3, note: 'SCS method; pervious CN 80, Ia 3 mm for high-groundwater coastal flats; impervious CN 98' },
      tide: { mhws: 1.06, source: 'LINZ standard port levels for Dunedin (MHWS 2.20 m, MSL 1.14 m above chart datum); MSL taken as 0 m NZVD2016 (±0.2 m, datum offset not verified)' },
      blurb: 'Low-lying coastal flat between steep hills and the harbour. High groundwater and sea-level-rise exposure.',
    },
  };

  // Future scenario: +3.8 °C (MfE 2018 upper bound used by Auckland Council flood plains) with HIRDS v4 Table 6
  // change factors, +1.0 m sea-level rise (Auckland Council planning allowance), and maximum probable development.
  const CC_DEG = 3.8;
  const SLR_M = 1.0;
  const MPD = { residential: 0.6, commercial: 0.9 }; // minimum imperviousness under maximum probable development

  const SCENARIOS = {
    aep10: { id: 'aep10', label: '10% AEP', long: '10% AEP (1-in-10-year)', rainKey: 'aep10', ari: 10, cc: false },
    aep1: { id: 'aep1', label: '1% AEP', long: '1% AEP (1-in-100-year)', rainKey: 'aep1', ari: 100, cc: false },
    aep1cc: { id: 'aep1cc', label: '1% AEP future', long: '1% AEP + 3.8 °C, +1 m sea level, max. development', rainKey: 'aep1', ari: 100, cc: true },
  };

  const ENGINES = {
    preview: { id: 'preview', name: 'Preview solver', note: 'In-browser 2D local-inertial (LISFLOOD-FP-type), coarse grid' },
    tuflow: { id: 'tuflow', name: 'TUFLOW HPC', note: 'GPU quadtree; control files generated' },
    hecras: { id: 'hecras', name: 'HEC-RAS 2D', note: 'Mesh + plan generated via automation API' },
    infoworks: { id: 'infoworks', name: 'InfoWorks ICM', note: '1D/2D with network; Ruby/Exchange scripting' },
  };

  // Illustrative national programme portfolio (NOT real programme status).
  const MODEL_AREAS = [
    { name: 'Whangārei', lat: -35.725, lon: 174.323, status: 'current', lidar: 2019, updated: '2025-08' },
    { name: 'Auckland · North Shore', lat: -36.766, lon: 174.735, status: 'rebuild', lidar: 2024, updated: '2023-04', site: 'wairau', trigger: 'dev' },
    { name: 'Auckland · Isthmus', lat: -36.885, lon: 174.75, status: 'current', lidar: 2024, updated: '2025-11' },
    { name: 'Auckland · South', lat: -36.99, lon: 174.88, status: 'review', lidar: 2024, updated: '2026-10' },
    { name: 'Hamilton', lat: -37.787, lon: 175.279, status: 'current', lidar: 2021, updated: '2025-06' },
    { name: 'Tauranga', lat: -37.687, lon: 176.165, status: 'building', lidar: 2022, updated: '2026-11' },
    { name: 'Rotorua', lat: -38.137, lon: 176.251, status: 'current', lidar: 2019, updated: '2024-12' },
    { name: 'Gisborne', lat: -38.662, lon: 178.017, status: 'rebuild', lidar: 2023, updated: '2022-09', trigger: 'lidar' },
    { name: 'Napier', lat: -39.503, lon: 176.893, status: 'rebuild', lidar: 2023, updated: '2021-03', site: 'napier', trigger: 'lidar' },
    { name: 'Hastings', lat: -39.639, lon: 176.84, status: 'review', lidar: 2023, updated: '2026-09' },
    { name: 'New Plymouth', lat: -39.057, lon: 174.075, status: 'current', lidar: 2020, updated: '2025-02' },
    { name: 'Whanganui', lat: -39.931, lon: 175.05, status: 'current', lidar: 2020, updated: '2024-10' },
    { name: 'Palmerston North', lat: -40.356, lon: 175.611, status: 'current', lidar: 2022, updated: '2025-09' },
    { name: 'Hutt Valley', lat: -41.21, lon: 174.905, status: 'building', lidar: 2020, updated: '2026-11' },
    { name: 'Wellington', lat: -41.286, lon: 174.776, status: 'current', lidar: 2020, updated: '2025-05' },
    { name: 'Nelson', lat: -41.27, lon: 173.284, status: 'review', lidar: 2022, updated: '2026-08' },
    { name: 'Blenheim', lat: -41.514, lon: 173.96, status: 'current', lidar: 2021, updated: '2024-07' },
    { name: 'Westport', lat: -41.755, lon: 171.6, status: 'rebuild', lidar: 2022, updated: '2021-11', trigger: 'climate' },
    { name: 'Greymouth', lat: -42.45, lon: 171.21, status: 'current', lidar: 2022, updated: '2025-03' },
    { name: 'Christchurch', lat: -43.532, lon: 172.637, status: 'current', lidar: 2020, updated: '2025-10' },
    { name: 'Timaru', lat: -44.396, lon: 171.254, status: 'current', lidar: 2019, updated: '2024-05' },
    { name: 'South Dunedin', lat: -45.9, lon: 170.515, status: 'rebuild', lidar: 2021, updated: '2022-06', site: 'dunedin', trigger: 'climate' },
    { name: 'Queenstown', lat: -45.031, lon: 168.663, status: 'current', lidar: 2021, updated: '2025-01' },
    { name: 'Invercargill', lat: -46.413, lon: 168.353, status: 'current', lidar: 2022, updated: '2024-11' },
  ];

  const STATUS = {
    current: { label: 'Current', color: '#2f8f6a' },
    building: { label: 'Auto-build running', color: '#2f6fd6' },
    review: { label: 'Awaiting peer review', color: '#c98a12' },
    rebuild: { label: 'Rebuild triggered', color: '#c8462f' },
  };

  // Change triggers that drive automatic rebuilds (illustrative).
  // Change triggers. LiDAR statistics are computed from the LINZ surveys by tools/fetch-lidar.mjs.
  const TRIGGERS = [
    {
      site: 'napier', kind: 'lidar', when: 'LiDAR 2023–24',
      title: "New LiDAR delivered — Hawke's Bay 2023–24",
      detail: "Post-Cyclone Gabrielle survey compared with 2020–21: 16.1 % of the 28 km² Napier South area changed by more than 0.15 m. The old national 8 m DEM was off by a median 8.5 m here.",
    },
    {
      site: 'wairau', kind: 'lidar', when: 'LiDAR 2024',
      title: 'New LiDAR delivered — Auckland 2024',
      detail: '28.6 % of the 34 km² North Shore area differs from the 2016–18 survey by more than 0.15 m (1.8 km² raised and 1.7 km² lowered by over 0.5 m). Council flood plains available for validation.',
    },
    {
      site: 'dunedin', kind: 'climate', when: 'Guidance update',
      title: 'Climate scenario — South Dunedin',
      detail: 'Re-run the coastal flat with +3.8 °C rainfall (HIRDS v4 factors) and +1.0 m sea-level rise. Built on the 2021 Dunedin and coastal catchments LiDAR.',
    },
  ];

  return { SITES, SCENARIOS, ENGINES, CC_DEG, SLR_M, MPD, MODEL_AREAS, STATUS, TRIGGERS };
});
