import { createHmac, timingSafeEqual } from 'node:crypto';

const checkoutOrigins = new Set(['https://checkout.paystack.com', 'https://checkout.paystack.co']);
const signaturePattern = /^[0-9a-f]{128}$/;

function headerValue(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name);
  return headers?.[name];
}

function signatureMatches(expected, signature) {
  return typeof signature === 'string' && signaturePattern.test(signature)
    && timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

function validCheckoutUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return checkoutOrigins.has(url.origin) && !url.username && !url.password
      && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function authenticate(rawBody, headers, key, webhookSecret) {
  if (!Buffer.isBuffer(rawBody)) return false;

  const modern = headerValue(headers, 'paystack-signature');
  if (modern !== null && modern !== undefined) {
    if (!webhookSecret || typeof modern !== 'string') return false;

    const fields = modern.split(',').map(field => field.trim());
    const timestamps = fields.filter(field => field.startsWith('t='));
    if (timestamps.length !== 1) return false;
    const timestamp = timestamps[0].slice(2);
    if (!/^\d{1,11}$/.test(timestamp)
      || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) {
      return false;
    }

    const expected = createHmac('sha512', webhookSecret)
      .update(timestamp + '.')
      .update(rawBody)
      .digest();

    return fields.some(field => {
      const match = /^v1=whk_[A-Za-z0-9_-]+:([0-9a-f]{128})$/.exec(field);
      return match && signatureMatches(expected, match[1]);
    });
  }

  // Enabling a separate signing secret also disables acceptance of legacy events.
  if (!key || webhookSecret) return false;
  const legacy = headerValue(headers, 'x-paystack-signature');
  return signatureMatches(createHmac('sha512', key).update(rawBody).digest(), legacy);
}

export function makePaystack({
  key,
  baseUrl = 'https://api.paystack.co',
  webhookSecret,
  fetcher = fetch,
} = {}) {
  const apiBase = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(apiBase.hostname);
  if (apiBase.username || apiBase.password
    || (apiBase.protocol !== 'https:' && !(loopback && apiBase.protocol === 'http:'))) {
    throw new Error('Invalid Paystack API base URL.');
  }

  async function request(path, method, payload) {
    if (!key) throw new Error('Paystack checkout is unavailable.');
    let response;
    try {
      response = await fetcher(new URL(path, apiBase), {
        method,
        headers: {
          authorization: 'Bearer ' + key,
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
    } catch {
      throw new Error('Paystack did not respond. Please try again.');
    }
    if (!response.ok) {
      throw new Error('Paystack rejected the request (HTTP ' + response.status + ').');
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('Paystack returned an invalid response.');
    }
    if (result?.status !== true || !result.data || typeof result.data !== 'object'
      || Array.isArray(result.data)) {
      throw new Error('Paystack could not complete the request.');
    }
    return result.data;
  }

  return {
    async initialize({ email, amount, currency, reference, callbackUrl, metadata, channels }) {
      if (!Number.isSafeInteger(amount) || amount < 1 || !reference) {
        throw new Error('The checkout amount or reference is invalid.');
      }
      const data = await request('/transaction/initialize', 'POST', {
        email,
        amount,
        currency,
        reference,
        callback_url: callbackUrl,
        ...(channels ? { channels } : {}),
        ...(metadata === undefined ? {} : { metadata: JSON.stringify(metadata) }),
      });
      if (data.reference !== reference || !validCheckoutUrl(data.authorization_url)) {
        throw new Error('Paystack returned an invalid checkout session.');
      }
      return data;
    },

    async verify(reference) {
      if (typeof reference !== 'string' || !reference) {
        throw new Error('The payment reference is invalid.');
      }
      const data = await request('/transaction/verify/' + encodeURIComponent(reference), 'GET');
      if (data.reference !== reference) {
        throw new Error('Paystack returned an invalid payment reference.');
      }
      return data;
    },

    async chargeAuthorization({ email, amount, currency, reference, authorizationCode, metadata }) {
      if (!Number.isSafeInteger(amount) || amount < 1 || typeof reference !== 'string' || !reference
        || typeof authorizationCode !== 'string' || !authorizationCode) {
        throw new Error('The recurring payment details are invalid.');
      }
      const data = await request('/transaction/charge_authorization', 'POST', {
        email,
        amount: String(amount),
        currency,
        reference,
        authorization_code: authorizationCode,
        ...(metadata === undefined ? {} : { metadata: JSON.stringify(metadata) }),
      });
      if (data.reference !== reference) {
        throw new Error('Paystack returned an invalid payment reference.');
      }
      return data;
    },

    async refund(reference) {
      if (typeof reference !== 'string' || !reference) {
        throw new Error('The payment reference is invalid.');
      }
      return request('/refund', 'POST', { transaction: reference });
    },

    authenticateWebhook(rawBody, headers) {
      return authenticate(rawBody, headers, key, webhookSecret);
    },
  };
}

