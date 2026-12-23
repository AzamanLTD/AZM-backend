'use strict';

const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');

describe('kitchen availability input', () => {
    const findUnique = jest.fn();
    const update = jest.fn();
    const service = new RestaurantOpsService({ businessProduct: { findUnique, update } });
    it.each([undefined, null, 1, 0, 'false', 'true', {}, []].map(flag => [flag]))(
        'requires a boolean before reading or changing the product (%j)', async (is86ed) => {
            await expect(service.toggleItem86({ businessProfileId: 'store', productId: 'rice', is86ed }))
                .rejects.toThrow('specify whether it is sold out');
            expect(findUnique).not.toHaveBeenCalled();
            expect(update).not.toHaveBeenCalled();
        });
    it.each([undefined, null, 1, '  '])('requires a dish (%j)', async (productId) => {
        await expect(service.toggleItem86({ businessProfileId: 'store', productId, is86ed: false }))
            .rejects.toThrow('Choose a dish');
        expect(findUnique).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
    });
});
