import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createProxyTransport,
  fetchPublicResource,
  proxyUrlFromEnv,
  type ProxiedRequestTransport,
  type PublicRequestTransport,
} from '../src/http-client.ts';
import type { DnsLookup } from '../src/network-policy.ts';

const PROXY = 'http://pithos:run-token@host.docker.internal:4567';

/** A container under Pithos egress mode has no DNS at all. */
const noDns: DnsLookup = async (hostname) => {
  throw new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
};

const directMustNotRun: PublicRequestTransport = async () => {
  throw new Error('direct transport must not run in proxy mode');
};

const EGRESS = { PITHOS_EGRESS_STATUS: 'ready' };

describe('proxy settings from the environment', () => {
  it('uses the proxy only when Pithos reports egress mode', () => {
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: PROXY }), PROXY);
    assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: PROXY }), undefined);
    assert.equal(
      proxyUrlFromEnv({ PITHOS_EGRESS_STATUS: 'unavailable', HTTPS_PROXY: PROXY }),
      undefined,
    );
    assert.equal(proxyUrlFromEnv({ PITHOS_EGRESS_STATUS: '', https_proxy: PROXY }), undefined);
  });

  it('prefers HTTPS_PROXY, then https_proxy', () => {
    assert.equal(
      proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: PROXY, https_proxy: 'http://other:1' }),
      PROXY,
    );
    assert.equal(proxyUrlFromEnv({ ...EGRESS, https_proxy: PROXY }), PROXY);
  });

  it('falls back to the lowercase variable when the uppercase one is unusable', () => {
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: '  ', https_proxy: PROXY }), PROXY);
    assert.equal(
      proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: 'socks5://127.0.0.1:1080', https_proxy: PROXY }),
      PROXY,
    );
  });

  it('ignores missing, empty, malformed and non-HTTP proxy values', () => {
    assert.equal(proxyUrlFromEnv({ ...EGRESS }), undefined);
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: '  ' }), undefined);
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: 'not a url' }), undefined);
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), undefined);
    assert.equal(proxyUrlFromEnv({ ...EGRESS, HTTP_PROXY: PROXY }), undefined);
  });
});

describe('public HTTP client through a proxy', () => {
  it('sends the request to the proxy when the container has no DNS', async () => {
    const calls: Array<{ url: string; proxy: string }> = [];
    const proxyTransport: ProxiedRequestTransport = async (url, proxyUrl) => {
      calls.push({ url: url.href, proxy: proxyUrl });
      return {
        response: new Response('Proxied page', { headers: { 'content-type': 'text/plain' } }),
      };
    };

    const resource = await fetchPublicResource('https://docs.example/page#frag', {
      proxyUrl: PROXY,
      lookup: noDns,
      transport: directMustNotRun,
      proxyTransport,
    });

    assert.equal(resource.body, 'Proxied page');
    assert.equal(resource.finalUrl, 'https://docs.example/page');
    assert.deepEqual(calls, [{ url: 'https://docs.example/page', proxy: PROXY }]);
  });

  it('refuses plain HTTP because the proxy tunnels HTTPS only', async () => {
    let calls = 0;
    const proxyTransport: ProxiedRequestTransport = async () => {
      calls += 1;
      return { response: new Response('never') };
    };

    await assert.rejects(
      fetchPublicResource('http://docs.example/', {
        proxyUrl: PROXY,
        lookup: noDns,
        proxyTransport,
      }),
      /only HTTPS URLs.*retry with https:\/\//i,
    );
    assert.equal(calls, 0);
  });

  it('still refuses a host that local DNS resolves to a non-public address', async () => {
    let calls = 0;
    const proxyTransport: ProxiedRequestTransport = async () => {
      calls += 1;
      return { response: new Response('never') };
    };
    const lookup: DnsLookup = async () => [{ address: '10.0.0.5', family: 4 }];

    await assert.rejects(
      fetchPublicResource('https://intranet.example/', {
        proxyUrl: PROXY,
        lookup,
        proxyTransport,
      }),
      /non-public address/i,
    );
    assert.equal(calls, 0);
  });

  it('refuses local names and non-public IP literals without calling the proxy', async () => {
    let calls = 0;
    const proxyTransport: ProxiedRequestTransport = async () => {
      calls += 1;
      return { response: new Response('never') };
    };
    for (const url of ['https://localhost/', 'https://127.0.0.1/', 'https://[fd00::1]/']) {
      await assert.rejects(
        fetchPublicResource(url, { proxyUrl: PROXY, lookup: noDns, proxyTransport }),
        /public Internet host|non-public address/i,
      );
    }
    assert.equal(calls, 0);
  });

  it('revalidates every redirect hop before asking the proxy again', async () => {
    const seen: string[] = [];
    const proxyTransport: ProxiedRequestTransport = async (url) => {
      seen.push(url.href);
      if (url.hostname === 'start.example') {
        return {
          response: new Response(null, {
            status: 302,
            headers: { location: 'https://final.example/page' },
          }),
        };
      }
      if (url.hostname === 'final.example') {
        return {
          response: new Response(null, {
            status: 301,
            headers: { location: 'http://plain.example/' },
          }),
        };
      }
      return { response: new Response('never') };
    };

    await assert.rejects(
      fetchPublicResource('https://start.example/', {
        proxyUrl: PROXY,
        lookup: noDns,
        proxyTransport,
      }),
      /only HTTPS URLs/i,
    );
    assert.deepEqual(seen, ['https://start.example/', 'https://final.example/page']);
  });

  it('does not use the direct transport even when local DNS answers', async () => {
    let proxied = 0;
    const proxyTransport: ProxiedRequestTransport = async () => {
      proxied += 1;
      return { response: new Response('ok', { headers: { 'content-type': 'text/plain' } }) };
    };
    const lookup: DnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    const resource = await fetchPublicResource('https://docs.example/', {
      proxyUrl: PROXY,
      lookup,
      transport: directMustNotRun,
      proxyTransport,
    });
    assert.equal(resource.body, 'ok');
    assert.equal(proxied, 1);
  });

  it('refuses mixed public and private local DNS answers', async () => {
    let calls = 0;
    const proxyTransport: ProxiedRequestTransport = async () => {
      calls += 1;
      return { response: new Response('never') };
    };
    const lookup: DnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.10', family: 4 },
    ];
    await assert.rejects(
      fetchPublicResource('https://mixed.example/', { proxyUrl: PROXY, lookup, proxyTransport }),
      /non-public address/i,
    );
    assert.equal(calls, 0);
  });

  it('stops waiting for a slow local lookup and lets the proxy resolve the host', async () => {
    const never: DnsLookup = () => new Promise(() => undefined);
    const proxyTransport: ProxiedRequestTransport = async () => ({
      response: new Response('ok', { headers: { 'content-type': 'text/plain' } }),
    });
    const started = Date.now();
    const resource = await fetchPublicResource('https://slow-dns.example/', {
      proxyUrl: PROXY,
      lookup: never,
      proxyTransport,
      proxyLookupTimeoutMs: 50,
      timeoutMs: 5_000,
    });
    assert.equal(resource.body, 'ok');
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  });
});

function errorChainText(error: unknown): string {
  const parts: string[] = [];
  for (let current = error, depth = 0; current instanceof Error && depth < 8; depth += 1) {
    parts.push(current.message, current.stack ?? '', JSON.stringify(current));
    current = current.cause;
  }
  return parts.join('\n');
}

async function withProxy(
  onConnect: (target: string, socket: import('node:stream').Duplex) => void,
  run: (proxyUrl: string, seen: { authorization?: string; targets: string[] }) => Promise<void>,
): Promise<void> {
  const seen: { authorization?: string; targets: string[] } = { targets: [] };
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    seen.authorization = request.headers['proxy-authorization'];
    seen.targets.push(request.url ?? '');
    onConnect(request.url ?? '', socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as AddressInfo;
  try {
    await run(`http://pithos:run-token@127.0.0.1:${port}`, seen);
  } finally {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
}

const reply =
  (status: number, reason: string) => (_target: string, socket: import('node:stream').Duplex) =>
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);

describe('public HTTP client against a real proxy', () => {
  const token = 'run-token';
  const tokenBase64 = Buffer.from(`pithos:${token}`).toString('base64');

  it('explains a 403 as a policy refusal, without the proxy credentials', async () => {
    await withProxy(reply(403, 'Forbidden'), async (proxyUrl, seen) => {
      await assert.rejects(
        fetchPublicResource('https://blocked.example/', { proxyUrl, lookup: noDns }),
        (error: Error) => {
          assert.match(error.message, /proxy refused blocked\.example \(HTTP 403\)/i);
          assert.match(error.message, /egress\.allow/);
          const chain = errorChainText(error);
          assert.ok(!chain.includes(token) && !chain.includes(tokenBase64), chain);
          return true;
        },
      );
      assert.equal(seen.authorization, `Basic ${tokenBase64}`);
      assert.deepEqual(seen.targets, ['blocked.example:443']);
    });
  });

  for (const [status, reason, expected] of [
    [407, 'Proxy Authentication Required', /proxy rejected its credentials \(HTTP 407\)/i],
    [502, 'Bad Gateway', /proxy could not reach down\.example \(HTTP 502\)/i],
    [503, 'Service Unavailable', /proxy is busy \(HTTP 503\)/i],
    [418, "I'm a teapot", /proxy answered HTTP 418 for down\.example/i],
  ] as const) {
    it(`does not blame the allowlist for a proxy ${status}`, async () => {
      await withProxy(reply(status, reason), async (proxyUrl) => {
        await assert.rejects(
          fetchPublicResource('https://down.example/', { proxyUrl, lookup: noDns }),
          (error: Error) => {
            assert.match(error.message, expected);
            assert.doesNotMatch(error.message, /egress\.allow/);
            const chain = errorChainText(error);
            assert.ok(!chain.includes(token) && !chain.includes(tokenBase64), chain);
            return true;
          },
        );
      });
    });
  }

  it('fetches a page through a CONNECT tunnel and follows a redirect with a new tunnel', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pithos-web-proxy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=start.example',
          '-addext',
          'subjectAltName=DNS:start.example,DNS:final.example',
          '-keyout',
          join(dir, 'key.pem'),
          '-out',
          join(dir, 'cert.pem'),
        ],
        { stdio: 'ignore' },
      );
    } catch {
      t.skip('openssl is not available to make a throwaway certificate');
      return;
    }
    const cert = readFileSync(join(dir, 'cert.pem'));
    const origin = createTlsServer(
      { key: readFileSync(join(dir, 'key.pem')), cert },
      (request, response) => {
        assert.equal(request.headers['proxy-authorization'], undefined);
        if (request.headers.host === 'start.example') {
          response.writeHead(302, { location: 'https://final.example/page' }).end();
        } else {
          response.writeHead(200, { 'content-type': 'text/plain' }).end('Tunnelled page');
        }
      },
    );
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      origin.closeAllConnections();
      origin.close();
    });
    const originPort = (origin.address() as AddressInfo).port;

    await withProxy(
      (_target, socket) => {
        const upstream = connect(originPort, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
      },
      async (proxyUrl, seen) => {
        const resource = await fetchPublicResource('https://start.example/', {
          proxyUrl,
          lookup: noDns,
          proxyTransport: createProxyTransport({ requestTls: { ca: cert } }),
        });
        assert.equal(resource.body, 'Tunnelled page');
        assert.equal(resource.finalUrl, 'https://final.example/page');
        assert.equal(resource.redirects, 1);
        assert.deepEqual(seen.targets, ['start.example:443', 'final.example:443']);
      },
    );
  });
});
