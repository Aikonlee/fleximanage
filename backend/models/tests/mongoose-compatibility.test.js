/** @jest-environment node */
const { pbkdf2Sync } = require('node:crypto');
const Users = require('../users');
const { Rules } = require('../appIdentifications');

test('app rules require an IP or ports during asynchronous validation', async () => {
  await expect(new Rules({}).validate()).rejects.toThrow('Either ip or ports');
  await expect(new Rules({ ports: '443' }).validate()).resolves.toBeUndefined();
});

test('existing password hashes authenticate and run the user save hook', async () => {
  const salt = 'a'.repeat(64);
  const hash = pbkdf2Sync('existing password', salt, 25000, 512, 'sha256').toString('hex');
  const user = new Users({
    username: 'user@example.com', email: 'user@example.com', name: 'Test',
    lastName: 'User', jobTitle: 'Engineer', last: new Date(0), salt, hash
  });
  const insert = jest.spyOn(Users.collection, 'insertOne').mockResolvedValue({ insertedId: user._id });
  try {
    const result = await user.authenticate('existing password');
    expect(result.user).toBe(user);
    expect(insert).toHaveBeenCalledTimes(1);
  } finally {
    insert.mockRestore();
  }
});
