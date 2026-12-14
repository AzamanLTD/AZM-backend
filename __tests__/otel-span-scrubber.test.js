'use strict';
const { scrubAttributes, scrubSpan, scrubString, scrubUrl, scrubSql, REDACTED } = require('../src/observability/spanScrubber');

describe('span scrubber: attribute keys', () => {
    test.each([
        'http.request.header.authorization', 'http.response.header.set-cookie', 'enduser.id', 'user.id', 'user.email',
        'customer.phone', 'payment.amount', 'order.total', 'wallet.balance', 'card.number', 'auth.token',
        'app.otp', 'app.pin', 'password', 'account_number', 'client.address', 'usdc.value', 'request.body',
    ])('drops or redacts %s', (key) => {
        const out = scrubAttributes({ [key]: 'value-12345' });
        expect(out[key] === undefined || out[key] === REDACTED).toBe(true);
    });

    test('keeps harmless structure', () => {
        const out = scrubAttributes({ 'http.method': 'POST', 'http.status_code': 200, 'db.system': 'postgresql', 'http.route': '/api/orders/:id/pay' });
        expect(out).toEqual({ 'http.method': 'POST', 'http.status_code': 200, 'db.system': 'postgresql', 'http.route': '/api/orders/:id/pay' });
    });
});

describe('span scrubber: values', () => {
    test('masks emails, phone numbers, JWTs, bearer tokens, long hex and card-like digits', () => {
        const text = 'mail me kofi@example.com or +233 24 123 4567 or 0244123456 card 4111 1111 1111 1111 '
            + 'Bearer abcdef123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345 ' + 'a'.repeat(40);
        const out = scrubString(text);
        expect(out).not.toMatch(/kofi@example\.com|123 4567|0244123456|4111|abcdef123456|eyJhbGci|aaaaaaaa/);
    });

    test('URLs lose query strings, fragments and credentials', () => {
        expect(scrubUrl('https://user:pw@host.test/api/x?token=abc&phone=0244123456#frag')).toBe(`https://${REDACTED}@host.test/api/x?${REDACTED}`);
        expect(scrubAttributes({ 'url.full': 'http://h/a?secret=1' })['url.full']).toBe(`http://h/a?${REDACTED}`);
        expect(scrubAttributes({ 'http.target': '/a?pin=1234' })['http.target']).toBe(`/a?${REDACTED}`);
    });

    test('bare query strings and fragments are fully redacted', () => {
        const out = scrubAttributes({ 'url.query': 'token=abc&x=1', 'url.fragment': 'section', 'url.path': '/a/b' });
        expect(out).toEqual({ 'url.query': REDACTED, 'url.fragment': REDACTED, 'url.path': '/a/b' });
    });

    test('SQL keeps its shape but loses literals', () => {
        const out = scrubAttributes({ 'db.statement': "UPDATE \"Wallet\" SET balance = 1500.50 WHERE phone = '0244123456' AND id = 7" });
        expect(out['db.statement']).toBe('UPDATE "Wallet" SET balance = ? WHERE phone = \'?\' AND id = ?');
        expect(scrubSql('SELECT $1, $2')).toBe('SELECT $1, $2');
    });

    test('does not mutate its input', () => {
        const input = { 'user.email': 'a@b.co', 'http.method': 'GET' };
        scrubAttributes(input);
        expect(input['user.email']).toBe('a@b.co');
    });
});

describe('span scrubber: whole spans', () => {
    test('scrubs name, attributes, events, links and status without touching the original', () => {
        const span = {
            name: 'GET /pay/0244123456',
            attributes: { 'user.email': 'a@b.co', 'http.method': 'GET' },
            events: [{ name: 'exception', time: [0, 0], attributes: { 'exception.message': 'failed for kofi@example.com', 'amount': 99 } }],
            links: [{ context: {}, attributes: { token: 'x' } }],
            status: { code: 2, message: 'bad token Bearer abcdef123456' },
            spanContext() { return { traceId: 't' }; },
        };
        const out = scrubSpan(span);
        const json = JSON.stringify(out);
        expect(json).not.toMatch(/0244123456|a@b\.co|kofi@example|abcdef123456|"amount":99/);
        expect(out.attributes['http.method']).toBe('GET');
        expect(out.status.code).toBe(2);
        expect(typeof out.spanContext).toBe('function');
        expect(span.attributes['user.email']).toBe('a@b.co');
    });
});
