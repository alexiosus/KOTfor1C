import * as path from 'node:path';

export type OneCInfobaseConnection =
    | {
        kind: 'file';
        filePath: string;
    }
    | {
        kind: 'server';
        server: string;
        ref: string;
    }
    | {
        kind: 'web';
        url: string;
    };

function quoteConnectionValue(value: string, forceQuotes = false, quote = '"'): string {
    return forceQuotes || /[\s;"']/.test(value)
        ? quote + value.replaceAll(quote, quote + quote) + quote
        : value;
}

export function isWindowsAbsolutePath(value: string): boolean {
    const trimmedValue = String(value ?? '').trim();
    return /^[a-zA-Z]:[\\/]/.test(trimmedValue)
        || /^(\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(trimmedValue);
}

export function isHostAccessibleFileInfobasePath(value: string): boolean {
    return process.platform === 'win32' || !isWindowsAbsolutePath(value);
}

function normalizeFileInfobasePath(value: string): string {
    const trimmedValue = String(value ?? '').trim();
    if (!trimmedValue) {
        return '';
    }

    if (isWindowsAbsolutePath(trimmedValue)) {
        return path.win32.normalize(trimmedValue);
    }

    if (path.posix.isAbsolute(trimmedValue)) {
        return path.posix.normalize(trimmedValue);
    }

    return path.resolve(trimmedValue);
}

// Match whole fields, including quoted values that contain semicolons or doubled quotes.
const connectionProperty = /((?:^|;)\s*([^;=\s]+)\s*=\s*)(?:"((?:[^"]|"")*)"|'((?:[^']|'')*)'|([^;]*?))(\s*)(?=;|$)/gu;

export function readInfobaseConnectionProperties(value: string): ReadonlyMap<string, string> {
    const fields = new Map<string, string>();
    for (const match of value.trim().matchAll(connectionProperty)) {
        fields.set(match[2].toLowerCase(), match[3]?.replace(/""/gu, '"') ?? match[4]?.replace(/''/gu, "'") ?? match[5].trim());
    }
    return fields;
}

export function replaceFileInfobasePath(connection: string, filePath: string): string {
    return connection.replace(connectionProperty, (field, prefix, key, doubleQuoted, singleQuoted, _raw, suffix) => {
        if (key.toLowerCase() !== 'file') { return field; }
        const quoted = doubleQuoted !== undefined || singleQuoted !== undefined;
        return prefix + quoteConnectionValue(filePath, quoted, singleQuoted !== undefined ? "'" : '"') + suffix;
    });
}

export function parseInfobaseConnectionString(value: string): OneCInfobaseConnection | null {
    const fields = readInfobaseConnectionProperties(value);
    if (fields.has('file')) {
        const rawPath = fields.get('file')!.trim();
        if (!rawPath) {
            return null;
        }

        return {
            kind: 'file',
            filePath: normalizeFileInfobasePath(rawPath)
        };
    }

    if (fields.has('ws')) {
        const url = fields.get('ws')!.trim();
        if (!url) {
            return null;
        }

        return {
            kind: 'web',
            url
        };
    }

    if (!fields.has('srvr') || !fields.has('ref')) {
        return null;
    }

    const server = fields.get('srvr')!.trim();
    const ref = fields.get('ref')!.trim();
    if (!server || !ref) {
        return null;
    }

    return {
        kind: 'server',
        server,
        ref
    };
}

export function coerceInfobaseConnection(value: string | OneCInfobaseConnection): OneCInfobaseConnection {
    if (typeof value !== 'string') {
        return value.kind === 'file'
            ? {
                kind: 'file',
                filePath: normalizeFileInfobasePath(value.filePath)
            }
            : value.kind === 'server'
                ? {
                kind: 'server',
                server: value.server.trim(),
                ref: value.ref.trim()
            }
                : {
                    kind: 'web',
                    url: value.url.trim()
                };
    }

    const parsed = parseInfobaseConnectionString(value);
    if (parsed) {
        return parsed;
    }

    return {
        kind: 'file',
        filePath: normalizeFileInfobasePath(value)
    };
}

export function isServerInfobaseConnection(value: string | OneCInfobaseConnection): boolean {
    return coerceInfobaseConnection(value).kind === 'server';
}

export function isWebInfobaseConnection(value: string | OneCInfobaseConnection): boolean {
    return coerceInfobaseConnection(value).kind === 'web';
}

export function getFileInfobasePath(value: string | OneCInfobaseConnection): string | null {
    const connection = coerceInfobaseConnection(value);
    return connection.kind === 'file'
        ? connection.filePath
        : null;
}

export function buildInfobaseConnectionArgument(
    value: string | OneCInfobaseConnection,
    options?: {
        trailingSemicolon?: boolean;
        forceQuotedFilePath?: boolean;
        commandLine?: boolean;
    }
): string {
    const connection = coerceInfobaseConnection(value);
    const suffix = options?.trailingSemicolon ? ';' : '';
    // Windows Node escaping produces backslash-escaped double quotes, which 1C's connection parser rejects.
    const quote = options?.commandLine && process.platform === 'win32' ? "'" : '"';

    if (connection.kind === 'file') {
        return `File=${quoteConnectionValue(connection.filePath, options?.forceQuotedFilePath === true, quote)}${suffix}`;
    }

    if (connection.kind === 'server') {
        return `Srvr=${quoteConnectionValue(connection.server, false, quote)};Ref=${quoteConnectionValue(connection.ref, false, quote)}${suffix}`;
    }

    return `ws=${quoteConnectionValue(connection.url, false, quote)}${suffix}`;
}

export function buildFileInfobaseConnectionArgument(
    infobasePath: string,
    options?: {
        trailingSemicolon?: boolean;
        forceQuotedFilePath?: boolean;
        commandLine?: boolean;
    }
): string {
    return buildInfobaseConnectionArgument({
        kind: 'file',
        filePath: infobasePath
    }, options);
}

export function buildServerInfobaseConnectionArgument(
    server: string,
    ref: string,
    options?: {
        trailingSemicolon?: boolean;
    }
): string {
    return buildInfobaseConnectionArgument({
        kind: 'server',
        server,
        ref
    }, options);
}

export function normalizeInfobaseConnectionIdentity(value: string | OneCInfobaseConnection): string {
    const connection = coerceInfobaseConnection(value);
    if (connection.kind === 'file') {
        const normalizedPath = normalizeFileInfobasePath(connection.filePath);
        return process.platform === 'win32' || isWindowsAbsolutePath(normalizedPath)
            ? normalizedPath.toLowerCase()
            : normalizedPath;
    }

    if (connection.kind === 'server') {
        const normalizedServer = connection.server.trim().toLowerCase();
        const normalizedRef = connection.ref.trim().toLowerCase();
        return `srvr=${normalizedServer};ref=${normalizedRef}`;
    }

    return `ws=${connection.url.trim()}`;
}

export function normalizeInfobaseReference(value: string): string {
    const connection = coerceInfobaseConnection(value);
    return connection.kind === 'file'
        ? connection.filePath
        : buildInfobaseConnectionArgument(connection, { trailingSemicolon: true });
}

export function describeInfobaseConnection(value: string | OneCInfobaseConnection): string {
    const connection = coerceInfobaseConnection(value);
    if (connection.kind === 'file') {
        return connection.filePath;
    }

    if (connection.kind === 'server') {
        return `${connection.server}/${connection.ref}`;
    }

    return connection.url;
}
