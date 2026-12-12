export function jsonResponse(statusCode, body, headers = {}) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

export function badRequest(message, details) {
  return jsonResponse(400, details === undefined ? { message } : { message, details });
}
