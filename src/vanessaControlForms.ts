import { formCheckHeadings, formStepContext, formStepElementState, formStepHash, formStepSection, formStepTarget, formSuggestionHeadings, type VanessaFormStepCache, type VanessaFormStepResult } from './vanessaControlFormSteps';
import { redactVanessaDiagnosticText } from './vanessaControlRedaction';
import type { FormExplorerElementInfo, FormExplorerSnapshot } from './formExplorerTypes';

export interface VanessaFormIdentity { readonly client: string; readonly windowTitle: string; readonly formName: string }
export interface VanessaFormWindows { readonly client: string; readonly titles: readonly string[] }
export type VanessaFormTool = 'get_form_analysis' | 'get_form_element_data' | 'get_window_list_testclient' | 'window_management' | 'manage_form_elements' | 'get_form_element_steps' | 'get_active_form_element' | 'save_table_document_to_file';
export interface VanessaFormPorts {
    readonly supportsElementSteps?: boolean;
    readonly supportsActiveElement?: boolean;
    readonly treeIncludesEffectiveVisibility?: boolean;
    readonly supportsFormMenus?: boolean;
    identity(): Promise<VanessaFormIdentity>;
    request(tool: VanessaFormTool, args: Readonly<Record<string, unknown>>): Promise<unknown>;
    isCurrent?(): boolean;
}
export class VanessaFormControlError extends Error {
    constructor(message: string, readonly details?: string) { super(message); }
}
export class VanessaFormContextChangedError extends VanessaFormControlError {}
const unconfirmed = (details?: string) => new VanessaFormControlError('The Vanessa form response was not confirmed. Refresh the form.', details);
const changed = () => new VanessaFormContextChangedError('The Vanessa client, window or session changed. Refresh the form.');
function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function vanessaFormReplyText(reply: unknown): string {
    const result = record(reply); const content = result?.content;
    if (!Array.isArray(content) || content.length !== 1) { throw unconfirmed(); }
    const block = record(content[0]);
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 1_000_000 || block.text.includes('\u0000')) { throw unconfirmed(); }
    const text = block.text.replace(/\r\n/gu, '\n');
    if (result?.isError) {
        const reason = /^(?:ACTION_FAILED|INVALID_PARAMS): (?:Error: |Ошибка: )?([^\r\n]+)/u.exec(text)?.[1];
        throw unconfirmed(reason && redactVanessaDiagnosticText(reason).slice(0, 1_000));
    }
    return text;
}
function boolean(value: string): boolean | undefined {
    return ['да', 'yes', 'true'].includes(value.toLocaleLowerCase()) ? true : ['нет', 'no', 'false'].includes(value.toLocaleLowerCase()) ? false : undefined;
}
const stamp = (identity: VanessaFormIdentity) => JSON.stringify([identity.client, identity.windowTitle, identity.formName]);
function kind(type: string): string {
    return /таблица\s*формы|form\s*table/iu.test(type) ? 'table' : /кнопк|button/iu.test(type) ? 'button'
        : /декорац|decoration/iu.test(type) ? 'decoration'
        : /групп|group|командн.*панел|commandbar/iu.test(type) ? 'group' : /поле|field/iu.test(type) ? 'field' : 'element';
}

/** .45 noncompact tree formatter is unescaped text. Reject ambiguity, never infer omitted state. */
export function parseVanessaFormTree(reply: unknown, identity: VanessaFormIdentity, generatedAt: string, effectiveVisibility = false): FormExplorerSnapshot {
    const text = vanessaFormReplyText(reply).trim();
    const match = /^# (?:Анализ текущей формы|Analysis of the current form)\n\n## (?:Элементы формы|Form elements)\n(?:```text\n([\s\S]*?)\n```|Нет данных\.|No data available\.)$/u.exec(text);
    if (!match) { throw unconfirmed(); }
    const rows = (match[1]?.split('\n').filter(Boolean) ?? []).map(line => {
        const row = /^(-{1,30}) (.*) \[([^\[\]{}\n]*)\] \{([^{}\n]+)\} \{(?:Видимость|Visibility):([^{}\n]+)\}(?: \{(?:Видимость с учетом родителей|Visibility considering parent elements):([^{}\n]+)\})?$/u.exec(line);
        if (!row) { throw unconfirmed(); }
        return row;
    });
    const forms = rows.filter(row => row[1] === '--' && ['Тестируемая форма', 'Tested form'].includes(row[4]));
    const formNames = forms.map(row => row[3]);
    const visibilityIncludesParents = effectiveVisibility || rows.some(row => row[6] !== undefined);
    // VA .52 compares localized window/form types with Russian literals. A false scaffold
    // makes every descendant appear hidden. Element details query the real platform elements.
    const unreliableTreeVisibility = visibilityIncludesParents && forms.some(row => row[3] === identity.formName && row[4] === 'Tested form' && boolean(row[5]) === false)
        && rows.some(row => row[1] === '-' && row[4] === 'Tested client application window' && boolean(row[5]) === false);
    // Desktop windows can contain several embedded forms with the same control names.
    // Only the branch confirmed by get_active_window_data belongs to the active form.
    const scoped = formNames.length > 1;
    if (scoped && formNames.filter(name => name === identity.formName).length !== 1) { throw unconfirmed(); }
    const roots: FormExplorerElementInfo[] = []; const stack: Array<{ path: string; children: FormExplorerElementInfo[]; wrapper: boolean; included: boolean }> = [];
    const paths = new Set<string>(); let previous = -1;
    if (rows.length > 5_000) { throw unconfirmed(); }
    for (const row of rows) {
        const depth = row[1].length - 1;
        const declaredVisible = boolean(row[5]);
        const visible = row[6] === undefined ? declaredVisible : boolean(row[6]);
        // At depth 30 the upstream formatter clamps indentation; hierarchy is no longer provable.
        if (depth >= 29 || depth > previous + 1 || declaredVisible === undefined || visible === undefined || !stack[depth - 1] && depth !== 0) { throw unconfirmed(); }
        const parent = depth === 0 ? { path: 'Form', children: roots, included: true } : stack[depth - 1];
        const wrapper = ['Тестируемое окно клиентского приложения', 'Tested client application window', 'Тестируемая форма', 'Tested form'].includes(row[4]);
        if (wrapper && (depth > 1 || !parent || depth === 1 && !stack[0]?.wrapper)) { throw unconfirmed(); }
        if (wrapper) { stack[depth] = { ...parent, wrapper, included: parent.included && (!scoped || depth !== 1 || row[3] === identity.formName) }; }
        else {
            if (!row[3] || /[.\r\n]/u.test(row[3])) { throw unconfirmed(); }
            const path = `${parent.path}.${row[3]}`;
            if (parent.included) { if (paths.has(path)) { throw unconfirmed(); } paths.add(path); }
            const element: FormExplorerElementInfo = { path, name: row[3], title: row[2], type: row[4], kind: kind(row[4]),
                visible: unreliableTreeVisibility && declaredVisible && !visible ? undefined : visible, children: [] };
            if (parent.included) { parent.children.push(element); }
            stack[depth] = { path, children: element.children, wrapper: false, included: parent.included };
        }
        stack.length = depth + 1; previous = depth;
    }
    return { schemaVersion: 1, generatedAt, source: { application: 'Vanessa Automation', adapter: 'MCP', origin: 'live', sessionId: stamp(identity),
        ...(visibilityIncludesParents ? { visibilityIncludesParents } : {}) },
        form: { windowTitle: identity.windowTitle, title: identity.windowTitle, name: identity.formName, metadataPath: identity.formName },
        elements: roots, tables: [], attributes: [], commands: [], notes: [] };
}

export function parseVanessaFormElement(reply: unknown, expectedName: string): Partial<FormExplorerElementInfo> {
    const lines = vanessaFormReplyText(reply).trim().split('\n');
    if (!/^# (?:Данные элемента формы|Form element data)$/iu.test(lines.shift() ?? '')) { throw unconfirmed(); }
    const sections = [/^## (?:Основная информация|Basic information)$/iu, /^## (?:Значение элемента формы|Form element value)$/iu, /^## (?:Состояние|State)$/iu];
    let section = -1;
    const fields = new Map<string, string>(); let multilineKey: string | undefined;
    const labels = new Map(Object.entries({ name: 'Имя', title: 'Заголовок', kind: 'Вид', type: 'Тип', value: 'Значение', presentation: 'Представление',
        availability: 'Доступность', visibility: 'Видимость', 'effective visibility': 'Эффективная видимость',
        readonly: 'ТолькоПросмотр', 'read only': 'ТолькоПросмотр', mark: 'Пометка', 'table in edit mode': 'Таблица в режиме редактирования' }));
    const keys = [['Имя', 'Заголовок', 'Вид', 'Тип'], ['Значение', 'Представление'],
        ['Доступность', 'Видимость', 'Эффективная видимость', 'ТолькоПросмотр', 'Пометка', 'Таблица в режиме редактирования']];
    for (const line of lines) {
        if (line.startsWith('## ')) { if (!sections[++section]?.test(line)) { throw unconfirmed(); } multilineKey = undefined; continue; }
        const field = /^- ([^:]+): (.*)$/u.exec(line);
        const key = field && (labels.get(field[1].toLocaleLowerCase()) ?? field[1]);
        if (field && key && keys[section]?.includes(key)) {
            if (fields.has(key)) { throw unconfirmed(); }
            fields.set(key, field[2]); multilineKey = section === 1 ? key : undefined;
        } else if (multilineKey && section === 1) { fields.set(multilineKey, fields.get(multilineKey) + '\n' + line); }
        else if (line.trim()) { throw unconfirmed(); }
    }
    if (section !== 2 || fields.get('Имя') !== expectedName) { throw unconfirmed(); }
    const result: Partial<FormExplorerElementInfo> = { name: expectedName, title: fields.get('Заголовок'), valuePreview: (fields.get('Представление') ?? fields.get('Значение'))?.replace(/\n+$/u, '') };
    for (const [key, target] of [['Доступность', 'available'], ['Видимость', 'visible'], ['ТолькоПросмотр', 'readOnly']] as const) {
        if (fields.has(key)) { const value = boolean(fields.get(key)!); if (value === undefined) { throw unconfirmed(); } result[target] = value; }
    }
    const effective = fields.get('Эффективная видимость');
    if (effective !== undefined && !/^(?:недоступна|not available|unavailable)(?:\s|\.|$)/iu.test(effective)) {
        const value = boolean(effective);
        if (value === undefined) { throw unconfirmed(); }
        result.visible = value;
    }
    return result;
}

export class VanessaRuntimeForms {
    constructor(private readonly ports: VanessaFormPorts) {}
    /** Background polling follows form changes; in-place structure changes require an explicit full read. */
    async refresh(snapshot: FormExplorerSnapshot): Promise<FormExplorerSnapshot> {
        if (snapshot.source?.adapter === 'MCP' && snapshot.source.sessionId === stamp(await this.identity())) { return this.activeElement(snapshot); }
        return this.read();
    }
    async read(): Promise<FormExplorerSnapshot> {
        return this.activeElement(await this.readTree());
    }
    private async readTree(): Promise<FormExplorerSnapshot> {
        const identity = await this.identity();
        const reply = await this.request('get_form_analysis', { format: 'elements', compact: false, only_visible: false,
            ...(this.ports.supportsFormMenus ? { include_menus: true } : {}) });
        await this.checkIdentity(stamp(identity));
        return parseVanessaFormTree(reply, identity, new Date().toISOString(), this.ports.treeIncludesEffectiveVisibility);
    }
    async saveTableDocument(elementName: string, outputPath: string): Promise<void> {
        // The failed step already identifies a document. Export does not depend on keyboard focus.
        const snapshot = await this.readTree();
        const identity = snapshot.source?.sessionId;
        if (!identity) { throw unconfirmed(); }
        const elements: FormExplorerElementInfo[] = [];
        const collect = (rows: readonly FormExplorerElementInfo[]) => {
            for (const row of rows) { elements.push(row); collect(row.children); }
        };
        collect(snapshot.elements);
        const key = elementName.toLocaleLowerCase();
        const byName = elements.filter(element => element.name?.toLocaleLowerCase() === key);
        const matches = byName.length ? byName : elements.filter(element => element.title?.toLocaleLowerCase() === key);
        if (matches.length !== 1 || !matches[0].name || matches[0].visible === false) { throw new VanessaFormControlError('The failed step spreadsheet is not uniquely available on the active test-client form.'); }
        await this.checkIdentity(identity);
        await this.request('save_table_document_to_file', { form_element_name: matches[0].name, file_name: outputPath, format: 'mxl' });
        await this.checkIdentity(identity);
    }
    private async activeElement(snapshot: FormExplorerSnapshot): Promise<FormExplorerSnapshot> {
        if (!this.ports.supportsActiveElement) { return snapshot; }
        const text = vanessaFormReplyText(await this.request('get_active_form_element', {}));
        const blocks = [...text.matchAll(/^```json\n([\s\S]*?)\n```/gmu)];
        if (blocks.length !== 1) { throw unconfirmed(); }
        let value: Record<string, unknown> | undefined;
        try { value = record(JSON.parse(blocks[0][1])); } catch { throw unconfirmed(); }
        if (!value || typeof value.state !== 'string') { throw unconfirmed(); }
        // get_active_window_data preserves trailing spaces in captions; get_active_form_element trims them.
        const formName = record(value.form)?.name;
        const window = value.window;
        if (formName && formName !== snapshot.form.name || window && (typeof window !== 'string' || window.trimEnd() !== snapshot.form.windowTitle?.trimEnd())) { throw changed(); }
        const name = record(value.column)?.name || record(value.element)?.name;
        const table = record(value.table)?.name;
        const matches: string[] = [];
        const find = (rows: readonly FormExplorerElementInfo[], parent?: string) => {
            for (const row of rows) {
                const owner = row.kind === 'table' ? row.name : parent;
                if (value?.state === 'focused' && typeof name === 'string' && row.name === name && (!table || owner === table)) { matches.push(row.path); }
                find(row.children, owner);
            }
        };
        find(snapshot.elements);
        const path = matches.length === 1 ? matches[0] : undefined;
        await this.checkIdentity(snapshot.source!.sessionId!);
        const mark = (rows: FormExplorerElementInfo[]): FormExplorerElementInfo[] => rows.map(row => ({ ...row, active: row.path === path, children: mark(row.children) }));
        if (path === snapshot.form.activeElementPath) { return snapshot; }
        return { ...snapshot, generatedAt: new Date().toISOString(), form: { ...snapshot.form, activeElementPath: path }, elements: mark(snapshot.elements) };
    }
    async element(snapshot: FormExplorerSnapshot, path: string): Promise<FormExplorerSnapshot> {
        if (snapshot.source?.adapter !== 'MCP' || !snapshot.source.sessionId) { throw changed(); }
        await this.checkIdentity(snapshot.source.sessionId);
        const elements: FormExplorerElementInfo[] = [];
        const collect = (rows: FormExplorerElementInfo[]) => { for (const row of rows) { elements.push(row); collect(row.children); } }; collect(snapshot.elements);
        const selected = elements.find(row => row.path === path);
        if (!selected?.name || elements.filter(row => row.name === selected.name).length !== 1) {
            throw new VanessaFormControlError('This form element has no unique MCP name. Refresh the form or use the snapshot source.');
        }
        let details: Partial<FormExplorerElementInfo>;
        try { details = parseVanessaFormElement(await this.request('get_form_element_data', { element_name: selected.name }), selected.name); }
        finally { await this.checkIdentity(snapshot.source.sessionId); }
        if (selected.visible === false && details.visible === true) { details.visible = false; }
        const update = (rows: FormExplorerElementInfo[]): FormExplorerElementInfo[] => rows.map(row => ({ ...row, ...(row.path === path ? details : {}), children: update(row.children) }));
        return { ...snapshot, generatedAt: new Date().toISOString(), elements: update(snapshot.elements) };
    }
    async clickHyperlink(snapshot: FormExplorerSnapshot, path: string): Promise<void> {
        const inspected = await this.element(snapshot, path);
        const find = (rows: FormExplorerElementInfo[]): FormExplorerElementInfo | undefined => {
            for (const row of rows) {
                if (row.path === path) { return row; }
                const child = find(row.children); if (child) { return child; }
            }
        };
        const decoration = find(inspected.elements);
        if (!decoration?.name || decoration.kind !== 'decoration' || decoration.visible !== true || decoration.available === false || decoration.enabled === false) { throw changed(); }
        await this.request('manage_form_elements', { action: 'click_hyperlink', element_name: decoration.name });
    }
    /** Focus is explicit user-authorized behavior; never substitute a click or value edit. */
    async steps(snapshot: FormExplorerSnapshot, path: string, cache: VanessaFormStepCache, language: string): Promise<VanessaFormStepResult> {
        const target = formStepTarget(snapshot, path);
        if (!target) { throw new VanessaFormControlError('Native steps require a unique visible element that MCP can activate. Groups and decorations cannot be activated.'); }
        if (snapshot.source?.adapter !== 'MCP' || !snapshot.source.sessionId) { throw changed(); }
        await this.checkIdentity(snapshot.source.sessionId);
        const name = target.element.name!;
        if (this.ports.supportsElementSteps) {
            const inspected = await this.element(snapshot, path);
            const before = formStepTarget(inspected, path)?.element;
            if (!before || snapshot.source.visibilityIncludesParents && before.visible !== true) { throw changed(); }
            const reply = vanessaFormReplyText(await this.request('get_form_element_steps', {
                element_name: name, mode: 'suggestions', ...(target.table ? { table_name: target.table.name } : {})
            }));
            const text = formStepSection(reply, '## Шаги', '## Steps')?.trim();
            if (text === undefined) { throw unconfirmed(); }
            await this.checkIdentity(snapshot.source.sessionId);
            const confirmed = await this.element(inspected, path);
            const element = formStepTarget(confirmed, path)?.element;
            if (!element || formStepElementState(element) !== formStepElementState(before)) { throw changed(); }
            return { text, cached: false, snapshot: confirmed };
        }
        await this.request('manage_form_elements', target.table
            ? { action: 'activate_column', table_name: target.table.name, value: name }
            : { action: 'activate_header_element', element_name: name });
        await this.checkIdentity(snapshot.source.sessionId);
        const inspected = await this.element(snapshot, path);
        const selected = formStepTarget(inspected, path);
        if (!selected) { throw changed(); }
        const element = formStepElementState(selected.element);
        cache.enter(formStepContext(inspected, language));
        const previous = cache.get(path);
        let text: string; let state: string | undefined; let cached = false;
        if (previous && previous.element === element) {
            // .45 has no cheap revision API. Check the actual reported form state;
            // a missing state is not evidence that cached values are unchanged.
            state = formStepSection(vanessaFormReplyText(await this.request('get_form_analysis', { format: 'gherkin' })), ...formCheckHeadings)?.trim();
            if (state && formStepHash(state) === previous.state) { text = previous.text; cached = true; }
        }
        if (!cached) {
            const reply = vanessaFormReplyText(await this.request('get_form_analysis', { format: 'full', compact: false, max_depth: 1 }));
            const generated = formStepSection(reply, ...formSuggestionHeadings)?.trim();
            if (generated === undefined) { throw new VanessaFormControlError('Vanessa did not return native steps for the activated element.'); }
            text = generated; state = formStepSection(reply, ...formCheckHeadings)?.trim();
        }
        await this.checkIdentity(snapshot.source.sessionId);
        const confirmed = await this.element(inspected, path);
        const finalElement = formStepTarget(confirmed, path)?.element;
        if (!finalElement || formStepElementState(finalElement) !== element) { throw changed(); }
        this.current();
        if (state && !cached) { cache.set(path, { text: text!, state: formStepHash(state), element }); }
        const active = (rows: FormExplorerElementInfo[]): FormExplorerElementInfo[] => rows.map(row => ({ ...row, active: row.path === path, children: active(row.children) }));
        return { text: text!, cached, snapshot: { ...confirmed, form: { ...confirmed.form, activeElementPath: path }, elements: active(confirmed.elements) } };
    }

    async windows(): Promise<VanessaFormWindows> {
        const identity = await this.identity();
        const text = vanessaFormReplyText(await this.request('get_window_list_testclient', {})).split('\n## ')[0].trim();
        const count = /^(?:В клиенте тестирования найдено (\d+) окон:|(\d+) windows found in the testing client:)(?:\n|$)/u.exec(text);
        const titles = [...text.matchAll(/^   -([^\r\n]+)$/gmu)].map(match => match[1]);
        if (!count || Number(count[1] ?? count[2]) !== titles.length || titles.length > 100 || new Set(titles).size !== titles.length ||
            identity.client !== (await this.identity()).client) { throw unconfirmed(); }
        return Object.freeze({ client: identity.client, titles: Object.freeze(titles) });
    }
    async activateWindow(expected: VanessaFormWindows, title: string): Promise<FormExplorerSnapshot> {
        if (!title || /[\r\n\u0000*]/u.test(title) || !expected.titles.includes(title)) { throw unconfirmed(); }
        const current = await this.windows();
        if (current.client !== expected.client || !current.titles.includes(title)) { throw changed(); }
        await this.request('window_management', { action: 'activate', window_title: title });
        const selected = await this.identity();
        if (selected.client !== expected.client || selected.windowTitle !== title) { throw changed(); }
        const snapshot = await this.read(); await this.checkIdentity(stamp(selected)); return snapshot;
    }
    private current(): void { if (this.ports.isCurrent && !this.ports.isCurrent()) { throw changed(); } }
    private async identity(): Promise<VanessaFormIdentity> {
        this.current(); let result: VanessaFormIdentity;
        try { result = await this.ports.identity(); }
        catch (error) { throw error instanceof VanessaFormControlError ? new VanessaFormContextChangedError(error.message) : changed(); }
        this.current(); return result;
    }
    private async checkIdentity(expected: string): Promise<void> { if (stamp(await this.identity()) !== expected) { throw changed(); } }
    private async request(tool: VanessaFormTool, args: Readonly<Record<string, unknown>>) {
        this.current(); let reply: unknown;
        try { reply = await this.ports.request(tool, args); } catch { throw unconfirmed(); }
        this.current(); vanessaFormReplyText(reply); return reply;
    }
}
