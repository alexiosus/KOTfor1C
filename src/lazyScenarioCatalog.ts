import type { ScenarioCatalog } from './scenarioCatalog';

export class LazyScenarioCatalog {
    private catalog: ScenarioCatalog | null = null;
    private dirty = true;
    private inFlight: Promise<ScenarioCatalog> | null = null;
    private generation = 0;

    public constructor(
        private readonly loader: () => Promise<ScenarioCatalog>,
        private readonly onPublished?: (catalog: ScenarioCatalog) => void
    ) {}

    public get current(): ScenarioCatalog | null {
        return this.catalog;
    }

    public get isDirty(): boolean {
        return this.dirty;
    }

    public ensureLoaded(): Promise<ScenarioCatalog> {
        if (this.catalog && !this.dirty) {
            return Promise.resolve(this.catalog);
        }
        if (this.inFlight) {
            return this.inFlight;
        }

        this.inFlight = this.loadCurrent()
            .finally(() => {
                this.inFlight = null;
            });
        return this.inFlight;
    }

    public replace(catalog: ScenarioCatalog): void {
        if (!this.dirty && catalog === this.catalog) { return; }
        this.generation++;
        this.catalog = catalog;
        this.dirty = false;
        this.onPublished?.(catalog);
    }

    public update(transform: (catalog: ScenarioCatalog) => ScenarioCatalog): boolean {
        if (!this.catalog || this.dirty) {
            return false;
        }

        this.replace(transform(this.catalog));
        return true;
    }

    public invalidate(): void {
        this.generation++;
        this.dirty = true;
    }

    private async loadCurrent(): Promise<ScenarioCatalog> {
        while (this.dirty) {
            const generation = this.generation;
            let catalog: ScenarioCatalog;
            try {
                catalog = await this.loader();
            } catch (error) {
                if (generation === this.generation) { throw error; }
                continue;
            }
            if (generation === this.generation) { this.replace(catalog); }
        }
        return this.catalog!;
    }
}
