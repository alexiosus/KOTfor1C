import type * as vscode from 'vscode';
import { notifyKotUi } from './kotInteraction';
import type { ActiveYamlParametersProfile } from './activeYamlParametersProfile';
import { resolveActiveProfileInfobasePath } from './infobaseSidebarModel';
import type { ManagedInfobaseRecord } from './infobaseManager';
import { normalizeInfobaseConnectionIdentity } from './oneCInfobaseConnection';

interface DisposableLike {
    dispose(): void;
}

class SimpleEmitter<T> implements DisposableLike {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void): DisposableLike => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    };

    fire(event: T): void {
        for (const listener of [...this.listeners]) {
            listener(event);
        }
    }

    dispose(): void {
        this.listeners.clear();
    }
}

export interface ManagedInfobaseSnapshot {
    readonly revision: number;
    readonly profileId: string;
    readonly profileName: string;
    readonly activeInfobaseIdentity: string | null;
    readonly infobases: readonly ManagedInfobaseRecord[];
}

export interface ManagedInfobaseServiceDependencies {
    readonly loadActiveProfile: () => Promise<ActiveYamlParametersProfile>;
    readonly onDidChangeActiveProfile: vscode.Event<unknown>;
    readonly workspaceRootPath: string | null;
    readonly collectFor?: (surface: 'ui' | 'agent', active: string | null) => Promise<readonly ManagedInfobaseRecord[] | undefined>;
    readonly collect: (
        activeProfileInfobasePath: string | null
    ) => Promise<readonly ManagedInfobaseRecord[]>;
}

function freezeRecord(record: ManagedInfobaseRecord): ManagedInfobaseRecord {
    return Object.freeze({
        ...record,
        roles: Object.freeze([...record.roles]),
        sources: Object.freeze([...record.sources]),
        logTargets: Object.freeze(record.logTargets.map(target => Object.freeze({ ...target })))
    });
}

export class ManagedInfobaseService implements vscode.Disposable {
    private readonly invalidationEmitter = new SimpleEmitter<void>();
    private readonly subscriptions: DisposableLike[] = [];
    private current: ManagedInfobaseSnapshot | null = null;
    private uiSnapshot: Promise<ManagedInfobaseSnapshot> | null = null;
    private inFlight: Promise<ManagedInfobaseSnapshot> | null = null;
    private generation = 0;
    private disposed = false;
    private revision = 0;

    public readonly onDidInvalidate = this.invalidationEmitter.event as vscode.Event<void>;

    constructor(private readonly dependencies: ManagedInfobaseServiceDependencies) {
        this.subscriptions.push(dependencies.onDidChangeActiveProfile(() => this.invalidate()));
    }

    public getCurrent(): ManagedInfobaseSnapshot | null {
        return this.current;
    }

    public ensureReady(surface?: 'ui' | 'agent'): Promise<ManagedInfobaseSnapshot> {
        if (this.disposed) { return Promise.reject(new Error('Infobase service disposed')); }
        if (surface && this.dependencies.collectFor) {
            if (surface === 'agent') { return this.forSurface(surface); }
            if (!this.uiSnapshot) {
                const load = this.forSurface(surface).catch(error => {
                    if (this.uiSnapshot === load) { this.uiSnapshot = null; }
                    throw error;
                });
                this.uiSnapshot = load;
            }
            return this.uiSnapshot;
        }
        if (this.current) {
            return Promise.resolve(this.current);
        }
        if (this.inFlight) {
            return this.inFlight;
        }
        const generation = this.generation;
        const load = this.buildSnapshot().then(snapshot => {
            if (generation === this.generation) {
                this.revision += 1;
                const published = Object.freeze({ ...snapshot, revision: this.revision });
                this.current = published;
                return published;
            }
            return this.ensureReady();
        }).finally(() => {
            if (this.inFlight === load) {
                this.inFlight = null;
            }
        });
        this.inFlight = load;
        return load;
    }

    // Only the personal list is shared. Never publish a launcher view into another consumer's cache.
    private async forSurface(surface: 'ui' | 'agent'): Promise<ManagedInfobaseSnapshot> {
        const generation = this.generation;
        const personal = await this.ensureReady();
        if (generation !== this.generation) { return this.ensureReady(surface); }
        const records = await this.dependencies.collectFor?.(surface, personal.activeInfobaseIdentity);
        if (generation !== this.generation) { return this.ensureReady(surface); }
        if (records) { return Object.freeze({ ...personal, infobases: Object.freeze(records.map(freezeRecord)) }); }
        if (surface !== 'agent') { return personal; }
        return { ...personal, infobases: personal.infobases.map(record => ({
            ...record, launcherName: null, launcherRegistered: false, sources: record.sources.filter(source => source !== 'launcher')
        })) };
    }

    public refresh(surface?: 'ui' | 'agent'): Promise<ManagedInfobaseSnapshot> {
        this.invalidate();
        return this.ensureReady(surface);
    }

    public dispose(): void {
        this.disposed = true;
        this.generation += 1;
        this.current = null;
        this.uiSnapshot = null;
        this.inFlight = null;
        for (const subscription of this.subscriptions.splice(0)) {
            subscription.dispose();
        }
        this.invalidationEmitter.dispose();
    }

    public invalidate(): void {
        this.generation += 1;
        this.current = null;
        this.uiSnapshot = null;
        this.inFlight = null;
        notifyKotUi(() => this.invalidationEmitter.fire());
    }

    private async buildSnapshot(): Promise<ManagedInfobaseSnapshot> {
        const profile = await this.dependencies.loadActiveProfile();
        const activeInfobasePath = resolveActiveProfileInfobasePath(
            profile,
            this.dependencies.workspaceRootPath
        );
        const records = await this.dependencies.collect(activeInfobasePath);
        return Object.freeze({
            revision: this.revision + 1,
            profileId: profile.id,
            profileName: profile.name,
            activeInfobaseIdentity: activeInfobasePath
                ? normalizeInfobaseConnectionIdentity(activeInfobasePath)
                : null,
            infobases: Object.freeze(records.map(freezeRecord))
        });
    }
}
