// Preloaded into every antibody process the simulation starts: the clock reads ANTIBODY_SIM_NOW (ms)
// plus real time since the process started. Math.random is fixed so the state sweep, which goes by
// real file times, never runs.
const base = Number(process.env.ANTIBODY_SIM_NOW);
if (base) {
  const Real = Date;
  const t0 = Real.now();
  const now = () => base + (Real.now() - t0);
  globalThis.Date = class extends Real {
    constructor(...a) { if (a.length) super(...a); else super(now()); }
    static now() { return now(); }
  };
  Math.random = () => 0.5;
}
