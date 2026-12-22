import { fileURLToPath } from 'node:url';
import { collectGherkinExecutableLines } from './gherkinAnnotations';
import { compilerBlock } from './scenarioCompilerSyntax';
import { vanessaFormReplyText } from './vanessaControlForms';
import { readVanessaMarkdownResultRows, readVanessaStructuredReply, sameVanessaFeaturePath } from './vanessaControlProtocol';
export interface VanessaExecutionLine { readonly lineNumber: number; readonly status: 'running' | 'passed' | 'failed' | 'stopped' | 'unknown' | 'skipped' }
export interface VanessaResultStepSource {
    readonly lineNumber: number;
    readonly text: string;
    readonly origin?: { readonly uri: string; readonly lineNumber: number };
}
export interface VanessaResultSourceMap {
    readonly steps: readonly VanessaResultStepSource[];
    isCurrent(): Promise<boolean>;
}
const normalize = (text: string) => text.trim().replace(/^(?:\*\s*)?(?:К тому же|Допустим|ИначеЕсли|ElseIf|Given|When|Then|And|But|Else|If|Дано|Затем|Пусть|Когда|Тогда|Если|То|И|Но|А|Также|Иначе)\s+/iu, '').toLocaleLowerCase();
const stepKey = (line: number, text: string) => line + ':' + normalize(text);
function matchesFile(uri: string, file: string): boolean {
    if (uri === file) { return true; }
    try { return sameVanessaFeaturePath(fileURLToPath(uri), file); } catch { return false; }
}

// The same immutable source map serves every log entry and state poll in a run.
const sourceIndexes = new WeakMap<readonly VanessaResultStepSource[], Map<number, number[]>>();
function indexesAt(steps: readonly VanessaResultStepSource[], line: number) {
    let indexes = sourceIndexes.get(steps);
    if (!indexes) {
        indexes = new Map();
        for (const [index, step] of steps.entries()) {
            const key = step.origin?.lineNumber ?? step.lineNumber;
            const bucket = indexes.get(key);
            if (bucket) { bucket.push(index); } else { indexes.set(key, [index]); }
        }
        sourceIndexes.set(steps, indexes);
    }
    return indexes.get(line) ?? [];
}

/** A state poll reports one library child, never proof that the entire call passed. */
export function observedExportCall(steps: readonly VanessaResultStepSource[], firstLine: number, line: number, current: unknown,
    previousChild?: VanessaResultStepSource, previousCallerLine?: number, featurePath?: string) {
    const row = current as { name?: unknown; stepFile?: unknown } | undefined;
    if (typeof row?.name !== 'string') { return undefined; }
    const text = normalize(row.name);
    const stepFile = typeof row.stepFile === 'string' && row.stepFile ? row.stepFile : undefined;
    const matches = indexesAt(steps, line).filter(index => {
        const step = steps[index];
        return step.lineNumber >= firstLine && normalize(step.text) === text &&
            (!stepFile || (step.origin ? matchesFile(step.origin.uri, stepFile) : !featurePath || sameVanessaFeaturePath(featurePath, stepFile)));
    });
    if (!matches.some(index => steps[index].origin)) { return undefined; }
    // Consecutive log entries can distinguish a common child (e.g. Delay) shared by several calls.
    const previousIndex = previousChild ? steps.indexOf(previousChild) : -1;
    const next = previousIndex >= 0 ? steps[previousIndex + 1] : undefined;
    let index = matches.length === 1 ? matches[0] : -1;
    if (previousChild && next?.origin && matches.includes(previousIndex + 1) &&
        (next.lineNumber === previousChild.lineNumber || next.lineNumber === previousChild.lineNumber + 1)) {
        index = previousIndex + 1;
    } else if (index < 0 && previousCallerLine !== undefined && previousCallerLine >= firstLine &&
        matches.every(candidate => steps[candidate].origin)) {
        // Identical exports report identical library coordinates. A verified direct
        // predecessor identifies the first child, but a branch may skip that call.
        index = matches.find(candidate => {
            const prior = steps[candidate - 1];
            return steps[candidate].lineNumber === previousCallerLine + 1 && prior?.lineNumber === previousCallerLine &&
                !prior.origin && !compilerBlock(prior.text);
        }) ?? -1;
    }
    const child = steps[index];
    // A poll may identify a call midway through it. Only a contiguous log sequence
    // starting with its first child can establish a return to the caller.
    const contiguous = child && (steps[index - 1]?.lineNumber !== child.lineNumber || index === previousIndex + 1);
    return {
        lineNumber: child?.lineNumber ?? (matches.every(i => steps[i].lineNumber === steps[matches[0]].lineNumber) ? steps[matches[0]].lineNumber : undefined),
        child: contiguous ? child : undefined,
        lastChild: !!contiguous && steps[index + 1]?.lineNumber !== child.lineNumber
    };
}

type ResultRow = { name: string; status: VanessaExecutionLine['status']; stepFile?: string };
export function mapVanessaStepResults(reply: unknown, source: string, firstLine = 1, scenarioName?: string, expandedSteps?: readonly VanessaResultStepSource[],
    filePath?: string, partialRunId?: string): VanessaExecutionLine[] {
    const structured = readVanessaStructuredReply(reply);
    if (structured) {
        // An interrupted run may have confirmed individual steps without a final scenario result.
        const partial = !!partialRunId && structured.runId === partialRunId && structured.isComplete === false && typeof structured.isRunning === 'boolean';
        if (!structured.ok || !partial && (structured.isRunning !== false || structured.isComplete !== true) || !Array.isArray(structured.steps) ||
            !filePath || typeof structured.featurePath !== 'string' || !sameVanessaFeaturePath(filePath, structured.featurePath)) { return []; }
        const lines = source.split(/\r\n|\r|\n/u);
        const byLine = new Map<number, VanessaExecutionLine['status']>();
        const children = expandedSteps?.flatMap(step => step.origin && step.lineNumber >= firstLine
            ? [{ ...step, text: stepKey(step.origin.lineNumber, step.text) }] : []) ?? [];
        const childKeys = new Set(children.map(step => step.text));
        const childRows: ResultRow[] = [];
        const statuses: Record<string, VanessaExecutionLine['status']> = { success: 'passed', failed: 'failed', broken: 'stopped', skipped: 'skipped', pending: 'unknown' };
        for (const value of structured.steps) {
            if (!value || typeof value !== 'object') { return []; }
            const row = value as Record<string, unknown>; const line = row.lineNumber;
            if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1 ||
                typeof row.name !== 'string' || typeof row.status !== 'string' || !Object.hasOwn(statuses, row.status)) { continue; }
            const name = stepKey(line, row.name);
            if (childKeys.has(name)) {
                // Without a step file an identical direct step at this number is ambiguous.
                const stepFile = typeof row.stepFile === 'string' ? row.stepFile : undefined;
                if (!stepFile && line >= firstLine && line <= lines.length && normalize(row.name) === normalize(lines[line - 1])) { continue; }
                if (!stepFile || !sameVanessaFeaturePath(filePath, stepFile)) {
                    childRows.push({ name, status: statuses[row.status], stepFile });
                    continue;
                }
            }
            if (line < firstLine || line > lines.length ||
                typeof row.stepFile === 'string' && row.stepFile && !sameVanessaFeaturePath(filePath, row.stepFile) ||
                normalize(row.name) !== normalize(lines[line - 1])) { continue; }
            const previous = byLine.get(line); const status = statuses[row.status];
            byLine.set(line, previous === 'failed' || status === 'failed' ? 'failed' : previous && previous !== status ? 'unknown' : status);
        }
        if (childRows.length) {
            const owner = typeof structured.scenarioName === 'string' && structured.scenarioName.trim() || scenarioName;
            for (const step of orderedResults(source, children, childRows, owner)) {
                if (!byLine.has(step.lineNumber) || step.status === 'failed') { byLine.set(step.lineNumber, step.status); }
            }
        }
        return [...byLine].map(([lineNumber, status]) => ({ lineNumber, status })).sort((a, b) => a.lineNumber - b.lineNumber);
    }
    let text: string;
    try { text = vanessaFormReplyText(reply); } catch { return []; }
    if (!text.startsWith('# Результаты тестов\n')) { return []; }
    const parts = text.split(/\n## (?:Шаги|Steps) \(/u);
    if (parts.length !== 2) { return []; }
    const rows = readVanessaMarkdownResultRows(parts[1]);
    if (!rows.length || rows.length > 10_000) { return []; }
    const lines = expandedSteps ?? collectGherkinExecutableLines({ text: source, uri: 'file:///runtime.feature', language: /^# language: ru$/mu.test(source) ? 'ru' : 'en' });
    return orderedResults(source, lines, rows.map(row => ({ name: row.name, status: row.status === 'Success' ? 'passed' : row.status === 'Broken' ? 'stopped'
        : row.status === 'Pending' ? 'unknown' : row.status === 'Skipped' ? 'skipped' : 'failed' })), scenarioName, firstLine);
}

/** Only unique text or a unique ordered alignment proves a source occurrence. */
function orderedResults(source: string, steps: readonly VanessaResultStepSource[], rows: readonly ResultRow[], scenarioName?: string, firstLine = 1) {
    const headers = source.split(/\r\n|\n|\r/u).flatMap((line, index) => {
        const match = /^\s*(?:Scenario(?: Outline)?|Сценарий|Структура сценария):\s*(.+)$/iu.exec(line);
        return match ? [{ line: index + 1, name: match[1].trim() }] : [];
    });
    const key = (value: string) => value.trim().replace(/^\*\s*/u, '');
    const ordered = rows.map(row => key(row.name));
    const backgroundEnd = headers[0]?.line ?? 0;
    const allLines = steps.filter(line => line.lineNumber >= firstLine || line.lineNumber < backgroundEnd);
    const scope = (owner: typeof headers[number]) => {
        const end = headers.find(header => header.line > owner.line)?.line ?? Infinity;
        return allLines.filter(line => line.lineNumber < backgroundEnd || line.lineNumber > owner.line && line.lineNumber < end);
    };
    const owners = headers.filter(header => header.name === scenarioName);
    // .45 may return loaded-not-run state after a completed run. The full result
    // sequence can still identify a single source variant without guessing gaps.
    const matching = owners.length === 1 ? owners : headers.filter(header => {
        const candidate = scope(header); let cursor = 0;
        return ordered.every(text => {
            while (cursor < candidate.length && key(candidate[cursor].text) !== text) { cursor++; }
            return cursor++ < candidate.length;
        });
    });
    const lines = matching.length === 1 ? scope(matching[0]) : allLines;
    const align = (reverse: boolean) => {
        const matches = new Array<number>(ordered.length); let cursor = reverse ? lines.length - 1 : 0;
        for (let index = reverse ? ordered.length - 1 : 0; reverse ? index >= 0 : index < ordered.length; index += reverse ? -1 : 1) {
            while (cursor >= 0 && cursor < lines.length && key(lines[cursor].text) !== ordered[index]) { cursor += reverse ? -1 : 1; }
            if (cursor < 0 || cursor >= lines.length) { return undefined; }
            matches[index] = cursor; cursor += reverse ? -1 : 1;
        }
        return matches;
    };
    const earliest = align(false); const latest = align(true);
    const byText = new Map<string, number[]>();
    for (const [index, line] of lines.entries()) {
        const matches = byText.get(key(line.text));
        if (matches) { matches.push(index); } else { byText.set(key(line.text), [index]); }
    }
    const statuses = new Map<number, VanessaExecutionLine['status']>();
    for (const [index, row] of rows.entries()) {
        const candidates = byText.get(key(row.name));
        const target = earliest && latest && earliest[index] === latest[index] ? earliest[index] : candidates?.length === 1 ? candidates[0] : undefined;
        if (target === undefined) { continue; }
        const origin = lines[target].origin;
        if (row.stepFile && (!origin || !matchesFile(origin.uri, row.stepFile))) { continue; }
        const previous = statuses.get(target);
        statuses.set(target, previous === 'failed' || row.status === 'failed' ? 'failed' : previous && previous !== row.status ? 'unknown' : row.status);
    }
    const byLine = new Map<number, (VanessaExecutionLine['status'] | undefined)[]>();
    for (const [index, line] of lines.entries()) {
        const values = byLine.get(line.lineNumber) ?? []; values.push(statuses.get(index)); byLine.set(line.lineNumber, values);
    }
    return [...byLine].flatMap(([lineNumber, values]): VanessaExecutionLine[] => {
        // One failed child proves a failed call; success requires every expanded child.
        if (values.includes('failed')) { return [{ lineNumber, status: 'failed' }]; }
        if (values.includes(undefined)) { return []; }
        const status = values.includes('stopped') ? 'stopped' : values.every(value => value === 'passed') ? 'passed'
            : values.every(value => value === 'skipped') ? 'skipped' : 'unknown';
        return [{ lineNumber, status }];
    }).sort((a, b) => a.lineNumber - b.lineNumber);
}
