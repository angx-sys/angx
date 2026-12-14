# ANGX

A simple logging tool for work in progress and things given freely and regularly, with witnesses who were there.

## What it is

In ANGX you keep public, signed logs: entries are only ever added, and the program never changes or removes one.

An operational node logs work in progress: what you build, test, fix or fail at. A commons node logs something you give freely and regularly, like a weekly repair evening or free machine time.

People who came and saw it can add their word: "real" or "not real".

## Who runs what

Hackerspaces and makerspaces are natural first users. Many are run by their own members, who decide together with no single authority, and they already gather people who build open software and hardware. The same logs fit any work in progress or anything given freely and regularly.

Anyone can run nodes: a person, a team, a workshop, a school, a farm or a clinic.

A base is different: it runs only in an open, shared space, on a small device that everyone can see. It keeps copies of the logs that local and visiting builders leave there, and confirms, without taking sides, that people met in front of it.

The test: Can a stranger walk in at its open times, without paying, joining or being let in by someone who has a stake in what is witnessed there, and meet others in front of a device that stands where everyone can see it?

No program checks the test; people who visit do, with their own "real" or "not real" about the base.

## How it works

The client runs on your laptop: you keep your nodes, post signals and witness others with it.

The base runs on a small computer with a screen that stays in the space; you check in by joining its own network and typing the code on its screen.

When you and the person whose work you saw check in at the same base together, the base confirms you met there, and that is what lets your "real" count. The base confirms only the meeting, never whether the work is good.

Your node's log can be fetched over the internet only while your own client is syncing; a copy you leave at a base can be read only by people who left a copy there too.

## Try it

ANGX is a working prototype, so far run only on Linux, and the base only on a laptop, not yet on a small device in a real space.

You need Node 24 or newer. Install Node 24 first. With nvm: nvm install 24.

```
git clone https://github.com/angx-sys/angx.git
cd angx
npm install --ignore-scripts
npx install-electron --no
```

Run these two commands once. The first makes root the owner of Electron's sandbox helper, the second lets it run with root's rights. The sandbox keeps the client's screens fenced off from the rest of your system, and your system allows it only this way:

```
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

Do not "fix" the error with `--no-sandbox`: that turns the sandbox off.

```
npm run app
```

Try it with an empty folder, not your real work: press "choose folder" at the bottom of the window, pick an empty folder, confirm it, and the client offers you a new identity there. To start over, choose another empty folder; the old one is left as it was. Two copies of the client on one machine use the same data folder. Start one at a time.

Sync starts once your folder holds an identity and you have accepted the privacy notice; while it runs, your internet address is visible to the machines it contacts, so press "pause" at the bottom if you only want to look around.

There is also a command line: in the same folder, type alias angx="node bin/angx.js", then angx privacy to start; SPEC.md lists the commands.

## Open and safe

ANGX is open: open code, and logs meant to be read by anyone.

Its aim is to keep the people and spaces that do good work safe, and it does not fully do that yet. The "What others can see" section of SPEC.md lists plainly what others can see today and what is planned.

The network layer may change: Reticulum is being considered in place of Hyperswarm.

## Docs

- SPEC.md: how it works, entry by entry, and what others can see.
- WALKTHROUGH.md: one person's first visit to a base.
- SCREENS.md: twelve screens from the client and the base.
- docs/FIREWALL.md: what to allow in a firewall so a base and sync can be reached

## License

AGPL-3.0-or-later.
