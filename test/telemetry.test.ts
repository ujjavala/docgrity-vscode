import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const settings: Record<string, unknown> = {};
  const state: {
    client: any;
    clientOptions: Record<string, any>;
    configurationListener: ((event: { affectsConfiguration: (key: string) => boolean }) => void) | undefined;
    telemetryListener: ((enabled: boolean) => void) | undefined;
    startSpanCalls: any[];
    models: any[];
    docs: any[];
    pairs: any[];
    otelProviderName: string;
  } = {
    client: undefined,
    clientOptions: {},
    configurationListener: undefined,
    telemetryListener: undefined,
    startSpanCalls: [],
    models: [],
    docs: [],
    pairs: [],
    otelProviderName: 'ProxyTracerProvider',
  };

  const span = {
    setAttribute: vi.fn(),
    setAttributes: vi.fn(),
    setStatus: vi.fn(),
  };
  const client = { getOptions: () => state.clientOptions };
  const initSentry = vi.fn((options: Record<string, any>) => {
    state.clientOptions = { ...options };
    state.client = client;
    return client;
  });
  const getClient = vi.fn(() => state.client);
  const startSpan = vi.fn(async (options: any, callback: (span: typeof span) => unknown) => {
    state.startSpanCalls.push(options);
    return callback(span);
  });
  const metricsCount = vi.fn();
  const metricsDistribution = vi.fn();

  return {
    settings,
    state,
    span,
    client,
    initSentry,
    getClient,
    startSpan,
    metricsCount,
    metricsDistribution,
    telemetryEnabled: true,
  };
});

vi.mock('@sentry/node', () => ({
  initWithoutDefaultIntegrations: harness.initSentry,
  getClient: harness.getClient,
  startSpan: harness.startSpan,
  metrics: {
    count: harness.metricsCount,
    distribution: harness.metricsDistribution,
  },
}));

vi.mock('@opentelemetry/api', () => ({
  trace: {
    getTracerProvider: () => ({ constructor: { name: harness.state.otelProviderName } }),
  },
}));

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: (key: string, fallback: unknown) =>
        Object.prototype.hasOwnProperty.call(harness.settings, key) ? harness.settings[key] : fallback,
    })),
    onDidChangeConfiguration: vi.fn((listener: typeof harness.state.configurationListener) => {
      harness.state.configurationListener = listener ?? undefined;
      return { dispose: vi.fn() };
    }),
  },
  env: {
    get isTelemetryEnabled() {
      return harness.telemetryEnabled;
    },
    onDidChangeTelemetryEnabled: vi.fn((listener: typeof harness.state.telemetryListener) => {
      harness.state.telemetryListener = listener ?? undefined;
      return { dispose: vi.fn() };
    }),
  },
  extensions: {
    getExtension: vi.fn(() => ({ packageJSON: { version: '0.1.4' } })),
  },
  lm: {
    selectChatModels: vi.fn(async () => harness.state.models),
  },
  LanguageModelChatMessage: {
    Assistant: (content: string) => ({ role: 'assistant', content }),
    User: (content: string) => ({ role: 'user', content }),
  },
  window: {
    showInformationMessage: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/scanner/corpus', () => ({
  collectCorpus: vi.fn(async () => harness.state.docs),
}));

vi.mock('../src/scanner/candidates', () => ({
  selectCandidatePairs: vi.fn(() => harness.state.pairs),
}));

vi.mock('../src/github/owners', () => ({
  potentialOwner: vi.fn(async () => undefined),
}));

vi.mock('../src/log', () => ({
  log: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function setOptIn(enabled = true): void {
  harness.settings['telemetry.enabled'] = enabled;
  harness.settings['telemetry.sentryDsn'] = 'https://public@example.ingest.sentry.io/123';
  harness.telemetryEnabled = true;
}

function resetHarness(): void {
  harness.state.client = undefined;
  harness.state.clientOptions = {};
  harness.state.configurationListener = undefined;
  harness.state.telemetryListener = undefined;
  harness.state.startSpanCalls.length = 0;
  harness.state.models = [];
  harness.state.docs = [];
  harness.state.pairs = [];
  harness.state.otelProviderName = 'ProxyTracerProvider';
  harness.telemetryEnabled = true;
  for (const key of Object.keys(harness.settings)) delete harness.settings[key];
  harness.initSentry.mockClear();
  harness.getClient.mockClear();
  harness.startSpan.mockClear();
  harness.metricsCount.mockClear();
  harness.metricsDistribution.mockClear();
  harness.span.setAttribute.mockClear();
  harness.span.setAttributes.mockClear();
  harness.span.setStatus.mockClear();
}

describe('Sentry telemetry consent and privacy', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    resetHarness();
  });

  it('does not initialize or create spans without explicit opt-in and a DSN', async () => {
    const { initTelemetry, withScanTrace } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);

    expect(harness.initSentry).not.toHaveBeenCalled();
    await withScanTrace('ai', async () => ({ findings: 0, docs: 0, pairs: 0, errors: 0 }));
    expect(harness.startSpan).not.toHaveBeenCalled();
  });

  it('requires VS Code telemetry to be enabled and re-checks when that setting changes', async () => {
    setOptIn();
    harness.telemetryEnabled = false;
    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);
    expect(harness.initSentry).not.toHaveBeenCalled();

    harness.telemetryEnabled = true;
    harness.state.telemetryListener?.(true);
    expect(harness.initSentry).toHaveBeenCalledOnce();
  });

  it('does not replace an OpenTelemetry provider already owned by another extension', async () => {
    setOptIn();
    harness.state.otelProviderName = 'ExistingTracerProvider';
    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);

    expect(harness.initSentry).not.toHaveBeenCalled();
  });

  it('initializes only minimal integrations and disables new events immediately on opt-out', async () => {
    setOptIn();
    const { initTelemetry, withScanTrace } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);

    const options = harness.initSentry.mock.calls[0][0];
    expect(options.defaultIntegrations).toBe(false);
    expect(options.integrations).toEqual([]);
    expect(options.skipOpenTelemetrySetup).toBeUndefined();
    expect(options.tracePropagationTargets).toEqual([]);
    expect(options.propagateTraceparent).toBe(false);
    expect(options.maxBreadcrumbs).toBe(0);
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      queryParams: false,
      genAI: { inputs: false, outputs: false },
      stackFrameVariables: false,
      frameContextLines: 0,
    });
    expect(options.beforeSendMetric).toBeTypeOf('function');

    harness.telemetryEnabled = false;
    harness.state.telemetryListener?.(false);
    expect(harness.state.clientOptions.enabled).toBe(false);
    await withScanTrace('ai', async () => ({ findings: 0, docs: 0, pairs: 0, errors: 0 }));
    expect(harness.startSpan).not.toHaveBeenCalled();
  });

  it('rebuilds transactions and spans from an allowlist, dropping content, paths, IDs and token counts', async () => {
    setOptIn();
    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);
    const options = harness.initSentry.mock.calls[0][0];

    const span = options.beforeSendSpan({
      trace_id: 'a'.repeat(32),
      span_id: 'b'.repeat(16),
      parent_span_id: 'c'.repeat(16),
      start_timestamp: 1,
      end_timestamp: 2,
      status: 'ok',
      name: 'PRIVATE_PROMPT_AND_PATH',
      description: 'PRIVATE_DOCUMENT_TEXT',
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'copilot',
        'gen_ai.request.model': 'gpt-4o',
        'gen_ai.usage.input_tokens': 123,
        'gen_ai.input.messages': 'PRIVATE_PROMPT_AND_PATH',
        'docgrity.assessment.type': 'pair',
        'docgrity.scan.document_count': 2,
        'document.path': '/private/workspace/secret.md',
      },
    });
    expect(span.name).toBe('Docgrity operation');
    expect(span.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'copilot',
      'gen_ai.request.model': 'gpt-4o',
      'docgrity.assessment.type': 'pair',
    });
    expect(JSON.stringify(span)).not.toContain('PRIVATE_PROMPT_AND_PATH');
    expect(JSON.stringify(span)).not.toContain('PRIVATE_DOCUMENT_TEXT');
    expect(JSON.stringify(span)).not.toContain('/private/workspace');
    expect(JSON.stringify(span)).not.toContain('gen_ai.usage.input_tokens');

    const transaction = options.beforeSendTransaction(
      {
        event_id: 'd'.repeat(32),
        timestamp: 2,
        start_timestamp: 1,
        type: 'transaction',
        transaction: 'Docgrity scan',
        contexts: {
          trace: {
            trace_id: 'a'.repeat(32),
            span_id: 'b'.repeat(16),
            op: 'docgrity.scan',
            data: {
              'docgrity.scan.document_count': 2,
              'private.workspace.path': '/private/workspace/secret.md',
            },
          },
          private_context: { content: 'PRIVATE_DOCUMENT_TEXT' },
        },
        request: { url: 'file:///private/workspace/secret.md' },
        user: { id: 'PRIVATE_USER_ID' },
        breadcrumbs: [{ message: 'PRIVATE_PROMPT_AND_PATH' }],
        spans: [
          {
            trace_id: 'a'.repeat(32),
            span_id: 'c'.repeat(16),
            parent_span_id: 'b'.repeat(16),
            start_timestamp: 1,
            timestamp: 2,
            status: 'ok',
            description: 'PRIVATE_DOCUMENT_TEXT',
            data: { 'gen_ai.usage.output_tokens': 456 },
          },
        ],
      },
      {}
    );

    expect(transaction?.transaction).toBe('Docgrity scan');
    expect(transaction?.contexts).toEqual({
      trace: {
        trace_id: 'a'.repeat(32),
        span_id: 'b'.repeat(16),
        op: 'docgrity.scan',
        data: { 'docgrity.scan.document_count': 2 },
      },
    });
    expect(transaction).not.toHaveProperty('request');
    expect(transaction).not.toHaveProperty('user');
    expect(transaction).not.toHaveProperty('breadcrumbs');
    expect(JSON.stringify(transaction)).not.toContain('PRIVATE_DOCUMENT_TEXT');
    expect(JSON.stringify(transaction)).not.toContain('PRIVATE_PROMPT_AND_PATH');
    expect(JSON.stringify(transaction)).not.toContain('PRIVATE_USER_ID');
    expect(JSON.stringify(transaction)).not.toContain('/private/workspace');
    expect(JSON.stringify(transaction)).not.toContain('gen_ai.usage.output_tokens');
    expect(options.beforeSend({ message: 'PRIVATE_EXCEPTION' }, {})).toBeNull();
    expect(options.beforeSendMetric({
      name: 'aobs.ai.requests',
      type: 'counter',
      value: 1,
      attributes: {
        app: 'attacker-controlled',
        operation: 'model_assessment',
        status: 'success',
        'user.id': 'PRIVATE_USER_ID',
      },
    })).toMatchObject({
      name: 'aobs.ai.requests',
      attributes: { app: 'docgrity-vscode', operation: 'model_assessment', status: 'success' },
    });
    expect(JSON.stringify(options.beforeSendMetric({
      name: 'aobs.ai.requests',
      type: 'counter',
      value: 1,
      attributes: { app: 'docgrity-vscode', 'user.id': 'PRIVATE_USER_ID' },
    }))).not.toContain('PRIVATE_USER_ID');
    expect(options.beforeSendMetric({
      name: 'unapproved.metric',
      type: 'counter',
      value: 1,
      attributes: {},
    })).toBeNull();
  });

  it('records a model call as a child gen_ai.chat span without prompts, outputs, IDs, or token estimates', async () => {
    setOptIn();
    const chunks = async function* () {
      yield '{"ok":true}';
    };
    const model = {
      id: 'PRIVATE_OPAQUE_MODEL_ID',
      vendor: 'copilot',
      family: 'gpt-4o',
      sendRequest: vi.fn(async () => ({ text: chunks() })),
    };
    harness.state.models = [model];

    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);
    const { completeJson } = await import('../src/agents/assess');
    const parentSpan = { name: 'parent' } as any;
    const result = await completeJson({
      system: 'PRIVATE_SYSTEM_PROMPT',
      prompt: 'PRIVATE_DOCUMENT_AND_PATH',
      validate: (raw) => raw,
      token: { isCancellationRequested: false } as any,
      assessment: 'pair',
      parentSpan,
    });

    expect(result.output).toEqual({ ok: true });
    expect(harness.startSpan).toHaveBeenCalledOnce();
    const [spanOptions] = harness.state.startSpanCalls;
    expect(spanOptions).toMatchObject({
      name: 'Docgrity language model request',
      op: 'gen_ai.chat',
      parentSpan,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'docgrity.assessment.type': 'pair',
      },
    });
    expect(JSON.stringify(spanOptions)).not.toContain('PRIVATE_SYSTEM_PROMPT');
    expect(JSON.stringify(spanOptions)).not.toContain('PRIVATE_DOCUMENT_AND_PATH');
    expect(JSON.stringify(spanOptions)).not.toContain('PRIVATE_OPAQUE_MODEL_ID');
    expect(JSON.stringify(spanOptions)).not.toContain('token');
    expect(harness.span.setAttributes).toHaveBeenCalledWith({
      'gen_ai.provider.name': 'copilot',
      'gen_ai.request.model': 'gpt-4o',
    });
    expect(model.sendRequest).toHaveBeenCalledOnce();
    expect(harness.metricsCount).toHaveBeenCalledWith('aobs.ai.requests', 1, {
      attributes: { app: 'docgrity-vscode', operation: 'model_assessment', status: 'success' },
    });
    expect(harness.metricsDistribution).toHaveBeenCalledWith(
      'aobs.ai.request.duration',
      expect.any(Number),
      expect.objectContaining({ unit: 'millisecond' })
    );
  });

  it('marks a failed model request with a fixed stage and no raw exception data', async () => {
    setOptIn();
    const model = {
      id: 'PRIVATE_OPAQUE_MODEL_ID',
      vendor: 'copilot',
      family: 'gpt-4o',
      sendRequest: vi.fn(async () => {
        throw new Error('PRIVATE_DOCUMENT_AND_PROVIDER_RESPONSE');
      }),
    };
    harness.state.models = [model];

    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);
    const { completeJson } = await import('../src/agents/assess');
    await expect(
      completeJson({
        system: 'private',
        prompt: 'private',
        validate: (raw) => raw,
        token: { isCancellationRequested: false } as any,
        assessment: 'pair',
      })
    ).rejects.toThrow('PRIVATE_DOCUMENT_AND_PROVIDER_RESPONSE');

    expect(harness.span.setAttributes).toHaveBeenCalledWith({
      'docgrity.failure.stage': 'send_request',
      'docgrity.model.request.status': 'error',
    });
    expect(harness.span.setStatus).toHaveBeenCalledWith({ code: 2, message: 'internal_error' });
    expect(harness.initSentry.mock.calls[0][0].beforeSend).toBeTypeOf('function');
    expect(harness.metricsCount).toHaveBeenCalledWith('aobs.ai.requests', 1, {
      attributes: { app: 'docgrity-vscode', operation: 'model_assessment', status: 'error' },
    });
  });

  it('keeps no-agent scans deterministic and emits no GenAI span', async () => {
    setOptIn();
    harness.settings.engine = 'no-agent';
    harness.settings['checks.duplicates'] = true;
    harness.settings['checks.contradictions'] = true;
    harness.settings['checks.openQuestions'] = true;
    harness.settings.maxPairs = 5;
    harness.settings['thresholds.duplicate'] = 0.75;
    harness.settings['thresholds.contradiction'] = 0.7;
    harness.settings['thresholds.openQuestion'] = 0.6;
    const docA = {
      uri: { fsPath: '/private/workspace/secret-a.md' },
      relPath: 'secret-a.md',
      text: 'Release checklist: TODO confirm who owns the final review before deployment.',
      hash: 'private-hash-a',
    };
    const docB = {
      uri: { fsPath: '/private/workspace/secret-b.md' },
      relPath: 'secret-b.md',
      text: 'The service should be reviewed before its scheduled release.',
      hash: 'private-hash-b',
    };
    harness.state.docs = [docA, docB];
    harness.state.pairs = [{ a: docA, b: docB, similarity: 0.1 }];

    const { initTelemetry } = await import('../src/telemetry');
    initTelemetry({ subscriptions: [] } as any);
    const { runScan } = await import('../src/scanner/scan');
    const store = { replaceAll: vi.fn(async () => undefined) } as any;
    const result = await runScan(
      store,
      { report: vi.fn() } as any,
      { isCancellationRequested: false } as any
    );

    expect(result).toMatchObject({ findings: 1, docs: 2, pairs: 1, errors: 0 });
    expect(store.replaceAll).toHaveBeenCalledOnce();
    expect(harness.state.startSpanCalls).toHaveLength(1);
    expect(harness.state.startSpanCalls[0]).toMatchObject({
      op: 'docgrity.scan',
      attributes: { 'docgrity.scan.engine': 'no-agent' },
    });
    expect(harness.state.startSpanCalls.some((span) => span.op === 'gen_ai.chat')).toBe(false);
    expect(harness.metricsCount).toHaveBeenCalledWith('aobs.operations', 1, {
      attributes: { app: 'docgrity-vscode', operation: 'scan', status: 'success' },
    });
    expect(harness.metricsCount).not.toHaveBeenCalledWith(
      'aobs.ai.requests',
      1,
      expect.anything()
    );
    expect(JSON.stringify(harness.state.startSpanCalls)).not.toContain('secret-a.md');
    expect(JSON.stringify(harness.state.startSpanCalls)).not.toContain('/private/workspace');
    expect(JSON.stringify(harness.state.startSpanCalls)).not.toContain('TODO');
  });
});