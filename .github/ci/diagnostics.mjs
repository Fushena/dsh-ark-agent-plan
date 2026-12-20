import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync("lib/client.js", "utf8");
const footer = source.slice(source.indexOf("function catalogFooter"), source.indexOf("    const COPY"));
let blob, clicked = false;
const h = (type, props, ...children) => ({ type, props, children });
const render = vm.runInNewContext(footer + "\ncatalogFooter", {
  h, React: { createElement: h }, Blob,
  document: { createElement: () => ({ click() { clicked = true; } }) },
  URL: { createObjectURL(value) { blob = value; return "blob:test"; }, revokeObjectURL() {} },
  setTimeout: fn => fn(),
});
const secret = "private-account-value";
const node = render({ state: "probing", progress: { completed: 1, total: 3 },
  probeRequests: 2, error: secret, token: secret }, false, { quota: 123, plan: secret });
assert.match(node.children[0].children[0], /1\/3.*2 次/);
node.children[1].props.onClick();
assert.ok(clicked);
assert.deepEqual(JSON.parse(await blob.text()), {
  plugin: JSON.parse(readFileSync("package.json")).name,
  state: "probing", done: 1, total: 3, requests: 2, syncTimes: { quota: 123, plan: null },
});
assert.equal(render(undefined, false, {}), null);
assert.equal(render({ state: ["probing"] }, false, {}), null);
