import {createServer} from 'node:http';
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
  process.stderr.write('fake engine crashing on purpose\n');
  process.exit(3);
}

const portIndex = args.indexOf('--port');
const port = portIndex >= 0 ? Number(args[portIndex + 1]) : NaN;
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('fake engine: missing --port\n');
  process.exit(2);
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    if (mode === 'nohealth') {
      res.writeHead(503, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'loading'}));
      return;
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({status: 'ok'}));
    return;
  }

  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: {message: 'bad json'}}));
        return;
      }
      if (process.env.FAKE_ENGINE_REQUEST_FILE) {
        writeFileSync(process.env.FAKE_ENGINE_REQUEST_FILE, JSON.stringify(body));
      }
      if (mode === 'chat-error') {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: {message: 'fake failure'}}));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'close',
      });
      const lastUser = [...(body.messages || [])]
        .reverse()
        .find(message => message.role === 'user');
      const prompt = lastUser?.content ?? '';
      const slow = mode === 'slow' || prompt.includes('slow');
      const tokens = slow
        ? [
            'slow',
            ' token',
            ' stream',
            ...Array.from({length: 40}, (_, i) => ` ${i}`),
          ]
        : ['Hello', ', ', 'local', ' world', '!'];
      let index = 0;
      let aborted = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          aborted = true;
        }
      });

      const sendNext = () => {
        if (aborted || res.destroyed) {
          return;
        }
        if (index >= tokens.length) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{index: 0, delta: {}, finish_reason: 'stop'}],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        const token = tokens[index];
        index += 1;
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-fake',
            choices: [{index: 0, delta: {content: token}, finish_reason: null}],
          })}\n\n`,
        );
        setTimeout(sendNext, slow ? 120 : 5);
      };
      sendNext();
    });
    return;
  }

  res.writeHead(404, {'Content-Type': 'application/json'});
  res.end(JSON.stringify({error: {message: 'not found'}}));
});

server.on('error', error => {
  process.stderr.write(`fake engine: ${error.message}\n`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`fake engine listening on ${port}\n`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 400).unref();
});
