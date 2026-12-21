import { randomUUID } from 'node:crypto';
import path from 'node:path';

const runCopyName = /^\..+\.kot-run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.feature$/iu;

export function isVanessaRunFeatureCopy(filePath: string): boolean {
    const value = filePath.startsWith('file:') ? filePath.split(/[?#]/u, 1)[0] : filePath;
    return runCopyName.test(value.split(/[\\/]/u).at(-1) ?? '');
}

export function adjacentVanessaRunFeaturePath(originalFilePath: string): string {
    const stem = path.basename(originalFilePath, path.extname(originalFilePath));
    return path.join(path.dirname(originalFilePath), `.${stem}.kot-run-${randomUUID()}.feature`);
}
