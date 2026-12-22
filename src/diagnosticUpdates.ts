import { isDeepStrictEqual } from 'node:util';
import type * as vscode from 'vscode';

type Entry = [vscode.Uri, readonly vscode.Diagnostic[]];

/** Publish a complete result without exposing an empty collection between scans. */
export function applyDiagnosticSnapshot(collection: vscode.DiagnosticCollection, entries: readonly Entry[]): void {
    const next = new Map<string, Entry>();
    for (const entry of entries) {
        if (entry[1].length) { next.set(entry[0].toString(), entry); }
    }
    const changes: [vscode.Uri, readonly vscode.Diagnostic[] | undefined][] = [];
    for (const [uri, previous] of collection) {
        const key = uri.toString();
        const entry = next.get(key);
        if (!entry) { changes.push([uri, undefined]); }
        else if (!isDeepStrictEqual(previous, entry[1])) { changes.push(entry); }
        next.delete(key);
    }
    changes.push(...next.values());
    if (changes.length) { collection.set(changes); }
}

export function updateDocumentDiagnostics(collection: vscode.DiagnosticCollection, uri: vscode.Uri,
    diagnostics: readonly vscode.Diagnostic[]): void {
    if (!isDeepStrictEqual(collection.get(uri), diagnostics)) { collection.set(uri, diagnostics); }
}
