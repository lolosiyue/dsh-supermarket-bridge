// Test double for the C# end-to-end check: a real BridgeServer with scripted handlers.
// Usage: node e2e-server.mjs <token>   → prints "PORT <n>" once listening.
import { BridgeServer } from '../src/bridge-core.js';

const token = process.argv[2];
const server = new BridgeServer({
  token, port: 0, pollMs: 1000,
  handlers: {
    hello: async (body) => ({ ok: true, bound: Array.isArray(body?.tools) && body.tools.length > 0 }),
    state: async () => ({ ok: true, bound: true }),
    event: async () => ({ ok: false, reason: 'unbound' }),
    chat: async (body) => {
      // Echo as a reply, then exercise a tool round-trip through the game.
      server.push({ type: 'reply', text: '[happy] 收到：' + body.text });
      server.push({ type: 'mood', mood: 83 });
      void server.callTool('inspect_shop', { query: body.text, offset: 0 }, 5000)
        .then((result) => server.push({ type: 'reply', text: 'tool:' + (result.ok ? 'ok:' : 'fail:') + result.result }));
      return { ok: true };
    },
  },
});
const port = await server.start();
process.stdout.write(`PORT ${port}\n`);
setTimeout(() => process.exit(0), 30_000).unref();
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
