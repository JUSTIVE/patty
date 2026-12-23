# @justive/patty-babel

Babel plugin that compiles ts-pattern match() expressions into plain branching code.

```sh
npm i -D @justive/patty-babel
npm i @justive/patty-runtime ts-pattern
```

```js
// babel.config.js
import patty from '@justive/patty-babel';
export default { plugins: [patty], presets: ['@babel/preset-typescript'] };
```

See the [patty repository](https://github.com/JUSTIVE/patty) for documentation.
