#!/usr/bin/env node
import { run, CLEAR_SCREEN_AND_HISTORY } from '../src/cli.js';
import { makeTerminalIo } from '../src/terminal-io.js';

const terminal = makeTerminalIo({ stdin: process.stdin, stdout: process.stdout });

const io = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  ask: terminal.ask,
  askSecret: terminal.askSecret,
  inputEnded: terminal.inputEnded,
  // base init needs a real terminal: the seed must not reach a file or a pipe, and is wiped from the screen (D140, T5).
  isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  clearScreen: () => process.stdout.write(CLEAR_SCREEN_AND_HISTORY),
};

process.exitCode = await run(process.argv.slice(2), io);
terminal.close();
