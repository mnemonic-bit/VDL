(function (root) {
    'use strict';
    const VDL = root.VDL = root.VDL || {};
    const active = new Set(['queued', 'sending', 'unconfirmed', 'conflicted']);
    const validRevision = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
    const userAction = kind => kind.startsWith('user.');
    const connectionAction = kind => kind === 'connection.revoke';
    const pairingAction = kind => kind.startsWith('pairing.');
    const removalAction = kind => kind === 'entry.remove';
    const durableLibraryRemoval = intent => intent.attempt?.body.mode === 'library-delete';
    const bulkAction = kind => kind === 'history.clear' || kind === 'library.clear';
    const uploadAction = kind => kind.startsWith('upload.');
    const playlistAction = kind => kind.startsWith('playlist.');
    const submissionAction = kind => kind === 'download.submit';
    const commandAction = kind => kind.startsWith('download.') && !submissionAction(kind);
    const validActionRevision = (intent, value) => playlistAction(intent.kind) ? Number.isSafeInteger(value) && value >= 0 : validRevision(value);
    const playlistValues = value => !!value && typeof value.name === 'string' && Array.isArray(value.download_ids) && value.download_ids.every(id => typeof id === 'string' && !!id) && new Set(value.download_ids).size === value.download_ids.length && Object.keys(value).every(key => ['name', 'download_ids', 'download_id'].includes(key));
    const utf8Bytes = value => Array.from(value).reduce((size, character) => size + (character.codePointAt(0) > 65535 ? 4 : character.codePointAt(0) > 2047 ? 3 : character.codePointAt(0) > 127 ? 2 : 1), 0);
    const clone = value => JSON.parse(JSON.stringify(value));
    function immutable(value) {
        if (value && typeof value === 'object') { Object.values(value).forEach(immutable); Object.freeze(value); }
        return value;
    }
    const equalPreferences = (left, right) => VDL.preferenceFields.every(key => left[key] === right[key]);
    // Only these descriptors can select a domain or encode a mutation route.
    const actions = Object.freeze({
        ...Object.fromEntries(['create', 'update', 'suspend', 'remove'].map(action => [`user.${action}`, Object.freeze({ domain: 'user-administration', revision: 'user_revision', noun: 'user change', method: action === 'create' ? 'POST' : action === 'remove' ? 'DELETE' : 'PATCH' })])),
        'connection.revoke': Object.freeze({ domain: 'extension-connection', revision: 'connection_revision', noun: 'connection revocation', method: 'DELETE' }),
        'pairing.create': Object.freeze({ domain: 'extension-pairing', revision: 'pairing_revision', noun: 'pairing creation', method: 'POST', route: '/api/extension/pairing-codes' }),
        'pairing.invalidate': Object.freeze({ domain: 'extension-pairing', revision: 'pairing_revision', noun: 'pairing invalidation', method: 'DELETE', route: '/api/extension/pairing-codes/current' }),
        'history.clear': Object.freeze({ domain: 'bulk-clear', revision: 'bulk_revision', noun: 'history clear', method: 'POST', route: '/api/clear' }),
        'library.clear': Object.freeze({ domain: 'bulk-clear', revision: 'bulk_revision', noun: 'library clear', method: 'POST', route: '/api/library/clear' }),
        'entry.remove': Object.freeze({ domain: 'entry-removal', revision: 'removal_revision', noun: 'removal', method: 'POST', route: 'remove' }),
        'upload.register': Object.freeze({ domain: 'upload', revision: 'upload_revision', noun: 'upload registration', method: 'POST' }),
        'upload.cancel': Object.freeze({ domain: 'upload', revision: 'upload_revision', noun: 'upload cancellation', method: 'POST' }),
        'download.submit': Object.freeze({ domain: 'download-submission', revision: 'submission_revision', noun: 'download request', method: 'POST', route: 'download' }),
        ...Object.fromEntries(['pause', 'unpause', 'stop', 'retry', 'resume', 'start', 'suspend'].map(action => [`download.${action}`, Object.freeze({ domain: 'download-command', revision: 'command_revision', noun: 'download request', method: 'POST', route: action })])),
        'playlist.create': Object.freeze({ domain: 'playlist', revision: 'playlist_revision', noun: 'playlist', method: 'POST' }),
        'playlist.add': Object.freeze({ domain: 'playlist', revision: 'playlist_revision', noun: 'playlist add', method: 'POST' }),
        'playlist.delete': Object.freeze({ domain: 'playlist', revision: 'playlist_revision', noun: 'playlist deletion', method: 'DELETE' }),
        'playlist.replace': Object.freeze({ domain: 'playlist', revision: 'playlist_revision', noun: 'playlist', method: 'PUT' }),
        'tag.add': Object.freeze({ domain: 'tags', revision: 'tags_revision', noun: 'tags', method: 'POST', route: 'tags', field: 'tag' }),
        'tag.remove': Object.freeze({ domain: 'tags', revision: 'tags_revision', noun: 'tags', method: 'DELETE', route: 'tags', field: 'tag' }),
        'rename.set': Object.freeze({ domain: 'rename', revision: 'rename_revision', noun: 'rename', method: 'POST', route: 'rename', field: 'filename' }),
        'visibility.set': Object.freeze({ domain: 'visibility', revision: 'visibility_revision', noun: 'visibility change', method: 'POST', route: 'visibility', field: 'visibility' }),
        'favorite.set': Object.freeze({ domain: 'favorite', revision: 'favorite_revision', noun: 'favorite', method: 'POST', route: 'favorite', field: 'favorite' }),
        'preference.set': Object.freeze({ domain: 'preferences', revision: 'preferences_revision', noun: 'settings', method: 'POST', route: 'preferences', field: 'values' }),
    });
    const descriptor = intent => actions[intent.kind];
    const queueKey = intent => JSON.stringify([intent.targetId, descriptor(intent).domain]);
    function createMutations(options) {
        const state = options.state;
        const transport = options.transport;
        const now = options.now || (() => Date.now());
        const later = options.setTimeout || ((fn, delay) => root.setTimeout(fn, delay));
        const cancel = options.clearTimeout || (id => root.clearTimeout(id));
        const random = options.random || (() => {
            const data = new Uint8Array(16);
            root.crypto.getRandomValues(data);
            return Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('');
        });
        const intents = new Map();
        const queues = new Map();
        const timers = new Map();
        const recoveries = new Map();
        let sequence = 0;
        let epoch = 0;
        let capabilities = null;
        let timeOffset = 0;
        function setCapabilities(value) {
            capabilities = value;
            if (value && VDL.tagIdentity.useVersion) VDL.tagIdentity.useVersion(value.tag_identity_version);
            timeOffset = value && Number.isFinite(value.server_time) ? value.server_time - now() : 0;
        }
        setCapabilities(options.capabilities || null);
        function supported(kind) {
            return !!actions[kind] && (!userAction(kind) || capabilities?.user_administration === 1) && (!connectionAction(kind) || capabilities?.extension_connection_revocation === 1) && (!pairingAction(kind) || capabilities?.extension_pairing === 1) && (!bulkAction(kind) || capabilities?.bulk_clear === 1) && (!removalAction(kind) || capabilities?.entry_removal === 1) && (!uploadAction(kind) || capabilities?.upload_recovery === 1) && capabilities?.mutation_protocol === 1 && (!kind.startsWith('tag.') || capabilities.tag_identity_version === VDL.tagIdentity.version) && capabilities.actions?.includes(kind);
        }
        function emit(action, outcome, intent, startedAt) {
            if (!options.onEvent) return;
            const counts = { pending: 0, unconfirmed: 0, conflicted: 0 };
            for (const entry of intents.values()) {
                if (active.has(entry.status)) counts.pending++;
                if (entry.status === 'unconfirmed') counts.unconfirmed++;
                if (entry.status === 'conflicted') counts.conflicted++;
            }
            try { options.onEvent(Object.freeze({ action, outcome, intentId: intent?.id, elapsedMs: Math.max(0, now() - startedAt), ...(playlistAction(intent?.kind || '') && Number.isSafeInteger(intent.acknowledgedRevision) ? { revision: intent.acknowledgedRevision } : {}), ...counts })); }
            catch (_) { /* Observability must not affect a save's outcome. */ }
        }
        function update(intent, fields) {
            Object.assign(intent, fields);
            state.writer.put(presentation(intent));
        }
        function presentation(intent) {
            return {
                id: intent.id, targetId: intent.targetId, kind: intent.kind, key: intent.key,
                value: intent.value, status: intent.status, message: intent.message || '',
                delayed: !!intent.delayed, viewToken: intent.viewToken || null,
                ...((userAction(intent.kind) || connectionAction(intent.kind)) ? { canResolve: !!intent.safeToResolve, replayExpired: !!intent.expiredAbsence || !!intent.attempt && now() + timeOffset - Number(intent.attempt.body.client_mutation_id.split('-')[0]) > 86400000 } : {}),
                ...(intent.kind === 'visibility.set' ? { canResolve: !!intent.safeToResolve || !!intent.attempt && BigInt(state.writer.confirmed(intent.targetId)?.visibility_revision || '0') > BigInt(intent.attempt.body.expected_revision), replayExpired: !!intent.expiredAbsence || !!intent.attempt && now() + timeOffset - Number(intent.attempt.body.client_mutation_id.split('-')[0]) > 86400000 } : {}),
                ...(intent.bulkResult ? { bulkResult: intent.bulkResult } : {}),
                ...(intent.acceptedJob ? { acceptedJob: intent.acceptedJob } : {}),
                ...(bulkAction(intent.kind) || uploadAction(intent.kind) || removalAction(intent.kind) ? { canResolve: !!intent.safeToResolve, replayExpired: removalAction(intent.kind) && !!intent.expiredAbsence || !!intent.attempt && now() + timeOffset - Number(intent.attempt.body.client_mutation_id.split('-')[0]) > 86400000 } : {}),
                ...(intent.fieldErrors ? { fieldErrors: intent.fieldErrors } : {}),
            };
        }
        function clearTimers(intent) {
            const ids = timers.get(intent.id) || [];
            ids.forEach(cancel);
            timers.delete(intent.id);
        }
        function release(intent) {
            clearTimers(intent);
            const queue = queues.get(queueKey(intent)) || [];
            const index = queue.indexOf(intent.id);
            if (index !== -1) queue.splice(index, 1);
            if (!queue.length) queues.delete(queueKey(intent));
        }
        function reset() {
            epoch++;
            for (const ids of timers.values()) ids.forEach(cancel);
            timers.clear(); intents.clear(); queues.clear(); recoveries.clear();
            state.reset();
        }
        function fence(targetId, terminal = false, preserveIntentId = null) {
            targetId = String(targetId);
            const targets = new Set([targetId]);
            for (const [id, intent] of intents) {
                if (intent.targetId === targetId || intent.acceptedJob?.download_id === targetId || state.writer.confirmed(intent.targetId)?.submission?.id === targetId) {
                    targets.add(intent.targetId);
                    if (id === preserveIntentId) continue;
                    clearTimers(intent);
                    intents.delete(id);
                }
            }
            for (const [key, queue] of queues) if (!queue.some(id => intents.has(id))) queues.delete(key);
            state.writer.transaction(() => targets.forEach(id => state.writer.fence(id, terminal)));
        }
        function authorizedReply(reply, intent, receipt = false) {
            if (reply.status === 401) {
                reset();
                if (options.onAuthLoss) options.onAuthLoss();
                return false;
            }
            if (reply.status === 403 || (reply.status === 404 && (['Unknown download id', 'Unknown playlist'].includes(reply.body?.error) || !receipt && submissionAction(intent.kind) && reply.body?.error === 'Download request unavailable' || !receipt && uploadAction(intent.kind) && ['Upload unavailable', 'Unknown upload id'].includes(reply.body?.error)))) {
                fence(intent.targetId);
                return false;
            }
            return true;
        }
        function snapshot(body, intent) {
            if (userAction(intent.kind)) return { id: intent.targetId, user_revision: body.user?.revision ?? '0', user: body.user };
            if (connectionAction(intent.kind)) return { id: intent.targetId, connection_revision: body.connection.revision, connection: body.connection };
            if (pairingAction(intent.kind)) return { id: intent.targetId, pairing_revision: body.pairing.revision, pairing: body.pairing };
            if (bulkAction(intent.kind)) return { id: intent.targetId, bulk_revision: body.revision, bulk_scope: body.scope_id };
            if (removalAction(intent.kind)) return { id: intent.targetId, removal_revision: body.removal_revision };
            if (uploadAction(intent.kind)) return { ...(body.download || {}), ...(validRevision(body.removal_revision) ? { removal_revision: body.removal_revision } : {}), id: intent.targetId, upload_revision: body.upload?.revision ?? '0', upload: body.upload ?? null };
            if (submissionAction(intent.kind)) return { id: intent.targetId, submission_revision: body.submission_revision, submission: body.job ? { id: body.id, job: body.job } : null };
            if (commandAction(intent.kind)) return { id: intent.targetId, ...(validRevision(body.removal_revision) ? { removal_revision: body.removal_revision } : {}), command_revision: body.command_revision, current_attempt_id: body.current_attempt_id,
                ...(Object.hasOwn(body, 'job_id') ? { job_id: body.job_id } : {}),
                ...(['download.retry', 'download.resume'].includes(intent.kind) && body.command ? { job_id: body.command.job_id } : {}) };

            if (playlistAction(intent.kind)) return { id: intent.targetId, playlist: body, playlist_revision: body.revision };
            if (intent.kind === 'preference.set') return { id: intent.targetId, values: body.values, preferences_revision: body.preferences_revision };
            if (intent.kind === 'rename.set') return { id: intent.targetId, ...(validRevision(body.removal_revision) ? { removal_revision: body.removal_revision } : {}), filename: body.filename, display_filename: body.display_filename, rename_revision: body.rename_revision };
            if (intent.kind === 'visibility.set') return { id: intent.targetId, visibility: body.visibility, visibility_revision: body.visibility_revision, can_manage_visibility: body.can_manage_visibility, can_delete: body.can_delete, permissions: body.permissions };
            if (intent.kind === 'favorite.set') return { id: intent.targetId, favorite: body.favorite, favorite_revision: body.mutation?.revision ?? body.favorite_revision };
            return {
                id: intent.targetId, tags: body.tags, tag_items: body.tag_items,
                tags_revision: body.mutation?.revision ?? body.tags_revision,
                tag_identity_version: body.tag_identity_version,
            };
        }
        function canonical(body) {
            try {
                return body?.tag_identity_version === VDL.tagIdentity.version && Array.isArray(body.tags) && Array.isArray(body.tag_items) && body.tags.length === body.tag_items.length && new Set(body.tag_items.map(tag => tag?.key)).size === body.tag_items.length && body.tag_items.every((tag, index) => tag && typeof tag.key === 'string' && typeof tag.name === 'string' && body.tags[index] === tag.name && VDL.tagIdentity.normalize(tag.name).key === tag.key);
            } catch (_) { return false; }
        }
        function validResult(body, intent, committed) {
            const mutation = body?.mutation;
            if (userAction(intent.kind)) return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                && mutation.domain === 'user-administration' && validRevision(mutation.revision)
                && (body.user === null ? !committed && intent.kind === 'user.create' && mutation.revision === '0'
                    : VDL.validManagedUser(body.user) && BigInt(body.user.revision) >= BigInt(mutation.revision)
                        && (intent.kind === 'user.create' || String(body.user.id) === intent.targetId.slice(5)))
                && (committed ? mutation.outcome === 'committed' && (intent.kind === 'user.remove' ? body.user?.removed === true : !body.user?.removed)
                    : ['rejected', 'conflicted'].includes(mutation.outcome));
            if (connectionAction(intent.kind)) return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                && mutation.domain === 'extension-connection' && VDL.validConnectionState(body.connection)
                && body.connection.id === intent.targetId
                && mutation.revision === body.connection.revision
                && (committed ? mutation.outcome === 'committed' && body.connection.generation === intent.value.generation && body.connection.status === 'revoked'
                    && BigInt(mutation.revision) === BigInt(intent.attempt.body.expected_revision) + 1n
                    : ['rejected', 'conflicted'].includes(mutation.outcome));
            if (pairingAction(intent.kind)) return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                && mutation.domain === 'extension-pairing' && validRevision(mutation.revision)
                && VDL.validPairingState(body.pairing) && BigInt(body.pairing.revision) >= BigInt(mutation.revision)
                && !Object.hasOwn(body, 'code')
                && (committed ? mutation.outcome === 'committed' && (intent.kind !== 'pairing.create' || typeof body.created_generation === 'string' && !!body.created_generation) : ['rejected', 'conflicted'].includes(mutation.outcome));
            if (bulkAction(intent.kind)) {
                const counts = ['removed', 'files_deleted', 'retained', 'failed', 'pending'];
                const scope = intent.kind.split('.')[0];
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'bulk-clear' && mutation.action === intent.kind && mutation.entity_id === scope
                    && body.scope === scope && body.scope_id === intent.value.scope_id && body.operation_id === body.scope_id
                    && validRevision(body.revision) && mutation.revision === body.revision
                    && (committed ? ['committed', 'accepted'].includes(mutation.outcome) && BigInt(body.revision) > 0n
                        && counts.every(key => Number.isSafeInteger(body[key]) && body[key] >= 0) && body.total === intent.value.entries
                        && body.removed + body.retained + body.failed + body.pending === body.total
                        && Array.isArray(body.removed_ids) && body.removed_ids.length === body.removed
                        && body.removed_ids.every(id => typeof id === 'string' && !!id) && new Set(body.removed_ids).size === body.removed_ids.length
                        && (mutation.outcome === 'accepted' ? body.pending > 0 : body.pending === 0)
                        : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (removalAction(intent.kind)) {
                if (!(mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'entry-removal' && mutation.action === intent.kind
                    && body.id === intent.targetId && body.scope === intent.value.scope
                    && validRevision(body.removal_revision) && mutation.revision === body.removal_revision)) return false;
                if (!committed) return ['rejected', 'conflicted'].includes(mutation.outcome) && body.removed === false;
                const nextRevision = BigInt(intent.attempt.body.expected_revision) + 1n;
                const revision = BigInt(body.removal_revision);
                // Worker shutdown may advance the live row before removal commits.
                const validNextRevision = body.scope === 'current-download-and-files'
                    ? revision >= nextRevision : revision === nextRevision;
                return validNextRevision && (mutation.outcome === 'committed' && body.removed === true
                    || durableLibraryRemoval(intent) && mutation.outcome === 'accepted'
                        && body.removal_accepted === true && body.removed === false);
            }
            if (uploadAction(intent.kind)) {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'upload' && body.id === intent.targetId
                    && (committed ? mutation.outcome === 'accepted' && VDL.validUploadState(body.upload)
                        && body.upload.id === intent.targetId && mutation.revision === body.upload.revision
                        && (!body.download || body.upload.phase === 'published' && body.download.id === intent.targetId && body.download.status === 'finished' && typeof body.download.filename === 'string' && !!body.download.filename)
                        && (!state.writer.confirmed(intent.targetId)?.upload || state.writer.confirmed(intent.targetId).upload.attempt_id === body.upload.attempt_id)
                        : ['rejected', 'conflicted'].includes(mutation.outcome) && validRevision(mutation.revision)
                            && (body.upload === null ? mutation.revision === '0' : VDL.validUploadState(body.upload) && body.upload.id === intent.targetId && body.upload.revision === mutation.revision));
            }
            if (submissionAction(intent.kind)) {
                const job = body?.job;
                const identity = value => typeof value === 'string' && !!value;
                const known = state.writer.confirmed(intent.targetId)?.submission;
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'download-submission' && mutation.revision === body.submission_revision
                    && (committed ? mutation.outcome === 'accepted' && body.submission_revision === '1'
                        && identity(body.id) && identity(body.current_attempt_id) && !!job && identity(job.id)
                        && job.download_id === body.id && job.attempt_id === body.current_attempt_id
                        && ['accepted', 'dispatching', 'dispatched', 'interrupted', 'finished', 'error', 'cancelled', 'superseded'].includes(job.status)
                        && (!known || known.id === body.id && known.job.id === job.id && known.job.attempt_id === job.attempt_id)
                        : mutation.outcome === 'rejected' && body.submission_revision === '0' && body.id === null && job === null);
            }
            if (commandAction(intent.kind)) {
                const attemptId = value => value === null || typeof value === 'string' && !!value;
                const command = body?.command;
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'download-command' && body.id === intent.targetId
                    && validRevision(body.command_revision) && mutation.revision === body.command_revision
                    && attemptId(body.current_attempt_id) && (!Object.hasOwn(body, 'job_id') || attemptId(body.job_id))
                    && (committed ? mutation.outcome === 'accepted' && !!command && typeof command.id === 'string' && !!command.id
                        && command.action === intent.kind && command.source_attempt_id === intent.attempt.body.expected_attempt_id
                        && attemptId(command.attempt_id) && body.current_attempt_id === command.attempt_id
                        && (['download.retry', 'download.resume'].includes(intent.kind) ? command.job_id === command.id && typeof command.attempt_id === 'string' && !!command.attempt_id && command.attempt_id !== command.source_attempt_id : command.job_id === null && command.attempt_id === command.source_attempt_id)
                        && ['accepted', 'dispatching', 'dispatched', 'interrupted', 'finished', 'error', 'cancelled', 'superseded'].includes(command.status)
                        && (!['download.retry', 'download.resume'].includes(intent.kind) || !Object.hasOwn(body, 'job_id') || body.job_id === command.job_id)
                        && BigInt(body.command_revision) > BigInt(intent.attempt.body.expected_revision)
                        : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (intent.kind === 'playlist.delete' && committed) {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id && mutation.domain === 'playlist'
                    && body.id === intent.targetId.slice(9) && body.removed === true && body.membership_invalidated === true
                    && Number.isSafeInteger(body.revision) && body.revision === intent.attempt.body.expected_revision + 1 && mutation.revision === body.revision && mutation.outcome === 'committed';
            }
            if (playlistAction(intent.kind)) {
                const addMembers = intent.kind === 'playlist.add' && intent.basePlaylist ? intent.basePlaylist.items.map(item => item.id).concat(body?.changed ? [intent.value.download_id] : []) : [];
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id && mutation.domain === 'playlist'
                    && Number.isSafeInteger(body.revision) && body.revision >= (committed ? 1 : 0) && mutation.revision === body.revision
                    && (intent.kind === 'playlist.create' ? committed ? typeof body.id === 'string' && !!body.id : body.id === null || typeof body.id === 'string' : body.id === intent.targetId.slice(9))
                    && typeof body.name === 'string' && Array.isArray(body.items)
                    && Number.isSafeInteger(body.item_count) && body.item_count === body.items.length
                    && Array.isArray(body.member_ids) && body.member_ids.length === body.items.length && body.member_ids.every((id, index) => id === body.items[index]?.id)
                    && Array.isArray(body.mosaic_ids) && body.mosaic_ids.length <= 4 && body.mosaic_ids.every(id => typeof id === 'string')
                    && body.items.every((item, index) => item && item.position === index && typeof item.title === 'string' && (item.id === null ? item.unavailable === true : typeof item.id === 'string' && !!item.id))
                    && new Set(body.items.filter(item => item.id !== null).map(item => item.id)).size === body.items.filter(item => item.id !== null).length
                    && body.mosaic_ids.every(id => body.items.some(item => item.id === id))
                    && (committed ? mutation.outcome === 'committed'
                        && (intent.kind === 'playlist.add' ? typeof body.changed === 'boolean' && body.revision === intent.attempt.body.expected_revision + (body.changed ? 1 : 0) && body.name === intent.basePlaylist.name && body.items.length === addMembers.length && body.items.every((item, index) => item.id === null || addMembers[index] === null || item.id === addMembers[index]) && (body.changed || addMembers.some(id => id === intent.value.download_id || id === null))
                            : body.name === intent.value.name.normalize('NFC').trim()
                                && body.items.length === intent.value.download_ids.length
                                && body.items.every((item, index) => item.id === null || item.id === intent.value.download_ids[index]))
                        && (intent.kind !== 'playlist.replace' || body.revision > intent.attempt.body.expected_revision)
                        : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (intent.kind === 'preference.set') {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'preferences' && body.id === 'installation'
                    && validRevision(mutation.revision) && body.preferences_revision === mutation.revision
                    && VDL.validPreferenceValues(body.values)
                    && (committed ? mutation.outcome === 'committed' : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (intent.kind === 'rename.set') {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'rename' && String(body.id) === intent.targetId
                    && validRevision(mutation.revision) && body.rename_revision === mutation.revision
                    && (committed ? typeof body.filename === 'string' && !!body.filename : body.filename === null || typeof body.filename === 'string')
                    && (body.display_filename === null || typeof body.display_filename === 'string')
                    && (committed ? mutation.outcome === 'committed' : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (intent.kind === 'visibility.set') {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'visibility' && body.id === intent.targetId
                    && validRevision(mutation.revision) && VDL.validVisibilityState(body)
                    && BigInt(body.visibility_revision) >= BigInt(mutation.revision)
                    && (committed ? mutation.outcome === 'committed'
                        && (BigInt(body.visibility_revision) > BigInt(mutation.revision) || body.visibility === intent.value)
                        : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (intent.kind === 'favorite.set') {
                return !!mutation && mutation.id === intent.attempt.body.client_mutation_id
                    && mutation.domain === 'favorite' && String(body.id) === intent.targetId
                    && validRevision(mutation.revision) && body.favorite_revision === mutation.revision
                    && typeof body.favorite === 'boolean'
                    && (committed ? mutation.outcome === 'committed' && body.favorite === intent.value : ['rejected', 'conflicted'].includes(mutation.outcome));
            }
            if (!mutation || mutation.id !== intent.attempt.body.client_mutation_id || mutation.domain !== 'tags' || String(body.id) !== intent.targetId || !validRevision(mutation.revision) || (body.tags_revision !== undefined && body.tags_revision !== mutation.revision) || !canonical(body)) return false;
            if (!committed) return ['rejected', 'conflicted'].includes(mutation.outcome);
            try {
                const attached = body.tag_items.some(tag => tag.key === intent.key);
                return mutation.outcome === 'committed' && attached === (intent.kind === 'tag.add') && body.submitted_tag && typeof body.submitted_tag.name === 'string' && body.submitted_tag.key === intent.key && VDL.tagIdentity.normalize(body.submitted_tag.name).key === intent.key;
            } catch (_) { return false; }
        }
        function finishReply(intent, reply, capturedEpoch) {
            if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !['sending', 'unconfirmed'].includes(intent.status)) return;
            if (!reply || typeof reply.status !== 'number') { markUnknown(intent); return; }
            if (!authorizedReply(reply, intent)) return;
            const body = reply.body;
            if ((userAction(intent.kind) || connectionAction(intent.kind) || intent.kind === 'visibility.set' || pairingAction(intent.kind)) && reply.status === 429 && body?.code === 'mutation_limit' && typeof body.error === 'string') {
                state.writer.transaction(() => {
                    clearTimers(intent);
                    release(intent);
                    update(intent, { status: 'rejected', message: body.error });
                });
                emit(intent.kind, 'rejected', intent, intent.sentAt);
                dispatch(queueKey(intent), intent.targetId);
                return;
            }
            if (intent.kind === 'rename.set' && reply.status === 503 && body?.code === 'rename_recovery_required') {
                markUnknown(intent);
                update(intent, { message: 'Rename not confirmed. File recovery needs intervention. Check again after the file state is repaired.' });
                return;
            }
            if (reply.status >= 200 && reply.status < 300 && validResult(body, intent, true)) {
                if (submissionAction(intent.kind) && state.isFenced(body.id)) { fence(intent.targetId); return; }
                const before = state.writer.confirmed(intent.targetId);
                const newerRemote = before && BigInt(before[descriptor(intent).revision]) > BigInt(body.mutation.revision);
                if (bulkAction(intent.kind)) {
                    if (intent.bulkResult && BigInt(body.revision) < BigInt(intent.bulkResult.revision)) return;
                    if (intent.bulkResult && body.revision === intent.bulkResult.revision && (['removed', 'files_deleted', 'retained', 'failed', 'pending'].some(key => body[key] !== intent.bulkResult[key]) || body.mutation.outcome !== intent.bulkResult.mutation.outcome)) { markUnknown(intent); return; }
                    if (intent.bulkResult && intent.bulkResult.removed_ids.some(id => !body.removed_ids.includes(id))) { markUnknown(intent); return; }
                    intent.bulkResult = immutable(clone(body));
                    if (body.mutation.outcome === 'accepted') {
                        clearTimers(intent);
                        intent.autoChecked = true;
                        state.acceptDownload(snapshot(body, intent));
                        update(intent, { status: 'unconfirmed', message: `Library clear accepted: ${body.removed} items removed, ${body.files_deleted} files deleted, ${body.retained} retained, ${body.failed} failed, ${body.pending} pending. Check the original clear to recover pending items.`, delayed: true });
                        emit(intent.kind, 'accepted', intent, intent.sentAt);
                        return;
                    }
                }
                if (submissionAction(intent.kind)) intent.acceptedJob = immutable(clone(body.job));
                state.writer.transaction(() => {
                    if (removalAction(intent.kind)) {
                        release(intent);
                        intent.status = 'confirmed';
                        fence(intent.targetId, true, intent.id);
                        return;
                    }
                    if (intent.kind === 'playlist.delete') {
                        release(intent);
                        intent.status = 'confirmed';
                        state.writer.fence(intent.targetId);
                        return;
                    }
                    const merged = state.acceptDownload(snapshot(body, intent));
                    const confirmed = state.writer.confirmed(intent.targetId);
                    if (!merged && confirmed?.[descriptor(intent).revision] === snapshot(body, intent)[descriptor(intent).revision]) {
                        markUnknown(intent);
                        return;
                    }
                    release(intent);
                    intent.status = 'confirmed';
                    state.writer.remove(intent.id);
                });
                if (intent.status === 'confirmed') {
                    if (playlistAction(intent.kind)) intent.acknowledgedRevision = body.revision;
                    const outcome = removalAction(intent.kind) && body.mutation.outcome === 'accepted' ? 'accepted' : 'confirmed';
                    emit(intent.kind, outcome, intent, intent.sentAt);
                    if (newerRemote && !bulkAction(intent.kind) && !removalAction(intent.kind) && !commandAction(intent.kind) && options.onNotice) {
                        try { options.onNotice(Object.freeze({ targetId: intent.targetId, message: `Your save was confirmed. Newer ${descriptor(intent).noun} changes are now shown.` })); }
                        catch (_) { /* A view notification cannot undo a committed save. */ }
                    }
                    intents.delete(intent.id);
                    dispatch(queueKey(intent), intent.targetId);
                }
                return;
            }
            if (validResult(body, intent, false)) {
                clearTimers(intent);
                const status = body.mutation.outcome;
                state.writer.transaction(() => {
                    state.acceptDownload(snapshot(body, intent));
                    const fieldErrors = userAction(intent.kind) && body.field_errors && typeof body.field_errors === 'object'
                        ? Object.fromEntries(Object.entries(body.field_errors).filter(([key, value]) => ['username', 'name', 'role', 'password'].includes(key) && typeof value === 'string')) : playlistAction(intent.kind) && body.field_errors && typeof body.field_errors === 'object'
                        ? Object.fromEntries(Object.entries(body.field_errors).filter(([key, value]) => ['name', 'download_ids', 'download_id'].includes(key) && typeof value === 'string')) : intent.kind === 'preference.set' && body.field_errors && typeof body.field_errors === 'object'
                        ? Object.fromEntries(Object.entries(body.field_errors).filter(([key, value]) => VDL.preferenceFields.includes(key) && typeof value === 'string')) : undefined;
                    update(intent, { status, fieldErrors, message: userAction(intent.kind) ? `${status === 'conflicted' ? 'User changed elsewhere. Review the current account before saving again.' : 'User change refused. ' + (typeof body.error === 'string' ? body.error : 'Correct the retained draft and submit again.')}` : connectionAction(intent.kind) ? `${status === 'conflicted' ? 'Connection changed. Review its current identity before revoking again.' : 'Revocation refused. ' + (typeof body.error === 'string' ? body.error : 'Review this connection before trying again.')}` : pairingAction(intent.kind) ? `Pairing request ${status === 'conflicted' ? 'changed. Review the current pairing before submitting again.' : 'refused. ' + (typeof body.error === 'string' ? body.error : 'Review the current pairing before trying again.')}` : bulkAction(intent.kind) ? `Clear request ${status === 'conflicted' ? 'changed. Review a new preview before confirming again.' : 'refused. ' + (typeof body.error === 'string' ? body.error : 'Review current eligibility before trying again.')}` : removalAction(intent.kind) ? `${status === 'conflicted' ? 'Entry changed. Review the current entry before removing it.' : 'Removal refused. ' + (typeof body.error === 'string' ? body.error : 'Review current eligibility before trying again.')}` : uploadAction(intent.kind) ? `Upload request refused. ${typeof body.error === 'string' ? body.error : 'Review its status before trying again.'}` : submissionAction(intent.kind) ? `Download request refused. ${typeof body.error === 'string' ? body.error : 'Review the retained input before submitting again.'}` : commandAction(intent.kind) ? `${status === 'conflicted' ? 'Download changed. Review its current attempt before submitting another command.' : 'Request refused. ' + (typeof body.error === 'string' ? body.error : 'Review the current eligibility before trying again.')}` : playlistAction(intent.kind) ? status === 'conflicted' ? 'Playlist changed elsewhere. Review the current version before submitting a new request.' : `Could not ${intent.kind === 'playlist.add' ? 'add to' : intent.kind === 'playlist.delete' ? 'delete' : 'save'} playlist. ${typeof body.error === 'string' ? body.error : 'Review the current state before submitting again.'}` : intent.kind === 'preference.set'
                        ? status === 'conflicted' ? 'Settings changed elsewhere. Review the current values, then save your draft explicitly.'
                            : `Could not save settings. ${typeof body.error === 'string' ? body.error : 'Correct the retained draft and save again.'}`
                        : status === 'conflicted' ? `${descriptor(intent).noun} changed elsewhere. Check the current state, then retry or dismiss.` : intent.kind === 'rename.set' ? `Could not rename. ${typeof body.error === 'string' ? body.error : 'Correct the name or retry.'}` : `Could not save ${descriptor(intent).noun}. Retry or dismiss it.` });
                });
                emit(intent.kind, status, intent, intent.sentAt);
                if (status === 'rejected') {
                    release(intent);
                    dispatch(queueKey(intent), intent.targetId);
                }
                return;
            }
            markUnknown(intent);
        }
        function markUnknown(intent) {
            clearTimers(intent);
            if (durableLibraryRemoval(intent) && intent.status === 'sending') {
                if (recoveries.has(intent.id)) return;
                if (!intent.autoChecked) {
                    // Keep the Library tile hidden while a lost acceptance can still be confirmed.
                    intent.autoChecked = true;
                    const attempt = intent.attempt;
                    recover(intent.id, { automatic: true }).then(() => {
                        if (intents.has(intent.id) && state.isAvailable(intent.targetId) && intent.attempt === attempt && intent.status === 'sending') markUnknown(intent);
                    });
                    return;
                }
            }
            const removalMessage = intent.expiredAbsence && intent.safeToResolve
                ? intent.message
                : 'Removal not confirmed. Check its status before recovering the original removal.';
            update(intent, { status: 'unconfirmed', message: userAction(intent.kind) ? 'Change not confirmed. Check the original request before submitting another change.' : connectionAction(intent.kind) ? 'Revocation not confirmed. Check the original request; this connection may still be active.' : pairingAction(intent.kind) ? intent.kind === 'pairing.create' ? 'Pairing request not confirmed. Check the original request before creating another code.' : 'Pairing invalidation not confirmed. The code may still be usable; check the original request.' : intent.kind === 'visibility.set' ? 'Visibility change not confirmed. Requested and last confirmed visibility are retained; check the original request.' : bulkAction(intent.kind) ? 'Clear request not confirmed. Check its status before recovering the original clear.' : removalAction(intent.kind) ? removalMessage : uploadAction(intent.kind) ? 'Upload request not confirmed. Check upload status before recovering the original request.' : submissionAction(intent.kind) ? 'Download request not confirmed. Check its status before recovering the original request.' : commandAction(intent.kind) ? 'Request not confirmed. Check its status before replaying.' : intent.kind === 'playlist.add' ? 'Add not confirmed. Check its status before replaying.' : intent.kind === 'playlist.delete' ? 'Delete not confirmed. Check its status before replaying.' : intent.kind === 'rename.set' ? 'Rename not confirmed. Check its status before replaying.' : 'Save not confirmed. Check its status before retrying.', delayed: true });
            emit(intent.kind, 'unconfirmed', intent, intent.sentAt);
        }
        async function transmit(intent, capturedEpoch) {
            const attempt = intent.attempt;
            try {
                const reply = await transport(clone(attempt));
                if (intent.attempt !== attempt) return;
                finishReply(intent, reply, capturedEpoch);
            } catch (_) {
                if (capturedEpoch === epoch && intent.attempt === attempt && intents.has(intent.id) && state.isAvailable(intent.targetId) && ['sending', 'unconfirmed'].includes(intent.status)) markUnknown(intent);
            }
            if (capturedEpoch === epoch && intent.status === 'unconfirmed' && !intent.autoChecked) {
                intent.autoChecked = true;
                recover(intent.id, { automatic: true });
            }
        }
        function dispatch(domainKey, targetId) {
            const queue = queues.get(domainKey);
            if (!queue?.length || !state.isAvailable(targetId)) return;
            const intent = intents.get(queue[0]);
            if (!intent || intent.status !== 'queued') return;
            const confirmed = state.writer.confirmed(targetId);
            if (!validActionRevision(intent, confirmed?.[descriptor(intent).revision])) return;
            if (commandAction(intent.kind) && confirmed.current_attempt_id !== intent.value.attempt_id) {
                update(intent, { status: 'conflicted', message: 'Download changed. Review its current attempt before submitting another command.' });
                emit(intent.kind, 'conflicted', intent, now());
                return;
            }
            const mutationId = `${Math.trunc(now() + timeOffset)}-${random()}`;
            if (!/^\d+-[a-f0-9]{32}$/.test(mutationId)) throw new Error('Invalid mutation identifier source');
            if (intent.kind === 'playlist.add') intent.basePlaylist = clone(confirmed.playlist);
            const libraryDelete = removalAction(intent.kind) && intent.value.scope === 'entry-and-files'
                && intent.viewToken === 'library-delete' && capabilities?.async_operations === 1 && capabilities?.library_delete_acceptance === 1;
            intent.attempt = Object.freeze({
                url: userAction(intent.kind) ? intent.kind === 'user.create' ? '/api/users' : `/api/users/${encodeURIComponent(targetId.slice(5))}` : connectionAction(intent.kind) ? `/api/extension/connections/${encodeURIComponent(targetId)}` : pairingAction(intent.kind) ? descriptor(intent).route : bulkAction(intent.kind) ? descriptor(intent).route : uploadAction(intent.kind) ? intent.kind === 'upload.register' ? '/api/upload' : `/api/upload/${encodeURIComponent(targetId)}/cancel` : submissionAction(intent.kind) ? '/api/download' : playlistAction(intent.kind) ? intent.kind === 'playlist.create' ? '/api/playlists' : `/api/playlists/${encodeURIComponent(targetId.slice(9))}${intent.kind === 'playlist.add' ? '/items' : ''}` : intent.kind === 'preference.set' ? '/api/preferences' : `/api/${descriptor(intent).route}/${encodeURIComponent(targetId)}`,
                method: descriptor(intent).method,
                body: immutable(userAction(intent.kind) ? { ...intent.value, client_mutation_id: mutationId, expected_revision: confirmed.user_revision } : connectionAction(intent.kind) ? { generation: intent.value.generation, client_mutation_id: mutationId, expected_revision: confirmed.connection_revision } : pairingAction(intent.kind) ? { ...intent.value, client_mutation_id: mutationId, expected_revision: confirmed.pairing_revision } : bulkAction(intent.kind) ? { scope_id: intent.value.scope_id, expected_revision: intent.value.revision, client_mutation_id: mutationId } : removalAction(intent.kind) ? { scope: intent.value.scope, client_mutation_id: mutationId, expected_revision: confirmed.removal_revision, ...(libraryDelete ? { mode: 'library-delete' } : {}) } : uploadAction(intent.kind) ? { ...intent.value, ...(intent.kind === 'upload.register' ? { id: targetId } : {}), client_mutation_id: mutationId } : submissionAction(intent.kind) ? { ...intent.value, client_mutation_id: mutationId } : commandAction(intent.kind) ? { client_mutation_id: mutationId, expected_revision: confirmed.command_revision, expected_attempt_id: intent.value.attempt_id } : playlistAction(intent.kind) ? { ...intent.value, client_mutation_id: mutationId, ...(intent.kind === 'playlist.create' ? {} : { expected_revision: intent.kind === 'playlist.replace' ? intent.expectedRevision : confirmed.playlist_revision }) } : { [descriptor(intent).field]: intent.value, client_mutation_id: mutationId, expected_revision: confirmed[descriptor(intent).revision] }),
            });
            intent.sentAt = now();
            update(intent, { status: 'sending' });
            armWait(intent);
            const capturedEpoch = epoch;
            Promise.resolve().then(() => { if (capturedEpoch === epoch && intents.has(intent.id)) { intent.transmitted = true; return transmit(intent, capturedEpoch); } });
        }
        function armWait(intent) {
            clearTimers(intent);
            const capturedEpoch = epoch;
            const delayedTimer = later(() => {
                if (capturedEpoch === epoch && intent.status === 'sending') update(intent, { delayed: true, message: `Still waiting for ${descriptor(intent).noun} confirmation.` });
            }, 5000);
            const timeoutTimer = later(() => {
                if (capturedEpoch !== epoch || intent.status !== 'sending') return;
                markUnknown(intent);
                if (!intent.autoChecked) { intent.autoChecked = true; recover(intent.id, { automatic: true }); }
            }, options.timeoutMs || 30000);
            timers.set(intent.id, [delayedTimer, timeoutTimer]);
        }
        async function read(request) {
            let timer;
            try {
                return await Promise.race([
                    transport(request),
                    new Promise((_, reject) => { timer = later(() => reject(new Error('Recovery check timed out')), options.timeoutMs || 30000); }),
                ]);
            } finally { if (timer !== undefined) cancel(timer); }
        }
        async function checkState(intent, capturedEpoch) {
            if (userAction(intent.kind)) {
                emit(intent.kind, 'reconciliation', intent, now());
                const reply = await read({ url: '/api/users', method: 'GET' });
                if (capturedEpoch !== epoch || !intents.has(intent.id) || !authorizedReply(reply, intent)) return false;
                if (reply.status !== 200 || !Array.isArray(reply.body?.users) || reply.body.users.some(user => !VDL.validManagedUser(user))) return false;
                if (intent.kind === 'user.create') return !!intent.expiredAbsence;
                const user = reply.body.users.find(value => String(value.id) === intent.targetId.slice(5));
                if (!user) { if (intent.expiredAbsence) options.onUserCurrentState?.({ target: intent.targetId, absent: true }); return !!intent.expiredAbsence; }
                options.onUserCurrentState?.({ target: intent.targetId, absent: false });
                return state.acceptDownload({ id: intent.targetId, user_revision: user.revision, user });
            }
            if (connectionAction(intent.kind)) {
                emit(intent.kind, 'reconciliation', intent, now());
                const reply = await read({ url: `/api/extension/connections/${encodeURIComponent(intent.targetId)}`, method: 'GET' });
                if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !authorizedReply(reply, intent)) return false;
                // Absence does not prove which request revoked the credential.
                if (reply.status === 404) {
                    if (!intent.expiredAbsence || reply.body?.error !== 'Unknown companion connection') return false;
                    options.onConnectionCurrentState?.({ id: intent.targetId, absent: true });
                    return true;
                }
                const accepted = reply.status === 200 && VDL.validConnectionState(reply.body?.connection)
                    && reply.body.connection.id === intent.targetId && reply.body.connection.generation === intent.value.generation
                    && state.acceptDownload(snapshot(reply.body, intent));
                if (accepted) options.onConnectionCurrentState?.({ id: intent.targetId, absent: false });
                return accepted;
            }
            if (pairingAction(intent.kind)) {
                emit(intent.kind, 'reconciliation', intent, now());
                const reply = await read({ url: '/api/extension/pairing-codes/current', method: 'GET' });
                if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !authorizedReply(reply, intent)) return false;
                return reply.status === 200 && VDL.validPairingState(reply.body?.pairing) && state.acceptDownload(snapshot(reply.body, intent));
            }
            // A missing live row cannot resolve a journal that may still own files.
            // After serialized expired absence, an authorized read can instead
            // establish current availability without confirming that removal.
            if (bulkAction(intent.kind)) {
                if (!intent.expiredAbsence) return false;
                const scope = intent.kind.split('.')[0];
                const view = options.currentBulkView?.(scope) || {};
                const page = Number.isSafeInteger(view.page) && view.page > 0 ? view.page : 1;
                const filter = typeof view.filter === 'string' ? view.filter : '';
                emit(intent.kind, 'reconciliation', intent, now());
                const reply = await read({ url: scope === 'history' ? `/api/history?page=${page}&page_size=20&filter=${encodeURIComponent(filter)}` : '/api/library?include_order=true', method: 'GET' });
                if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !authorizedReply(reply, intent)) return false;
                const body = reply.body;
                if (reply.status !== 200 || !body || !Array.isArray(body.items) || body.items.some(item => !item || typeof item.id !== 'string' || !item.id) || new Set(body.items.map(item => item.id)).size !== body.items.length) return false;
                if (scope === 'history' ? !Number.isSafeInteger(body.total) || body.total < 0 || !Number.isSafeInteger(body.page) || body.page < 1 || body.page_size !== 20 : !body.order || !['library', 'rotation'].includes(body.order.kind)) return false;
                let current = body;
                if (scope === 'library' && body.order.kind === 'rotation') {
                    emit(intent.kind, 'reconciliation', intent, now());
                    const catalog = await read({ url: '/api/library-catalog', method: 'GET' });
                    if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !authorizedReply(catalog, intent)) return false;
                    if (catalog.status !== 200 || !Array.isArray(catalog.body) || catalog.body.some(item => !item || typeof item.id !== 'string' || !item.id)) return false;
                    current = { ...body, catalog: catalog.body };
                }
                return !options.onBulkCurrentState || options.onBulkCurrentState(Object.freeze({ scope, intentId: intent.id, snapshot: immutable(clone(current)) })) === true;
            }
            if (removalAction(intent.kind) && !intent.expiredAbsence || submissionAction(intent.kind) || uploadAction(intent.kind)) return false;
            if (playlistAction(intent.kind)) {
                const id = state.writer.confirmed(intent.targetId)?.playlist?.id;
                if (!id) return false;
                const reply = await read({ url: `/api/playlists/${encodeURIComponent(id)}`, method: 'GET' });
                if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId) || !authorizedReply(reply, intent)) return false;
                return reply.status === 200 && reply.body?.id === id && state.acceptPlaylist(reply.body, {}, intent.targetId.slice(9));
            }
            if (removalAction(intent.kind) || intent.kind === 'visibility.set') emit(intent.kind, 'reconciliation', intent, now());
            const reply = await read({ url: intent.kind === 'preference.set' ? '/api/preferences' : `/api/downloads/${encodeURIComponent(intent.targetId)}/editable-state`, method: 'GET' });
            if (capturedEpoch !== epoch || !intents.has(intent.id) || !state.isAvailable(intent.targetId)) return false;
            if (!authorizedReply(reply, intent)) return false;
            const body = reply.body;
            if (removalAction(intent.kind)) {
                if (reply.status !== 200 || body?.id !== intent.targetId || !validRevision(body.removal_revision)) return false;
                const known = state.writer.confirmed(intent.targetId);
                // Ordinary collections publish a display basename, while the
                // targeted editable snapshot can carry the stored file path.
                // Compare the same representation without changing its revision.
                const current = typeof known?.filename === 'string' && !/[/\\]/.test(known.filename) && typeof body.filename === 'string'
                    ? { ...body, filename: body.display_filename || body.filename.split('/').pop().split('\\').pop() }
                    : body;
                return state.acceptDownload(current);
            }
            if (commandAction(intent.kind)) return reply.status === 200 && body?.id === intent.targetId && validRevision(body.command_revision) && state.acceptDownload(body);
            if (reply.status !== 200 || !body || String(body.id) !== intent.targetId || !validRevision(body[descriptor(intent).revision]) || (intent.kind === 'preference.set' ? !VDL.validPreferenceValues(body.values) : intent.kind === 'visibility.set' ? !VDL.validVisibilityState(body) : intent.kind === 'favorite.set' ? typeof body.favorite !== 'boolean' : intent.kind === 'rename.set' ? !(body.filename === null || typeof body.filename === 'string') || !(body.display_filename === null || typeof body.display_filename === 'string') : !canonical(body))) return false;
            if (intent.kind === 'visibility.set') return state.acceptDownload(snapshot(body, intent));
            state.acceptDownload(body);
            return true;
        }
        function submit(input) {
            if (!input || !Object.hasOwn(actions, input.kind)) return { accepted: false, reason: 'unsupported', message: 'This action is not available.' };
            if (!supported(input.kind)) return { accepted: false, reason: 'unsupported', message: 'Refresh this page to use immediate saving.' };
            const startedAt = now();
            const targetId = String(input.targetId);
            if (pairingAction(input.kind) && targetId !== 'pairing') return { accepted: false, reason: 'unavailable', message: 'This pairing scope is unavailable.' };
            if (bulkAction(input.kind) && targetId !== `bulk:${input.kind.split('.')[0]}`) return { accepted: false, reason: 'unavailable', message: 'This clear scope is unavailable.' };
            if (input.kind === 'preference.set' && targetId !== 'installation') return { accepted: false, reason: 'unavailable', message: 'This settings scope is unavailable.' };
            const model = state.selectDownload(targetId);
            if (!model || model.permissions?.[actions[input.kind].domain] === false) return { accepted: false, reason: 'unavailable', message: 'This entry is unavailable.' };
            if (!removalAction(input.kind) && Array.from(intents.values()).some(intent => intent.targetId === targetId && removalAction(intent.kind) && intent.status !== 'rejected')) return { accepted: false, reason: 'unresolved', message: 'Resolve the removal before changing this entry.' };
            if (input.kind === 'visibility.set' && model.can_manage_visibility !== true) return { accepted: false, reason: 'unavailable', message: 'Only the downloader or an administrator can change visibility.' };
            if (input.kind === 'rename.set' && (typeof model.filename !== 'string' || !model.filename || (model.status !== undefined && model.status !== 'finished'))) return { accepted: false, reason: 'unavailable', message: 'Only finished files can be renamed.' };
            if (!validActionRevision(input, model[actions[input.kind].revision]) || (input.kind.startsWith('tag.') && model.tag_identity_version !== VDL.tagIdentity.version)) return { accepted: false, reason: 'unsupported', message: `Refresh this page before saving ${actions[input.kind].noun}.` };
            let tag;
            try {
                if (input.kind === 'visibility.set' && !['public', 'private'].includes(input.value)) throw new Error('Visibility must be public or private.');
                if (input.kind === 'favorite.set' && typeof input.value !== 'boolean') throw new Error('Favorite must be true or false.');
                if (userAction(input.kind)) {
                    if (!targetId.startsWith('user:') || !input.value || typeof input.value !== 'object'
                            || Object.keys(input.value).some(key => !['username', 'name', 'role', 'suspended'].includes(key))
                            || ['username', 'name', 'role'].some(key => input.value[key] !== undefined && typeof input.value[key] !== 'string')
                            || input.value.suspended !== undefined && typeof input.value.suspended !== 'boolean') throw new Error('Capture valid user fields before submitting.');
                    tag = { key: 'user-administration', name: immutable(clone(input.value)) };
                } else if (connectionAction(input.kind)) {
                    if (!input.value || Object.keys(input.value).length !== 1 || !/^[a-f0-9]{32}$/.test(input.value.generation) || model.connection?.generation !== input.value.generation || model.connection.status !== 'connected') throw new Error('Review the current connection before revoking it.');
                    tag = { key: 'extension-connection', name: immutable(clone(input.value)) };
                } else if (pairingAction(input.kind)) {
                    if (!input.value || typeof input.value !== 'object' || (input.kind === 'pairing.create' ? Object.keys(input.value).length !== 0 : typeof input.value.generation !== 'string' || !input.value.generation || Object.keys(input.value).length !== 1)) throw new Error('Check the current pairing generation before submitting.');
                    tag = { key: 'extension-pairing', name: immutable(clone(input.value)) };
                } else if (bulkAction(input.kind)) {
                    if (!input.value || typeof input.value.scope_id !== 'string' || !input.value.scope_id || !validRevision(input.value.revision) || !Number.isSafeInteger(input.value.entries) || input.value.entries < 1 || Object.keys(input.value).some(key => !['scope_id', 'revision', 'entries'].includes(key))) throw new Error('Capture the confirmed preview before clearing.');
                    tag = { key: 'bulk-clear', name: immutable(clone(input.value)) };
                } else if (removalAction(input.kind)) {
                    if (!input.value || !['entry', 'entry-and-files', 'current-download-and-files'].includes(input.value.scope) || Object.keys(input.value).length !== 1) throw new Error('Capture the exact removal scope before submitting.');
                    tag = { key: 'entry-removal', name: immutable(clone(input.value)) };
                } else if (uploadAction(input.kind)) {
                    if (input.kind === 'upload.register') {
                        if (!/^[a-f0-9]{32}$/.test(targetId) || !input.value || typeof input.value.filename !== 'string' || !input.value.filename || !Number.isSafeInteger(input.value.filesize) || input.value.filesize <= 0 || Object.keys(input.value).some(key => !['filename', 'filesize'].includes(key))) throw new Error('Choose an available, non-empty file before uploading.');
                    } else {
                        const canonical = state.writer.confirmed(targetId)?.upload;
                        // Legacy registrations have shorter IDs. Their authorized
                        // canonical identity, rather than a new-ID format, owns Stop.
                        if (!VDL.validUploadState(canonical) || canonical.id !== targetId || !input.value || Object.keys(input.value).length !== 0) throw new Error('Check the authorized upload before stopping it.');
                    }
                    tag = { key: 'upload', name: immutable(clone(input.value)) };
                } else if (submissionAction(input.kind)) {
                    const optionalFields = ['format', 'filename', 'title'];
                    if (!targetId.startsWith('submission:') || !input.value || typeof input.value.url !== 'string' || !input.value.url.trim()
                            || Object.keys(input.value).some(key => key !== 'url' && !optionalFields.includes(key))
                            || optionalFields.some(key => input.value[key] !== undefined && typeof input.value[key] !== 'string')) {
                        throw new Error('Capture a URL and valid download options before submitting.');
                    }
                    if (utf8Bytes(input.value.url) > 8192 || ['format', 'filename'].some(key => utf8Bytes(input.value[key] || '') > (key === 'format' ? 4096 : 1024)) || utf8Bytes(JSON.stringify({ ...input.value, client_mutation_id: '0'.repeat(64) })) > 16384) throw new Error('The URL or download options are too long. Shorten the retained input before submitting.');
                    tag = { key: 'download-submission', name: immutable(clone(input.value)) };
                } else if (commandAction(input.kind)) {
                    if (!input.value || Object.keys(input.value).length !== 1 || !(input.value.attempt_id === null || typeof input.value.attempt_id === 'string' && input.value.attempt_id)) throw new Error('Capture the current download attempt before submitting a command.');
                    tag = { key: 'download-command', name: immutable(clone(input.value)) };
                } else if (playlistAction(input.kind)) {
                    if (!(input.kind === 'playlist.add' ? input.value && typeof input.value.download_id === 'string' && !!input.value.download_id && Object.keys(input.value).length === 1 : input.kind === 'playlist.delete' ? input.value && typeof input.value === 'object' && Object.keys(input.value).length === 0 : playlistValues(input.value)) || !targetId.startsWith('playlist:')) throw new Error('Capture the playlist name and ordered videos before saving.');
                    tag = { key: 'playlist', name: immutable(clone(input.value)) };
                } else if (input.kind === 'preference.set') {
                    if (!VDL.validPreferenceValues(input.value)) throw new Error('Capture every editable setting before saving.');
                    tag = { key: 'preferences', name: immutable(clone(input.value)) };
                } else if (input.kind === 'rename.set') {
                    if (typeof input.value !== 'string' || !input.value.trim() || /[/\\\x00]/.test(input.value) || ['.', '..'].includes(input.value.trim())) throw new Error('Enter a filename without path separators.');
                    tag = { key: 'rename', name: input.value.trim() };
                } else if (input.kind === 'visibility.set') tag = { key: 'visibility', name: input.value };
                else tag = input.kind === 'favorite.set' ? { key: 'favorite', name: input.value } : VDL.tagIdentity.normalize(input.value);
            }
            catch (error) { return { accepted: false, reason: 'validation', message: error.message }; }
            const domainKey = queueKey({ kind: input.kind, targetId });
            let queue = queues.get(domainKey) || [];
            if (userAction(input.kind) && Array.from(intents.values()).some(intent => intent.targetId === targetId && userAction(intent.kind)))
                return { accepted: false, reason: 'unresolved', message: 'Resolve the original user change before submitting another.' };
            if (connectionAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && connectionAction(intent.kind));
                if (existing) return { accepted: false, reason: 'unresolved', message: 'Resolve the original revocation before submitting another.' };
            }
            if (pairingAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && pairingAction(intent.kind));
                if (existing) return existing.kind === input.kind && JSON.stringify(existing.value) === JSON.stringify(tag.name) && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the original pairing request before submitting another.' };
            }
            if (bulkAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && bulkAction(intent.kind));
                if (existing) return JSON.stringify(existing.value) === JSON.stringify(tag.name) && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the original clear before confirming another.' };
                if (tag.name.scope_id !== model.bulk_scope || tag.name.revision !== model.bulk_revision) return { accepted: false, reason: 'unavailable', message: 'Review the current bound preview before confirming a clear.' };
            }
            if (removalAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && removalAction(intent.kind));
                if (existing) return existing.value.scope === tag.name.scope && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Review and resolve the original removal before submitting another.' };
                if (Array.from(intents.values()).some(intent => intent.targetId === targetId && !['rejected', 'conflicted'].includes(intent.status))) return { accepted: false, reason: 'unresolved', message: 'Resolve pending changes before removing this entry.' };
            }
            if (uploadAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && uploadAction(intent.kind));
                if (existing) return existing.kind === input.kind && JSON.stringify(existing.value) === JSON.stringify(tag.name)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the original upload request before sending another.' };
                if (input.kind === 'upload.register' && model.upload) return { accepted: false, reason: 'unavailable', message: 'This upload is already registered.' };
            }
            if (submissionAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && intent.kind === input.kind);
                if (existing) return JSON.stringify(existing.value) === JSON.stringify(tag.name) && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the original download request before submitting another one.' };
                if (model.submission_revision !== '0') return { accepted: false, reason: 'unavailable', message: 'Use a new submission identity for a later download.' };
            }
            if (commandAction(input.kind)) {
                if (input.kind === 'download.stop') {
                    for (const prior of Array.from(intents.values()).filter(intent => intent.targetId === targetId && intent.kind === 'download.pause' && !intent.transmitted && ['queued', 'sending'].includes(intent.status))) {
                        release(prior);
                        state.writer.remove(prior.id);
                        intents.delete(prior.id);
                    }
                    queue = queues.get(domainKey) || [];
                }
                const existing = Array.from(intents.values()).filter(intent => intent.targetId === targetId && commandAction(intent.kind));
                const duplicate = existing.find(intent => intent.kind === input.kind && intent.value.attempt_id === tag.name.attempt_id && !['rejected', 'conflicted'].includes(intent.status));
                if (duplicate) return { accepted: true, intentId: duplicate.id, duplicate: true };
                if (existing.length && !(input.kind === 'download.stop' && existing.every(intent => intent.kind === 'download.pause' && ['queued', 'sending', 'unconfirmed'].includes(intent.status)))) return { accepted: false, reason: 'unresolved', message: 'Resolve the current download request before submitting another command.' };
                if (model.current_attempt_id !== tag.name.attempt_id) return { accepted: false, reason: 'unavailable', message: 'This is an older attempt. Review the current download before trying again.' };
            }
            if (playlistAction(input.kind)) {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && playlistAction(intent.kind));
                if (existing) return existing.kind === input.kind && JSON.stringify(existing.value) === JSON.stringify(tag.name) && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the current playlist request before submitting another change.' };
            }
            if (input.kind === 'preference.set') {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && intent.kind === input.kind);
                if (existing) return equalPreferences(existing.value, tag.name) && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the current settings save before submitting another draft.' };
            }
            if (input.kind === 'visibility.set') {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && intent.kind === input.kind);
                if (existing) return existing.value === tag.name && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Review and resolve the current visibility change before submitting another.' };
            }
            if (input.kind === 'rename.set') {
                const existing = Array.from(intents.values()).find(intent => intent.targetId === targetId && intent.kind === 'rename.set');
                if (existing) return existing.value === tag.name && !['rejected', 'conflicted'].includes(existing.status)
                    ? { accepted: true, intentId: existing.id, duplicate: true }
                    : { accepted: false, reason: 'unresolved', message: 'Resolve the current rename before submitting another name.' };
            }
            if (Array.from(intents.values()).some(intent => input.kind.startsWith('tag.') && intent.targetId === targetId && descriptor(intent).domain === actions[input.kind].domain && intent.key === tag.key && intent.status === 'rejected')) return { accepted: false, reason: 'unresolved', message: 'Retry or dismiss the existing failed tag first.' };
            for (let index = queue.length - 1; index >= 0; index--) {
                const other = intents.get(queue[index]);
                if (other.key === tag.key) {
                    if (other.kind === input.kind && (input.kind !== 'favorite.set' || other.value === input.value)) return { accepted: true, intentId: other.id, duplicate: true };
                    break;
                }
            }
            const satisfied = input.kind === 'visibility.set' ? model.visibility === input.value : userAction(input.kind) || connectionAction(input.kind) || pairingAction(input.kind) || bulkAction(input.kind) || removalAction(input.kind) || uploadAction(input.kind) || submissionAction(input.kind) || commandAction(input.kind) || playlistAction(input.kind) ? false : input.kind === 'preference.set' ? equalPreferences(model.values, tag.name) : input.kind === 'rename.set' ? tag.name === String(model.display_filename || model.filename || '').split('/').pop().split('\\').pop() : input.kind === 'favorite.set' ? model.favorite === input.value : (input.kind === 'tag.add') === model.tag_items.some(item => item.key === tag.key);
            if (satisfied) return { accepted: true, intentId: null, settled: true };
            const unresolved = Array.from(intents.values()).filter(intent => intent.status !== 'confirmed' && intent.status !== 'resolved');
            if (unresolved.filter(intent => queueKey(intent) === domainKey).length >= 32 || unresolved.length + Math.max(0, options.additionalPendingCount?.() || 0) >= 128) return { accepted: false, reason: 'limit', message: 'Too many pending edits. Resolve existing edits before adding more.' };
            if (input.kind === 'playlist.replace' && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) return { accepted: false, reason: 'validation', message: 'Open the current playlist before saving.' };
            const intent = { expectedRevision: input.expectedRevision, id: `intent-${++sequence}`, kind: input.kind, targetId, key: tag.key, value: tag.name, viewToken: input.viewToken, status: 'queued', epoch };
            intents.set(intent.id, intent);
            queue.push(intent.id);
            queues.set(domainKey, queue);
            state.writer.put(presentation(intent));
            emit(intent.kind, 'presented', intent, startedAt);
            dispatch(domainKey, targetId);
            return { accepted: true, intentId: intent.id };
        }
        function replayAttempt(intent, capturedEpoch) {
            update(intent, { status: 'sending', message: connectionAction(intent.kind) ? 'Checking the original revocation…' : bulkAction(intent.kind) ? 'Checking the original clear…' : removalAction(intent.kind) ? 'Checking the original removal…' : submissionAction(intent.kind) || commandAction(intent.kind) ? 'Checking the original request…' : 'Checking the original save…', delayed: false });
            armWait(intent);
            transmit(intent, capturedEpoch);
        }

        async function recover(id, recoveryOptions = {}) {
            const intent = intents.get(id);
            if (!intent?.attempt) return false;
            const checkingAcceptance = recoveryOptions.automatic && intent.status === 'sending' && durableLibraryRemoval(intent);
            if (intent.status !== 'unconfirmed' && !checkingAcceptance) return false;
            if (recoveries.has(id)) return recoveries.get(id);
            if (recoveries.size >= 4) return false;
            const capturedEpoch = epoch;
            const attempt = intent.attempt;
            const work = (async () => {
                try {
                    if (userAction(intent.kind) || connectionAction(intent.kind) || pairingAction(intent.kind) || intent.kind === 'visibility.set' || bulkAction(intent.kind) || removalAction(intent.kind) || uploadAction(intent.kind) || submissionAction(intent.kind) || commandAction(intent.kind)) emit(intent.kind, 'reconciliation', intent, now());
                    const statusUrl = `/api/mutations/${encodeURIComponent(attempt.body.client_mutation_id)}`;
                    const reply = await read({ url: statusUrl, method: 'GET' });
                    if (capturedEpoch !== epoch || intent.attempt !== attempt || !intents.has(id) || !state.isAvailable(intent.targetId)) return false;
                    if (!authorizedReply(reply, intent, true)) return false;
                    if (reply.status !== 404) {
                        finishReply(intent, reply, capturedEpoch);
                        if (recoveryOptions.replay && intent.status === 'unconfirmed'
                                && ['library.clear', 'entry.remove', 'rename.set'].includes(intent.kind)
                                && reply.body?.operation_status === 'interrupted' && reply.body.status_url === statusUrl) {
                            replayAttempt(intent, capturedEpoch);
                        }
                        return intent.status === 'confirmed' || intent.status === 'rejected' || intent.status === 'conflicted';
                    }
                    if (reply.body?.error !== 'Mutation unavailable' || typeof reply.body.final !== 'boolean') return false;
                    if (bulkAction(intent.kind) && reply.body.final === true) {
                        intent.expiredAbsence = true;
                        intent.safeToResolve = false;
                        update(intent, { message: 'Clear outcome unavailable after expiry. Checking the current authorized state before resolution…' });
                        const checked = await checkState(intent, capturedEpoch);
                        if (capturedEpoch === epoch && intents.has(id)) {
                            intent.safeToResolve = checked;
                            update(intent, { message: checked ? 'Clear outcome unavailable after expiry. Current authorized state checked; review it before explicitly using the current state. This does not confirm the clear.' : 'Clear outcome unavailable after expiry. Could not check the current authorized state. Check again before resolving this request.' });
                        }
                    } else if ((userAction(intent.kind) || connectionAction(intent.kind) || intent.kind === 'visibility.set' || pairingAction(intent.kind)) && reply.body.final === true) {
                        intent.expiredAbsence = true;
                        intent.safeToResolve = false;
                        const checked = await checkState(intent, capturedEpoch);
                        if (checked && capturedEpoch === epoch && intents.has(id)) {
                            intent.safeToResolve = true;
                            update(intent, { message: userAction(intent.kind) ? 'Change not confirmed. The expired request cannot execute again; review the current account before resolving.' : connectionAction(intent.kind) ? 'Revocation not confirmed. Current authorized connection status checked after expiry. Review it before using the current state.' : pairingAction(intent.kind) ? 'Pairing request not confirmed. Current authorized pairing checked after expiry. Review it before using the current state.' : 'Visibility change not confirmed. Current authorized visibility checked after expiry. Review it before using the current state.' });
                        }
                    } else if (removalAction(intent.kind) && reply.body.final === true) {
                        intent.expiredAbsence = true;
                        const checked = await checkState(intent, capturedEpoch);
                        if (checked && capturedEpoch === epoch && intents.has(id)) {
                            intent.safeToResolve = true;
                            update(intent, { message: 'Removal outcome unavailable after expiry. The current authorized entry is shown; review it before resolving this request.' });
                        }
                    } else {
                        if (reply.body.final === true) intent.safeToResolve = true;
                        if (!removalAction(intent.kind) && !recoveryOptions.automatic && !recoveryOptions.replay) await checkState(intent, capturedEpoch);
                    }
                    if (capturedEpoch !== epoch || intent.attempt !== attempt || !intents.has(id) || !state.isAvailable(intent.targetId)) return false;
                    const current = state.writer.confirmed(intent.targetId);
                    if (!userAction(intent.kind) && !connectionAction(intent.kind) && !bulkAction(intent.kind) && !removalAction(intent.kind) && !uploadAction(intent.kind) && !commandAction(intent.kind) && !['rename.set', 'playlist.create', 'download.submit'].includes(intent.kind) && current && BigInt(current[descriptor(intent).revision]) > BigInt(intent.attempt.body.expected_revision)) intent.safeToResolve = true;
                    if (recoveryOptions.replay && !reply.body?.final && now() + timeOffset - Number(intent.attempt.body.client_mutation_id.split('-')[0]) <= 86400000) {
                        replayAttempt(intent, capturedEpoch);
                    }
                    return false;
                } catch (_) { return false; }
                finally { recoveries.delete(id); }
            })();
            recoveries.set(id, work);
            return work;
        }
        function resolve(id) {
            const intent = intents.get(id);
            if (!intent || intent.status === 'sending') return false;
            if (intent.status === 'unconfirmed') {
                const current = state.writer.confirmed(intent.targetId);
                if (!intent.safeToResolve && !(!userAction(intent.kind) && !connectionAction(intent.kind) && !bulkAction(intent.kind) && !removalAction(intent.kind) && !uploadAction(intent.kind) && !commandAction(intent.kind) && !['rename.set', 'playlist.create', 'download.submit'].includes(intent.kind) && current && BigInt(current[descriptor(intent).revision]) > BigInt(intent.attempt.body.expected_revision))) return false;
            }
            if (bulkAction(intent.kind) && intent.status === 'unconfirmed' && options.canResolveBulkState && options.canResolveBulkState(intent.id) !== true) {
                intent.safeToResolve = false;
                update(intent, { message: 'The current view changed after the authorized check. Check the clear again before using the current state.' });
                return false;
            }
            release(intent);
            state.writer.remove(id);
            intents.delete(id);
            dispatch(queueKey(intent), intent.targetId);
            return true;
        }
        function retry(id) {
            const intent = intents.get(id);
            if (!intent || !['rejected', 'conflicted'].includes(intent.status) || intent.checking) return { accepted: false, reason: 'unconfirmed' };
            if (userAction(intent.kind) || connectionAction(intent.kind) || pairingAction(intent.kind) || bulkAction(intent.kind) || removalAction(intent.kind) || uploadAction(intent.kind) || submissionAction(intent.kind) || commandAction(intent.kind) || ['preference.set', 'visibility.set'].includes(intent.kind) || playlistAction(intent.kind)) return { accepted: false, reason: 'review_required', message: commandAction(intent.kind) ? 'Review the current download attempt before submitting a new command.' : 'Review current settings, then save the draft explicitly.' };
            const wasConflict = intent.status === 'conflicted';
            function enqueue() {
                state.writer.transaction(() => {
                    if (!wasConflict) {
                        // A deliberate retry is a new operation after later queued work.
                        intents.delete(id);
                        intents.set(id, intent);
                        state.writer.remove(id);
                    }
                    const queue = queues.get(queueKey(intent)) || [];
                    if (!queue.includes(id)) queue.push(id);
                    queues.set(queueKey(intent), queue);
                    intent.attempt = null;
                    intent.autoChecked = false;
                    intent.safeToResolve = false;
                    intent.delayed = false;
                    update(intent, { status: 'queued', message: '' });
                });
                dispatch(queueKey(intent), intent.targetId);
            }
            if (wasConflict) {
                intent.checking = true;
                const capturedEpoch = epoch;
                update(intent, { message: `Checking current ${descriptor(intent).noun} before retrying…` });
                checkState(intent, capturedEpoch).then(checked => {
                    intent.checking = false;
                    if (checked && capturedEpoch === epoch && intents.has(id)) {
                        const current = state.writer.confirmed(intent.targetId);
                        if (intent.kind === 'rename.set' && (!current?.filename || current.permissions?.rename === false || (current.status !== undefined && current.status !== 'finished'))) {
                            release(intent);
                            update(intent, { status: 'rejected', message: 'Only finished files can be renamed. The requested name is retained.' });
                        } else enqueue();
                    }
                }).catch(() => {
                    intent.checking = false;
                    if (capturedEpoch === epoch && intents.has(id)) update(intent, { message: `Could not check current ${descriptor(intent).noun}. Try checking again.` });
                });
            } else enqueue();
            return { accepted: true, intentId: id };
        }
        return Object.freeze({
            setCapabilities, submit, recover, resolve, retry, reset, fence,
            status(id) { const intent = intents.get(id); return intent ? Object.freeze(clone(presentation(intent))) : null; },
            hasPending() { return Array.from(intents.values()).some(intent => active.has(intent.status) || intent.status === 'rejected'); },
            pending() { return Object.freeze(Array.from(intents.values(), intent => Object.freeze(clone(presentation(intent))))); },
        });
    }
    VDL.createMutations = createMutations;
})(typeof window === 'undefined' ? globalThis : window);
