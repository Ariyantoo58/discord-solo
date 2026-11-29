# UPSTREAM: where the vendored code came from

`upstream/` holds byte-for-byte copies of the source files the engine was extracted from. They are a reference
only: never built, never shipped, never edited. Every adapted file under `src/` names its upstream file.
Compare with `diff upstream/<repo>/<path> src/...`.

- BE: discord-servers @ 6fb48947bf9d76b8063b85de445baf7aa78e94a7 (branch combined-20261119), read via `git show <sha>:<path>`
- FE: discord-app @ e373d018f11cd8da7c9b96b49eec83ce3de5e56a, read via `git show <sha>:<path>`

| repo | path | sha256 |
|---|---|---|
| discord-servers | src/services/discord/discord-browser.js | a48daee7d4c4b8fce9e6c3080e8ce769b92526891d344cc28dfbda34ac37388f |
| discord-servers | src/services/discord/discord-gateway-url.js | fa8c8efc23e19e72aabde546806dec197932c28c16ddbcee70a40dce982cf843 |
| discord-servers | src/services/discord/discord-gateway-health.js | fb3f463e9df285df351874d13f06672a3fa0153bde7b6bc8bd08a652b89ae541 |
| discord-servers | src/services/discord/discord-gateway-fetcher-service.js | 6309ea0fb0b6b49666a3b6ccc0a4a8f0b8c42d16bb68ad8fb9cbf7c3eb929a50 |
| discord-servers | src/services/discord/login-screencast-broker.js | 0c6be16c40573a612debdf11c8bb3cd59ecdafd223d1159ba22123575b34cc85 |
| discord-servers | src/services/discord/screencast-broker.js | de24e47efc1b027e44b4951bb928989870015bb0b5cc91fc044f3917e9c51726 |
| discord-servers | src/services/discord/discord-thread-event-coordinator.js | c4997a2a8a7a834b85ab85fbdb598059bbeee6bb297001d7c9a6ac116e7b30a6 |
| discord-servers | src/services/discord/opportunity-input.js | 13b6ff227425e3ed6fa10a397259d065861b06e06f508e8bba4f30bbf88ad505 |
| discord-servers | src/services/discord/discord-large-server-recovery-service.js | 0d9d9c6099cb9d94d5e821c6e0a7848024af566acc09710bb27e573f40c1a11a |
| discord-servers | src/services/discord/discord-gap-backfill-service.js | fff06102e8fbd2638ee56ee9d68817681e14d4747287b928013e0a971563741c |
| discord-servers | src/services/discord/discord-network-fetcher.js | 7ba24f15527f70194754103cb7096b659a43504fc78fe82a0c536df7bc7ef128 |
| discord-servers | src/services/ai/lead-filter-message.js | ddea9ebc943bfe9bfc5da47750eb18c8c6f22e85ba0257254a091f4b58ce0d55 |
| discord-servers | src/services/ai/lead-filter-schema.js | e7a6235c5c30c56bffa0a92cd2b5165786bf36f3aa622bc3b281cf9fba87674b |
| discord-servers | src/services/ai/lead-filter-verdict.js | 9f7d6929697fa605dc2d35b4961c69abab56eef89e6f2bf8f771ba9c7e208e31 |
| discord-servers | src/services/ai/lead-filter-service.js | 5f6b99d358dd30b1b67f944685ef513c19ed736497eb21caa90e53f4827bc235 |
| discord-servers | src/services/ai/lead-filter-seed.js | 0acca82a88cbddc5ddd972e36317b734f1fc520ac3be376c84af7c2862ab5dee |
| discord-servers | src/services/ai/opportunity-ai-service.js | d30eb146e86a9ab2a6e5b88c19bcaa1ac4f00a97dcb7ec2a47430cd19698403d |
| discord-servers | src/services/ai/ai-client.js | b2b74491e1301792ff4e025285b25272409effb75d15da572bf89574adc7b2b7 |
| discord-servers | src/utils/browser-launch-args.js | a2b533a075475cdc3141f23d5d7c77c076da76cdf5cb81eb0d11da3761ceb998 |
| discord-servers | src/utils/db-safe-string.js | 3c71febc85f806e7e299aef26725a10f8482745dc640739ecb58fa97447f3dc0 |
| discord-servers | src/utils/operation-deadline.js | f033fa2e609507e0686d33864df5e33b934b599878ce57263677f9940ccd93a5 |
| discord-servers | src/services/browser/owned-browser-processes.js | f3cc1eed94ebc0e8431086bbe281b7cab066ec2eac4402569c100ef7330bb087 |
| discord-servers | prisma/seeds/lead_filter_seed.json | f364a63c8a531e31b49b0d4f05d77214268ab0206e105ac97d3e0b1334f3d5b5 |
| discord-servers | tests/fixtures/lead-filter/template_vectors.json | 8d71872e81204357eac4dbb3deb4440ceaa71fb6734fb9b2482a9c9198d91ebd |
| discord-servers | tests/fixtures/lead-filter/output_schema.v2.json | a7c71267fc044785c68c1cd9f8721bcbf6179e2f7ab19942e98ce08f47d326d5 |
| discord-servers | tests/fixtures/lead-filter/user_message_template.md | 6652a6e03217444585be59c7a562cf36f973399eb40f4a95cb52bb154d715b84 |
| discord-servers | tests/fixtures/lead-filter/jala-forum-post.golden.txt | a0e61c7c2f4f11ef803d63abca6cb03b1bd901e4db425b7e1dae2accaa98b45a |
| discord-app | src/components/login-screencast-viewer.tsx | 985f58d6d7d4576360951d51722a0974736fbfa87434eaa0310401cb6754b5e8 |
| discord-app | src/hooks/useScreencastInput.ts | e2cd5be3d7d47c6dbd3c5e2d7d1b24aeac22fab36b6bd636d42bd09be71d12dd |
| discord-app | src/lib/live-screencast-input.ts | e61d123da25426c60e6a874cb6925c8cc431019c982dfe7bea109fbbc40c315a |
| discord-app | src/lib/screencast-pointer.ts | 536d5969bc520c0d8a852164abbde845ff63a3a6ced1151db807099ea0045d53 |
