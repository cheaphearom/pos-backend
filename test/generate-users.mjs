// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: one-click user generation. Each chosen store gets a new store manager and two new cashiers, with the
// passwords the admin typed; every click adds new numbered accounts. Needs the API on :3000 with seed data.
// Uses a fresh email domain each run, so it can run again; the accounts it makes stay in the test database.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email, password = 'Password@123') => (await call('POST', '/auth/login', { body: { email, password } }));
const admin = (await login('admin@pos.local')).j.accessToken;
const mgr = (await login('manager.pp@pos.local')).j.accessToken;
const cashier = (await login('cashier1@pos.local')).j.accessToken;
const stores = (await call('GET', '/stores', { token: admin })).j;
const active = stores.filter((s) => s.isActive !== false);
const [pp01, sr01] = ['PP01', 'SR01'].map((c) => stores.find((s) => s.code === c));
const domain = `gen${Date.now().toString().slice(-7)}.test`;
const MP = 'Manager@2026', CP = 'Cashier@2026';
const gen = (token, body) => call('POST', '/users/generate', { token, body: { managerPassword: MP, cashierPassword: CP, emailDomain: domain, ...body } });

ok((await gen(mgr, {})).s === 403, 'a store manager cannot generate users');
ok((await gen(cashier, {})).s === 403, 'a cashier cannot generate users');
ok((await gen(admin, { managerPassword: 'short' })).s === 400, 'a password under 8 characters is refused');
ok((await gen(admin, { cashierPassword: MP })).s === 400, 'the same password for managers and cashiers is refused');
ok((await gen(admin, { emailDomain: 'not a domain' })).s === 400, 'a bad email domain is refused');

// two stores
const a = await gen(admin, { storeIds: [pp01.id, sr01.id] });
ok(a.s === 201 && a.j.stores === 2 && a.j.users.length === 6, `2 stores → 6 users (${a.j.users?.length})`);
const emails = a.j.users.map((u) => u.email).sort().join(',');
const want = ['pp01', 'sr01'].flatMap((c) => [`${c}.cashier1`, `${c}.cashier2`, `${c}.manager1`]).map((e) => `${e}@${domain}`).sort().join(',');
ok(emails === want, 'emails: <store>.manager1, <store>.cashier1, <store>.cashier2');
ok(a.j.users.filter((u) => u.role === 'STORE_MANAGER').length === 2 && a.j.users.filter((u) => u.role === 'CASHIER').length === 4, 'per store: 1 store manager + 2 cashiers');
ok(a.j.users.find((u) => u.email.startsWith('pp01.manager1'))?.fullName === 'PP01 Manager 1', 'full name "PP01 Manager 1"');
ok(!JSON.stringify(a.j).includes(MP) && !JSON.stringify(a.j).includes('passwordHash'), 'the answer holds no password or hash');

// logins with the typed passwords, store access
const m1 = await login(`pp01.manager1@${domain}`, MP);
ok(m1.s === 200 || m1.s === 201, 'the new manager logs in with the manager password');
ok((await login(`pp01.manager1@${domain}`, CP)).s === 401, 'the cashier password does not open a manager account');
const c1 = await login(`sr01.cashier2@${domain}`, CP);
ok(c1.s === 200 || c1.s === 201, 'the new cashier logs in with the cashier password');
const codes = (await call('GET', '/stores', { token: c1.j.accessToken })).j.map((s) => s.code).join(',');
ok(codes === 'SR01', `sr01.cashier2 opens SR01 only (${codes})`);

// again: new numbers, old accounts untouched
const b = await gen(admin, { storeIds: [pp01.id] });
ok(b.s === 201 && b.j.users.map((u) => u.email.split('@')[0]).sort().join(',') === 'pp01.cashier3,pp01.cashier4,pp01.manager2', 'second click: pp01.manager2, cashier3, cashier4');
ok((await login(`pp01.manager1@${domain}`, MP)).s !== 401, 'the first manager still logs in');

// no store list = every active store
const c = await gen(admin, {});
ok(c.s === 201 && c.j.stores === active.length && c.j.users.length === active.length * 3, `no store list → every active store (${c.j.stores}/${active.length}), 3 users each`);
const list = (await call('GET', `/users?search=${domain}&limit=100`, { token: admin })).j;
ok(list.meta.total === 6 + 3 + active.length * 3, `users list finds all ${list.meta.total} generated accounts`);

// default domain = the admin's own
const d = await call('POST', '/users/generate', { token: admin, body: { managerPassword: MP, cashierPassword: CP, storeIds: [sr01.id] } });
ok(d.s === 201 && d.j.domain === 'pos.local' && d.j.users.every((u) => u.email.endsWith('@pos.local')), `no domain → the admin's own (${d.j.domain})`);

const audit = (await call('GET', '/audit?limit=20', { token: admin })).j;
const rows = audit.data ?? audit.items ?? audit;
ok(Array.isArray(rows) && rows.some((r) => r.action === 'USERS_GENERATED'), 'audit log has USERS_GENERATED');

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
