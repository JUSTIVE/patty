# @justive/patty-unplugin

Compile ts-pattern match() into plain branching code at build time (Vite, Rollup, Rolldown, esbuild, webpack, Rspack).

```sh
npm i -D @justive/patty-unplugin
npm i @justive/patty-runtime ts-pattern
```

```ts
// vite.config.ts
import patty from '@justive/patty-unplugin/vite';
export default { plugins: [patty()] };
```

See the [patty repository](https://github.com/JUSTIVE/patty) for documentation.
