// jsdom ships no types and @types/jsdom is not a dependency; the sidecar only needs the constructor and `window`.
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: Record<string, unknown>);
    readonly window: unknown;
  }
}
