// fetch as a browser enforces it: called as a method of any object other than the global one it
// throws "Illegal invocation". Node's fetch does not check this, so the tests use this one.

export function browserFetch(this: unknown, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
  return fetch(input, init);
}
