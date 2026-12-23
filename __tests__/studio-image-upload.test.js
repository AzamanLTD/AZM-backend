'use strict';
jest.mock('uuid', () => ({v4: () => 'abcdef12-0000-0000-0000-000000000000'}));
jest.mock('../middleware/authMiddleware', () => ({protect(req, res, next) {
    req.businessProfileId = 'shop-a';
    next();
}}));
jest.mock('../middleware/banGuardMiddleware', () => ({protectActive: (req,res,next) => next()}));
jest.mock('../middleware/requirePermission', () => ({requirePermission: () => (req,res,next) => next()}));
jest.mock('../services/cloudinaryService', () => ({
    IS_CONFIGURED: true,
    uploadToCloudinary: jest.fn(async (file, folder, options) => ({
        url: 'https://res.cloudinary.com/test/image/upload/v1/' + options.folder + '/' + options.public_id + '.webp'
    })),
}));
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const {uploadToCloudinary} = require('../services/cloudinaryService');
const app = express();
app.use('/api/storefront',require('../routes/storefrontRoutes'));
const post = buffer => request(app).post('/api/storefront/me/media')
    .field('purpose','studio').field('businessProfileId','shop-b')
    .attach('file',buffer,'graphic.png');

test('Studio decodes artwork, bounds dimensions and strips metadata before storage',async () => {
    const png = await sharp({create:{width:2800,height:1400,channels:4,background:'#11779988'}})
        .withMetadata().png().toBuffer();
    const result = await post(png).expect(200);
    expect(result.body.data.url).toContain('/azaman/storefronts/shop-a/');
    const [file,folder,options] = uploadToCloudinary.mock.calls[0];
    expect(options).toMatchObject({overwrite:false,resource_type:'image',format:'webp'});
    expect(folder).toBe('storefronts');
    const meta=await sharp(file.buffer).metadata();
    expect(meta).toMatchObject({width:2048,height:1024,format:'webp',hasAlpha:true});
    expect(meta.exif).toBeUndefined();
});

test('a PNG filename cannot turn markup into a Studio image',async () => {
    uploadToCloudinary.mockClear();
    await post(Buffer.from('<svg width="10" height="10"></svg>')).expect(400);
    await post(Buffer.from('invalid')).expect(400);
    expect(uploadToCloudinary).not.toHaveBeenCalled();
});
