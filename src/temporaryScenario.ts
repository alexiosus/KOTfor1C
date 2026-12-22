import { realpathSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const prefix = 'kot-vanessa-draft-';
const filename = 'draft.feature';

export async function createTemporaryScenario(text: string): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    const file = path.join(directory, filename);
    await writeFile(file, text, { flag: 'wx', mode: 0o600 });
    return file;
}

let canonicalTemp: string | undefined;

/** Only KOT drafts may inherit the sole project's catalogs outside its roots. */
export function isTemporaryScenario(file: string): boolean {
    if (path.basename(file) !== filename || !path.isAbsolute(file)) { return false; }
    const directory = path.dirname(file);
    const name = path.basename(directory);
    if (!name.startsWith(prefix) || name.length === prefix.length) { return false; }
    const parent = path.dirname(directory);
    if (path.relative(tmpdir(), parent) === '') { return true; }
    // VS Code may restore a full path while Windows TEMP uses the short profile name.
    try {
        canonicalTemp ??= realpathSync.native(tmpdir());
        return path.relative(canonicalTemp, parent) === '';
    } catch { return false; }
}
