import { kotWindow } from './kotInteraction';
import * as vscode from 'vscode';
import type { VanessaControlSession } from './vanessaControlSession';
import { collectVanessaFormToolArguments, vanessaFormActionsMaxBytes } from './vanessaControlFormToolWorkflow';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

/** Explicit advanced actions reflect tools/list of the attached version; no live values are persisted. */
export function registerVanessaFormToolCommands(context: vscode.ExtensionContext, session: VanessaControlSession,
    ensureConnected: () => Promise<boolean>): void {
    let working = false;
    const output = vscode.window.createOutputChannel(vscode.l10n.t('Vanessa form tools'));
    context.subscriptions.push(output, vscode.commands.registerCommand('kotTestToolkit.vanessaControl.formTools', async (elementName?: string,
        clickHyperlink?: () => Promise<boolean>) => {
        if (working) { return; } working = true;
        try {
            if (!await ensureConnected()) { return; }
            const generation = session.snapshot.generation;
            const tool = await kotUi.showQuickPick([
                ...(typeof clickHyperlink === 'function' ? [{ label: vscode.l10n.t('Click selected decoration as a hyperlink'), tool: undefined }] : []),
                ...session.formTools.map(value => ({ label: value.name, description: value.name === 'get_table_data' ? vscode.l10n.t('Database data, not UI table rows')
                    : value.name === 'manage_command_interface' && value.inputSchema.properties?.panel ? vscode.l10n.t('Command interface panels') : undefined,
                    detail: value.description, tool: value }))
            ], { title: vscode.l10n.t('Vanessa form tools'), ignoreFocusOut: true });
            if (!tool) { return; }
            if (!tool.tool) { return session.snapshot.generation === generation && await clickHyperlink?.(); }
            const properties = tool.tool.inputSchema.properties ?? {};
            const initial = typeof elementName === 'string' && properties.element_name ? { element_name: elementName } : {};
            const args = await collectVanessaFormToolArguments(tool.tool, {
                pick: async (title, items) => (await kotUi.showQuickPick(items.map(item => ({ ...item, label: vscode.l10n.t(item.label) })), { title, ignoreFocusOut: true }))?.id,
                input: async (title, value, validateInput) => kotUi.showInputBox({ title, value, ignoreFocusOut: true, validateInput }),
                readActionsFile: async () => {
                    const file = (await kotUi.showOpenDialog({ title: vscode.l10n.t('Load actions from a local JSON file'),
                        filters: { JSON: ['json'] }, canSelectMany: false }))?.[0];
                    if (!file) { return; }
                    const stat = file.scheme === 'file' ? await vscode.workspace.fs.stat(file) : undefined;
                    if (!stat || stat.type !== vscode.FileType.File || stat.size > vanessaFormActionsMaxBytes) {
                        throw new Error('Expected a local JSON file of at most 1 MB.');
                    }
                    return vscode.workspace.fs.readFile(file);
                }
            }, initial);
            if (!args || session.snapshot.generation !== generation) { return; }
            const result = await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Vanessa: {0}', tool.label) },
                () => session.runFormTool(tool.tool.name, args));
            if (session.snapshot.generation !== generation) { return; }
            const content = result && typeof result === 'object' && 'content' in result ? (result as { content?: unknown }).content : undefined;
            const text = Array.isArray(content) ? content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : '';
            output.clear(); output.append(text || vscode.l10n.t('The tool returned no text content.')); output.show(true);
            return !!result && !(result as { isError?: boolean }).isError && (['manage_form_elements', 'execute_form_actions', 'window_management'].includes(tool.tool.name)
                || tool.tool.name === 'manage_command_interface' && typeof args.action === 'string' && /^(?:click_|close_)/u.test(args.action));
        } catch { void kotUi.showErrorMessage(vscode.l10n.t('The Vanessa form tool request could not be confirmed. Refresh the connection before retrying.')); }
        finally { working = false; }
    }));
}
