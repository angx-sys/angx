import readline from 'node:readline';
import { Writable } from 'node:stream';

// The two ways the command line asks a question (moved out of bin/angx.js in step 13.4 so that a test can feed them a
// fake terminal; same behaviour). `stdin` and `stdout` are streams; for the real program they are process.stdin and
// process.stdout. Nothing here touches the network or a file.
export function makeTerminalIo({ stdin, stdout }) {
  let rl = null;
  let lines = null;
  // True once the input has ended (Ctrl+D, a closed input, or the last piped line was read): asking again would answer
  // empty for ever. An empty line that was typed is not the end.
  let ended = false;

  // Ask one question and read one line. Lines are buffered, so piped input with several answers works;
  // if the input has ended, the answer is empty.
  async function ask(question) {
    if (rl === null) {
      rl = readline.createInterface({ input: stdin });
      lines = rl[Symbol.asyncIterator]();
    }
    stdout.write(question);
    const next = await lines.next();
    if (next.done) ended = true;
    // Ctrl+D leaves the cursor behind the question: on a terminal the next line must start on a new line.
    if (next.done && stdin.isTTY) stdout.write('\n');
    return next.done ? '' : next.value;
  }

  // Ask for a secret. On a terminal the typed characters are not shown. When input is piped, it is a plain read.
  async function askSecret(question) {
    if (!stdin.isTTY) return ask(question);
    // Only one reader may hold the input while the hidden line is typed. A second one (the reader of `ask`) would
    // keep the same line and give it to the next question, so the next question would be answered at once with the
    // old text (step 13.4, finding 9: found by a probe on a pseudo-terminal). It is made again by the next `ask`.
    if (rl !== null) {
      rl.close();
      rl = null;
      lines = null;
    }
    stdout.write(question);
    // This output swallows everything readline would echo, so the typed line is never shown.
    const hidden = new Writable({ write(chunk, encoding, done) { done(); } });
    const secretRl = readline.createInterface({ input: stdin, output: hidden, terminal: true });
    let answered = false;
    const answer = await new Promise((resolve) => {
      secretRl.once('close', () => {
        if (!answered) ended = true; // closed before a line came: the input has ended
        resolve('');
      });
      secretRl.on('SIGINT', () => { secretRl.close(); stdout.write('\n'); process.exit(130); });
      secretRl.question('', (text) => { answered = true; resolve(text); });
    });
    secretRl.close();
    stdout.write('\n');
    return answer;
  }

  function close() {
    rl?.close();
  }

  function inputEnded() {
    return ended;
  }

  return { ask, askSecret, close, inputEnded };
}
