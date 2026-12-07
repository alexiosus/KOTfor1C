import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scanBslTokens } from './bslStepSourceParser';
import { getChildNodes, getFirstChildNode, getLocalizedNodeText, getNodeText, parseXml } from './formExplorerEnrichment';

type Language = 'ru' | 'en';
type XmlNode = NonNullable<ReturnType<typeof parseXml>>;
interface ParameterHelp { name?: string; description?: string }
export interface SpprParameterHelp { key: string; ru?: ParameterHelp; en?: ParameterHelp }

const parameterStructure = 'структурапараметров';
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u;

export function extractSpprParameterCatalog(metadata: string, forms: readonly string[], modules: readonly string[]): SpprParameterHelp[] {
    const root = parseXml(metadata);
    const processor = getFirstChildNode(root, 'ExternalDataProcessor') ?? getFirstChildNode(root, 'DataProcessor');
    if (getNodeText(getFirstChildNode(getFirstChildNode(processor, 'Properties'), 'Name')) !== 'СборкаТекстовСценариев') { return []; }

    const attributes = new Map<string, XmlNode>();
    for (const attribute of getChildNodes(getFirstChildNode(processor, 'ChildObjects') ?? null, 'Attribute')) {
        const properties = getFirstChildNode(attribute, 'Properties');
        const name = getNodeText(getFirstChildNode(properties, 'Name'));
        if (properties && name) { attributes.set(name.toLowerCase(), properties); }
    }

    const fields = new Map<string, XmlNode[]>();
    const collectFields = (node: XmlNode) => {
        const dataPath = getNodeText(getFirstChildNode(node, 'DataPath'))?.toLowerCase();
        if (dataPath?.startsWith('объект.')) {
            const name = dataPath.slice('объект.'.length);
            fields.set(name, [...fields.get(name) ?? [], node]);
        }
        node.children.forEach(collectFields);
    };
    for (const form of forms) {
        const node = parseXml(form);
        if (node) { collectFields(node); }
    }

    const keys = new Map<string, string>();
    const mappings = new Map<string, string>();
    for (const module of modules) {
        const tokens = scanBslTokens(module).filter(token => token.kind !== 'comment' && token.kind !== 'newline');
        const tokenText = (index: number) => tokens[index]?.text.toLowerCase();
        let assignedAttribute: string | undefined;
        for (let i = 0; i < tokens.length; i++) {
            const word = tokenText(i);
            if (word === ';') { assignedAttribute = undefined; }
            if (word === 'объект' && tokenText(i + 1) === '.' && tokenText(i + 3) === '=') {
                assignedAttribute = tokenText(i + 2);
                continue;
            }
            if (word !== parameterStructure) { continue; }
            const member = tokens[i + 2];
            const dot = tokenText(i + 1) === '.';
            const propertyCheck = dot && tokenText(i + 2) === 'свойство' && tokenText(i + 3) === '(';
            const key = propertyCheck && tokens[i + 4]?.kind === 'string' ? tokens[i + 4].value
                : dot && member?.kind === 'identifier' && tokenText(i + 3) !== '(' ? member.text
                    : tokenText(i + 1) === '[' && member?.kind === 'string' ? member.value : undefined;
            if (!key || !identifier.test(key)) { continue; }
            const normalized = key.toLowerCase();
            if (!keys.has(normalized)) { keys.set(normalized, key); }
            if (!propertyCheck && assignedAttribute && attributes.has(assignedAttribute)) {
                mappings.set(normalized, assignedAttribute);
            }
        }
    }

    return [...keys].map(([normalized, key]) => {
        const attributeName = mappings.get(normalized) ?? normalized;
        const attribute = attributes.get(attributeName);
        if (!attribute) { return { key }; }
        const lookup = (language: Language): ParameterHelp | undefined => {
            const localized = (node: XmlNode | undefined, field: string) =>
                getLocalizedNodeText(getFirstChildNode(node, field), language, false);
            const fromForm = (field: string) => fields.get(attributeName)?.map(node => localized(node, field)).find(Boolean);
            const name = fromForm('Title') || localized(attribute, 'Synonym');
            const description = fromForm('ToolTip') || fromForm('InputHint') || localized(attribute, 'ToolTip') || getNodeText(getFirstChildNode(attribute, 'Comment'));
            return name || description ? { name, description } : undefined;
        };
        const ru = lookup('ru'); const en = lookup('en');
        return { key, ru, en };
    });
}

export async function spprCompilerDigest(epf: string): Promise<string> {
    return createHash('sha256').update(await fs.readFile(epf)).digest('hex');
}

export async function saveSpprParameterCatalog(directory: string, digest: string, metadataPath: string): Promise<number> {
    const metadata = await fs.readFile(metadataPath, 'utf8');
    const forms: string[] = []; const modules: string[] = [];
    const sources = metadataPath.slice(0, -'.xml'.length);
    for (const file of await fs.readdir(sources, { recursive: true })) {
        if (!['Form.xml', 'Module.bsl', 'ObjectModule.bsl'].includes(path.basename(file))) { continue; }
        const content = await fs.readFile(path.join(sources, file), 'utf8');
        (file.endsWith('.xml') ? forms : modules).push(content);
    }
    const rows = extractSpprParameterCatalog(metadata, forms, modules);
    await fs.mkdir(directory, { recursive: true });
    const target = path.join(directory, `${digest}.json`);
    const pending = `${target}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(pending, JSON.stringify(rows), 'utf8');
        await fs.rename(pending, target);
    } finally { await fs.rm(pending, { force: true }).catch(() => undefined); }
    return rows.length;
}

export async function readSpprParameterCatalog(directory: string, epf: string): Promise<SpprParameterHelp[]> {
    try {
        const digest = await spprCompilerDigest(epf);
        const rows: unknown = JSON.parse(await fs.readFile(path.join(directory, `${digest}.json`), 'utf8'));
        return Array.isArray(rows) ? rows : [];
    } catch { return []; }
}
