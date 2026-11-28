import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Proxy302Client, buildAuthorization } from '../src/client.js';
import { formatBytes, htmlToMarkdown, htmlToText, mask, proxyUrl } from '../src/format.js';
import { fetchThroughProxy } from '../src/fetchPage.js';
import { createServer } from '../src/server.js';
import { resolveArea } from '../src/tools.js';

const envelope = (data: unknown, code = 0, msg = 'success') => new Response(JSON.stringify({ code, msg, data }), { status: 200 });

describe('auth', () => {
  it('builds Basic from id:secret, id+secret, Basic and base64', () => {
    const expected = `Basic ${Buffer.from('k1:s1').toString('base64')}`;
    expect(buildAuthorization('k1:s1')).toBe(expected);
    expect(buildAuthorization('k1', 's1')).toBe(expected);
    expect(buildAuthorization(expected)).toBe(expected);
    expect(buildAuthorization(Buffer.from('k1:s1xxxxxxxxxx').toString('base64'))).toMatch(/^Basic /);
  });
  it('rejects missing or malformed keys with a helpful message', () => {
    expect(() => buildAuthorization(undefined)).toThrow(/PROXY302_API_KEY/);
    expect(() => buildAuthorization('short')).toThrow(/<key id>:<secret>/);
  });
});

describe('area lookup', () => {
  it('finds a country by ISO code although the API filters on names', async () => {
    const countries = [{ id: 14, name: 'Australia', code: 'AU' }, { id: 182, name: 'Russia', code: 'RU' }, { id: 233, name: 'United States', code: 'US' }];
    const c = new Proxy302Client({ apiKey: 'a:b', fetchImpl: (async (u: URL) => envelope({ data: countries.filter(r => !u.searchParams.get('name') || r.name.toLowerCase().includes(u.searchParams.get('name')!.toLowerCase())) })) as never });
    await expect(resolveArea(c, 'country', 'US')).resolves.toMatchObject({ id: 233, name: 'United States' });
    await expect(resolveArea(c, 'country', 'united states')).resolves.toMatchObject({ id: 233 });
    await expect(resolveArea(c, 'country', 'zz')).rejects.toThrow(/No country matches/);
    await expect(resolveArea(c, 'country', 'u')).rejects.toThrow(/matches several/);
  });
});

describe('client', () => {
  it('sends Basic auth, query params, and unwraps the envelope', async () => {
    let seen: { url: string; auth: string; headers: Record<string, string> } | undefined;
    const c = new Proxy302Client({ apiKey: 'a:b', fetchImpl: (async (u: URL, init: RequestInit) => { seen = { url: String(u), auth: (init.headers as Record<string, string>).authorization, headers: init.headers as Record<string, string> }; return envelope({ data: [] }); }) as never });
    await c.areas('country', undefined, 'ger');
    expect(seen!.url).toBe('https://proxy302.com/open_api/v3/proxy/area/country?name=ger');
    expect(seen!.headers['x-proxy302-client']).toBe('proxy302-mcp/0.2.0');
    expect(seen!.headers['user-agent']).toBe('proxy302-mcp/0.2.0');
    expect(seen!.auth).toBe(`Basic ${Buffer.from('a:b').toString('base64')}`);
  });
  it('turns non-zero envelope codes into errors even on HTTP 200', async () => {
    const c = new Proxy302Client({ apiKey: 'a:b', fetchImpl: (async () => envelope(null, 50301, 'requires a legacy MySQL identity')) as never });
    await expect(c.trafficPool()).rejects.toThrow(/legacy MySQL identity/);
  });
  it('reports 401 and network failures plainly', async () => {
    await expect(new Proxy302Client({ apiKey: 'a:b', fetchImpl: (async () => new Response('', { status: 401 })) as never }).me()).rejects.toThrow(/rejected/);
    await expect(new Proxy302Client({ apiKey: 'a:b', fetchImpl: (async () => { throw new Error('ECONNRESET'); }) as never }).me()).rejects.toThrow(/Could not reach/);
  });
});

describe('format', () => {
  it('formats bytes, masks secrets, encodes proxy urls', () => {
    expect(formatBytes('1073741824')).toBe('1.00 GB');
    expect(mask('abcdefgh')).toBe('ab****gh');
    expect(proxyUrl('http', 'u', 'p@ss', 'h', 2222)).toBe('http://u:p%40ss@h:2222');
  });
  it('converts html to markdown/text and drops scripts', () => {
    const html = '<html><body><h1>Hi</h1><script>evil()</script><p>A <a href="/x">link</a></p></body></html>';
    expect(htmlToMarkdown(html)).toBe('# Hi\n\nA [link](/x)');
    expect(htmlToText(html)).not.toContain('evil');
  });
});

describe('fetchThroughProxy', () => {
  it('routes the request through the proxy with credentials and truncates', async () => {
    const seen: { url?: string; auth?: string } = {};
    const proxy = http.createServer((req, res) => {
      seen.url = req.url; seen.auth = req.headers['proxy-authorization'] as string;
      res.setHeader('content-type', 'text/html'); res.end(`<html><body><h1>Title</h1><p>${'x'.repeat(2000)}</p></body></html>`);
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    try {
      const port = (proxy.address() as AddressInfo).port;
      const out = await fetchThroughProxy('http://example.test/page', { host: '127.0.0.1', port, username: 'u', password: 'p' }, { maxChars: 500 });
      expect(seen.url).toBe('http://example.test/page');
      expect(seen.auth).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
      expect(out.content.startsWith('# Title')).toBe(true);
      expect(out.truncated).toBe(true);
    } finally { proxy.close(); }
  });
  it('refuses non-http URLs', async () => {
    await expect(fetchThroughProxy('file:///etc/passwd', { host: 'h', port: 1, username: 'u', password: 'p' })).rejects.toThrow(/http and https/);
  });
});

describe('MCP tools', () => {
  async function connect(fetchImpl: typeof fetch) {
    const server = createServer(new Proxy302Client({ apiKey: 'a:b', fetchImpl }));
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }
  const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]!.text);

  it('lists the v1 tools and none can spend money', async () => {
    const client = await connect((async () => envelope({})) as never);
    const names = (await client.listTools()).tools.map(t => t.name).sort();
    expect(names).toEqual(['fetch_url', 'get_account_usage', 'get_dynamic_proxy', 'list_countries', 'list_isps', 'list_my_proxies', 'list_products', 'list_regions', 'rotate_ip']);
    expect(names.join()).not.toMatch(/buy|renew|topup|purchase/);
  });
  it('get_dynamic_proxy reuses an existing proxy and refuses to create by default', async () => {
    const calls: string[] = [];
    const client = await connect((async (u: URL) => {
      calls.push(`${u.pathname}`);
      if (u.pathname.endsWith('/area/country')) return envelope({ data: [{ id: 233, name: 'United States', code: 'US' }] });
      if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: [{ token_id: 7, username: 'uu', passwd: 'pp', host: 'proxy.example', port: 2222, proxy_area: 'United States - - ', network: 'http', status: 1, s: 3 }], total: 1 });
      return envelope(null, 404, 'nope');
    }) as never);
    const hit = await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US' } });
    expect(JSON.parse(text(hit)).connection_url).toMatch(/^http:\/\/uu-session-[0-9a-f]{12}:pp@proxy\.example:2222$/);
    const miss = await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', protocol: 'socks5' } });
    expect(miss.isError).toBe(true);
    expect(text(miss)).toMatch(/create_if_missing/);
    expect(calls.some(c => c.includes('/api/proxy/dynamic/traffic'))).toBe(false);
  });
  it('get_dynamic_proxy creates on the wallet when the line has no traffic package', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const client = await connect((async (u: URL, init: RequestInit) => {
      if (u.pathname.endsWith('/area/country')) return envelope({ data: [{ id: 233, name: 'United States', code: 'US' }] });
      if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: [], total: 0 });
      if (u.pathname.endsWith('/api/proxy/dynamic/traffic')) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        return body.billing_mode === 'payg_wallet'
          ? envelope({ token_id: 9, username: 'uu', password: 'pp', host: 'proxy.example', port: 2222, protocol: 'http' })
          : envelope(null, 50301, 'A matching prepaid traffic package is required for the bridge');
      }
      return envelope(null, 404, 'nope');
    }) as never);
    const r = JSON.parse(text(await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', create_if_missing: true } })));
    expect(r).toMatchObject({ reused: false, token_id: 9, billed_from: 'wallet' });
    expect(bodies.map(b => [b.billing_mode, b.idempotency_key])).toEqual([[undefined, 'mcp-233-0-0-http-budget'], ['payg_wallet', 'mcp-233-0-0-http-budget-payg']]);
  });
  it('get_dynamic_proxy hands out rotating or sticky sessions and reuses only the same line and place (2026-11-11)', async () => {
    const rows = [
      { token_id: 1, username: 'prem', passwd: 'pp', host: 'proxy.example', port: 2222, proxy_area: 'United States', network: 'http', status: 1, s: 1 },
      { token_id: 2, username: 'city', passwd: 'pp', host: 'proxy.example', port: 2222, proxy_area: 'United States - California - Los Angeles', network: 'http', status: 1, s: 3 },
      { token_id: 3, username: 'budg', passwd: 'pp', host: 'proxy.example', port: 2222, proxy_area: 'United States', network: 'http', status: 1, s: 3 },
    ];
    const client = await connect((async (u: URL) => {
      if (u.pathname.endsWith('/area/country')) return envelope({ data: [{ id: 233, name: 'United States', code: 'US' }] });
      if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: rows, total: rows.length });
      return envelope(null, 404, 'nope');
    }) as never);
    const call = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', ...args } })));
    const sticky = await call({});
    expect(sticky).toMatchObject({ reused: true, token_id: 3, session_mode: 'sticky' });
    expect(sticky.connection_url).toMatch(/^http:\/\/budg-session-[0-9a-f]{12}:pp@proxy\.example:2222$/);
    const rotate = await call({ session_mode: 'rotate' });
    expect(rotate.connection_url).toBe('http://budg-country-us:pp@proxy.example:2222');
    const timed = await call({ session_minutes: 60 });
    expect(timed.username).toMatch(/^budg-session-[0-9a-f]{12}-sessTime-60$/);
    expect((await call({ line: 'premium' })).token_id).toBe(1);
    const bad = await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', isp: 'comcast' } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/premium/);
  });
  it('get_dynamic_proxy targets a premium ISP and list_isps lists them (2026-11-11)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const client = await connect((async (u: URL, init: RequestInit) => {
      if (u.pathname.endsWith('/area/country')) return envelope({ data: [{ id: 233, name: 'United States', code: 'US' }] });
      if (u.pathname.endsWith('/isp/catalog')) return envelope({ data: u.searchParams.get('country_id') === '233' ? [{ country_id: 233, key: 'comcast', label: 'Comcast' }] : [] });
      if (u.pathname.endsWith('/api/proxy/dynamic/traffic')) {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return envelope({ token_id: 11, username: 'uu', password: 'pp', host: 'proxy.example', port: 2222, protocol: 'http' });
      }
      return envelope(null, 404, 'nope');
    }) as never);
    expect(JSON.parse(text(await client.callTool({ name: 'list_isps', arguments: { country: 'US' } }))).isps).toEqual([{ isp: 'comcast', name: 'Comcast' }]);
    const wrong = await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', line: 'premium', isp: 'verizon', create_if_missing: true } });
    expect(text(wrong)).toMatch(/comcast/);
    const r = JSON.parse(text(await client.callTool({ name: 'get_dynamic_proxy', arguments: { country: 'US', line: 'premium', isp: 'Comcast', create_if_missing: true } })));
    expect(r).toMatchObject({ reused: false, token_id: 11, area: 'United States - Comcast' });
    expect(bodies).toEqual([expect.objectContaining({ s: 1, isp: 'comcast', idempotency_key: 'mcp-233-0-0-http-premium-comcast' })]);
  });
  it('rotate_ip returns a fresh session right away and resets the sticky IP (2026-11-11)', async () => {
    const seen: Array<{ path: string; override: string | null; body: string }> = [];
    const client = await connect((async (u: URL, init: RequestInit) => {
      if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: [{ token_id: 7, username: 'uu', passwd: 'pp', host: 'proxy.example', port: 2222, network: 'socks5', status: 1, s: 1 }], total: 1 });
      if (u.pathname.endsWith('/proxy/sessions')) {
        seen.push({ path: u.pathname, override: new Headers(init.headers).get('x-http-method-override'), body: String(init.body) });
        return envelope({ results: [{ token_id: '7', rotated_sessions: 1 }], apply_within_seconds: 150 });
      }
      return envelope(null, 404, 'nope');
    }) as never);
    const r = JSON.parse(text(await client.callTool({ name: 'rotate_ip', arguments: { token_ids: [7, 7] } })));
    expect(r.new_ip_now[0].connection_url).toMatch(/^socks5:\/\/uu-session-[0-9a-f]{12}:pp@proxy\.example:2222$/);
    expect(r.apply_within_seconds).toBe(150);
    expect(seen).toEqual([{ path: expect.stringMatching(/\/proxy\/sessions$/), override: 'DELETE', body: '{"token_ids":[7]}' }]);
  });
  it('rotate_ip resets one by one when a proxy is a rotating one (2026-11-11)', async () => {
    const client = await connect((async (u: URL, init: RequestInit) => {
      if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: [7, 8].map(id => ({ token_id: id, username: `u${id}`, passwd: 'pp', host: 'proxy.example', port: 2222, network: 'http', status: 1, s: 1 })), total: 2 });
      if (u.pathname.endsWith('/proxy/sessions')) {
        const ids = (JSON.parse(String(init.body)) as { token_ids: number[] }).token_ids;
        return ids.includes(8) ? envelope(null, 422, 'Token 8 has no sticky session segment to rotate (rotating credentials fetch a new IP on every request already)')
          : envelope({ results: ids.map(id => ({ token_id: String(id), rotated_sessions: 1 })), apply_within_seconds: 150 });
      }
      return envelope(null, 404, 'nope');
    }) as never);
    const r = JSON.parse(text(await client.callTool({ name: 'rotate_ip', arguments: { token_ids: [7, 8] } })));
    expect(r.new_ip_now).toHaveLength(2);
    expect(r.rotated).toEqual([{ token_id: '7', rotated_sessions: 1 }, { token_id: '8', rotated_sessions: 0, note: expect.stringContaining('no sticky session') }]);
  });
  it('list_my_proxies asks for the active state of the billing it lists', async () => {
    const seen: string[] = [];
    const client = await connect((async (u: URL) => { seen.push(`${u.pathname.split('/tokens/')[1]} ${u.searchParams.get('status')}`); return envelope({ data: [], total: 0, page: 1, has_more: false }); }) as never);
    for (const args of [{ kind: 'dynamic' }, {}, { kind: 'static', billing: 'traffic' }, { kind: 'dynamic', active_only: false }]) await client.callTool({ name: 'list_my_proxies', arguments: args });
    expect(seen).toEqual(['dynamic/traffic 5', 'static/ip 1', 'static/traffic 5', 'dynamic/traffic null']);
  });
  it('list_my_proxies masks passwords by default', async () => {
    const client = await connect((async () => envelope({ data: [{ token_id: 1, username: 'u', passwd: 'secretpass', host: 'h', port: 1, status: 1 }], total: 1, page: 1, has_more: false })) as never);
    const r = text(await client.callTool({ name: 'list_my_proxies', arguments: {} }));
    expect(r).not.toContain('secretpass');
    expect(r).toContain('se****ss');
  });
  it('get_account_usage returns the wallet balance and degrades if the endpoint is missing', async () => {
    const mk = (walletOk: boolean) => connect((async (u: URL) => {
      if (u.pathname.endsWith('/user/users/me')) return envelope({ name: 'n', email: 'e', uid: 1, is_use: 1 });
      if (u.pathname.endsWith('/user/users/wallet')) return walletOk ? envelope({ balance: '12.345', balance_milli_ptc: 12345, currency: 'PTC' }) : new Response('nope', { status: 404 });
      if (u.pathname.endsWith('/traffic/pool/remaining')) return envelope({ remaining_traffic: '1073741824', traffic_pools: [] });
      return envelope({ keys: [], summary: {}, values: {} });
    }) as never);
    const ok = JSON.parse(text(await (await mk(true)).callTool({ name: 'get_account_usage', arguments: {} })));
    expect(ok.wallet_balance_ptc).toBe('12.345');
    const old = JSON.parse(text(await (await mk(false)).callTool({ name: 'get_account_usage', arguments: {} })));
    expect(old.wallet_balance_ptc).toBe('unavailable');
    expect(old.traffic_remaining).toBe('1.00 GB');
  });
  it('fetch_url creates a budget proxy for a country with none and fetches in one call; a fresh 407 is retried (2026-11-29)', async () => {
    let hits = 0;
    const proxy = http.createServer((req, res) => {
      hits += 1;
      if (hits === 1) { res.statusCode = 407; res.end('not yet'); return; }
      res.setHeader('content-type', 'text/html'); res.end('<html><body><h1>Hallo</h1></body></html>');
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    try {
      const port = (proxy.address() as AddressInfo).port;
      const bodies: Array<Record<string, unknown>> = [];
      const client = await connect((async (u: URL, init: RequestInit) => {
        if (u.pathname.endsWith('/area/country')) return envelope({ data: [{ id: 81, name: 'Germany', code: 'DE' }] });
        if (u.pathname.includes('/tokens/dynamic/traffic')) return envelope({ data: [], total: 0 });
        if (u.pathname.endsWith('/api/proxy/dynamic/traffic')) {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return envelope({ token_id: 11, username: 'uu', password: 'pp', host: '127.0.0.1', port, protocol: 'http' });
        }
        return envelope(null, 404, 'nope');
      }) as never);
      const r = await client.callTool({ name: 'fetch_url', arguments: { url: 'http://example.test/', country: 'DE' } });
      const parts = (r as { content: Array<{ text: string }> }).content;
      expect(JSON.parse(parts[0]!.text)).toMatchObject({ via: { token_id: 11, area: 'Germany', created: true, billed_from: 'traffic_package' }, status: 200 });
      expect(parts[1]!.text).toContain('# Hallo');
      expect(hits).toBe(2);
      expect(bodies).toEqual([{ s: 3, protocol: 'http', country_id: 81, state_id: 0, city_id: 0, idempotency_key: 'mcp-81-0-0-http-budget' }]);
      const no = await client.callTool({ name: 'fetch_url', arguments: { url: 'http://example.test/', country: 'DE', create_if_missing: false } });
      expect(no.isError).toBe(true);
      expect(text(no)).toMatch(/create_if_missing=true/);
      expect(bodies.length).toBe(1);
    } finally { proxy.close(); }
  }, 15_000);
  it('surfaces API errors as tool errors, not crashes', async () => {
    const client = await connect((async () => envelope(null, 401, 'invalid API credential')) as never);
    const r = await client.callTool({ name: 'get_account_usage', arguments: {} });
    expect(r.isError).toBe(true);
  });
});
