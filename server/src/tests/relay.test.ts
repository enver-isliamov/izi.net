import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRelayConfig, validateUpstream, isValidHost, isValidPort, classifyProbeError, parseX25519 } from '../services/relay.service';
import { deriveX25519PublicKey } from '../utils/x25519';
import { mapExitInbound } from '../utils/exitinbound';
import { buildRelayLink, buildRelayGrpcLink, buildRelayXhttpLink, buildRelayWsLink, isRelayLinkUsable, RelaySettings } from '../utils/relay';

const privateKey = Buffer.alloc(32, 7).toString('base64url');
const relayUuid = 'ec848ba3-1111-4222-8333-444455556666';
const shortId = 'aabbccddeeff0011';
const upstream = {
  host: '89.125.17.44',
  port: 2443,
  uuid: '7e5e680d-c3fa-48d9-8e4e-1f2514ed3fb2',
  publicKey: 'Vd15GFt7w5wg0xESWVNO6rxlJqj8nKPGx_FGvC1yDAM',
  shortId: '5cb64dcd6d60c1',
  sni: 'dl.google.com',
  flow: 'xtls-rprx-vision',
};

test('X25519: публичный ключ выводится из raw private key (RFC 7748 vector)', () => {
  const rawPrivate = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex');
  const expected = Buffer.from('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a', 'hex').toString('base64url');
  assert.equal(deriveX25519PublicKey(rawPrivate.toString('base64url')), expected);
  assert.equal(deriveX25519PublicKey(rawPrivate.toString('hex')), expected);
});

test('buildRelayConfig: каскадный outbound и routing', () => {
  const cfg: any = buildRelayConfig({ privateKey, uuid: relayUuid, shortId, port: 10443, sni: 'dl.google.com', upstream });
  const outbound = cfg.outbounds.find((item: any) => item.tag === 'cascade-exit');
  assert.ok(outbound, 'нет cascade-exit');
  assert.equal(outbound.settings.vnext[0].address, upstream.host);
  assert.equal(outbound.settings.vnext[0].port, upstream.port);
  assert.equal(outbound.settings.vnext[0].users[0].id, upstream.uuid);
  assert.equal(outbound.settings.vnext[0].users[0].flow, 'xtls-rprx-vision');
  assert.equal(outbound.streamSettings.realitySettings.publicKey, upstream.publicKey);
  assert.equal(outbound.streamSettings.realitySettings.shortId, upstream.shortId);
  assert.equal(outbound.streamSettings.realitySettings.serverName, upstream.sni);
  const rules = cfg.routing.rules as any[];
  assert.ok(rules.some((rule) => rule.outboundTag === 'cascade-exit'), 'нет cascade catch-all');
  assert.ok(rules.some((rule) => rule.outboundTag === 'direct' && rule.domain?.includes('geosite:category-ru')), 'нет RU-direct domain rule');
  assert.ok(rules.some((rule) => rule.outboundTag === 'direct' && rule.ip?.includes('geoip:ru')), 'нет RU-direct ip rule');
  assert.equal(cfg.dns.servers[0], '77.88.8.8');
  assert.equal(cfg.outbounds.find((item: any) => item.tag === 'direct').settings.domainStrategy, 'UseIPv4');
  assert.equal(cfg.inbounds[0].listen, '127.0.0.1');
  assert.equal(cfg.inbounds[0].port, 10443);
  assert.equal(cfg.inbounds[0].settings.clients[0].id, relayUuid);
  assert.equal(cfg.inbounds[0].settings.clients[0].flow, 'xtls-rprx-vision');
  assert.deepEqual(cfg.inbounds.map((item: any) => item.tag), ['relay-in', 'relay-grpc', 'relay-xhttp', 'relay-ws', 'relay-socks']);
  assert.equal(cfg.inbounds[1].streamSettings.network, 'grpc');
  assert.equal(cfg.inbounds[2].streamSettings.network, 'xhttp');
  assert.equal(cfg.inbounds[3].streamSettings.network, 'ws');
  assert.equal(cfg.inbounds[4].protocol, 'socks');
});

test('buildRelayConfig: direct-режим без cascade-exit', () => {
  const cfg: any = buildRelayConfig({ privateKey, uuid: relayUuid, shortId, port: 10443, sni: 'dl.google.com', upstream: null });
  assert.ok(!cfg.outbounds.some((item: any) => item.tag === 'cascade-exit'));
  assert.deepEqual(cfg.routing.rules, []);
});

test('buildRelayConfig: flow=none не добавляет flow', () => {
  const cfg: any = buildRelayConfig({
    privateKey, uuid: relayUuid, shortId, port: 10443, sni: 'dl.google.com',
    upstream: { ...upstream, flow: 'none' },
  });
  const outbound = cfg.outbounds.find((item: any) => item.tag === 'cascade-exit');
  assert.equal('flow' in outbound.settings.vnext[0].users[0], false);
});

test('validateUpstream: отклоняет shell-инъекции и мусор', () => {
  assert.deepEqual(validateUpstream(upstream), []);
  const errors = validateUpstream({
    ...upstream,
    host: '1.2.3.4; touch /tmp/pwned',
    port: '2443; id' as any,
    uuid: 'not-a-uuid',
    publicKey: 'short',
    shortId: 'zzzz',
    sni: 'bad host',
    flow: 'weird',
  });
  assert.ok(errors.length >= 5);
  assert.ok(errors.some((item) => item.includes('upstream.host')));
  assert.ok(errors.some((item) => item.includes('upstream.port')));
  assert.ok(errors.some((item) => item.includes('upstream.uuid')));
});

test('validateUpstream: tunnel допускает только 127.0.0.1', () => {
  assert.deepEqual(validateUpstream({ ...upstream, host: '127.0.0.1', port: 2443, tunnel: true }), []);
  const errors = validateUpstream({ ...upstream, host: '89.125.17.44', tunnel: true });
  assert.ok(errors.some((item) => item.includes('127.0.0.1')));
});

test('isValidHost / isValidPort: границы', () => {
  assert.equal(isValidHost('89.125.17.44'), true);
  assert.equal(isValidHost('dl.google.com'), true);
  assert.equal(isValidHost('999.1.1.1'), false);
  assert.equal(isValidHost('bad host'), false);
  assert.equal(isValidPort(1), true);
  assert.equal(isValidPort(65535), true);
  assert.equal(isValidPort(0), false);
  assert.equal(isValidPort(65536), false);
  assert.equal(isValidPort('2443; id'), false);
});

test('classifyProbeError: различает TLS, UUID и timeout', () => {
  assert.match(classifyProbeError('x509: certificate is valid for dl.google.com', '000'), /^EXIT_TLS_HANDSHAKE/);
  assert.match(classifyProbeError('invalid request user id: 7e5e', '000'), /^EXIT_INVALID_USER/);
  assert.match(classifyProbeError('context deadline exceeded', '000'), /^EXIT_TIMEOUT/);
  assert.match(classifyProbeError('connection refused', '000'), /^EXIT_REFUSED/);
});

test('parseX25519: форматы xray x25519', () => {
  const a = parseX25519('Private key: AAA\nPublic key: BBB');
  assert.equal(a.privateKey, 'AAA');
  assert.equal(a.publicKey, 'BBB');
  const b = parseX25519('PrivateKey: CCC\nPassword: DDD');
  assert.equal(b.privateKey, 'CCC');
  assert.equal(b.publicKey, 'DDD');
});

test('buildRelayLink: параметры и usable-флаг', () => {
  const settings: RelaySettings = {
    ip: '104.143.201.3', port: 48390, sni: 'dl.google.com',
    publicKey: upstream.publicKey, shortId: upstream.shortId, uuid: relayUuid,
    cascade: true,
  };
  const link = buildRelayLink(settings);
  assert.match(link, /^vless:\/\/ec848ba3-/);
  assert.match(link, /sni=dl\.google\.com/);
  assert.match(link, /pbk=/);
  assert.match(link, /sid=5cb64dcd6d60c1/);
  assert.match(link, /flow=xtls-rprx-vision/);
  assert.match(link, /#MSK_AMS$/);
  const grpc = buildRelayGrpcLink(settings);
  assert.match(grpc, /type=grpc/);
  assert.match(grpc, /serviceName=link/);
  assert.match(grpc, /sni=www\.microsoft\.com/);
  assert.match(grpc, /#MSK_AMS_gRPC$/);
  const xhttp = buildRelayXhttpLink(settings);
  assert.match(xhttp, /type=xhttp/);
  assert.match(xhttp, /path=%2Fxhttp/);
  assert.match(xhttp, /sni=www\.samsung\.com/);
  assert.match(xhttp, /#MSK_AMS_XHTTP$/);
  const ws = buildRelayWsLink(settings);
  assert.match(ws, /type=ws/);
  assert.match(ws, /sni=izinet\.online/);
  assert.match(ws, /allowInsecure=1/);
  assert.match(ws, /#MSK_AMS_WS$/);
  assert.equal(isRelayLinkUsable(settings), true);
  assert.equal(isRelayLinkUsable({ ...settings, cascade: false }), false);
  assert.equal(isRelayLinkUsable(null), false);
});

test('mapExitInbound: паспорт exit с отсутствующим publicKey выводит pbk из privateKey', () => {
  const rawPrivate = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex');
  const expectedPublic = deriveX25519PublicKey(rawPrivate.toString('base64url'));
  const server = { id: 'exit-1', name: 'Amsterdam', ip: '89.125.17.44', public_host: '89.125.17.44' };
  const inbound = {
    id: 41,
    port: 2443,
    protocol: 'vless',
    enable: true,
    remark: 'vpn-main-2',
    settings: JSON.stringify({
      clients: [
        { id: '85c11b3f-804d-4966-a848-65aeded5e044', email: 'team', flow: '', enable: true },
        { id: '50a6d283-525e-4745-89cb-3aa2db9ddecf', email: 'user_003c0656_71nh_0', flow: 'xtls-rprx-vision', enable: true },
        { id: '7e5e680d-c3fa-48d9-8e4e-1f2514ed3fb2', email: 'relay-cascade', flow: 'xtls-rprx-vision', enable: true },
      ],
    }),
    streamSettings: JSON.stringify({
      realitySettings: {
        serverNames: ['dl.google.com'],
        shortIds: ['5cb64dcd6d60c1', '81ecc013819cec7d'],
        privateKey: rawPrivate.toString('base64url'),
      },
    }),
  };

  const info = mapExitInbound(server, inbound);
  assert.equal(info.publicKey, expectedPublic);
  assert.equal(info.publicKeySource, 'derived-from-private');
  assert.equal(info.uuid, '7e5e680d-c3fa-48d9-8e4e-1f2514ed3fb2');
  assert.equal(info.flow, 'xtls-rprx-vision');
  assert.equal(info.sni, 'dl.google.com');
  assert.equal(info.shortId, '5cb64dcd6d60c1');
  assert.equal(info.host, '89.125.17.44');
  assert.equal(info.port, 2443);
  assert.equal(info.clients.length, 3);
  assert.equal(info.headerType, 'none');
  assert.equal(info.tunnelHost, '127.0.0.1');
  assert.equal(info.tunnelPort, 2443);
});

test('mapExitInbound: HTTP header на 2443 даёт предупреждение', () => {
  const server = { id: 'exit-1', name: 'Amsterdam', ip: '89.125.17.44', public_host: '89.125.17.44' };
  const inbound = {
    id: 41,
    port: 2443,
    protocol: 'vless',
    enable: true,
    settings: JSON.stringify({ clients: [{ id: '7e5e680d-c3fa-48d9-8e4e-1f2514ed3fb2', email: 'relay-cascade', flow: 'xtls-rprx-vision', enable: true }] }),
    streamSettings: JSON.stringify({
      tcpSettings: { header: { type: 'http' } },
      realitySettings: { serverNames: ['dl.google.com'], shortIds: ['5cb64dcd6d60c1'], privateKey: Buffer.alloc(32, 7).toString('base64url') },
    }),
  };
  const info = mapExitInbound(server, inbound);
  assert.equal(info.headerType, 'http');
  assert.ok(info.warnings.some((item) => item.includes('header.type=http')));
});

test('buildRelayConfig: ws-tls outbound без flow и allowInsecure с сохранением RU-direct', () => {
  const wsUpstream = {
    host: 'izinet.online',
    port: 443,
    uuid: '4a668db8-1558-4d46-9ff5-99487dc6632b',
    transport: 'ws-tls' as const,
    sni: 'izinet.online',
    wsPath: '/izinet-ws',
    wsHost: 'izinet.online',
  };
  const cfg: any = buildRelayConfig({ privateKey, uuid: relayUuid, shortId, port: 10443, sni: 'dl.google.com', upstream: wsUpstream });
  const outbound = cfg.outbounds.find((item: any) => item.tag === 'cascade-exit');
  assert.ok(outbound, 'нет cascade-exit');
  assert.equal(outbound.settings.vnext[0].address, 'izinet.online');
  assert.equal(outbound.settings.vnext[0].port, 443);
  assert.equal(outbound.settings.vnext[0].users[0].id, wsUpstream.uuid);
  assert.equal('flow' in outbound.settings.vnext[0].users[0], false);
  assert.equal(outbound.streamSettings.network, 'ws');
  assert.equal(outbound.streamSettings.security, 'tls');
  assert.deepEqual(outbound.streamSettings.tlsSettings.alpn, ['http/1.1']);
  assert.equal(outbound.streamSettings.tlsSettings.serverName, 'izinet.online');
  assert.equal(outbound.streamSettings.tlsSettings.fingerprint, 'firefox');
  assert.equal('allowInsecure' in outbound.streamSettings.tlsSettings, false);
  assert.equal(outbound.streamSettings.wsSettings.path, '/izinet-ws');
  assert.equal(outbound.streamSettings.wsSettings.host, 'izinet.online');
  const rules = cfg.routing.rules as any[];
  assert.ok(rules.some((rule) => rule.outboundTag === 'direct' && rule.domain?.includes('geosite:category-ru')), 'нет RU-direct domain rule');
  assert.ok(rules.some((rule) => rule.outboundTag === 'cascade-exit'), 'нет cascade catch-all');
  assert.deepEqual(cfg.inbounds.map((item: any) => item.tag), ['relay-in', 'relay-grpc', 'relay-xhttp', 'relay-ws', 'relay-socks']);
});

test('validateUpstream: ws-tls без publicKey/shortId и валидация wsPath/transport', () => {
  assert.deepEqual(validateUpstream({
    host: 'izinet.online',
    port: 443,
    uuid: '4a668db8-1558-4d46-9ff5-99487dc6632b',
    transport: 'ws-tls',
    sni: 'izinet.online',
    wsPath: '/izinet-ws',
    wsHost: 'izinet.online',
  }), []);

  const badPath = validateUpstream({
    host: 'izinet.online',
    port: 443,
    uuid: '4a668db8-1558-4d46-9ff5-99487dc6632b',
    transport: 'ws-tls',
    sni: 'izinet.online',
    wsPath: 'no-slash; id',
  });
  assert.ok(badPath.some((item) => item.includes('upstream.wsPath')));

  const badTransport = validateUpstream({
    ...upstream,
    transport: 'quic' as any,
  });
  assert.ok(badTransport.some((item) => item.includes('upstream.transport')));
});
