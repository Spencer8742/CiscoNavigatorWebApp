import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer as createHttp } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';
import {
  keyLightFinder,
  mdcFinder,
  mdnsBrowse,
  mdnsInstances,
  mdnsQuery,
  neighbourMac,
  ssdpBrowse,
  webosFinder,
} from '../dist/testkit.js';

/**
 * How the backend looks for a device, and how it checks an address.
 *
 * Each stand-in below speaks only as much of a protocol as the real device
 * needs to be recognised by: what has to hold is that the right kind of
 * thing is found, the wrong kind is not, and nothing is asked of a device
 * that would change it.
 *
 *   node --test server/test/device-finders.test.mjs
 */

const LOCAL = '127.0.0.1';

/** A UDP socket that answers every datagram with what `reply` returns for it. */
async function udpResponder(reply) {
  const socket = createSocket('udp4');
  const heard = [];
  socket.on('message', (data, from) => {
    heard.push(data);
    for (const answer of [reply(data)].flat().filter(Boolean)) socket.send(answer, from.port, from.address);
  });
  await new Promise((resolve) => socket.bind(0, LOCAL, resolve));
  return { port: socket.address().port, heard, close: () => new Promise((resolve) => socket.close(resolve)) };
}

function dnsName(name) {
  return Buffer.concat([
    ...name.split('.').map((part) => Buffer.concat([Buffer.from([Buffer.byteLength(part)]), Buffer.from(part)])),
    Buffer.from([0]),
  ]);
}

/** An mDNS answer: the question echoed, then one PTR whose target points back into the question. */
function mdnsAnswer(service, instance) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(1, 6);
  const question = Buffer.concat([dnsName(service), Buffer.from([0, 12, 0, 1])]);
  // The instance label, then a pointer to the service name at offset 12.
  const target = Buffer.concat([Buffer.from([Buffer.byteLength(instance)]), Buffer.from(instance), Buffer.from([0xc0, 12])]);
  const record = Buffer.concat([
    Buffer.from([0xc0, 12]), // owner: the service name again
    Buffer.from([0, 12, 0, 1, 0, 0, 0, 120]),
    Buffer.from([target.length >> 8, target.length & 0xff]),
    target,
  ]);
  return Buffer.concat([header, question, record]);
}

function ssdpAnswer(headers) {
  return Buffer.from(
    ['HTTP/1.1 200 OK', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n'),
  );
}

async function httpServer(routes) {
  const requests = [];
  const server = createHttp((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const body = routes[req.url];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, LOCAL, resolve));
  return { port: server.address().port, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('asking the network', () => {
  test('an mDNS question asks for one service, to be answered directly', () => {
    const query = mdnsQuery('_elg._tcp.local');
    assert.equal(query.readUInt16BE(4), 1, 'one question');
    assert.equal(query.subarray(12, 12 + 17).toString('hex'), dnsName('_elg._tcp.local').toString('hex'));
    assert.equal(query.readUInt16BE(query.length - 4), 12, 'PTR');
    assert.equal(query.readUInt16BE(query.length - 2), 0x8001, 'IN, unicast answer wanted');
  });

  test('an answer names the instances of the service asked about, and only those', () => {
    const answer = mdnsAnswer('_elg._tcp.local', 'Elgato Key Light 1B1B');
    assert.deepEqual(mdnsInstances(answer, '_elg._tcp.local'), ['Elgato Key Light 1B1B']);
    assert.deepEqual(mdnsInstances(answer, '_ELG._tcp.local.'), ['Elgato Key Light 1B1B']);
    assert.deepEqual(mdnsInstances(answer, '_airplay._tcp.local'), []);
    // A question is not an answer, and noise is not either.
    assert.deepEqual(mdnsInstances(mdnsQuery('_elg._tcp.local'), '_elg._tcp.local'), []);
    for (const noise of [Buffer.alloc(0), Buffer.from('hello'), answer.subarray(0, 20), Buffer.alloc(64, 0xc0)]) {
      assert.deepEqual(mdnsInstances(noise, '_elg._tcp.local'), []);
    }
  });

  test('browsing finds what answers, once each', async () => {
    const light = await udpResponder(() => mdnsAnswer('_elg._tcp.local', 'Elgato Key Light 1B1B'));
    try {
      const found = await mdnsBrowse('_elg._tcp.local', {
        waitMs: 250,
        target: { address: LOCAL, port: light.port },
        interfaces: [LOCAL],
      });
      assert.deepEqual(found, [{ address: LOCAL, name: 'Elgato Key Light 1B1B' }]);
      assert.ok(light.heard.length >= 1);
    } finally {
      await light.close();
    }
  });

  test('nothing answering is nothing found, not an error', async () => {
    const quiet = await udpResponder(() => null);
    try {
      const opts = { waitMs: 150, target: { address: LOCAL, port: quiet.port }, interfaces: [LOCAL] };
      assert.deepEqual(await mdnsBrowse('_elg._tcp.local', opts), []);
      assert.deepEqual(await ssdpBrowse(['upnp:rootdevice'], opts), []);
      // And an interface that cannot be used is one fewer place asked.
      assert.deepEqual(await mdnsBrowse('_elg._tcp.local', { ...opts, interfaces: ['203.0.113.250'] }), []);
    } finally {
      await quiet.close();
    }
  });

  test('an SSDP search returns the headers of what answered', async () => {
    const tv = await udpResponder((data) => {
      const st = /^ST: (.+)$/m.exec(data.toString())?.[1]?.trim();
      return ssdpAnswer({ ST: st, 'DLNADeviceName.lge.com': 'Bedroom%20TV', Server: 'WebOS/4.1.0 UPnP/1.0' });
    });
    try {
      const found = await ssdpBrowse(['urn:lge-com:service:webos-second-screen:1'], {
        waitMs: 250,
        target: { address: LOCAL, port: tv.port },
        interfaces: [LOCAL],
      });
      assert.ok(found.length >= 1);
      assert.equal(found[0].address, LOCAL);
      assert.equal(found[0].headers['st'], 'urn:lge-com:service:webos-second-screen:1');
      assert.equal(found[0].headers['dlnadevicename.lge.com'], 'Bedroom%20TV');
      assert.match(tv.heard[0].toString(), /^M-SEARCH \* HTTP\/1\.1\r\n/);
      assert.match(tv.heard[0].toString(), /MAN: "ssdp:discover"/);
    } finally {
      await tv.close();
    }
  });

  test('a MAC address is read from the neighbour table, or not at all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'navigator-arp-'));
    const table = join(dir, 'arp');
    await writeFile(table, [
      'IP address       HW type     Flags       HW address            Mask     Device',
      '192.0.2.71       0x1         0x2         A0:B1:C2:D3:E4:F5     *        eth0',
      '192.0.2.72       0x1         0x0         00:00:00:00:00:00     *        eth0',
      '192.0.2.73       0x1         0x2         nonsense              *        eth0',
      '',
    ].join('\n'));
    try {
      assert.equal(await neighbourMac('192.0.2.71', table), 'a0:b1:c2:d3:e4:f5');
      assert.equal(await neighbourMac('192.0.2.72', table), null, 'still being resolved');
      assert.equal(await neighbourMac('192.0.2.73', table), null);
      assert.equal(await neighbourMac('192.0.2.99', table), null, 'never spoken to');
      assert.equal(await neighbourMac('192.0.2.71', join(dir, 'missing')), null, 'no table on this system');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('finding a Key Light', () => {
  test('what speaks Elgato\'s light API at an address is one, by the name it gives', async () => {
    const light = await httpServer({
      '/elgato/accessory-info': { productName: 'Elgato Key Light Air', displayName: 'Desk left', serialNumber: 'x' },
    });
    try {
      const find = keyLightFinder({ port: light.port, timeoutMs: 500 });
      assert.deepEqual(await find(LOCAL), {
        error: null,
        found: [{ address: LOCAL, name: 'Desk left', model: 'Elgato Key Light Air' }],
      });
      // A name is looked up, and the address is what is kept.
      assert.deepEqual((await find('localhost')).found.map((l) => l.address), [LOCAL]);
      assert.ok(light.requests.every((r) => r.startsWith('GET ')), 'only ever read from');
    } finally {
      await light.close();
    }
  });

  test('one with no name of its own, or older firmware, is still a Key Light', async () => {
    const unnamed = await httpServer({ '/elgato/accessory-info': { productName: 'Elgato Key Light', displayName: '' } });
    const old = await httpServer({ '/elgato/lights': { numberOfLights: 1, lights: [{ on: 1 }] } });
    try {
      assert.deepEqual((await keyLightFinder({ port: unnamed.port, timeoutMs: 500 })(LOCAL)).found, [
        { address: LOCAL, name: 'Elgato Key Light', model: 'Elgato Key Light' },
      ]);
      assert.deepEqual((await keyLightFinder({ port: old.port, timeoutMs: 500 })(LOCAL)).found, [
        { address: LOCAL, name: 'Key Light', model: null },
      ]);
    } finally {
      await unnamed.close();
      await old.close();
    }
  });

  test('something else at the address is not one', async () => {
    const other = await httpServer({ '/': 'hello', '/elgato/accessory-info': '<html>not json</html>', '/elgato/lights': [] });
    const closed = await httpServer({});
    const closedPort = closed.port;
    await closed.close();
    try {
      assert.deepEqual(await keyLightFinder({ port: other.port, timeoutMs: 500 })(LOCAL), { found: [], error: null });
      assert.deepEqual(await keyLightFinder({ port: closedPort, timeoutMs: 500 })(LOCAL), { found: [], error: null });
      const lost = await keyLightFinder({ port: other.port, timeoutMs: 500 })('no-such-light.invalid');
      assert.deepEqual(lost.found, []);
      assert.match(lost.error, /could not find an address for no-such-light\.invalid/);
    } finally {
      await other.close();
    }
  });

  test('on the network, each one that announces itself is asked what it is', async () => {
    const announcer = await udpResponder(() => mdnsAnswer('_elg._tcp.local', 'Elgato Key Light 1B1B'));
    const light = await httpServer({
      '/elgato/accessory-info': { productName: 'Elgato Key Light', displayName: 'Fill' },
    });
    try {
      const find = keyLightFinder({
        port: light.port,
        timeoutMs: 500,
        ask: { waitMs: 250, target: { address: LOCAL, port: announcer.port }, interfaces: [LOCAL] },
      });
      assert.deepEqual(await find(), {
        error: null,
        found: [{ address: LOCAL, name: 'Fill', model: 'Elgato Key Light' }],
      });
    } finally {
      await announcer.close();
      await light.close();
    }
  });
});

describe('finding an LG television', () => {
  async function webosSet() {
    const server = new WebSocketServer({ host: LOCAL, port: 0 });
    const messages = [];
    server.on('connection', (socket) => socket.on('message', (data) => messages.push(data.toString())));
    await new Promise((resolve) => server.once('listening', resolve));
    return {
      port: server.address().port,
      messages,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  const lgAnswers = (extra = {}) => (data) => {
    const st = /^ST: (.+)$/m.exec(data.toString())?.[1]?.trim();
    if (st === 'urn:lge-com:service:webos-second-screen:1') {
      return ssdpAnswer({ ST: st, 'DLNADeviceName.lge.com': 'Bedroom%20TV', ...extra });
    }
    // DIAL is where a set says how to wake it.
    return ssdpAnswer({ ST: st, WAKEUP: 'MAC=A0:B1:C2:D3:E4:F5;Timeout=10', ...extra });
  };

  test('on the network, a set says its name and the address that switches it on', async () => {
    const tv = await udpResponder(lgAnswers());
    try {
      const find = webosFinder({ ask: { waitMs: 300, target: { address: LOCAL, port: tv.port }, interfaces: [LOCAL] } });
      assert.deepEqual(await find(), {
        error: null,
        found: [{ address: LOCAL, name: 'Bedroom TV', model: null, mac: 'a0:b1:c2:d3:e4:f5' }],
      });
    } finally {
      await tv.close();
    }
  });

  test('something that answers DIAL but is not an LG is not offered', async () => {
    const other = await udpResponder((data) => {
      const st = /^ST: (.+)$/m.exec(data.toString())?.[1]?.trim();
      return st?.includes('dial') ? ssdpAnswer({ ST: st, Server: 'Roku/12 UPnP/1.0', WAKEUP: 'MAC=A0:B1:C2:D3:E4:F5' }) : null;
    });
    try {
      const find = webosFinder({ ask: { waitMs: 250, target: { address: LOCAL, port: other.port }, interfaces: [LOCAL] } });
      assert.deepEqual(await find(), { found: [], error: null });
    } finally {
      await other.close();
    }
  });

  test('a typed address is a set when a webOS socket opens there, and nothing is asked of it', async () => {
    const set = await webosSet();
    const silent = await udpResponder(() => null);
    const dir = await mkdtemp(join(tmpdir(), 'navigator-arp-'));
    const table = join(dir, 'arp');
    await writeFile(table, `header\n${LOCAL}  0x1  0x2  a0:b1:c2:00:00:01  *  eth0\n`);
    try {
      const find = webosFinder({
        timeoutMs: 500,
        endpoints: (address) => [`wss://${address}:1`, `ws://${address}:${set.port}`],
        ask: { waitMs: 200, target: { address: LOCAL, port: silent.port }, interfaces: [LOCAL] },
        arpTable: table,
      });
      assert.deepEqual(await find(LOCAL), {
        error: null,
        // No name without SSDP; the MAC from this machine's own table.
        found: [{ address: LOCAL, name: 'LG TV', model: null, mac: 'a0:b1:c2:00:00:01' }],
      });
      assert.deepEqual(set.messages, [], 'no registration was sent: no prompt went up on the set');
    } finally {
      await set.close();
      await silent.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a typed address that answers SSDP as an LG is one even with its socket shut', async () => {
    const tv = await udpResponder(lgAnswers());
    try {
      const find = webosFinder({
        timeoutMs: 400,
        endpoints: (address) => [`ws://${address}:1`],
        ask: { waitMs: 250, target: { address: LOCAL, port: tv.port }, interfaces: [LOCAL] },
        arpTable: '/nonexistent',
      });
      assert.deepEqual((await find(LOCAL)).found, [
        { address: LOCAL, name: 'Bedroom TV', model: null, mac: 'a0:b1:c2:d3:e4:f5' },
      ]);
    } finally {
      await tv.close();
    }
  });

  test('nothing there is nothing found, and a MAC address is never guessed', async () => {
    const silent = await udpResponder(() => null);
    const set = await webosSet();
    try {
      const base = {
        timeoutMs: 400,
        ask: { waitMs: 150, target: { address: LOCAL, port: silent.port }, interfaces: [LOCAL] },
        arpTable: '/nonexistent',
      };
      assert.deepEqual(await webosFinder({ ...base, endpoints: (a) => [`ws://${a}:1`] })(LOCAL), {
        found: [],
        error: null,
      });
      const [found] = (await webosFinder({ ...base, endpoints: (a) => [`ws://${a}:${set.port}`] })(LOCAL)).found;
      assert.deepEqual(found, { address: LOCAL, name: 'LG TV', model: null });
    } finally {
      await silent.close();
      await set.close();
    }
  });
});

describe('finding a Samsung display', () => {
  const sum = (bytes) => bytes.reduce((a, b) => a + b, 0) & 0xff;
  /** A status reply from display `id`: AA FF id len 'A' cmd data… checksum. */
  const statusReply = (id) => {
    const body = [0xff, id, 9, 0x41, 0x00, 1, 20, 0, 0x21, 1, 0, 0];
    return Buffer.from([0xaa, ...body, sum(body)]);
  };

  /** A display that answers frames addressed to any id in `answersTo`, as `saying(id)`. */
  async function display({ answersTo = [], saying = (id) => id, greeting = null, garbage = false }) {
    const frames = [];
    const server = createTcp((socket) => {
      socket.on('error', () => {});
      if (greeting) socket.write(greeting);
      socket.on('data', (data) => {
        frames.push([...data]);
        if (garbage) return void socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        // AA cmd id len checksum
        const id = data[2];
        if (answersTo.includes(id)) socket.write(statusReply(saying(id)));
      });
    });
    await new Promise((resolve) => server.listen(0, LOCAL, resolve));
    return { port: server.address().port, frames, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  test('one that answers to any ID says which is its own', async () => {
    const d = await display({ answersTo: [0xfe, 1], saying: () => 1 });
    try {
      assert.deepEqual(await mdcFinder({ port: d.port, timeoutMs: 600 })(LOCAL), {
        error: null,
        found: [{ address: LOCAL, name: 'Samsung display', model: 'MDC ID 1', displayId: 1 }],
      });
      assert.deepEqual(d.frames, [[0xaa, 0x00, 0xfe, 0x00, 0xfe]], 'one status read, and nothing else');
    } finally {
      await d.close();
    }
  });

  test('one that ignores the wildcard is found under the ID it does answer', async () => {
    const zero = await display({ answersTo: [0] });
    const one = await display({ answersTo: [1] });
    try {
      assert.equal((await mdcFinder({ port: zero.port, timeoutMs: 600 })(LOCAL)).found[0].displayId, 0);
      assert.equal((await mdcFinder({ port: one.port, timeoutMs: 600 })(LOCAL)).found[0].displayId, 1);
      // Every frame it was sent is a status read: command 0, no data.
      for (const frame of [...zero.frames, ...one.frames]) {
        for (let i = 0; i < frame.length; i += 5) assert.deepEqual([frame[i], frame[i + 1], frame[i + 3]], [0xaa, 0, 0]);
      }
    } finally {
      await zero.close();
      await one.close();
    }
  });

  test('one that only echoes the wildcard is kept under the wildcard', async () => {
    const d = await display({ answersTo: [0xfe] });
    try {
      assert.equal((await mdcFinder({ port: d.port, timeoutMs: 600 })(LOCAL)).found[0].displayId, 0xfe);
    } finally {
      await d.close();
    }
  });

  test('one that wants a PIN first is still a Samsung display, and says so', async () => {
    const d = await display({ greeting: 'MDCSTART<<TLS>>' });
    try {
      const { found, error } = await mdcFinder({ port: d.port, timeoutMs: 600 })(LOCAL);
      assert.equal(error, null);
      assert.equal(found.length, 1);
      assert.equal('displayId' in found[0], false);
      assert.match(found[0].model, /Secure MDC/);
      assert.deepEqual(d.frames, [], 'no PIN was tried, and no frame sent in the clear');
    } finally {
      await d.close();
    }
  });

  test('nothing there, or something else there, is not a display', async () => {
    const other = await display({ garbage: true });
    const silent = await display({});
    const gone = await display({});
    const gonePort = gone.port;
    await gone.close();
    try {
      assert.deepEqual(await mdcFinder({ port: other.port, timeoutMs: 400 })(LOCAL), { found: [], error: null });
      assert.deepEqual(await mdcFinder({ port: silent.port, timeoutMs: 400 })(LOCAL), { found: [], error: null });
      assert.deepEqual(await mdcFinder({ port: gonePort, timeoutMs: 400 })(LOCAL), { found: [], error: null });
    } finally {
      await other.close();
      await silent.close();
    }
  });

  test('there is no looking for one on the network', async () => {
    const { found, error } = await mdcFinder()();
    assert.deepEqual(found, []);
    assert.match(error, /Enter its address/);
  });
});
