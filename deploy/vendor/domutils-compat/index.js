// cheerio 1.2.0 needs domutils 3, whose advisories are fixed only in 4.1.0. domutils 4 dropped its
// re-exports of the domhandler node checks, and cheerio fails without them. This package is
// domutils 4 with those six put back; both package.json files install it as `domutils`.
//
// npm installs the packed ../domutils-4.1.2.tgz, not this directory: after an edit run
// `npm pack --pack-destination ..` here, then update both lockfiles.
//
// When to remove it: docs/superpowers/specs/2026-12/2026-12-23-1168-domutils-compat-design.md §4.
export * from 'domutils-4';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
