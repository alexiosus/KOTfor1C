import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { AGENT_REPAIR_DIFF_SCHEME_PREFIX } from '../src/agentRepair';
import type { AgentRecord } from '../src/agentStore';

const ts = require(path.join(process.cwd(), 'node_modules/typescript')) as typeof import('typescript');

test('agent review opens either file in its own read-only diff and submits only checked files', async () => {
    const commands: unknown[][] = []; const decisions: number[][] = [];
    let disposed = false; let providerDisposed = false;
    let receive!: (message: unknown) => Promise<void>;
    let dispose!: () => void;
    let provide!: (uri: { path: string; query: string }) => Promise<string>;
    const panel = { webview: { html: '', onDidReceiveMessage: (run: typeof receive) => { receive = run; } },
        onDidDispose: (run: () => void) => { dispose = run; }, dispose: () => { disposed = true; dispose(); } };
    const uri = (parts: { path: string; query?: string }) => ({ ...parts, with: (patch: { query: string }) => ({ ...parts, ...patch }) });
    const vscode = { Uri: { file: (file: string) => file, from: uri }, l10n: { t: (key: string) => key }, ViewColumn: { Active: -1, Beside: -2 },
        workspace: { asRelativePath: (file: string) => file, registerTextDocumentContentProvider: (_scheme: string, provider: { provideTextDocumentContent: typeof provide }) => {
            provide = provider.provideTextDocumentContent; return { dispose: () => { providerDisposed = true; } };
        } }, window: { createWebviewPanel: () => panel }, commands: { executeCommand: async (...args: unknown[]) => { commands.push(args); } } };
    const module = { exports: {} };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/agentRepairReview.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 }
    }).outputText, { exports: module.exports, require: (name: string) => {
        if (name === 'vscode') { return vscode; }
        if (name === './agentRepair') { return { AGENT_REPAIR_DIFF_SCHEME_PREFIX }; }
        if (name === 'node:fs/promises') { return { readFile: async (file: string) => file }; }
        return require(name);
    } });
    const paths = ['one/scen.yaml', 'two/scen.yaml'];
    const operation: AgentRecord = { schemaVersion: 1, id: 'repair', kind: 'repair', status: 'awaiting_approval', createdAt: '', updatedAt: '', events: [],
        request: { reason: '<unsafe html>', changes: paths.map(file => ({ path: file, expectedSha256: '' })) },
        artifacts: paths.flatMap((file, index) => ['before', 'after'].map(side => ({ id: side + index, name: `${side}-${index}-scen.yaml`,
            file: `${side}/${file}`, sha256: '', size: 0 }))) };
    const api = module.exports as typeof import('../src/agentRepairReview');
    api.showAgentRepairReview(operation, async selected => { decisions.push([...selected]); });
    assert.match(panel.webview.html, /&lt;unsafe html&gt;/u);
    assert.match(panel.webview.html, /Approve and apply repair/u);
    assert.match(panel.webview.html, /data-change="0" checked/u);
    assert.match(panel.webview.html, /data-change="1" checked/u);
    assert.deepEqual(commands, []);
    await receive({ file: 1 }); await receive({ file: 0 });
    assert.deepEqual(commands.map(args => args[3]), ['two/scen.yaml', 'one/scen.yaml']);
    assert.equal(await provide(commands[0][1] as any), 'before/two/scen.yaml');
    assert.equal(await provide(commands[0][2] as any), 'after/two/scen.yaml');
    assert.equal((commands[0][4] as { preview: boolean }).preview, false);
    assert.deepEqual(decisions, []);
    assert.equal(disposed, false);
    for (const selected of [undefined, [], [0, 0], [2]]) { await receive({ decision: 'approve', selected }); }
    assert.deepEqual(decisions, []);
    await receive({ decision: 'approve', selected: [1] });
    assert.deepEqual(decisions, [[1]]);
    assert.equal(disposed && providerDisposed, true);
});
