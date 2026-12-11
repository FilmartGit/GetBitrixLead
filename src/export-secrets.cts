export type RedactText = (value: string) => string;

const hidden = '[скрыто]';
const slash = String.raw`(?:/|\\/|%(?:25)*2f|\\u002f|&sol;|&#0*47;|&#x0*2f;)`;
const path = new RegExp(
  '(' + slash + 'rest' + slash + String.raw`\d+` + slash + ')' +
  String.raw`(?:[\w-]|%(?:25)*[\da-f]{2}|\\u00[\da-f]{2}|&#(?:\d+|x[\da-f]+);)+`, 'gi',
);

export function redactWebhookPaths(value: string) {
  return value.replace(path, '$1' + hidden);
}

export function webhookRedactor(webhook: URL): RedactText {
  const token = webhook.pathname.split('/')[3];
  if (!token || !/^[\w-]+$/.test(token)) return redactWebhookPaths;

  // Match encoded characters too, without changing the representation of unrelated text.
  const encoded = new RegExp(Array.from(token, (character) => {
    const code = character.charCodeAt(0);
    const hex = code.toString(16).replace(/[a-f]/g, (digit) => '[' + digit + digit.toUpperCase() + ']');
    return '(?:' + character + '|%(?:25)*' + hex + '|\\\\u00' + hex + '|&#(?:0*' + code + '|[xX]0*' + hex + ');)';
  }).join(''), 'g');
  return (value) => {
    const text = redactWebhookPaths(value);
    return /[%\\&]/.test(text) ? text.replace(encoded, hidden) : text.replaceAll(token, hidden);
  };
}

export function redactResponse(value: unknown, redact: RedactText): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((part) => redactResponse(part, redact));
  if (!value || typeof value !== 'object') return value;
  // IPC response field names define the protocol. Sanitize dynamic dictionary keys upstream.
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, redactResponse(part, redact)]));
}
