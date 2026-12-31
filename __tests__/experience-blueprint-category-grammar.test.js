'use strict';

const {
  CATEGORY_OPTIONS,
  blueprintForSave,
  categoryOptions,
  defaultsForCategory,
  getExperienceBlueprint,
  normalizeExperienceBlueprint,
} = require('../services/experienceBlueprintService');

describe('Experience Blueprint category grammar', () => {
  test.each([
    ['FOOD_BEVERAGE', 'CONTEXTUAL', 'DISH_DOSSIER', 'PAPER_RIP', true],
    ['RETAIL', 'AISLE_TRAVERSE', 'PRODUCT_DOSSIER', 'LIFT_INTO_TRAY', true],
    ['HOSPITALITY', 'FLOOR_TRAVERSE', 'ROOM_DOSSIER', 'MATERIAL', false],
    ['LOGISTICS', 'JOURNEY_TIMELINE', 'SEAT_DOSSIER', 'MATERIAL', false],
    ['FUEL', 'CONTEXTUAL', 'SERVICE_DOSSIER', 'MATERIAL', false],
  ])('defaults stay inside the valid %s grammar', (category, navigation, detail, commit, persistentTray) => {
    const blueprint = defaultsForCategory(category);

    expect(blueprint.navigation.mode).toBe(navigation);
    expect(blueprint.detail.presentation).toBe(detail);
    expect(blueprint.commit.style).toBe(commit);
    expect(blueprint.commit.persistentTray).toBe(persistentTray);
    expect(categoryOptions(category).navigationModes).toContain(blueprint.navigation.mode);
    expect(categoryOptions(category).detailPresentations).toContain(blueprint.detail.presentation);
    expect(categoryOptions(category).commitStyles).toContain(blueprint.commit.style);
  });

  test('normalization rejects cross-vertical navigation, detail and commit values', () => {
    const blueprint = normalizeExperienceBlueprint({
      navigation: { mode: 'FLOOR_TRAVERSE' },
      detail: { presentation: 'ROOM_DOSSIER' },
      commit: { style: 'LIFT_INTO_TRAY' },
    }, 'FOOD_BEVERAGE');

    expect(blueprint.navigation.mode).toBe('CONTEXTUAL');
    expect(blueprint.detail.presentation).toBe('DISH_DOSSIER');
    expect(blueprint.commit.style).toBe('PAPER_RIP');
  });

  test('retail keeps aisle navigation while rejecting travel-only concepts', () => {
    const blueprint = normalizeExperienceBlueprint({
      navigation: { mode: 'JOURNEY_TIMELINE' },
      detail: { presentation: 'SEAT_DOSSIER' },
      commit: { style: 'PAPER_RIP' },
    }, 'RETAIL');

    expect(blueprint.navigation.mode).toBe('AISLE_TRAVERSE');
    expect(blueprint.detail.presentation).toBe('PRODUCT_DOSSIER');
    expect(blueprint.commit.style).toBe('LIFT_INTO_TRAY');
  });

  test('hospitality cannot opt into a consumer cart commit ritual', () => {
    const blueprint = normalizeExperienceBlueprint({
      commit: { style: 'LIFT_INTO_TRAY', persistentTray: true },
      customerContext: { tableNumber: true, passenger: true },
    }, 'HOSPITALITY');

    expect(blueprint.commit.style).toBe('MATERIAL');
    expect(blueprint.commit.persistentTray).toBe(false);
    expect(blueprint.customerContext.tableNumber).toBe(false);
    expect(blueprint.customerContext.passenger).toBe(false);
  });

  test('logistics keeps passenger context and rejects restaurant-only context', () => {
    const blueprint = normalizeExperienceBlueprint({
      customerContext: { tableNumber: true, serviceMode: true, passenger: true },
    }, 'LOGISTICS');

    expect(blueprint.commit.persistentTray).toBe(false);
    expect(blueprint.customerContext.tableNumber).toBe(false);
    expect(blueprint.customerContext.serviceMode).toBe(false);
    expect(blueprint.customerContext.passenger).toBe(true);
  });

  test('station requests use the supported service preset without retail quantities', () => {
    const station = categoryOptions(' fuel ');
    expect(station).toBe(CATEGORY_OPTIONS.FUEL);
    expect(station).not.toBe(CATEGORY_OPTIONS.DEFAULT);
    expect(Object.isFrozen(station)).toBe(true);
    expect(Object.isFrozen(station.detailPresentations)).toBe(true);
    expect(defaultsForCategory(' fuel ')).toMatchObject({
      schemaVersion: 1,
      preset: 'SERVICE_JOURNEY',
      detail: { presentation: 'SERVICE_DOSSIER', showOptions: false, showQuantity: false },
    });
    const blueprint = normalizeExperienceBlueprint({
      preset: 'SHOP_FLOOR',
      navigation: { mode: 'AISLE_TRAVERSE', allowDirectJump: true },
      detail: { presentation: 'PRODUCT_DOSSIER', showQuantity: true, showOptions: true },
      customerContext: { tableNumber: true, serviceMode: true, passenger: true },
      commit: { style: 'LIFT_INTO_TRAY', persistentTray: true },
      stationId: 'another-outlet',
      amountGhs: '120.00',
    }, 'FUEL');
    expect(blueprint).toEqual(defaultsForCategory('FUEL'));
    expect(blueprint.customerContext).toEqual({
      enabled: true, tableNumber: false, serviceMode: false, passenger: false,
    });
    for (const category of ['OTHER', 'RETAIL', 'FOOD_BEVERAGE', 'HOSPITALITY', 'LOGISTICS']) {
      expect(defaultsForCategory(category).detail).toMatchObject({ showQuantity: true, showOptions: true });
    }
  });

  test.each(['station', 'services', 'finder', 'pump_board', 'pump_ticket'])(
    'a saved %s layout keeps its valid presentation and welcome without changing the source',
    (template) => {
      const presentation = {
        version: 1, template, palette: 'brand', heading: 'Tema Road',
        selection: [], media: 'square', density: 'compact', showDescription: true,
      };
      const welcome = { version: 1, template: 'signature', palette: 'logo', motion: 'settle' };
      const legacy = {
        ...defaultsForCategory('OTHER'),
        presentation, welcome, welcomePlacement: 'left',
        detail: {
          presentation: 'MORPH', showGallery: false, showSpecifications: false,
          showOptions: true, showQuantity: true,
        },
      };
      const original = JSON.stringify(legacy);
      const business = { category: 'FUEL', businessMeta: { experienceBlueprint: legacy } };
      const effective = getExperienceBlueprint(business);
      expect(effective).toEqual({
        ...legacy,
        detail: { ...legacy.detail, showOptions: false, showQuantity: false },
      });
      expect(blueprintForSave({ detail: legacy.detail }, legacy, 'FUEL')).toEqual(effective);
      expect(JSON.stringify(legacy)).toBe(original);
      expect(() => blueprintForSave({
        presentation: { ...presentation, template: 'lookbook' },
      }, legacy, 'FUEL')).toThrow(/presentation.template/);
    },
  );

  test('normalization is case-insensitive and trims category keys', () => {
    expect(defaultsForCategory(' retail ').preset).toBe(defaultsForCategory('RETAIL').preset);
    expect(categoryOptions('hospitality')).toEqual(categoryOptions('HOSPITALITY'));
  });

  test('unknown categories receive a safe service grammar', () => {
    const blueprint = normalizeExperienceBlueprint({
      navigation: { mode: 'AISLE_TRAVERSE' },
      detail: { presentation: 'PRODUCT_DOSSIER' },
      commit: { style: 'PAPER_RIP' },
      customerContext: { tableNumber: true, serviceMode: true, passenger: true },
    }, 'HEALTH_WELLNESS');

    expect(blueprint.navigation.mode).toBe('CONTEXTUAL');
    expect(blueprint.detail.presentation).toBe('SERVICE_DOSSIER');
    expect(blueprint.commit.style).toBe('MATERIAL');
    expect(blueprint.commit.persistentTray).toBe(false);
    expect(blueprint.customerContext).toEqual({
      enabled: true,
      tableNumber: false,
      serviceMode: false,
      passenger: false,
    });
  });

  test('default grammar remains immutable to callers', () => {
    expect(Object.isFrozen(CATEGORY_OPTIONS.FOOD_BEVERAGE)).toBe(true);
    expect(Object.isFrozen(CATEGORY_OPTIONS.FOOD_BEVERAGE.navigationModes)).toBe(true);
  });
});
