// services/marketplace/subcategorySuggestion.js
// =============================================================================
// A guess at a thing's subcategory from the words a shop used, for the shop to
// confirm. A plain word list, English and the Ghanaian words people really put
// on a menu or a shelf. Nothing here is ever saved without a person's say.
//
// How a name is read:
//   - A word marked "!" decides wherever it stands ("Baby shoes" are baby
//     things, "Vegan jollof" is vegetarian).
//   - What comes after "with", "and", "for", a comma or a bracket is the
//     company, not the thing: "Rice with grilled chicken" is rice.
//   - A longer phrase beats a shorter one ("shoe rack" is furniture), then the
//     later word beats the earlier one, because English names end in the thing
//     itself: a "Kente bag" is a bag.
//   - If the name says nothing, the section's name is read the same way, and
//     last the section's own chip.
// =============================================================================
'use strict';

const list = (text) => text.split(',').map((w) => w.trim()).filter(Boolean);

const WORDS = Object.freeze({
    FOOD_BEVERAGE: {
        VEGETARIAN: list('!vegetarian, !vegan, !meatless, veggie bowl, salad, garden salad, tofu'),
        BREAKFAST: list(`breakfast, porridge, koko, hausa koko, tom brown, oats, oatmeal, rice water, omelette, egg toast, toast,
            pancake, waffle, cereal, corn flakes, cornflakes, egg sandwich, fried eggs, scrambled eggs, boiled eggs, tea bread`),
        LOCAL_DISHES: list(`fufu, banku, akple, etsew, kenkey, komi, dokono, waakye, omo tuo, omotuo, rice balls, tuo zaafi, tz,
            ampesi, konkonte, kokonte, gari, gari fotor, gobe, gob3, red red, eba, amala, pounded yam, yam, plantain, cocoyam,
            kontomire, palava sauce, abom, abomu, aboboi, okro, okro stew, okro soup, light soup, nkrakra, groundnut soup,
            nkatenkwan, palm nut soup, abenkwan, ayoyo, ademe, fetri detsi, egusi, soup, stew, beans, beans stew, mpotompoto,
            eto, aprapransa, fante fante, goat soup`),
        RICE_NOODLES: list(`rice, jollof, jollof rice, fried rice, plain rice, coconut rice, angwamo, angwa mo, biryani, noodles, indomie,
            spaghetti, pasta, macaroni, lasagne, lasagna, chow mein, couscous`),
        GRILLS: list(`grill, grilled, bbq, barbecue, kebab, khebab, chinchinga, suya, tilapia, grilled tilapia, grilled chicken, grilled fish,
            roasted, roast chicken, charcoal, domedo, pork, ribs, steak, wings, chicken wings, asun, skewer, sausage`),
        FAST_FOOD: list(`burger, hamburger, cheeseburger, pizza, shawarma, sharwarma, fries, french fries, yam chips, chips, hot dog, sandwich,
            club sandwich, wrap, burrito, taco, fried chicken, crispy chicken, nuggets, loaded fries`),
        SNACKS_PASTRIES: list(`pie, meat pie, chicken pie, pastry, samosa, spring roll, bofrot, bofloat, puff puff, doughnut, donut, chin chin,
            plantain chips, kelewele, koose, kose, akara, maasa, pinkaso, bread, sugar bread, butter bread, croissant, muffin, scone,
            cookie, biscuit, popcorn, groundnut, nkate cake, atsomo, agbeli kaklo, krakro, tatale, sausage roll, fish roll, egg roll,
            scotch egg, gizzard, small chops, snack`),
        DESSERTS: list(`dessert, cake, birthday cake, chocolate cake, cupcake, ice cream, icecream, fanyogo, fanice, parfait, pudding, brownie,
            cheesecake, trifle, fruit salad, custard, tiramisu, tart, sundae`),
        DRINKS: list(`drink, juice, pineapple juice, water, bottled water, coconut water, sobolo, bissap, asaana, ahey, aliha, pito, brukina,
            burkina, lamugin, zomkom, smoothie, milkshake, shake, coffee, tea, cappuccino, latte, espresso, hot chocolate, milo, soda,
            coke, coca cola, fanta, sprite, malt, malta, beer, wine, palm wine, cocktail, mocktail, gin, whisky, akpeteshie,
            energy drink, ginger drink, bubble tea, lemonade, yoghurt, yogurt, mineral`),
    },
    RETAIL: {
        BABY_CHILDREN: list(`!baby, !babies, !kid, !children, !childrens, !toddler, !newborn, !infant, !diaper, !pampers, toy, doll, pram,
            stroller, romper, feeding bottle, cerelac, lego, puzzle, teddy bear`),
        CLOTH_FABRICS: list(`kente, cloth, kente cloth, fabric, wax print, african print, ankara, gtp, atl, woodin, vlisco, hollandais, lace,
            lace material, material, ntoma, batik, tie and dye, tie dye, adinkra cloth, linen, silk, chiffon, brocade, yard,
            half piece, full piece, funeral cloth`),
        CLOTHES: list(`shirt, t shirt, tshirt, tee, polo, polo shirt, top, blouse, dress, gown, skirt, jeans, trouser, pants, shorts,
            joggers, hoodie, jacket, suit, blazer, kaftan, agbada, smock, fugu, batakari, kaba, slit, kaba and slit, jumpsuit,
            leggings, underwear, boxers, bra, panties, sock, pyjamas, nightie, cap, hat, scarf, belt, tie, sweater, coat, singlet,
            uniform, school uniform, lingerie, abaya, hijab, bikini, swimsuit, clothes, clothing, outfit, kente stole`),
        SHOES: list(`shoe, sneaker, trainers, sandal, slipper, heels, high heels, boot, loafers, ahenema, native sandals, chale wote,
            charley wote, flip flops, crocs, slides, wedges, footwear, brogues, moccasins, football boots`),
        BAGS: list(`bag, handbag, hand bag, backpack, school bag, laptop bag, travel bag, tote, purse, wallet, suitcase, luggage, duffel,
            clutch, bolga bag, waist bag, ghana must go`),
        JEWELLERY_WATCHES: list(`jewellery, jewelry, watch, wristwatch, smart watch, smartwatch, necklace, bracelet, ring, earring, bangle,
            bead, waist beads, krobo beads, anklet, pendant, chain, gold chain, brooch, cufflinks`),
        PHONES_TABLETS: list(`phone, smartphone, iphone, android, samsung galaxy, galaxy, tecno, infinix, itel, redmi, tablet, ipad, phone case,
            phone cover, screen protector, charger, phone charger, power bank, powerbank, earpiece, airpods, sim card, yam phone,
            usb cable, charging cable, phone holder, memory card, phone stand`),
        COMPUTERS: list(`laptop, computer, macbook, desktop, monitor, keyboard, mouse, printer, toner, ink cartridge, hard drive, hard disk,
            ssd, pendrive, pen drive, flash drive, router, wifi router, mifi, webcam, laptop charger, laptop stand, scanner, projector`),
        ELECTRONICS: list(`tv, television, smart tv, speaker, bluetooth speaker, home theatre, sound bar, soundbar, radio, headphone, headset,
            earphone, decoder, dstv, camera, fan, standing fan, ceiling fan, rechargeable fan, fridge, refrigerator, freezer,
            deep freezer, air conditioner, washing machine, iron, pressing iron, generator, inverter, solar panel, solar light,
            stabilizer, extension board, battery, bulb, rechargeable lamp, game console, playstation, xbox, gamepad, microphone, cctv`),
        KITCHEN: list(`pot, pan, frying pan, saucepan, dadesen, plate, bowl, cup, mug, spoon, ladle, knife, cutlery, blender, microwave, oven,
            stove, gas stove, gas cooker, cooker, rice cooker, kettle, electric kettle, coal pot, gas cylinder, air fryer, toaster,
            mixer, asanka, apotoyewa, food flask, flask, water bottle, lunch box, chopping board, grater, sieve, food warmer,
            dish rack, tray, drinking glass`),
        HOME_FURNITURE: list(`furniture, sofa, couch, chair, office chair, plastic chair, table, dining table, coffee table, desk, bed, bed frame,
            mattress, pillow, bedsheet, bed sheet, duvet, blanket, curtain, carpet, rug, wardrobe, cabinet, shelf, shoe rack, tv stand,
            lamp, mirror, wall clock, clock, vase, flower vase, mosquito net, towel, laundry basket, bucket, mop, broom, dustbin,
            wallpaper, picture frame, candle, door mat, stool`),
        BEAUTY_HAIR: list(`wig, hair, hair extension, braids, weave, weavon, closure, frontal, shampoo, conditioner, relaxer, hair cream, hair oil,
            cream, body cream, lotion, body lotion, shea butter, nkuto, black soap, alata samina, perfume, body spray, body splash,
            deodorant, makeup, make up, lipstick, lip gloss, foundation, mascara, eyelashes, eye shadow, powder, face powder,
            nail polish, serum, sunscreen, face wash, clipper, hair clipper, hair dryer, flat iron, straightener, comb, cologne,
            sanitary pad, skincare, body wash, shower gel`),
        GROCERIES: list(`rice, bag of rice, oil, cooking oil, palm oil, frytol, sugar, milk, milo, tin tomatoes, tomato paste, tomato, onion,
            sardine, mackerel, tuna, corned beef, flour, gari, beans, maize, millet, cassava, plantain, yam, egg, crate of eggs,
            spaghetti, noodles, indomie, biscuit, tea, tea bags, coffee, sachet water, pure water, bottled water, water, juice, malt,
            soft drink, drink, detergent, omo, soap, bar soap, washing powder, washing soap, bleach, toilet roll, tissue, seasoning,
            maggi, spice, salt, pepper, shito, honey, groundnut paste, peanut butter, provisions, groceries, foodstuff, chicken,
            frozen chicken, fish, smoked fish, koobi, momoni, meat, vegetable, fruit, butter, bread, margarine, cheese, sausage,
            cornflakes, oats, air freshener, insecticide, mosquito coil`),
        SPORTS: list(`jersey, football jersey, football, ball, basketball, volleyball, gym, dumbbell, treadmill, yoga mat, skipping rope, bicycle,
            bike, tennis, racket, shin guard, gloves, boxing gloves, tracksuit, fitness, sports, table tennis, whistle, trophy,
            exercise bike`),
        BOOKS_STATIONERY: list(`book, novel, textbook, bible, quran, notebook, note book, exercise book, pen, pencil, eraser, ruler, marker,
            calculator, a4 paper, a4 sheet, paper, file folder, diary, stapler, envelope, crayon, mathematical set, math set,
            stationery, dictionary, storybook, magazine, sticky notes, whiteboard, calendar`),
        ARTS_CRAFTS: list(`painting, carving, wood carving, sculpture, mask, african mask, drum, djembe, bolga basket, basket, pottery, clay pot,
            craft, handicraft, asesedwa, ahenema stool, kente stool, artwork, canvas art, wall art, calabash, raffia, wind chime,
            bolga fan, crochet, macrame, beadwork`),
        CAR_PARTS: list(`tyre, tire, car battery, engine oil, brake pad, spark plug, headlight, head light, side mirror, bumper, car, car mat,
            car seat cover, steering cover, motorbike, motorcycle, helmet, spare part, radiator, shock absorber, rim, alloy wheels,
            wiper, wiper blade, gearbox, fuel pump, air filter, oil filter, car charger, dash cam, coolant`),
        BUILDING: list(`cement, paint, emulsion, tile, roofing, roofing sheet, iron rod, nail, screw, hammer, drill, saw, spanner, screwdriver,
            pliers, plywood, timber, pipe, pvc pipe, tap, water tank, polytank, toilet seat, sink, wash basin, door, door lock,
            padlock, lock, hinge, cable, electric cable, wire, socket, switch, circuit breaker, ladder, wheelbarrow, shovel, cutlass,
            tool, toolbox, sandpaper, glue, silicone, gravel, sand, block, louvre, paint brush, water pump`),
    },
    HOSPITALITY: {
        RESORTS: list('resort, beach resort, beach house, beach front, eco lodge, safari, chalet'),
        APARTMENTS: list('apartment, serviced apartment, flat, studio apartment, studio, short stay, penthouse, condo, self contained, two bedroom, one bedroom'),
        GUEST_HOUSES: list('guest house, guesthouse, lodge, hostel, dorm, bed and breakfast, homestay, rest house, motel, inn'),
        HOTELS: list('hotel, suite, executive suite, deluxe, deluxe room, standard room, double room, single room, twin room, king room, queen room, presidential, room'),
    },
});

// "Shoes" and "shoe", "Ntɔma" and "ntoma", "T-Shirt" and "t shirt" are one word.
const plain = (text) => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ɔ/g, 'o').replace(/ɛ/g, 'e').replace(/ŋ/g, 'n').replace(/['’]/g, '');
// Not grammar, only the same answer for both forms: dress/dresses, pastry/pastries.
const single = (word) => (word.length <= 3 ? word : word
    .replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1').replace(/([^aeiou])y$/, '$1ie'));
const wordsIn = (text) => (plain(text).match(/[\p{L}\p{N}]+/gu) || []).map(single);

// category -> Map(phrase -> { id, always }). A phrase belongs to one group.
const INDEX = new Map(Object.entries(WORDS).map(([category, groups]) => {
    const phrases = new Map();
    for (const [id, entries] of Object.entries(groups)) {
        for (const entry of entries) {
            const key = wordsIn(entry).join(' ');
            if (key && !phrases.has(key)) phrases.set(key, { id, always: entry.startsWith('!') });
        }
    }
    return [category, phrases];
}));
const LONGEST = 3;
const COMPANY = /\bwith\b|\band\b|\bfor\b|\bin\b|[&+,/(|:]| - /;

function best(phrases, words) {
    let found = null;
    for (let i = 0; i < words.length; i += 1) {
        for (let size = 1; size <= LONGEST && i + size <= words.length; size += 1) {
            const hit = phrases.get(words.slice(i, i + size).join(' '));
            const rank = hit ? (hit.always ? 10_000 : 0) + size * 100 + Math.min(i + size, 99) : 0;
            if (rank > (found?.rank || 0)) found = { ...hit, rank };
        }
    }
    return found;
}

function read(category, text) {
    const phrases = INDEX.get(category);
    if (!phrases) return null;
    const whole = best(phrases, wordsIn(text));
    if (!whole || whole.always) return whole;
    return best(phrases, wordsIn(plain(text).split(COMPANY)[0])) || whole;
}

/**
 * @param category  the thing's marketplace (BusinessCategory)
 * @param name      what the shop calls it
 * @param section   { name, taxonomy } or null
 * @param parents   Map(wide chip id -> the subcategory above it)
 * @returns { id, from: 'NAME' | 'SECTION' } or null when nothing fits
 */
function suggestSubcategory({ category, name, section = null, parents = new Map() }) {
    const byName = read(category, name);
    if (byName) return { id: byName.id, from: 'NAME' };
    const bySection = section && read(category, section.name);
    if (bySection) return { id: bySection.id, from: 'SECTION' };
    const above = section && parents.get(section.taxonomy);
    return above ? { id: above, from: 'SECTION' } : null;
}

module.exports = { suggestSubcategory, _internal: { WORDS, wordsIn, LONGEST } };
