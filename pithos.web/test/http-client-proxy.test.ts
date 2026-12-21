import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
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

describe('proxy settings from the environment', () => {
  it('prefers HTTPS_PROXY, then https_proxy', () => {
    assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: PROXY, https_proxy: 'http://other:1' }), PROXY);
    assert.equal(proxyUrlFromEnv({ https_proxy: PROXY }), PROXY);
  });

  it('ignores missing, empty, malformed and non-HTTP proxy values', () => {
    assert.equal(proxyUrlFromEnv({}), undefined);
    assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: '  ' }), undefined);
    assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: 'not a url' }), undefined);
    assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), undefined);
    assert.equal(proxyUrlFromEnv({ HTTP_PROXY: PROXY }), undefined);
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
      /only HTTPS URLs/i,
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

  it('reports a proxy refusal with the host and status, without the proxy credentials', async () => {
    let authorization: string | undefined;
    const proxy = createServer();
    proxy.on('connect', (request, socket) => {
      authorization = request.headers['proxy-authorization'];
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as AddressInfo;
    try {
      await assert.rejects(
        fetchPublicResource('https://blocked.example/', {
          proxyUrl: `http://pithos:run-token@127.0.0.1:${port}`,
          lookup: noDns,
        }),
        (error: Error) => {
          assert.match(error.message, /proxy refused blocked\.example \(HTTP 403\)/i);
          assert.match(error.message, /egress\.allow/);
          assert.ok(!error.message.includes('run-token'), error.message);
          return true;
        },
      );
      assert.equal(authorization, `Basic ${Buffer.from('pithos:run-token').toString('base64')}`);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });
});
