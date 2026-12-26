/** Every strategy that was ever tried, so a good result can be corrected for the number of attempts. */
import * as fs from 'fs';
import * as path from 'path';

export interface Trial {
    /** Trials that compete for the same decision, for example "trend". */
    family: string;
    name: string;
    config: Record<string, unknown>;
    period: string;
    /** Not annualised. */
    dailySharpe: number;
    days: number;
    recordedAt: string;
}

export const TRIAL_LOG = path.join('data', 'research', 'trials.jsonl');

const key = (t: Pick<Trial, 'family' | 'name' | 'config' | 'period'>): string =>
    JSON.stringify([t.family, t.name, Object.entries(t.config).sort(([a], [b]) => (a < b ? -1 : 1)), t.period]);

export function readTrials(file = TRIAL_LOG): Trial[] {
    if (!fs.existsSync(file)) return [];
    return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Trial);
}

/** Adds the trials that are not in the log yet. Running the same experiment again adds nothing. */
export function recordTrials(trials: Omit<Trial, 'recordedAt'>[], file = TRIAL_LOG): Trial[] {
    const seen = new Set(readTrials(file).map(key));
    const added: Trial[] = [];
    for (const trial of trials) {
        if (seen.has(key(trial))) continue;
        seen.add(key(trial));
        added.push({ ...trial, recordedAt: new Date().toISOString() });
    }
    if (added.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, added.map((t) => `${JSON.stringify(t)}\n`).join(''));
    }
    return added;
}
