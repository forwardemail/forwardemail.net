/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

const IORedis = require('ioredis');
const test = require('ava');

const guardRedisClient = require('#helpers/guard-redis-client');
const isRedisError = require('#helpers/is-redis-error');

//
// A Redis server that answers INFO and GET.  It closes the connection on a
// command that names the key "poison" (as Redis does on a command it cannot
// take), and once only on one that names "blip" (a network fault), and
// counts the connections made to it.
//
async function createServer() {
  let blipped = false;
  const server = net.createServer((socket) => {
    server.made++;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      const text = data.toString('latin1');
      if (text.includes('poison') || (text.includes('blip') && !blipped)) {
        blipped = blipped || text.includes('blip');
        socket.destroy();
        return;
      }

      for (const command of text.split(/\*\d+\r\n/).filter(Boolean)) {
        const name = command.split('\r\n')[1]?.toLowerCase();
        if (name === 'info') {
          const info = '# Server\r\nloading:0\r\n';
          socket.write(`$${info.length}\r\n${info}\r\n`);
        } else if (name === 'get') socket.write('$2\r\nok\r\n');
        else socket.write('+OK\r\n');
      }
    });
  });
  server.made = 0;
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

// a client made as any part of the app makes one: nothing asks for the guard
async function connect(t, server) {
  const client = new IORedis({
    port: server.address().port,
    host: '127.0.0.1',
    maxRetriesPerRequest: 3,
    lazyConnect: true
  });
  client.on('error', () => {});
  t.teardown(() => {
    client.disconnect();
    server.close();
  });
  await client.connect();
  return client;
}

// (the alert is logged once an hour for the process: this test is the first
//  to close a connection twice, so it is the one that sees it)
test.serial(
  'a command the server closes the connection on is sent again once, then fails',
  async (t) => {
    const server = await createServer();
    const client = await connect(t, server);
    const alerts = [];
    // (the same client is not guarded twice, so this only sets nothing)
    t.is(guardRedisClient(client), client);
    const logger = require('#helpers/logger');
    const { fatal } = logger;
    logger.fatal = (err, meta) => alerts.push({ err, meta });
    t.teardown(() => {
      logger.fatal = fatal;
    });

    const [poison, bystander] = await Promise.all([
      client.get('poison:secret-part-of-key').catch((err) => err),
      client.get('bystander').catch((err) => err)
    ]);
    t.true(isRedisError(poison));
    // (sent with it on the same connections, so it fails with it)
    t.true(isRedisError(bystander));
    // the connection made first, and the one the commands were sent again on
    t.is(server.made, 2);

    // what is asked next is answered, on one more connection, which stays
    t.is(await client.get('fine'), 'ok');
    await delay(500);
    t.is(server.made, 3);

    // admins are told which command it was, without its key or values
    t.is(alerts.length, 1);
    t.true(alerts[0].err.isCodeBug);
    t.like(alerts[0].meta, {
      command: 'get',
      args: 1,
      key_prefix: 'poison',
      unanswered: 2
    });
    t.false(JSON.stringify(alerts[0]).includes('secret-part-of-key'));
  }
);

test('without the guard the same command closes connection after connection', async (t) => {
  const server = await createServer();
  const client = await connect(t, server);
  // (ioredis itself listens on the socket, not for this event)
  client.removeAllListeners('close');

  client.get('poison').catch(() => {});
  await delay(1000);
  t.true(server.made > 5);
});

test('a connection lost once has its commands sent again and answered', async (t) => {
  const server = await createServer();
  const client = await connect(t, server);
  t.is(await client.get('blip'), 'ok');
  t.is(server.made, 2);
});

test('a blocking command waits through a lost connection', async (t) => {
  const server = await createServer();
  const client = await connect(t, server);
  // (BLPOP on the "blip" key: the connection closes under it once, and the
  //  server's answer on the next one reaches the caller)
  t.is(await client.blpop('blip', 0), 'OK');
});

test('a backlog too large to send again fails when the connection is lost', async (t) => {
  const server = await createServer();
  const client = await connect(t, server);
  // the server stops answering (it reads and says nothing), and more
  // commands than may be sent again pile up behind it
  const sockets = [];
  server.on('connection', (socket) => sockets.push(socket));
  await client.get('first');
  client.stream.pause();
  const waiting = [];
  for (let i = 0; i <= guardRedisClient.MAX_SENT_AGAIN; i++)
    waiting.push(client.get(`key${i}`).catch((err) => err));
  client.stream.destroy();
  const results = await Promise.all(waiting);
  t.true(results.every((err) => isRedisError(err)));
  // and the next command is answered on the next connection
  t.is(await client.get('fine'), 'ok');
});
