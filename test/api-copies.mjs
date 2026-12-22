// Removes what it adds. Two copies of the API side by side (like API_EXTRA_COPIES): they must share rate limits, print wake-ups and
// the promotions cache through Redis.  Run: API_A=http://localhost:3000/api/v1 API_B=http://localhost:3001/api/v1 node test/api-copies.mjs
const A = process.env.API_A ?? 'http://localhost:3000/api/v1';
const B = process.env.API_B ?? 'http://localhost:3001/api/v1';
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
async function call(base, method, path, { token, key, body } = {}) {
  const auth = token ? `Bearer ${token}` : key ? `Bearer ${key}` : undefined;
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: auth }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const admin = (await call(A, 'POST', '/auth/login', { body: { email: 'admin@pos.local', password: 'Password@123' } })).j.accessToken;
ok(!!admin, 'signed in on copy A');
ok((await call(B, 'GET', '/stores', { token: admin })).s === 200, 'the same sign-in works on copy B');
const pp01 = (await call(A, 'GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');

// 1. Print: the app waits on copy B, the job is added on copy A -> B wakes at once (not after the full wait)
const pc = await call(A, 'POST', '/printers/pair-code', { token: admin, body: { storeId: pp01.id } });
const key = (await call(A, 'POST', '/print-agent/pair', { body: { code: pc.j.code, name: 'COPIES-TEST' } })).j.key;
ok(!!key, 'print app paired');
const pr = (await call(A, 'POST', '/printers', { token: admin, body: { storeId: pp01.id, name: 'CP Receipt', host: '192.168.77.30' } })).j;
await call(B, 'GET', '/print-agent/jobs?wait=1', { key }); // take anything already waiting
const t0 = Date.now();
const waiting = call(B, 'GET', '/print-agent/jobs?wait=20', { key });
await new Promise((r) => setTimeout(r, 1000));
await call(A, 'POST', `/printers/${pr.id}/test`, { token: admin });
const got = await waiting;
const ms = Date.now() - t0;
ok(got.s === 200 && got.j.length >= 1, `copy B handed the job to the waiting app (${got.j.length} job)`);
ok(ms < 5000, `copy B woke up when copy A added the job (${ms} ms, the wait was 20 s)`);
for (const j of got.j) await call(B, 'POST', `/print-agent/jobs/${j.id}/result`, { key, body: { ok: true } });
await call(A, 'DELETE', `/printers/${pr.id}`, { token: admin });
const agent = (await call(A, 'GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j.find((x) => x.name === 'COPIES-TEST');
if (agent) await call(A, 'DELETE', `/printers/agents/${agent.id}`, { token: admin });

// 2. Promotions: copy B caches the store's promotions; a change on copy A must show on B at once (not after 30 s)
const active = async (base) => (await call(base, 'GET', `/promotions/active?storeId=${pp01.id}`, { token: admin })).j.promotions.map((x) => x.id);
await active(B); // copy B now has the store's promotions cached
const promo = (await call(A, 'POST', '/promotions', { token: admin, body: { name: `Copies test ${Date.now()}`, type: 'PERCENT_OFF', value: 40, allProducts: true, storeIds: [pp01.id] } })).j;
await new Promise((r) => setTimeout(r, 300));
ok((await active(B)).includes(promo.id), 'copy B shows the promotion copy A just added (no 30 s wait)');
await call(A, 'DELETE', `/promotions/${promo.id}`, { token: admin });
await new Promise((r) => setTimeout(r, 300));
ok(!(await active(B)).includes(promo.id), 'copy B drops the promotion as soon as copy A deletes it');

// 3. Rate limit: one count for both copies. Login allows 10 a minute per caller: 6 on A + 6 on B -> the last ones refused
const codes = [];
for (let i = 0; i < 12; i++) codes.push((await call(i % 2 ? B : A, 'POST', '/auth/login', { body: { email: 'nobody@pos.local', password: 'wrong' } })).s);
ok(codes.filter((c) => c === 429).length >= 1, `the login limit is shared by both copies (${codes.join(' ')})`);

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
