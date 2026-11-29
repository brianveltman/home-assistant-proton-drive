import { ConflictError } from '../errors';

export const TAR_SUFFIX = '.tar';
export const METADATA_SUFFIX = '.metadata.json';

/** Proton Drive limits names to 255 bytes; leave room for " (n)" and suffixes. */
const MAX_BASE_NAME_BYTES = 200;
const MAX_NAME_ATTEMPTS = 1000;

export interface BackupNames {
    base: string;
    tarName: string;
    metadataName: string;
}

/** Removes characters that are not allowed in Proton Drive node names. */
export function sanitizeName(name: string): string {
    const cleaned = name
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/]/g, '_')
        .trim();
    if (cleaned === '.' || cleaned === '..') {
        return '';
    }
    return cleaned;
}

export function stripSuffix(name: string, suffix: string): string | undefined {
    if (name.length > suffix.length && name.toLowerCase().endsWith(suffix)) {
        return name.slice(0, -suffix.length);
    }
    return undefined;
}

export function tarNameForBase(base: string): string {
    return `${base}${TAR_SUFFIX}`;
}

export function metadataNameForBase(base: string): string {
    return `${base}${METADATA_SUFFIX}`;
}

/**
 * Picks file names for a new backup that do not collide with existing names
 * in the folder: `<base>.tar` + `<base>.metadata.json`, falling back to
 * `<base> (1).tar`, `<base> (2).tar`, ...
 */
export function buildBackupNames(desiredFileName: string, backupId: string, takenNames: Set<string>): BackupNames {
    const desired = sanitizeName(desiredFileName);
    const base = truncateUtf8(stripSuffix(desired, TAR_SUFFIX) ?? desired, MAX_BASE_NAME_BYTES) || `backup-${sanitizeName(backupId) || 'unknown'}`;
    const taken = new Set([...takenNames].map((name) => name.toLowerCase()));

    for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
        const candidate = attempt === 0 ? base : `${base} (${attempt})`;
        const tarName = tarNameForBase(candidate);
        const metadataName = metadataNameForBase(candidate);
        if (!taken.has(tarName.toLowerCase()) && !taken.has(metadataName.toLowerCase())) {
            return { base: candidate, tarName, metadataName };
        }
    }
    throw new ConflictError(`Could not find a free file name for "${base}" in the backup folder`);
}

function truncateUtf8(value: string, maxBytes: number): string {
    const encoder = new TextEncoder();
    if (encoder.encode(value).byteLength <= maxBytes) {
        return value;
    }
    let result = '';
    let bytes = 0;
    for (const char of value) {
        const size = encoder.encode(char).byteLength;
        if (bytes + size > maxBytes) {
            break;
        }
        result += char;
        bytes += size;
    }
    return result.trim();
}
