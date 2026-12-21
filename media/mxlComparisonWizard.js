(function () {
    'use strict';

    const vscode = acquireVsCodeApi();
    const byId = id => document.getElementById(id);
    const root = byId('wizard');
    const message = byId('message');
    const compare = byId('compare');
    const close = byId('close');
    const groups = ['source', 'compiled', 'standalone'];
    const pickers = ['first', 'second'].map(side => ({
        side, panel: byId(side + '-panel'), group: byId(side + '-group'), path: byId(side + '-path'),
        search: byId(side + '-search'), files: byId(side + '-files'), results: byId(side + '-results'),
        drop: byId(side + '-drop'), browse: byId(side + '-browse')
    }));
    let labels;
    let projectFiles = [];
    let projectError = false;
    let busy = false;
    let sequence = 0;
    const pending = new Map();

    function request(action, fields = {}) {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            vscode.postMessage({ action, id, ...fields });
        });
    }

    window.addEventListener('message', event => {
        const reply = event.data;
        const waiter = pending.get(reply?.id);
        if (!waiter) { return; }
        pending.delete(reply.id);
        if (reply.error) { waiter.reject(new Error(reply.error)); }
        else { waiter.resolve(reply); }
    });

    function updateButtons() {
        const unavailable = busy || !labels;
        for (const picker of pickers) {
            for (const control of [picker.group, picker.path, picker.search, picker.browse]) { control.disabled = unavailable; }
            picker.files.querySelectorAll('button').forEach(button => { button.disabled = unavailable; });
        }
        close.disabled = unavailable;
        compare.disabled = unavailable || pickers.some(picker => !picker.path.value.trim());
        root.setAttribute('aria-busy', String(unavailable));
    }

    function renderFiles(picker) {
        if (!labels) { return; }
        const query = picker.search.value.trim().toLocaleLowerCase();
        const matches = projectFiles.filter(file => file.groups.includes(picker.group.value) &&
            (!query || (file.label + '\n' + file.path).toLocaleLowerCase().includes(query)));
        const current = picker.path.value.trim().toLocaleLowerCase();
        const visible = matches.slice(0, 200).map(file => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'file-option';
            button.textContent = file.label;
            button.title = file.path;
            button.setAttribute('role', 'option');
            button.setAttribute('aria-selected', String(file.path.toLocaleLowerCase() === current));
            button.disabled = busy;
            button.addEventListener('click', () => {
                clearMessage();
                picker.path.value = file.path;
                renderFiles(picker); updateButtons();
                picker.path.focus();
            });
            return button;
        });
        picker.files.replaceChildren(...visible);
        picker.results.textContent = projectError ? labels.projectError : !matches.length ? labels.empty :
            matches.length > 200 ? matches.length + ' · ' + labels.limited : String(matches.length);
    }

    function clearMessage() {
        message.textContent = '';
        message.classList.remove('error');
    }

    async function perform(work, picker, status = '') {
        if (busy) { return; }
        busy = true;
        clearMessage();
        message.textContent = status;
        updateButtons();
        try {
            const result = await work();
            if (picker && result?.path) {
                picker.path.value = result.path;
                renderFiles(picker);
            }
            message.textContent = result?.compared ? labels.compared : '';
        } catch (error) {
            message.textContent = String(error.message || error);
            message.classList.add('error');
        } finally {
            busy = false;
            updateButtons();
        }
    }

    function compareSelected() {
        if (pickers.some(picker => !picker.path.value.trim())) { return; }
        void perform(() => request('compare', { firstPath: pickers[0].path.value, secondPath: pickers[1].path.value }), undefined, labels.comparing);
    }

    function bytesToBase64(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    }

    async function upload(file) {
        await request('dropBegin', { name: file.name, size: file.size });
        for (let offset = 0; offset < file.size; offset += 256 * 1024) {
            const bytes = new Uint8Array(await file.slice(offset, offset + 256 * 1024).arrayBuffer());
            await request('dropChunk', { offset, base64: bytesToBase64(bytes) });
        }
        return request('dropFinish');
    }

    function dropped(event, picker) {
        if (busy || !labels) { return; }
        const transfer = event.dataTransfer;
        const uris = (transfer.getData('text/uri-list') || '').split(/\r?\n/u).map(uri => uri.trim()).filter(uri => uri && !uri.startsWith('#'));
        const files = Array.from(transfer.files || []);
        if (!files.length) {
            for (const item of Array.from(transfer.items || [])) {
                const file = item.kind === 'file' ? item.getAsFile() : null;
                if (file) { files.push(file); }
            }
        }
        const invalid = () => { message.textContent = labels.invalid; message.classList.add('error'); };
        if (uris.length > 1 || files.length > 1) { invalid(); return; }
        const file = files[0];
        const plainText = (transfer.getData('text/plain') || '').trim().replace(/^"(.*)"$/u, '$1');
        const localPath = uris[0] || file?.path || (/^(?:file:|[a-z]:[\\/]|[\\/]{1,2})/iu.test(plainText) ? plainText : undefined);
        if (localPath) {
            void perform(async () => {
                try { return await request('dropPath', { path: localPath }); }
                catch (error) {
                    if (!file || !/\.mxl$/iu.test(file.name)) { throw error; }
                    message.textContent = labels.uploading;
                    return upload(file);
                }
            }, picker);
            return;
        }
        if (!file || !/\.mxl$/iu.test(file.name)) { invalid(); return; }
        void perform(() => upload(file), picker, labels.uploading);
    }

    for (const picker of pickers) {
        picker.panel.addEventListener('dragover', event => {
            const types = Array.from(event.dataTransfer?.types || []);
            if (types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain')) {
                event.preventDefault(); event.stopPropagation();
                event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
                picker.drop.classList.toggle('active', !busy);
            }
        }, true);
        picker.panel.addEventListener('dragleave', () => picker.drop.classList.remove('active'), true);
        picker.panel.addEventListener('drop', event => {
            event.preventDefault(); event.stopPropagation(); picker.drop.classList.remove('active'); dropped(event, picker);
        }, true);
        picker.group.addEventListener('change', () => renderFiles(picker));
        picker.search.addEventListener('input', () => renderFiles(picker));
        picker.search.addEventListener('keydown', event => {
            if (event.key === 'ArrowDown') { event.preventDefault(); picker.files.querySelector('button')?.focus(); }
        });
        picker.files.addEventListener('keydown', event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') { return; }
            const current = event.target.closest('button');
            if (!current) { return; }
            event.preventDefault();
            (event.key === 'ArrowDown' ? current.nextElementSibling : current.previousElementSibling || picker.search)?.focus();
        });
        picker.path.addEventListener('input', () => { clearMessage(); renderFiles(picker); updateButtons(); });
        picker.path.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); compareSelected(); } });
        picker.browse.addEventListener('click', () => void perform(() => request('browse', { side: picker.side, path: picker.path.value }), picker));
    }
    close.addEventListener('click', () => void perform(() => request('cancel')));
    compare.addEventListener('click', compareSelected);

    void perform(async () => {
        const state = await request('ready');
        labels = state.labels;
        projectFiles = state.projectFiles;
        projectError = state.projectError;
        const initial = projectFiles.find(file => file.path.toLocaleLowerCase() === state.firstPath?.toLocaleLowerCase());
        for (const picker of pickers) {
            const options = groups.map(group => {
                const option = document.createElement('option');
                option.value = group;
                option.textContent = labels[group] + ' (' + projectFiles.filter(file => file.groups.includes(group)).length + ')';
                return option;
            });
            picker.group.replaceChildren(...options);
            picker.group.value = picker.side === 'first' ? initial?.groups[0] || 'source' : 'compiled';
            picker.path.value = picker.side === 'first' ? state.firstPath || '' : '';
            picker.path.placeholder = labels.path;
            picker.search.placeholder = labels.search;
            picker.search.setAttribute('aria-label', labels.search);
            renderFiles(picker);
        }
        requestAnimationFrame(() => pickers[0].search.focus());
    });
})();
