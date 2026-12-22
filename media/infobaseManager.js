(function () {
    const vscode = acquireVsCodeApi();
    const loc = window.__infobaseManagerLoc || {};
    let state = window.__initialInfobaseManagerState || {
        infobases: [],
        platforms: [],
        selectedInfobasePath: null,
        pendingAction: null,
        lastError: null,
        sortMode: 'lastOpened',
        showHidden: false
    };
    const persistedUiState = vscode.getState() || {};
    const uiState = {
        searchQuery: typeof persistedUiState.searchQuery === 'string' ? persistedUiState.searchQuery : '',
        technicalExpanded: Boolean(persistedUiState.technicalExpanded),
        paneSizes: persistedUiState.paneSizes,
        moreActionsOpen: false,
        sortMenuOpen: false,
        launchPlatformMenuOpen: false
    };
    const selectedIds = new Set();
    let editing = false;
    const dragState = {
        draggedPath: '',
        targetPath: '',
        placement: 'before'
    };
    const clickState = {
        lastInfobasePath: '',
        lastTimestamp: 0
    };

    const refs = {
        infobaseCountValue: document.getElementById('infobaseCountValue'),
        statusChip: document.getElementById('statusChip'),
        statusValue: document.getElementById('statusValue'),
        refreshBtn: document.getElementById('refreshBtn'),
        createBtn: document.getElementById('createBtn'),
        manageEtalonBasesBtn: document.getElementById('manageEtalonBasesBtn'),
        searchInput: document.getElementById('searchInput'),
        sortMenuBtn: document.getElementById('sortMenuBtn'),
        sortMenu: document.getElementById('sortMenu'),
        sortMenuLabel: document.getElementById('sortMenuLabel'),
        infobaseList: document.getElementById('infobaseList'),
        clientOverview: document.getElementById('clientOverview'),
        emptyState: document.getElementById('emptyState'),
        detailsContent: document.getElementById('detailsContent'),
        infobaseTitle: document.getElementById('infobaseTitle'),
        infobasePath: document.getElementById('infobasePath'),
        stateBadge: document.getElementById('stateBadge'),
        activityBadge: document.getElementById('activityBadge'),
        launcherStatus: document.getElementById('launcherStatus'),
        lastLaunchValue: document.getElementById('lastLaunchValue'),
        lastRunLogValue: document.getElementById('lastRunLogValue'),
        startupParametersValue: document.getElementById('startupParametersValue'),
        launcherValue: document.getElementById('launcherValue'),
        rolesValue: document.getElementById('rolesValue'),
        sourcesValue: document.getElementById('sourcesValue'),
        lastSnapshotValue: document.getElementById('lastSnapshotValue'),
        existsValue: document.getElementById('existsValue'),
        markerValue: document.getElementById('markerValue'),
        technicalToggle: document.getElementById('technicalToggle'),
        technicalToggleIcon: document.getElementById('technicalToggleIcon'),
        technicalBody: document.getElementById('technicalBody'),
        errorPanel: document.getElementById('errorPanel'),
        errorValue: document.getElementById('errorValue'),
        launchPlatformBtn: document.getElementById('launchPlatformBtn'),
        launchPlatformLabel: document.getElementById('launchPlatformLabel'),
        launchPlatformMenu: document.getElementById('launchPlatformMenu'),
        startVanessaAction: document.querySelector('[data-command="startVanessa"]'),
        moreActionsBtn: document.getElementById('moreActionsBtn'),
        moreActionsMenu: document.getElementById('moreActionsMenu'),
        addToLauncherAction: document.getElementById('addToLauncherAction'),
        removeFromLauncherAction: document.getElementById('removeFromLauncherAction'),
        forgetManualAction: document.getElementById('forgetManualAction'),
        toggleHiddenAction: document.getElementById('toggleHiddenAction'),
        toggleHiddenActionLabel: document.getElementById('toggleHiddenActionLabel')
    };

    const clientPanel = window.KotInfobaseClients?.create(document.getElementById('vanessaClients'), {
        post: message => vscode.postMessage(message), loc: loc.vanessaClients
    });
    let lastClientFocusRequest = 0;
    const overviewGroups = new Map();
    const overviewMode = document.getElementById('clientOverviewMode');
    const flatHost = document.getElementById('clientOverviewFlat');
    const groupedHost = document.getElementById('clientOverviewGroups');
    const columnHeader = document.getElementById('clientOverviewColumns');
    const orderMode = document.getElementById('clientOrderMode');
    const clientSearch = document.getElementById('clientOverviewSearch');
    let clientSort = persistedUiState.clientSort || 'manual';
    let clientDescending = persistedUiState.clientDescending === true;
    let clientOrder = Array.isArray(persistedUiState.clientOrder) ? persistedUiState.clientOrder : [];
    let clientOrderInitialized = false;
    let flatClients = persistedUiState.flatClients === true;
    let renderedClients = [];
    const flatView = window.KotInfobaseClients?.create(flatHost, {
        post: message => vscode.postMessage(message), loc: loc.vanessaClients, flat: true, header: columnHeader,
        move(id, targetId, after) {
            const ids = (state.infobases || []).flatMap(base => (base.clientView?.rows || [])
                .map(row => JSON.stringify([base.infobasePath, row.id])));
            const order = [...new Set([...clientOrder, ...ids])];
            const index = order.indexOf(id);
            if (index < 0 || id === targetId || !order.includes(targetId)) { return; }
            const [moved] = order.splice(index, 1);
            order.splice(order.indexOf(targetId) + Number(after), 0, moved);
            clientOrder = order;
            vscode.postMessage({ command: 'setTestClientOrder', testClientOrder: clientOrder });
            persistUiState(); renderClientOverview();
        }
    });
    if (overviewMode) {
        overviewMode.value = flatClients ? 'flat' : 'grouped';
        overviewMode.addEventListener('change', () => {
            flatClients = overviewMode.value === 'flat';
            persistUiState(); renderClientOverview();
        });
    }
    orderMode?.addEventListener('click', () => {
        clientSort = 'manual'; persistUiState(); renderClientOverview();
    });
    for (const button of columnHeader?.querySelectorAll('[data-client-sort]') ?? []) {
        button.addEventListener('click', () => {
            const column = button.dataset.clientSort;
            clientDescending = clientSort === column && !clientDescending;
            clientSort = column;
            persistUiState(); renderClientOverview();
        });
    }
    let showClientOverview = persistedUiState.showClientOverview === true;
    if (clientSearch) {
        clientSearch.value = persistedUiState.clientSearchQuery || '';
        clientSearch.addEventListener('input', () => { filterClientOverview(); persistUiState(); });
    }

    function filterClientOverview() {
        const query = (clientSearch?.value || '').trim().toLocaleLowerCase();
        const host = flatClients ? flatHost : groupedHost;
        let found = false;
        for (const row of host?.querySelectorAll('[data-client-search]') ?? []) {
            const matches = row.dataset.clientSearch.toLocaleLowerCase().includes(query);
            row.hidden = !matches && !row.querySelector('.v-client-editor:not([hidden])');
            found ||= matches;
        }
        for (const group of overviewGroups.values()) {
            group.host.hidden = !!query && !group.host.querySelector('.v-client-row:not([hidden]), .v-client-editor:not([hidden])');
        }
        const empty = document.getElementById('clientOverviewNoMatches');
        if (empty) { empty.hidden = !query || found; }
    }

    function renderClientOverview() {
        if (!clientOrderInitialized && Array.isArray(state.testClientOrder)) {
            clientOrder = state.testClientOrder;
            clientOrderInitialized = true;
        }
        const panel = refs.clientOverview;
        if (!panel) { return; }
        panel.classList.toggle('hidden', !showClientOverview);
        document.getElementById('infobaseContent')?.classList.toggle('show-client-overview', showClientOverview);
        document.getElementById('showDetailsBtn')?.setAttribute('aria-pressed', String(!showClientOverview));
        document.getElementById('showClientsBtn')?.setAttribute('aria-pressed', String(showClientOverview));
        if (!showClientOverview) { return; }
        const allBases = getVisibleInfobases().filter(matchesSearch).filter(record => record.clientView);
        const bases = allBases.filter(record => record.clientView.rows.length || record.infobasePath === state.selectedInfobasePath);
        if (groupedHost) { groupedHost.hidden = flatClients; }
        if (flatHost) { flatHost.hidden = !flatClients; }
        if (columnHeader) { columnHeader.hidden = !flatClients; }
        if (orderMode) { orderMode.hidden = !flatClients; orderMode.setAttribute('aria-pressed', String(clientSort === 'manual')); }
        if (flatClients && flatView) {
            const rows = allBases.flatMap(base => base.clientView.rows.map(row => ({
                ...row, id: JSON.stringify([base.infobasePath, row.id]), originalId: row.id,
                basePath: base.infobasePath, baseName: base.displayName,
                pendingAction: base.clientView.pendingAction, connection: base.clientView.connection
            })));
            const rank = new Map(clientOrder.map((id, index) => [id, index]));
            const sortValue = row => clientSort === 'state'
                ? loc.vanessaClients[row.connected ? 'connected' : row.state] || row.state
                : row[clientSort];
            renderedClients = rows.sort((a, b) => {
                if (clientSort === 'manual') {
                    return (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER);
                }
                return (clientDescending ? -1 : 1) * String(sortValue(a) ?? '').localeCompare(String(sortValue(b) ?? ''), undefined, { numeric: true, sensitivity: 'base' });
            });
            for (const button of columnHeader?.querySelectorAll('[data-client-sort]') ?? []) {
                const active = button.dataset.clientSort === clientSort;
                button.parentElement.setAttribute('aria-sort', active ? clientDescending ? 'descending' : 'ascending' : 'none');
                button.querySelector('.codicon').className = 'codicon codicon-' + (active ? clientDescending ? 'arrow-down' : 'arrow-up' : 'arrow-swap');
            }
            const selected = allBases.find(item => item.infobasePath === state.selectedInfobasePath);
            flatView.render({
                rows: renderedClients, manual: clientSort === 'manual',
                bases: allBases.map(base => ({ path: base.infobasePath, name: base.displayName, defaults: base.clientView.defaults })),
                selectedPath: selected?.infobasePath || allBases[0]?.infobasePath,
                connection: selected?.clientView.connection || allBases[0]?.clientView.connection,
                error: selected?.clientView.error || state.lastError
            }, 'flat');
            filterClientOverview();
            return;
        }
        const paths = new Set(bases.map(base => base.infobasePath));
        for (const [path, group] of overviewGroups) {
            if (!paths.has(path)) { group.view?.dispose(); group.host.remove(); overviewGroups.delete(path); }
        }
        const empty = document.getElementById('clientOverviewEmpty');
        if (empty) { empty.hidden = bases.length > 0; }
        let previous = empty;
        for (const base of bases) {
            let group = overviewGroups.get(base.infobasePath);
            if (!group) {
                const host = document.createElement('div');
                const view = window.KotInfobaseClients?.create(host, { post: message => vscode.postMessage(message), loc: loc.vanessaClients });
                group = { host, view };
                overviewGroups.set(base.infobasePath, group);
                groupedHost?.append(host);
            }
            if (previous && previous.nextElementSibling !== group.host) { previous.after(group.host); }
            previous = group.host;
            group.view?.render(base.clientView, base.infobasePath);
            const title = group.host.querySelector('.v-client-title');
            if (title) { title.textContent = base.displayName; }
        }
        filterClientOverview();
    }

    for (const [id, enabled] of [['showDetailsBtn', false], ['showClientsBtn', true]]) {
        document.getElementById(id)?.addEventListener('click', () => {
            showClientOverview = enabled;
            persistUiState();
            renderClientOverview();
        });
    }

    function showClientRelation(source, path) {
        for (const [container, selector, key, opposite] of [
            [refs.infobaseList, '[data-path]', 'path', 'client'],
            [refs.clientOverview, '.v-client-row[data-base-path]', 'basePath', 'base']
        ]) {
            for (const row of container?.querySelectorAll(selector) ?? []) {
                row.classList.toggle('is-client-related', source === opposite && row.dataset[key] === path);
            }
        }
    }

    for (const [source, container, selector, property] of [
        ['base', refs.infobaseList, '[data-path]', 'path'], ['client', refs.clientOverview, '.v-client-row[data-base-path]', 'basePath']
    ]) {
        const relate = event => showClientRelation(source, event.target.closest?.(selector)?.dataset[property]);
        container?.addEventListener('pointerover', relate);
        container?.addEventListener('focusin', relate);
        container?.addEventListener('pointerleave', () => showClientRelation());
        container?.addEventListener('focusout', () => showClientRelation());
    }
    function persistUiState() {
        vscode.setState({
            showClientOverview, flatClients, clientOrder, clientSort, clientDescending,
            clientSearchQuery: clientSearch?.value || '',
            searchQuery: state.registrationKnown ? '' : uiState.searchQuery,
            technicalExpanded: uiState.technicalExpanded,
            paneSizes: uiState.paneSizes
        });
    }

    window.KotWebviewSplit?.attach(document.querySelector('.manager-workspace'), uiState.paneSizes, sizes => {
        uiState.paneSizes = sizes; persistUiState();
    });

    function escapeHtml(text) {
        return String(text || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatDate(value) {
        if (!value) {
            return loc.none || 'None';
        }

        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) {
            return value;
        }

        return parsed.toLocaleString();
    }

    function compareDateStrings(left, right) {
        const leftValue = left ? Date.parse(left) : 0;
        const rightValue = right ? Date.parse(right) : 0;
        return leftValue - rightValue;
    }

    function getSelectedInfobase() {
        const selectedPath = state.selectedInfobasePath || '';
        if (!selectedPath) {
            return null;
        }

        return (state.infobases || []).find(item => item.infobasePath === selectedPath) || null;
    }

    function getVisibleInfobases() {
        return (state.infobases || []).filter(record => state.showHidden || !record.hidden);
    }

    function normalizePlatformPath(rawPath) {
        const source = String(rawPath || '').trim();
        if (!source) {
            return '';
        }

        const normalized = source.replace(/[\\/]+/g, '/');
        return normalized.toLowerCase();
    }

    function getConfiguredPlatforms() {
        return Array.isArray(state.platforms) ? state.platforms : [];
    }

    function getDefaultPlatform() {
        return getConfiguredPlatforms()[0] || null;
    }

    function resolveEffectiveLaunchPlatform(record) {
        const platforms = getConfiguredPlatforms();
        if (!platforms.length) {
            return null;
        }

        const preferredPlatformPath = normalizePlatformPath(record?.preferredPlatformClientExePath || '');
        if (preferredPlatformPath) {
            const preferredPlatform = platforms.find(platform =>
                normalizePlatformPath(platform?.clientExePath || '') === preferredPlatformPath
            );
            if (preferredPlatform) {
                return preferredPlatform;
            }
        }

        return getDefaultPlatform();
    }

    function getEffectiveLaunchPlatformClientExePath(record) {
        return resolveEffectiveLaunchPlatform(record)?.clientExePath || null;
    }

    function formatPlatformButtonLabel(platform) {
        if (!platform) {
            return loc.launchPlatform || loc.platform || 'Platform';
        }

        const platformName = String(platform?.name || '').trim();
        const versionMatch = platformName.match(/(\d+(?:\.\d+)+)\s*$/);
        if (versionMatch?.[1]) {
            return versionMatch[1];
        }

        return platformName || String(platform?.clientExePath || '').trim() || (loc.launchPlatform || loc.platform || 'Platform');
    }

    function syncAutoScrollText(root, selector) {
        window.KotWebviewText?.refresh(root, selector);
    }

    function supportsFileOperations(record) {
        return Boolean(record) && record.infobaseKind === 'file';
    }

    function supportsDesignerOperations(record) {
        return Boolean(record) && record.infobaseKind !== 'web';
    }

    function getInfobaseByPath(infobasePath) {
        return (state.infobases || []).find(item => item.infobasePath === infobasePath) || null;
    }

    function matchesSearch(record) {
        const normalizedQuery = uiState.searchQuery.trim().toLowerCase();
        if (!normalizedQuery) {
            return true;
        }

        const haystack = [
            record.displayName,
            record.locationLabel,
            record.infobasePath,
            record.launcherName,
            record.state,
            record.lastLaunchKind,
            record.lastRunLogPath
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();

        return haystack.includes(normalizedQuery);
    }

    function getStateLabel(stateKey) {
        if (stateKey === 'ready') {
            return loc.ready || 'Ready';
        }
        if (stateKey === 'empty') {
            return loc.empty || 'Empty';
        }
        if (stateKey === 'dirty') {
            return loc.dirty || 'Dirty';
        }
        if (stateKey === 'missing') {
            return loc.missing || 'Missing';
        }
        return stateKey || '';
    }

    function getStateHint(stateKey) {
        if (stateKey === 'ready') {
            return loc.stateReadyHint || '';
        }
        if (stateKey === 'empty') {
            return loc.stateEmptyHint || '';
        }
        if (stateKey === 'dirty') {
            return loc.stateDirtyHint || '';
        }
        if (stateKey === 'missing') {
            return loc.stateMissingHint || '';
        }
        return '';
    }

    function getRoleLabel(roleKey) {
        if (roleKey === 'startup') {
            return loc.startup || 'Startup';
        }
        if (roleKey === 'vanessa') {
            return loc.vanessa || 'Vanessa';
        }
        if (roleKey === 'formExplorer') {
            return loc.formExplorer || 'Form Explorer';
        }
        if (roleKey === 'snapshot') {
            return loc.snapshot || 'Snapshot';
        }
        return roleKey || '';
    }

    function getSourceLabel(sourceKey) {
        if (sourceKey === 'launcher') {
            return loc.launcher || 'Launcher';
        }
        if (sourceKey === 'runtime') {
            return loc.runtime || 'Runtime';
        }
        if (sourceKey === 'imported') { return loc.imported; }
        if (sourceKey === 'manual') {
            return loc.manual || 'Manual';
        }
        if (sourceKey === 'snapshot') {
            return loc.snapshot || 'Snapshot';
        }
        if (sourceKey === 'workspaceState') {
            return loc.workspaceState || 'Workspace state';
        }
        return sourceKey || '';
    }

    function formatValueWithPath(timestamp, filePath) {
        if (!filePath) {
            return loc.none || 'None';
        }
        return `${formatDate(timestamp)}\n${filePath}`;
    }

    function formatLastLaunch(record) {
        if (!record.lastLaunchAt) {
            return loc.none || 'None';
        }

        if (!record.lastLaunchKind) {
            return formatDate(record.lastLaunchAt);
        }

        return `${formatDate(record.lastLaunchAt)}\n${record.lastLaunchKind}`;
    }

    function shortenStatusText(value) {
        const source = String(value || '').trim();
        if (!source) {
            return getStateLabel('ready');
        }

        const normalized = source.replace(/\.\.\.$/, '').trim();
        return normalized.length > 32
            ? `${normalized.slice(0, 31)}…`
            : normalized;
    }

    function getStartupParametersLabel(record) {
        if (record.startupParametersMode === 'custom') {
            return record.startupParameters || (loc.noLaunchKeys || 'No launch keys');
        }
        if (record.startupParametersMode === 'inherit') {
            return loc.workspaceDefaults || 'Use workspace defaults';
        }
        return loc.noLaunchKeys || 'No launch keys';
    }

    function isManualSortMode() {
        return state.sortMode === 'manual';
    }

    function getSortModeLabel(sortMode) {
        if (sortMode === 'alphabetical') {
            return loc.sortAlphabetical || 'Alphabetical';
        }
        if (sortMode === 'manual') {
            return loc.sortManual || 'Manual order';
        }
        return loc.sortLastOpened || 'Last opened';
    }

    function isManualDragEnabled() {
        return !editing && isManualSortMode() && !state.pendingAction;
    }

    function clearDropIndicator() {
        if (!(refs.infobaseList instanceof HTMLElement)) {
            return;
        }

        refs.infobaseList.querySelectorAll('.infobase-item.is-drop-before, .infobase-item.is-drop-after, .infobase-item.is-dragging')
            .forEach(item => item.classList.remove('is-drop-before', 'is-drop-after', 'is-dragging'));
        dragState.targetPath = '';
        dragState.placement = 'before';
    }

    function getDropPlacement(target, clientY) {
        const bounds = target.getBoundingClientRect();
        return clientY >= bounds.top + bounds.height / 2
            ? 'after'
            : 'before';
    }

    function runtimeLabel(record) {
        return (record.runtimeModes || []).map(mode => mode === 'enterprise' ? loc.enterpriseMode || 'Enterprise' : mode === 'designer' ? loc.designerMode || 'Designer' : mode === 'vanessa' ? (loc.vanessaMode || 'Vanessa') : mode).join(' · ');
    }
    const bulkTools = document.getElementById('bulkTools');
    const checkResults = document.getElementById('checkResults');
    const editList = document.getElementById('editListBtn');
    const settingsBtn = document.getElementById('settingsBtn');
    const restoreExcluded = document.getElementById('restoreExcluded');
    const clearHistory = document.getElementById('clearHistory');

    function updateSelection() {
        if (!bulkTools) { return; }
        const busy = Boolean(state.pendingAction);
        bulkTools.hidden = !editing;
        const mode = document.getElementById('listMode');
        mode.textContent = state.registrationKnown ? loc.automaticList : loc.manualList;
        editList.title = editing ? loc.done : loc.editList;
        editList.setAttribute('aria-label', editList.title);
        editList.setAttribute('aria-pressed', String(editing));
        editList.firstElementChild.className = editing ? 'codicon codicon-check' : 'codicon codicon-edit';
        editList.disabled = settingsBtn.disabled = busy;
        restoreExcluded.classList.toggle('hidden', !state.registrationKnown);
        clearHistory.classList.toggle('hidden', !!state.registrationKnown);
        if (!editing) { return; }
        const visible = getVisibleInfobases();
        const selected = visible.filter(base => selectedIds.has(base.id));
        const results = visible.filter(matchesSearch);
        const checked = results.filter(base => selectedIds.has(base.id)).length;
        checkResults.checked = results.length > 0 && checked === results.length;
        checkResults.indeterminate = checked > 0 && checked < results.length;
        checkResults.disabled = !results.length || busy;
        document.getElementById('selectedCount').textContent = loc.selectedCount + ' ' + selected.length;
        for (const button of bulkTools.querySelectorAll('[data-batch]')) {
            const action = button.dataset.batch;
            const unregister = action === 'unregister';
            button.classList.toggle('hidden', ((action === 'import' || action === 'unpin') && !state.registrationKnown) || (unregister && !state.launcherAvailable));
            button.disabled = busy || !selected.length || (unregister && state.registrationKnown && selected.some(base => !base.launcherRegistered))
                || (action === 'import' && selected.every(base => base.personal || !base.launcherRegistered))
                || (action === 'unpin' && selected.every(base => !base.personal || !base.launcherRegistered))
                || (action === 'delete' && selected.some(base => base.infobaseKind !== 'file'
                    || !base.markerExists || !base.exists || base.running || base.roles.includes('startup')));
        }
    }

    function changeSelection(action) {
        if (state.pendingAction) { return; }
        if (action === 'clear') { selectedIds.clear(); }
        else {
            for (const base of getVisibleInfobases().filter(matchesSearch)) {
                if (action === 'invert' ? selectedIds.has(base.id) : !checkResults.checked) { selectedIds.delete(base.id); }
                else { selectedIds.add(base.id); }
            }
        }
        for (const input of refs.infobaseList.querySelectorAll('input[data-id]')) { input.checked = selectedIds.has(input.dataset.id); }
        updateSelection();
    }

    function toggleEditing() {
        editing = !editing;
        selectedIds.clear();
        closeRowContextMenu();
        renderList();
    }
    settingsBtn?.addEventListener('click', () => vscode.postMessage({ command: 'configureLauncher' }));
    restoreExcluded?.addEventListener('click', () => {
        toggleSortMenu(false);
        vscode.postMessage({ command: 'restoreExcluded' });
    });
    clearHistory?.addEventListener('click', () => {
        toggleSortMenu(false);
        vscode.postMessage({ command: 'clearHistory' });
    });
    editList?.addEventListener('click', toggleEditing);
    checkResults?.addEventListener('change', () => changeSelection('results'));
    document.getElementById('invertSelection')?.addEventListener('click', () => changeSelection('invert'));
    document.getElementById('clearSelection')?.addEventListener('click', () => changeSelection('clear'));
    bulkTools?.addEventListener('click', event => {
        const operation = event.target instanceof Element ? event.target.closest('[data-batch]')?.dataset.batch : undefined;
        if (operation && selectedIds.size && !state.pendingAction) {
            vscode.postMessage({ command: 'batch', operation, ids: [...selectedIds] });
        }
    });
    refs.infobaseList?.addEventListener('change', event => {
        if (!editing || !event.target.dataset.id || state.pendingAction) { return; }
        const { id } = event.target.dataset;
        if (event.target.checked) { selectedIds.add(id); } else { selectedIds.delete(id); }
        updateSelection();
    });

    let lastListSignature;
    function renderList() {
        updateSelection();
        const signature = JSON.stringify([editing, state.infobases, state.selectedInfobasePath, state.sortMode, state.showHidden, state.pendingAction, uiState.searchQuery]);
        if (lastListSignature === signature) { return; } lastListSignature = signature;
        if (!(refs.infobaseList instanceof HTMLElement)) {
            return;
        }

        const visibleInfobases = getVisibleInfobases().filter(matchesSearch);
        const manualDragEnabled = isManualDragEnabled();
        if (refs.infobaseCountValue instanceof HTMLElement) {
            refs.infobaseCountValue.textContent = String(visibleInfobases.length || 0);
        }

        if (!visibleInfobases.length) {
            refs.infobaseList.innerHTML = `
                <div class="list-empty">
                    <strong>${escapeHtml(loc.noInfobases || 'No infobases discovered yet.')}</strong>
                    <p>${escapeHtml(loc.noInfobasesHint || '')}</p>
                </div>
            `;
            return;
        }

        refs.infobaseList.innerHTML = visibleInfobases.map(record => {
            if (editing) {
                const note = state.registrationKnown && record.personal ? ` · ${escapeHtml(loc.inManualMode || 'In manual mode')}` : '';
                return `<label class="ib-check-row">
                    <input type="checkbox" data-id="${escapeHtml(record.id)}" ${selectedIds.has(record.id) ? 'checked' : ''} ${state.pendingAction ? 'disabled' : ''}>
                    <span><strong>${escapeHtml(record.displayName)}</strong><small>${escapeHtml(record.locationLabel || record.infobasePath)}${note}</small></span>
                </label>`;
            }
            const isSelected = record.infobasePath === state.selectedInfobasePath;
            return `
                <button class="infobase-item${isSelected ? ' is-selected' : ''}${manualDragEnabled ? ' is-draggable' : ''}${record.hidden ? ' is-hidden-infobase' : ''}" type="button" data-path="${escapeHtml(record.infobasePath)}" draggable="${manualDragEnabled ? 'true' : 'false'}">
                    <div class="infobase-item-head">
                        <span class="infobase-item-runtime${record.operation || record.running || record.runtimeModes?.length ? ' is-active' : ''}" title="${escapeHtml(record.operation || (record.running || record.runtimeModes?.length ? runtimeLabel(record) : '') || '')}"><span class="codicon codicon-${record.operation ? 'loading codicon-modifier-spin' : 'circle-filled'}" aria-hidden="true"></span></span>
                        <div class="infobase-item-title-row">
                            ${manualDragEnabled ? '<span class="codicon codicon-gripper item-grip" aria-hidden="true"></span>' : ''}
                            <span class="infobase-item-title">${escapeHtml(record.displayName)}</span>

                        </div>

                    </div>
                        <span class="state-pill compact is-${escapeHtml(record.state)}">${escapeHtml(getStateLabel(record.state))}</span>
                    <div class="infobase-item-path">${escapeHtml(record.locationLabel || record.infobasePath)}</div>
                    ${record.hidden ? `<div class="infobase-item-meta"><span class="hidden-chip">${escapeHtml(loc.hidden || 'Hidden')}</span></div>` : ''}
                </button>
            `;
        }).join('');
        syncAutoScrollText(
            refs.infobaseList,
            '.infobase-item-title, .infobase-item-path'
        );
    }

    function measureSectionBodyHeight(body) {
        if (!(body instanceof HTMLElement)) {
            return 1;
        }

        const inner = body.querySelector('.section-card-inner');
        const innerHeight = inner instanceof HTMLElement ? inner.scrollHeight : 0;
        return Math.max(body.scrollHeight, innerHeight, 1);
    }

    function applyTechnicalSectionExpandedState(expanded, animate) {
        if (!(refs.technicalToggle instanceof HTMLElement) || !(refs.technicalBody instanceof HTMLElement)) {
            return;
        }

        refs.technicalToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const sectionCard = refs.technicalBody.closest('.section-card');
        if (sectionCard instanceof HTMLElement) {
            sectionCard.classList.toggle('is-expanded', expanded);
            sectionCard.classList.toggle('is-collapsed', !expanded);
        }
        if (refs.technicalToggleIcon instanceof HTMLElement) {
            refs.technicalToggleIcon.classList.toggle('codicon-chevron-right', !expanded);
            refs.technicalToggleIcon.classList.toggle('codicon-chevron-down', expanded);
        }

        if (!animate) {
            refs.technicalBody.classList.toggle('is-collapsed', !expanded);
            refs.technicalBody.style.maxHeight = expanded ? 'none' : '0px';
            return;
        }

        if (expanded) {
            refs.technicalBody.classList.remove('is-collapsed');
            refs.technicalBody.style.maxHeight = '0px';
            void refs.technicalBody.offsetHeight;
            refs.technicalBody.style.maxHeight = `${measureSectionBodyHeight(refs.technicalBody)}px`;
            window.setTimeout(() => {
                if (uiState.technicalExpanded) {
                    refs.technicalBody.style.maxHeight = 'none';
                }
            }, 260);
            return;
        }

        refs.technicalBody.style.maxHeight = `${measureSectionBodyHeight(refs.technicalBody)}px`;
        void refs.technicalBody.offsetHeight;
        refs.technicalBody.classList.add('is-collapsed');
        refs.technicalBody.style.maxHeight = '0px';
    }

    function syncTechnicalSection() {
        applyTechnicalSectionExpandedState(uiState.technicalExpanded, false);
    }

    function toggleSortMenu(open) {
        uiState.sortMenuOpen = open;
        if (open) {
            uiState.moreActionsOpen = false;
            uiState.launchPlatformMenuOpen = false;
        }
        if (refs.sortMenuBtn instanceof HTMLElement) {
            refs.sortMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        if (refs.sortMenu instanceof HTMLElement) {
            refs.sortMenu.classList.toggle('is-open', open);
        }
        if (open) {
            if (refs.moreActionsBtn instanceof HTMLElement) {
                refs.moreActionsBtn.setAttribute('aria-expanded', 'false');
            }
            if (refs.moreActionsMenu instanceof HTMLElement) {
                refs.moreActionsMenu.classList.remove('is-open');
            }
            if (refs.launchPlatformBtn instanceof HTMLElement) {
                refs.launchPlatformBtn.setAttribute('aria-expanded', 'false');
            }
            if (refs.launchPlatformMenu instanceof HTMLElement) {
                refs.launchPlatformMenu.classList.remove('is-open');
            }
        }
    }

    function fitActionMenu(menu) {
        menu.style.transform = '';
        const bounds = menu.getBoundingClientRect();
        const panel = menu.closest('.content-panel')?.getBoundingClientRect();
        const left = Math.max(8, (panel?.left || 0) + 8);
        const right = Math.min(window.innerWidth - 8, (panel?.right || window.innerWidth) - 8);
        const shift = Math.max(left - bounds.left, Math.min(0, right - bounds.right));
        menu.style.transform = `translateX(${shift}px)`;
    }

    function toggleMoreActions(open) {
        uiState.moreActionsOpen = open;
        if (open) {
            toggleSortMenu(false);
            toggleLaunchPlatformMenu(false);
        }
        if (refs.moreActionsBtn instanceof HTMLElement) {
            refs.moreActionsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        if (refs.moreActionsMenu instanceof HTMLElement) {
            refs.moreActionsMenu.classList.toggle('is-open', open);
            if (open) { fitActionMenu(refs.moreActionsMenu); }
        }
    }

    function toggleLaunchPlatformMenu(open) {
        uiState.launchPlatformMenuOpen = open;
        if (open) {
            toggleSortMenu(false);
            toggleMoreActions(false);
        }
        if (refs.launchPlatformBtn instanceof HTMLElement) {
            refs.launchPlatformBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        if (refs.launchPlatformMenu instanceof HTMLElement) {
            refs.launchPlatformMenu.classList.toggle('is-open', open);
        }
    }

    function renderLaunchPlatformMenu(selectedInfobase) {
        if (!(refs.launchPlatformMenu instanceof HTMLElement)) {
            return;
        }

        const configuredPlatforms = getConfiguredPlatforms();
        const effectivePlatform = resolveEffectiveLaunchPlatform(selectedInfobase);
        refs.launchPlatformMenu.classList.toggle('is-open', uiState.launchPlatformMenuOpen);
        if (!uiState.launchPlatformMenuOpen) {
            refs.launchPlatformMenu.innerHTML = '';
            return;
        }

        if (!selectedInfobase || !configuredPlatforms.length) {
            refs.launchPlatformMenu.innerHTML = `
                <div class="menu-item platform-menu-empty" role="presentation">
                    <span>${escapeHtml(loc.none || 'None')}</span>
                </div>
            `;
            return;
        }

        const defaultPlatformPath = normalizePlatformPath(getDefaultPlatform()?.clientExePath || '');
        refs.launchPlatformMenu.innerHTML = configuredPlatforms.map(platform => {
            const clientExePath = String(platform?.clientExePath || '');
            const isSelected = normalizePlatformPath(clientExePath) === normalizePlatformPath(effectivePlatform?.clientExePath || '');
            const isDefault = normalizePlatformPath(clientExePath) === defaultPlatformPath;
            const detailParts = [];
            if (isDefault) {
                detailParts.push(loc.defaultLabel || 'Default');
            }
            detailParts.push(clientExePath);
            return `
                <button
                    class="menu-item platform-menu-item${isSelected ? ' is-selected' : ''}"
                    type="button"
                    data-platform-path="${escapeHtml(clientExePath)}"
                    title="${escapeHtml(clientExePath)}"
                >
                    <span class="codicon codicon-check sort-menu-check" aria-hidden="true"></span>
                    <span class="platform-menu-copy">
                        <span class="platform-menu-title">${escapeHtml(String(platform?.name || clientExePath))}</span>
                        <span class="platform-menu-detail">${escapeHtml(detailParts.join(' • '))}</span>
                    </span>
                </button>
            `;
        }).join('');
    }

    let lastDetailsSignature;
    function renderDetails() {
        const selected = getSelectedInfobase();
        const hasSelection = Boolean(selected);
        const clients = hasSelection ? state.vanessaClients : null;
        clientPanel?.render(clients, selected?.infobasePath || '');
        refs.startVanessaAction?.classList.toggle('hidden', !clients?.rows.length);
        const signature = JSON.stringify([selected, state.platforms, state.pendingAction, state.launcherAvailable, state.registrationKnown]);
        if (lastDetailsSignature === signature && state.clientFocusRequest <= lastClientFocusRequest) { return; }
        lastDetailsSignature = signature;
        if (hasSelection && state.vanessaClients && state.clientFocusRequest > lastClientFocusRequest) {
            lastClientFocusRequest = state.clientFocusRequest;
            const clients = document.querySelector('#vanessaClients .v-client-group');
            if (clients) { clients.open = true; clients.querySelector('summary')?.focus({ preventScroll: true }); }
        }

        if (refs.emptyState instanceof HTMLElement) {
            refs.emptyState.classList.toggle('hidden', hasSelection);
        }
        if (refs.detailsContent instanceof HTMLElement) {
            refs.detailsContent.classList.toggle('hidden', !hasSelection);
        }

        const actionButtons = Array.from(document.querySelectorAll('[data-requires-selection="true"]'));
        actionButtons.forEach(button => {
            if (button instanceof HTMLButtonElement) {
                button.disabled = !hasSelection || Boolean(state.pendingAction);
            }
        });

        if (!selected) {
            toggleMoreActions(false);
            toggleLaunchPlatformMenu(false);
            if (refs.launchPlatformLabel instanceof HTMLElement) {
                refs.launchPlatformLabel.textContent = loc.launchPlatform || loc.platform || 'Platform';
            }
            return;
        }

        if (refs.infobaseTitle instanceof HTMLElement) {
            refs.infobaseTitle.textContent = selected.displayName || '';
        }
        if (refs.infobasePath instanceof HTMLElement) {
            refs.infobasePath.textContent = selected.locationLabel || selected.infobasePath || '';
            refs.infobasePath.title = selected.locationLabel || selected.infobasePath || '';
            syncAutoScrollText(refs.detailsContent, '#infobasePath');
        }
        if (refs.stateBadge instanceof HTMLElement) {
            refs.stateBadge.textContent = getStateLabel(selected.state);
            refs.stateBadge.className = `state-pill compact is-${selected.state || 'ready'}`;
            refs.stateBadge.title = getStateHint(selected.state);
        }
        if (refs.activityBadge instanceof HTMLElement) {
            const activity = selected.operation || runtimeLabel(selected) || (selected.running ? loc.runningFromKot || 'Running from KOT' : '');
            refs.activityBadge.hidden = !activity; refs.activityBadge.textContent = activity; refs.activityBadge.title = activity;
        }
        if (refs.launcherStatus instanceof HTMLElement) {
            refs.launcherStatus.textContent = !state.registrationKnown ? loc.unchecked : selected.launcherRegistered
                ? (loc.launcherRegistered || 'Registered in 1C launcher')
                : (loc.launcherNotRegistered || 'Not registered in 1C launcher');
        }
        if (refs.lastLaunchValue instanceof HTMLElement) {
            refs.lastLaunchValue.textContent = formatLastLaunch(selected);
        }
        if (refs.lastRunLogValue instanceof HTMLElement) {
            refs.lastRunLogValue.textContent = formatValueWithPath(selected.lastRunLogAt, selected.lastRunLogPath);
        }
        if (refs.startupParametersValue instanceof HTMLElement) {
            refs.startupParametersValue.textContent = getStartupParametersLabel(selected);
        }
        if (refs.launcherValue instanceof HTMLElement) {
            refs.launcherValue.textContent = !state.registrationKnown ? loc.unchecked : selected.launcherRegistered
                ? (selected.launcherName || (loc.launcherRegistered || 'Registered in 1C launcher'))
                : (loc.launcherNotRegistered || 'Not registered in 1C launcher');
        }
        if (refs.rolesValue instanceof HTMLElement) {
            refs.rolesValue.textContent = (selected.roles || []).map(getRoleLabel).join(', ') || (loc.none || 'None');
        }
        if (refs.sourcesValue instanceof HTMLElement) {
            refs.sourcesValue.textContent = (selected.sources || []).map(getSourceLabel).join(', ') || (loc.none || 'None');
        }
        if (refs.lastSnapshotValue instanceof HTMLElement) {
            refs.lastSnapshotValue.textContent = formatValueWithPath(selected.lastSnapshotAt, selected.lastSnapshotPath);
        }
        if (refs.existsValue instanceof HTMLElement) {
            refs.existsValue.textContent = selected.exists ? (loc.present || 'Present') : (loc.absent || 'Absent');
        }
        if (refs.markerValue instanceof HTMLElement) {
            refs.markerValue.textContent = selected.markerExists ? (loc.present || 'Present') : (loc.absent || 'Absent');
        }
        if (refs.addToLauncherAction instanceof HTMLElement) {
            refs.addToLauncherAction.classList.toggle('hidden', !state.launcherAvailable || selected.launcherRegistered);
        }
        if (refs.removeFromLauncherAction instanceof HTMLElement) {
            refs.removeFromLauncherAction.classList.toggle('hidden', !state.launcherAvailable || (state.registrationKnown && !selected.launcherRegistered));
        }
        if (refs.forgetManualAction instanceof HTMLElement) {
            refs.forgetManualAction.classList.remove('hidden');
            document.getElementById('importPersonalAction')?.classList.toggle('hidden', !state.registrationKnown || selected.personal || !selected.launcherRegistered);
            document.getElementById('unpinPersonalAction')?.classList.toggle('hidden', !state.registrationKnown || !selected.personal || !selected.launcherRegistered);
        }
        if (refs.toggleHiddenActionLabel instanceof HTMLElement) {
            const icon = refs.toggleHiddenAction?.querySelector('.codicon');
            if (icon) { icon.className = selected.hidden ? 'codicon codicon-eye' : 'codicon codicon-eye-closed'; }
            refs.toggleHiddenActionLabel.textContent = selected.hidden
                ? (loc.unhideInfobase || 'Unhide infobase')
                : (loc.hideInfobase || 'Hide infobase');
        }

        const showLogsAction = document.querySelector('[data-command="showLogs"]');
        if (showLogsAction instanceof HTMLButtonElement) {
            showLogsAction.disabled = !selected.logTargets?.length || Boolean(state.pendingAction);
        }
        const revealFolderAction = document.querySelector('[data-command="revealFolder"]');
        if (revealFolderAction instanceof HTMLButtonElement) {
            revealFolderAction.disabled = !supportsFileOperations(selected) || !selected.exists || Boolean(state.pendingAction);
        }
        const copyBaseAction = document.querySelector('[data-command="copyBase"]');
        if (copyBaseAction instanceof HTMLButtonElement) {
            copyBaseAction.disabled = !supportsFileOperations(selected) || !selected.exists || Boolean(state.pendingAction);
        }
        const recreateAction = document.querySelector('[data-command="recreate"]');
        if (recreateAction instanceof HTMLButtonElement) {
            recreateAction.disabled = !supportsFileOperations(selected) || Boolean(state.pendingAction);
        }
        const editBaseAction = document.querySelector('[data-command="editBase"]');
        if (editBaseAction instanceof HTMLButtonElement) {
            editBaseAction.disabled = !supportsFileOperations(selected) || Boolean(state.pendingAction);
        }
        const saveCfAction = document.querySelector('[data-command="saveCf"]');
        if (saveCfAction instanceof HTMLButtonElement) {
            saveCfAction.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
        }
        const openDesignerAction = document.querySelector('[data-command="openDesigner"]');
        if (openDesignerAction instanceof HTMLButtonElement) {
            openDesignerAction.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
        }
        const startFormExplorerAction = document.querySelector('[data-command="startFormExplorer"]');
        if (startFormExplorerAction instanceof HTMLButtonElement) {
            startFormExplorerAction.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
        }
        document.querySelectorAll('[data-command="restoreDt"], [data-command="restoreFromTemplate"]').forEach(action => {
            if (action instanceof HTMLButtonElement) {
                action.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
            }
        });
        const exportDtAction = document.querySelector('[data-command="exportDt"]');
        if (exportDtAction instanceof HTMLButtonElement) {
            exportDtAction.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
        }
        document.querySelectorAll('[data-command="updateConfig"], [data-command="updateFromTemplate"]').forEach(action => {
            if (action instanceof HTMLButtonElement) {
                action.disabled = !supportsDesignerOperations(selected) || Boolean(state.pendingAction);
            }
        });
        const effectivePlatform = resolveEffectiveLaunchPlatform(selected);
        const launchPlatformLabel = formatPlatformButtonLabel(effectivePlatform);
        if (refs.launchPlatformBtn instanceof HTMLButtonElement) {
            refs.launchPlatformBtn.disabled = Boolean(state.pendingAction) || getConfiguredPlatforms().length === 0;
            refs.launchPlatformBtn.title = effectivePlatform?.clientExePath || launchPlatformLabel;
        }
        if (refs.launchPlatformLabel instanceof HTMLElement) {
            refs.launchPlatformLabel.textContent = launchPlatformLabel;
            refs.launchPlatformLabel.title = effectivePlatform?.clientExePath || launchPlatformLabel;
        }
        renderLaunchPlatformMenu(selected);

        syncTechnicalSection();
    }

    function renderStatus() {
        if (refs.statusChip instanceof HTMLElement && refs.statusValue instanceof HTMLElement) {
            const chipState = state.pendingAction
                ? 'busy'
                : (state.lastError ? 'error' : 'idle');
            const statusText = state.pendingAction
                ? shortenStatusText(state.pendingAction)
                : (state.lastError ? (loc.lastError || 'Error') : getStateLabel('ready'));
            refs.statusChip.setAttribute('data-state', chipState);
            refs.statusChip.title = state.pendingAction || state.lastError || '';
            refs.statusValue.textContent = statusText;
        }

        const hasError = Boolean(state.lastError);
        if (refs.errorPanel instanceof HTMLElement) {
            refs.errorPanel.classList.toggle('hidden', !hasError);
        }
        if (refs.errorValue instanceof HTMLElement) {
            refs.errorValue.textContent = hasError ? state.lastError : '';
        }
    }

    document.addEventListener('click', event => {
        for (const menu of document.querySelectorAll('.action-category-menu[open]')) { if (!menu.contains(event.target) || event.target.closest('[data-command]')) { menu.open = false; } }
    });

    function render() {
        if (refs.searchInput instanceof HTMLInputElement && refs.searchInput.value !== uiState.searchQuery) {
            refs.searchInput.value = uiState.searchQuery;
        }
        if (refs.sortMenuLabel instanceof HTMLElement) {
            refs.sortMenuLabel.textContent = getSortModeLabel(state.sortMode);
            refs.sortMenuLabel.title = getSortModeLabel(state.sortMode);
        }
        if (refs.sortMenu instanceof HTMLElement) {
            refs.sortMenu.querySelectorAll('[data-sort-mode]').forEach(item => {
                if (!(item instanceof HTMLElement)) {
                    return;
                }
                item.classList.toggle('is-selected', item.dataset.sortMode === state.sortMode);
            });
            refs.sortMenu.querySelectorAll('[data-toggle-show-hidden]').forEach(item => {
                if (!(item instanceof HTMLElement)) {
                    return;
                }
                item.classList.toggle('is-selected', Boolean(state.showHidden));
            });
        }

        renderList();
        renderClientOverview();
        renderDetails();
        renderStatus();
    }

    refs.refreshBtn?.addEventListener('click', () => {
        vscode.postMessage({ command: 'refresh' });
    });

    refs.createBtn?.addEventListener('click', () => {
        vscode.postMessage({ command: 'create' });
    });


    refs.manageEtalonBasesBtn?.addEventListener('click', () => {
        vscode.postMessage({ command: 'manageEtalonBases' });
    });

    refs.searchInput?.addEventListener('input', event => {
        uiState.searchQuery = event.target instanceof HTMLInputElement ? event.target.value : '';
        persistUiState();
        render();
    });

    refs.sortMenuBtn?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        toggleSortMenu(!uiState.sortMenuOpen);
    });

    refs.technicalToggle?.addEventListener('click', () => {
        uiState.technicalExpanded = !uiState.technicalExpanded;
        persistUiState();
        applyTechnicalSectionExpandedState(uiState.technicalExpanded, true);
    });

    refs.moreActionsBtn?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        toggleMoreActions(!uiState.moreActionsOpen);
    });

    refs.launchPlatformBtn?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (state.pendingAction || !getConfiguredPlatforms().length) {
            return;
        }
        toggleLaunchPlatformMenu(!uiState.launchPlatformMenuOpen);
        renderLaunchPlatformMenu(getSelectedInfobase());
    });

    let rowContextMenu;
    function closeRowContextMenu() { rowContextMenu?.remove(); rowContextMenu = undefined; }
    refs.infobaseList?.addEventListener('contextmenu', event => {
        const path = event.target.closest?.('.infobase-item')?.dataset.path;
        const record = getInfobaseByPath(path);
        if (!record) { closeRowContextMenu(); return; }
        event.preventDefault();
        const toggle = rowContextMenu?.dataset.path === path;
        closeRowContextMenu();
        if (toggle) { return; }
        if (state.selectedInfobasePath !== path) {
            state.selectedInfobasePath = path; state.vanessaClients = null; render();
            vscode.postMessage({ command: 'select', infobasePath: path });
        }
        const menu = document.createElement('div');
        menu.className = 'infobase-row-context-menu';
        menu.dataset.path = path; menu.setAttribute('role', 'menu');
        const seen = new Set();
        for (const action of document.querySelectorAll('#detailsContent button[data-command]')) {
            const command = action.dataset.command;
            if (seen.has(command) || action.closest('.hidden') || command === 'configureLaunchKeys') { continue; }
            seen.add(command);
            const button = action.cloneNode(true);
            button.removeAttribute('id');
            button.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
            button.removeAttribute('data-command'); button.className = 'menu-item';
            button.setAttribute('role', 'menuitem');
            button.onclick = () => {
                closeRowContextMenu();
                vscode.postMessage({ command, infobasePath: path, platformClientExePath: getEffectiveLaunchPlatformClientExePath(record) });
            };
            menu.append(button);
        }
        if (!menu.childElementCount) { return; }
        rowContextMenu = menu; document.body.append(menu);
        const rect = menu.getBoundingClientRect();
        menu.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - rect.width)) + 'px';
        menu.style.top = Math.max(0, Math.min(event.clientY, window.innerHeight - rect.height)) + 'px';
    });
    document.addEventListener('pointerdown', event => {
        if (event.button !== 2 && !rowContextMenu?.contains(event.target)) { closeRowContextMenu(); }
    });
    document.documentElement?.addEventListener('pointerleave', closeRowContextMenu);
    refs.infobaseList?.addEventListener('click', event => {
        const target = event.target instanceof HTMLElement
            ? event.target.closest('.infobase-item')
            : null;
        if (!(target instanceof HTMLElement)) {
            return;
        }

        const targetPath = target.dataset.path || '';
        if (!targetPath) {
            return;
        }

        const targetRecord = getInfobaseByPath(targetPath);
        if (!targetRecord) {
            return;
        }

        const now = Date.now();
        const isDoubleClick = clickState.lastInfobasePath === targetPath
            && now - clickState.lastTimestamp <= 400;
        clickState.lastInfobasePath = targetPath;
        clickState.lastTimestamp = now;

        if (state.selectedInfobasePath !== targetPath) {
            state.selectedInfobasePath = targetPath;
            state.vanessaClients = null;
        }
        render();
        vscode.postMessage({ command: 'select', infobasePath: targetPath });
        if (isDoubleClick && !state.pendingAction) {
            vscode.postMessage({
                command: 'openEnterprise',
                infobasePath: targetPath,
                platformClientExePath: getEffectiveLaunchPlatformClientExePath(targetRecord)
            });
        }
    });

    refs.infobaseList?.addEventListener('dragstart', event => {
        const target = event.target instanceof HTMLElement
            ? event.target.closest('.infobase-item')
            : null;
        if (!(target instanceof HTMLElement) || !isManualDragEnabled()) {
            event.preventDefault();
            return;
        }

        const targetPath = target.dataset.path || '';
        if (!targetPath) {
            event.preventDefault();
            return;
        }

        dragState.draggedPath = targetPath;
        target.classList.add('is-dragging');
        if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', targetPath);
        }
    });

    refs.infobaseList?.addEventListener('dragover', event => {
        if (!isManualDragEnabled() || !dragState.draggedPath) {
            return;
        }

        const target = event.target instanceof HTMLElement
            ? event.target.closest('.infobase-item')
            : null;
        if (!(target instanceof HTMLElement)) {
            return;
        }

        const targetPath = target.dataset.path || '';
        if (!targetPath || targetPath === dragState.draggedPath) {
            return;
        }

        event.preventDefault();
        clearDropIndicator();
        const placement = getDropPlacement(target, event.clientY);
        target.classList.add(placement === 'after' ? 'is-drop-after' : 'is-drop-before');
        dragState.targetPath = targetPath;
        dragState.placement = placement;
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'move';
        }
    });

    refs.infobaseList?.addEventListener('drop', event => {
        if (!isManualDragEnabled() || !dragState.draggedPath || !dragState.targetPath) {
            clearDropIndicator();
            dragState.draggedPath = '';
            return;
        }

        event.preventDefault();
        const movedInfobasePath = dragState.draggedPath;
        const targetInfobasePath = dragState.targetPath;
        const dropPlacement = dragState.placement;
        clearDropIndicator();
        dragState.draggedPath = '';
        vscode.postMessage({
            command: 'reorderManual',
            movedInfobasePath,
            targetInfobasePath,
            dropPlacement
        });
    });

    refs.infobaseList?.addEventListener('dragend', () => {
        clearDropIndicator();
        dragState.draggedPath = '';
    });

    document.body.addEventListener('click', event => {
        const actionTarget = event.target instanceof HTMLElement
            ? event.target.closest('[data-command]')
            : null;

        if (actionTarget instanceof HTMLElement) {
            const command = actionTarget.dataset.command || '';
            const selected = getSelectedInfobase();
            if (command && selected) {
                toggleMoreActions(false);
                toggleLaunchPlatformMenu(false);
                vscode.postMessage({
                    command,
                    infobasePath: selected.infobasePath,
                    platformClientExePath: getEffectiveLaunchPlatformClientExePath(selected)
                });
                return;
            }
        }

        const platformTarget = event.target instanceof HTMLElement
            ? event.target.closest('[data-platform-path]')
            : null;
        if (platformTarget instanceof HTMLElement) {
            const selected = getSelectedInfobase();
            const platformClientExePath = platformTarget.dataset.platformPath || '';
            if (selected && platformClientExePath) {
                toggleLaunchPlatformMenu(false);
                vscode.postMessage({
                    command: 'setPreferredPlatform',
                    infobasePath: selected.infobasePath,
                    platformClientExePath
                });
            }
            return;
        }

        const sortTarget = event.target instanceof HTMLElement
            ? event.target.closest('[data-sort-mode]')
            : null;
        if (sortTarget instanceof HTMLElement) {
            const sortMode = sortTarget.dataset.sortMode || '';
            if (sortMode) {
                toggleSortMenu(false);
                vscode.postMessage({ command: 'setSortMode', sortMode });
                return;
            }
        }

        const toggleHiddenTarget = event.target instanceof HTMLElement
            ? event.target.closest('[data-toggle-show-hidden]')
            : null;
        if (toggleHiddenTarget instanceof HTMLElement) {
            vscode.postMessage({ command: 'setShowHidden', showHidden: !state.showHidden });
            return;
        }

        if (!(event.target instanceof HTMLElement) || !event.target.closest('.menu-shell')) {
            toggleMoreActions(false);
            toggleSortMenu(false);
            toggleLaunchPlatformMenu(false);
        }
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            if (editing && !state.pendingAction) { toggleEditing(); }
            closeRowContextMenu();
            toggleMoreActions(false);
            toggleSortMenu(false);
            toggleLaunchPlatformMenu(false);
        }
    });

    window.addEventListener('resize', () => {
        if (uiState.moreActionsOpen && refs.moreActionsMenu instanceof HTMLElement) { fitActionMenu(refs.moreActionsMenu); }
        syncAutoScrollText(
            refs.infobaseList instanceof HTMLElement ? refs.infobaseList : document.body,
            '.infobase-item-title, .infobase-item-path'
        );
    });

    window.addEventListener('message', event => {
        const message = event.data || {};
        if (message.command === 'clearBatchSelection') {
            selectedIds.clear();
            for (const input of refs.infobaseList?.querySelectorAll('input[data-id]') ?? []) { input.checked = false; }
            updateSelection();
            return;
        }
        if (message.command !== 'renderState') {
            return;
        }

        if (message.state && !!state.registrationKnown !== !!message.state.registrationKnown) {
            editing = false;
            selectedIds.clear();
            closeRowContextMenu();
            toggleSortMenu(false);
            uiState.searchQuery = '';
            persistUiState();
        }
        state = message.state || state;
        const visibleIds = new Set(getVisibleInfobases().map(base => base.id));
        for (const id of selectedIds) { if (!visibleIds.has(id)) { selectedIds.delete(id); } }
        render();
    });

    render();
})();
