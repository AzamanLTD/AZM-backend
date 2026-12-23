// =============================================================================
// Link previews never let a person point the server at a private address.
//
// The pages come from a real HTTP server on this machine. `transport` sends
// each request there and records where it would really have gone: the addresses
// the pinned lookup answers with. Name lookups come from HOSTS.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const http = require('http');
const zlib = require('zlib');
const { safeWebFetch, checkUrl, isPublicAddress, MAX_REDIRECTS } = require('../services/safeWebFetch');
const { readPageMetadata } = require('../services/pageMetadata');
const LinkPreviewService = require('../services/linkPreviewService');
const logger = require('../src/config/logger');

const PUBLIC = '93.184.215.14';
const HOSTS = {
    'site.example': [PUBLIC],
    'other.example': ['151.101.1.69', '2a04:4e42::645'],
    'private.example': ['10.1.2.3'],
    'mixed.example': [PUBLIC, '127.0.0.1'],
    'mapped.example': ['::ffff:169.254.169.254'],
    'empty.example': [],
};

let server;
let routes;
let hits;
let connections;
const resolve = jest.fn(async (host) => {
    if (!HOSTS[host]) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    return HOSTS[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
});
const transport = {
    request(url, options, onResponse) {
        options.lookup(url.hostname, { all: true }, (err, addresses) => {
            connections.push({ host: url.hostname, addresses: err ? err.message : addresses.map((a) => a.address) });
        });
        const { lookup, ...rest } = options;
        return http.request({
            ...rest, host: '127.0.0.1', port: server.address().port, path: url.pathname + url.search,
            headers: { ...rest.headers, host: url.host },
        }, onResponse);
    },
};
const get = (url, options = {}) => safeWebFetch(url, { timeoutMs: 2000, maxBytes: 64 * 1024, resolve, transport, ...options });

beforeAll((done) => {
    server = http.createServer((req, res) => {
        hits.push(`${req.headers.host}${req.url}`);
        const handler = routes[req.url];
        if (!handler) { res.writeHead(404); return res.end(); }
        return handler(req, res);
    });
    server.listen(0, '127.0.0.1', done);
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => {
    routes = {};
    hits = [];
    connections = [];
    resolve.mockClear();
    logger.warn.mockClear();
});

const html = (body, headers = {}) => (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
};
const redirect = (location, status = 302) => (req, res) => { res.writeHead(status, { location }); res.end(); };

describe('which addresses are public', () => {
    test.each([
        '0.0.0.0', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.100.100.200', '100.127.255.255',
        '127.0.0.1', '127.8.8.8', '168.63.129.16', '169.254.169.254', '172.16.0.1', '172.31.255.255',
        '192.0.0.192', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255',
        '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
        '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '::ffff:8.8.8.8', '::127.0.0.1',
        '64:ff9b::a00:1', '64:ff9b:1::1', '100::1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'fe80::1%eth0',
        'fec0::1', 'ff02::1', '2001::1', '2001:0:a00:1::', '2001:db8::1', '2002:7f00:1::', '3fff::1',
        '', 'localhost', '1.2.3', null, undefined,
    ])('%s is not', (address) => expect(isPublicAddress(address)).toBe(false));

    test.each(['8.8.8.8', '1.1.1.1', PUBLIC, '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1',
        '2606:4700:4700::1111', '2a00:1450:4001:82b::200e', '2001:4860:4860::8888'])(
        '%s is', (address) => expect(isPublicAddress(address)).toBe(true),
    );
});

describe('which URLs may be asked for', () => {
    test.each([
        ['file:///etc/passwd'], ['ftp://site.example/'], ['gopher://site.example/'], ['data:text/html,hi'],
        ['javascript:alert(1)'], ['http://site.example:8080/'], ['https://site.example:6379/'], ['http://site.example:22/'],
        ['http://user@site.example/'], ['http://user:pass@site.example/'], ['http://site.example@127.0.0.1/'],
        ['http://127.0.0.1/'], ['http://127.1/'], ['http://2130706433/'], ['http://0x7f000001/'], ['http://0177.0.0.1/'],
        ['http://169.254.169.254/latest/meta-data/'], ['http://[::1]/'], ['http://[::ffff:127.0.0.1]/'],
        ['http://[::ffff:a9fe:a9fe]/'], ['http://[fd00:ec2::254]/'], ['http://0/'], ['not a url'], [''],
        [`https://site.example/${'a'.repeat(3000)}`],
    ])('%s is refused with no name lookup', async (url) => {
        expect(() => checkUrl(url)).toThrow();
        await expect(get(url)).rejects.toThrow();
        expect(resolve).not.toHaveBeenCalled();
        expect(hits).toEqual([]);
    });

    test.each(['http://site.example/', 'https://site.example/', 'http://site.example:80/', 'https://site.example:443/a?b=1', 'https://8.8.8.8/'])(
        '%s is allowed', (url) => expect(checkUrl(url)).toBeInstanceOf(URL),
    );
});

describe('the address the connection uses', () => {
    test.each(['private.example', 'mixed.example', 'mapped.example'])(
        '%s is refused, and nothing connects', async (host) => {
            await expect(get(`http://${host}/`)).rejects.toMatchObject({ name: 'RefusedUrlError' });
            expect(connections).toEqual([]);
            expect(hits).toEqual([]);
        },
    );

    test('a host with no address fails', async () => {
        await expect(get('http://empty.example/')).rejects.toThrow('host has no address');
        expect(connections).toEqual([]);
    });

    test('the connection can only use the addresses that were checked, though the name changes afterwards', async () => {
        routes['/'] = html('ok');
        resolve.mockImplementationOnce(async () => [{ address: PUBLIC, family: 4 }])
            .mockImplementation(async () => [{ address: '127.0.0.1', family: 4 }]);
        try {
            await get('http://site.example/');
            expect(connections).toEqual([{ host: 'site.example', addresses: [PUBLIC] }]);
            expect(resolve).toHaveBeenCalledTimes(1);
        } finally {
            resolve.mockImplementation(async (host) => HOSTS[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
        }
    });

    test('the pinned lookup answers each form Node asks in', async () => {
        const seen = {};
        const probe = {
            request(url, { lookup }) {
                lookup('x', { all: true }, (e, a) => { seen.all = a; });
                lookup('x', { family: 6 }, (e, a, f) => { seen.six = [a, f]; });
                lookup('x', {}, (e, a, f) => { seen.any = [a, f]; });
                throw new Error('stop');
            },
        };
        await expect(get('http://other.example/', { transport: probe })).rejects.toThrow('stop');
        expect(seen).toEqual({
            all: [{ address: '151.101.1.69', family: 4 }, { address: '2a04:4e42::645', family: 6 }],
            six: ['2a04:4e42::645', 6],
            any: ['151.101.1.69', 4],
        });
    });

    test('without a stand-in, Node\'s own client gets the pinned lookup and a connection of its own', async () => {
        const request = jest.spyOn(http, 'request').mockImplementation(() => { throw new Error('stop'); });
        try {
            await expect(get('http://site.example/', { transport: undefined })).rejects.toThrow('stop');
            const options = request.mock.calls[0][1];
            const answered = await new Promise((done) => { options.lookup('site.example', { all: true }, (e, a) => done(a)); });
            expect(answered).toEqual([{ address: PUBLIC, family: 4 }]);
            expect(options.agent).toBe(false);
        } finally {
            request.mockRestore();
        }
    });
});

describe('redirects', () => {
    test('are followed to another public host, which is checked and pinned too', async () => {
        routes['/a'] = redirect('http://other.example/b', 301);
        routes['/b'] = html('there');
        const page = await get('http://site.example/a');
        expect(page.url).toBe('http://other.example/b');
        expect(page.body.toString()).toBe('there');
        expect(connections.map((c) => c.addresses)).toEqual([[PUBLIC], HOSTS['other.example']]);
    });

    test.each([
        'http://127.0.0.1/admin', 'http://169.254.169.254/', 'http://[::1]/', 'http://private.example/',
        'http://mixed.example/', '//10.0.0.1/', 'file:///etc/passwd', 'http://site.example:6379/', 'http://a:b@site.example/',
    ])('to %s are refused', async (location) => {
        routes['/a'] = redirect(location);
        await expect(get('http://site.example/a')).rejects.toMatchObject({ name: 'RefusedUrlError' });
        expect(hits).toEqual(['site.example/a']);
    });

    test(`stop after ${MAX_REDIRECTS}`, async () => {
        routes['/loop'] = redirect('/loop');
        await expect(get('http://site.example/loop')).rejects.toThrow('too many redirects');
        expect(hits).toHaveLength(MAX_REDIRECTS + 1);
    });
});

describe('limits', () => {
    test('the body stops at the byte limit', async () => {
        routes['/'] = html('a'.repeat(500 * 1024));
        const page = await get('http://site.example/', { maxBytes: 1000 });
        expect(page.body).toHaveLength(1000);
    });

    test.each([['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync], ['deflate', zlib.deflateSync]])(
        'a %s body is counted after decompression', async (encoding, compress) => {
            routes['/small'] = html(compress(Buffer.from('hello')), { 'content-encoding': encoding });
            routes['/bomb'] = html(compress(Buffer.alloc(20 * 1024 * 1024, 'a')), { 'content-encoding': encoding });
            expect((await get('http://site.example/small')).body.toString()).toBe('hello');
            expect((await get('http://site.example/bomb')).body).toHaveLength(64 * 1024);
        },
    );

    test('a broken or unknown encoding is an error, not a crash', async () => {
        routes['/bad'] = html('not gzip', { 'content-encoding': 'gzip' });
        routes['/odd'] = html('x', { 'content-encoding': 'constructor' });
        await expect(get('http://site.example/bad')).rejects.toThrow();
        await expect(get('http://site.example/odd')).rejects.toThrow('unknown content encoding');
    });

    test('a connection cut in the middle of the body is an error', async () => {
        routes['/cut'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html', 'content-length': '100' });
            res.write('half');
            setTimeout(() => res.destroy(), 20);
        };
        await expect(get('http://site.example/cut')).rejects.toThrow();
    });

    test.each([
        ['no answer', () => {}],
        ['a body that never ends', (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<title>'); }],
    ])('the deadline covers %s', async (_name, handler) => {
        routes['/slow'] = handler;
        await expect(get('http://site.example/slow', { timeoutMs: 150 })).rejects.toMatchObject({ name: 'TimeoutError' });
    });

    test('the deadline covers the name lookup', async () => {
        const never = () => new Promise(() => {});
        await expect(get('http://site.example/', { timeoutMs: 50, resolve: never })).rejects.toMatchObject({ name: 'TimeoutError' });
    });

    test('a body nobody wants is not read', async () => {
        routes['/zip'] = (req, res) => { res.writeHead(200, { 'content-type': 'application/zip' }); res.write('PK'); };
        const page = await get('http://site.example/zip', { wantsBody: (status, type) => type === 'text/html' });
        expect(page).toMatchObject({ status: 200, contentType: 'application/zip', body: null });
    });
});

describe('reading a page', () => {
    const read = (page, base = 'https://site.example/dir/page') => readPageMetadata(page, base);

    test('the page\'s own facts, in either attribute order, with quotes and entities', () => {
        expect(read(`<html><head>
            <title>Plain title</title>
            <META content="Ama's shop &amp; more" property="og:title">
            <meta name='description' content='Says "hi" &#8364; &lt;b&gt;'>
            <meta property=og:site_name content=Kente>
            <meta property="og:image" content="/pic.jpg?a=1&amp;b=2" />
            <link href="fav.ico" rel="shortcut icon">
        </head></html>`)).toEqual({
            title: "Ama's shop & more",
            description: 'Says "hi" € <b>',
            image: 'https://site.example/pic.jpg?a=1&b=2',
            favicon: 'https://site.example/dir/fav.ico',
            siteName: 'Kente',
        });
    });

    test('falls back to the Twitter card, then the title; the unknown is null', () => {
        expect(read('<meta name="twitter:title" content="T"><meta name="twitter:image" content="https://cdn.example/t.png"><title>D</title>'))
            .toEqual({ title: 'T', description: null, image: 'https://cdn.example/t.png', favicon: null, siteName: null });
        expect(read('<title> D </title>').title).toBe('D');
        expect(read('')).toEqual({ title: null, description: null, image: null, favicon: null, siteName: null });
    });

    test('comments, scripts and styles are not read', () => {
        expect(read(`<!-- <meta property="og:title" content="no"> --><script>"<meta property='og:title' content='no'>"</script>
            <style>/*<title>no</title>*/</style><title>yes</title>`).title).toBe('yes');
    });

    test.each(['javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd', 'intent://x', 'java&#115;cript:alert(1)', `https://x.example/${'a'.repeat(3000)}`])(
        'a picture or icon at %s is dropped', (address) => {
            const got = read(`<meta property="og:image" content="${address}"><link rel="icon" href="${address}">`);
            expect(got.image).toBeNull();
            expect(got.favicon).toBeNull();
        },
    );

    test('text is bounded and carries no control characters', () => {
        const got = read(`<title>${'😀'.repeat(400)}</title><meta name="description" content="a\u0000b&#0;c&#xD800;d">`);
        expect(Array.from(got.title)).toHaveLength(300);
        expect(got.description).toBe('a b c&#xD800;d');
    });

    test.each([
        ['unclosed meta tags', '<meta '],
        ['unclosed quotes', '<meta a="'],
        ['mixed quotes', `<meta a='" `],
        ['unclosed comments', '<!--'],
        ['unclosed titles', '<title>'],
        ['a property that never gets a value', '<meta property="og:title" '],
        ['spaces', '<meta content = '],
        ['entities', '&#x'],
    ])('a page of nothing but %s is read quickly', (_name, piece) => {
        const page = piece.repeat(Math.ceil((1024 * 1024) / piece.length));
        const started = process.hrtime.bigint();
        read(page);
        expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1500);
    });
});

describe('the link preview service', () => {
    const makeService = () => {
        const rows = new Map();
        const prisma = {
            linkPreviewCache: {
                findUnique: jest.fn(async ({ where }) => rows.get(where.urlHash) || null),
                upsert: jest.fn(async ({ where, create, update }) => {
                    const row = rows.has(where.urlHash) ? { ...rows.get(where.urlHash), ...update } : create;
                    rows.set(where.urlHash, row);
                    return row;
                }),
            },
        };
        return { service: new LinkPreviewService(prisma, { resolve, transport }), prisma, rows };
    };

    test('a public page gives its preview, once a day', async () => {
        routes['/p'] = html('<meta property="og:title" content="Hello"><meta property="og:image" content="/i.png">');
        const { service } = makeService();
        const preview = await service.fetch('http://Site.example/p?utm_source=x#top');
        expect(preview).toEqual({
            url: 'http://site.example/p', title: 'Hello', description: null, image: 'http://site.example/i.png',
            favicon: null, siteName: 'site.example', status: 'OK', fetchedAt: expect.any(Date),
        });
        expect(await service.fetch('http://site.example/p')).toEqual(preview);
        expect(hits).toHaveLength(1);
    });

    test('a private address in the URL is an invalid URL and never reaches the cache', async () => {
        const { service, prisma } = makeService();
        for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://site.example:8080/', 'http://a:b@site.example/', 'file:///x']) {
            expect(await service.fetch(url)).toBeNull();
        }
        expect(prisma.linkPreviewCache.findUnique).not.toHaveBeenCalled();
    });

    test('a host that resolves to a private address looks like any failed page, and is logged', async () => {
        const { service } = makeService();
        const refused = await service.fetch('http://private.example/');
        const missing = await service.fetch('http://nowhere.example/');
        const strip = ({ url, fetchedAt, ...rest }) => rest;
        expect(refused.status).toBe('FAILED');
        expect(strip(refused)).toEqual(strip(missing));
        expect(JSON.stringify(refused)).not.toMatch(/10\.1\.2\.3|public/);
        expect(logger.warn).toHaveBeenCalledWith({ host: 'private.example', reason: 'address not public' }, expect.any(String));
    });

    test('only HTML is read: a picture previews itself, JSON does not', async () => {
        routes['/i.png'] = (req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.write('x'); };
        routes['/j'] = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"title":"<title>no</title>"}'); };
        routes['/fake'] = (req, res) => { res.writeHead(200, { 'content-type': 'application/x-html-secret' }); res.end('<title>no</title>'); };
        routes['/403'] = (req, res) => { res.writeHead(403, { 'content-type': 'text/html' }); res.end('<title>no</title>'); };
        const { service } = makeService();
        expect(await service.fetch('http://site.example/i.png')).toMatchObject({ status: 'OK', image: 'http://site.example/i.png' });
        expect(await service.fetch('http://site.example/j')).toMatchObject({ status: 'FAILED', title: null });
        expect(await service.fetch('http://site.example/fake')).toMatchObject({ status: 'FAILED', title: null });
        expect(await service.fetch('http://site.example/403')).toMatchObject({ status: 'BLOCKED', title: null });
    });

    test('a row cached before this rule does not hand out a javascript: address', async () => {
        const { service, rows } = makeService();
        rows.set(service._hashUrl('http://site.example/old'), {
            url: 'http://site.example/old', title: 'Old', image: 'javascript:alert(1)', favicon: 'data:x', status: 'OK',
            expiresAt: new Date(Date.now() + 60_000),
        });
        expect(await service.fetch('http://site.example/old')).toMatchObject({ title: 'Old', image: null, favicon: null });
    });
});
