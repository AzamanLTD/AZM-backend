'use strict';

// Shop shelves, database-free: reading colours and sizes from a product's
// options, the wall's filters, and what the filters can offer.

const { optionNames, wallFilters, matches, facetsOf, arrangeSections, featureSection } = require('../services/shopShelvesService');

const phone = {
    variants: [
        { name: 'Colour', options: [{ name: 'Black' }, { name: 'Gold' }] },
        { name: 'Storage', options: [{ name: '128GB' }, { name: '256GB' }] },
        { name: 'Warranty', options: [{ name: '1 year' }] },
    ],
};

describe('colours and sizes from the options a product already has', () => {
    test('colour, color, shade; size, storage, capacity', () => {
        expect(optionNames(phone, /^(colou?rs?|shade|finish)$/i)).toEqual(['Black', 'Gold']);
        expect(optionNames(phone, /^(sizes?|storage|capacity|memory)$/i)).toEqual(['128GB', '256GB']);
        expect(optionNames({ variants: [{ name: 'Color', options: ['Red', 'Red'] }] }, /^(colou?rs?)$/i)).toEqual(['Red']);
        expect(optionNames({ variants: null }, /x/)).toEqual([]);
    });
});

describe('the wall filters', () => {
    test('reads the query; bad money refused', () => {
        const f = wallFilters({ q: ' Spark ', colour: 'Black,Gold', size: '256GB', minGhs: '100', maxGhs: '2500.50', inStock: 'true', sort: 'price_asc' });
        expect(f).toMatchObject({ q: 'spark', colours: ['black', 'gold'], sizes: ['256gb'], minPesewas: 10000, maxPesewas: 250050, inStockOnly: true, sort: 'price_asc' });
        expect(wallFilters({ sort: 'random' }).sort).toBe('popular');
        expect(wallFilters({ minGhs: '1.234' }).error).toBeTruthy();
        expect(wallFilters({ maxGhs: '-5' }).error).toBeTruthy();
        expect(wallFilters({ limit: '9999' }).limit).toBe(100);
    });

    const p = (over) => ({ name: 'Spark', description: '', tags: [], colours: ['Black'], sizes: ['128GB'], priceGhs: '1800.00', soldOut: false, ...over });
    test('a cedi price filter leaves out a product with no cedi price', () => {
        const f = wallFilters({ maxGhs: '5000' });
        expect(matches(p({}), f)).toBe(true);
        expect(matches(p({ priceGhs: null }), f)).toBe(false);
        expect(matches(p({ priceGhs: null }), wallFilters({}))).toBe(true);
    });
    test('colour, size, stock and search', () => {
        expect(matches(p({}), wallFilters({ colour: 'gold' }))).toBe(false);
        expect(matches(p({}), wallFilters({ size: '128gb' }))).toBe(true);
        expect(matches(p({ soldOut: true }), wallFilters({ inStock: '1' }))).toBe(false);
        expect(matches(p({ tags: ['NEW'] }), wallFilters({ q: 'new' }))).toBe(true);
    });
    test('what the filters can offer', () => {
        expect(facetsOf([p({}), p({ colours: ['Gold'], priceGhs: '99.50' }), p({ priceGhs: null, sizes: [] })])).toEqual({
            colours: ['Black', 'Gold'], sizes: ['128GB'], priceGhs: { min: '99.50', max: '1800.00' },
        });
        expect(facetsOf([]).priceGhs).toBeNull();
    });
});

describe('the owner arranges shelves', () => {
    test('a bad list is refused before anything is read', async () => {
        const prisma = { catalogSection: { findMany: jest.fn() } };
        expect((await arrangeSections(prisma, { businessProfileId: 'b', orderedIds: 'x' })).status).toBe(400);
        expect((await arrangeSections(prisma, { businessProfileId: 'b', orderedIds: [] })).status).toBe(400);
        expect((await arrangeSections(prisma, { businessProfileId: 'b', orderedIds: ['a', 'a'] })).status).toBe(400);
        expect(prisma.catalogSection.findMany).not.toHaveBeenCalled();
    });
    test('featured must be a yes or no', async () => {
        const prisma = { catalogSection: { findFirst: jest.fn() } };
        expect((await featureSection(prisma, { businessProfileId: 'b', sectionId: 's', featured: 1 })).status).toBe(400);
        expect(prisma.catalogSection.findFirst).not.toHaveBeenCalled();
    });
});
