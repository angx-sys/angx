# ANGX: specification

## What ANGX is

ANGX is a way for people to keep a signed, permanent record of what they build and what they give, held by the people themselves. A steward keeps two kinds of append-only log: an operational log for work in progress, and a commons log for things given freely and regularly.

---

## Terms

| Term | Meaning |
| --- | --- |
| **steward** | A person who keeps logs in ANGX. One seed makes all their keys. |
| **node** | One piece of work or one provision, with its own key and log. |
| **operational** | A node that records work in progress. |
| **commons** | A node that records something freely and regularly given. |
| **signal** | An entry a steward writes in a node's log. |
| **witness** | A steward who says "real" or "not real" about a node or base. |
| **"real"** | A witness's signed word that what they saw is as described, not that it is good. |
| **"not real"** | A witness's signed word that what they saw is not as described. Never a vote. |
| **receipt** | A note signed by a base and the observed node: both were connected to that base together. It proves the meeting, not the seeing. |
| **stamp** | A base's signature on an entry, made while the writer is connected to it. It lets a "not real" count, because it shows the writer was there. |
| **slip** | A note a base signs for every node that checks in: this node was connected. Only the person keeps it. |
| **base** | A program on a small device that stays in an open, shared space. |
| **room** | The copies of logs people left at a base in person. |
| **hall** | The nodes at a base that enough witnesses have said are real, by the rules below; nobody chooses them. |
| **line** | A partnership between two bases. Only one can stand between two bases. |
| **peer** | A person whose node has a base as its home hall and sits in it now. Only peers speak for a base. |
| **home hall** | The first hall a node enters, written once in its own log. |
| **place** | A base where you left a copy of a node in person. Your view starts from your places. |
| **check in** | Join a base's own network, type its code, and prove the node's key to the base. |
| **library** | A public list of a steward's nodes and replicated nodes. |
| **replicated** | Another steward's node whose log your client keeps. |
| **design** | A plan that has not met the world yet: drawings, code, a recipe. Never in a hall, never witnessed. |
| **pointer** | A signed "this design is worth seeing" in a node's log. It carries no weight. |

---

## Operational log

### Registration

| Field | Status | Description |
| --- | --- | --- |
| Node ID | Automatic | The node's public key, 64 hex characters. |
| Log | Mandatory | operational. |
| Node Type | Mandatory | One value from the list below. Fixed for good. |
| Description | Mandatory | What is being built or tested. 1 to 120 characters. Fixed for good. |
| Location | Optional | An area, not an address. 1 to 64 characters. Public and permanent. |
| Contact | Optional | 1 to 64 characters. Public and permanent. |
| Curation | Mandatory | open or consent-required. Fixed for good. Consent-required: the node enters a hall only with the steward's own signature. |
| Built From | Optional | A web link, a hyper:// link or a node ID. 1 to 256 characters. |
| Timestamp | Automatic | For display only. |

Example, Ana:

- **Node type:** water
- **Description:** "A ceramic and sand filter that cleans river water to drinking standard, tested at the Belgrade makerspace."
- **Location:** "Belgrade, the makerspace by the river"
- **Contact:** "Ask for Ana at the makerspace front desk"
- **Curation:** open

### Node type — operational

| Type | Field |
| --- | --- |
| food | Food production, preservation, distribution infrastructure |
| water | Water access, purification, storage, distribution systems |
| shelter | Housing construction, materials, spatial infrastructure methods |
| health | Healthcare delivery, medical devices, public health systems |
| energy | Energy generation, storage, distribution, off-grid systems |
| connectivity | Communications hardware, protocols, mesh/satellite infrastructure |
| tools | Means of making and repair: machines, instruments, fabrication and repair methods, workshops |

### Steward signal

| Field | Status | Description |
| --- | --- | --- |
| Signal ID | Automatic | The node ID and the entry's number. Worked out, never stored. |
| Node ID | Automatic | The posting node. |
| Timestamp | Automatic | For display. |
| Signal Type | Mandatory | operational, failure, learning or retired. |
| Message | Mandatory | 1 to 120 characters. |
| Attachment | Optional | Learning only. One file up to 10,000,000 bytes, kept in the node's drive; the entry holds the link and the file's hash. A picture is scanned for hidden details first. |
| Resolved via | Optional | Learning only. A signal of another node, held in your data folder, that the fix came from. |
| Successor | Optional | Retired only. The node this work became. |

| Signal | Meaning | Example |
| --- | --- | --- |
| operational | Work progressing as intended. | *Prototype four assembled at the makerspace. Ceramic blend two has run three weeks, output steady at six litres an hour.* |
| failure | Work cannot progress or the method has failed. | *Local ceramic batch cracked after 72 hours of use. Flow fell to one litre an hour. Prototype five is on hold.* |
| learning | Something confirmed through experience, worth sharing. | *Composite blend works: eight hours of continuous filtering. Full method documented and attached as a file.* |
| retired | Work permanently done. | *Filter work closed here after four years. Version two now has its own node. All logs remain public and readable.* |

After a retired signal the program writes nothing more to the node.

---

## Commons log

### Registration

Same fields as the operational log, except that Log is commons and Description says what is provided.

Example, Nada at the Belgrade makerspace:

- **Node type:** tools
- **Description:** "A free repair evening every Thursday at the makerspace: bring a broken device, and members help you fix it."
- **Location:** "Belgrade, the makerspace by the river"

### Node type — commons

| Type | Provision |
| --- | --- |
| food | Free food — meals, agricultural surplus, preserved goods |
| water | Free water — access, filtration, distribution, desalination |
| shelter | Free space — accommodation, workspace, storage |
| health | Free medical provision — medicine, vaccines, cold-chain storage |
| energy | Free energy — access, charging, microgrids, stranded or idle capacity |
| connectivity | Free connectivity — wifi, mesh, backhaul, satellite |
| tools | Free tools — tool lending, machine time, fabrication, repair |
| knowledge | Free knowledge — consultation, legal aid, translation, technical guidance |

### Steward signal

Same fields as the operational log.

| Signal | Meaning | Example |
| --- | --- | --- |
| operational | Provision being fulfilled as described. | *Thursday repair evening: eleven devices came in, eight left working, three wait for parts we ordered.* |
| failure | Provision cannot be met. | *No repair evening this Thursday, the workshop roof is leaking. Back next week at the same time.* |
| learning | Something discovered worth sharing. | *A numbered list at the door halved the waiting. The list and how we run it are attached as a file.* |
| retired | Provision permanently ended. | *Thursday repair evenings have ended after three years. The tools stay in the space. Thank you all.* |

---

## Witnessing

| Field | Status | Description |
| --- | --- | --- |
| Witness Node ID | Automatic | The witnessing node. |
| Observed ID | Mandatory | The node, or the base, the word is about. |
| Word | Mandatory | real, not-real or taken-back. |
| Message | Mandatory | 1 to 120 characters. Optional for taken-back. |
| Referenced Signal | Optional | One signal of the observed node. |
| Receipt | Automatic | With "real" about a node. |
| Stamp | Automatic | With "not real", and with any word about a base. |
| Hall entry | Automatic | With "not real" about a node: the hall entry that shows which hall it sat in. |

Examples of the message:

| Word | Example |
| --- | --- |
| real | *Watched Ana run the filter on a jar of cloudy river water at the makerspace. The water came out clear.* |
| not real | *Went to the makerspace twice on its open evenings. No filter was there, and nobody had seen one run.* |
| taken-back | *I took the word back: I had misread the date of my visit and cannot say I saw it that day.* |

What a word says depends on the log of the observed node:

| Word | About | Meaning |
| --- | --- | --- |
| real | an operational node | I saw this work, and it exists and runs as described. |
| not real | an operational node | I saw this work, and it is not as described. |
| real | a commons node | I saw or used this provision, and it is given freely as described. |
| not real | a commons node | I saw or used this provision, and it is not given as described. |

If the client does not hold the observed node's log, it shows the word alone.

When a word counts:
- A witness's latest word on a node is the one that counts. A "not real" or a taken-back cancels that witness's earlier "real".
- A "real" about a node counts only with a receipt.
- A "not real" counts as evidence only with a stamp and the hall entry it cites. Without them it is valid but counts for nothing.
- A "real" about a base needs a stamp and counts for nothing in any hall.
- A base confirms only that devices were connected to it together, not that the work is good or true.
- A "real" shows to you only when its writer's own node sits in a hall that your places reach.

---

## Base

A base is a program on a small device that stays in an open, shared space. The test: Can a stranger walk in at its open times, without paying, joining or being let in by someone who has a stake in what is witnessed there, and meet others in front of a device that stands where everyone can see it?

Stewards, teams, farms, clinics, schools, private workshops and every institution run nodes, never a base.

A closed space uses nodes for its work, witnessed at an open base nearby.

No program checks the test. People visiting is the check. A witness may say "real" or "not real" about the base itself:

| Word | Meaning | Example message |
| --- | --- | --- |
| real | I was here, and this is an open, shared space: anyone can walk in at its open times without paying or joining, and the device stands where everyone can see it. | *Came on the Tuesday open evening. The door was open, nobody asked who I was, and the device stood by the entrance.* |
| not real | I was here, and this is not the open, shared space it claims to be. | *A private garage, not a shared space. Nobody but the owner could let me in, and no one else was there.* |

A base has its own seed and three logs: identity, hall and lines.

### Base identity

| Field | Status | Description |
| --- | --- | --- |
| Base ID | Automatic | The identity log's public key, 64 hex characters. |
| Name | Mandatory | 1 to 64 characters. |
| Description | Optional | One sentence. 1 to 120 characters. |
| Location | Mandatory | An area, not an address. 1 to 64 characters. Public and permanent. |
| Contact | Optional | 1 to 64 characters. Public and permanent. |

Example, the Belgrade makerspace:

- **Name:** "Belgrade Makerspace"
- **Description:** "A workshop by the river in Belgrade, open to anyone with a project, with an electronics bench and a wood shop."
- **Location:** "Belgrade, by the river"
- **Contact:** "Ask for Bojan at the front desk"

### Room and check-in

- A check-in gives a slip; the base keeps no record. The code on its screen changes every minute.
- A copy is the node's own log, the witness logs held about it, and the design logs it cites.
- The room is served only on a private address, never on the internet. A full room refuses new copies and deletes none.

### Hall

The base's program writes hall entries; the base steward chooses nobody.

| Action | Meaning |
| --- | --- |
| added | A node entered. It cites the two "real" it rests on. |
| removed | A node left, and the entry cites why. |
| retired | The base is closed for good. |

A node can enter only after its steward left a copy of it at that base in person.
- A base with no standing line: two "real" about the node, each with this base's receipt, from two different people.
- A base with lines: one "real" from a peer of this base, with this base's receipt, and one from a peer of a base joined to this base by one line.
- Two nodes that only vouch for each other never get in. A consent-required node also needs its own signature.

The next time the node checks in at that base and leaves a copy, its program writes a home entry in its log: the base, and the hall entry that added it. The first one counts.

A node leaves when the rule that let it in stops being met: a witness changed their word, or a line ended that took a witness's base out of reach.

### Lines

| Action | Meaning |
| --- | --- |
| accepted | The line is made. Written by the receiving base. |
| joined | The proposing base records that the line exists. |
| withdrawn | One of the four who signed the line takes back their yes. |
| cut | The line is ended by evidence. |

A proposal is made by a peer of one base, checked in at the other. It cites two nodes of the other base's hall that are not the proposer's own, two nodes of the proposer's own hall, and the proposer's own "real" on one of them. A second peer of the proposer's base countersigns.

An acceptance is made by hand by a peer of the receiving base, checked in there and facing the proposer. It must be another person, who has left a copy in the proposer's base. A second peer of the receiving base countersigns. Refusing writes nothing. A proposal is accepted once.

A line ends in three ways:
- Withdrawal. Any of the four who signed it takes back their own yes, checked in at their own home base. Example reason: *The free school now asks visitors to sign up first, so I take back the yes I signed for this line.*
- Cut. A peer of one of the two bases, checked in at their own home base, gives a reason and two "not real" entries about the line, from two people whose home bases differ; each home base is one of the line's two, or joined to one by a line the cutter names. The cutter is one of the two. The same two entries cut once. Example reason: *Two witnesses found the free school locked on its open evenings, twice. It is not the open space it claims.*
- By fact. A line ends by itself when a node it cited leaves its hall.

### Retire

A retired entry cannot be undone. After it no node enters and no new line is accepted. Standing lines and halls go on standing; a line can still be withdrawn, and a node still leaves if its witnesses change their word. The room takes no new copy but still gives slips and receipts. A named successor base is shown and has no weight.

### Reach and restore

The client says how far a node or base is from your places: "Reached, your own place.", "Reached, 2 steps away." or "Not reached from your places." A step is one line.

A base restored from its seed must be given its own three logs first, copied from a partner; without them it refuses. The room is not restored.

---

## Library

A library is a list written only by its own key. It has two kinds of line.

| Line | Key | Value |
| --- | --- | --- |
| Own node | The node ID. | A claim signed by the node's own key. A copied claim stays valid for good. |
| Replicated node | The node ID. | The word replicates, and nothing else. It claims nothing about the node. |

A reader skips any line that does not check. The library is off until the steward turns it on.

---

## Replicated

A steward may replicate other nodes' logs. Each is checked in full and kept apart from the steward's own. A replicated log is never passed on.

---

## Designs and pointers

### Design

| Field | Status | Description |
| --- | --- | --- |
| Design ID | Automatic | The design log's public key. Entries: design, then design-version. |
| Description | Mandatory | 1 to 120 characters. |
| Domain | Mandatory | One commons node type. |
| Open to pointers | Mandatory | yes or no. |
| Source | Optional | A web link, a hyper:// link or an ID. 1 to 256 characters. |
| File | Optional | One file per version, up to 10,000,000 bytes, with its drive version and hash. |

Each version repeats the whole set, and the newest counts.

Example, Ceca's next tank:

- **Description:** "A rainwater tank for flat roofs, drawn to hold two thousand litres, with calculations and a parts list."
- **Domain:** water
- **Open to pointers:** yes

### Pointer

| Field | Status | Description |
| --- | --- | --- |
| Design ID | Mandatory | Not the node's own. |
| Stance | Mandatory | worth-seeing or taken-back. |
| Message | Optional | 1 to 120 characters. |

Example, Ana's pointer:

- **Stance:** worth-seeing
- **Message:** "Worth seeing: fits flat roofs. The drawings are clear, the calculations add up, and the parts are easy to find."

The program refuses a pointer to a design it does not hold, to your own, or to one not open to pointers. The newest stance counts.

---

## Search

`angx query` and the search tab ask only the nodes your places reach, from the copies your client holds. Nothing is sent.

You can filter by log (operational or commons), node type, location words, signal type, a date range (by the writers' own clocks), whether a "real" counts for you, a cited signal, built-from words and signal text.

---

## Command line

In the project folder, type `alias angx="node bin/angx.js"`, then `angx --data <folder> <command>`; only `demo` and `privacy` run without `--data`.

| Command | What it does |
| --- | --- |
| init | Makes a new identity, shows its seed once and asks you to type it back. |
| restore | Makes an identity again from a backup folder and the seed you type. |
| status | Shows your identity and whether your logs check out; `--show-seed` prints the seed after you type YES. |
| register | Adds a node, operational or commons, and its first entry to your log. |
| nodes | Lists your nodes. |
| signal | Posts a signal to one of your nodes. |
| witness | Posts your "real" or "not real", with a message, about another node or a base. |
| show | Shows one of your nodes; show base and show node show a base or a node you hold a copy of. |
| fetch | Gets a file attached to a signal of another node, over the network, into a file you name. |
| verify | Checks the signatures and order of every log in your folder. |
| export | Writes a backup of your logs to a folder. |
| import | Reads one backup file into your folder. |
| demo | Runs a short example with a throwaway identity in a temporary folder. |
| sync | Serves your own logs and fetches the copies you replicate, over the network, while it runs. |
| library | Shows or changes which of your nodes are listed in your library, shows its key while it is on, and reads another library. |
| base | Sets up and runs a base: `init`, `restore`, `room`, `hall` and `retire`. |
| checkin | Checks one of your nodes in at a base and offers to leave a copy of its log. |
| slips | Lists the slips bases gave you; `slips forget` drops them, all or from one base, after you say yes. |
| design | Writes, lists, shows or fetches designs: `new`, `version`, `list`, `show` and `fetch`. |
| pointer | Posts, or takes back, a pointer from one of your nodes to a design. |
| line | Handles a line between two bases: `propose`, `pending`, `accept`, `cosign`, `withdraw` and `cut`. |
| query | Searches the nodes your places reach, from the copies you hold. |
| privacy | Shows the privacy notice. |

---

## Limits

| Limit | Value |
| --- | --- |
| Description, signal, witness and pointer message, reason | 120 characters |
| Location, contact, base name | 64 characters |
| Built from, source, attachment link | 256 characters |
| Attachment or design file | 10,000,000 bytes |
| A replicated node log, a design log, one log in a room copy | 10,000 entries, 64 MiB |
| Base log | 20,000 entries, 64 MiB |
| Library lines read | 10,000, 16 MiB |
| Room size | 2 GiB (the base steward may change it) |
| Copies held | 5,000 (the base steward may change it) |
| New copies in the room | 600 an hour |

---

## What others can see

Sync uses Hyperswarm. It serves your own logs, designs and files, and fetches replicated logs.

### Your logs

What you write in a log is public once you share it, and it can never be removed. This includes a "real", a "not real", a pointer, a home hall, and a line you signed. A file you attach is public as soon as it is stored, even if nothing is written to name it. A pointer you take back stays in your log, marked as taken back.

### The network

While sync runs, your internet address is visible to every machine it contacts. Anyone who knows a node id can find the machine that serves that node. If one sync serves several of your nodes, the machines that contact it can tell that those nodes come from one machine. While sync runs, anyone watching the network may see which logs your device asks for. While your library is on, anyone with its key can see which nodes are yours. Hiding internet addresses is planned. It is not built. Until it is, treat your address as visible whenever sync runs.

### Bases

When you leave a copy at a base, you also send every witness log you hold about that node. Witness logs show who met whom, and at which base. A base's device sees every node that checks in. It keeps no record, but a changed program could. A line shows the node ids of the four peers who signed it. A home hall ties a node to one base forever.

### Your seed

Your seed is never sent to a base or to the network. Nobody can sign as you without it.

### Also visible today

A base that serves is listed for anyone who has its Base ID, with its internet address. Your seed, the list of bases where you left copies, and the logs of the halls you visited are kept in your data folder. Anyone who has your computer can read them. The location of a base is an area, and it is public. The location and the contact of a node are optional, and public if you give them.

### What stays protected

A slip is kept only by the person who got it. The base keeps no record that you were there. A node's location and contact are left empty unless you write them.

### What is planned

Protecting the data folder on your computer is planned too. It will be its own task, designed with specialists, before the program is used where people are at risk.

---

## How data moves

Each log is served only by the machine that writes it: your node logs, designs and library by your own sync while it runs, and a base's identity, hall and line logs by the base while it is online. Nobody passes on a log they replicated, so while a steward is offline, their log cannot be fetched from the internet. A copy left at a base stays in its room, on a private address, and is read only by a node that left a copy there. A slip never leaves your data folder; a receipt travels inside the witness entry it belongs to.

A client learns of a node it has never met only through its places. For each base it holds, it asks for the identity log, then the hall and line logs, then each node log in the hall, one at a time, every ten minutes while sync runs or when you press refresh. A line adds one step of reach: the other base, its hall and its nodes join the next round, up to four rounds. Search then reads those logs from your own copies and asks the network nothing.

---

## Entry format, for developers

Every log entry is one block: `{"body":{...},"sig":"<128 hex>"}`.
- The block is canonical JSON: keys sorted, no spaces, whole numbers only. Any other byte form is invalid.
- Text is trimmed and NFC. Limits count code points. Over-limit text and unknown fields are refused.
- The signature is Ed25519 over `"angx/entry/v1"`, a zero byte and the canonical body. It verifies under the node ID.
- Each body holds type, node ID, seq (from 0), prev (the BLAKE2b-256 hash of the previous block, null at seq 0) and a display timestamp.
- Keys come from the seed by Corestore's derivation, named identity, op/n, cm/n, ds/n and library. A base has its own seed and base/identity, base/collection, base/partners.
- A backup is one file per log. A restore imports the logs first, so a restored seed cannot fork a log.

### Fields of line entries

Every entry holds the base's ID and an action. A citation is an ID, an entry number and that entry's hash.

| Action | Fields |
| --- | --- |
| accepted | Proposal: the proposer's base, node and home entry; two cited hall entries of each base; the proposer's own "real"; signature. Acceptance: the accepter's node and home entry; a receipt; the accepter's slip from the proposer's base; signature. Second peers: for each side a node, home entry, slip and countersignature. Optional: the entry that ended an earlier line between the two bases; the acceptance this proposal remakes. |
| joined | The accepted entry, cited. |
| withdrawn | The accepted entry; the signer's node, home entry and signature; an optional reason, 1 to 120 characters. |
| cut | The accepted entry; the signer's node, home entry and signature; a reason, 1 to 120 characters; two cited "not real" entries; optionally one cited line that gives the second witness's home base its reach. |

The base adds, to accepted, withdrawn and cut, how many entries its own hall log held, with the hash of the last one.

### Limits for developers

| Limit | Value |
| --- | --- |
| Facts the client judges at once | 3,000 |
| One copy in a room | 64 MiB, 100 witness logs, 1 design log, 30 seconds |
| Copies taken at once | 2 |
| Connections to a room | 32 |
| Stamp and receipt requests | 20 each, per connection |
| Wrong codes | 5 per connection, 10 a minute per room |
| Line proposal file | 16 KiB |
| Backup names matched on import | 0 to 999 of each kind |

---

## Not built yet

- Hiding internet addresses.
- Protecting the data folder.
- The network layer may change. Reticulum is considered in place of Hyperswarm.
- angx-reader and angx-bridge, as possible later tools.
