// The bases that answered in the latest hall refresh pass of the client (step 17.5b, D198 decision 1), one list
// for each data folder, kept in memory only: nothing is written and nothing leaves the process. The search reads
// it so that a base on the walk that did not answer is said to be shown from its last copy (Q10). Before any
// pass there is no list (null), and the search then says only how long since each base was heard from (Q13).

const passes = new Map(); // data folder -> [Base IDs]

export function rememberPass(dir, bases) {
  if (typeof dir !== 'string' || !Array.isArray(bases)) return;
  passes.set(dir, bases.filter((b) => typeof b === 'string'));
}

export function answeredBases(dir) {
  const got = passes.get(dir);
  return got === undefined ? null : [...got];
}
