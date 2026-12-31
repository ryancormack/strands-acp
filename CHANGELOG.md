# Changelog

## [0.5.0](https://github.com/ryancormack/strands-acp/compare/v0.4.0...v0.5.0) (2026-12-30)


### Features

* shut down agents when a stdio connection closes ([#52](https://github.com/ryancormack/strands-acp/issues/52)) ([ecb6cc0](https://github.com/ryancormack/strands-acp/commit/ecb6cc084e751a6323e1008e282df3e2e4b22f39))
* shut down agents when their session ends ([#50](https://github.com/ryancormack/strands-acp/issues/50)) ([c1534e4](https://github.com/ryancormack/strands-acp/commit/c1534e4640dfe38dffae4c0ffd53448dfeaba093))


### Bug Fixes

* **deps:** ACP SDK 2.16.0 ([#44](https://github.com/ryancormack/strands-acp/issues/44)) ([f48cc25](https://github.com/ryancormack/strands-acp/commit/f48cc2526e8b28152bbedc7baeb9c4aa997a432b))
* **deps:** ACP SDK 2.16.1 ([#54](https://github.com/ryancormack/strands-acp/issues/54)) ([c7da78d](https://github.com/ryancormack/strands-acp/commit/c7da78d2695b8fabe920fbb9d6102d9460509bcd))
* **deps:** upgrade @agentclientprotocol/sdk to ^2.15.0 and test against @strands-agents/sdk 1.28 ([#34](https://github.com/ryancormack/strands-acp/issues/34)) ([a16b234](https://github.com/ryancormack/strands-acp/commit/a16b2342f6d9cfa0a71b493f08e58a2458bd353d))
* drop a caller's HTTP server once its last connection closes ([#39](https://github.com/ryancormack/strands-acp/issues/39)) ([c759594](https://github.com/ryancormack/strands-acp/commit/c759594a17be62c2afa0a57704f9338916c48204))
* fail closed on the ACP authenticate method ([#37](https://github.com/ryancormack/strands-acp/issues/37)) ([93db57d](https://github.com/ryancormack/strands-acp/commit/93db57d3f60f6d3f1a9f1a23ecb14f749250e235))
* gate tool calls made by child agents with the permission policy ([#46](https://github.com/ryancormack/strands-acp/issues/46)) ([14b65bb](https://github.com/ryancormack/strands-acp/commit/14b65bb143c4b3ac23c09c8076a6e448f3a713e5))
* keep a session's last-used time when it is loaded ([#38](https://github.com/ryancormack/strands-acp/issues/38)) ([feac1bb](https://github.com/ryancormack/strands-acp/commit/feac1bb7297f9043e4ef719bc7b46dfb70b641ae))
* release a turn's abort controller when the turn is aborted ([#41](https://github.com/ryancormack/strands-acp/issues/41)) ([7274d36](https://github.com/ryancormack/strands-acp/commit/7274d361a5fb6d49c5952633ff3c4c51917d5991))
* send the Strands tool name as the ACP tool call name ([#40](https://github.com/ryancormack/strands-acp/issues/40)) ([88eb85b](https://github.com/ryancormack/strands-acp/commit/88eb85b659585a5bdb8b9e9e5f4f10528661bb6f))
* show JSON tool results to the client ([#48](https://github.com/ryancormack/strands-acp/issues/48)) ([731f690](https://github.com/ryancormack/strands-acp/commit/731f6903ab24bf9f77f34297d885d9a3a03ddaea))

## [0.4.0](https://github.com/ryancormack/strands-acp/compare/v0.3.0...v0.4.0) (2026-11-08)


### ⚠ BREAKING CHANGES

* **deps:** createAgentApp, createStdioServer and createHttpHandler now expose @agentclientprotocol/sdk 2.x types. Code that passes them to SDK 1.x APIs must upgrade the SDK too. The `capabilities` option now uses the SDK's stable types, so `providers`, `nes`, `positionEncoding` and `sessionCapabilities.fork` are rejected in a typed object literal. They are still passed through at runtime.

### Bug Fixes

* **deps:** upgrade @agentclientprotocol/sdk to ^2.4.0 ([#30](https://github.com/ryancormack/strands-acp/issues/30)) ([03d419d](https://github.com/ryancormack/strands-acp/commit/03d419da6da4210ec6f23184ee181a73a8f1fb6d))

## [0.3.0](https://github.com/ryancormack/strands-acp/compare/v0.2.0...v0.3.0) (2026-11-07)


### Features

* serve the bridge over ACP Streamable HTTP ([#26](https://github.com/ryancormack/strands-acp/issues/26)) ([7da0b20](https://github.com/ryancormack/strands-acp/commit/7da0b204933f4abfba30a5f04155e79238dc1747))


### Bug Fixes

* keep tool call status moving forward ([#29](https://github.com/ryancormack/strands-acp/issues/29)) ([b71fd8e](https://github.com/ryancormack/strands-acp/commit/b71fd8e4369c9aaccfcf9f50382d73d54c25c250))
* report the package version in agentInfo ([#28](https://github.com/ryancormack/strands-acp/issues/28)) ([c15bf80](https://github.com/ryancormack/strands-acp/commit/c15bf8016199d197fb45109fb0edd5b724cdceeb))

## [0.2.0](https://github.com/ryancormack/strands-acp/compare/v0.1.1...v0.2.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* AcpAgent is no longer exported and no longer takes a connection. Use createAgentApp(config) for custom transports. createStdioServer returns an AgentConnection instead of an AgentSideConnection.

### Bug Fixes

* **deps:** bump @agentclientprotocol/sdk to ^1.7.0 ([#23](https://github.com/ryancormack/strands-acp/issues/23)) ([b23137b](https://github.com/ryancormack/strands-acp/commit/b23137b68b2dcb84ea931cc1ec58281c0530ba62))


### Code Refactoring

* serve the bridge through the agent() builder ([#25](https://github.com/ryancormack/strands-acp/issues/25)) ([715f779](https://github.com/ryancormack/strands-acp/commit/715f779890600d31b7254cfbce605b2809065f2c))

## [0.1.1](https://github.com/ryancormack/strands-acp/compare/v0.1.0...v0.1.1) (2026-10-02)


### Bug Fixes

* **ci:** accept component-prefixed release tags and allow manual publish ([#18](https://github.com/ryancormack/strands-acp/issues/18)) ([0e5bb3a](https://github.com/ryancormack/strands-acp/commit/0e5bb3a435df4ca0345d42ea72553eb71230f1f1))
* **ci:** allow npm version to match the already-bumped package.json ([#20](https://github.com/ryancormack/strands-acp/issues/20)) ([49f1aeb](https://github.com/ryancormack/strands-acp/commit/49f1aeb819c23b8c28e846a58848566cd9bf86ee))

## [0.1.0](https://github.com/ryancormack/strands-acp/compare/strands-acp-v0.0.7...strands-acp-v0.1.0) (2026-10-02)


### Features

* add AcpBridgeConfig, content block mapping, configurable capabilities, and session param passthrough ([83c1b48](https://github.com/ryancormack/strands-acp/commit/83c1b488c00d09cdaddb4233bd4ed3092b4115ed))
* add an optional session store so session/list survives a restart ([6007f9b](https://github.com/ryancormack/strands-acp/commit/6007f9b5d0ba571e17d62172906e78f7500a23b0))
* add loadSession method, fix rawInput forwarding, fix deduplication behavior ([ca5c4a8](https://github.com/ryancormack/strands-acp/commit/ca5c4a87f9917217d80682c101206eaefb50bb54))
* add loadSession, fix rawInput forwarding and deduplication ([967d95a](https://github.com/ryancormack/strands-acp/commit/967d95a78626904eb417f36cca377255f1067333))
* add permission gating, tool kinds, and richer session updates ([f1b722d](https://github.com/ryancormack/strands-acp/commit/f1b722d4da594ae746583924ec74bec9839af0a2))
* add permission gating, tool kinds, and richer session updates ([795eb17](https://github.com/ryancormack/strands-acp/commit/795eb1777e3cfb39d5d34472d51c2ebcec119329))
* create strands-acp package with ACP bridge for Strands agents ([0982cbd](https://github.com/ryancormack/strands-acp/commit/0982cbda1fd16f6d05c4411dbc0701dc04fe76a0))
* optional session store so session/list survives a restart ([42c1440](https://github.com/ryancormack/strands-acp/commit/42c144023d946fa15e531c2ba260878b06ddaf00))


### Bug Fixes

* address review issues in ACP bridge refactoring ([9413e7c](https://github.com/ryancormack/strands-acp/commit/9413e7cc362c04f93d6847fb11157b15f576d81b))
* approve esbuild build scripts for pnpm ([4a863cc](https://github.com/ryancormack/strands-acp/commit/4a863ccfd854d0815334174ed7273fdb3e195634))
* approve esbuild build scripts for pnpm ([d24d8b9](https://github.com/ryancormack/strands-acp/commit/d24d8b9011097f8b379d6121a1c8980b98df19da))
* defer to an intervention handler that already denied a tool call ([7f857df](https://github.com/ryancormack/strands-acp/commit/7f857df4a2380ad0e7d97dc466e2be1697e3c7cb))
* defer to intervention handlers + guarantee usable session ids ([93ba39e](https://github.com/ryancormack/strands-acp/commit/93ba39e6afe7ac1e3e6795524d6cf563d3b4ec1b))
* emit exactly one tool_call per invocation when a call is gated ([c1d6e92](https://github.com/ryancormack/strands-acp/commit/c1d6e92ef14d2ea677a28d97e94b3f2f267dd4e3))
* emit exactly one tool_call per invocation when a call is gated ([0f49dec](https://github.com/ryancormack/strands-acp/commit/0f49dec6af390ece41c903274b625b00dbec3618))
* guarantee generated session ids are usable as Strands session ids ([3ed82bd](https://github.com/ryancormack/strands-acp/commit/3ed82bd591f2de11ebee393c9fe042ec9c6e3eec))
