// services/businessProductService.js
// =============================================================================
// AZAMAN — Business Product Service (2026-06-16)
//
// Pure I/O service. Manages BusinessProduct CRUD for the Business Portal.
// No req/res. Mirrors the validation/shape conventions of
// services/businessService.js. The one transaction here is the merchant's
// cedi price: a product write that carries priceGhs writes the product and
// its BusinessPrice row together, or neither (see "Merchant cedi price").
//
// Products are soft-deleted only (isActive=false) — never hard-deleted — so
// historical orders keep their product reference intact.
// =============================================================================

// Marketplace GHS price rail (follow-up review §3): product read DTOs attach
// the server-confirmed GHS price via the SAME eligibility authority the Mix
// discovery feed uses (businessPriceService — the single resolver; never
// queried directly). Additive only: priceGhs is a new nullable string field;
// priceUsdc and every existing field are untouched. No USDC→GHS conversion
// ever happens here — a null priceGhs means "no authoritative merchant GHS
// price exists", and consumers must render their truthful fallback state.
const priceService = require('./businessPriceService');
const { Prisma } = require('@prisma/client');
const { cleanImageUrls, cleanProductMedia, storedPictureUrls } = require('./productMedia');
const { checkSubcategory } = require('./marketplace/productSubcategoryService');
const { keepsNames } = require('./sizeStock');

const VALID_CATEGORIES = new Set([
    'FREELANCE_SERVICES', 'RETAIL', 'FOOD_BEVERAGE', 'TECHNOLOGY', 'REAL_ESTATE',
    'EDUCATION', 'HEALTH_WELLNESS', 'ENTERTAINMENT', 'LOGISTICS',
    'FINANCIAL_SERVICES', 'OTHER'
]);

// ─── Merchant cedi price (2026-12-07) ───────────────────────────────────────
//
// The cedi price is the merchant's price. A merchant (or an admin looking in
// on the business) typing it IS the confirmation businessPriceService asks
// for: the row is written by setPrice with confirm: true, the actor's id and
// the time, so it is eligible at once (till, storefront GHS checkout, menus,
// discovery). confirmPrice is for a different case: an unconfirmed MIGRATION
// row someone else entered, which a person then confirms. A merchant's own
// entry has no second step to wait for.
//
// priceUsdc is optional. A product priced only in cedis keeps priceUsdc NULL
// (never 0, never a conversion), and every USDC charging path refuses it with
// USDC_PRICE_UNAVAILABLE. So such a product cannot carry USDC option prices
// either: a USDC charge built from option deltas alone would be a made-up
// price. Option cedi prices travel as priceDeltaGhs, exact 2dp strings,
// validated here against the item's cedi price (validateGhsDeltas).

// A cedi amount from an HTTP body: an exact 2dp string, or a JSON number
// whose shortest decimal text is already exact to the pesewa (12, 12.5,
// 19.99). A number is turned into that text and parsed by the same strict
// rules as a string, so 0.1 + 0.2 (0.30000000000000004) is refused, never
// rounded. businessPriceService itself still refuses JS numbers: only this
// HTTP boundary converts, and only losslessly.
const _ghsInputText = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NaN';
    return value;
};

const priceFail = (code, message, status = 400) => Object.assign(new Error(message), { code, status, statusCode: status });

const _cleanBaseGhs = (value, field = 'priceGhs') => {
    try {
        return priceService.pesewasToGhsString(priceService.toPesewas(
            priceService.parseBaseGhsAmount(_ghsInputText(value), { field }),
        ));
    } catch (err) {
        if (err instanceof priceService.BusinessPriceError) {
            throw priceFail(err.code, `${field} must be a cedi amount above zero, with at most two decimals (for example 25 or 25.50).`);
        }
        throw err;
    }
};

const _cleanGhsDelta = (value, field) => {
    try {
        return priceService.pesewasToGhsString(priceService.toPesewas(
            priceService.parseGhsDecimal(_ghsInputText(value), { field, allowNegative: true }),
        ));
    } catch (err) {
        if (err instanceof priceService.BusinessPriceError) {
            throw priceFail(err.code, `${field} must be a cedi amount with at most two decimals (for example 5, 5.50 or -2).`);
        }
        throw err;
    }
};

// Option rows in every stored shape (flat [{ name, priceDelta }], grouped
// { options | values }, legacy object-keyed { Size: [...] }) as the groups
// validateGhsDeltas walks. A flat list becomes one group.
const _optionGroups = (value) => {
    if (!value) return [];
    if (Array.isArray(value)) {
        const groups = [];
        const flat = [];
        for (const row of value) {
            if (row && typeof row === 'object' && (Array.isArray(row.options) || Array.isArray(row.values))) groups.push(row);
            else if (row && typeof row === 'object') flat.push(row);
        }
        if (flat.length) groups.push({ options: flat });
        return groups;
    }
    if (typeof value === 'object') {
        return Object.values(value).filter(Array.isArray).map((options) => ({ options }));
    }
    return [];
};

const _optionsOf = (groups) => groups.flatMap((g) => (Array.isArray(g.options) ? g.options : Array.isArray(g.values) ? g.values : []));

const _hasGhsDelta = (variants, modifierGroups) => [..._optionGroups(variants), ..._optionGroups(modifierGroups)]
    .some((g) => _optionsOf([g]).some((o) => o && typeof o === 'object' && o.priceDeltaGhs !== undefined && o.priceDeltaGhs !== null));

// Every option cedi price against the item's cedi price: bounds, and the
// worst case (every discount at once) stays above zero.
const _assertGhsDeltas = (baseGhs, variants, modifierGroups) => {
    if (!_hasGhsDelta(variants, modifierGroups)) return;
    if (!baseGhs) {
        throw priceFail('GHS_PRICE_REQUIRED', 'Set the item\u2019s cedi price before giving its sizes or add-ons a cedi price.');
    }
    try {
        priceService.validateGhsDeltas({
            baseGhs,
            variants: _optionGroups(variants),
            modifierGroups: _optionGroups(modifierGroups),
        });
    } catch (err) {
        if (err instanceof priceService.BusinessPriceError) {
            if (err.code === 'GHS_FINAL_PRICE_NOT_POSITIVE') {
                throw priceFail(err.code, 'With every size and add-on discount taken together this item would cost GH\u20b50 or less. Lower the discounts or raise the price.');
            }
            if (err.code === 'GHS_DELTA_OUT_OF_BOUNDS') {
                throw priceFail(err.code, 'A size or add-on price must be between -GH\u20b5100,000 and GH\u20b5100,000.');
            }
            throw priceFail(err.code, err.message);
        }
        throw err;
    }
};

// A product with no USDC price cannot carry USDC option prices: the USDC
// checkout would charge the options alone.
const _assertNoUsdcDeltasWithoutUsdcPrice = (priceUsdc, variants, modifierGroups) => {
    if (priceUsdc !== null && priceUsdc !== undefined) return;
    const charged = _optionsOf([..._optionGroups(variants), ..._optionGroups(modifierGroups)])
        .some((o) => o && typeof o === 'object' && Number(o.priceDelta || 0) !== 0);
    if (charged) {
        throw priceFail('USDC_OPTION_PRICE_WITHOUT_BASE',
            'This item is priced in cedis only. Give its sizes and add-ons a cedi price (priceDeltaGhs) instead.');
    }
};

// Who confirms a cedi price: { type: 'BUSINESS' | 'ADMIN', id }.
const _assertActor = (actor) => {
    if (!actor || !['BUSINESS', 'ADMIN'].includes(actor.type) || !actor.id) {
        throw priceFail('GHS_ACTOR_REQUIRED', 'A cedi price needs the person setting it.');
    }
};

const _setPriceRow = (tx, { productId, amountGhs, actor, note }) => priceService.setPrice(tx, {
    businessProductId: productId,
    amountGhs,
    currency: 'GHS',
    scope: 'DEFAULT',
    locationId: null,
    confirm: true,
    confirmedByType: actor.type,
    confirmedById: String(actor.id),
    note,
});

const _ghsText = (row) => (row ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact)) : null);

/** A SKU another product of this business has (unique inside one business only). */
const refuseSkuTaken = (err) => {
    if (err?.code === 'P2002' && /sku/i.test(`${err.meta?.target ?? ''} ${err.meta?.constraint ?? ''}`)) {
        throw Object.assign(priceFail('SKU_TAKEN', 'Another of your products already has this SKU.', 409), { field: 'sku' });
    }
};

// Two writers raced for the same product's current price: the partial unique
// index let one through. The other is told to reload, never retried blind.
const _isPriceRace = (err) => err && err.code === 'P2002';
const PRICE_RACE_MESSAGE = 'This price was changed at the same moment by someone else. Reload and try again.';

const UPDATABLE_FIELDS = new Set([
    'name', 'description', 'priceUsdc', 'imageUrls', 'category', 'isActive',
    'catalogSectionId', 'tags', 'calorieCount', 'preparationMins', 'variants',
    'modifierGroups', 'locationId', 'deliveryTerms', 'estimatedDelivery', 'isAvailable',
    'media', 'subcategory',
]);

// arm runs from the shoulder point over the bent elbow to the wrist; shoulder
// is the breadth across the back; upperArm and thigh are circumferences.
const BODY_POINTS = new Map([
    ['shirts', ['chest', 'waist', 'shoulder', 'arm', 'upperArm']],
    ['trousers', ['waist', 'hips', 'inseam', 'thigh']],
    ['dresses', ['chest', 'waist', 'hips', 'shoulder', 'arm', 'upperArm']],
    ['shoes', ['length', 'width']],
]);

// These are inclusive customer body dimensions. Never use a garment's
// finished dimensions or convert a size label into a measurement.
function cleanBodySize(size) {
    const points = BODY_POINTS.get(size?.kind);
    const mm = size?.mm;
    if (!points || !mm || typeof mm !== 'object' || Array.isArray(mm) || !Object.keys(mm).length) {
        throw new Error('Choose a sizing category and at least one body measurement.');
    }
    const ranges = {};
    for (const [key, pair] of Object.entries(mm)) {
        if (!points.includes(key) || !Array.isArray(pair) || pair.length !== 2 ||
            !pair.every(n => Number.isInteger(n) && n > 0 && n < 10000) || pair[0] > pair[1]) {
            throw new Error('Invalid body measurement range in millimetres.');
        }
        ranges[key] = pair;
    }
    return { kind: size.kind, mm: ranges };
}

const _cleanOptionRows = (value, label, max) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
    if (value.length > max) throw new Error(`${label} max ${max} items.`);
    return value.map((row, index) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw new Error(`${label}[${index}] must be an object.`);
        }
        const name = String(row.name ?? '').trim();
        if (name.length < 1 || name.length > 100) {
            throw new Error(`${label}[${index}].name must be 1–100 chars.`);
        }
        if (label === 'variants' && (row.options != null || row.values != null)) {
            const options = _cleanOptionRows(row.options ?? row.values, label + '[' + index + '].options', max);
            if (!options.length) throw new Error('A variant group must have choices.');
            return { name, required: row.required !== false, options };
        }
        const priceDelta = Number(row.priceDelta ?? 0);
        if (!Number.isFinite(priceDelta)) {
            throw new Error(`${label}[${index}].priceDelta must be finite.`);
        }
        const out = { name, priceDelta };
        if (row.bodySize != null) out.bodySize = cleanBodySize(row.bodySize);
        if (row.priceDeltaGhs !== undefined && row.priceDeltaGhs !== null && row.priceDeltaGhs !== '') {
            out.priceDeltaGhs = _cleanGhsDelta(row.priceDeltaGhs, `${label}[${index}].priceDeltaGhs`);
        }
        return out;
    });
};

const _cleanModifierGroups = (value) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error('modifierGroups must be an array.');
    if (value.length > 20) throw new Error('modifierGroups max 20 groups.');
    return value.map((group, index) => {
        if (!group || typeof group !== 'object' || Array.isArray(group)) {
            throw new Error(`modifierGroups[${index}] must be an object.`);
        }
        const name = String(group.name ?? '').trim();
        if (name.length < 1 || name.length > 100) {
            throw new Error(`modifierGroups[${index}].name must be 1–100 chars.`);
        }
        const maxSelection = Number(group.maxSelection ?? 1);
        if (!Number.isInteger(maxSelection) || maxSelection < 1 || maxSelection > 20) {
            throw new Error(`modifierGroups[${index}].maxSelection must be an integer from 1 to 20.`);
        }
        const options = Array.isArray(group.options) ? group.options : [];
        if (options.length > 30) throw new Error(`modifierGroups[${index}].options max 30 items.`);
        return {
            name,
            maxSelection,
            ...(group.required === true ? { required: true } : {}),
            options: options.map((option, optionIndex) => {
                if (!option || typeof option !== 'object' || Array.isArray(option)) {
                    throw new Error(`modifierGroups[${index}].options[${optionIndex}] must be an object.`);
                }
                const optionName = String(option.name ?? '').trim();
                if (optionName.length < 1 || optionName.length > 100) {
                    throw new Error(`modifierGroups[${index}].options[${optionIndex}].name must be 1–100 chars.`);
                }
                const priceDelta = Number(option.priceDelta ?? 0);
                if (!Number.isFinite(priceDelta)) {
                    throw new Error(`modifierGroups[${index}].options[${optionIndex}].priceDelta must be finite.`);
                }
                const out = { name: optionName, priceDelta };
                if (option.priceDeltaGhs !== undefined && option.priceDeltaGhs !== null && option.priceDeltaGhs !== '') {
                    out.priceDeltaGhs = _cleanGhsDelta(option.priceDeltaGhs, `modifierGroups[${index}].options[${optionIndex}].priceDeltaGhs`);
                }
                return out;
            }),
        };
    });
};

const _validateFields = ({
    name, description, priceUsdc, imageUrls, category, catalogSectionId, tags,
    calorieCount, preparationMins, variants, modifierGroups, locationId,
    deliveryTerms, estimatedDelivery, isAvailable, media,
}, { partial, stored }) => {
    // `stored`: the picture addresses the product already holds
    // (storedPictureUrls); they pass unchanged, new ones must be https.
    const data = {};

    if (media !== undefined) data.media = cleanProductMedia(media, { stored });

    if (name !== undefined || !partial) {
        const clean = String(name || '').trim();
        if (clean.length < 2 || clean.length > 200) throw new Error('name must be 2–200 chars.');
        data.name = clean;
    }

    // Optional on create (a cedi-only product keeps it NULL). On update it can
    // be changed, never cleared: a sent value must be a positive number.
    if (priceUsdc !== undefined && !(priceUsdc === null && !partial)) {
        const price = priceUsdc === null || priceUsdc === '' ? NaN : Number(priceUsdc);
        if (!Number.isFinite(price) || price <= 0) throw new Error('priceUsdc must be a positive finite number.');
        data.priceUsdc = price;
    } else if (!partial) {
        data.priceUsdc = null;
    }

    if (imageUrls !== undefined) data.imageUrls = cleanImageUrls(imageUrls, { stored });

    if (description !== undefined) {
        if (description != null && String(description).length > 1000) throw new Error('description must be max 1000 chars.');
        data.description = description ? String(description) : null;
    }

    if (category !== undefined) {
        if (category != null && !VALID_CATEGORIES.has(category)) {
            throw new Error(`category must be one of: ${[...VALID_CATEGORIES].join(', ')}`);
        }
        data.category = category || null;
    }

    if (catalogSectionId !== undefined) data.catalogSectionId = catalogSectionId ? String(catalogSectionId) : null;
    if (locationId !== undefined) data.locationId = locationId ? String(locationId) : null;

    if (tags !== undefined) {
        if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string')) {
            throw new Error('tags must be an array of strings.');
        }
        if (tags.length > 30) throw new Error('tags max 30 items.');
        data.tags = tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 30);
    }

    for (const [key, value] of [['calorieCount', calorieCount], ['preparationMins', preparationMins]]) {
        if (value !== undefined) {
            if (value === null || value === '') data[key] = null;
            else {
                const number = Number(value);
                if (!Number.isInteger(number) || number < 0 || number > 100000) {
                    throw new Error(`${key} must be a non-negative integer.`);
                }
                data[key] = number;
            }
        }
    }

    const normalizedVariants = _cleanOptionRows(variants, 'variants', 30);
    if (normalizedVariants !== undefined) {
        if (normalizedVariants.some(v => v.options) && normalizedVariants.some(v => !v.options)) {
            throw new Error('Use either grouped variants or a single list of sizes.');
        }
        const kinds = new Set(normalizedVariants.flatMap(v => v.options ?? [v]).map(v => v.bodySize?.kind).filter(Boolean));
        if (kinds.size > 1) throw new Error('Choose one sizing category per product.');
        data.variants = normalizedVariants;
    }

    const normalizedModifiers = _cleanModifierGroups(modifierGroups);
    if (normalizedModifiers !== undefined) data.modifierGroups = normalizedModifiers;

    if (deliveryTerms !== undefined) {
        if (deliveryTerms != null && String(deliveryTerms).length > 1000) throw new Error('deliveryTerms must be max 1000 chars.');
        data.deliveryTerms = deliveryTerms ? String(deliveryTerms) : null;
    }
    if (estimatedDelivery !== undefined) {
        if (estimatedDelivery != null && String(estimatedDelivery).length > 120) throw new Error('estimatedDelivery must be max 120 chars.');
        data.estimatedDelivery = estimatedDelivery ? String(estimatedDelivery) : null;
    }
    // Set by hand: until it is set by hand again.
    if (isAvailable !== undefined) { data.isAvailable = !!isAvailable; data.soldOutUntil = null; }

    return data;
};

const _resolveSection = async (prisma, businessProfileId, catalogSectionId) => {
    if (!catalogSectionId) return null;
    const section = await prisma.catalogSection.findUnique({
        where: { id: catalogSectionId },
        select: { id: true, businessProfileId: true },
    });
    return section && section.businessProfileId === businessProfileId ? section.id : null;
};

const _resolveLocation = async (prisma, businessProfileId, locationId) => {
    if (!locationId) return null;
    const location = await prisma.businessLocation.findUnique({
        where: { id: locationId },
        select: { id: true, businessProfileId: true },
    });
    return location && location.businessProfileId === businessProfileId ? location.id : null;
};

/**
 * data.subcategory for a write: the one chosen, checked against the marketplace the
 * thing is in. Moved to another marketplace without choosing, one that does not
 * belong there is taken off, and the thing is unsorted again. `product`: null when new.
 */
const _settleSubcategory = async (prisma, { data, wanted, product, businessCategory }) => {
    const itsCategory = ('category' in data ? data.category : product?.category) || businessCategory;
    if (wanted !== undefined) {
        data.subcategory = await checkSubcategory(prisma, itsCategory, wanted);
    } else if (product?.subcategory && 'category' in data && data.category !== product.category) {
        await checkSubcategory(prisma, itsCategory, product.subcategory).catch((err) => {
            if (!/^SUBCATEGORY_/.test(err.code || '')) throw err;
            data.subcategory = null;
        });
    }
};

const _generateSlug = async (prisma, businessName, productName) => {
    const base = `${businessName}-${productName}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
    for (let suffix = 0; suffix <= 99; suffix++) {
        const candidate = suffix === 0 ? base : `${base}-${suffix}`;
        const clash = await prisma.businessProduct.findUnique({ where: { slug: candidate } });
        if (!clash) return candidate;
    }
    throw new Error('Could not generate a unique product slug. Please retry.');
};

// priceGhs (the merchant's cedi price) or the legacy priceUsdc is required;
// new clients send priceGhs only. With priceGhs the product and its confirmed
// BusinessPrice row are written in one transaction. priceActor names who set
// the price ({ type: 'BUSINESS' | 'ADMIN', id }).
const createProduct = async (prisma, {
    businessProfileId, name, description, priceUsdc, priceGhs, priceActor, imageUrls, category,
    catalogSectionId, tags, calorieCount, preparationMins, variants,
    modifierGroups, locationId, deliveryTerms, estimatedDelivery, isAvailable,
    media, subcategory,
}) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    const hasGhs = priceGhs !== undefined && priceGhs !== null && priceGhs !== '';
    const hasUsdc = priceUsdc !== undefined && priceUsdc !== null && priceUsdc !== '';
    if (!hasGhs && !hasUsdc) throw priceFail('PRICE_REQUIRED', 'priceGhs is required.');
    const cleanGhs = hasGhs ? _cleanBaseGhs(priceGhs) : null;
    if (cleanGhs) _assertActor(priceActor);

    const profile = await prisma.businessProfile.findUnique({
        where: { id: businessProfileId },
        select: { id: true, businessName: true, category: true },
    });
    if (!profile) throw new Error('Business profile not found.');

    const data = _validateFields(
        {
            name, description, priceUsdc: hasUsdc ? priceUsdc : undefined, imageUrls, category, catalogSectionId,
            tags, calorieCount, preparationMins, variants, modifierGroups,
            locationId, deliveryTerms, estimatedDelivery, isAvailable, media,
        },
        { partial: false },
    );
    _assertNoUsdcDeltasWithoutUsdcPrice(data.priceUsdc, data.variants, data.modifierGroups);
    _assertGhsDeltas(cleanGhs, data.variants, data.modifierGroups);
    // Its own subcategory for browsing, when the shop chose one
    // (services/marketplace/productSubcategoryService).
    const chosen = subcategory ? await checkSubcategory(prisma, data.category || profile.category, subcategory) : null;
    const slug = await _generateSlug(prisma, profile.businessName, data.name);

    const resolvedSectionId = await _resolveSection(prisma, businessProfileId, data.catalogSectionId);
    const resolvedLocationId = await _resolveLocation(prisma, businessProfileId, data.locationId);

    const createData = {
        businessProfileId,
        name: data.name,
        description: data.description ?? null,
        priceUsdc: data.priceUsdc,
        imageUrls: data.imageUrls ?? [],
        ...(data.media ? { media: data.media } : {}),
        category: data.category ?? null,
        slug,
        catalogSectionId: resolvedSectionId,
        tags: data.tags ?? [],
        calorieCount: data.calorieCount ?? null,
        preparationMins: data.preparationMins ?? null,
        variants: data.variants ?? [],
        modifierGroups: data.modifierGroups ?? [],
        locationId: resolvedLocationId,
        deliveryTerms: data.deliveryTerms ?? null,
        estimatedDelivery: data.estimatedDelivery ?? null,
        isAvailable: data.isAvailable !== false,
        ...(chosen ? { subcategory: chosen } : {}),
    };

    if (!cleanGhs) return prisma.businessProduct.create({ data: createData });

    try {
        return await prisma.$transaction(async (tx) => {
            const created = await tx.businessProduct.create({ data: createData });
            await _setPriceRow(tx, { productId: created.id, amountGhs: cleanGhs, actor: priceActor, note: 'merchant price (product created)' });
            created.priceGhs = cleanGhs;
            return created;
        });
    } catch (err) {
        if (_isPriceRace(err)) throw priceFail('PRICE_CHANGED', PRICE_RACE_MESSAGE, 409);
        throw err;
    }
};

// updates.priceGhs sets the merchant's cedi price in the same transaction as
// the other changes (priceActor confirms it). It can be changed, not removed.
/** A product Azaman hid stays off the shelf until Azaman puts it back (services/contentHideService.js). */
const assertMayShow = (product, data) => {
    if (product?.hiddenAt && data.isActive === true) {
        throw Object.assign(new Error('Azaman hid this product. Write to us in Help to have it looked at again.'), { status: 409, statusCode: 409, code: 'HIDDEN_BY_AZAMAN' });
    }
};

const updateProduct = async (prisma, { productId, businessProfileId, updates, priceActor }) => {
    if (!productId) throw new Error('productId is required.');
    const ghsSent = Boolean(updates) && Object.prototype.hasOwnProperty.call(updates, 'priceGhs');
    if (ghsSent && (updates.priceGhs === null || updates.priceGhs === '')) {
        throw priceFail('GHS_PRICE_REQUIRED', 'A cedi price can be changed but not removed. Send the new price.');
    }
    const cleanGhs = ghsSent ? _cleanBaseGhs(updates.priceGhs) : null;
    if (cleanGhs) _assertActor(priceActor);

    const product = await prisma.businessProduct.findUnique({
        where: { id: productId },
        include: { businessProfile: { select: { businessName: true, category: true } } },
    });
    if (!product) throw new Error('Product not found.');
    if (product.businessProfileId !== businessProfileId) throw new Error('You do not own this product.');

    const filtered = {};
    for (const [key, value] of Object.entries(updates || {})) {
        if (UPDATABLE_FIELDS.has(key)) filtered[key] = value;
    }

    // The editors send the product's stored pictures back on every save:
    // those pass as they are (an older http one included).
    const data = _validateFields(filtered, { partial: true, stored: storedPictureUrls(product) });
    if (data.media === null) data.media = Prisma.DbNull;

    if ('catalogSectionId' in data) data.catalogSectionId = await _resolveSection(prisma, businessProfileId, data.catalogSectionId);
    if ('locationId' in data) data.locationId = await _resolveLocation(prisma, businessProfileId, data.locationId);
    if ('isActive' in filtered) data.isActive = !!filtered.isActive;
    assertMayShow(product, data);
    await _settleSubcategory(prisma, { data, wanted: filtered.subcategory, product, businessCategory: product.businessProfile?.category });

    if (data.name && data.name !== product.name) {
        data.slug = await _generateSlug(prisma, product.businessProfile.businessName, data.name);
    }

    if (Object.keys(data).length === 0 && !cleanGhs) throw new Error('No valid fields to update.');

    keepsNames(product, data.variants);
    const optionsChange = 'variants' in data || 'modifierGroups' in data;
    if (optionsChange) {
        // The stored row always carries the column: NULL means cedi-only.
        const effectiveUsdc = 'priceUsdc' in data ? data.priceUsdc : product.priceUsdc;
        if (effectiveUsdc === null) _assertNoUsdcDeltasWithoutUsdcPrice(effectiveUsdc,
            'variants' in data ? data.variants : undefined,
            'modifierGroups' in data ? data.modifierGroups : undefined);
    }
    if (optionsChange || cleanGhs) {
        const variants = 'variants' in data ? data.variants : product.variants;
        const modifierGroups = 'modifierGroups' in data ? data.modifierGroups : product.modifierGroups;
        if (_hasGhsDelta(variants, modifierGroups)) {
            const base = cleanGhs || _ghsText(await priceService.resolveEffectiveGhsPrice(prisma, productId));
            _assertGhsDeltas(base, variants, modifierGroups);
        }
    }

    if (!cleanGhs) return prisma.businessProduct.update({ where: { id: productId }, data });

    try {
        return await prisma.$transaction(async (tx) => {
            const updated = Object.keys(data).length > 0
                ? await tx.businessProduct.update({ where: { id: productId }, data })
                : await tx.businessProduct.findUnique({ where: { id: productId } });
            await _setPriceRow(tx, { productId, amountGhs: cleanGhs, actor: priceActor, note: 'merchant price (product edited)' });
            updated.priceGhs = cleanGhs;
            return updated;
        });
    } catch (err) {
        if (_isPriceRace(err)) throw priceFail('PRICE_CHANGED', PRICE_RACE_MESSAGE, 409);
        throw err;
    }
};

// ─── Merchant cedi price: one product, or many at once ──────────────────────
//
// One price, inside the caller's transaction. The product must belong to the
// business (otherwise it is "not found", the same answer as an unknown id).
// expectedPriceGhs, when the key is sent, must equal the current confirmed
// price (null: no price yet), so a price changed by someone else since the
// caller read it is not overwritten blind.
async function _applyGhsPrice(tx, { businessProfileId, productId, priceGhs, expected, actor, note }) {
    if (typeof productId !== 'string' || productId.length === 0 || productId.length > 200) {
        throw priceFail('PRODUCT_NOT_FOUND', 'Product not found.', 404);
    }
    const amount = _cleanBaseGhs(priceGhs);
    const product = await tx.businessProduct.findUnique({
        where: { id: productId },
        select: { id: true, name: true, businessProfileId: true, variants: true, modifierGroups: true },
    });
    if (!product || product.businessProfileId !== businessProfileId) {
        throw priceFail('PRODUCT_NOT_FOUND', 'Product not found.', 404);
    }
    const previous = _ghsText(await priceService.resolveEffectiveGhsPrice(tx, productId));
    if (expected !== undefined) {
        const want = expected === null ? null : _cleanBaseGhs(expected, 'expectedPriceGhs');
        if (want !== previous) {
            throw priceFail('PRICE_CHANGED', `The cedi price of ${product.name} has changed since you loaded it. Reload and try again.`, 409);
        }
    }
    _assertGhsDeltas(amount, product.variants, product.modifierGroups);
    const row = await _setPriceRow(tx, { productId, amountGhs: amount, actor, note });
    return {
        productId,
        name: product.name,
        priceGhs: amount,
        previousPriceGhs: previous,
        confirmedAt: row.confirmedAt,
    };
}

const setProductGhsPrice = async (prisma, { businessProfileId, productId, priceGhs, expectedPriceGhs, actor }) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    _assertActor(actor);
    try {
        return await prisma.$transaction((tx) => _applyGhsPrice(tx, {
            businessProfileId, productId, priceGhs, expected: expectedPriceGhs, actor,
            note: 'merchant price',
        }));
    } catch (err) {
        if (_isPriceRace(err)) throw priceFail('PRICE_CHANGED', PRICE_RACE_MESSAGE, 409);
        throw err;
    }
};

const BULK_GHS_MAX = 200;

// All or nothing: every price is written, or none is. A refused item names
// itself (err.productId) so the caller can say which one.
const setProductGhsPricesBulk = async (prisma, { businessProfileId, items, actor }) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    _assertActor(actor);
    if (!Array.isArray(items) || items.length === 0) {
        throw priceFail('BULK_PRICE_ITEMS_REQUIRED', 'items must be a non-empty list of { productId, priceGhs }.');
    }
    if (items.length > BULK_GHS_MAX) {
        throw priceFail('BULK_PRICE_TOO_MANY', `At most ${BULK_GHS_MAX} prices can be changed at once.`);
    }
    const seen = new Set();
    for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw priceFail('BULK_PRICE_ITEMS_REQUIRED', 'items must be a non-empty list of { productId, priceGhs }.');
        }
        if (seen.has(item.productId)) {
            throw Object.assign(priceFail('BULK_PRICE_DUPLICATE', 'A product appears twice in the list.'), { productId: item.productId });
        }
        seen.add(item.productId);
    }
    try {
        const results = await prisma.$transaction(async (tx) => {
            const out = [];
            for (const item of items) {
                try {
                    out.push(await _applyGhsPrice(tx, {
                        businessProfileId,
                        productId: item.productId,
                        priceGhs: item.priceGhs,
                        expected: Object.prototype.hasOwnProperty.call(item, 'expectedPriceGhs') ? item.expectedPriceGhs : undefined,
                        actor,
                        note: 'merchant price (bulk change)',
                    }));
                } catch (err) {
                    if (err && typeof err === 'object' && err.productId === undefined) err.productId = item.productId;
                    throw err;
                }
            }
            return out;
        }, { maxWait: 10000, timeout: 30000 });
        return results;
    } catch (err) {
        if (_isPriceRace(err)) throw Object.assign(priceFail('PRICE_CHANGED', PRICE_RACE_MESSAGE, 409), { productId: err.productId });
        throw err;
    }
};

// Attaches priceGhs (exact 2dp string, identical semantics to the Mix feed's
// pricing.amount: pesewasToGhsString(toPesewas(amountExact))) to each product
// for which an eligible current BusinessPrice row exists. Per-identity fail
// closed: corrupt/ambiguous/absent rows yield priceGhs: null, never a guess
// and never a converted priceUsdc.
const _attachGhsPrices = async (prisma, products) => {
    if (!Array.isArray(products) || products.length === 0) return products;
    const resolved = await priceService.resolveEffectiveGhsPrices(prisma, products.map(p => p.id));
    for (const product of products) {
        const row = resolved.get(product.id);
        product.priceGhs = row
            ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact))
            : null;
    }
    return products;
};

const listProducts = async (prisma, { businessProfileId, isActive, locationId, limit, cursor, publicShelf = false }) => {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const where = { businessProfileId };
    if (typeof isActive === 'boolean') where.isActive = isActive;
    if (locationId) where.OR = [{ locationId: null }, { locationId }];
    // Public reads leave out tracked products at zero the owner set to HIDE.
    if (publicShelf) where.AND = [require('./productStockDisplay').shelfVisibleWhere()];

    const rows = await prisma.businessProduct.findMany({
        where,
        take: take + 1,
        // A batch import can give an entire page the same creation time.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > take;
    const products = hasMore ? rows.slice(0, take) : rows;
    const nextCursor = hasMore ? products[products.length - 1].id : null;
    await _attachGhsPrices(prisma, products);
    if (!publicShelf) {
        // The merchant's own list carries the server's stock verdict (additive).
        const { merchantStockFields } = require('./productStockDisplay');
        for (const product of products) Object.assign(product, merchantStockFields(product));
    }
    return { products, hasMore, nextCursor };
};

const getProduct = async (prisma, { productId, includeBusinessProfile }) => {
    const product = await prisma.businessProduct.findUnique({
        where: { id: productId },
        ...(includeBusinessProfile
            ? {
                include: {
                    businessProfile: {
                        select: { bizId: true, businessName: true, isTesting: true, isVerified: true, kybStatus: true },
                    },
                },
            }
            : {}),
    });
    if (product) await _attachGhsPrices(prisma, [product]);
    return product;
};

const deleteProduct = async (prisma, { productId, businessProfileId }) => {
    if (!productId) throw new Error('productId is required.');

    const product = await prisma.businessProduct.findUnique({
        where: { id: productId },
        select: { id: true, businessProfileId: true },
    });
    if (!product) throw new Error('Product not found.');
    if (product.businessProfileId !== businessProfileId) throw new Error('You do not own this product.');

    const activeOrders = await prisma.businessOrder.count({
        where: { productId, status: { notIn: ['COMPLETED', 'REFUNDED', 'CANCELLED'] } },
    });
    if (activeOrders > 0) throw new Error('Cannot delete a product with active orders. Mark it inactive instead.');

    return prisma.businessProduct.update({ where: { id: productId }, data: { isActive: false } });
};

// A product's pictures, and only its pictures: what someone holding just
// the product-photos right may change. Name, price, options and stock are
// untouched whatever else the request carries. A hidden product (isActive
// false, the owner's ordinary hide switch; there is no deleted flag) is photo
// work like any other. Pictures the product already holds pass as they are;
// new ones must be https (productMedia).
const updateProductPhotos = async (prisma, { productId, businessProfileId, imageUrls, media }) => {
    if (!productId) throw new Error('productId is required.');
    const product = await prisma.businessProduct.findUnique({
        where: { id: productId },
        select: { id: true, businessProfileId: true, imageUrls: true, media: true },
    });
    if (!product) throw new Error('Product not found.');
    if (product.businessProfileId !== businessProfileId) throw new Error('You do not own this product.');

    const stored = storedPictureUrls(product);
    const data = {};
    if (imageUrls !== undefined) data.imageUrls = cleanImageUrls(imageUrls, { stored });
    if (media !== undefined) {
        const clean = cleanProductMedia(media, { stored });
        data.media = clean === null ? Prisma.DbNull : clean;
    }
    if (Object.keys(data).length === 0) throw new Error('Send imageUrls, media, or both.');
    return prisma.businessProduct.update({ where: { id: productId }, data });
};

module.exports = {
    createProduct, updateProduct, updateProductPhotos, listProducts, getProduct, deleteProduct,
    setProductGhsPrice, setProductGhsPricesBulk, BULK_GHS_MAX,
    // The checks of one product write, for services/productSaveService.
    assertMayShow, validateFields: _validateFields, cleanBaseGhs: _cleanBaseGhs, assertGhsDeltas: _assertGhsDeltas, assertNoUsdcDeltas: _assertNoUsdcDeltasWithoutUsdcPrice,
    settleSubcategory: _settleSubcategory, generateSlug: _generateSlug, setPriceRow: _setPriceRow, attachGhsPrices: _attachGhsPrices, refuseSkuTaken,
};
