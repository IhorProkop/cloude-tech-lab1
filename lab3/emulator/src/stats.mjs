export class SendStats {
  generated = 0;
  completed = 0;
  accepted = 0;
  clientErrors = 0;
  serverErrors = 0;
  networkErrors = 0;
  unexpectedStatuses = 0;
  retries = 0;

  #startedAtMs = Date.now();
  #lastReportAtMs = this.#startedAtMs;
  #completedAtLastReport = 0;

  recordGenerated() {
    this.generated += 1;
  }

  recordRetry() {
    this.retries += 1;
  }

  recordOutcome(outcome) {
    this.completed += 1;
    if (outcome.kind === 'accepted') this.accepted += 1;
    else if (outcome.kind === 'client-error') this.clientErrors += 1;
    else if (outcome.kind === 'server-error') this.serverErrors += 1;
    else if (outcome.kind === 'network-error') this.networkErrors += 1;
    else this.unexpectedStatuses += 1;
  }

  formatReport(label, { inFlight, queued }) {
    const nowMs = Date.now();
    const windowSeconds = Math.max((nowMs - this.#lastReportAtMs) / 1000, 0.001);
    const totalSeconds = Math.max((nowMs - this.#startedAtMs) / 1000, 0.001);
    const windowRate = (this.completed - this.#completedAtLastReport) / windowSeconds;
    const averageRate = this.completed / totalSeconds;
    this.#lastReportAtMs = nowMs;
    this.#completedAtLastReport = this.completed;
    return [
      `[${new Date(nowMs).toISOString()}] ${label}`,
      `elapsed=${totalSeconds.toFixed(1)}s`,
      `generated=${this.generated}`,
      `sent=${this.completed}`,
      `accepted=${this.accepted}`,
      `errors_4xx=${this.clientErrors}`,
      `errors_5xx=${this.serverErrors}`,
      `errors_network=${this.networkErrors}`,
      `unexpected_status=${this.unexpectedStatuses}`,
      `retries=${this.retries}`,
      `in_flight=${inFlight}`,
      `queued=${queued}`,
      `rate=${windowRate.toFixed(1)}/s`,
      `avg_rate=${averageRate.toFixed(1)}/s`,
    ].join(' ');
  }
}
