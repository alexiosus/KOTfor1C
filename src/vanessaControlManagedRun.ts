export type VanessaManagedRunResult = 'passed' | 'failed' | 'stopped' | 'unknown' | 'cancelled';
export interface VanessaManagedRunSettings {
    readonly parameters: string;
    readonly basePath: string;
    readonly configurationKey?: string;
}
export interface VanessaRunInfobase {
    readonly target: string;
    readonly changesDatabase: boolean;
    confirm(): Promise<boolean>;
    prepare(): Promise<void>;
}
export interface PreparedVanessaSession {
    readonly applied: boolean;
    readonly offerRestore?: () => void;
    readonly verify?: () => Promise<boolean>;
    readonly startNew?: boolean;
    readonly preparedTarget?: string;
}
export interface VanessaManagedRunRequest {
    readonly filePath: string;
    /** Full SPPR runs can prepare a fresh test database even when the JSON was already accepted. */
    readonly spprTestName?: string;
    readonly planInfobase?: () => Promise<VanessaRunInfobase | undefined>;
    readonly sourceText: string;
    readonly isCurrent: () => boolean;
    readonly breakpointLines?: readonly number[];
    /** Opaque identity of the authored settings and their relative-path context. Never credentials. */
    readonly configurationKey?: string;
    readonly settings?: VanessaManagedRunSettings;
    /** Prepares this test's JSON/infobase and starts a manager without auto-execution. */
    readonly launch: (port: number, preparedTarget?: string) => Promise<boolean>;
}
export interface VanessaManagedRunPorts {
    currentGeneration?(): number | undefined;
    settingsRevision?(): Promise<number | undefined>;
    canApplySettings?(): boolean;
    chooseSession?(canApply: boolean, spprTestName?: string, accepted?: boolean): Promise<'current' | 'apply' | 'prepare' | 'configured' | 'cancelled'>;
    prepareSession?(request: VanessaManagedRunRequest, generation: number): Promise<PreparedVanessaSession>;
    applySettings?(settings: VanessaManagedRunSettings, generation: number, isCurrent: () => boolean, filePath: string):
        Promise<{ applied: boolean; settingsApplied?: boolean; offerRestore?: () => void }>;
    start(launch: VanessaManagedRunRequest['launch']): Promise<boolean>;
    beforeRun?(request: VanessaManagedRunRequest, configured?: VanessaManagedRunSettings): Promise<boolean>;
    run(filePath: string, sourceText: string, isCurrent: () => boolean, breakpointLines?: readonly number[]): Promise<Exclude<VanessaManagedRunResult, 'cancelled'>>;
}

/** Reuses matching launches; a different session's parameters require an explicit choice. */
export class VanessaManagedRun {
    private busy = false;
    /** Includes explicit current-settings consent; it is not evidence that VAParams was applied. */
    private accepted?: { readonly generation: number; readonly configurationKey: string; readonly revision?: number };
    constructor(private readonly ports: VanessaManagedRunPorts) {}
    forgetAcceptedSettings(): void { this.accepted = undefined; }
    acceptSettings(generation: number, configurationKey: string | undefined, revision?: number): void {
        this.accepted = configurationKey === undefined ? undefined : { generation, configurationKey, revision };
    }
    async acceptedSettings(generation: number, configurationKey: string | undefined): Promise<'current' | 'applied' | undefined> {
        const accepted = this.accepted;
        if (!accepted || accepted.generation !== generation || accepted.configurationKey !== configurationKey) { return; }
        if (accepted.revision === undefined) { return 'current'; }
        const revision = await this.ports.settingsRevision?.().catch(() => undefined);
        if (this.accepted !== accepted) { return; }
        if (revision === accepted.revision) { return 'applied'; }
        this.forgetAcceptedSettings();
    }
    async run(request: VanessaManagedRunRequest): Promise<VanessaManagedRunResult> {
        if (this.busy) { throw new Error('Vanessa is busy. Wait for the current command.'); }
        const check = () => { if (!request.isCurrent()) { throw new Error('The test artifact changed. Run the test again.'); } };
        check(); this.busy = true;
        let offerRestore: (() => void) | undefined;
        let prepared: PreparedVanessaSession | undefined;
        try {
            const generation = this.ports.currentGeneration?.();
            const accepted = generation === undefined ? undefined : await this.acceptedSettings(generation, request.configurationKey);
            check();
            if (this.ports.currentGeneration?.() !== generation) { throw new Error('The Vanessa connection changed. Run the test again.'); }
            let reuse = !!accepted;
            let applied = accepted === 'applied';
            let settingsApplied = applied;
            if (generation !== undefined && (!reuse || request.spprTestName) && this.ports.chooseSession) {
                const canApply = !!(request.settings && this.ports.applySettings && this.ports.canApplySettings?.());
                const choice = await this.ports.chooseSession(canApply, request.spprTestName, !!accepted);
                check();
                if (this.ports.currentGeneration?.() !== generation) { throw new Error('The Vanessa connection changed. Run the test again.'); }
                if (choice === 'cancelled') { return 'cancelled'; }
                if (choice === 'prepare') {
                    if (!request.planInfobase || !this.ports.prepareSession) { return 'cancelled'; }
                    prepared = await this.ports.prepareSession(request, generation);
                    offerRestore = prepared.offerRestore;
                    check();
                    if (this.ports.currentGeneration?.() !== generation) { throw new Error('The Vanessa connection changed. Run the test again.'); }
                    if (!prepared.applied && !prepared.startNew) { return 'cancelled'; }
                    applied = settingsApplied = prepared.applied;
                }
                if (choice === 'configured') {
                    // The previous session's accepted revision does not describe the new manager.
                    applied = settingsApplied = false;
                }
                if (choice === 'apply') {
                    if (!canApply || !request.settings || !this.ports.applySettings) { return 'cancelled'; }
                    this.accepted = undefined;
                    const result = await this.ports.applySettings(request.settings, generation, request.isCurrent, request.filePath);
                    offerRestore = result.offerRestore;
                    if (!result.applied) { return 'cancelled'; }
                    if (this.ports.currentGeneration?.() !== generation) { throw new Error('The Vanessa connection changed. Run the test again.'); }
                    applied = true;
                    settingsApplied = result.settingsApplied ?? true;
                }
                reuse = choice === 'current' || applied;
            }
            if (!reuse && !await this.ports.start(async port => { check(); return request.launch(port, prepared?.preparedTarget); })) { return 'cancelled'; }
            check();
            const activeGeneration = this.ports.currentGeneration?.();
            if (this.ports.beforeRun && !await this.ports.beforeRun(request, settingsApplied ? request.settings : undefined)) { return 'cancelled'; }
            if (prepared?.verify && !await prepared.verify()) { return 'cancelled'; }
            check();
            if (this.ports.currentGeneration?.() !== activeGeneration) { throw new Error('The Vanessa connection changed. Run the test again.'); }
            if (!applied && activeGeneration !== undefined && request.configurationKey !== undefined) {
                this.acceptSettings(activeGeneration, request.configurationKey);
            }
            return await this.ports.run(request.filePath, request.sourceText, request.isCurrent, request.breakpointLines);
        } finally {
            this.busy = false;
            offerRestore?.();
        }
    }
}
