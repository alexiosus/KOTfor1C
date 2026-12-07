(function () {
    function escapeHtml(value) {
        return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    let request = 0;
    function renderClientRows(rows, t, flat, manual, base) {
        const states = { local: t('local', 'Saved locally'), added: t('added', 'Added to Vanessa'), connected: t('connected', 'Connected'),
            outdated: t('outdated', 'Settings differ from saved'), conflict: t('conflict', 'Profile conflict'), unsupported: t('unsupported', 'Unsupported profile'), unknown: t('unknown', 'Not checked') };
        const button = (action, icon, label, id, text = false) => `<button class="${text ? 'toolbar-btn' : 'ghost-btn v-client-icon'}" type="button" data-client-action="${action}" data-client-id="${escapeHtml(id)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><span class="codicon codicon-${icon}" aria-hidden="true"></span>${text ? ' ' + escapeHtml(label) : ''}</button>`;
        return rows.map(row => `<div class="v-client-row" role="row" data-client-row-id="${escapeHtml(row.id)}" data-base-path="${escapeHtml(row.basePath || base)}" data-client-search="${escapeHtml([row.name, row.username, row.synonym].filter(Boolean).join(' '))}">
            ${flat ? `<div class="v-client-base">${manual ? `<button type="button" draggable="true" class="ghost-btn v-client-grip" title="${escapeHtml(t('dragToReorder', 'Drag to reorder'))}" aria-label="${escapeHtml(t('dragToReorder', 'Drag to reorder'))}"><span class="codicon codicon-gripper" aria-hidden="true"></span></button>` : ''}${escapeHtml(row.baseName)}</div>` : ''}
            <div class="v-client-copy"><span class="infobase-item-name">${escapeHtml(row.name)}</span><span class="infobase-item-path">${escapeHtml(row.username || t('defaultUser', 'Default user'))}</span></div>
            <div class="v-client-runtime"><span class="v-client-state ${row.connected || row.state === 'connected' ? 'is-connected' : row.state === 'conflict' || row.state === 'unsupported' || row.state === 'outdated' ? 'is-conflict' : ''}">${escapeHtml(row.connected ? states.connected : states[row.state] || states.unknown)}${row.remoteOnly ? ' · ' + escapeHtml(t('liveOnly', 'Vanessa only')) : ''}</span>${row.connected && row.state === 'outdated' ? `<span class="v-client-meta">${escapeHtml(states.outdated)}</span>` : ''}<span class="v-client-meta">${escapeHtml(row.remoteClientType || row.clientType)} · ${escapeHtml(row.computerName)}${row.remoteOnly ? '' : ':' + (row.connected || row.state === 'connected' ? row.remotePort ?? row.port : row.port)}</span>${!row.remoteOnly && !row.connected && row.state !== 'connected' && row.remotePort !== undefined && row.remotePort !== row.port ? `<span class="v-client-meta">${escapeHtml(t('currentPort', 'Port in Vanessa: {0}').replace('{0}', String(row.remotePort)))}</span>` : ''}</div>
            <div class="v-client-actions"><span class="v-client-add-slot">${!row.remoteOnly && row.state === 'local' ? button('add', 'add', t('add', 'Add to Vanessa'), row.id, true) : ''}</span><span class="v-client-connect-slot">${row.connected || row.state === 'connected' ? button('disconnect', 'debug-disconnect', t('disconnect', 'Disconnect'), row.id, true) : button('connect', 'debug-start', row.state === 'outdated' ? t('updateConnect', 'Apply and connect') : t('connect', 'Connect'), row.id, true)}</span><span class="v-client-tools-slot">${button('edit', 'edit', t('edit', 'Edit client'), row.id)}${row.replaceable ? button('replace', 'replace', t('replace', 'Replace Vanessa profile'), row.id) : ''}</span></div>
        </div>`).join('');
    }
    function create(container, options) {
        if (!container) { return { render() {} }; }
        const t = (key, fallback) => options.loc?.[key] || fallback;
        let base = ''; let view = null; let draft = null; let saving = false; let pendingEditor = null; let pendingSave = null;
        const flat = options.flat === true;
        container.classList.toggle('v-client-flat', flat);
        const icon = (action, code, label) => `<button class="ghost-btn v-client-icon" type="button" data-client-action="${action}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><span class="codicon codicon-${code}" aria-hidden="true"></span></button>`;
        container.innerHTML = `<details class="v-client-group" open><summary class="v-client-heading"><span class="codicon codicon-chevron-right v-client-disclosure" aria-hidden="true"></span><span class="v-client-title">${escapeHtml(t('title', 'Vanessa test clients'))}</span><span class="v-client-toolbar">${icon('refresh', 'refresh', t('refresh', 'Refresh'))}${icon('new', 'add', t('new', 'Add user'))}</span></summary><div class="v-client-body"><p class="v-client-meta" data-client-progress role="status" hidden></p><p class="v-client-hint" data-client-empty>${escapeHtml(t('emptyShort', 'Add a test client to open this infobase in Vanessa.'))}</p><div class="v-client-rows" role="table" aria-label="${escapeHtml(t('title', 'Vanessa test clients'))}"></div><div class="v-client-editor" hidden></div><p class="v-client-error" role="alert" hidden></p></div></details>`;
        const rowsHost = container.querySelector('.v-client-rows'); const editor = container.querySelector('.v-client-editor');
        let dragged;
        let dropRow;
        const clearTarget = () => { dropRow?.classList.remove('drop-before', 'drop-after'); dropRow = undefined; };
        rowsHost.addEventListener('dragstart', event => {
            const grip = event.target.closest('.v-client-grip');
            if (!grip || !view?.manual || view.pendingAction || !event.dataTransfer) { return; }
            dragged = grip.closest('.v-client-row').dataset.clientRowId;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-kot-client-order', dragged);
        });
        rowsHost.addEventListener('dragover', event => {
            clearTarget();
            const row = event.target.closest('.v-client-row');
            if (!dragged || !view?.manual || !row || row.dataset.clientRowId === dragged) { return; }
            event.preventDefault();
            dropRow = row;
            const bounds = row.getBoundingClientRect();
            row.classList.add(event.clientY > bounds.top + bounds.height / 2 ? 'drop-after' : 'drop-before');
        });
        rowsHost.addEventListener('dragleave', event => { if (!rowsHost.contains(event.relatedTarget)) { clearTarget(); } });
        rowsHost.addEventListener('dragend', () => { clearTarget(); dragged = undefined; });
        rowsHost.addEventListener('drop', event => {
            if (!dragged || !dropRow || !view?.manual || !dropRow.contains(event.target)) { clearTarget(); return; }
            event.preventDefault();
            const targetId = dropRow.dataset.clientRowId;
            const after = dropRow.classList.contains('drop-after');
            clearTarget(); options.move?.(dragged, targetId, after); dragged = undefined;
        });
        rowsHost.addEventListener('keydown', event => {
            if (!event.altKey || !event.target.closest('.v-client-grip') || !['ArrowUp', 'ArrowDown'].includes(event.key)) { return; }
            const id = event.target.closest('.v-client-row').dataset.clientRowId;
            const after = event.key === 'ArrowDown';
            const visible = [...rowsHost.querySelectorAll('.v-client-row:not([hidden])')];
            const target = visible[visible.findIndex(row => row.dataset.clientRowId === id) + (after ? 1 : -1)];
            if (!target || !view.manual || view.pendingAction) { return; }
            event.preventDefault(); options.move?.(id, target.dataset.clientRowId, after);
            [...rowsHost.querySelectorAll('.v-client-row')].find(row => row.dataset.clientRowId === id)?.querySelector('.v-client-grip')?.focus();
        });
        const rowById = id => view?.rows.find(row => row.id === id);
        const send = (command, extra = {}, path = base) => options.post({ command, infobasePath: path, ...extra });
        function actionMarkup(action, caption, glyph, row) {
            return `<button type="button" class="toolbar-btn" data-client-action="${action}" data-client-id="${escapeHtml(row?.id)}"><span class="codicon codicon-${glyph}" aria-hidden="true"></span> ${escapeHtml(caption)}</button>`;
        }
        function placeEditor() {
            const row = draft?.id && [...rowsHost.querySelectorAll('.v-client-row')].find(item => item.dataset.clientRowId === draft.id);
            if (editor.parentElement === (row || rowsHost.parentElement)) { return; }
            if (row) { row.appendChild(editor); } else { rowsHost.after(editor); }
        }
        function showEditor(fields, row, path = base) {
            draft = { ...fields, password: fields.password || '', additionalParameters: fields.additionalParameters || '',
                id: row?.id, clientId: row?.originalId || row?.id, path }; saving = false;
            const removeActions = row ? [
                row.remoteOnly ? actionMarkup('import', t('saveToKot', 'Save to KOT'), 'save', row) : actionMarkup('remove', t('remove', 'Delete from KOT'), 'trash', row),
                row.deletable ? actionMarkup('deleteProfile', t('deleteProfile', 'Delete from Vanessa'), 'remove-close', row) : ''
            ].join('') : '';
            const cancel = actionMarkup('cancel', t('cancel', 'Cancel'), 'close');
            const picker = flat && !row ? `<label>${escapeHtml(t('baseColumn', 'Infobase'))}<select data-client-field="path">
                ${view.bases.map(base => `<option value="${escapeHtml(base.path)}" ${base.path === path ? 'selected' : ''}>${escapeHtml(base.name)}</option>`).join('')}
            </select></label>` : '';
            const input = (key, label, type = 'text') => `<label>${escapeHtml(label)}<input type="${type}" data-client-field="${key}" value="${escapeHtml(draft[key])}"${key === 'port' ? ' min="1" max="65535"' : ''}></label>`;
            const passwordNote = `<p class="v-client-hint" data-client-password-note hidden>${escapeHtml(t('maskedPasswordNote', 'Vanessa hides this password from KOT. To clear it, edit the client profile in Vanessa.'))}</p>`;
            editor.hidden = false;
            editor.innerHTML = row?.remoteOnly ? `<div class="v-client-form"><strong>${escapeHtml(row.name)}</strong>${passwordNote}<div class="v-client-toolbar">${removeActions}${cancel}</div></div>` :
                `<form class="v-client-form">${picker}<div class="v-client-fields v-client-identity">${input('name', t('name', 'Client name'))}${input('username', t('username', 'Infobase user (optional)'))}${input('password', t('passwordLabel', 'Password'), 'password')}</div>${passwordNote}<details open><summary>${escapeHtml(t('details', 'Connection details'))}</summary><div class="v-client-fields"><label>${escapeHtml(t('type', 'Client type'))}<select data-client-field="clientType"><option value="Thin"${draft.clientType === 'Thin' ? ' selected' : ''}>${escapeHtml(t('thin', 'Thin'))}</option><option value="Thick"${draft.clientType === 'Thick' ? ' selected' : ''}>${escapeHtml(t('thick', 'Thick'))}</option></select></label>${input('additionalParameters', t('keysLabel', 'Launch keys'))}${input('synonym', t('synonym', 'Synonym'))}${input('computerName', t('computer', 'Computer'))}${input('port', t('port', 'Saved port'), 'number')}</div></details><div class="v-client-toolbar"><button type="submit" class="toolbar-btn" data-client-action="save"><span class="codicon codicon-save" aria-hidden="true"></span> ${escapeHtml(t('save', 'Save'))}</button>${cancel}${removeActions}</div></form>`;
            placeEditor();
            editor.querySelector('select[data-client-field=path], input, button')?.focus();
            render(view, base);
        }
        function closeEditor() { draft = null; saving = false; pendingEditor = null; pendingSave = null; editor.hidden = true; editor.innerHTML = ''; }
        const changeField = event => {
            const key = event.target.dataset.clientField;
            if (!draft || !key) { return; }
            const previousPath = draft.path;
            draft[key] = key === 'port' ? Number(event.target.value) : event.target.value;
            if (key === 'path') {
                const defaults = view.bases.find(base => base.path === draft.path)?.defaults;
                const previous = view.bases.find(base => base.path === previousPath)?.defaults;
                if (!defaults || !previous) { return; }
                for (const field of ['name', 'port']) {
                    if (draft[field] !== previous[field]) { continue; }
                    draft[field] = defaults[field];
                    editor.querySelector(`[data-client-field=${field}]`).value = defaults[field];
                }
            }
        };
        container.addEventListener('input', changeField); container.addEventListener('change', changeField);
        const save = () => { if (!draft || saving) { return; } const { name, username, synonym, clientType, computerName, port, password, additionalParameters } = draft; saving = true; pendingSave = String(++request);
            send('clientSave', { requestId: pendingSave, ...(draft.clientId ? { clientId: draft.clientId } : {}), fields: { name, username, synonym, clientType, computerName, port, password, additionalParameters } }, draft.path); };
        container.addEventListener('submit', event => { event.preventDefault(); save(); });
        container.addEventListener('click', event => {
            const button = event.target.closest('[data-client-action]'); if (!button || button.disabled) { return; } event.preventDefault(); event.stopPropagation();
            const kind = button.dataset.clientAction;
            const row = rowById(button.dataset.clientId);
            const path = row?.basePath || base;
            const id = row?.originalId || row?.id;
            if (kind === 'new') {
                container.querySelector('details').open = true; pendingEditor = null;
                const target = view.bases?.find(item => item.path === view.selectedPath) || view.bases?.[0];
                showEditor(target?.defaults || view.defaults, undefined, target?.path || base); return;
            }
            if (kind === 'edit' && row) {
                if (row.remoteOnly) { pendingEditor = null; showEditor(row, row, path); return; }
                pendingEditor = { requestId: String(++request), path, rowId: row.id, id };
                send('clientEdit', { clientId: id, requestId: pendingEditor.requestId }, path); return;
            }
            if (kind === 'cancel') { closeEditor(); return; }
            if (kind === 'save') { save(); return; }
            if (kind === 'remove') { send('clientRemove', { clientId: id }, path); return; }
            if (kind === 'deleteProfile') { send('clientDeleteProfile', { clientId: id }, path); return; }
            if (kind === 'refresh') {
                if (flat) { if (view.selectedPath) send('clientRefresh', {}, view.selectedPath); }
                else { send('clientRefresh'); }
                return;
            }
            if (kind === 'import') { send('clientImport', { clientId: id }, path); }
            if (['add', 'connect', 'disconnect', 'replace'].includes(kind)) { send('clientOperate', { action: kind, clientIds: [id] }, path); }
        });
        const receive = event => {
            const packet = event.data;
            if (packet?.command === 'clientSaveResult' && packet.infobasePath === draft?.path && packet.requestId === pendingSave) {
                saving = false; pendingSave = null; if (packet.success) { closeEditor(); } render(view, base);
            }
            if (packet?.command === 'clientEditor' && pendingEditor && packet.infobasePath === pendingEditor.path
                && packet.requestId === pendingEditor.requestId && packet.clientId === pendingEditor.id) {
                const row = rowById(pendingEditor.rowId); pendingEditor = null;
                if (row) { showEditor(packet.draft, row, packet.infobasePath); }
            }
        };
        window.addEventListener('message', receive);
        function render(next, infobase) {
            container.classList.toggle('hidden', !next || !infobase); if (!next || !infobase) { closeEditor(); base = ''; return; }
            if (base !== infobase) { closeEditor(); base = infobase; } view = next;
            if (draft?.id && !rowById(draft.id) && !saving) { closeEditor(); }
            const passwordNote = editor.querySelector('[data-client-password-note]');
            if (passwordNote) { passwordNote.hidden = !rowById(draft?.id)?.remotePasswordMasked; }
            const busy = !!view.pendingAction || saving;
            container.querySelector('[data-client-empty]').hidden = !!view.rows.length;
            const progress = container.querySelector('[data-client-progress]'); progress.hidden = !busy; progress.textContent = busy ? t('working', 'Updating clients…') : '';
            const markup = renderClientRows(view.rows, t, flat, view.manual, base); let focused = null;
            if (rowsHost._lastMarkup !== markup) {
                focused = editor.contains(document.activeElement) ? document.activeElement : null;
                rowsHost.after(editor);
                rowsHost.innerHTML = markup; rowsHost._lastMarkup = markup;
                if (options.header) { rowsHost.prepend(options.header); }
            }
            placeEditor();
            focused?.focus({ preventScroll: true });
            for (const button of container.querySelectorAll('[data-client-action]')) {
                const action = button.dataset.clientAction;
                const row = rowById(button.dataset.clientId);
                const connection = row?.connection || view.connection;
                let disabled = !!view.pendingAction || !!row?.pendingAction;
                if (action === 'new' && flat) { disabled ||= !view.bases.length; }
                if (action === 'refresh' && flat) { disabled ||= !view.selectedPath; }
                if (action === 'import') { disabled ||= !connection.ready || connection.busy || !connection.read; }
                if (action === 'deleteProfile') { disabled ||= !connection.ready || connection.busy || !connection.profileDelete; }
                if (['add', 'connect', 'disconnect', 'replace'].includes(action)) {
                    disabled ||= connection.busy || connection.ready && !connection.read || row?.state === 'unsupported' || row?.state === 'conflict' && action !== 'replace';
                    disabled ||= action === 'disconnect' && (!connection.ready || !connection.disconnect) || connection.ready && ((action === 'add' || action === 'replace') && !connection.write || action === 'connect' && !connection.connect);
                }
                button.disabled = disabled || saving && action === 'save';
            }
            const error = container.querySelector('.v-client-error'); error.hidden = !view.error; error.textContent = view.error || '';

        }
        return { render, dispose: () => window.removeEventListener('message', receive) };
    }
    window.KotInfobaseClients = { create };
})();
