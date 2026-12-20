/**
 * Strategies the live bot can run, looked up by the name stored on each trade,
 * plus how live trading reads a strategy's exit settings.
 */
import { IStrategy } from '../types/strategy';
import { OpenClawStrategy } from './OpenClawStrategy';
import { TrendBreakoutStrategy } from './TrendBreakoutStrategy';

export const DEFAULT_LIVE_STRATEGY = 'TrendBreakoutStrategy';

const factories: Record<string, () => IStrategy> = {
    TrendBreakoutStrategy: () => new TrendBreakoutStrategy(),
    OpenClawStrategy: () => new OpenClawStrategy(),
};

const instances = new Map<string, IStrategy>();

/** Use an instance created elsewhere (e.g. the bot's own) for its name. */
export function registerStrategyInstance(strategy: IStrategy): void {
    instances.set(strategy.name, strategy);
}

export function listStrategyNames(): string[] {
    return Object.keys(factories);
}

/** Shared instance per name; undefined for unknown names. */
export function getStrategyByName(name: string | null | undefined): IStrategy | undefined {
    if (!name || !factories[name]) return undefined;
    let instance = instances.get(name);
    if (!instance) {
        instance = factories[name]();
        instances.set(name, instance);
    }
    return instance;
}

/** The strategy live trading enters with: LIVE_STRATEGY, defaulting to the trend breakout. */
export function resolveLiveStrategy(env: NodeJS.ProcessEnv = process.env): IStrategy {
    const requested = (env.LIVE_STRATEGY || DEFAULT_LIVE_STRATEGY).trim();
    const strategy = getStrategyByName(requested);
    if (!strategy) {
        throw new Error(`Unknown LIVE_STRATEGY "${requested}". Known: ${listStrategyNames().join(', ')}`);
    }
    return strategy;
}

export { liveExitPolicy } from './exitPolicy';
export type { LiveExitPolicy } from './exitPolicy';
