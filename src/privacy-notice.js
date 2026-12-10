// The privacy notice "What others can see" (step 17.4d, D224). The owner's sentences, exactly (answers of
// 2026-11-30): the command line (`angx privacy`) and the client both take them from here, so they cannot drift apart.
// docs/PRIVACY.md holds the same sentences (a test reads them against this file).
export const NOTICE_TITLE = 'What others can see';

const ADDRESS = 'While sync runs, your internet address is visible to every machine it contacts.';
const LOOKUPS = 'While sync runs, anyone watching the network may see which logs your device asks for.';
const BASE_DEVICE = "A base's device sees every node that checks in. It keeps no record, but a changed program could.";
const PLANNED = 'Hiding internet addresses is planned. It is not built. '
  + 'Until it is, treat your address as visible whenever sync runs.';

// 17.6 (owner, 2026-12-07): the sentences are the same; they are grouped under four small headings. The numbers are the
// owner's sheet numbers: YOUR LOGS N1 to N4, THE NETWORK N5 to N8, N15 and N12, BASES N9 to N11, YOUR SEED N13.
export const NOTICE_GROUPS = Object.freeze([
  Object.freeze({
    heading: 'YOUR LOGS',
    lines: Object.freeze([
      'What you write in a log is public once you share it, and it can never be removed.',
      'This includes a "real", a "not real", a pointer, a home hall, and a line you signed.',
      'A file you attach is public as soon as it is stored, even if nothing is written to name it.',
      'A pointer you take back stays in your log, marked as taken back.',
    ]),
  }),
  Object.freeze({
    heading: 'THE NETWORK',
    lines: Object.freeze([
      ADDRESS,
      'Anyone who knows a node id can find the machine that serves that node.',
      'If one sync serves several of your nodes, '
        + 'the machines that contact it can tell that those nodes come from one machine.',
      LOOKUPS,
      'While your library is on, anyone with its key can see which nodes are yours.',
      PLANNED,
    ]),
  }),
  Object.freeze({
    heading: 'BASES',
    lines: Object.freeze([
      'When you leave a copy at a base, you also send every witness log you hold about that node. '
        + 'Witness logs show who met whom, and at which base.',
      BASE_DEVICE,
      'A line shows the node ids of the four peers who signed it. A home hall ties a node to one base forever.',
    ]),
  }),
  Object.freeze({
    heading: 'YOUR SEED',
    lines: Object.freeze([
      'Your seed is never sent to a base or to the network. Nobody can sign as you without it.',
    ]),
  }),
]);

export const NOTICE_LINES = Object.freeze(NOTICE_GROUPS.flatMap((g) => g.lines));

// The network part, shown before a base is made (client set-up and `base init`). The second sentence is the base's own
// line that was already approved (D185 F20).
export const BASE_NETWORK_LINES = Object.freeze([
  ADDRESS,
  "While this base serves, anyone who knows its Base ID can find this device's internet address.",
  LOOKUPS,
  BASE_DEVICE,
  PLANNED,
]);
