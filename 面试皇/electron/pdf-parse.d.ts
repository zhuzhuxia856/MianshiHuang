// The root module starts a bundled PDF demo when it has no CommonJS parent.
declare module 'pdf-parse/lib/pdf-parse.js' {
  import parse = require('pdf-parse');
  export = parse;
}
