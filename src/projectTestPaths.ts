import { kotWorkspace } from './kotInteraction';
import * as path from 'node:path';
import * as vscode from 'vscode';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

export function projectPathList(key: string, resource?: vscode.Uri): string[] {
    const value = workspaceSettings.getConfiguration('kotTestToolkit', resource).get<unknown>(key);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string')
        .map(item => item.trim()).filter(Boolean) : [];
}

export function standaloneFeatureRoot(folder: vscode.Uri, fallback: string): string {
    const configured = workspaceSettings.getConfiguration('kotTestToolkit', folder).get<string>('paths.featureSourceDirectory')?.trim();
    return path.resolve(folder.fsPath, configured || fallback);
}
