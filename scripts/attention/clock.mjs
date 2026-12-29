// Preloaded into every antibody process the simulation starts: the clock stands at ANTIBODY_SIM_NOW (ms)
// for the whole life of the process. Math.random never goes under 0.5, so the state sweep, which goes
// by real file times, never runs; ids still differ.
const base = Number(process.env.ANTIBODY_SIM_NOW);
if (base) {
  const Real = Date;
  const random = Math.random;
  const now = () => base;
  globalThis.Date = class extends Real {
    constructor(...a) { if (a.length) super(...a); else super(now()); }
    static now() { return now(); }
  };
  Math.random = () => 0.5 + random() / 2;
}
