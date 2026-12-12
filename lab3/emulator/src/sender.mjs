import { setTimeout as delay } from 'node:timers/promises';

const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 200;
const REQUEST_TIMEOUT_MS = 10000;
const ERROR_LOG_LINES_PER_KIND = 5;

function classifyStatus(status) {
  if (status === 202) return 'accepted';
  if (status >= 400 && status < 500) return 'client-error';
  if (status >= 500) return 'server-error';
  return 'unexpected-status';
}

function isRetryable(outcome) {
  return outcome.kind === 'server-error' || outcome.kind === 'network-error';
}

export class IngestSender {
  #url;
  #apiKey;
  #maxInFlight;
  #stats;
  #waiting = [];
  #inFlight = 0;
  #idleWaiters = [];
  #loggedErrorsByKind = new Map();

  constructor({ url, apiKey, maxInFlight, stats }) {
    this.#url = url;
    this.#apiKey = apiKey;
    this.#maxInFlight = maxInFlight;
    this.#stats = stats;
  }

  get inFlight() {
    return this.#inFlight;
  }

  get queued() {
    return this.#waiting.length;
  }

  submit(measurement) {
    this.#stats.recordGenerated();
    this.#waiting.push(JSON.stringify(measurement));
    this.#startWaitingRequests();
  }

  async drain(timeoutMs) {
    if (this.#inFlight === 0 && this.#waiting.length === 0) return true;
    const idle = new Promise((resolve) => this.#idleWaiters.push(resolve));
    const timedOut = delay(timeoutMs).then(() => false);
    return Promise.race([idle.then(() => true), timedOut]);
  }

  #startWaitingRequests() {
    while (this.#inFlight < this.#maxInFlight && this.#waiting.length > 0) {
      const body = this.#waiting.shift();
      this.#inFlight += 1;
      this.#deliverWithRetries(body)
        .then((outcome) => this.#stats.recordOutcome(outcome))
        .finally(() => {
          this.#inFlight -= 1;
          this.#startWaitingRequests();
          this.#notifyIfIdle();
        });
    }
  }

  #notifyIfIdle() {
    if (this.#inFlight !== 0 || this.#waiting.length !== 0) return;
    const waiters = this.#idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  async #deliverWithRetries(body) {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await this.#postOnce(body);
      if (outcome.kind !== 'accepted') this.#logError(outcome, attempt);
      if (!isRetryable(outcome) || attempt >= MAX_RETRIES) return outcome;
      this.#stats.recordRetry();
      await delay(RETRY_BASE_DELAY_MS * 2 ** attempt);
    }
  }

  async #postOnce(body) {
    try {
      const response = await fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.#apiKey },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const responseText = await response.text();
      return { kind: classifyStatus(response.status), status: response.status, detail: responseText };
    } catch (error) {
      const cause = error.cause?.code ?? error.cause?.message ?? '';
      return { kind: 'network-error', status: 0, detail: `${error.name}: ${error.message} ${cause}`.trim() };
    }
  }

  #logError(outcome, attempt) {
    const logged = this.#loggedErrorsByKind.get(outcome.kind) ?? 0;
    if (logged >= ERROR_LOG_LINES_PER_KIND) return;
    this.#loggedErrorsByKind.set(outcome.kind, logged + 1);
    const suffix = logged + 1 === ERROR_LOG_LINES_PER_KIND ? ' (further errors of this kind are only counted)' : '';
    console.error(
      `[${new Date().toISOString()}] ${outcome.kind} status=${outcome.status} attempt=${attempt + 1} detail=${outcome.detail.slice(0, 300)}${suffix}`,
    );
  }
}
