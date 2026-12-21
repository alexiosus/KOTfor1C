import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MXL_DROP_CHUNK_BYTES = 256 * 1024;

/** Accept a path copied from Explorer or a file URI. The caller supplies the localized error. */
export async function resolveMxlWizardFile(value: unknown): Promise<string | undefined> {
    if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value)) { return undefined; }
    let file = value.trim().replace(/^"(.*)"$/u, '$1');
    try {
        if (/^file:/iu.test(file)) { file = fileURLToPath(file); }
        if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.mxl' || !(await fs.stat(file)).isFile()) { return undefined; }
        return await fs.realpath(file);
    } catch { return undefined; }
}

interface MxlUpload {
    filePath: string;
    handle: FileHandle;
    size: number;
    offset: number;
}

/** A browser File without a local URI is copied into an owned temporary directory. */
export class MxlComparisonWizardFiles {
    private directory?: string;
    private upload?: MxlUpload;

    async begin(name: unknown, size: unknown): Promise<void> {
        if (typeof name !== 'string' || !/\.mxl$/iu.test(name) || name !== path.basename(name) || /[\\/:*?"<>|\x00-\x1f]/u.test(name) ||
            !Number.isSafeInteger(size) || (size as number) < 1 || this.upload) { throw new Error('Invalid MXL upload.'); }
        this.directory ??= await fs.mkdtemp(path.join(os.tmpdir(), 'kot-mxl-comparison-'));
        const folder = await fs.mkdtemp(path.join(this.directory, 'file-'));
        const filePath = path.join(folder, name);
        const handle = await fs.open(filePath, 'wx');
        this.upload = { filePath, handle, size: size as number, offset: 0 };
    }

    async append(offset: unknown, base64: unknown): Promise<void> {
        const upload = this.upload;
        if (!upload || offset !== upload.offset || typeof base64 !== 'string' || base64.length > Math.ceil(MXL_DROP_CHUNK_BYTES / 3) * 4) {
            throw new Error('Invalid MXL upload chunk.');
        }
        const bytes = Buffer.from(base64, 'base64');
        if (!bytes.length || bytes.length > MXL_DROP_CHUNK_BYTES || bytes.toString('base64') !== base64 || upload.offset + bytes.length > upload.size) {
            throw new Error('Invalid MXL upload chunk.');
        }
        await upload.handle.writeFile(bytes);
        upload.offset += bytes.length;
    }

    async finish(): Promise<string> {
        const upload = this.upload;
        if (!upload || upload.offset !== upload.size) { throw new Error('Incomplete MXL upload.'); }
        await upload.handle.close();
        this.upload = undefined;
        return upload.filePath;
    }

    async cancelUpload(): Promise<void> {
        const upload = this.upload;
        this.upload = undefined;
        if (upload) {
            await upload.handle.close().catch(() => undefined);
            await fs.rm(upload.filePath, { force: true }).catch(() => undefined);
        }
    }

    async dispose(): Promise<void> {
        await this.cancelUpload();
        const directory = this.directory;
        this.directory = undefined;
        if (directory) { await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined); }
    }
}
