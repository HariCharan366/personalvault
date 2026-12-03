import '@testing-library/jest-dom/vitest';

// Ensure crypto is polyfilled/available in test environment if needed
if (!globalThis.crypto) {
  // @ts-ignore
  const { webcrypto } = await import('node:crypto');
  // @ts-ignore
  globalThis.crypto = webcrypto;
}

// Polyfill window.matchMedia if needed
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// Keep unit tests fast and hermetic so they do not depend on live Supabase network latency
if (typeof globalThis.fetch === 'function') {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('.supabase.co') || url.includes('ipapi.co')) {
      throw new TypeError('Failed to fetch: offline test sandbox');
    }
    return realFetch(input, init);
  };
}

