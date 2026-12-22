import { scanFeatureStructure } from './featureEditorActions';
import { collectGherkinSyntaxErrors } from './gherkinSyntaxValidator.js';
import { compilerBlock, scanCompilerLines } from './scenarioCompilerSyntax';
import { parseStandaloneFeatureSource } from './standaloneFeatureModel';

export const DEFAULT_MIN_TRIMMED_CONTENT_LINES = 10;

export interface TrimmedRunFromLine {
    /** 1-based original line number for each 1-based line in `text`. */
    readonly originalLines: readonly number[];
    /** 1-based line number in `text` corresponding to the requested start line. */
    readonly startLineNumber: number;
    /** Trimmed feature text to load into Vanessa. */
    readonly text: string;
    /** Number of non-empty, non-comment lines omitted above the start point. */
    readonly removedContentLines: number;
    toOriginalLine(runtimeLineNumber: number): number | undefined;
    toRuntimeLine(originalLineNumber: number): number | undefined;
}

function indentWidth(line: string): number {
    return /^[ \t]*/u.exec(line.replace(/^\uFEFF/u, ''))![0].replace(/\t/gu, '    ').length;
}

function isStepAnnotation(line: string): boolean {
    return /^\s*(?:@|#\[autodoc\.)/iu.test(line);
}

function isBranchOpenerMatch(opener: ReturnType<typeof compilerBlock>, branch: NonNullable<ReturnType<typeof compilerBlock>>): boolean {
    return !!opener && opener.family === branch.family && opener.dialect === branch.dialect && opener.phase === 'open';
}

/** Find the matching If/Try opener at the same indentation for an indentation-scoped Else/ElseIf/Except branch. */
function findIndentationBlockOpener(lines: readonly string[], scanned: readonly ReturnType<typeof scanCompilerLines>[number][],
    minLine: number, branchLine: number, branch: NonNullable<ReturnType<typeof compilerBlock>>): number | undefined {
    const width = indentWidth(lines[branchLine]);
    for (let index = branchLine - 1; index >= minLine; index--) {
        const text = lines[index];
        if (!text.trim() || scanned[index].kind !== 'code' || isStepAnnotation(text)) { continue; }
        const currentWidth = indentWidth(text);
        if (currentWidth > width) { continue; }
        if (currentWidth < width) { return undefined; }
        const block = scanned[index].block;
        if (isBranchOpenerMatch(block, branch)) { return index; }
        if (block && block.family === branch.family && block.dialect === branch.dialect && block.phase === 'branch') { continue; }
        return undefined;
    }
    return undefined;
}

function leadingStepAnnotationStart(lines: readonly string[], scanned: readonly ReturnType<typeof scanCompilerLines>[number][],
    minLine: number, lineIndex: number): number {
    let start = lineIndex;
    for (let index = lineIndex - 1; index >= minLine; index--) {
        if (scanned[index].kind === 'docString') { break; }
        if (isStepAnnotation(lines[index])) { start = index; continue; }
        break;
    }
    return start;
}

/**
 * Trim everything above `startLineNumber` (1-based) into a valid self-contained feature copy
 * for `runFromLine`, preserving headers, Variables, needed Background, enclosing tree groups,
 * enclosing control-flow blocks, and all subsequent lines/scenarios.
 */
export function planTrimmedRunFromLine(sourceText: string, startLineNumber: number,
    minRemovedContentLines = DEFAULT_MIN_TRIMMED_CONTENT_LINES): TrimmedRunFromLine | undefined {
    if (!Number.isSafeInteger(startLineNumber) || startLineNumber < 1) { return undefined; }
    const startLineIndex = startLineNumber - 1;
    const rawLines = sourceText.split(/\r\n|\r|\n/u);
    if (startLineIndex >= rawLines.length) { return undefined; }
    const language = parseStandaloneFeatureSource(sourceText, '').language;
    const structure = scanFeatureStructure({ uri: 'file:///runtime.feature', version: 0, text: sourceText, language });
    if (structure.unclosedDocString) { return undefined; }

    const { lines, sections, eol } = structure;
    if (startLineIndex >= lines.length) { return undefined; }

    const feature = sections.find(section => section.kind === 'feature');
    if (!feature) { return undefined; }

    const startOffset = lines[startLineIndex].start;
    const targetSection = sections.find(section =>
        (section.kind === 'scenario' || section.kind === 'outline') &&
        startOffset > section.line.start &&
        startOffset < section.end
    );
    if (!targetSection) { return undefined; }

    // Never load a truncated copy of an @ExportScenarios library feature into Vanessa.
    const sectionTagLines = (section: typeof sections[number]) =>
        lines.filter(line => line.start >= section.tagStart && line.number < section.line.number);
    const hasExportTag = (section: typeof sections[number]) =>
        sectionTagLines(section).some(line => /(?:^|\s)@ExportScenarios(?:\s|$)/iu.test(line.text));
    if (sections.some(section => (section.kind === 'feature' || section.kind === 'scenario' || section.kind === 'outline') && hasExportTag(section))) {
        return undefined;
    }

    const sectionLineNumbers = (section: typeof sections[number]) =>
        lines.filter(line => line.start >= section.tagStart && line.start < section.end).map(line => line.number);

    // The adjacent copy preserves the original directory, including relative Imports.
    const variableSections = sections.filter(section => section.kind === 'variables' && section.line.number < targetSection.line.number);

    const firstRule = sections.find(section => section.kind === 'rule');
    const enclosingRule = sections.filter(section => section.kind === 'rule' && section.line.number < targetSection.line.number).at(-1);
    const nextRuleAfterTarget = enclosingRule
        ? sections.find(section => section.kind === 'rule' && section.line.number > enclosingRule.line.number)
        : undefined;
    const hasSubsequentScenario = sections.some(section =>
        (section.kind === 'scenario' || section.kind === 'outline') && section.line.number > targetSection.line.number
    );
    const hasSubsequentScenarioInRule = enclosingRule
        ? sections.some(section =>
            (section.kind === 'scenario' || section.kind === 'outline') &&
            section.line.number > targetSection.line.number &&
            (!nextRuleAfterTarget || section.line.number < nextRuleAfterTarget.line.number)
        )
        : false;

    const scanned = scanCompilerLines(rawLines);
    const kept = new Set<number>(); // 0-based line indices
    const addIndex = (index: number) => { if (index >= 0 && index < rawLines.length) { kept.add(index); } };
    const addRange = (from: number, toInclusive: number) => {
        for (let index = from; index <= toInclusive; index++) { addIndex(index); }
    };

    // 1. Preserve the complete preamble, including language, report directives and feature tags.
    addRange(0, feature.line.number);

    // 2. Variables sections.
    for (const variables of variableSections) {
        for (const index of sectionLineNumbers(variables)) { addIndex(index); }
    }

    // 3. Background sections (only needed if another scenario will execute after the target scenario).
    if (hasSubsequentScenario) {
        const featureBackgrounds = sections.filter(section =>
            section.kind === 'background' &&
            section.line.number < targetSection.line.number &&
            (!firstRule || section.line.number < firstRule.line.number)
        );
        for (const background of featureBackgrounds) {
            for (const index of sectionLineNumbers(background)) { addIndex(index); }
        }
    }

    // 4. Enclosing Rule header + its Background (if another scenario follows in the same Rule).
    if (enclosingRule) {
        for (const line of lines) {
            if (line.start >= enclosingRule.tagStart && line.number <= enclosingRule.line.number) { addIndex(line.number); }
        }
        if (hasSubsequentScenarioInRule) {
            const ruleBackgrounds = sections.filter(section =>
                section.kind === 'background' &&
                section.line.number > enclosingRule.line.number &&
                section.line.number < targetSection.line.number
            );
            for (const background of ruleBackgrounds) {
                for (const index of sectionLineNumbers(background)) { addIndex(index); }
            }
        }
    }

    // 5. Target scenario tags & heading.
    for (const line of lines) {
        if (line.start >= targetSection.tagStart && line.number <= targetSection.line.number) { addIndex(line.number); }
    }

    // 6. Target scenario body + everything after it through EOF.
    const bodyStart = targetSection.line.number + 1;
    if (targetSection.kind === 'outline') {
        // Keep the full Scenario Outline intact (Examples depend on all steps above them); preceding scenarios are still trimmed.
        addRange(bodyStart, rawLines.length - 1);
    } else {
        if (scanned[startLineIndex].kind !== 'code') { return undefined; }

        // Track both explicit-close blocks (EndIf/EndDo/EndTry/#КонецЕсли) and indentation-scoped blocks.
        const explicitStack: Array<{ lineIndex: number; family: string; dialect: string; branched: boolean }> = [];
        const indentStack: Array<{ lineIndex: number; width: number; isGroup: boolean; block: ReturnType<typeof compilerBlock>; explicitDepth: number }> = [];

        for (let index = bodyStart; index < startLineIndex; index++) {
            const text = rawLines[index];
            const info = scanned[index];
            if (!text.trim() || info.kind !== 'code' || isStepAnnotation(text)) { continue; }
            const width = indentWidth(text);
            const block = info.block;
            if (block) {
                if (block.phase === 'open') {
                    explicitStack.push({ lineIndex: index, family: block.family, dialect: block.dialect, branched: false });
                } else if (block.phase === 'close') {
                    // Indentation-scoped If/Try blocks have no explicit closer, so unwind past them to match this closer.
                    let match = explicitStack.length - 1;
                    while (match >= 0 && (explicitStack[match].family !== block.family || explicitStack[match].dialect !== block.dialect)) {
                        match--;
                    }
                    if (match < 0) { return undefined; }
                    explicitStack.length = match;
                    while (indentStack.length && indentStack.at(-1)!.explicitDepth > explicitStack.length) {
                        indentStack.pop();
                    }
                } else if (block.phase === 'branch') {
                    const top = explicitStack.at(-1);
                    if (top && top.family === block.family && top.dialect === block.dialect) {
                        if (block.terminalBranch) { top.branched = true; }
                    }
                }
            }
            while (indentStack.length && indentStack.at(-1)!.width >= width) {
                indentStack.pop();
            }
            indentStack.push({
                lineIndex: index,
                width,
                isGroup: /^\s*\*/u.test(text),
                block,
                explicitDepth: explicitStack.length
            });
        }

        const targetWidth = indentWidth(rawLines[startLineIndex]);
        while (indentStack.length && indentStack.at(-1)!.width >= targetWidth) {
            indentStack.pop();
        }

        let cutStart = startLineIndex;

        // If the start line itself is an indentation-scoped branch (Else/ElseIf/Except), include its matching opener.
        const startBlock = scanned[startLineIndex].block;
        if (startBlock?.phase === 'branch') {
            const opener = findIndentationBlockOpener(rawLines, scanned, bodyStart, startLineIndex, startBlock);
            if (opener === undefined) { return undefined; }
            cutStart = Math.min(cutStart, opener);
        }

        // Keep any enclosing non-group ancestor block (If/Try/loop/step-with-children) intact.
        const firstNonGroup = indentStack.find(entry => !entry.isGroup);
        if (firstNonGroup) {
            let blockStart = firstNonGroup.lineIndex;
            if (firstNonGroup.block?.phase === 'branch') {
                const opener = findIndentationBlockOpener(rawLines, scanned, bodyStart, firstNonGroup.lineIndex, firstNonGroup.block);
                if (opener === undefined) { return undefined; }
                blockStart = opener;
            }
            cutStart = Math.min(cutStart, blockStart);
        }

        // Keep any enclosing explicit-close block (e.g. #Если ... #КонецЕсли or Do ... EndDo)
        // that has an unmatched branch/closer after startLineIndex in this scenario.
        const suffixOpen: Array<{ family: string; dialect: string }> = [];
        for (let index = startLineIndex; index < rawLines.length && lines[index].start < targetSection.end; index++) {
            const info = scanned[index];
            if (info.kind !== 'code' || !info.block) { continue; }
            const block = info.block;
            if (block.phase === 'open') {
                suffixOpen.push({ family: block.family, dialect: block.dialect });
            } else if (block.phase === 'branch' && block.dialect === 'preprocessor') {
                const inSuffix = suffixOpen.some(entry => entry.family === block.family && entry.dialect === block.dialect);
                if (!inSuffix) {
                    const match = [...explicitStack].reverse().find(entry => entry.family === block.family && entry.dialect === block.dialect);
                    if (!match) { return undefined; }
                    cutStart = Math.min(cutStart, match.lineIndex);
                }
            } else if (block.phase === 'close') {
                let match = suffixOpen.length - 1;
                while (match >= 0 && (suffixOpen[match].family !== block.family || suffixOpen[match].dialect !== block.dialect)) {
                    match--;
                }
                if (match >= 0) {
                    suffixOpen.length = match;
                } else {
                    let prior = explicitStack.length - 1;
                    while (prior >= 0 && (explicitStack[prior].family !== block.family || explicitStack[prior].dialect !== block.dialect)) {
                        prior--;
                    }
                    if (prior < 0) { return undefined; }
                    cutStart = Math.min(cutStart, explicitStack[prior].lineIndex);
                    explicitStack.length = prior;
                }
            }
        }

        const cutCodeLine = cutStart;
        const cutWidth = indentWidth(rawLines[cutCodeLine]);

        // Include contiguous step annotations/tags directly attached to cutStart.
        cutStart = leadingStepAnnotationStart(rawLines, scanned, bodyStart, cutStart);

        // Recompute ancestor `*` tree groups strictly above cutCodeLine so moving cutStart back
        // (for an enclosing block) always keeps the exact parent groups of cutCodeLine.
        const groupAncestors: Array<{ lineIndex: number; width: number }> = [];
        for (let index = bodyStart; index < cutCodeLine; index++) {
            const text = rawLines[index];
            if (!text.trim() || scanned[index].kind !== 'code' || isStepAnnotation(text)) { continue; }
            const width = indentWidth(text);
            while (groupAncestors.length && groupAncestors.at(-1)!.width >= width) {
                groupAncestors.pop();
            }
            if (/^\s*\*/u.test(text)) {
                groupAncestors.push({ lineIndex: index, width });
            }
        }
        for (const entry of groupAncestors) {
            if (entry.width < cutWidth) {
                const annotationStart = leadingStepAnnotationStart(rawLines, scanned, bodyStart, entry.lineIndex);
                for (let index = annotationStart; index <= entry.lineIndex; index++) {
                    addIndex(index);
                }
            }
        }

        addRange(cutStart, rawLines.length - 1);
    }

    const originalLines = [...kept].sort((a, b) => a - b).map(index => index + 1);
    if (originalLines.length >= rawLines.length) { return undefined; }

    // Count removed non-empty, non-comment content lines to ensure trimming is worthwhile.
    let removedContentLines = 0;
    for (let index = 0; index < rawLines.length; index++) {
        if (kept.has(index)) { continue; }
        const trimmed = rawLines[index].trim();
        if (!trimmed || scanned[index].kind === 'comment') { continue; }
        removedContentLines++;
    }
    if (removedContentLines < minRemovedContentLines) { return undefined; }

    const originalToRuntime = new Map<number, number>();
    const outputLines = originalLines.map((origLine, index) => {
        originalToRuntime.set(origLine, index + 1);
        const line = rawLines[origLine - 1];
        return index === 0 ? line.replace(/^\uFEFF/u, '') : line;
    });
    const runtimeStartLine = originalToRuntime.get(startLineNumber);
    if (!runtimeStartLine) { return undefined; }

    const text = outputLines.join(eol);
    if (collectGherkinSyntaxErrors(text).length) { return undefined; }

    return Object.freeze({
        originalLines: Object.freeze(originalLines),
        startLineNumber: runtimeStartLine,
        text,
        removedContentLines,
        toOriginalLine: (runtimeLineNumber: number) =>
            Number.isSafeInteger(runtimeLineNumber) && runtimeLineNumber >= 1 && runtimeLineNumber <= originalLines.length
                ? originalLines[runtimeLineNumber - 1]
                : undefined,
        toRuntimeLine: (originalLineNumber: number) => originalToRuntime.get(originalLineNumber)
    });
}
