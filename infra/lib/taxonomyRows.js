// infra/lib/taxonomyRows.js
// =============================================================================
// The subcategories of the marketplace, written by
// infra/install-marketplace-discovery-overlay.js on every release and boot.
//
// `id` is what apps send and products store: never rename or remove one.
// `applicableCategories` are BusinessCategory values; empty = every category.
//
// Two kinds of row:
//   offered      what people browse by and what a shop chooses from.
//   not offered  the wide chips of the first version. Installed apps still ask
//                for them and sections still carry them. Asking for one finds its
//                own things and those of every row that names it as parentId, so
//                an old app keeps seeing a shop's things after the shop has
//                sorted them more finely.
//
// MEALS is both: many menus have one "Main course" section and nothing finer.
//
// `icon` is a name from the Hugeicons set the app carries.
// =============================================================================
'use strict';

const EAT = ['FOOD_BEVERAGE'];
const SHOP = ['RETAIL'];
const STAY = ['HOSPITALITY'];

const wide = (id, label, icon, categories, displayOrder, description, parentId = null) =>
    ({ id, label, icon, description, applicableCategories: categories, displayOrder, parentId, isOffered: false });
const offered = (id, label, icon, categories, displayOrder, description, parentId) =>
    ({ id, label, icon, description, applicableCategories: categories, displayOrder, parentId, isOffered: true });

const TAXONOMY_ROWS = Object.freeze([
    // Eat, in the order of a day and of what is asked for most.
    offered('BREAKFAST', 'Breakfast', 'sunrise', EAT, 4, 'Porridge, eggs, bread, tea and koko', null),
    offered('LOCAL_DISHES', 'Local dishes', 'dish02', EAT, 6, 'Fufu, banku, waakye, kenkey and soups', 'MEALS'),
    offered('RICE_NOODLES', 'Rice and noodles', 'riceBowl01', EAT, 8, 'Jollof, fried rice, noodles and pasta', 'MEALS'),
    offered('MEALS', 'Main dishes', 'dish01', EAT, 10, 'Main-course food items', null),
    offered('GRILLS', 'Grills', 'bbqGrill', EAT, 12, 'Kebabs, tilapia, chicken and meat off the fire', 'MEALS'),
    offered('FAST_FOOD', 'Fast food', 'hamburger01', EAT, 14, 'Burgers, pizza, shawarma and chips', 'MEALS'),
    offered('SNACKS_PASTRIES', 'Snacks and pastries', 'croissant', EAT, 16, 'Pies, samosas, bofrot and small bites', null),
    offered('VEGETARIAN', 'Vegetarian', 'vegetarianFood', EAT, 18, 'Food without meat or fish', 'MEALS'),
    wide('STARTERS', 'Starters', 'fork', EAT, 20, 'Appetizers and small plates', 'SNACKS_PASTRIES'),
    wide('SIDES', 'Sides & extras', 'plate', EAT, 30, 'Accompaniments and add-on plates'),
    offered('DRINKS', 'Drinks', 'drink', EAT, 40, 'Beverages', null),
    offered('DESSERTS', 'Desserts', 'cupcake01', EAT, 50, 'Sweets and desserts', null),

    // Stay.
    wide('ROOMS', 'Rooms', 'bedDouble', STAY, 60, 'Bookable accommodation'),
    offered('HOTELS', 'Hotels', 'hotel01', STAY, 62, 'Rooms in a hotel', 'ROOMS'),
    offered('GUEST_HOUSES', 'Guest houses', 'house01', STAY, 64, 'Guest houses, lodges and hostels', 'ROOMS'),
    offered('APARTMENTS', 'Apartments', 'building03', STAY, 66, 'Serviced and short-stay apartments', 'ROOMS'),
    offered('RESORTS', 'Resorts', 'beach', STAY, 68, 'Beach and holiday resorts', 'ROOMS'),

    // Ride and Fuel: a trip is found by route and a station by place, so a
    // subcategory would only be one more tap.
    wide('RIDES', 'Rides', 'bus01', ['LOGISTICS'], 70, 'Transit trips and seats'),

    // Shop.
    wide('RETAIL_ITEMS', 'Retail items', 'shoppingBag01', SHOP, 80, 'Physical retail products'),
    wide('SERVICES', 'Services', 'service', [], 90, 'Bookable services'),
    offered('CLOTH_FABRICS', 'Cloth and fabrics', 'scissor01', SHOP, 100, 'Kente, wax print, lace and material by the yard', 'RETAIL_ITEMS'),
    offered('CLOTHES', 'Clothes', 'dress01', SHOP, 102, 'Ready-made clothes for men and women', 'RETAIL_ITEMS'),
    offered('SHOES', 'Shoes', 'runningShoes', SHOP, 104, 'Shoes, sandals and slippers', 'RETAIL_ITEMS'),
    offered('BAGS', 'Bags', 'handBag01', SHOP, 106, 'Handbags, backpacks and luggage', 'RETAIL_ITEMS'),
    offered('JEWELLERY_WATCHES', 'Jewellery and watches', 'diamond01', SHOP, 108, 'Beads, gold, silver and watches', 'RETAIL_ITEMS'),
    offered('PHONES_TABLETS', 'Phones and tablets', 'smartPhone01', SHOP, 110, 'Phones, tablets and what goes with them', 'RETAIL_ITEMS'),
    offered('COMPUTERS', 'Computers', 'laptop', SHOP, 112, 'Laptops, printers and accessories', 'RETAIL_ITEMS'),
    offered('ELECTRONICS', 'TVs and electronics', 'tv01', SHOP, 114, 'TVs, sound, fans, power and appliances', 'RETAIL_ITEMS'),
    offered('HOME_FURNITURE', 'Home and furniture', 'sofa01', SHOP, 116, 'Furniture, bedding, curtains and decoration', 'RETAIL_ITEMS'),
    offered('KITCHEN', 'Kitchen', 'kitchenUtensils', SHOP, 118, 'Pots, plates, blenders and cookers', 'RETAIL_ITEMS'),
    offered('BEAUTY_HAIR', 'Beauty and hair', 'hairDryer', SHOP, 120, 'Skin care, make-up, perfume, wigs and hair', 'RETAIL_ITEMS'),
    offered('GROCERIES', 'Groceries', 'shoppingBasket01', SHOP, 122, 'Provisions, foodstuffs and household supplies', 'RETAIL_ITEMS'),
    offered('BABY_CHILDREN', 'Baby and children', 'baby01', SHOP, 124, 'Baby things, toys and children’s wear', 'RETAIL_ITEMS'),
    offered('SPORTS', 'Sports and fitness', 'football', SHOP, 126, 'Jerseys, balls, boots and gym things', 'RETAIL_ITEMS'),
    offered('BOOKS_STATIONERY', 'Books and stationery', 'book01', SHOP, 128, 'Books, school and office supplies', 'RETAIL_ITEMS'),
    offered('ARTS_CRAFTS', 'Arts and crafts', 'paintBrush01', SHOP, 130, 'Baskets, carvings, paintings and pottery', 'RETAIL_ITEMS'),
    offered('CAR_PARTS', 'Car and motorbike parts', 'car01', SHOP, 132, 'Tyres, batteries, oil and spare parts', 'RETAIL_ITEMS'),
    offered('BUILDING', 'Building and tools', 'wrench01', SHOP, 134, 'Cement, paint, tiles, plumbing and tools', 'RETAIL_ITEMS'),

    wide('UNMAPPED', 'Uncategorized', null, [], 999, 'Section not yet mapped to a chip — items stay in the general feed'),
]);

/** Writes the rows; running it again changes nothing but refreshed labels. */
async function ensureTaxonomyRows(prisma) {
    for (const { id, ...rest } of TAXONOMY_ROWS) {
        await prisma.catalogSectionTaxonomy.upsert({
            where: { id },
            update: { ...rest, isActive: true },
            create: { id, ...rest },
        });
    }
    return TAXONOMY_ROWS.length;
}

module.exports = { TAXONOMY_ROWS, ensureTaxonomyRows };
