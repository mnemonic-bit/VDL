const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const tick = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const user = (id = 2, extra = {}) => ({ id, username: `user${id}`, name: `User ${id}`, roles: ['normal'], suspended: false, revision: '0', ...extra });
function harness(extra = {}) {
    const context = vm.createContext({ Uint8Array });
    for (const name of ['tag-identity', 'client-state', 'mutations', 'user-administration']) vm.runInContext(fs.readFileSync(path.join(__dirname, `../static/${name}.js`), 'utf8'), context);
    const requests = [], events = [], snapshots = [], completions = [], unavailable = [], timers = new Map();
    let serial = 0, clock = 1800000000000, authLosses = 0, controller;
    controller = context.VDL.createUserAdministration({
        now: () => clock, random: () => (++serial).toString(16).padStart(32, '0'),
        setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, delay }); return id; }, clearTimeout(id) { timers.delete(id); },
        transport(request) { return new Promise((resolve, reject) => requests.push({ ...request, resolve, reject })); },
        onChange() { if (controller) snapshots.push(controller.snapshot()); }, onEvent: event => events.push(event),
        onComplete: value => completions.push(value), onTargetUnavailable: id => unavailable.push(id), onAuthLoss() { authLosses++; }, ...extra,
    });
    const capabilities = { mutation_protocol: 1, user_administration: 1, tag_identity_version: context.VDL.tagIdentity.version,
        actions: ['user.create', 'user.update', 'user.suspend', 'user.remove'] };
    controller.setCapabilities(capabilities);
    const list = (users = [user(), user(3)]) => controller.acceptList(controller.beginList(), { users: users.some(user => user.id === 1) ? users : [user(1, { roles: ['admin'] }), ...users], current_user_id: 1, roles: ['admin', 'normal'] });
    list();
    const row = (id = 2) => controller.snapshot().users.find(value => value.id === id);
    const reply = (request, value = user(2, { revision: '1', name: 'Changed' }), outcome = 'committed', status = 200) => ({ status, body: {
        user: value, mutation: { id: request.body?.client_mutation_id || decodeURIComponent(request.url.split('/').pop()), domain: 'user-administration', revision: value?.revision || '0', outcome },
    } });
    return { context, controller, requests, events, snapshots, completions, unavailable, timers, capabilities, list, row, reply, authLosses: () => authLosses, advance: ms => { clock += ms; } };
}
async function unknown(h, kind = 'user.update', id = 2, value = { name: 'Changed' }) {
    h.controller.submit(kind, id, value); await tick();
    const original = h.requests.at(-1); original.reject(new Error('lost')); await tick();
    h.requests.at(-1).resolve({ status: 404, body: { error: 'Mutation unavailable', final: false } }); await tick();
    return original;
}
test('pending feedback is synchronous, authoritative roles remain unchanged, and duplicate writes are blocked per user', async () => {
    const h = harness();
    assert.equal(h.controller.submit('user.update', 2, { role: 'admin' }).accepted, true);
    assert.equal(h.row().intent.status, 'sending');
    assert.deepEqual(Array.from(h.row().roles), ['normal']);
    assert.equal(h.controller.submit('user.suspend', 2, { suspended: true }).reason, 'unresolved');
    assert.equal(h.controller.submit('user.update', 3, { name: 'Other' }).accepted, true);
    await tick(); assert.equal(h.requests.length, 2);
    assert.equal(h.requests[0].body.expected_revision, '0');
});
test('canonical success confirms without SSE or collection reads', async () => {
    const h = harness(); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.requests[0].resolve(h.reply(h.requests[0])); await tick();
    assert.equal(h.row().name, 'Changed'); assert.equal(h.row().intent, null); assert.equal(h.requests.length, 1);
    assert.equal(h.controller.metrics().acknowledgements, 1);
});
test('a pre-write list cannot roll back canonical success', async () => {
    const h = harness(); const read = h.controller.beginList();
    h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.requests[0].resolve(h.reply(h.requests[0])); await tick();
    assert.equal(h.controller.acceptList(read, { users: [user()], current_user_id: 1, roles: [] }), false);
    h.list([user()]); assert.equal(h.row().name, 'Changed');
});
test('a newer authorized list survives an older successful acknowledgement', async () => {
    const h = harness(); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.list([user(2, { name: 'Newer', revision: '2' })]);
    h.requests[0].resolve(h.reply(h.requests[0])); await tick();
    assert.equal(h.row().name, 'Newer'); assert.equal(h.row().revision, '2'); assert.equal(h.row().intent, null);
});
test('creation keeps password outside public snapshots, pending records, events and diagnostics', async () => {
    const h = harness(); h.controller.submit('user.create', null, { username: 'new', name: 'New', role: 'normal', password: 'secret-password' });
    assert.equal(h.controller.snapshot().creation.status, 'sending'); await tick();
    assert.equal(h.requests[0].body.password, 'secret-password');
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.metrics()]).includes('secret-password'));
    h.requests[0].resolve(h.reply(h.requests[0], user(4, { username: 'new', name: 'New', revision: '1' }))); await tick();
    assert.equal(h.row(4).username, 'new'); assert.equal(h.controller.snapshot().creation, null);
    assert.equal(h.completions[0].password, 'secret-password');
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.metrics()]).includes('secret-password'));
});
test('lost-response creation recovery reuses the original secret and immutable mutation identity', async () => {
    const h = harness(); const original = await unknown(h, 'user.create', null, { username: 'new', name: 'New', role: 'normal', password: 'initial-password' });
    assert.equal(h.controller.resolve('new'), false);
    const work = h.controller.recover('new', true); await tick();
    h.requests.at(-1).resolve({ status: 404, body: { error: 'Mutation unavailable', final: false } }); await work; await tick();
    const replay = h.requests.at(-1);
    assert.equal(replay.method, 'POST'); assert.equal(JSON.stringify(replay.body), JSON.stringify(original.body));
    replay.resolve(h.reply(replay, user(4, { revision: '1' }))); await tick();
    assert.equal(h.controller.snapshot().creation, null); assert.equal(h.completions.length, 1);
});
test('a missing receipt cannot release a destructive request or allow a replacement', async () => {
    const h = harness(); await unknown(h, 'user.remove', 2, {});
    assert.equal(h.row().intent.status, 'unconfirmed'); assert.equal(h.controller.resolve(2), false);
    assert.equal(h.controller.submit('user.remove', 2, {}).accepted, false);
    assert.equal(h.requests.filter(request => request.method === 'DELETE').length, 1);
});
test('receipt lookup confirms a lost removal exactly once and fences stale lists', async () => {
    const h = harness(); h.controller.submit('user.remove', 2, {}); await tick();
    h.requests[0].reject(new Error('lost')); await tick();
    h.requests.at(-1).resolve(h.reply(h.requests.at(-1), { id: 2, revision: '1', removed: true })); await tick();
    h.list([user()]); assert.equal(h.row(), undefined); assert.equal(h.completions.length, 1);
    assert.equal(h.requests.filter(request => request.method === 'DELETE').length, 1);
});
test('pending removal retains its row through an absent collection result', async () => {
    const h = harness(); h.controller.submit('user.remove', 2, {}); h.list([]);
    assert.equal(h.row().intent.kind, 'user.remove');
});
test('definite rejection discards secret request material and retains only non-secret failure state', async () => {
    const h = harness(); h.controller.submit('user.create', null, { username: 'new', name: 'New', role: 'normal', password: 'rejected-secret' }); await tick();
    h.requests[0].resolve({ ...h.reply(h.requests[0], null, 'rejected', 400), body: { ...h.reply(h.requests[0], null, 'rejected', 400).body, error: 'Username already exists', field_errors: { username: 'Choose another login' } } }); await tick();
    assert.equal(h.controller.snapshot().creation.status, 'rejected');
    assert.match(h.controller.snapshot().creation.message, /Username already exists/);
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.metrics()]).includes('rejected-secret'));
    assert.equal(h.controller.resolve('new'), true);
});
for (const changed of ['id', 'domain', 'revision', 'target', 'secret']) test(`malformed ${changed} success remains unconfirmed`, async () => {
    const h = harness(); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick(); const reply = h.reply(h.requests[0]);
    if (changed === 'id') reply.body.mutation.id = 'different';
    if (changed === 'domain') reply.body.mutation.domain = 'different';
    if (changed === 'revision') reply.body.user.revision = 'bad';
    if (changed === 'target') reply.body.user.id = 3;
    if (changed === 'secret') { reply.body.user.password_hash = 'secret'; reply.body.user.revision = 'bad'; }
    h.requests[0].resolve(reply); await tick();
    assert.equal(h.row().intent.status, 'unconfirmed'); assert.equal(h.row().name, 'User 2');
});
test('conflicts require deliberate review and preserve newer canonical account state', async () => {
    const h = harness(); h.controller.submit('user.update', 2, { role: 'admin' }); await tick();
    h.requests[0].resolve(h.reply(h.requests[0], user(2, { name: 'Remote', revision: '2' }), 'conflicted', 409)); await tick();
    assert.equal(h.row().name, 'Remote'); assert.equal(h.row().intent.status, 'conflicted');
    assert.equal(h.controller.submit('user.update', 2, { role: 'admin' }).accepted, false);
    assert.equal(h.controller.resolve(2), true);
});
for (const status of [401, 403]) test(`${status} resets private rows and ignores old response callbacks`, async () => {
    const h = harness(); const token = h.controller.beginList(); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.requests[0].resolve({ status, body: { error: 'Access denied' } }); await tick();
    assert.equal(h.controller.snapshot().users.length, 0); assert.equal(h.controller.pendingCount(), 0); assert.equal(h.authLosses(), 1);
    assert.equal(h.controller.acceptList(token, { users: [user()] }), false);
});
test('auth reset fences late acknowledgements and does not deliver a generated password', async () => {
    const h = harness(); h.controller.submit('user.create', null, { username: 'new', name: 'New', role: 'normal', password: 'gone-secret' }); await tick();
    const request = h.requests[0]; h.controller.reset(); request.resolve(h.reply(request, user(4, { revision: '1' }))); await tick();
    assert.equal(h.completions.length, 0); assert.equal(h.controller.snapshot().users.length, 0);
});
test('self-demotion fences administration before callbacks', async () => {
    const h = harness(); h.list([user(1, { roles: ['admin'] })]); h.controller.submit('user.update', 1, { role: 'normal' }); await tick();
    h.requests[0].resolve(h.reply(h.requests[0], user(1, { revision: '1' }))); await tick();
    assert.equal(h.controller.snapshot().users.length, 0); assert.equal(h.authLosses(), 1); assert.equal(h.completions.length, 0);
});
test('page admission limit applies before network for adopted and legacy requests', async () => {
    const h = harness({ additionalPendingCount: () => 128 });
    assert.equal(h.controller.submit('user.remove', 2).reason, 'limit'); await tick(); assert.equal(h.requests.length, 0);
    h.controller.setCapabilities(null); assert.equal(h.controller.submit('user.remove', 2).reason, 'limit');
});
test('delay and timeout explain uncertainty without automatically replaying writes', async () => {
    const h = harness(); h.controller.submit('user.suspend', 2, { suspended: true }); await tick();
    [...h.timers.values()].find(timer => timer.delay === 5000).fn(); assert.equal(h.row().intent.delayed, true);
    [...h.timers.values()].find(timer => timer.delay === 30000).fn(); await tick();
    assert.equal(h.row().intent.status, 'unconfirmed'); assert.equal(h.row().suspended, false);
    assert.equal(h.requests.filter(request => request.method === 'PATCH').length, 1);
});

test('older servers retain pending presentation without enabling receipt replay', async () => {
    const h = harness(); h.controller.setCapabilities(null);
    assert.equal(h.controller.submit('user.update', 2, { name: 'Legacy' }).accepted, true);
    assert.equal(h.row().intent.status, 'sending'); await tick();
    assert.equal(h.requests[0].body.client_mutation_id, undefined);
    h.requests[0].resolve({ status: 200, body: user(2, { name: 'Legacy' }) }); await tick();
    assert.equal(h.row().name, 'Legacy'); assert.equal(h.row().intent, null);
});
test('older servers never replay unknown creation or expose its password in recovery state', async () => {
    const h = harness(); h.controller.setCapabilities(null);
    h.controller.submit('user.create', null, { username: 'new', name: 'New', role: 'normal', password: 'legacy-secret' }); await tick();
    h.requests[0].reject(new Error('lost')); await tick();
    assert.equal(h.controller.snapshot().creation.status, 'unconfirmed');
    assert.equal(await h.controller.recover('new', true), false);
    assert.equal(h.controller.resolve('new'), false); assert.equal(h.requests.length, 1);
    assert.ok(!JSON.stringify([h.snapshots, h.events]).includes('legacy-secret'));
});
test('authorized list account changes clear private state before adoption', () => {
    const h = harness();
    assert.equal(h.controller.acceptList(h.controller.beginList(), { users: [user(4, { roles: ['admin'] })], current_user_id: 4, roles: ['admin'] }), false);
    assert.equal(h.controller.snapshot().users.length, 0); assert.equal(h.authLosses(), 1);
});

test('settled creation releases its temporary identity for a separate later account', async () => {
    const h = harness();
    for (const id of [4, 5]) {
        assert.equal(h.controller.submit('user.create', null, { username: `new${id}`, name: 'New', role: 'normal', password: `password${id}` }).accepted, true);
        await tick(); const request = h.requests.at(-1); assert.equal(request.body.expected_revision, '0');
        request.resolve(h.reply(request, user(id, { revision: '1' }))); await tick();
        assert.ok(h.row(id)); assert.equal(h.controller.snapshot().creation, null);
    }
    assert.equal(h.completions.length, 2);
});
test('known target deletion fences its row and pending writes', async () => {
    const h = harness(); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.requests[0].resolve({ status: 404, body: { error: 'Unknown user' } }); await tick();
    assert.equal(h.row(), undefined); assert.equal(h.controller.pendingCount(), 0);
    h.list([user()]); assert.equal(h.row(), undefined);
});

test('older-server removal confirms the existing 200 identity response', async () => {
    const h = harness(); h.controller.setCapabilities(null);
    h.controller.submit('user.remove', 2, {}); await tick();
    h.requests[0].resolve({ status: 200, body: { id: 2, message: 'User removed' } }); await tick();
    assert.equal(h.row(), undefined); assert.equal(h.controller.pendingCount(), 0);
});

for (const kind of ['user.update', 'user.create']) test(`${kind} expired absent receipt checks authorized existing users API before resolution`, async () => {
    const h = harness(); const creating = kind === 'user.create';
    await unknown(h, kind, creating ? null : 2, creating ? { username: 'new', name: 'New', role: 'normal', password: 'expired-secret' } : { name: 'Changed' });
    h.advance(86400001); const work = h.controller.recover(creating ? 'new' : 2, true); await tick();
    h.requests.at(-1).resolve({ status: 404, body: { error: 'Mutation unavailable', final: true } }); await tick();
    assert.equal(h.requests.at(-1).url, '/api/users'); assert.equal(h.requests.at(-1).method, 'GET');
    h.requests.at(-1).resolve({ status: 200, body: { users: [user(1, { roles: ['admin'] }), user()], current_user_id: 1 } }); await work;
    const intent = creating ? h.controller.snapshot().creation : h.row().intent;
    assert.equal(intent.status, 'unconfirmed'); assert.equal(intent.canResolve, true); assert.equal(intent.replayExpired, true);
    assert.equal(h.controller.resolve(creating ? 'new' : 2), true);
});

test('capability arrival adopts an already loaded canonical user list before edits', async () => {
    const h = harness(); h.controller.reset(); h.controller.setCapabilities(null); h.list();
    h.controller.setCapabilities(h.capabilities);
    assert.equal(h.controller.submit('user.update', 2, { name: 'After bootstrap' }).accepted, true);
    await tick(); assert.equal(h.requests[0].body.expected_revision, '0');
});

test('truthy non-boolean tombstone markers cannot confirm removal', async () => {
    const h = harness(); h.controller.submit('user.remove', 2, {}); await tick();
    h.requests[0].resolve(h.reply(h.requests[0], { id: 2, revision: '1', removed: 'false' })); await tick();
    assert.equal(h.row().intent.status, 'unconfirmed'); assert.equal(h.row().username, 'user2');
});

test('older-server known target deletion releases retained local state without replay', async () => {
    const h = harness(); h.controller.setCapabilities(null); h.controller.submit('user.update', 2, { name: 'Changed' }); await tick();
    h.requests[0].resolve({ status: 404, body: { error: 'Unknown user' } }); await tick();
    assert.equal(h.row(), undefined); assert.equal(h.controller.pendingCount(), 0); assert.equal(h.requests.length, 1);
});

test('the complete authorized users list clears an editor only for a removed target', () => {
    const h = harness(); h.list([user(3)]);
    assert.equal(h.row(), undefined); assert.deepEqual(h.unavailable, [2]); assert.ok(h.row(3));
});

test('password-only updates recover the identical private attempt once without exposing the secret', async () => {
    const h = harness();
    const secret = 'replacement-password-only-secret';
    const original = await unknown(h, 'user.update', 2, { password: secret });
    assert.equal(original.body.password, secret);
    assert.equal(original.body.expected_revision, '0');
    assert.deepEqual(Object.keys(original.body).sort(), ['client_mutation_id', 'expected_revision', 'password']);
    assert.equal(h.row().intent.status, 'unconfirmed');
    assert.deepEqual(Object.keys(h.row().intent.value), []);
    assert.equal(h.controller.submit('user.update', 2, { password: 'different-password' }).accepted, false);
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.snapshot(), h.controller.metrics()]).includes(secret));

    const recovering = h.controller.recover(2, true);
    await tick();
    const receipt = h.requests.at(-1);
    assert.equal(receipt.method, 'GET');
    receipt.resolve({ status: 404, body: { error: 'Mutation unavailable', final: false } });
    await recovering;
    await tick();
    const replay = h.requests.at(-1);
    assert.equal(replay.method, 'PATCH');
    assert.equal(replay.url, original.url);
    assert.equal(JSON.stringify(replay.body), JSON.stringify(original.body));
    assert.equal(replay.body.client_mutation_id, original.body.client_mutation_id);
    assert.equal(replay.body.expected_revision, original.body.expected_revision);
    assert.equal(replay.body.password, secret);
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.snapshot(), h.controller.metrics()]).includes(secret));

    replay.resolve(h.reply(replay, user(2, { revision: '1' })));
    await tick();
    assert.equal(h.row().intent, null);
    assert.equal(h.controller.pendingCount(), 0);
    assert.equal(h.controller.metrics().acknowledgements, 1);
    assert.equal(h.events.filter(event => event.outcome === 'confirmed').length, 1);
    assert.equal(h.completions.length, 1);
    assert.equal(await h.controller.recover(2, true), false);
    assert.equal(h.requests.filter(request => request.method === 'PATCH').length, 2);
    assert.ok(!JSON.stringify([h.snapshots, h.events, h.controller.snapshot(), h.controller.metrics()]).includes(secret));
});
