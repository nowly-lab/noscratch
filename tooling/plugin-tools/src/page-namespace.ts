import type { BuildOptions } from "esbuild";

export type PageNamespace = "__openTabs" | "__slackTerminalOpenTabs";

/**
 * Rewrite this one property at compile time, including aliases and serialized
 * chrome.scripting callbacks. Adapter/SDK bundles must use the same namespace.
 * This isolates co-installed products; existing hash/freeze checks still apply.
 */
export const pageNamespaceOptions = (
	namespace: PageNamespace,
): BuildOptions => {
	if (namespace === "__openTabs") return {};
	if (namespace !== "__slackTerminalOpenTabs")
		throw new Error("Unsupported page namespace");
	return {
		mangleProps: /^__openTabs$/,
		mangleQuoted: true,
		mangleCache: { __openTabs: namespace },
	};
};
