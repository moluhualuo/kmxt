import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RedisSecurityState } from '../src/security/security-state.js';

// Speak RESP to the real Redis client, including pipelined startup commands.
async function fixture(t, rejectAuth = false) {
  const commands = [];
  let connections = 0;
  const sockets = new Set();
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let pending = '';
    socket.on('data', (data) => {
      pending += data.toString();
      while (pending) {
        const lines = pending.split('\r\n');
        const count = Number(lines[0].slice(1));
        if (lines.length < count * 2 + 2) break;
        const command = Array.from({ length: count }, (_, i) => lines[i * 2 + 2]);
        pending = lines.slice(count * 2 + 1).join('\r\n');
        commands.push(command);
        socket.write(command[0] === 'AUTH' && rejectAuth
          ? '-WRONGPASS invalid username-password pair or user is disabled.\r\n'
          : command[0] === 'PING' ? '+PONG\r\n' : '+OK\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return { url: `redis://127.0.0.1:${server.address().port}`, commands, connections: () => connections };
}

test('provider URL credentials work without reading an obsolete secret file', async (t) => {
  const redis = await fixture(t);
  const url = new URL(redis.url);
  url.username = 'service';
  url.password = 'p%40ss%3Aword';
  const state = new RedisSecurityState({ redis: { url: url.href, passwordFile: '/missing/obsolete-secret' } });
  t.after(() => { if (state.client?.isOpen) state.client.destroy(); });
  await state.initialize();
  assert.equal(await state.ping(), true);
  assert.deepEqual(redis.commands.find(([name]) => name === 'AUTH'), ['AUTH', 'service', 'p@ss:word']);
});

test('an internal URL without authentication works without a password file', async (t) => {
  const redis = await fixture(t);
  const state = new RedisSecurityState({ redis: { url: redis.url } });
  t.after(() => { if (state.client?.isOpen) state.client.destroy(); });
  await state.initialize();
  assert.equal(redis.commands.some(([name]) => name === 'AUTH'), false);
});

test('password files preserve special characters and custom ACL usernames', async (t) => {
  const redis = await fixture(t);
  const directory = await mkdtemp(path.join(tmpdir(), 'kmxt-redis-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const passwordFile = path.join(directory, 'password');
  await writeFile(passwordFile, 'p@ss:%word\n');
  const state = new RedisSecurityState({ redis: { url: redis.url.replace('://', '://service@'), passwordFile } });
  t.after(() => { if (state.client?.isOpen) state.client.destroy(); });
  await state.initialize();
  assert.deepEqual(redis.commands.find(([name]) => name === 'AUTH'), ['AUTH', 'service', 'p@ss:%word']);
});

test('WRONGPASS rejects initialization without reconnecting', async (t) => {
  const redis = await fixture(t, true);
  const state = new RedisSecurityState({ redis: { url: redis.url.replace('://', '://default:wrong@') } });
  await assert.rejects(() => state.initialize(), /Redis authentication failed/);
  assert.equal(redis.connections(), 1);
  assert.equal(state.client.isOpen, false);
});
