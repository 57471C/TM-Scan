import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// Vite 6 resolves Svelte style ids without the inline query. Dev SSR then
// loads an empty CSS module and the page fails with "css is not a function".
function keepSvelteInlineStyleQuery() {
  return {
    name: 'keep-svelte-inline-style-query',
    enforce: 'pre',
    async resolveId(id, importer, options) {
      if (!/[?&]inline(?:&|$)/.test(id) || !id.includes('type=style')) return null;
      const plain = id.replace(/([?&])inline&/, '$1').replace(/[?&]inline$/, '');
      const resolved = await this.resolve(plain, importer, { ...options, skipSelf: true });
      if (!resolved || /[?&]inline(?:&|$)/.test(resolved.id)) return resolved?.id ?? null;
      // Keep lang.css at the end so Vite still treats the id as CSS.
      const query = resolved.id.indexOf('?');
      if (query === -1) return `${resolved.id}?inline`;
      return `${resolved.id.slice(0, query)}?inline&${resolved.id.slice(query + 1)}`;
    }
  };
}

export default defineConfig({
  plugins: [keepSvelteInlineStyleQuery(), sveltekit()],
  // Vite's SSR runner turns pg's CommonJS entry into an ESM module and then
  // `require` is missing. Node can load the package itself.
  ssr: {
    external: ['pg']
  },
  resolve: {
    // vite-plugin-svelte sets resolve.conditions to ['svelte']. Vite 6
    // replaces the default client conditions with that list, so `browser`
    // is dropped and `svelte` resolves to its SSR entry. Kit then treats
    // Svelte 4 as Svelte 5 and throws `$state is not defined`, which stops
    // hydration. These are Vite's client defaults; the plugin appends `svelte`.
    conditions: ['browser', 'module', 'development|production']
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist']
  },
  server: {
    host: true,
    allowedHosts: ['marker', 'localhost']
  }
});
