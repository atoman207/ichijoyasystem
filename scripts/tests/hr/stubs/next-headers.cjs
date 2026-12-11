// テスト用の next/headers (Cookie と見出しは globalThis.__testCookies・__testHeaders)
const jar = () => (globalThis.__testCookies ??= new Map());
module.exports = {
  cookies: async () => ({
    get: (name) => (jar().has(name) ? { name, value: jar().get(name) } : undefined),
    set: (name, value) => {
      jar().set(name, value);
    },
    delete: (name) => {
      jar().delete(name);
    },
  }),
  headers: async () => new Headers(globalThis.__testHeaders ?? {}),
};
