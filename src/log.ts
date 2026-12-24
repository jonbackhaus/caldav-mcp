/**
 * One structured log line. Entries hold client ids, tool names, counts and
 * durations: never tokens, calendar ids or names, titles, UIDs or arguments.
 */
export type LogEntry = Record<string, string | number>;

export type Log = (entry: LogEntry) => void;

export const jsonLog: Log = (entry) => console.log(JSON.stringify(entry));

/** An error's name, which unlike its message can't quote data. */
export const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : "unknown error";
