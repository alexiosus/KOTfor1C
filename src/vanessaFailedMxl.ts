import fs from 'node:fs/promises';
import path from 'node:path';
import { projectInvocationBody } from './projectDefinitionMatcher';
import type { VanessaRuntimeVariable } from './vanessaControlVariables';
import { resolveMxlWizardFile } from './mxlComparisonWizardFiles';
import { collectTreeWithConcurrencyLimit } from './boundedConcurrency';

export interface FailedMxlStep {
    readonly element: string;
    readonly reference: string;
    readonly area?: string;
}

/** Recognize the documented whole-document, rows-only and region MXL checks in RU and EN. */
export function parseFailedMxlStep(text: string | undefined): FailedMxlStep | undefined {
    if (!text || /[\r\n\0]/u.test(text) || /^\s*(?:#|\/\/)/u.test(text)) { return; }
    const values: string[] = [];
    const shape = projectInvocationBody(text).replace(/"([^"\r\n]*)"|'([^'\r\n]*)'|\[([^\]\r\n]+)\]/gu, (whole, double, single, parameter) => {
        values.push(parameter === undefined ? double ?? single : whole);
        return '<arg>';
    }).replace(/\s+/gu, ' ').toLowerCase();
    const whole = /^(?:табличный документ(?: формы с именем)? <arg> (?:(?:стал )?(?:равен|соответствует) макету(?: с именем)?|содержит (?:только )?строки (?:только )?из макета) <arg>(?: по шаблону)?|<arg> spreadsheet document (?:is equal(?: to)? <arg>(?: template)?|contains <arg> template lines)(?: by template)?|spreadsheet document <arg> (?:is equal to (?:the )?template|contains rows(?: only)? from (?:the )?template) <arg>(?: by template)?)$/u.test(shape);
    const area = /^(?:<arg> area of <arg> spreadsheet document is equal(?: to)? <arg> template(?: by template)?|область <arg> табличного документа <arg> (?:равна|соответствует) макету <arg>(?: по шаблону)?)$/u.test(shape);
    if (whole && values.length === 2 && values.every(Boolean)) { return { element: values[0], reference: values[1] }; }
    if (area && values.length === 3 && values.every(Boolean)) { return { area: values[0], element: values[1], reference: values[2] }; }
    return undefined;
}

export interface FailedMxlRuntimeContext {
    readonly stepText?: string;
    readonly featurePath: string;
    readonly projectDirectory?: string;
    readonly scenarioName?: string;
    readonly scenarioIndex?: number;
    readonly testClientProfile?: string;
    readonly runId?: string;
    readonly startedAt?: string;
    readonly finishedAt?: string;
    readonly allureDirectories: readonly string[];
}

/** Expand confirmed runtime variables only; a missing/masked value requires user selection. */
export function resolveMxlStepArgument(value: string, projectDirectory: string | undefined, variables: readonly VanessaRuntimeVariable[]): string | undefined {
    let valid = true;
    const resolved = value.replace(/\$\$([\p{L}_][\p{L}\p{N}_]*)\$\$|\$([\p{L}_][\p{L}\p{N}_]*)\$/gu, (_whole, global, local) => {
        if (local?.toLowerCase() === 'каталогпроекта' && projectDirectory) { return projectDirectory; }
        const matches = variables.filter(variable => variable.scope === (global ? 'global' : 'local') && variable.name.toLowerCase() === (global ?? local).toLowerCase());
        if (matches.length !== 1 || !matches[0].representation || /^\*+$/u.test(matches[0].representation)) { valid = false; return ''; }
        return matches[0].representation;
    });
    return valid && resolved.trim() && !/[\r\n\0$]/u.test(resolved) && !/^\[.*\]$/u.test(resolved) ? resolved : undefined;
}

/** Resolve only the feature and the live Vanessa project scope. Ambiguities are returned to the caller. */
export async function findFailedMxlReferences(value: string, context: FailedMxlRuntimeContext): Promise<string[]> {
    const normalized = value.replace(/[\\/]/gu, path.sep);
    if (/\.json$/iu.test(normalized)) { return []; }
    const name = /\.mxl$/iu.test(normalized) ? normalized : `${normalized}.mxl`;
    if (path.isAbsolute(name)) {
        const file = await resolveMxlWizardFile(name);
        return file ? [file] : [];
    }
    const featureDirectory = path.dirname(context.featurePath);
    const featureAttachments = path.join(featureDirectory, path.basename(context.featurePath, path.extname(context.featurePath)), 'Файлы');
    const project = context.projectDirectory;
    const projectAttachments = project && path.join(project, 'Файлы');
    const roots = [featureAttachments, path.join(featureDirectory, 'Файлы'), path.join(featureDirectory, 'files'), featureDirectory];
    if (project && projectAttachments) {
        if (Number.isSafeInteger(context.scenarioIndex) && context.scenarioIndex! >= 0) {
            roots.push(path.join(projectAttachments, String(context.scenarioIndex! + 1).padStart(4, '0')));
        }
        roots.push(projectAttachments, project);
    }
    const direct = await Promise.all([...new Set(roots)].map(root => resolveMxlWizardFile(path.resolve(root, name))));
    const candidates = [...new Set(direct.filter((file): file is string => !!file))];
    if (candidates.length || path.basename(name) !== name || !projectAttachments) { return candidates; }
    const matches = await collectTreeWithConcurrencyLimit<string, string>(projectAttachments, 8, async directory => {
        const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
        return { children: entries.filter(entry => entry.isDirectory() && !['.git', '.kot', '.vscode', 'node_modules'].includes(entry.name)).map(entry => path.join(directory, entry.name)),
            values: entries.filter(entry => entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()).map(entry => path.join(directory, entry.name)) };
    });
    return [...new Set(await Promise.all(matches.map(file => fs.realpath(file))))];
}

interface AllureAttachment { name?: unknown; source?: unknown; type?: unknown }
interface AllureStep { name?: unknown; status?: unknown; attachments?: AllureAttachment[]; steps?: AllureStep[] }
interface AllureResult extends AllureStep { start?: unknown; stop?: unknown }

function matchesStep(row: AllureStep, targets: readonly FailedMxlStep[]): boolean {
    const parsed = typeof row.name === 'string' ? parseFailedMxlStep(row.name) : undefined;
    const matchesArgument = (actual: string | undefined, source: string | undefined) => actual === source ||
        (typeof source === 'string' && typeof actual === 'string' && /^(?:\$\$[\p{L}_][\p{L}\p{N}_]*\$\$|\$[\p{L}_][\p{L}\p{N}_]*\$|\[[^\]]+\])$/u.test(source));
    return !!parsed && ['failed', 'broken'].includes(String(row.status)) && targets.some(target =>
        matchesArgument(parsed.element, target.element) && matchesArgument(parsed.reference, target.reference) && matchesArgument(parsed.area, target.area));
}

function attachmentRole(name: string): 'expected' | 'actual' | undefined {
    const normalized = name.toLowerCase().replace(/\.mxl$/u, '').replace(/[^\p{L}\p{N}]/gu, '');
    if (/^(?:эталонноезначениемакета|referencevalueof(?:the)?(?:template|layout)|expectedvalueof(?:the)?(?:template|layout)|reference(?:template|layout)value)$/u.test(normalized)) { return 'expected'; }
    if (/^(?:текущеезначениемакета|currentvalueof(?:the)?(?:template|layout)|current(?:template|layout)value|actualvalueof(?:the)?(?:template|layout))$/u.test(normalized)) { return 'actual'; }
    return undefined;
}

async function attachmentPair(directory: string, attachments: readonly AllureAttachment[]): Promise<[string, string] | undefined> {
    const roles = { expected: [] as string[], actual: [] as string[] };
    for (const attachment of attachments) {
        const role = typeof attachment.name === 'string' ? attachmentRole(attachment.name) : undefined;
        if (!role || typeof attachment.source !== 'string' || !/\.mxl$/iu.test(attachment.source) || path.basename(attachment.source) !== attachment.source) { continue; }
        const file = await resolveMxlWizardFile(path.join(directory, attachment.source));
        if (file && path.relative(await fs.realpath(directory), file) === attachment.source) { roles[role].push(file); }
    }
    return roles.expected.length === 1 && roles.actual.length === 1 ? [roles.expected[0], roles.actual[0]] : undefined;
}

/** Use a report only when its scenario, execution interval and failed step all agree. */
export async function findFailedMxlAllurePair(context: FailedMxlRuntimeContext, targets: readonly FailedMxlStep[]): Promise<[string, string] | undefined> {
    const start = Date.parse(context.startedAt ?? ''); const stop = Date.parse(context.finishedAt ?? '');
    if (!context.scenarioName || !Number.isFinite(start) || !Number.isFinite(stop) || stop < start) { return; }
    const matches: [string, string][] = [];
    for (const root of [...new Set(context.allureDirectories)]) {
        if (!path.isAbsolute(root)) { continue; }
        const results = await collectTreeWithConcurrencyLimit<string, string>(root, 8, async directory => {
            const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
            return { children: entries.filter(entry => entry.isDirectory() && !['.git', '.kot', 'agent', 'node_modules'].includes(entry.name)).map(entry => path.join(directory, entry.name)),
                values: entries.filter(entry => entry.isFile() && /-result\.json$/iu.test(entry.name)).map(entry => path.join(directory, entry.name)) };
        });
        for (const file of results) {
            try {
                const stat = await fs.stat(file);
                if (stat.size > 16 * 1024 * 1024 || stat.mtimeMs < start - 5_000) { continue; }
                const result = JSON.parse(await fs.readFile(file, 'utf8')) as AllureResult;
                if (result.name !== context.scenarioName || !['failed', 'broken'].includes(String(result.status)) ||
                    typeof result.start !== 'number' || typeof result.stop !== 'number' || Math.abs(result.start - start) > 5_000 || Math.abs(result.stop - stop) > 5_000) { continue; }
                const steps: AllureStep[] = []; const collect = (rows: AllureStep[]) => { for (const row of rows) { steps.push(row); if (Array.isArray(row.steps)) { collect(row.steps); } } };
                if (Array.isArray(result.steps)) { collect(result.steps); }
                const failed = steps.filter(row => matchesStep(row, targets));
                if (failed.length !== 1) { continue; }
                const directory = path.dirname(file);
                const failedLeaves = steps.filter(row => ['failed', 'broken'].includes(String(row.status)) &&
                    !row.steps?.some(child => ['failed', 'broken'].includes(String(child.status))));
                const pair = await attachmentPair(directory, Array.isArray(failed[0].attachments) ? failed[0].attachments : []) ??
                    (failedLeaves.length === 1 && failedLeaves[0] === failed[0] ? await attachmentPair(directory, Array.isArray(result.attachments) ? result.attachments : []) : undefined);
                if (pair && !matches.some(value => value[0] === pair[0] && value[1] === pair[1])) { matches.push(pair); }
            } catch { /* An incomplete or unrelated report cannot prove a comparison pair. */ }
        }
    }
    return matches.length === 1 ? matches[0] : undefined;
}
