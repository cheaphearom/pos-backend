// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: cashier PIN sign-in on set-up tills. A manager sets a device up as a till (secret token), the PIN screen
// lists the store's people with a PIN, tap name + PIN signs in, 5 wrong PINs lock for 5 minutes, a manager resets the
// PIN, cashiers without an email, removing a till. Needs the API on :3000 with seed data. Removes what it adds.
import { randomUUID } from 'crypto';
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgrSR = await login('manager.sr@pos.local');
const cashier = await login('cashier1@pos.local');
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const sr01 = stores.find((s) => s.code === 'SR01');
const made = [];

// users: a PIN-only cashier (no email), PIN rules
const bad1 = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Nobody', role: 'CASHIER', storeIds: [pp01.id] } });
ok(bad1.s === 400, 'a cashier with no email and no PIN is refused');
const bad2 = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Manager', role: 'STORE_MANAGER', pin: '1234', storeIds: [pp01.id] } });
ok(bad2.s === 400, 'a manager without an email is refused');
const bad3 = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Short', role: 'CASHIER', pin: '12', storeIds: [pp01.id] } });
ok(bad3.s === 400, 'a PIN that is not 4 digits is refused');
const sok = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Sokha', role: 'CASHIER', pin: '4321', storeIds: [pp01.id] } });
ok(sok.s === 201 && sok.j.email === null && sok.j.hasPin === true && !('pinHash' in sok.j), 'a cashier with only a name and PIN is created (no email, PIN not shown)');
made.push(sok.j.id);
const dara = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Dara', email: `pin.dara.${Date.now()}@pos.local`, password: 'Password@123', role: 'CASHIER', pin: '1111', storeIds: [pp01.id] } });
ok(dara.s === 201 && dara.j.hasPin, 'a cashier with email, password and PIN is created');
made.push(dara.j.id);
const other = await call('POST', '/users', { token: admin, body: { fullName: 'PIN Vanna SR', role: 'CASHIER', pin: '2222', storeIds: [sr01.id] } });
made.push(other.j.id);

// setting up a till
const tillId = randomUUID();
ok((await call('POST', '/tills/setup', { token: cashier, body: { tillId, storeId: pp01.id, name: 'Counter 9' } })).s === 403, 'a cashier cannot set up a till');
ok((await call('POST', '/tills/setup', { token: mgrSR, body: { tillId, storeId: pp01.id, name: 'Counter 9' } })).s === 403, 'the SR01 manager cannot set up a till for PP01');
const su = await call('POST', '/tills/setup', { token: admin, body: { tillId, storeId: pp01.id, name: 'Counter 9' } });
ok(su.s === 201 && su.j.token?.length >= 40 && su.j.store.code === 'PP01' && su.j.till.name === 'Counter 9', 'a manager sets the device up as till "Counter 9" for PP01 and gets its token');
const token = su.j.token;
const list = await call('GET', `/tills/setup?storeId=${pp01.id}`, { token: admin });
ok(list.j.some((t) => t.id === tillId && t.name === 'Counter 9' && t.setUpByName), 'the Tills list shows it');

// PIN screen
ok((await call('POST', '/auth/till', { body: { tillToken: 'x'.repeat(40) } })).s === 401, 'a wrong till token gets no PIN screen');
const info = await call('POST', '/auth/till', { body: { tillToken: token } });
ok(info.s === 200 && info.j.store.code === 'PP01', 'the PIN screen gets its store');
ok(info.j.people.some((p) => p.id === sok.j.id) && info.j.people.some((p) => p.id === dara.j.id), 'it lists PP01 people with a PIN');
ok(!info.j.people.some((p) => p.id === other.j.id), 'it does not list people of another store');
ok(info.j.people.every((p) => !('pinHash' in p) && !('email' in p)), 'it shows names only, no PINs or emails');

// PIN sign-in
const wrongStore = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: other.j.id, pin: '2222' } });
ok(wrongStore.s === 401, 'someone from another store cannot sign in on this till');
const good = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: sok.j.id, pin: '4321' } });
ok(good.s === 200 && good.j.accessToken && good.j.refreshToken && good.j.storeId === pp01.id, 'tap name + right PIN signs in, for the till store');
const me = await call('GET', '/auth/me', { token: good.j.accessToken });
ok(me.j.fullName === 'PIN Sokha' && me.j.role === 'CASHIER' && me.j.hasPin === true, 'the session is that cashier');
const tl = (await call('GET', `/tills/setup?storeId=${pp01.id}`, { token: admin })).j.find((t) => t.id === tillId);
ok(tl.lastUserName === 'PIN Sokha', 'the till shows who signed in last');

// wrong PINs: 5 lock for 5 minutes
let r;
for (let i = 1; i <= 4; i++) r = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: dara.j.id, pin: '9999' } });
ok(r.s === 401 && /1 try left/.test(r.j.message), `4 wrong PINs: "${r.j.message}"`);
r = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: dara.j.id, pin: '9999' } });
ok(r.s === 401 && /locked/.test(r.j.message), '5th wrong PIN locks it');
r = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: dara.j.id, pin: '1111' } });
ok(r.s === 401 && /try again in 5 minutes/.test(r.j.message), 'while locked, even the right PIN is refused');
ok((await call('POST', '/auth/till', { body: { tillToken: token } })).j.people.find((p) => p.id === dara.j.id).locked === true, 'the PIN screen shows the person locked');
ok((await call('GET', `/users/${dara.j.id}`, { token: admin })).j.pinLocked === true, 'the Users page shows the PIN locked');
const reset = await call('PATCH', `/users/${dara.j.id}`, { token: admin, body: { pin: '5555' } });
ok(reset.s === 200 && reset.j.pinLocked === false, 'a manager resets the PIN (unlocks it)');
r = await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: dara.j.id, pin: '5555' } });
ok(r.s === 200, 'the new PIN works');
// email + password still work for that cashier
ok(!!(await call('POST', '/auth/login', { body: { email: dara.j.email, password: 'Password@123' } })).j.accessToken, 'a cashier with an email can still sign in with email + password');

// change own PIN
const dt = r.j.accessToken;
ok((await call('POST', '/auth/change-pin', { token: dt, body: { currentPin: '0000', newPin: '6666' } })).s === 400, 'changing your PIN needs the current one');
ok((await call('POST', '/auth/change-pin', { token: dt, body: { currentPin: '5555', newPin: '6666' } })).s === 204, 'a cashier changes their own PIN');
ok((await call('POST', '/auth/pin-login', { body: { tillToken: token, userId: dara.j.id, pin: '6666' } })).s === 200, 'the changed PIN works');

// removing a PIN: a cashier without email must keep one
ok((await call('PATCH', `/users/${sok.j.id}`, { token: admin, body: { pin: '' } })).s === 400, 'a cashier without an email cannot lose their PIN');
const rm = await call('PATCH', `/users/${dara.j.id}`, { token: admin, body: { pin: '' } });
ok(rm.s === 200 && rm.j.hasPin === false, 'a cashier with an email can have the PIN removed');
ok(!(await call('POST', '/auth/till', { body: { tillToken: token } })).j.people.some((p) => p.id === dara.j.id), 'without a PIN they leave the PIN screen');

// setting up again gives a new token; removing the till
const su2 = await call('POST', '/tills/setup', { token: admin, body: { tillId, storeId: pp01.id, name: 'Counter 9b' } });
ok((await call('POST', '/auth/till', { body: { tillToken: token } })).s === 401, 'setting the device up again stops the old token');
ok((await call('POST', `/tills/${tillId}/remove`, { token: mgrSR })).s === 403, 'the SR01 manager cannot remove a PP01 till');
ok((await call('POST', `/tills/${tillId}/remove`, { token: admin })).s === 200, 'a manager removes the till');
ok((await call('POST', '/auth/till', { body: { tillToken: su2.j.token } })).s === 401, 'a removed till gets no PIN screen');
ok((await call('POST', '/auth/pin-login', { body: { tillToken: su2.j.token, userId: sok.j.id, pin: '4321' } })).s === 401, 'and nobody can sign in there');
ok(!(await call('GET', `/tills/setup?storeId=${pp01.id}`, { token: admin })).j.some((t) => t.id === tillId), 'it leaves the Tills list');

// clean up
for (const id of made) await call('PATCH', `/users/${id}`, { token: admin, body: { isActive: false } });
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
