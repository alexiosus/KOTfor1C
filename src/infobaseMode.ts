import * as vscode from 'vscode';
import { hasKotInteraction } from './kotInteraction';
import type { Translator } from './localization';

export const infobaseModeSetting = 'kotTestToolkit.infobaseManager';
type Access = 'manual' | 'automatic';
type Registration = 'never' | 'ask' | 'always';

// Neither workspace settings nor YAML profiles can grant launcher access.
export function launcherSettings() {
    const config = vscode.workspace.getConfiguration('kotTestToolkit');
    const read = (key: string) => config.inspect('infobaseManager.' + key)?.globalValue;
    const access = read('launcherAccess');
    const registration = read('registration');
    return {
        launcherAccess: (access === 'automatic' ? access : 'manual') as Access,
        registration: (registration === 'never' || registration === 'always' ? registration : 'ask') as Registration,
        allowAgentLauncher: read('allowAgentLauncher') === true
    };
}

export function launcherEnabled(): boolean {
    const settings = launcherSettings();
    return settings.launcherAccess === 'automatic' && (!hasKotInteraction() || settings.allowAgentLauncher);
}

export function launcherAvailable(): boolean {
    return !hasKotInteraction() || launcherEnabled();
}

export function launcherVisibleIn(surface: 'ui' | 'picker' | 'agent'): boolean {
    const settings = launcherSettings();
    return settings.launcherAccess === 'automatic'
        && (settings.allowAgentLauncher || (surface !== 'agent' && !hasKotInteraction()));
}

export async function registrationConsent(t: Translator, name: string): Promise<boolean> {
    const settings = launcherSettings();
    if (!launcherAvailable() || settings.registration === 'never') { return false; }
    if (settings.registration === 'always') { return true; }
    if (hasKotInteraction()) { return false; }
    const allow = t('Also register in 1C');
    return await vscode.window.showInformationMessage(t('Register "{0}" in the 1C launcher too?', name),
        { modal: true, detail: t('KOT will read and update ibases.v8i. Cancel to keep the infobase in KOT only.') }, allow) === allow;
}
