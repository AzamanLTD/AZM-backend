const { updateProfile } = require('../controllers/profileController');

test.each(['123', '+233244123456', null])('Profile edits cannot set or clear a phone directly (%s)', async phoneNumber => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await updateProfile({ body: { phoneNumber }, user: { id: 1 }, app: { get: () => ({}) } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PHONE_VERIFICATION_REQUIRED' }));
});
