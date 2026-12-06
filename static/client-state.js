(function (root) {
    'use strict';
    const VDL = root.VDL = root.VDL || {};
    const copy = value => JSON.parse(JSON.stringify(value));
    function copyDownload(download) {
        if (typeof download.formats !== 'string') return copy(download);
        // The stored format list is already serialized and strings are immutable.
        const { formats, ...fields } = download;
        return { ...copy(fields), formats };
    }
    function freeze(value) {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
            Object.values(value).forEach(freeze);
            Object.freeze(value);
        }
        return value;
    }
    const revision = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
    const validVisibilityState = value => !!value && ['public', 'private'].includes(value.visibility)
        && revision(value.visibility_revision) && typeof value.can_manage_visibility === 'boolean'
        && typeof value.can_delete === 'boolean' && !!value.permissions
        && ['tags', 'favorite', 'rename', 'visibility'].every(key => typeof value.permissions[key] === 'boolean');
    const validManagedUser = value => !!value && Number.isSafeInteger(value.id) && value.id > 0
        && revision(value.revision) && (value.removed === true
            ? Object.keys(value).every(key => ['id', 'revision', 'removed'].includes(key))
            : typeof value.username === 'string' && typeof value.name === 'string'
                && Array.isArray(value.roles) && value.roles.every(role => typeof role === 'string')
                && typeof value.suspended === 'boolean');
    const validConnectionState = value => !!value && typeof value.id === 'string' && !!value.id
        && typeof value.generation === 'string' && /^[a-f0-9]{32}$/.test(value.generation)
        && revision(value.revision) && ['connected', 'revoked'].includes(value.status)
        && Object.keys(value).every(key => ['id', 'generation', 'status', 'revision'].includes(key));
    const validPairingState = value => !!value && revision(value.revision)
        && ['none', 'available', 'invalidated', 'expired', 'consumed', 'interrupted'].includes(value.status)
        && (value.generation === null || typeof value.generation === 'string' && !!value.generation)
        && (value.expires_at === null || Number.isSafeInteger(value.expires_at))
        && (value.status === 'none' ? value.generation === null : value.generation !== null)
        && (value.status !== 'available' || value.expires_at > 0)
        && Object.keys(value).every(key => ['generation', 'status', 'expires_at', 'revision'].includes(key));
    const uploadPhases = new Set(['registered', 'transferring', 'processing', 'published', 'cancelled', 'failed']);
    const validUploadState = value => !!value && typeof value.id === 'string' && !!value.id
        && revision(value.revision) && BigInt(value.revision) > 0n && uploadPhases.has(value.phase)
        && typeof value.attempt_id === 'string' && !!value.attempt_id
        && ['starting', 'downloading', 'paused', 'finished', 'error', 'cancelled', 'interrupted'].includes(value.download_status)
        && Number.isSafeInteger(value.downloaded_bytes) && value.downloaded_bytes >= 0
        && Number.isSafeInteger(value.total_bytes) && value.total_bytes > 0
        && value.downloaded_bytes <= value.total_bytes
        && (value.phase !== 'published' || value.download_status === 'finished')
        && (value.phase !== 'cancelled' || value.download_status === 'cancelled');
    const sharedPreferenceFields = [
        'download_dir', 'format', 'history_page_size', 'max_concurrent',
        'max_concurrent_per_host', 'max_total_download_mbps', 'player_mode',
        'start_fullscreen', 'skip_video_edges', 'library_rotation_enabled',
        'library_rotation_hours', 'shuffle_min_height',
        'shuffle_min_duration_minutes', 'theme',
    ];
    const loggingPreferenceFields = ['log_level', 'log_retention_days'];
    const preferenceFields = Object.freeze([...sharedPreferenceFields, ...loggingPreferenceFields]);
    const preferenceValues = value => !!value && typeof value === 'object'
        && !Array.isArray(value) && sharedPreferenceFields.every(key => typeof value[key] === 'string')
        && (Object.keys(value).length === sharedPreferenceFields.length
            || (Object.keys(value).length === preferenceFields.length
                && loggingPreferenceFields.every(key => typeof value[key] === 'string')));
    const samePreferences = (left, right) => preferenceFields.every(key => left[key] === right[key]);
    function createClientState() {
        const downloads = new Map();
        const intents = new Map();
        const fences = new Map();
        const removed = new Set();
        const legacySecurity = new Map();
        const collections = new Map();
        const editOrders = new Map();
        const listeners = new Set();
        let epoch = 0;
        let generation = 0;
        let depth = 0;
        let changed = new Set();
        function notify(id) {
            changed.add(String(id));
            if (!depth) flush();
        }
        function flush() {
            if (!changed.size) return;
            const ids = Object.freeze(Array.from(changed));
            changed = new Set();
            listeners.forEach(listener => listener(ids));
        }
        function transaction(callback) {
            depth++;
            try { return callback(); }
            finally { if (!--depth) flush(); }
        }
        function acceptDownload(snapshot, context = {}) {
            if (!snapshot || snapshot.id == null || (context.epoch !== undefined && context.epoch !== epoch)) return false;
            if (snapshot.tags_revision !== undefined && (!revision(snapshot.tags_revision) || !Array.isArray(snapshot.tags) || !Array.isArray(snapshot.tag_items) || snapshot.tags.length !== snapshot.tag_items.length || snapshot.tag_items.some((tag, index) => !tag || typeof tag.key !== 'string' || typeof tag.name !== 'string' || tag.name !== snapshot.tags[index]) || new Set(snapshot.tag_items.map(tag => tag.key)).size !== snapshot.tag_items.length)) return false;
            if (snapshot.user_revision !== undefined && (!revision(snapshot.user_revision) || !(snapshot.user === null && snapshot.user_revision === '0' || validManagedUser(snapshot.user) && snapshot.user.revision === snapshot.user_revision))) return false;
            if (snapshot.connection_revision !== undefined && (!validConnectionState(snapshot.connection) || snapshot.connection.id !== String(snapshot.id) || snapshot.connection.revision !== snapshot.connection_revision)) return false;
            if (snapshot.pairing_revision !== undefined && (String(snapshot.id) !== 'pairing' || !validPairingState(snapshot.pairing) || snapshot.pairing.revision !== snapshot.pairing_revision)) return false;
            if (snapshot.bulk_revision !== undefined && (!revision(snapshot.bulk_revision) || !['bulk:history', 'bulk:library'].includes(String(snapshot.id)) || typeof snapshot.bulk_scope !== 'string')) return false;
            if (snapshot.removal_revision !== undefined && !revision(snapshot.removal_revision)) return false;
            if (snapshot.command_revision !== undefined && (!revision(snapshot.command_revision) || !(snapshot.current_attempt_id === null || typeof snapshot.current_attempt_id === 'string' && snapshot.current_attempt_id))) return false;
            if (Object.hasOwn(snapshot, 'job_id') && !(snapshot.job_id === null || typeof snapshot.job_id === 'string' && snapshot.job_id)) return false;
            if (snapshot.visibility_revision !== undefined && !validVisibilityState(snapshot)) return false;
            if (snapshot.favorite_revision !== undefined && (!revision(snapshot.favorite_revision) || typeof snapshot.favorite !== 'boolean')) return false;
            if (snapshot.rename_revision !== undefined && (!revision(snapshot.rename_revision) || !(snapshot.filename === null || typeof snapshot.filename === 'string') || !(snapshot.display_filename == null || typeof snapshot.display_filename === 'string'))) return false;
            if (snapshot.preferences_revision !== undefined && (String(snapshot.id) !== 'installation' || !revision(snapshot.preferences_revision) || !preferenceValues(snapshot.values))) return false;
            if (snapshot.submission_revision !== undefined && (!revision(snapshot.submission_revision) || !String(snapshot.id).startsWith('submission:') || !(snapshot.submission === null || snapshot.submission && typeof snapshot.submission.id === 'string' && snapshot.submission.job?.download_id === snapshot.submission.id && typeof snapshot.submission.job.id === 'string' && typeof snapshot.submission.job.attempt_id === 'string'))) return false;
            if (snapshot.upload_revision !== undefined && (!revision(snapshot.upload_revision) || !(snapshot.upload === null && snapshot.upload_revision === '0' || validUploadState(snapshot.upload) && snapshot.upload.id === String(snapshot.id) && snapshot.upload.revision === snapshot.upload_revision))) return false;
            const id = String(snapshot.id);
            if (removed.has(id)) return false;
            const fence = fences.get(id);
            if (fence !== undefined) {
                if (!context.authoritative || context.generation === undefined || context.generation < fence) return false;
                fences.delete(id);
            }
            const old = downloads.get(id);
            if (snapshot.playlist_revision !== undefined && (!Number.isSafeInteger(snapshot.playlist_revision) || snapshot.playlist_revision < 0 || !snapshot.playlist || !Array.isArray(snapshot.playlist.items))) return false;
            if (old && revision(old.bulk_revision) && snapshot.bulk_revision !== undefined) {
                if (snapshot.bulk_scope !== old.bulk_scope && context.bulkPreview !== true) return false;
                if (snapshot.bulk_scope === old.bulk_scope && BigInt(snapshot.bulk_revision) < BigInt(old.bulk_revision)) return false;
            }
            const next = { ...(old || {}), ...copyDownload(snapshot), id };
            if (old && revision(old.user_revision)) {
                if (!revision(snapshot.user_revision) || BigInt(snapshot.user_revision) < BigInt(old.user_revision)) {
                    next.user_revision = old.user_revision; next.user = old.user;
                } else if (snapshot.user_revision === old.user_revision && JSON.stringify(snapshot.user) !== JSON.stringify(old.user)) return false;
            }
            if (old && revision(old.connection_revision)) {
                if (!revision(snapshot.connection_revision) || BigInt(snapshot.connection_revision) < BigInt(old.connection_revision)) {
                    next.connection_revision = old.connection_revision; next.connection = old.connection;
                } else if (snapshot.connection.generation !== old.connection.generation
                        || snapshot.connection_revision === old.connection_revision && snapshot.connection.status !== old.connection.status) return false;
            }
            if (old && revision(old.pairing_revision)) {
                if (!revision(snapshot.pairing_revision) || BigInt(snapshot.pairing_revision) < BigInt(old.pairing_revision)) {
                    next.pairing_revision = old.pairing_revision; next.pairing = old.pairing;
                } else if (snapshot.pairing_revision === old.pairing_revision && ['generation', 'status', 'expires_at', 'revision'].some(key => snapshot.pairing[key] !== old.pairing[key])) return false;
            }
            if (old && revision(old.removal_revision) && (!revision(snapshot.removal_revision) || BigInt(snapshot.removal_revision) < BigInt(old.removal_revision))) next.removal_revision = old.removal_revision;
            if (old && revision(old.upload_revision)) {
                if (!revision(snapshot.upload_revision) || BigInt(snapshot.upload_revision) < BigInt(old.upload_revision)) {
                    next.upload_revision = old.upload_revision;
                    next.upload = old.upload;
                    if (old.upload && Object.hasOwn(snapshot, 'upload_revision')) for (const field of ['status', 'filename', 'downloaded_bytes', 'total_bytes', 'progress']) {
                        if (Object.hasOwn(old, field)) next[field] = old[field];
                        else delete next[field];
                    }
                } else if (old.upload && snapshot.upload && old.upload.attempt_id !== snapshot.upload.attempt_id) return false;
                else if (old.upload && snapshot.upload_revision === old.upload_revision && (old.upload.phase !== snapshot.upload?.phase || old.upload.download_status !== snapshot.upload?.download_status)) return false;
                else if (old.upload && snapshot.upload && old.upload.phase === snapshot.upload.phase && old.upload.downloaded_bytes > snapshot.upload.downloaded_bytes) {
                    next.upload.downloaded_bytes = old.upload.downloaded_bytes;
                    if (Object.hasOwn(old, 'downloaded_bytes')) next.downloaded_bytes = old.downloaded_bytes;
                }
            }
            if (old && revision(old.submission_revision)) {
                if (!revision(snapshot.submission_revision) || BigInt(snapshot.submission_revision) < BigInt(old.submission_revision)) {
                    next.submission_revision = old.submission_revision;
                    next.submission = old.submission;
                } else if (old.submission && (snapshot.submission?.id !== old.submission.id || snapshot.submission?.job.id !== old.submission.job.id || snapshot.submission?.job.attempt_id !== old.submission.job.attempt_id)) return false;
            }
            if (old && revision(old.tags_revision)) {
                if (!revision(snapshot.tags_revision) || BigInt(snapshot.tags_revision) < BigInt(old.tags_revision)) {
                    next.tags = old.tags;
                    next.tag_items = old.tag_items;
                    next.tags_revision = old.tags_revision;
                    next.tag_identity_version = old.tag_identity_version;
                } else if (snapshot.tags_revision === old.tags_revision && (snapshot.tag_items.length !== old.tag_items.length || snapshot.tag_items.some((tag, index) => tag.key !== old.tag_items[index].key || tag.name !== old.tag_items[index].name))) {
                    // Equal revision with different data is a protocol violation, never a new truth.
                    return false;
                }
            }
            if (old && revision(old.command_revision)) {
                if (!revision(snapshot.command_revision) || BigInt(snapshot.command_revision) < BigInt(old.command_revision)) {
                    next.command_revision = old.command_revision;
                    next.current_attempt_id = old.current_attempt_id;
                    if (Object.hasOwn(old, 'job_id')) next.job_id = old.job_id;
                    else delete next.job_id;
                    // Worker fields from an earlier execution cannot re-enable
                    // controls or replace the current generation's progress.
                    if (Object.hasOwn(snapshot, 'current_attempt_id') && snapshot.current_attempt_id !== old.current_attempt_id) {
                        for (const field of ['status', 'progress', 'speed', 'eta', 'measured_speed', 'slow_download', 'downloaded_bytes', 'total_bytes', 'filesize', 'resolution', 'finished_at', 'filename', 'display_filename', 'title',
                            'can_start', 'can_pause', 'start_pending', 'pause_pending', 'pause_releases_slot']) {
                            if (Object.hasOwn(old, field)) next[field] = old[field];
                            else delete next[field];
                        }
                    }
                } else if (snapshot.command_revision === old.command_revision && snapshot.current_attempt_id !== old.current_attempt_id) return false;
                else if (snapshot.current_attempt_id !== old.current_attempt_id) {
                    if (!Object.hasOwn(snapshot, 'job_id')) delete next.job_id;
                    if (!Object.hasOwn(snapshot, 'measured_speed')) {
                        next.measured_speed = null;
                        next.slow_download = false;
                    }
                }
            }
            if (old && legacySecurity.has(id) && !revision(snapshot.visibility_revision)
                    && (context.generation === undefined || context.generation < legacySecurity.get(id))) {
                for (const field of ['visibility', 'can_manage_visibility', 'can_delete', 'permissions']) {
                    if (Object.hasOwn(old, field)) next[field] = old[field];
                    else delete next[field];
                }
            }
            if (old && revision(old.visibility_revision)) {
                const securityFields = ['visibility', 'visibility_revision', 'can_manage_visibility', 'can_delete', 'permissions'];
                if (!revision(snapshot.visibility_revision) || BigInt(snapshot.visibility_revision) < BigInt(old.visibility_revision)) {
                    for (const field of securityFields) next[field] = old[field];
                } else if (snapshot.visibility_revision === old.visibility_revision) {
                    if (snapshot.visibility !== old.visibility) return false;
                    // A same-revision callback cannot restore authority removed
                    // by a newer authorization check.
                    next.can_manage_visibility = old.can_manage_visibility && snapshot.can_manage_visibility;
                    next.can_delete = old.can_delete && snapshot.can_delete;
                    next.permissions = Object.fromEntries(Object.keys(old.permissions).map(key => [key, key === 'rename' && next.status !== undefined ? next.status === 'finished' : old.permissions[key] && snapshot.permissions[key]]));
                }
            }
            if (old && revision(old.favorite_revision)) {
                if (!revision(snapshot.favorite_revision) || BigInt(snapshot.favorite_revision) < BigInt(old.favorite_revision)) {
                    next.favorite = old.favorite;
                    next.favorite_revision = old.favorite_revision;
                } else if (snapshot.favorite_revision === old.favorite_revision && snapshot.favorite !== old.favorite) {
                    return false;
                }
            }
            if (old && revision(old.rename_revision)) {
                if (!revision(snapshot.rename_revision) || BigInt(snapshot.rename_revision) < BigInt(old.rename_revision)) {
                    for (const field of ['filename', 'display_filename', 'rename_revision']) next[field] = old[field];
                } else if (snapshot.rename_revision === old.rename_revision && (snapshot.filename !== old.filename || snapshot.display_filename !== old.display_filename)) {
                    return false;
                }
            }
            if (old && revision(old.preferences_revision)) {
                if (!revision(snapshot.preferences_revision) || BigInt(snapshot.preferences_revision) < BigInt(old.preferences_revision)) {
                    next.values = old.values;
                    next.preferences_revision = old.preferences_revision;
                } else if (snapshot.preferences_revision === old.preferences_revision && !samePreferences(snapshot.values, old.values)) {
                    return false;
                }
            }
            if (old && Number.isSafeInteger(old.playlist_revision)) {
                if (!Number.isSafeInteger(snapshot.playlist_revision) || snapshot.playlist_revision < old.playlist_revision) {
                    next.playlist = old.playlist;
                    next.playlist_revision = old.playlist_revision;
                } else if (snapshot.playlist_revision === old.playlist_revision) {
                    if (snapshot.playlist.name !== old.playlist.name || snapshot.playlist.items.length !== old.playlist.items.length || snapshot.playlist.items.some((item, index) => item.id !== null && old.playlist.items[index].id !== null && item.id !== old.playlist.items[index].id)) return false;
                    // Visibility can redact a member without advancing playlist
                    // revision. Retain that redaction against older callbacks.
                    next.playlist.items = next.playlist.items.map((item, index) => old.playlist.items[index].id === null ? copy(old.playlist.items[index]) : item);
                    const visible = new Set(next.playlist.items.map(item => item.id).filter(Boolean));
                    next.playlist.member_ids = next.playlist.items.map(item => item.id);
                    next.playlist.mosaic_ids = (next.playlist.mosaic_ids || []).filter(id => visible.has(id));
                    if (next.playlist.progress && !visible.has(next.playlist.progress.download_id)) next.playlist.progress = null;
                }
            }
            if (next.playlist && next.playlist !== old?.playlist) {
                const knownProgress = old?.playlist?.progress;
                const receivedProgress = next.playlist.progress;
                const knownSequence = knownProgress?.write_sequence;
                const receivedSequence = Number.isSafeInteger(receivedProgress?.write_sequence) ? receivedProgress.write_sequence : -1;
                const knownPosition = next.playlist.items.findIndex(item => item.id !== null && item.id === knownProgress?.download_id);
                // Progress writes have their own sequence and can outlive a
                // metadata response. Keep newer progress only while its member
                // remains visible in the accepted membership and order.
                if (Number.isSafeInteger(knownSequence) && knownSequence >= 0 && knownSequence > receivedSequence && knownPosition !== -1) {
                    next.playlist.progress = copy(knownProgress);
                }
                const position = next.playlist.items.findIndex(item => item.id !== null && item.id === next.playlist.progress?.download_id);
                if (position === -1) next.playlist.progress = null;
                next.playlist.resume_position = Math.max(0, position);
            }
            downloads.set(id, freeze(next));
            notify(id);
            return true;
        }
        function selectDownload(value) {
            const id = String(value);
            const download = downloads.get(id);
            if (!download || fences.has(id)) return null;
            let favorite = Boolean(download.favorite);
            const favoriteIntents = [];
            const connectionIntents = [];
            const visibilityIntents = [];
            const renameIntents = [];
            const preferenceIntents = [];
            const playlistIntents = [];
            const commandIntents = [];
            const submissionIntents = [];
            const uploadIntents = [];
            const removalIntents = [];
            const bulkIntents = [];
            const pairingIntents = [];
            let pendingRenameFilename = null;
            const chips = new Map();
            for (const tag of download.tag_items || (download.tags || []).map(name => VDL.tagIdentity.normalize(name))) {
                chips.set(tag.key, { ...tag, status: 'confirmed', intentId: null, operation: null, effective: true });
            }
            for (const intent of intents.values()) {
                if (intent.targetId !== id) continue;
                if (intent.kind.startsWith('user.')) continue;
                if (intent.kind.startsWith('pairing.')) { pairingIntents.push(copy(intent)); continue; }
                if (intent.kind === 'history.clear' || intent.kind === 'library.clear') { bulkIntents.push(copy(intent)); continue; }
                if (intent.kind === 'entry.remove') { removalIntents.push(copy(intent)); continue; }
                if (intent.kind.startsWith('upload.')) { uploadIntents.push(copy(intent)); continue; }
                if (intent.kind === 'download.submit') { submissionIntents.push(copy(intent)); continue; }
                if (intent.kind.startsWith('download.')) { commandIntents.push(copy(intent)); continue; }
                if (intent.kind.startsWith('playlist.')) { playlistIntents.push(copy(intent)); continue; }
                if (intent.kind === 'preference.set') {
                    // Pending settings describe a request; only acknowledged values apply effects.
                    preferenceIntents.push(copy(intent));
                    continue;
                }
                if (intent.kind === 'rename.set') {
                    renameIntents.push(copy(intent));
                    if (!['rejected', 'conflicted'].includes(intent.status)) pendingRenameFilename = intent.value;
                    continue;
                }
                if (intent.kind === 'connection.revoke') { connectionIntents.push(copy(intent)); continue; }
                if (intent.kind === 'visibility.set') { visibilityIntents.push(copy(intent)); continue; }
                if (intent.kind === 'favorite.set') {
                    favoriteIntents.push(copy(intent));
                    if (!['rejected', 'conflicted'].includes(intent.status)) favorite = intent.value;
                    continue;
                }
                const failed = intent.status === 'rejected' || intent.status === 'conflicted';
                const current = chips.get(intent.key);
                const effective = failed ? !!(current && current.effective) : intent.kind === 'tag.add';
                const chip = {
                    ...(current || { key: intent.key, name: intent.value }),
                    status: intent.status, intentId: intent.id, operation: intent.kind,
                    message: intent.message || '', delayed: !!intent.delayed, effective,
                };
                chips.set(intent.key, chip);
            }
            let rows = Array.from(chips.values());
            const order = editOrders.get(id);
            if (order) {
                rows.forEach(tag => { if (!order.includes(tag.key)) order.push(tag.key); });
                rows.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
            } else {
                rows.sort((a, b) => a.name.localeCompare(b.name));
            }
            const effective = rows.filter(tag => tag.effective).map(tag => ({ key: tag.key, name: tag.name }));
            return freeze({ ...download, connection_intents: connectionIntents, pairing_intents: pairingIntents, bulk_intents: bulkIntents, removal_intents: removalIntents, upload_intents: uploadIntents, submission_intents: submissionIntents, command_intents: commandIntents, playlist_intents: playlistIntents, pending_rename_filename: pendingRenameFilename, rename_intents: renameIntents, preference_intents: preferenceIntents, favorite, favorite_intents: favoriteIntents, visibility_intents: visibilityIntents, tags: effective.map(tag => tag.name), tag_items: effective, tag_chips: rows });
        }
        function fence(id, terminal = false) {
            id = String(id);
            for (const [key, value] of downloads) if (key !== id && value.submission?.id === id) fence(key);
            if (terminal) removed.add(id);
            fences.set(id, ++generation);
            for (const collection of collections.values()) if (collection.ids) collection.ids = collection.ids.filter(member => member !== id);
            downloads.delete(id);
            legacySecurity.delete(id);
            editOrders.delete(id);
            for (const [key, intent] of intents) if (intent.targetId === id) intents.delete(key);
            notify(id);
        }
        return Object.freeze({
            acceptDownload,
            acceptPlaylist(snapshot, context = {}, localId = null) {
                if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !Array.isArray(snapshot.items)) return false;
                const id = localId || snapshot.id;
                if (!id) return false;
                return acceptDownload({ id: `playlist:${id}`, playlist: snapshot, playlist_revision: snapshot.revision }, context);
            },
            selectPlaylist(id) {
                const model = selectDownload(`playlist:${id}`);
                return model ? freeze(copy({ ...model.playlist, playlist_intents: model.playlist_intents })) : null;
            },
            selectDownload,
            acceptBulkPreview(scope, preview) {
                if (!['history', 'library'].includes(scope) || !preview || preview.revision !== '0' || typeof preview.scope_id !== 'string' || !preview.scope_id) return false;
                if ([...intents.values()].some(intent => intent.targetId === `bulk:${scope}`)) return false;
                return acceptDownload({ id: `bulk:${scope}`, bulk_revision: preview.revision, bulk_scope: preview.scope_id }, { bulkPreview: true, authoritative: true, epoch, generation });
            },
            acceptPreferences(snapshot, context = {}) {
                if (!snapshot || snapshot.id !== undefined && snapshot.id !== 'installation') return false;
                return acceptDownload({ ...snapshot, id: 'installation' }, context);
            },
            selectPreferences() { return selectDownload('installation'); },
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            capture() { return Object.freeze({ epoch, generation }); },
            epoch() { return epoch; },
            isFenced(id) { return fences.has(String(id)); },
            isAvailable(id) { return downloads.has(String(id)) && !fences.has(String(id)); },
            beginEdit(id) {
                id = String(id);
                if (!editOrders.has(id)) editOrders.set(id, (selectDownload(id)?.tag_chips || []).map(tag => tag.key));
            },
            endEdit(id) { editOrders.delete(String(id)); notify(id); },
            beginCollection(scope) {
                const token = { ...this.capture(), scope, request: (collections.get(scope)?.request || 0) + 1 };
                collections.set(scope, { ...collections.get(scope), request: token.request });
                return freeze(token);
            },
            acceptCollection(token, snapshots) {
                if (token.epoch !== epoch || token.generation !== generation || collections.get(token.scope)?.request !== token.request) return false;
                transaction(() => snapshots.forEach(snapshot => acceptDownload(snapshot, token)));
                collections.set(token.scope, { request: token.request, ids: snapshots.map(item => String(item.id)).filter(id => downloads.has(id) && !fences.has(id)) });
                return true;
            },
            collectionIds(scope) { return Object.freeze([...(collections.get(scope)?.ids || [])]); },
            reset() {
                const ids = Array.from(downloads.keys());
                epoch++;
                generation++;
                downloads.clear(); intents.clear(); fences.clear(); removed.clear(); legacySecurity.clear(); collections.clear(); editOrders.clear();
                transaction(() => ids.forEach(notify));
            },
            // Only coordinator and authorized snapshot adapters use this write seam.
            writer: Object.freeze({
                transaction,
                put(intent) { intents.set(intent.id, copy(intent)); notify(intent.targetId); },
                remove(id) { const intent = intents.get(id); intents.delete(id); if (intent) notify(intent.targetId); },
                acceptLegacyVisibility(snapshot, context = {}) {
                    const id = String(snapshot?.id);
                    const current = downloads.get(id);
                    if (!current || fences.has(id) || revision(current.visibility_revision)
                            || context.epoch !== epoch || !['public', 'private'].includes(snapshot.visibility)) return false;
                    // Old servers supply no revision. Sequence the acknowledgement
                    // against reads captured before the acknowledgement arrived.
                    legacySecurity.set(id, ++generation);
                    return acceptDownload({ ...current, visibility: snapshot.visibility }, { epoch, generation });
                },
                confirmed(id) { return downloads.get(String(id)) || null; },
                forgetUserCreation() {
                    downloads.delete('user:new'); fences.delete('user:new'); notify('user:new');
                },
                forgetSubmission(id) {
                    id = String(id);
                    if (!id.startsWith('submission:')) return;
                    downloads.delete(id); fences.delete(id);
                    for (const [key, intent] of intents) if (intent.targetId === id) intents.delete(key);
                    notify(id);
                },
                fence,
            }),
        });
    }
    VDL.validManagedUser = validManagedUser;
    VDL.validConnectionState = validConnectionState;
    VDL.validPairingState = validPairingState;
    VDL.validVisibilityState = validVisibilityState;
    VDL.validUploadState = validUploadState;
    VDL.createClientState = createClientState;
    VDL.preferenceFields = preferenceFields;
    VDL.validPreferenceValues = preferenceValues;
})(typeof window === 'undefined' ? globalThis : window);
