import pino, { type Logger, type DestinationStream, type StreamEntry } from "pino";
import pinoElasticsearch from "pino-elasticsearch";
import { ResilientStream, type ClosableStream } from "./resilient-stream";

/** Field names whose value is never logged (see REDACT_PATHS for where they are matched). */
const SECRET_FIELDS = [
  "secret",
  "signingSecret",
  "password",
  "passwordHash",
  "sessionToken",
  "invitationToken",
  "keyHash",
  "token",
  "apiKey",
  "adminApiKey",
  "encryptionKey",
  "currentKey",
  "rawBody",
  "payload",
  "plaintext",
  "headersPlaintext",
  "responseBody",
];

/**
 * Paths redacted from every log line (spec §22.1 "Never log"). Defense in
 * depth: code should not put these in log objects at all, but if it does,
 * the value is replaced before serialization. Header names are lowercase
 * because Node lowercases incoming header names. Each secret field is covered
 * at the top of the log object (`log.info({ token })`) and one level inside it
 * (`log.info({ source: { token } })`); deeper nesting is left to the ESLint rule.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-api-key"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-hub-signature"]',
  'req.headers["stripe-signature"]',
  'req.headers["x-shopify-hmac-sha256"]',
  'req.headers["x-pulsehook-signature"]',
  'res.headers["set-cookie"]',
  "headers.authorization",
  ...SECRET_FIELDS,
  ...SECRET_FIELDS.map((field) => `*.${field}`),
];

export interface LoggerOptions {
  service: string;
  environment: string;
  level: string;
  elasticsearch?: {
    enabled: boolean;
    url: string | null;
    index?: string;
  };
  /** Invoked when the optional ES transport errors, so callers can bump a metric. Never throws. */
  onElasticsearchError?: (err: Error) => void;
  /** Delay before recreating a failed Elasticsearch transport (default 10s). */
  elasticsearchRetryMs?: number;
  /** Test hook: write stdout-equivalent output here instead of fd 1. */
  destination?: DestinationStream;
}

/**
 * Structured JSON logger. Elasticsearch shipping is optional and isolated
 * from request handling: it is an asynchronous, buffered bulk stream behind
 * ResilientStream, which never propagates a failure to the logger, bounds
 * memory while ES is slow, counts every failure (→ metric), and recreates the
 * ES client after an outage so shipping resumes without a restart
 * (spec §22.2: "The API must remain operational if Elasticsearch is down").
 *
 * It runs in-process rather than in a pino worker-thread transport on
 * purpose: pino-elasticsearch's bulk helper never restarts after a failed
 * flush, and its failure events do not cross the worker-thread boundary, so a
 * threaded transport silently stopped shipping after the first outage
 * (verified against a real cluster).
 */
export function createLogger(opts: LoggerOptions): Logger {
  const streams: StreamEntry[] = [
    { level: opts.level as pino.Level, stream: opts.destination ?? pino.destination({ fd: 1, sync: false }) },
  ];

  if (opts.elasticsearch?.enabled && opts.elasticsearch.url) {
    const es = opts.elasticsearch;

    const shipper = new ResilientStream(
      () =>
        pinoElasticsearch({
          node: es.url ?? undefined,
          index: es.index ?? `${opts.service}-logs`,
          esVersion: 8,
          flushBytes: 1000,
          flushInterval: 2000,
        }) as unknown as ClosableStream,
      (err) => opts.onElasticsearchError?.(err),
      { retryMs: opts.elasticsearchRetryMs },
    );

    streams.push({ level: opts.level as pino.Level, stream: shipper });
  }

  return pino(
    {
      level: opts.level,
      base: { service: opts.service, environment: opts.environment },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
      formatters: {
        level: (label) => ({ level: label }),
      },
    },
    pino.multistream(streams),
  );
}

export type { Logger };
