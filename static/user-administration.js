(function (root) {
    'use strict';
    const VDL = root.VDL = root.VDL || {};
    const fields = ['id', 'username', 'name', 'roles', 'suspended', 'revision'];
    const publicUser = value => value?.removed === true ? { id: value.id, revision: value.revision, removed: true }
        : value && Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
    function createUserAdministration(options) {
        const state = VDL.createClientState();
        const operations = new Map(), rows = new Map(), removed = new Set(), absent = new Set(), checking = new Set();
        let capabilities = null, epoch = 0, sequence = 0, currentUserId = null, roles = [], message = '';
        const metrics = { submissions: 0, acknowledgements: 0, rejectedOutcomes: 0, unconfirmedOutcomes: 0,
            conflicts: 0, reconciliationReads: 0, latestLocalFeedbackMs: 0, latestAcknowledgementMs: 0 };
        const now = options.now || (() => Date.now());
        const later = options.setTimeout || ((fn, delay) => root.setTimeout(fn, delay));
        const cancel = options.clearTimeout || (id => root.clearTimeout(id));
        const legacyOperations = () => [...operations.values()].filter(value => value.legacy);
        const notify = () => options.onChange?.();
        const supported = () => capabilities?.mutation_protocol === 1 && capabilities?.user_administration === 1;
        const currentIntent = target => operations.get(target)?.legacy || mutations.pending().find(value => value.targetId === target && !['confirmed', 'resolved'].includes(value.status)) || null;
        function record(event) {
            if (event.outcome === 'presented') { metrics.submissions++; metrics.latestLocalFeedbackMs = event.elapsedMs; }
            if (event.outcome === 'confirmed') { metrics.acknowledgements++; metrics.latestAcknowledgementMs = event.elapsedMs; }
            if (event.outcome === 'rejected') metrics.rejectedOutcomes++;
            if (event.outcome === 'unconfirmed') metrics.unconfirmedOutcomes++;
            if (event.outcome === 'conflicted') metrics.conflicts++;
            if (event.outcome === 'reconciliation') metrics.reconciliationReads++;
            options.onEvent?.(event);
        }
        const mutations = VDL.createMutations({ state, additionalPendingCount: () => legacyOperations().length + Math.max(0, options.additionalPendingCount?.() || 0),
            ...Object.fromEntries(['now', 'random', 'setTimeout', 'clearTimeout', 'timeoutMs'].filter(key => options[key]).map(key => [key, options[key]])),
            transport: async request => {
                const capturedEpoch = epoch;
                let operation;
                if (request.method !== 'GET') {
                    operation = [...operations.values()].find(value => value.mutationId === request.body.client_mutation_id)
                        || [...operations.values()].find(value => !value.mutationId && (value.kind === 'user.create' ? request.url === '/api/users' : request.url === `/api/users/${value.target.slice(5)}`));
                    if (!operation) throw new Error('User request is no longer available');
                    operation.mutationId = request.body.client_mutation_id;
                    // Secrets belong only to the frozen transport attempt, never to
                    // generic intents, projected state, diagnostics, or recovery text.
                    request = { ...request, body: { ...request.body, ...(operation.password === undefined ? {} : { password: operation.password }) } };
                }
                const reply = await options.transport(request);
                if (capturedEpoch !== epoch) return { status: 401, body: null };
                if ([401, 403].includes(reply?.status)) { reset(); options.onAuthLoss?.(reply.status === 403); return { status: 403, body: null }; }
                const body = reply?.body;
                if (reply?.status === 404 && body?.error === 'Unknown user' && /^\/api\/users\/\d+$/.test(request.url)) {
                    const id = Number(request.url.split('/').pop()), target = `user:${id}`;
                    rows.delete(id); removed.add(id);
                    const pending = operations.get(target); if (pending) delete pending.password;
                    operations.delete(target); ++sequence;
                    options.onTargetUnavailable?.(id);
                    mutations.fence(target); notify();
                    return { status: 404, body: { error: 'Unknown user' } };
                }
                if (Array.isArray(body?.users)) {
                    const actor = body.users.find(user => user.id === body.current_user_id);
                    if (body.current_user_id !== currentUserId || !actor || actor.suspended || !actor.roles?.includes('admin')) {
                        reset(); options.onAuthLoss?.(); return { status: 403, body: null };
                    }
                }
                const user = publicUser(body?.user);
                const errorField = typeof body?.error === 'string' ? /username|login/i.test(body.error) ? 'username' : /password/i.test(body.error) ? 'password' : /role|administrator/i.test(body.error) ? 'role' : /name/i.test(body.error) ? 'name' : null : null;
                if (body?.session_invalidated || user && user.id === currentUserId && !user.removed && (user.suspended || !user.roles?.includes('admin'))) {
                    reset(); options.onAuthLoss?.(); return { status: 403, body: null };
                }
                return { status: reply.status, body: body && {
                    ...(Object.hasOwn(body, 'user') ? { user } : {}),
                    ...(Array.isArray(body.users) ? { users: body.users.map(publicUser) } : {}),
                    ...(body.mutation ? { mutation: { id: body.mutation.id, domain: body.mutation.domain, revision: body.mutation.revision, outcome: body.mutation.outcome } } : {}),
                    ...(typeof body.error === 'string' ? { error: body.error } : {}),
                    ...(body.field_errors || errorField ? { field_errors: Object.fromEntries(Object.entries(body.field_errors || { [errorField]: body.error }).filter(([key, value]) => ['username', 'name', 'role', 'password'].includes(key) && typeof value === 'string')) } : {}),
                    ...(body.code === 'mutation_limit' ? { code: body.code } : {}),
                    ...(typeof body.final === 'boolean' ? { final: body.final } : {}),
                } };
            },
            onUserCurrentState: ({ target, absent: missing }) => { if (missing) absent.add(target); else absent.delete(target); },
            onAuthLoss: () => { reset(); options.onAuthLoss?.(); },
            onEvent: event => {
                const operation = [...operations.values()].find(value => value.intentId === event.intentId)
                    || [...operations.values()].find(value => !value.intentId && value.kind === event.action);
                if (operation && !operation.intentId) operation.intentId = event.intentId;
                if (operation && ['confirmed', 'rejected', 'conflicted'].includes(event.outcome)) {
                    const user = state.writer.confirmed(operation.target)?.user;
                    if (event.outcome === 'confirmed' && user) {
                        ++sequence;
                        if (user.removed) { removed.add(user.id); rows.delete(user.id); }
                        else { rows.set(user.id, publicUser(user)); state.acceptDownload({ id: `user:${user.id}`, user, user_revision: user.revision }); }
                        message = operation.kind === 'user.remove' ? 'User removed.' : operation.kind === 'user.create' ? 'User created.' : 'User change confirmed.';
                        options.onComplete?.({ kind: operation.kind, target: operation.target, user, password: operation.password, viewToken: operation.viewToken });
                        delete operation.password;
                        operations.delete(operation.target);
                        if (operation.kind === 'user.create') state.writer.forgetUserCreation();
                    }
                    if (event.outcome !== 'confirmed') delete operation.password;
                }
                record(event); notify();
            },
        });
        state.subscribe(notify);
        function beginList() { return Object.freeze({ epoch, sequence: ++sequence }); }
        function acceptList(token, data) {
            if (!token || token.epoch !== epoch || token.sequence !== sequence || !Array.isArray(data?.users)) return false;
            const values = data.users.map(publicUser);
            if (supported() && values.some(value => !VDL.validManagedUser(value))) return false;
            if (currentUserId !== null && currentUserId !== data.current_user_id) { reset(); options.onAuthLoss?.(); return false; }
            const actor = values.find(user => user.id === data.current_user_id);
            if (!actor || actor.suspended || !actor.roles?.includes('admin')) { reset(); options.onAuthLoss?.(); return false; }
            currentUserId = data.current_user_id; roles = data.roles || [];
            const present = new Set();
            state.writer.transaction(() => {
                for (const user of values) {
                    if (removed.has(user.id)) continue;
                    present.add(user.id);
                    const target = `user:${user.id}`; absent.delete(target);
                    if (supported()) {
                        if (!state.acceptDownload({ id: target, user_revision: user.revision, user })) continue;
                        rows.set(user.id, state.writer.confirmed(target).user);
                    } else rows.set(user.id, user);
                    present.add(user.id);
                }
                for (const id of rows.keys()) if (!present.has(id) && !currentIntent(`user:${id}`)) {
                    rows.delete(id); options.onTargetUnavailable?.(id);
                }
            });
            notify(); return true;
        }
        function submit(kind, id, value = {}, extra = {}) {
            const target = kind === 'user.create' ? 'user:new' : `user:${id}`;
            if (operations.has(target) || currentIntent(target)) return { accepted: false, reason: 'unresolved' };
            if (!supported()) return submitLegacy(kind, id, value, extra);
            if (kind === 'user.create') state.acceptDownload({ id: target, user: null, user_revision: '0' });
            if (kind !== 'user.create' && (!rows.has(Number(id)) || removed.has(Number(id)))) return { accepted: false, reason: 'unavailable' };
            const { password, ...nonsecret } = value;
            const operation = { target, kind, password, viewToken: extra.viewToken };
            operations.set(target, operation);
            message = '';
            const result = mutations.submit({ kind, targetId: target, value: nonsecret, viewToken: extra.viewToken });
            if (!result.accepted) { operations.delete(target); message = result.message || 'Review the current user before submitting.'; notify(); }
            else operation.intentId = result.intentId;
            return result;
        }
        function submitLegacy(kind, id, value, extra) {
            const target = kind === 'user.create' ? 'user:new' : `user:${id}`;
            if (legacyOperations().length + mutations.pending().length + Math.max(0, options.additionalPendingCount?.() || 0) >= 128)
                return { accepted: false, reason: 'limit', message: 'Too many pending edits. Resolve existing edits before changing users.' };
            let { password, ...nonsecret } = value;
            const started = now(), capturedEpoch = epoch;
            const intent = { id: `legacy-user:${target}`, targetId: target, kind, value: nonsecret, status: 'sending', delayed: false, message: '' };
            const operation = { target, kind, password, legacy: intent, viewToken: extra.viewToken, timers: [] };
            password = undefined;
            operations.set(target, operation); message = '';
            const current = () => capturedEpoch === epoch && operations.get(target) === operation;
            const clear = () => operation.timers.forEach(cancel);
            const unknown = () => {
                if (!current()) return;
                clear(); intent.status = 'unconfirmed'; intent.delayed = true;
                intent.message = 'Change not confirmed. Check current users; this server cannot recover the original request. Do not repeat the change.';
                record({ action: kind, outcome: 'unconfirmed', elapsedMs: now() - started }); notify();
            };
            operation.timers = [later(() => { if (current() && intent.status === 'sending') { intent.delayed = true; notify(); } }, 5000), later(unknown, options.timeoutMs || 30000)];
            record({ action: kind, outcome: 'presented', elapsedMs: now() - started }); notify();
            Promise.resolve().then(async () => {
                if (!current()) return;
                try {
                    const reply = await options.transport({ url: kind === 'user.create' ? '/api/users' : `/api/users/${id}`,
                        method: kind === 'user.create' ? 'POST' : kind === 'user.remove' ? 'DELETE' : 'PATCH',
                        ...(kind === 'user.remove' ? {} : { body: { ...nonsecret, ...(operation.password === undefined ? {} : { password: operation.password }) } }) });
                    if (!current()) return;
                    if ([401, 403].includes(reply?.status)) { reset(); options.onAuthLoss?.(reply.status === 403); return; }
                    if (kind !== 'user.create' && reply?.status === 404 && reply.body?.error === 'Unknown user') {
                        clear(); delete operation.password; operations.delete(target); rows.delete(Number(id)); removed.add(Number(id)); ++sequence;
                        options.onTargetUnavailable?.(Number(id)); notify(); return;
                    }
                    if (kind === 'user.remove' && (reply.status === 204 || reply.status === 200 && reply.body?.id === Number(id) && reply.body.message === 'User removed') || kind !== 'user.remove' && reply.status >= 200 && reply.status < 300 && reply.body && Number.isSafeInteger(reply.body.id) && typeof reply.body.username === 'string' && Array.isArray(reply.body.roles)) {
                        clear(); ++sequence;
                        const user = kind === 'user.remove' ? { id: Number(id), removed: true } : publicUser(reply.body);
                        if (user.id === currentUserId && !user.removed && (user.suspended || !user.roles.includes('admin'))) { reset(); options.onAuthLoss?.(); return; }
                        if (user.removed) { removed.add(user.id); rows.delete(user.id); } else rows.set(user.id, user);
                        operations.delete(target); message = 'User change confirmed.';
                        options.onComplete?.({ kind, target, user, password: operation.password, viewToken: operation.viewToken });
                        delete operation.password;
                        record({ action: kind, outcome: 'confirmed', elapsedMs: now() - started }); notify(); return;
                    }
                    if ([400, 409, 422, 429].includes(reply?.status) && typeof reply.body?.error === 'string') {
                        clear(); delete operation.password; intent.status = 'rejected'; intent.message = `User change refused. ${reply.body.error}`;
                        record({ action: kind, outcome: 'rejected', elapsedMs: now() - started }); notify(); return;
                    }
                    unknown();
                } catch (_) { unknown(); }
            });
            return { accepted: true, intentId: intent.id };
        }
        function snapshot() {
            const users = [...rows.values()].map(value => {
                const canonical = supported() ? state.writer.confirmed(`user:${value.id}`)?.user : null;
                const user = canonical && !canonical.removed ? canonical : value;
                return Object.freeze({ ...publicUser(user), intent: currentIntent(`user:${value.id}`), checking: checking.has(`user:${value.id}`) });
            }).filter(value => !removed.has(value.id));
            return Object.freeze({ users: Object.freeze(users), currentUserId, roles: Object.freeze([...roles]), message,
                creation: currentIntent('user:new'), creationChecking: checking.has('user:new'), supported: !!supported() });
        }
        async function recover(id, replay = false) {
            const target = id === 'new' ? 'user:new' : `user:${id}`;
            const intent = currentIntent(target);
            if (!intent || checking.has(target) || intent.status !== 'unconfirmed') return false;
            const capturedEpoch = epoch; checking.add(target); notify();
            try {
                if (operations.get(target)?.legacy) return replay ? false : await options.refresh?.();
                return await mutations.recover(intent.id, { replay });
            }
            finally { if (capturedEpoch === epoch) { checking.delete(target); notify(); } }
        }
        function resolve(id) {
            const target = id === 'new' ? 'user:new' : `user:${id}`;
            const intent = currentIntent(target);
            if (!intent || checking.has(target)) return false;
            if (operations.get(target)?.legacy) { if (intent.status !== 'rejected') return false; }
            else if (!mutations.resolve(intent.id)) return false;
            const operation = operations.get(target); if (operation) delete operation.password;
            if (absent.delete(target)) { const id = Number(target.slice(5)); rows.delete(id); removed.add(id); ++sequence; options.onTargetUnavailable?.(id); }
            operations.delete(target); message = 'Current user state selected. Review your draft before submitting again.'; notify(); return true;
        }
        function reset() { ++epoch; ++sequence; for (const value of operations.values()) { delete value.password; (value.timers || []).forEach(cancel); } operations.clear(); rows.clear(); removed.clear(); absent.clear(); checking.clear(); currentUserId = null; roles = []; message = ''; mutations.reset(); notify(); }
        return Object.freeze({ setCapabilities(value) {
                if (capabilities === value) return;
                capabilities = value; mutations.setCapabilities(value);
                if (supported()) state.writer.transaction(() => {
                    for (const user of rows.values()) if (VDL.validManagedUser(user))
                        state.acceptDownload({ id: `user:${user.id}`, user, user_revision: user.revision });
                });
            },
            beginList, acceptList, snapshot, submit, recover, resolve, reset,
            pendingCount: () => legacyOperations().length + mutations.pending().length, hasPending: () => legacyOperations().length > 0 || mutations.hasPending(),
            metrics() { const intents = [...legacyOperations().map(value => value.legacy), ...mutations.pending()]; return Object.freeze({ ...metrics,
                pending: intents.filter(value => ['queued', 'sending', 'unconfirmed'].includes(value.status)).length,
                unconfirmed: intents.filter(value => value.status === 'unconfirmed').length,
                conflicted: intents.filter(value => value.status === 'conflicted').length }); },
        });
    }
    VDL.createUserAdministration = createUserAdministration;
})(typeof window === 'undefined' ? globalThis : window);
