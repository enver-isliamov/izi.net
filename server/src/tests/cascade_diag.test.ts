import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  checkExitCascadeInbound,
  checkExitCascadeInboundForExit,
  classifySshBannerResult,
  classifyWsUpgradeResult,
  parseHostCascadeSnapshot,
  probeSshBanner,
  probeWsUpgrade,
} from '../utils/cascadeDiag';

function startTempServer(handler: (socket: net.Socket) => void): Promise<{ server: net.Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      handler(sock);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('unexpected server address'));
        return;
      }
      const close = () =>
        new Promise<void>((res) => {
          for (const s of sockets) s.destroy();
          server.close(() => res());
        });
      resolve({ server, port: addr.port, close });
    });
  });
}

test('probeSshBanner: получает SSH-баннер и классифицирует как ok', async () => {
  const { port, close } = await startTempServer((sock) => {
    sock.write('SSH-2.0-OpenSSH_9.6p1 Ubuntu\r\n');
    sock.end();
  });
  try {
    const res = await probeSshBanner('127.0.0.1', port, 1500);
    assert.equal(res.tcpConnected, true);
    assert.equal(res.bannerReceived, true);
    assert.ok(res.banner.startsWith('SSH-2.0-OpenSSH_9.6p1'));
    const cls = classifySshBannerResult(res, '127.0.0.1', port, true);
    assert.equal(cls.status, 'ok');
  } finally {
    await close();
  }
});

test('probeSshBanner: открытый TCP без баннера ловит блокировку payload (Антипаттерн №13)', async () => {
  const { port, close } = await startTempServer(() => {
    // Имитируем дроп TCP-payload: соединение принято, но ответ не приходит.
  });
  try {
    const res = await probeSshBanner('127.0.0.1', port, 250);
    assert.equal(res.tcpConnected, true);
    assert.equal(res.bannerReceived, false);
    const failCls = classifySshBannerResult(res, '104.143.201.3', 48390, true);
    assert.equal(failCls.status, 'fail');
    assert.ok(failCls.detail.includes('Антипаттерн №13'));
    const warnCls = classifySshBannerResult(res, '104.143.201.3', 48390, false);
    assert.equal(warnCls.status, 'warn');
    assert.ok(warnCls.detail.includes('Антипаттерн №13'));
  } finally {
    await close();
  }
});

test('probeSshBanner: закрытый порт классифицируется как tcpConnected=false fail', async () => {
  const { port, close } = await startTempServer((sock) => sock.destroy());
  await close();

  const res = await probeSshBanner('127.0.0.1', port, 1000);
  assert.equal(res.tcpConnected, false);
  assert.equal(res.bannerReceived, false);
  const cls = classifySshBannerResult(res, '127.0.0.1', port, false);
  assert.equal(cls.status, 'fail');
});

test('classifyWsUpgradeResult: корректно классифицирует все ключевые HTTP-статусы', () => {
  assert.equal(classifyWsUpgradeResult({ upgraded: true, statusCode: 101, contentType: '', ms: 10 }).status, 'ok');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 400, contentType: '', ms: 10 }).status, 'warn');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 403, contentType: 'text/html', ms: 10 }).status, 'fail');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 404, contentType: 'text/plain', ms: 10 }).status, 'fail');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 200, contentType: 'text/html', ms: 10 }).status, 'fail');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 502, contentType: 'text/html', ms: 10 }).status, 'fail');
  assert.equal(classifyWsUpgradeResult({ upgraded: false, statusCode: 0, contentType: '', error: 'timeout', ms: 6000 }).status, 'fail');
});

test('checkExitCascadeInbound: валидирует :2443 header.type и клиентов', () => {
  assert.equal(checkExitCascadeInbound([]).status, 'warn');

  const ok = checkExitCascadeInbound([
    {
      port: 2443,
      enable: true,
      streamSettings: JSON.stringify({ security: 'reality', tcpSettings: { header: { type: 'none' } } }),
      settings: JSON.stringify({ clients: [{ email: 'relay-cascade', enable: true }] }),
    },
  ]);
  assert.equal(ok.status, 'ok');

  const httpHeader = checkExitCascadeInbound([
    {
      port: 2443,
      enable: true,
      streamSettings: { security: 'reality', tcpSettings: { header: { type: 'http' } } },
      settings: { clients: [{ email: 'relay-cascade', enable: true }] },
    },
  ]);
  assert.equal(httpHeader.status, 'fail');
  assert.ok(httpHeader.detail.includes('fix_exit_2443_header.py'));
});

test('parseHostCascadeSnapshot: разбирает срез служб и усекает UUID до 8 символов', () => {
  const snap = parseHostCascadeSnapshot([
    'ws_service=active',
    'ws_port8080=yes',
    'ws_config=/izinet-ws|4a668db8-full-secret-uuid|1',
    'nginx_service=active',
    'nginx_ws_location=yes',
    'tunnel_service=activating',
    'sync_timer=active',
    'sync_last=2026-12-27 sync ok',
  ].join('\n'));

  assert.equal(snap.wsService, 'active');
  assert.equal(snap.wsPort8080, true);
  assert.equal(snap.wsPath, '/izinet-ws');
  assert.equal(snap.wsUuidPrefix, '4a668db8');
  assert.equal(snap.wsClientsCount, 1);
  assert.equal(snap.nginxService, 'active');
  assert.equal(snap.nginxWsLocation, true);
  assert.equal(snap.tunnelService, 'activating');
  assert.equal(snap.syncTimer, 'active');
  assert.equal(snap.syncLast, '2026-12-27 sync ok');
  assert.ok(!JSON.stringify(snap).includes('full-secret-uuid'));
});

test('checkExitCascadeInboundForExit: выбирает только настроенный exitHost среди нескольких серверов', () => {
  const healthyOther = {
    server: { id: 'de1', name: 'Germany', ip: '198.51.100.10', api_url: 'https://de.example.com:2053' },
    inbounds: [
      {
        port: 2443,
        enable: true,
        streamSettings: { security: 'reality', tcpSettings: { header: { type: 'none' } } },
        settings: { clients: [{ email: 'relay-cascade', enable: true }] },
      },
    ],
  };
  const brokenExit = {
    server: { id: 'nl1', name: 'Amsterdam', ip: '89.125.17.44', domain: 'vpn.izinet.online', api_url: 'http://x3-ui:2053' },
    inbounds: [
      {
        port: 2443,
        enable: true,
        streamSettings: { security: 'reality', tcpSettings: { header: { type: 'http' } } },
        settings: { clients: [{ email: 'relay-cascade', enable: true }] },
      },
    ],
  };

  const res = checkExitCascadeInboundForExit([healthyOther, brokenExit], { exitHost: '89.125.17.44', exitPort: 2443 });
  assert.equal(res.status, 'fail');
  assert.ok(res.detail.includes('Amsterdam'));
  assert.ok(res.detail.includes('fix_exit_2443_header.py'));

  const missing = checkExitCascadeInboundForExit([healthyOther, brokenExit], { exitHost: '203.0.113.55', exitPort: 2443 });
  assert.equal(missing.status, 'warn');
  assert.ok(missing.detail.includes('203.0.113.55'));

  const loopbackHint = checkExitCascadeInboundForExit(
    [healthyOther, brokenExit],
    { exitHost: '127.0.0.1', exitPort: 2443, tunnel: true },
    '89.125.17.44'
  );
  assert.equal(loopbackHint.status, 'fail');
  assert.ok(loopbackHint.detail.includes('Amsterdam'));

  const loopbackLocal = checkExitCascadeInboundForExit(
    [healthyOther, brokenExit],
    { exitHost: '127.0.0.1', exitPort: 2443, tunnel: true }
  );
  assert.equal(loopbackLocal.status, 'fail');
  assert.ok(loopbackLocal.detail.includes('Amsterdam'));

  const secondRemote = {
    server: { id: 'fi1', name: 'Finland', ip: '198.51.100.20', api_url: 'https://fi.example.com:2053' },
    inbounds: healthyOther.inbounds,
  };
  const ambiguous = checkExitCascadeInboundForExit(
    [healthyOther, secondRemote],
    { exitHost: '127.0.0.1', exitPort: 2443, tunnel: true }
  );
  assert.equal(ambiguous.status, 'warn');
  assert.ok(ambiguous.detail.includes('невозможно однозначно определить'));

  const loadErr = checkExitCascadeInboundForExit(
    [healthyOther, { server: brokenExit.server, inbounds: [], loadError: 'ECONNREFUSED' }],
    { exitHost: '89.125.17.44', exitPort: 2443 }
  );
  assert.equal(loadErr.status, 'fail');
  assert.ok(loadErr.detail.includes('Amsterdam'));
  assert.ok(loadErr.detail.includes('ECONNREFUSED'));

  const localByServerIp = {
    server: { id: 'nl-local', name: 'Amsterdam Local', ip: 'http://x3-ui:2053' },
    inbounds: [
      {
        port: 2444,
        enable: true,
        streamSettings: { security: 'reality', tcpSettings: { header: { type: 'http' } } },
        settings: { clients: [{ email: 'relay-cascade', enable: true }] },
      },
    ],
  };
  const customPort = checkExitCascadeInboundForExit(
    [healthyOther, localByServerIp],
    { exitHost: '127.0.0.1', exitPort: 2444, tunnel: true }
  );
  assert.equal(customPort.status, 'fail');
  assert.ok(customPort.detail.includes('Amsterdam Local'));
  assert.ok(customPort.detail.includes(':2444'));
});

test('probeWsUpgrade: connectHost + servername проходит валидацию SAN и падает при несовпадении', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'izinet-ws-test-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  const sockets = new Set<net.Socket>();
  let server: https.Server | null = null;

  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
        '-keyout', keyPath, '-out', certPath,
        '-subj', '/CN=cdn.izinet.online',
        '-addext', 'subjectAltName=DNS:cdn.izinet.online',
      ],
      { stdio: 'ignore' }
    );
    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);

    server = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(400);
      res.end('expected upgrade');
    });
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    server.on('upgrade', (req, socket) => {
      assert.equal(req.headers.host?.split(':')[0], 'cdn.izinet.online');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });

    const port = await new Promise<number>((resolve, reject) => {
      server!.on('error', reject);
      server!.listen(0, '127.0.0.1', () => {
        const addr = server!.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('unexpected https server address'));
          return;
        }
        resolve(addr.port);
      });
    });

    const okRes = await probeWsUpgrade(`https://cdn.izinet.online:${port}/izinet-ws`, 2000, {
      connectHost: '127.0.0.1',
      ca: cert,
    });
    assert.equal(okRes.upgraded, true);
    assert.equal(okRes.statusCode, 101);
    assert.equal(classifyWsUpgradeResult(okRes, 'Gcore CDN').status, 'ok');

    const badRes = await probeWsUpgrade(`https://wrong.izinet.online:${port}/izinet-ws`, 2000, {
      connectHost: '127.0.0.1',
      ca: cert,
    });
    assert.equal(badRes.upgraded, false);
    assert.equal(badRes.statusCode, 0);
    assert.ok(badRes.error, 'ожидалась ошибка проверки TLS SAN для wrong.izinet.online');
  } finally {
    for (const s of sockets) s.destroy();
    if (server) {
      await new Promise<void>((res) => server!.close(() => res()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
