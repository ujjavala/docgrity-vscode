import { trace as openTelemetryTrace } from '@opentelemetry/api';
import * as Sentry from '@sentry/node';
import type { Span } from '@sentry/node';
import * as vscode from 'vscode';
import { log } from './log';

export type ScanEngine = 'ai' | 'no-agent';
export type AssessmentKind = 'pair' | 'duplicate' | 'contradiction' | 'open_question' | 'issue_draft';
export type ModelFailureStage = 'model_selection' | 'send_request' | 'stream_response' | 'response_validation';

interface ScanSummary {
  findings: number;
  docs: number;
  pairs: number;
  errors: number;
}

type InitOptions = NonNullable<Parameters<typeof Sentry.initWithoutDefaultIntegrations>[0]>;
type BeforeSendSpan = NonNullable<InitOptions['beforeSendSpan']>;
type BeforeSendTransaction = NonNullable<InitOptions['beforeSendTransaction']>;
type BeforeSendMetric = NonNullable<InitOptions['beforeSendMetric']>;
type OwnedClient = NonNullable<ReturnType<typeof Sentry.initWithoutDefaultIntegrations>>;

const SAFE_ASSESSMENTS = new Set<AssessmentKind>([
  'pair',
  'duplicate',
  'contradiction',
  'open_question',
  'issue_draft',
]);
const SAFE_FAILURE_STAGES = new Set<ModelFailureStage>([
  'model_selection',
  'send_request',
  'stream_response',
  'response_validation',
]);
const SAFE_SPAN_OPS = new Set(['docgrity.scan', 'gen_ai.chat']);
const SAFE_TRANSACTION_NAMES = new Set(['Docgrity scan', 'Docgrity language model request']);
const SAFE_METRIC_NAMES = new Set([
  'aobs.ai.requests',
  'aobs.ai.request.duration',
  'aobs.operations',
  'aobs.operation.duration',
]);
const SAFE_METRIC_OPERATIONS = new Set(['scan', 'model_assessment']);
const SAFE_METRIC_STATUSES = new Set(['success', 'partial_failure', 'error', 'cancelled']);
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63}$/;

let ownedClient: OwnedClient | undefined;
let ownedDsn: string | undefined;
let telemetryRelease = 'docgrity';
let telemetryEnabled = false;

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeStatus(value: unknown): string | undefined {
  return value === 'ok' || value === 'error' || value === 'internal_error' || value === 'cancelled'
    ? value
    : undefined;
}

function safeSpanName(value: unknown): string {
  if (value === 'Docgrity scan') return 'Docgrity scan';
  if (value === 'Docgrity language model request') return 'Docgrity language model request';
  return 'Docgrity operation';
}

function safeAttributes(value: unknown): Record<string, string | number | boolean> {
  if (!isRecord(value)) return {};

  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'gen_ai.operation.name' && raw === 'chat') {
      attributes[key] = raw;
    } else if (key === 'gen_ai.provider.name' || key === 'gen_ai.request.model') {
      const label = safeIdentifier(raw);
      if (label) attributes[key] = label;
    } else if (
      key === 'docgrity.assessment.type' &&
      typeof raw === 'string' &&
      SAFE_ASSESSMENTS.has(raw as AssessmentKind)
    ) {
      attributes[key] = raw;
    } else if (
      key === 'docgrity.model.request.status' &&
      ['started', 'success', 'error', 'cancelled'].includes(String(raw))
    ) {
      attributes[key] = raw as string;
    } else if (
      key === 'docgrity.failure.stage' &&
      typeof raw === 'string' &&
      SAFE_FAILURE_STAGES.has(raw as ModelFailureStage)
    ) {
      attributes[key] = raw;
    } else if (key === 'docgrity.scan.engine' && (raw === 'ai' || raw === 'no-agent')) {
      attributes[key] = raw;
    } else if (
      key === 'docgrity.scan.status' &&
      ['started', 'success', 'partial_failure', 'error'].includes(String(raw))
    ) {
      attributes[key] = raw as string;
    } else if (
      [
        'docgrity.scan.document_count',
        'docgrity.scan.pair_count',
        'docgrity.scan.finding_count',
        'docgrity.scan.error_count',
      ].includes(key) &&
      typeof raw === 'number' &&
      Number.isSafeInteger(raw) &&
      raw >= 0
    ) {
      attributes[key] = raw;
    } else if (key === 'sentry.op' && typeof raw === 'string' && SAFE_SPAN_OPS.has(raw)) {
      attributes[key] = raw;
    } else if (key === 'sentry.origin' && raw === 'manual') {
      attributes[key] = raw;
    }
  }
  return attributes;
}

function scrubSpan(span: Parameters<BeforeSendSpan>[0]): ReturnType<BeforeSendSpan> {
  const value = span as unknown as Record<string, unknown>;
  const traceId = value.trace_id;
  const spanId = value.span_id;
  const parentSpanId = value.parent_span_id;
  const status = safeStatus(value.status);
  const safe: Record<string, unknown> = {
    trace_id: typeof traceId === 'string' && TRACE_ID.test(traceId) ? traceId : '0'.repeat(32),
    span_id: typeof spanId === 'string' && SPAN_ID.test(spanId) ? spanId : '0'.repeat(16),
    start_timestamp: finiteNumber(value.start_timestamp) ?? 0,
    status,
    attributes: safeAttributes(value.attributes),
  };

  if (typeof parentSpanId === 'string' && SPAN_ID.test(parentSpanId)) safe.parent_span_id = parentSpanId;
  const endTimestamp = finiteNumber(value.timestamp) ?? finiteNumber(value.end_timestamp);
  if (endTimestamp !== undefined) safe.timestamp = endTimestamp;
  if (finiteNumber(value.end_timestamp) !== undefined) safe.end_timestamp = value.end_timestamp;
  if (typeof value.is_segment === 'boolean') safe.is_segment = value.is_segment;
  if (isRecord(value.data)) safe.data = safeAttributes(value.data);
  if (typeof value.op === 'string' && SAFE_SPAN_OPS.has(value.op)) safe.op = value.op;
  if (typeof value.description === 'string') safe.description = safeSpanName(value.description);
  if (typeof value.name === 'string') safe.name = safeSpanName(value.name);

  return safe as unknown as ReturnType<BeforeSendSpan>;
}

function scrubMetric(metric: Parameters<BeforeSendMetric>[0]): ReturnType<BeforeSendMetric> {
  const value = metric as unknown as Record<string, unknown>;
  const name = value.name;
  const type = value.type;
  if (
    typeof name !== 'string' ||
    !SAFE_METRIC_NAMES.has(name) ||
    !['counter', 'distribution'].includes(String(type))
  ) {
    return null;
  }

  const rawAttributes = isRecord(value.attributes) ? value.attributes : {};
  const metricValue = finiteNumber(value.value);
  if (metricValue === undefined) return null;
  const attributes: Record<string, string> = { app: 'docgrity-vscode' };
  if (typeof rawAttributes.operation === 'string' && SAFE_METRIC_OPERATIONS.has(rawAttributes.operation)) {
    attributes.operation = rawAttributes.operation;
  }
  if (typeof rawAttributes.status === 'string' && SAFE_METRIC_STATUSES.has(rawAttributes.status)) {
    attributes.status = rawAttributes.status;
  }

  const safe: Record<string, unknown> = {
    name,
    type,
    value: metricValue,
    attributes,
  };
  if (typeof value.trace_id === 'string' && TRACE_ID.test(value.trace_id)) safe.trace_id = value.trace_id;
  if (typeof value.span_id === 'string' && SPAN_ID.test(value.span_id)) safe.span_id = value.span_id;
  if (typeof value.unit === 'string' && value.unit === 'millisecond') safe.unit = value.unit;
  if (finiteNumber(value.timestamp) !== undefined) safe.timestamp = value.timestamp;
  return safe as unknown as ReturnType<BeforeSendMetric>;
}

function scrubTraceContext(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const traceId = value.trace_id;
  const spanId = value.span_id;
  if (
    typeof traceId !== 'string' ||
    !TRACE_ID.test(traceId) ||
    typeof spanId !== 'string' ||
    !SPAN_ID.test(spanId)
  ) {
    return undefined;
  }

  const trace: Record<string, unknown> = { trace_id: traceId, span_id: spanId };
  const parentSpanId = value.parent_span_id;
  if (typeof parentSpanId === 'string' && SPAN_ID.test(parentSpanId)) trace.parent_span_id = parentSpanId;
  if (typeof value.op === 'string' && SAFE_SPAN_OPS.has(value.op)) trace.op = value.op;
  const status = safeStatus(value.status);
  if (status) trace.status = status;
  if (isRecord(value.data)) trace.data = safeAttributes(value.data);
  return trace;
}

function scrubTransaction(event: Parameters<BeforeSendTransaction>[0]): ReturnType<BeforeSendTransaction> {
  if (!isTelemetryActive()) return null;
  if (typeof event.transaction !== 'string' || !SAFE_TRANSACTION_NAMES.has(event.transaction)) return null;
  const trace = scrubTraceContext(event.contexts?.trace);
  if (!trace) return null;

  // Keep only structural trace fields and explicitly allowlisted metadata.
  // The SDK event can otherwise contain request, user, exception, breadcrumb,
  // source-code, or arbitrary context data from the shared Node process.
  return {
    event_id: typeof event.event_id === 'string' && /^[0-9a-f]{32}$/.test(event.event_id)
      ? event.event_id
      : undefined,
    timestamp: finiteNumber(event.timestamp),
    start_timestamp: finiteNumber(event.start_timestamp),
    type: 'transaction',
    platform: 'node',
    release: telemetryRelease,
    environment: 'vscode-extension',
    transaction: safeSpanName(event.transaction),
    transaction_info: { source: 'custom' },
    contexts: { trace } as typeof event.contexts,
    spans: (event.spans ?? [])
      .filter((child) => child.description === 'Docgrity language model request' && child.op === 'gen_ai.chat')
      .map((child) => scrubSpan(child as Parameters<BeforeSendSpan>[0])),
  };
}

function disableOwnedClient(): void {
  telemetryEnabled = false;
  if (ownedClient && Sentry.getClient() === ownedClient) {
    ownedClient.getOptions().enabled = false;
  }
}

function hostAlreadyOwnsOpenTelemetry(): boolean {
  // The OpenTelemetry API has no public "is registered" query. Its global
  // proxy provider is the documented pre-registration state; do not replace
  // a provider another extension has installed in the shared Extension Host.
  return openTelemetryTrace.getTracerProvider().constructor.name !== 'ProxyTracerProvider';
}

function refreshTelemetryState(): void {
  const config = vscode.workspace.getConfiguration('docgrity');
  const consent = config.get<boolean>('telemetry.enabled', false);
  const dsn = config.get<string>('telemetry.sentryDsn', '').trim();
  const allowed = consent && vscode.env.isTelemetryEnabled && dsn.length > 0;

  if (!allowed) {
    disableOwnedClient();
    return;
  }

  if (ownedClient) {
    if (Sentry.getClient() !== ownedClient) {
      telemetryEnabled = false;
      log.warn('Sentry tracing paused because another extension replaced the shared Sentry client.');
      return;
    }
    if (dsn !== ownedDsn) {
      disableOwnedClient();
      log.info('Sentry DSN changed; reload the Extension Host to apply the new destination.');
      return;
    }
    ownedClient.getOptions().enabled = true;
    telemetryEnabled = true;
    return;
  }

  // VS Code extensions share a Node process. Do not initialize over another
  // extension's Sentry client or alter its transport/configuration.
  if (Sentry.getClient()) {
    telemetryEnabled = false;
    log.warn('Sentry tracing is unavailable because another extension already initialized Sentry.');
    return;
  }

  if (hostAlreadyOwnsOpenTelemetry()) {
    telemetryEnabled = false;
    log.warn('Sentry tracing is unavailable because another extension already owns the OpenTelemetry provider.');
    return;
  }

  try {
    const version = vscode.extensions.getExtension('ujjavala.docgrity')?.packageJSON.version;
    telemetryRelease =
      typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
        ? `docgrity@${version}`
        : 'docgrity';
    const client = Sentry.initWithoutDefaultIntegrations({
      dsn,
      release: telemetryRelease,
      environment: 'vscode-extension',
      enabled: true,
      defaultIntegrations: false,
      integrations: [],
      tracesSampleRate: 1,
      tracesSampler: ({ name }) => (SAFE_TRANSACTION_NAMES.has(name) ? 1 : 0),
      traceLifecycle: 'static',
      tracePropagationTargets: [],
      propagateTraceparent: false,
      sendDefaultPii: false,
      sendClientReports: false,
      maxBreadcrumbs: 0,
      attachStacktrace: false,
      includeServerName: false,
      enableLogs: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: { request: false, response: false },
        httpBodies: [],
        queryParams: false,
        genAI: { inputs: false, outputs: false },
        stackFrameVariables: false,
        frameContextLines: 0,
      },
      beforeSend: () => null,
      beforeBreadcrumb: () => null,
      beforeSendMetric: scrubMetric,
      beforeSendSpan: scrubSpan,
      beforeSendTransaction: scrubTransaction,
    });

    if (!client || Sentry.getClient() !== client) {
      telemetryEnabled = false;
      log.warn('Sentry tracing could not claim an isolated client; telemetry remains disabled.');
      return;
    }

    ownedClient = client;
    ownedDsn = dsn;
    telemetryEnabled = true;
    log.info('Privacy-filtered Sentry tracing enabled by explicit user opt-in.');
  } catch {
    telemetryEnabled = false;
    log.warn('Sentry tracing could not be initialized; check the telemetry settings and DSN.');
  }
}

export function initTelemetry(context: vscode.ExtensionContext): void {
  const configurationSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration('docgrity.telemetry.enabled') ||
      event.affectsConfiguration('docgrity.telemetry.sentryDsn')
    ) {
      refreshTelemetryState();
    }
  });
  const telemetrySubscription = vscode.env.onDidChangeTelemetryEnabled(() => refreshTelemetryState());
  context.subscriptions.push(configurationSubscription, telemetrySubscription);
  refreshTelemetryState();
}

export function stopTelemetry(): void {
  disableOwnedClient();
}

function isTelemetryActive(): boolean {
  return (
    telemetryEnabled &&
    Boolean(ownedClient) &&
    Sentry.getClient() === ownedClient &&
    ownedClient?.getOptions().enabled !== false
  );
}

function recordOperationMetrics(operation: 'scan' | 'model_assessment', status: string, durationMs: number): void {
  if (!isTelemetryActive()) return;
  const safeStatus = SAFE_METRIC_STATUSES.has(status) ? status : 'error';
  const attributes = { app: 'docgrity-vscode', operation, status: safeStatus };
  try {
    Sentry.metrics.count('aobs.operations', 1, { attributes });
    Sentry.metrics.distribution('aobs.operation.duration', Math.max(0, durationMs), {
      unit: 'millisecond',
      attributes,
    });
  } catch {
    // Telemetry must not interrupt a document scan.
  }
}

export function recordAiRequestMetrics(status: 'success' | 'error' | 'cancelled', durationMs: number): void {
  if (!isTelemetryActive()) return;
  const safeStatus = SAFE_METRIC_STATUSES.has(status) ? status : 'error';
  const attributes = { app: 'docgrity-vscode', operation: 'model_assessment', status: safeStatus };
  try {
    Sentry.metrics.count('aobs.ai.requests', 1, { attributes });
    Sentry.metrics.distribution('aobs.ai.request.duration', Math.max(0, durationMs), {
      unit: 'millisecond',
      attributes,
    });
  } catch {
    // Telemetry must not interrupt a model request.
  }
}

export function withScanTrace<T extends ScanSummary>(
  engine: ScanEngine,
  callback: (span?: Span) => Promise<T>
): Promise<T> {
  if (!isTelemetryActive()) return callback(undefined);

  return Sentry.startSpan(
    {
      name: 'Docgrity scan',
      op: 'docgrity.scan',
      forceTransaction: true,
      parentSpan: null,
      attributes: { 'docgrity.scan.engine': engine, 'docgrity.scan.status': 'started' },
    },
    async (span) => {
      const started = performance.now();
      let metricStatus = 'error';
      try {
        const result = await callback(span);
        span.setAttributes({
          'docgrity.scan.document_count': result.docs,
          'docgrity.scan.pair_count': result.pairs,
          'docgrity.scan.finding_count': result.findings,
          'docgrity.scan.error_count': result.errors,
          'docgrity.scan.status': result.errors > 0 ? 'partial_failure' : 'success',
        });
        span.setStatus(result.errors > 0 ? { code: 2, message: 'internal_error' } : { code: 1 });
        metricStatus = result.errors > 0 ? 'partial_failure' : 'success';
        return result;
      } catch (error) {
        span.setAttribute('docgrity.scan.status', 'error');
        span.setStatus({ code: 2, message: 'internal_error' });
        throw error;
      } finally {
        recordOperationMetrics('scan', metricStatus, performance.now() - started);
      }
    }
  );
}

export function withModelSpan<T>(
  assessment: AssessmentKind,
  parentSpan: Span | undefined,
  callback: (span?: Span) => Promise<T>
): Promise<T> {
  if (!isTelemetryActive()) return callback(undefined);

  return Sentry.startSpan(
    {
      name: 'Docgrity language model request',
      op: 'gen_ai.chat',
      parentSpan: parentSpan ?? null,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'docgrity.assessment.type': assessment,
        'docgrity.model.request.status': 'started',
      },
    },
    async (span) => {
      try {
        const result = await callback(span);
        span.setAttribute('docgrity.model.request.status', 'success');
        span.setStatus({ code: 1 });
        return result;
      } catch (error) {
        span.setAttribute('docgrity.model.request.status', 'error');
        span.setStatus({ code: 2, message: 'internal_error' });
        throw error;
      }
    }
  );
}

export function recordLanguageModel(span: Span | undefined, model: vscode.LanguageModelChat): void {
  span?.setAttributes({
    'gen_ai.provider.name': safeIdentifier(model.vendor),
    'gen_ai.request.model': safeIdentifier(model.family),
  });
}

export function markModelRequestFailure(
  span: Span | undefined,
  stage: ModelFailureStage,
  cancelled = false
): void {
  if (!span) return;
  span.setAttributes({
    'docgrity.failure.stage': stage,
    'docgrity.model.request.status': cancelled ? 'cancelled' : 'error',
  });
  span.setStatus({ code: 2, message: cancelled ? 'cancelled' : 'internal_error' });
}