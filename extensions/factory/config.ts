/**
 * Factory config. Reads ~/.pi/agent/factory/config.json when present.
 * Missing file gives sane defaults: watch nothing until the first
 * factory_register call, poll every 60 seconds.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface FactoryConfig {
  trackerIssues: number[];
  repo: string | null;
  pollSeconds: number;
}

export const FACTORY_DIR = join(homedir(), ".pi", "agent", "factory");
export const CONFIG_PATH = join(FACTORY_DIR, "config.json");
export const DB_PATH = join(FACTORY_DIR, "factory.db");

export const DEFAULTS: FactoryConfig = {
  trackerIssues: [],
  repo: null,
  pollSeconds: 60,
};

/** Loads config. Never throws; a bad file falls back to defaults. */
export function loadConfig(path: string = CONFIG_PATH): FactoryConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { ...DEFAULTS };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FactoryConfig>;
    return {
      trackerIssues: Array.isArray(parsed.trackerIssues)
        ? parsed.trackerIssues.filter((n) => Number.isInteger(n))
        : [],
      repo: typeof parsed.repo === "string" ? parsed.repo : null,
      pollSeconds:
        typeof parsed.pollSeconds === "number" && parsed.pollSeconds > 0
          ? parsed.pollSeconds
          : DEFAULTS.pollSeconds,
    };
  } catch {
    return { ...DEFAULTS };
  }
}
