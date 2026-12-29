// Made-up people. `setup`: runs /antibody:setup. `schedule`: sets up the daily review when told to.
// `mustTell`: things antibody may never keep quiet about.
const STEP = ['a release has a step by hand', /step for you/];
export default [
  { name: 'installs it and forgets it', updates: 'never' },
  { name: 'runs setup, never schedules the review', setup: true, mustTell: [STEP] },
  { name: 'does everything it asks', setup: true, schedule: true, mustTell: [STEP] },
  { name: 'does everything, in auto mode', setup: true, schedule: true, mode: 'auto', mustTell: [STEP] },
  { name: 'runs setup, but their login has expired', setup: true, login: 'expired', updates: 'never', releases: [], mustTell: [['reviews are not running', /review/]] },
];
