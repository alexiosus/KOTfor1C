import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentHash, type AgentWorkspace } from './agentWorkspace';
import type { AgentChange } from './agentRepair';
import { nativeSpprSyncOptions, prepareNativeSpprMetadataForRepair } from './commandHandlers';
import { upsertScenarioInCatalog, type ScenarioCatalog } from './scenarioCatalog';
import { parseScenarioDescriptor } from './scenarioDescriptor';
import { hasSpprScenarioFileType } from './spprScenarioFormat';

export async function prepareAgentSpprMetadata(workspace: AgentWorkspace, selected: readonly AgentChange[], proposed: readonly AgentChange[],
    loadCatalog: () => Promise<ScenarioCatalog>): Promise<readonly AgentChange[]> {
    const scripts = selected.filter(change => path.basename(change.path) === 'scen.feature');
    if (!scripts.length) { return []; }
    const enabled = nativeSpprSyncOptions();
    if (!enabled.nested && !enabled.parameters) { return []; }

    const claimed = new Set(proposed.map(change => change.path.toLowerCase()));
    let catalog: Promise<ScenarioCatalog> | undefined;
    const catalogWithProposedSources = () => catalog ??= loadCatalog().then(current => {
        for (const change of selected) {
            if (!/^(?:meta|scen)\.yaml$/u.test(path.basename(change.path)) || !hasSpprScenarioFileType(change.text)) { continue; }
            const descriptor = parseScenarioDescriptor(change.text);
            if (!descriptor.name) { continue; }
            current = upsertScenarioInCatalog(current, { name: descriptor.name, uid: descriptor.uid,
                yamlFileUri: vscode.Uri.file(change.path), relativePath: path.relative(workspace.root, change.path) });
        }
        return current;
    });

    const companions: AgentChange[] = [];
    for (const script of scripts) {
        const sibling = path.join(path.dirname(script.path), 'meta.yaml');
        if (claimed.has(sibling.toLowerCase())) { continue; }
        let metadataPath: string;
        let metadata: string;
        try {
            metadataPath = await workspace.resolve(sibling);
            if (claimed.has(metadataPath.toLowerCase())) { continue; }
            metadata = await fs.readFile(metadataPath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
            throw error;
        }
        if (!hasSpprScenarioFileType(metadata)) { continue; }
        const text = await prepareNativeSpprMetadataForRepair(metadata, script.text, enabled, catalogWithProposedSources);
        if (text !== metadata) {
            companions.push({ path: metadataPath, expectedSha256: agentHash(metadata), text });
            claimed.add(metadataPath.toLowerCase());
        }
    }
    return companions;
}
