// Fake NanoAttention CLI for the engine tests. Imitates `nano run`:
// reads the prompt from stdin, writes reply text to stdout and stats to stderr.
import {writeFileSync} from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_ENGINE_ARGS_FILE) {
  writeFileSync(
    process.env.FAKE_ENGINE_ARGS_FILE,
    JSON.stringify({args, cwd: process.cwd(), pid: process.pid}),
  );
}

const mode = process.env.FAKE_ENGINE_MODE || 'normal';
if (mode === 'exit') {
  process.stderr.write('fake nano crashing on purpose\n');
  process.exit(3);
}

const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  if (process.env.FAKE_ENGINE_REQUEST_FILE) {
    writeFileSync(process.env.FAKE_ENGINE_REQUEST_FILE, JSON.stringify({prompt}));
  }
  if (mode === 'chat-error') {
    process.stderr.write('fake nano failure\n');
    process.exit(1);
  }
  const slow = mode === 'slow' || prompt.includes('slow');
  const tokens = slow
    ? ['slow', ' token', ' stream', ...Array.from({length: 40}, (_, i) => ` ${i}`)]
    : ['Hello', ', ', 'local', ' world', '!'];
  let index = 0;
  let stopped = false;
  const sendNext = () => {
    if (stopped) {
      return;
    }
    if (index >= tokens.length) {
      process.stderr.write('stop: stop-token\n');
      process.exit(0);
    }
    process.stdout.write(tokens[index]);
    index += 1;
    setTimeout(sendNext, slow ? 120 : 5);
  };
  const stop = () => {
    stopped = true;
    process.exit(143);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  sendNext();
});
