// Math is rendered by rehype-katex with whatever katex it resolves, while
// Layout.astro imports katex.css from our own katex dependency. If the two
// differ, the markup and the stylesheet disagree; katex 0.18 renamed its
// internal classes, so math would render unstyled. Fail the build instead.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const version = (from) => {
	const entry = createRequire(from).resolve("katex");
	const pkg = `${entry.slice(0, entry.lastIndexOf("/katex/") + 7)}package.json`;
	return JSON.parse(readFileSync(pkg, "utf8")).version;
};

const ours = version(import.meta.url);
const rehype = version(require.resolve("rehype-katex"));
if (ours !== rehype) {
	console.error(
		`katex mismatch: katex.css comes from ${ours}, rehype-katex renders with ${rehype}`,
	);
	process.exit(1);
}
console.log(`katex ${ours}: stylesheet and renderer match`);
