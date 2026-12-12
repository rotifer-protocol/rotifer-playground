# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.43.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.42.0...v0.43.0) (2026-12-12)


### Features

* **loadtest:** burst round, churn with recovery time, and 24-hour scale (T-252) ([#670](https://github.com/rotifer-protocol/rotifer-playground/issues/670)) ([fb51157](https://github.com/rotifer-protocol/rotifer-playground/commit/fb511570dff7c0512d264a9f41f0d38a48a4dcc0))


### Bug Fixes

* **deps:** bump serde_json to 1.0.157 for RUSTSEC-2026-0649 and -0650 (T-252) ([#666](https://github.com/rotifer-protocol/rotifer-playground/issues/666)) ([7c60dce](https://github.com/rotifer-protocol/rotifer-playground/commit/7c60dce247e21d941d13fa61efa2b1dfd5852e18))
* **loadtest:** check the Vultr firewall group after adding its rules, and list them when nodes do not connect (T-252) ([#663](https://github.com/rotifer-protocol/rotifer-playground/issues/663)) ([384ebad](https://github.com/rotifer-protocol/rotifer-playground/commit/384ebad35c018e27e8f1a0049541a7bec3ad9f27))
* **loadtest:** collect all machines at once beside publishing, and stop run before the machines' deadline (T-252) ([#665](https://github.com/rotifer-protocol/rotifer-playground/issues/665)) ([9f48082](https://github.com/rotifer-protocol/rotifer-playground/commit/9f48082295759379b73f6291fd49ce0a7c57ce7f))
* **loadtest:** fetch packs each machine's results, fetches the machines at once, stops before the deadline (T-252) ([#669](https://github.com/rotifer-protocol/rotifer-playground/issues/669)) ([5d04912](https://github.com/rotifer-protocol/rotifer-playground/commit/5d04912949f1701b993a12f76326537a5775b5f0))
* **loadtest:** replace a machine whose SSH never answers during install (T-252) ([#667](https://github.com/rotifer-protocol/rotifer-playground/issues/667)) ([e044255](https://github.com/rotifer-protocol/rotifer-playground/commit/e0442550d7576d2c2669ec40b48da328a79fe0b3))
* **loadtest:** sample a node before churn stops it; keep the burst's pace and report it (T-252) ([#671](https://github.com/rotifer-protocol/rotifer-playground/issues/671)) ([214e637](https://github.com/rotifer-protocol/rotifer-playground/commit/214e6373dde706013d87bf1c377ee96a9a4beaa9))
* **loadtest:** try a dropped ssh, scp or Vultr API call again; gate on a whole run with 1 in 5 calls failing (T-252) ([#668](https://github.com/rotifer-protocol/rotifer-playground/issues/668)) ([d3cd645](https://github.com/rotifer-protocol/rotifer-playground/commit/d3cd645099fa426ccf9c80b8c33cdf38d67ebf96))

## [0.42.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.41.1...v0.42.0) (2026-12-07)


### Features

* **network:** report P2P memory apart from process memory, and judge RFC §9.1's 50 MB on it (T-252) ([#660](https://github.com/rotifer-protocol/rotifer-playground/issues/660)) ([5171ea3](https://github.com/rotifer-protocol/rotifer-playground/commit/5171ea3b07bd4d7ee88c5e096dc4fa73e092481f))


### Bug Fixes

* **deps:** upgrade snow to 0.10.2 and wasmtime to 48.0.11; cross-spawn to 7.1.2 ([#654](https://github.com/rotifer-protocol/rotifer-playground/issues/654)) ([ac51f91](https://github.com/rotifer-protocol/rotifer-playground/commit/ac51f9160527f59dfd5ac799e3dbac0713505a1c))
* **loadtest:** let the run's ports through ufw at install, and say why a remote step failed (T-252) ([#657](https://github.com/rotifer-protocol/rotifer-playground/issues/657)) ([07a2b3b](https://github.com/rotifer-protocol/rotifer-playground/commit/07a2b3b288c687ce0d9c844e18f2ee4f0514fcc5))
* **loadtest:** let the run's workers past the bootstrap machines' per-IP limits (T-252) ([#653](https://github.com/rotifer-protocol/rotifer-playground/issues/653)) ([c17baab](https://github.com/rotifer-protocol/rotifer-playground/commit/c17baab08495cbe5a38ace4b722a0de45349b642))
* **loadtest:** never search from the publishing node, and count such searches apart (T-252) ([#658](https://github.com/rotifer-protocol/rotifer-playground/issues/658)) ([784be07](https://github.com/rotifer-protocol/rotifer-playground/commit/784be072b0cceff653cc93abcca626843e94dfe2))
* **loadtest:** stop when another firewall drops the bootstrap port, and collect every firewall in diag (T-252) ([#656](https://github.com/rotifer-protocol/rotifer-playground/issues/656)) ([f41769c](https://github.com/rotifer-protocol/rotifer-playground/commit/f41769cefcfc4e3cbd48600594cebe49a83f2eae))


### Performance Improvements

* **network:** spawn the daemon from its own lean entry, not the whole CLI (T-252) ([#659](https://github.com/rotifer-protocol/rotifer-playground/issues/659)) ([74aab71](https://github.com/rotifer-protocol/rotifer-playground/commit/74aab71dea94f6b6a21e133db269f4578114f838))

## [0.41.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.41.0...v0.41.1) (2026-11-30)


### Bug Fixes

* **deps:** upgrade curve25519-dalek to 5.1.0 and accept RUSTSEC-2026-0620 for 4.1.3 until 2027-02-28 ([#649](https://github.com/rotifer-protocol/rotifer-playground/issues/649)) ([f167346](https://github.com/rotifer-protocol/rotifer-playground/commit/f1673464c4534e3ee54737ef15623fc160ef6f5a))
* **loadtest:** check nodes connect after start, and bring back diagnostics from every machine (T-252) ([#651](https://github.com/rotifer-protocol/rotifer-playground/issues/651)) ([c8b5691](https://github.com/rotifer-protocol/rotifer-playground/commit/c8b5691496fcdbe666fde63db67a7249ca0db95e))
* **loadtest:** list Vultr machines whole and filter here; retry calls, never create twice (T-252) ([#648](https://github.com/rotifer-protocol/rotifer-playground/issues/648)) ([43b9c58](https://github.com/rotifer-protocol/rotifer-playground/commit/43b9c58b953855eb052b48a08ef2193267fa3d86))

## [0.41.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.40.0...v0.41.0) (2026-11-29)


### Features

* **p2p:** say when each announcement arrived in /received (T-252) ([#640](https://github.com/rotifer-protocol/rotifer-playground/issues/640)) ([e8bdd62](https://github.com/rotifer-protocol/rotifer-playground/commit/e8bdd626541be2c02719139e5c9ae71f2751eac8))


### Bug Fixes

* **loadtest:** bootstrap port inside the firewall, wait for sshd, per-run known_hosts (T-252) ([#645](https://github.com/rotifer-protocol/rotifer-playground/issues/645)) ([a2eeec7](https://github.com/rotifer-protocol/rotifer-playground/commit/a2eeec7442787e139030346e275fa48e77de704e))
* **loadtest:** count clock errors, keep them out of P90; run through symlinks (T-252) ([#643](https://github.com/rotifer-protocol/rotifer-playground/issues/643)) ([5637bd7](https://github.com/rotifer-protocol/rotifer-playground/commit/5637bd747d4f1bc67f4b82a9e289bf305c648b96))
* **loadtest:** read the wall clock in bash, not from date %3N (T-252) ([#644](https://github.com/rotifer-protocol/rotifer-playground/issues/644)) ([ab5752a](https://github.com/rotifer-protocol/rotifer-playground/commit/ab5752a290a28032370e371076cdbc6c902552df))

## [0.40.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.39.0...v0.40.0) (2026-11-25)


### Features

* **deploy:** public P2P node deployment package and runbook (T-231 PR-③) ([#626](https://github.com/rotifer-protocol/rotifer-playground/issues/626)) ([a20a4ae](https://github.com/rotifer-protocol/rotifer-playground/commit/a20a4aeadb18182ac6d7f693a202e0d5c64ef8be))


### Bug Fixes

* **deploy:** refuse lock entries that are not from the npm registry (T-231 B2) ([#633](https://github.com/rotifer-protocol/rotifer-playground/issues/633)) ([c610b35](https://github.com/rotifer-protocol/rotifer-playground/commit/c610b35edb538d6ca20ad88512a9df0241f22945))

## [0.39.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.38.0...v0.39.0) (2026-11-24)


### Features

* **network:** ask before the first P2P connection; non-interactive runs need --accept-p2p or one interactive consent (T-237 B5) ([#628](https://github.com/rotifer-protocol/rotifer-playground/issues/628)) ([6f8495d](https://github.com/rotifer-protocol/rotifer-playground/commit/6f8495d562c96beb322eb33ad5a1a499ed515718))
* **network:** relay and limit flags, status --json, --foreground (T-231 PR-②) ([#623](https://github.com/rotifer-protocol/rotifer-playground/issues/623)) ([513d1c0](https://github.com/rotifer-protocol/rotifer-playground/commit/513d1c047bd7f30bd4fcdc41599422acd446a178))
* **p2p:** Circuit Relay v2 server role, off by default (T-231 PR-①) ([#619](https://github.com/rotifer-protocol/rotifer-playground/issues/619)) ([b8590d0](https://github.com/rotifer-protocol/rotifer-playground/commit/b8590d0ce1581f25077e0cb8f1924b70ee9b834a))


### Bug Fixes

* **deps:** upgrade vitest to 4.1.12 and qs to 6.17.1 ([#617](https://github.com/rotifer-protocol/rotifer-playground/issues/617)) ([c45e126](https://github.com/rotifer-protocol/rotifer-playground/commit/c45e1266e7644815100119e6c5114b11c5116ff3))
* **deps:** upgrade wasmtime to 48.0.9 and url to 2.5.9 for RustSec advisories ([#624](https://github.com/rotifer-protocol/rotifer-playground/issues/624)) ([6ccda22](https://github.com/rotifer-protocol/rotifer-playground/commit/6ccda22f560e3317f776552de60a7de743375d04))
* **wrap:** let --from-clawhub name the publisher of a shared slug ([#627](https://github.com/rotifer-protocol/rotifer-playground/issues/627)) ([d662cf1](https://github.com/rotifer-protocol/rotifer-playground/commit/d662cf1497a7b868389459500cd249c69a16e4fa)), closes [#625](https://github.com/rotifer-protocol/rotifer-playground/issues/625)

## [0.38.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.37.0...v0.38.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **security:** external genes (ClawHub-wrapped or Cloud-installed) no longer run from source on Node.js without --trust-unsigned. `rotifer publish` of an uncompiled external gene that has a testsuite.json is now blocked at the T1 gate; `rotifer hello` refuses an external gene with no compiled artifact; and `rotifer test` fails T1 for such a gene. Compile it first (`rotifer compile <gene>`), or pass `--trust-unsigned` to hello or publish to keep the previous behaviour.

### Features

* **node-attestation:** move the PoR migration into the migration chain ([#608](https://github.com/rotifer-protocol/rotifer-playground/issues/608)) ([7b77759](https://github.com/rotifer-protocol/rotifer-playground/commit/7b777596edd1b1560c9e23243417a3ba36b97a91))


### Bug Fixes

* **security:** ask before an external gene uses your credentials, and hold each to its host ([#508](https://github.com/rotifer-protocol/rotifer-playground/issues/508)) ([#569](https://github.com/rotifer-protocol/rotifer-playground/issues/569)) ([9e071f3](https://github.com/rotifer-protocol/rotifer-playground/commit/9e071f3536a2aca16ca763a8faf472a4cbdef8eb))
* **security:** refuse external genes on unsandboxed Node.js in hello, test and publish ([#613](https://github.com/rotifer-protocol/rotifer-playground/issues/613)) ([a2d0265](https://github.com/rotifer-protocol/rotifer-playground/commit/a2d02658e1f7d5e73966db94cb5214c092cc975b))

## [0.37.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.36.1...v0.37.0) (2026-11-16)


### ⚠ BREAKING CHANGES

* **runtime:** T1 (rotifer test, rotifer publish's gate) now awaits an async express and judges what it resolves to. A suite that passed because a Promise object satisfied a loose expectedSchema may now fail, and one that failed on the Promise may now pass. None of the built-in genes with a testsuite.json changes result.

### Bug Fixes

* **node-attestation:** check the database's certificate, not just encrypt ([#597](https://github.com/rotifer-protocol/rotifer-playground/issues/597)) ([1b37b4e](https://github.com/rotifer-protocol/rotifer-playground/commit/1b37b4e17e43c8e54a44ead0e4479e69da94878e))
* **p2p:** keep rustc 1.100's unreachable_code off the NetworkBehaviour derive (T-211) ([#596](https://github.com/rotifer-protocol/rotifer-playground/issues/596)) ([f35486b](https://github.com/rotifer-protocol/rotifer-playground/commit/f35486bf16d20e8b243dfdbae3fc4983ce68658a))
* **plugin:** make the root plugin's arena watch and Seq examples run, root family 0.9.13 ([#588](https://github.com/rotifer-protocol/rotifer-playground/issues/588)) ([0f9c836](https://github.com/rotifer-protocol/rotifer-playground/commit/0f9c8363d18da79e5b5da071bedc07d280a8d95f))
* **plugin:** publish a single-manifest copy so ClawHub accepts the bundle ([#590](https://github.com/rotifer-protocol/rotifer-playground/issues/590)) ([b316e70](https://github.com/rotifer-protocol/rotifer-playground/commit/b316e708c0c9fa6fd95ad2a66d8deda27240e306))
* **plugin:** stage the ClawHub bundle without a native entry point ([#592](https://github.com/rotifer-protocol/rotifer-playground/issues/592)) ([16fe1af](https://github.com/rotifer-protocol/rotifer-playground/commit/16fe1af4bc897b259849893a8423123abd610203))
* **plugin:** stage the ClawHub bundle without an openclaw block ([#595](https://github.com/rotifer-protocol/rotifer-playground/issues/595)) ([6cd93e2](https://github.com/rotifer-protocol/rotifer-playground/commit/6cd93e2feda1a7b89f2f27342950e39b52253ef0))
* **runtime:** fail a gene call that never settles instead of exiting 0 ([#598](https://github.com/rotifer-protocol/rotifer-playground/issues/598)) ([622c3b5](https://github.com/rotifer-protocol/rotifer-playground/commit/622c3b55376a708c5518d9dd152d3cc69793a985))
* **runtime:** hold a gene's global fetch to its network declaration ([#594](https://github.com/rotifer-protocol/rotifer-playground/issues/594)) ([a695dc0](https://github.com/rotifer-protocol/rotifer-playground/commit/a695dc02388a8d1b218eb5bb11e434cb140fcbb2))

## [0.36.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.36.0...v0.36.1) (2026-11-10)


### Bug Fixes

* **compile:** say a gene needs Node built-ins instead of blaming the toolchain ([#581](https://github.com/rotifer-protocol/rotifer-playground/issues/581)) ([8d10e8e](https://github.com/rotifer-protocol/rotifer-playground/commit/8d10e8e755a2b9bd2b894faaca9af843cd497b95))

## [0.36.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.35.0...v0.36.0) (2026-11-10)


### Features

* **login:** restyle the browser callback pages ([#573](https://github.com/rotifer-protocol/rotifer-playground/issues/573)) ([bd54386](https://github.com/rotifer-protocol/rotifer-playground/commit/bd543863169c92a2f28228f6b312949316db5e88))
* **network:** get a node certificate from the CLI and renew it automatically (T-170) ([#564](https://github.com/rotifer-protocol/rotifer-playground/issues/564)) ([3ee0490](https://github.com/rotifer-protocol/rotifer-playground/commit/3ee04901d14870c3caa0c7dd70916b3afe9b796f))


### Bug Fixes

* **cli:** open the browser without a shell on Windows ([#567](https://github.com/rotifer-protocol/rotifer-playground/issues/567)) ([14e8bf6](https://github.com/rotifer-protocol/rotifer-playground/commit/14e8bf66fe6c5133b4d442a680783f700b7e97cb))
* **deps:** update rusqlite to 0.41 for RUSTSEC-2026-0459 ([#571](https://github.com/rotifer-protocol/rotifer-playground/issues/571)) ([b894f5e](https://github.com/rotifer-protocol/rotifer-playground/commit/b894f5ebe73f4534b5b077a7a9545099fb7375f4))
* **login:** accept only a PKCE code on the local callback ([#566](https://github.com/rotifer-protocol/rotifer-playground/issues/566)) ([ab1b1c3](https://github.com/rotifer-protocol/rotifer-playground/commit/ab1b1c329e0cdcb7f678a24b2375bec035cde3e4))
* **login:** exit as soon as the login finishes ([#577](https://github.com/rotifer-protocol/rotifer-playground/issues/577)) ([66a0362](https://github.com/rotifer-protocol/rotifer-playground/commit/66a036225e86cd7c0d92051554cc0962c18512cb))
* **node-attestation:** harden the function before its first deployment ([#557](https://github.com/rotifer-protocol/rotifer-playground/issues/557)) ([96af247](https://github.com/rotifer-protocol/rotifer-playground/commit/96af247652fd4f768e7f02a4b65bacc022a84101))
* **sandbox:** run wrapped genes in test, arena submit and run ([#572](https://github.com/rotifer-protocol/rotifer-playground/issues/572)) ([86dd5dd](https://github.com/rotifer-protocol/rotifer-playground/commit/86dd5dd50bd02d4ed22ce5e24f322d9793592c8f))
* **wrap:** stop a ClawHub package from reaching outside itself or claiming to be local ([#565](https://github.com/rotifer-protocol/rotifer-playground/issues/565)) ([f69298f](https://github.com/rotifer-protocol/rotifer-playground/commit/f69298fcdf268fcf824d58078d6b2b50fed04a8e))

## [0.35.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.34.0...v0.35.0) (2026-11-09)


### Features

* **p2p:** A6 part 1 — bootstrap keeper, explicit P6, same-IP counters in /status ([#552](https://github.com/rotifer-protocol/rotifer-playground/issues/552)) ([feb1ed9](https://github.com/rotifer-protocol/rotifer-playground/commit/feb1ed962a66df22d86e3469a735c2e758374263))


### Bug Fixes

* **genes:** prepare the seven template genes for publication (T-168) ([#559](https://github.com/rotifer-protocol/rotifer-playground/issues/559)) ([2c83958](https://github.com/rotifer-protocol/rotifer-playground/commit/2c839588633e81eaefa2a3431d5e44e8f59ccc29))
* **hello:** report what a template can do about missing genes, and stop reporting runs that did nothing ([#558](https://github.com/rotifer-protocol/rotifer-playground/issues/558)) ([a42f227](https://github.com/rotifer-protocol/rotifer-playground/commit/a42f227586317a966fed9e52340fc4dc743cd507))
* **p2p:** count same-IP peers ourselves and apply P6 through P5, so closing one of a peer's two connections no longer drops its IP (K10, T-158) ([#556](https://github.com/rotifer-protocol/rotifer-playground/issues/556)) ([2b917c5](https://github.com/rotifer-protocol/rotifer-playground/commit/2b917c525a06f07e77c370958c0e88907e286d40))

## [0.34.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.33.1...v0.34.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **p2p:** nodes on 0.27-0.33 still connect and gossip with this version, but no longer share its DHT. Upgrade the bootstrap node, or keep a remembered upgraded peer.

### Features

* **node-attestation:** Cloud-side PoR issuing reference implementation (not deployed, migration deferred) ([#536](https://github.com/rotifer-protocol/rotifer-playground/issues/536)) ([7f58f1a](https://github.com/rotifer-protocol/rotifer-playground/commit/7f58f1a704a13f830028da0d48b41c7454d6b0c0))
* **p2p:** A2 PR-2 — GeneStore inbound pipeline, abuse limits, expiring connection block ([#542](https://github.com/rotifer-protocol/rotifer-playground/issues/542)) ([d7664ce](https://github.com/rotifer-protocol/rotifer-playground/commit/d7664ce15cfa5a8d1eec0a98967e99cd2bad39ab))
* **p2p:** admit peers to the DHT only when Identify shows Rotifer's DHT (A2, PR-2b) ([#543](https://github.com/rotifer-protocol/rotifer-playground/issues/543)) ([4a618da](https://github.com/rotifer-protocol/rotifer-playground/commit/4a618da5d2528627c4728e9aab7d602f9d00b649))
* **p2p:** freeze the DHT gene record v1 and its receiving-side checks (A2, PR-1) ([#541](https://github.com/rotifer-protocol/rotifer-playground/issues/541)) ([83f6809](https://github.com/rotifer-protocol/rotifer-playground/commit/83f6809adf482b78ade5dc1699582e40bfa909dd))
* **p2p:** GossipSub peer scores from proof of registration (A1, PR-2) ([#539](https://github.com/rotifer-protocol/rotifer-playground/issues/539)) ([2173de3](https://github.com/rotifer-protocol/rotifer-playground/commit/2173de3c12a4f2fec265667abd65d73d9babb51a))
* **p2p:** NAT traversal client and RFC connection limits (A3) ([#537](https://github.com/rotifer-protocol/rotifer-playground/issues/537)) ([ed84a14](https://github.com/rotifer-protocol/rotifer-playground/commit/ed84a143736c9571a7ed2ca59fec63f77fe2b683))
* **p2p:** node heartbeats carrying a checked proof of registration (A1, PR-1) ([#538](https://github.com/rotifer-protocol/rotifer-playground/issues/538)) ([1da7e6d](https://github.com/rotifer-protocol/rotifer-playground/commit/1da7e6d86a736ae6c4d3bdfb21ff9e89e1de3819))
* **p2p:** republish every 12 h, keep the announce table, add network withdraw (A2, PR-4) ([#545](https://github.com/rotifer-protocol/rotifer-playground/issues/545)) ([a0b34f9](https://github.com/rotifer-protocol/rotifer-playground/commit/a0b34f96fbfd17d488b257b2083f605ab8200e67))
* **p2p:** rotifer network search; announce writes the DHT (A2, PR-3) ([#544](https://github.com/rotifer-protocol/rotifer-playground/issues/544)) ([3bcbfe2](https://github.com/rotifer-protocol/rotifer-playground/commit/3bcbfe2d7b3172dd8e81e537cd4998b9449a72f1))
* **p2p:** upgrade libp2p to 0.57 and discover LAN peers by mDNS ([#532](https://github.com/rotifer-protocol/rotifer-playground/issues/532)) ([ca590f2](https://github.com/rotifer-protocol/rotifer-playground/commit/ca590f2b3d258906e81a7b57ec1d30ed8b73eccd))


### Bug Fixes

* **p2p:** ignore gossip on topics with no registered validator ([#533](https://github.com/rotifer-protocol/rotifer-playground/issues/533)) ([f7b96d3](https://github.com/rotifer-protocol/rotifer-playground/commit/f7b96d39a52eb57e3027e638a262cb1bb93506ff))
* **p2p:** refuse publishing on unregistered topics; pin the non-Rotifer hang-up time (A4b) ([#535](https://github.com/rotifer-protocol/rotifer-playground/issues/535)) ([ab46b46](https://github.com/rotifer-protocol/rotifer-playground/commit/ab46b46df4db315b72325905de5042dc928b91b6))

## [0.33.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.33.0...v0.33.1) (2026-11-01)


### Bug Fixes

* **cloud:** give the gene-name hint only when the registry says the gene does not exist ([#528](https://github.com/rotifer-protocol/rotifer-playground/issues/528)) ([a81b5ca](https://github.com/rotifer-protocol/rotifer-playground/commit/a81b5ca52aff0d4a19ff744e40284170c6fb3fdd))
* **cloud:** name the real cause when Rotifer Cloud can't be reached; run the registry suites against a recorded cloud ([#524](https://github.com/rotifer-protocol/rotifer-playground/issues/524)) ([b8ce9a1](https://github.com/rotifer-protocol/rotifer-playground/commit/b8ce9a1643859d242a2e701370c9aec20f0f5c93))
* **live-checks:** quote the runner's log as plain text in the issue excerpt ([#527](https://github.com/rotifer-protocol/rotifer-playground/issues/527)) ([ff9ee1e](https://github.com/rotifer-protocol/rotifer-playground/commit/ff9ee1e82f338263694fce6918fdbdcc6e807fb6))
* **package:** stop shipping rolldown's Linux binding as our optional dependency ([#522](https://github.com/rotifer-protocol/rotifer-playground/issues/522)) ([a8172d5](https://github.com/rotifer-protocol/rotifer-playground/commit/a8172d54834ab549db67d953c5bba346069dbb4c))

## [0.33.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.32.1...v0.33.0) (2026-11-01)


### Features

* **memory:** Agent Memory in the Cloud binding (spec §38) ([#505](https://github.com/rotifer-protocol/rotifer-playground/issues/505)) ([50b8f45](https://github.com/rotifer-protocol/rotifer-playground/commit/50b8f4537e0965ded6972e7897ee65c1f881a4b4))
* **memory:** AgentMemory for genes — TS SDK, CLI and demo genes (spec §38) ([#504](https://github.com/rotifer-protocol/rotifer-playground/issues/504)) ([ae84efe](https://github.com/rotifer-protocol/rotifer-playground/commit/ae84efeb35544fb4d3dce43385d5e48047cbfe06))
* **memory:** AgentMemory in rotifer-core, its host functions and the napi binding ([#503](https://github.com/rotifer-protocol/rotifer-playground/issues/503)) ([67e8c0b](https://github.com/rotifer-protocol/rotifer-playground/commit/67e8c0b0ef4f6384552bef9326ebb30c1c413927))
* run validates against the gene's schema; fixes for compile, test, agent, sandbox, hello and config ([#501](https://github.com/rotifer-protocol/rotifer-playground/issues/501)) ([012b5f3](https://github.com/rotifer-protocol/rotifer-playground/commit/012b5f3a32a68ae77da1106bd3a32c4e681c34b7))


### Bug Fixes

* **deps:** bump wasmtime to 48.0.8 for the 2026-10-29 RustSec advisories; run macOS CI on macos-15 ([#502](https://github.com/rotifer-protocol/rotifer-playground/issues/502)) ([809b48a](https://github.com/rotifer-protocol/rotifer-playground/commit/809b48a9b04a513451f58e16ef101739f2672c7f))
* **wrap:** report ClawHub's real failure and retry it; run the ClawHub suite against a recorded ClawHub ([#517](https://github.com/rotifer-protocol/rotifer-playground/issues/517)) ([3027147](https://github.com/rotifer-protocol/rotifer-playground/commit/302714753e9ee3f6035037b3a8ab7543c3bba638))
* τ is paused in the CLI and skills; run imports a file: URL on Windows ([#499](https://github.com/rotifer-protocol/rotifer-playground/issues/499)) ([13a2ca3](https://github.com/rotifer-protocol/rotifer-playground/commit/13a2ca341ad65108c18767be993d86543b82084c))

## [0.32.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.32.0...v0.32.1) (2026-10-28)


### Bug Fixes

* **release:** say in CHANGELOG.md that 0.32.0 never reached npm ([#496](https://github.com/rotifer-protocol/rotifer-playground/issues/496)) ([18bbd97](https://github.com/rotifer-protocol/rotifer-playground/commit/18bbd9722979c183731d218293ed2032955885d6))

## [0.32.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.31.0...v0.32.0) (2026-10-28)

**Not published to npm.** The release run stopped on a macOS-only test failure before publishing; these changes ship in 0.32.1.


### Features

* **fitness:** normalize F(g) to [0, 1] and record the formula version (ADR-346) ([#491](https://github.com/rotifer-protocol/rotifer-playground/issues/491)) ([a7eaabf](https://github.com/rotifer-protocol/rotifer-playground/commit/a7eaabf29f15507b2f89e65b87ece9fec9cf0fa4))


### Bug Fixes

* **arena:** the cloud Arena accepts a score below the declared tier, never above ([#486](https://github.com/rotifer-protocol/rotifer-playground/issues/486)) ([95d560c](https://github.com/rotifer-protocol/rotifer-playground/commit/95d560ccf8cbeb04d80ede6fde7a6a2cdff4dc08))
* **gateway:** check every redirect hop, allow https only, refuse IP literals ([#488](https://github.com/rotifer-protocol/rotifer-playground/issues/488)) ([55fa467](https://github.com/rotifer-protocol/rotifer-playground/commit/55fa46713fc61e03d598078afa1b16b1fa2940fd))
* **sandbox:** a host-filled key does not follow a redirect to another host ([#489](https://github.com/rotifer-protocol/rotifer-playground/issues/489)) ([0ba74cb](https://github.com/rotifer-protocol/rotifer-playground/commit/0ba74cb9a3eb736b79526c1228825f68cedb6b8c))

## [0.31.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.30.3...v0.31.0) (2026-10-27)


### Features

* live web search with Tavily — Hybrid genes get their declared keys from env (nonstandard preview) ([#470](https://github.com/rotifer-protocol/rotifer-playground/issues/470)) ([374bcc5](https://github.com/rotifer-protocol/rotifer-playground/commit/374bcc5ce701ad6911d6f2bda120e8e703e91df1))


### Bug Fixes

* **arena:** discount by the tier that ran, not the one declared ([#471](https://github.com/rotifer-protocol/rotifer-playground/issues/471)) ([6ec52a2](https://github.com/rotifer-protocol/rotifer-playground/commit/6ec52a247e339f765b883077f14ebd96fb001559))
* **compile:** same source, same bytes — take javy's clock out of the module ([#474](https://github.com/rotifer-protocol/rotifer-playground/issues/474)) ([dc8ecfa](https://github.com/rotifer-protocol/rotifer-playground/commit/dc8ecfa7723f975624319d0ceb22613d7b362f17))
* **deps:** drop wasmtime's cache feature, and with it zstd ([#473](https://github.com/rotifer-protocol/rotifer-playground/issues/473)) ([6029915](https://github.com/rotifer-protocol/rotifer-playground/commit/6029915051c9e59a9c09f7068f85e0bb860a06f8))
* **genes:** tavily-web-search transparency is OPEN, not the legacy Open ([#477](https://github.com/rotifer-protocol/rotifer-playground/issues/477)) ([9d39644](https://github.com/rotifer-protocol/rotifer-playground/commit/9d396440a0f545d601e3d0288a047e39c55d1c17))
* **test:** read an ADR-334 refusal from the sandbox as a refusal, not a crash ([#481](https://github.com/rotifer-protocol/rotifer-playground/issues/481)) ([d0c43ee](https://github.com/rotifer-protocol/rotifer-playground/commit/d0c43ee210d879acca4c58340e97899597356b59))
* **vg:** say when code was not scanned instead of calling it pure-config ([#482](https://github.com/rotifer-protocol/rotifer-playground/issues/482)) ([4a9d548](https://github.com/rotifer-protocol/rotifer-playground/commit/4a9d548a3d87f88bfa2b992df9b4316cf4857308))

## [0.30.3](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.30.2...v0.30.3) (2026-10-26)


### Bug Fixes

* **genesis:** label the bundled search genes as simulated demos ([#468](https://github.com/rotifer-protocol/rotifer-playground/issues/468)) ([d5ffe2c](https://github.com/rotifer-protocol/rotifer-playground/commit/d5ffe2cb5392440d5fe9bf77204a620e857c3a48))
* **init:** ship gene-health-scanner so the recommended first command works ([#466](https://github.com/rotifer-protocol/rotifer-playground/issues/466)) ([2f2a8c4](https://github.com/rotifer-protocol/rotifer-playground/commit/2f2a8c4e1611e10616107295a3b38d1c48b89c02))
* **vg:** grade what it reads, say when it read nothing, and cover Python ([#467](https://github.com/rotifer-protocol/rotifer-playground/issues/467)) ([ff41a57](https://github.com/rotifer-protocol/rotifer-playground/commit/ff41a572c7f0de3e62058867ecbb635357d124ee))

## [0.30.2](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.30.1...v0.30.2) (2026-10-26)


### Bug Fixes

* **supabase:** let seasons roll over, and report failing pg_cron jobs ([#461](https://github.com/rotifer-protocol/rotifer-playground/issues/461)) ([124dd73](https://github.com/rotifer-protocol/rotifer-playground/commit/124dd73624b56d31b79c226067b916d8678955ae))
* **telemetry:** make `rotifer telemetry off` stop the invocation report too ([#463](https://github.com/rotifer-protocol/rotifer-playground/issues/463)) ([04dc60f](https://github.com/rotifer-protocol/rotifer-playground/commit/04dc60f634109968c68367cf2d4b35534d312de4))

## [0.30.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.30.0...v0.30.1) (2026-10-24)


### Bug Fixes

* **deps:** upgrade zod and fast-uri in the lockfile ([#458](https://github.com/rotifer-protocol/rotifer-playground/issues/458)) ([2c4a3ad](https://github.com/rotifer-protocol/rotifer-playground/commit/2c4a3ad01e4a458431cb690298008c19ef04b511))
* **supabase:** a client cannot delete a gene that carries evidence ([#437](https://github.com/rotifer-protocol/rotifer-playground/issues/437)) ([2e01ff5](https://github.com/rotifer-protocol/rotifer-playground/commit/2e01ff532065886ba6f79c2f425167ef209115b7))
* **supabase:** a closed account cannot write with a leftover token ([#441](https://github.com/rotifer-protocol/rotifer-playground/issues/441)) ([fb17b79](https://github.com/rotifer-protocol/rotifer-playground/commit/fb17b797d930a457ccd9ad03fc08f5d7fc0ce7d1))
* **supabase:** close an account without deleting its genes ([#440](https://github.com/rotifer-protocol/rotifer-playground/issues/440)) ([86fd2c1](https://github.com/rotifer-protocol/rotifer-playground/commit/86fd2c1067359ec384a9f29383d2282b3605616a))
* **supabase:** record a client's invocation report under its own account ([#438](https://github.com/rotifer-protocol/rotifer-playground/issues/438)) ([fc8ed52](https://github.com/rotifer-protocol/rotifer-playground/commit/fc8ed526f7735d64f2b60d672ebe467e63b85ea2))
* **supabase:** record an MCP call under its account, and drop unsigned ones ([#443](https://github.com/rotifer-protocol/rotifer-playground/issues/443)) ([336315e](https://github.com/rotifer-protocol/rotifer-playground/commit/336315e8bb065ab5b453952aa0e53f90e34eca0b))
* **supabase:** stop exposing downloaders and duplicate-call timing ([#442](https://github.com/rotifer-protocol/rotifer-playground/issues/442)) ([e21eaac](https://github.com/rotifer-protocol/rotifer-playground/commit/e21eaac1aa3557bac1d0501457acfe8ec22dae34))

## [0.30.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.29.0...v0.30.0) (2026-10-21)


### Features

* **arena:** F(g) reference scale from the season median (v0.9.3 [#6](https://github.com/rotifer-protocol/rotifer-playground/issues/6)) ([#429](https://github.com/rotifer-protocol/rotifer-playground/issues/429)) ([2e94c4a](https://github.com/rotifer-protocol/rotifer-playground/commit/2e94c4ab2054694f2ce832bfc3fc4534638e7bb7))
* **permissions:** run each gene with the permissions its phenotype declares on the CLI path ([#428](https://github.com/rotifer-protocol/rotifer-playground/issues/428)) ([1b273f1](https://github.com/rotifer-protocol/rotifer-playground/commit/1b273f1c052492fc946b79f63a2c3c2510d5a0d9))


### Bug Fixes

* **agent:** count a compiled Native gene as executable in the genome snapshot ([#426](https://github.com/rotifer-protocol/rotifer-playground/issues/426)) ([93feb35](https://github.com/rotifer-protocol/rotifer-playground/commit/93feb355f5bbc06e3991c82e53ad95b907bead31))
* **arena:** publish measured runs for estimated submissions too ([#432](https://github.com/rotifer-protocol/rotifer-playground/issues/432)) ([b023135](https://github.com/rotifer-protocol/rotifer-playground/commit/b023135a645be91e1cad5bdb3ac73578728592d1))
* **cloud:** re-submitting a gene to the Arena updates its row instead of failing with 409 ([#431](https://github.com/rotifer-protocol/rotifer-playground/issues/431)) ([86fed0d](https://github.com/rotifer-protocol/rotifer-playground/commit/86fed0de5f1f672852d099a874559ef6b4962e3f))
* **core:** bill host-call surcharges to resource_cost instead of guest fuel ([#430](https://github.com/rotifer-protocol/rotifer-playground/issues/430)) ([6cc9ee2](https://github.com/rotifer-protocol/rotifer-playground/commit/6cc9ee2819ab5dbd60bcf6dfd2a8dd8643a723c1))
* **genome:** only tell the user to drop --pinned when they passed it ([#425](https://github.com/rotifer-protocol/rotifer-playground/issues/425)) ([282024b](https://github.com/rotifer-protocol/rotifer-playground/commit/282024bee0efe1d717788b1d7a75c7b244141234))
* **supabase:** an Arena re-submission moves last_evaluated and recomputes reputation ([#433](https://github.com/rotifer-protocol/rotifer-playground/issues/433)) ([8525f45](https://github.com/rotifer-protocol/rotifer-playground/commit/8525f458eba58e59ab042002e2512054303d1415))
* **supabase:** harden what clients may write to the Arena tables ([#434](https://github.com/rotifer-protocol/rotifer-playground/issues/434)) ([136f074](https://github.com/rotifer-protocol/rotifer-playground/commit/136f074b78f4a5fb661e52e28d18023d4cefd0a5))

## [0.29.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.28.0...v0.29.0) (2026-10-21)


### ⚠ BREAKING CHANGES

* **genome:** genomeId changes format from 64 hex characters to `bp1:` plus 64, and the same Blueprint now hashes to a different value (it covers the execution projection only). Readers are stricter: a Blueprint without `composition`, with missing required fields, or with a schema using any `$` keyword other than `$comment` is refused, and export refuses anything import would refuse.
* **core:** TryCatch handlers get a spec GeneError naming the gene that ran ([#411](https://github.com/rotifer-protocol/rotifer-playground/issues/411))

### Features

* **genome:** RFC draft 5 B2-B5, and export refuses what import would refuse ([99973ca](https://github.com/rotifer-protocol/rotifer-playground/commit/99973ca7c892bd6eabc065d64def533051e9aa66))


### Bug Fixes

* **core:** compare Cond predicate numbers by mathematical value ([#413](https://github.com/rotifer-protocol/rotifer-playground/issues/413)) ([b014158](https://github.com/rotifer-protocol/rotifer-playground/commit/b01415887e45b5ddb47515d200c9f71d995d97df))
* **core:** move the rotifer.net HTTP client to ureq 3 and drop the webpki-roots ignore ([#418](https://github.com/rotifer-protocol/rotifer-playground/issues/418)) ([705b3be](https://github.com/rotifer-protocol/rotifer-playground/commit/705b3be43cc68c2b98608ab5920b9b65779b96ba))
* **core:** refuse request headers the HTTP client must manage in rotifer.net ([#419](https://github.com/rotifer-protocol/rotifer-playground/issues/419)) ([6c21e52](https://github.com/rotifer-protocol/rotifer-playground/commit/6c21e52f89b2b1ff461a796ecab6a3845e4bc1b0))
* **core:** TryCatch handlers get a spec GeneError naming the gene that ran ([#411](https://github.com/rotifer-protocol/rotifer-playground/issues/411)) ([eeaf8d5](https://github.com/rotifer-protocol/rotifer-playground/commit/eeaf8d5dad5a4d140fbb2cca3bcd74633d1f3c51))
* **deps:** bump rustls-webpki and webpki-roots for RUSTSEC-2026-0381/0382 ([#417](https://github.com/rotifer-protocol/rotifer-playground/issues/417)) ([5f9d865](https://github.com/rotifer-protocol/rotifer-playground/commit/5f9d86553e865e2f27449478b8aa9f8c0dc171eb))
* **genome:** look up hints and capability queries by own role key only ([#415](https://github.com/rotifer-protocol/rotifer-playground/issues/415)) ([8bc3576](https://github.com/rotifer-protocol/rotifer-playground/commit/8bc35769c12785e6dc6f62f71e55bf11dd1c5041))
* **genome:** red-team round 5 reader gaps N1-N4, and an e2e for a Try body out of fuel (F5) ([#414](https://github.com/rotifer-protocol/rotifer-playground/issues/414)) ([b18480a](https://github.com/rotifer-protocol/rotifer-playground/commit/b18480a9f469a1713053495a8d2f9a5ce419a4e9))
* **genome:** refuse Cond forms, surrogates and duplicate keys import cannot honour ([#410](https://github.com/rotifer-protocol/rotifer-playground/issues/410)) ([a861da7](https://github.com/rotifer-protocol/rotifer-playground/commit/a861da702c723725ab217a3f53a2d5f664be3c62))
* **genome:** refuse integers JSON.parse cannot hold exactly on import ([#408](https://github.com/rotifer-protocol/rotifer-playground/issues/408)) ([93f3e62](https://github.com/rotifer-protocol/rotifer-playground/commit/93f3e622017e26a017820a3567a13adcd516ef6e))
* **genome:** refuse non-finite numbers and exempt only real, listed leaf IDs on import ([#406](https://github.com/rotifer-protocol/rotifer-playground/issues/406)) ([6e76aff](https://github.com/rotifer-protocol/rotifer-playground/commit/6e76aff6b38954b22b99d8a54457fd06f3606847))

## [0.28.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.27.0...v0.28.0) (2026-10-20)


### Features

* **genome:** add `rotifer genome export` with a credential scan gate ([#391](https://github.com/rotifer-protocol/rotifer-playground/issues/391)) ([fa1135a](https://github.com/rotifer-protocol/rotifer-playground/commit/fa1135abe2c649eaccdd0126fb59dd6d5c9f1ada))
* **genome:** add `rotifer genome import` with evidence-based capability resolution ([#395](https://github.com/rotifer-protocol/rotifer-playground/issues/395)) ([bb893ca](https://github.com/rotifer-protocol/rotifer-playground/commit/bb893ca8410a72218abce142830fa05997670d22))
* **install:** compare phenotype with the recorded content_hash, warning only ([#400](https://github.com/rotifer-protocol/rotifer-playground/issues/400)) ([0f0e8ff](https://github.com/rotifer-protocol/rotifer-playground/commit/0f0e8ff7fb6eb6c4343477b8710986bf0dc6d693))


### Bug Fixes

* **agent-run:** make Par / Cond / Try run on compiled genes ([#396](https://github.com/rotifer-protocol/rotifer-playground/issues/396)) ([f26d540](https://github.com/rotifer-protocol/rotifer-playground/commit/f26d5400b5c0deba7db1c484af7d31b4acc1bf14))
* **deps:** bump wasmtime to 48.0.7 for the 2026-10-19 RustSec advisories ([#392](https://github.com/rotifer-protocol/rotifer-playground/issues/392)) ([a981083](https://github.com/rotifer-protocol/rotifer-playground/commit/a9810836ff0f8744be6173402bca516815ea968c))
* **genome:** apply excludeGeneIds at admission, not after install ([#397](https://github.com/rotifer-protocol/rotifer-playground/issues/397)) ([ff41832](https://github.com/rotifer-protocol/rotifer-playground/commit/ff4183273f4b29fded555fc6a1c6c03342eb3289))
* **genome:** close five gaps the Blueprint RFC review found ([#401](https://github.com/rotifer-protocol/rotifer-playground/issues/401)) ([f4bdc88](https://github.com/rotifer-protocol/rotifer-playground/commit/f4bdc8894d5d2f92d802548832317ecd1ffce4f1))
* **genome:** stop the entropy rule from flagging natural-language text ([#404](https://github.com/rotifer-protocol/rotifer-playground/issues/404)) ([53ddc5d](https://github.com/rotifer-protocol/rotifer-playground/commit/53ddc5d6b62dfa12e24bc14e191b5e29b881decf))
* **scanner:** pin scanner_version to the rules table and stop S-01 flagging literals ([#394](https://github.com/rotifer-protocol/rotifer-playground/issues/394)) ([9751938](https://github.com/rotifer-protocol/rotifer-playground/commit/9751938815f499542be27eff28aa87d86cbe9fff))
* **supabase:** give the arena leaderboard a unique tiebreak so paging is stable ([#403](https://github.com/rotifer-protocol/rotifer-playground/issues/403)) ([eb6d62a](https://github.com/rotifer-protocol/rotifer-playground/commit/eb6d62acb586a050557ec0a414ebdbc666dc6215))
* **supabase:** pin genes.created_at and decide duplicate hashes by who came first ([#399](https://github.com/rotifer-protocol/rotifer-playground/issues/399)) ([49fc4ea](https://github.com/rotifer-protocol/rotifer-playground/commit/49fc4eac8474aa8f0cbbbe6d440a5b1087dd4474))
* **supabase:** stop recomputing content_hash server-side; pin content hash v1 ([#398](https://github.com/rotifer-protocol/rotifer-playground/issues/398)) ([d01a6d7](https://github.com/rotifer-protocol/rotifer-playground/commit/d01a6d7816ad789f65c12413157686d085a62c11))

## [0.27.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.26.3...v0.27.0) (2026-10-19)


### Features

* **genes:** declare source files for three bundled Wrapped genes ([#383](https://github.com/rotifer-protocol/rotifer-playground/issues/383)) ([f1540c6](https://github.com/rotifer-protocol/rotifer-playground/commit/f1540c6d6c1199d55cbe1294b709852477cc2ce4))
* **identity:** gene ID v2 — a content-derived gene identity (docs/gene-id-v2.md); `rotifer network announce` sends it and refuses genes that have none ([927048c](https://github.com/rotifer-protocol/rotifer-playground/commit/927048c4074127ec6ce45a468f20224f96f6bf1f))
* **p2p:** freeze P2P wire format v1 — protobuf announcements on /rotifer/p2p/1/announcements, validated before forwarding. Not compatible with 0.26.x and earlier, which use JSON on /rotifer/announcements: upgrade every machine in a P2P setup ([927048c](https://github.com/rotifer-protocol/rotifer-playground/commit/927048c4074127ec6ce45a468f20224f96f6bf1f))


### Bug Fixes

* **deps:** bump rustls to 0.23.46 for today's RustSec advisories ([#384](https://github.com/rotifer-protocol/rotifer-playground/issues/384)) ([43a54b2](https://github.com/rotifer-protocol/rotifer-playground/commit/43a54b2336bfbdc5db1f2c01a2522c5bcb392e6f))
* **deps:** bump wasmtime to 48.0.6 for today's RustSec advisories ([#385](https://github.com/rotifer-protocol/rotifer-playground/issues/385)) ([22d8e4e](https://github.com/rotifer-protocol/rotifer-playground/commit/22d8e4e3454d8b9bbc6d3aad1db10bea7f1cdb48))

## [0.26.3](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.26.2...v0.26.3) (2026-10-14)


### Bug Fixes

* **deps:** patch today's RustSec and npm advisories ([#376](https://github.com/rotifer-protocol/rotifer-playground/issues/376)) ([69070a9](https://github.com/rotifer-protocol/rotifer-playground/commit/69070a978e1ef58b185b437d8a22ca6ca6172b23))
* **p2p:** reject forged, stale and future-dated announcements; add an adversarial suite ([#373](https://github.com/rotifer-protocol/rotifer-playground/issues/373)) ([6991411](https://github.com/rotifer-protocol/rotifer-playground/commit/6991411c6a2d46a85afedd95cca4f35b32d0d562))

## [0.26.2](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.26.1...v0.26.2) (2026-10-13)


### Bug Fixes

* **agent-run:** refuse installed genes on the Node.js path without --trust-unsigned ([#371](https://github.com/rotifer-protocol/rotifer-playground/issues/371)) ([31aeb73](https://github.com/rotifer-protocol/rotifer-playground/commit/31aeb7323a884563a463c005d6557c66558d9815))
* **ci:** make the mutation job measure something again ([#366](https://github.com/rotifer-protocol/rotifer-playground/issues/366)) ([bbefcd7](https://github.com/rotifer-protocol/rotifer-playground/commit/bbefcd7eb5971b5da34b76b2d4866f60b074459f))

## [0.26.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.26.0...v0.26.1) (2026-09-21)


### Bug Fixes

* **ci:** stop uploading to Quality Observatory with the service_role key ([#359](https://github.com/rotifer-protocol/rotifer-playground/issues/359)) ([7c3bd6e](https://github.com/rotifer-protocol/rotifer-playground/commit/7c3bd6e43ccb29c3c54ed44d6144c7e07ba52965))
* **deps:** resolve rustls TLS-boundary vuln, event-listener unsoundness, yanked gimli ([#361](https://github.com/rotifer-protocol/rotifer-playground/issues/361)) ([2394580](https://github.com/rotifer-protocol/rotifer-playground/commit/2394580cde48c14c458b95d8f03c8e16450cbe92))
* **migration:** revoke the anon SELECT policies on quality tables ([#360](https://github.com/rotifer-protocol/rotifer-playground/issues/360)) ([c048b0e](https://github.com/rotifer-protocol/rotifer-playground/commit/c048b0e997810d38f7480d8bc00a07089edf037c))
* **test:** follow the RAG migrations to supabase-rag/ after the split ([#331](https://github.com/rotifer-protocol/rotifer-playground/issues/331)) ([973efc5](https://github.com/rotifer-protocol/rotifer-playground/commit/973efc5876bc06d6337b53a90e8b145aaeb2c1b9))

## [0.26.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.25.1...v0.26.0) (2026-09-09)


### Features

* **publish:** enforce the spec §47.5 T1 gate, per ADR-333 ([#344](https://github.com/rotifer-protocol/rotifer-playground/issues/344)) ([29d60da](https://github.com/rotifer-protocol/rotifer-playground/commit/29d60da7f9f9d756b67a9848dd2a7989d97f9aea))
* **runtime:** give Genes a way to refuse — the INVALID_INPUT channel (ADR-334) ([#354](https://github.com/rotifer-protocol/rotifer-playground/issues/354)) ([a851341](https://github.com/rotifer-protocol/rotifer-playground/commit/a851341d333213694e0bb67f72bce4faa30709f6))
* **testsuite:** implement spec §47.5 T1 — TestSuite format and runner ([#342](https://github.com/rotifer-protocol/rotifer-playground/issues/342)) ([1175add](https://github.com/rotifer-protocol/rotifer-playground/commit/1175add63013ed21671cf4123b4c1e81d20ed678))
* **testsuite:** scaffold a §47.5-shaped suite, and emit TestResult as JSON ([#343](https://github.com/rotifer-protocol/rotifer-playground/issues/343)) ([c7cf66e](https://github.com/rotifer-protocol/rotifer-playground/commit/c7cf66e98374529188f84fe80f58e725f59e41f3))


### Bug Fixes

* **chat:** give .changelog-cache/ a language rule in retrieval ranking ([#350](https://github.com/rotifer-protocol/rotifer-playground/issues/350)) ([de9d3ba](https://github.com/rotifer-protocol/rotifer-playground/commit/de9d3ba6499d50ffd1e5bcf0eddfe3dcd29fd6e4))
* **cli:** stop install and compile from staying quiet about Native-without-artifact ([#355](https://github.com/rotifer-protocol/rotifer-playground/issues/355)) ([2fa8724](https://github.com/rotifer-protocol/rotifer-playground/commit/2fa87245d0e755faad2868c995754eca1896ae11))
* **deps:** resolve 7 npm audit findings (6 moderate, 1 high) ([#357](https://github.com/rotifer-protocol/rotifer-playground/issues/357)) ([7228cc1](https://github.com/rotifer-protocol/rotifer-playground/commit/7228cc15ccfce9f072aa6d52148e963cdb78887f))
* **design-tokens:** stop emitting hsl(NaN); and require every declared case to pass ([#347](https://github.com/rotifer-protocol/rotifer-playground/issues/347)) ([5585cda](https://github.com/rotifer-protocol/rotifer-playground/commit/5585cda3b264e63e6bb5f40524bf5b72a9dea6fc))
* **genes:** guard six genes against wrong-typed truthy input ([#351](https://github.com/rotifer-protocol/rotifer-playground/issues/351)) ([80ebfb8](https://github.com/rotifer-protocol/rotifer-playground/commit/80ebfb86b516ffbf7c3a1d8bab8384f5095cedc2))
* **genesis-code-format:** guard code and language; compare expectedOutput by content ([#352](https://github.com/rotifer-protocol/rotifer-playground/issues/352)) ([758d581](https://github.com/rotifer-protocol/rotifer-playground/commit/758d5812719cdce6c75f5ff150644f516f69851c))
* **genesis-file-read:** reject a non-string path; and let `rotifer test` run Wrapped suites ([#349](https://github.com/rotifer-protocol/rotifer-playground/issues/349)) ([af18d3f](https://github.com/rotifer-protocol/rotifer-playground/commit/af18d3f24535e7792345a94c294879af3a43e1a8))
* **genesis-web-search:** refuse a missing query instead of searching for "undefined" ([#348](https://github.com/rotifer-protocol/rotifer-playground/issues/348)) ([a4620f7](https://github.com/rotifer-protocol/rotifer-playground/commit/a4620f7eb7fdfe31ca88423b5825fc8a1ee4b6e7))
* **genes:** prove the Native-artifact publish gate, and prepare two legacy genes for republish ([#339](https://github.com/rotifer-protocol/rotifer-playground/issues/339)) ([bcb8b40](https://github.com/rotifer-protocol/rotifer-playground/commit/bcb8b4016d9fb4c2d7f4215992991c6de4346411))
* **publish:** the T1 gate now covers Wrapped genes; genesis-file-read is Wrapped ([#346](https://github.com/rotifer-protocol/rotifer-playground/issues/346)) ([4d1bc0e](https://github.com/rotifer-protocol/rotifer-playground/commit/4d1bc0e2f2cbf6bb1314cef9296c6932db73bb4e))
* **testsuite:** verify the scaffold's positive case is one the Gene accepts ([#345](https://github.com/rotifer-protocol/rotifer-playground/issues/345)) ([cf61f42](https://github.com/rotifer-protocol/rotifer-playground/commit/cf61f42966a345cd9bdb3823fe8c5b945292c5f4))

## [0.25.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.25.0...v0.25.1) (2026-09-07)


### Bug Fixes

* **chat:** read the privileged key from a name we control ([#333](https://github.com/rotifer-protocol/rotifer-playground/issues/333)) ([694a45a](https://github.com/rotifer-protocol/rotifer-playground/commit/694a45a552709ea4653f34f0fad170dc26d932e7))
* **cloud:** ship a working key so cloud commands work on a fresh install ([#336](https://github.com/rotifer-protocol/rotifer-playground/issues/336)) ([4d97729](https://github.com/rotifer-protocol/rotifer-playground/commit/4d9772973ea96a8f2412c113466b78e5952d6d59))

## [0.25.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.24.0...v0.25.0) (2026-09-06)


### Features

* **chat:** record where each request came from, so analytics can separate real usage from CI ([#320](https://github.com/rotifer-protocol/rotifer-playground/issues/320)) ([095cbff](https://github.com/rotifer-protocol/rotifer-playground/commit/095cbff9c3e9d5ede8c313dcb90b1cba9c3bea83))
* **quality:** admin_audit_log — append-only audit trail for rotifer-admin ([#323](https://github.com/rotifer-protocol/rotifer-playground/issues/323)) ([82bcfb9](https://github.com/rotifer-protocol/rotifer-playground/commit/82bcfb930cb26560b39a22537c5b0f37deea535f))


### Bug Fixes

* **db:** make the migration chain build the profiles column production actually has ([#321](https://github.com/rotifer-protocol/rotifer-playground/issues/321)) ([65641f0](https://github.com/rotifer-protocol/rotifer-playground/commit/65641f046ccc05b3065b4450ff017fd560af28c0))
* **deps:** resolve fast-uri to 3.1.7, clearing four high-severity advisories ([#327](https://github.com/rotifer-protocol/rotifer-playground/issues/327)) ([aa4427d](https://github.com/rotifer-protocol/rotifer-playground/commit/aa4427d4a855c0c9ced7da582e70ad4d9bd094c4))
* **deps:** update wasmtime 47.0.3 -&gt; 47.0.4, closing a high-severity sandbox escape ([#322](https://github.com/rotifer-protocol/rotifer-playground/issues/322)) ([cb6bcba](https://github.com/rotifer-protocol/rotifer-playground/commit/cb6bcbadd58358c24d2d21f72efdca79713c7b25))
* **fitness:** multiply the efficiency scores into F(g) instead of dividing by them ([#324](https://github.com/rotifer-protocol/rotifer-playground/issues/324)) ([d1e454e](https://github.com/rotifer-protocol/rotifer-playground/commit/d1e454e85d7251bf9320566710b407b1dceb291f))
* **self-update:** compare each package against its own installed version ([#326](https://github.com/rotifer-protocol/rotifer-playground/issues/326)) ([4ccc857](https://github.com/rotifer-protocol/rotifer-playground/commit/4ccc857a5befad738ea7628d805ca8f2fed6df58))
* **wrap:** follow ClawHub's 307 redirect, and don't hang doing it ([#318](https://github.com/rotifer-protocol/rotifer-playground/issues/318)) ([b197b0a](https://github.com/rotifer-protocol/rotifer-playground/commit/b197b0af3e6c8623985a39207b4403f0de867254))

## [0.24.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.23.2...v0.24.0) (2026-08-31)


### Features

* **wrap:** offer to publish by default, and only when someone can answer ([#310](https://github.com/rotifer-protocol/rotifer-playground/issues/310)) ([a5c8c6a](https://github.com/rotifer-protocol/rotifer-playground/commit/a5c8c6a9717ef9950402145f3a2bef806a6fd957))


### Bug Fixes

* **wrap:** don't offer to publish a Hybrid gene missing allowedDomains ([#313](https://github.com/rotifer-protocol/rotifer-playground/issues/313)) ([f7fe64e](https://github.com/rotifer-protocol/rotifer-playground/commit/f7fe64ec9ac261f362c6ae8026795adb4dd81f38))
* **wrap:** resolve auto-publish fidelity from disk, not the CLI flag default ([#312](https://github.com/rotifer-protocol/rotifer-playground/issues/312)) ([47bae98](https://github.com/rotifer-protocol/rotifer-playground/commit/47bae985bf1aaca5084d65ef7322265c7d4b57b5))

## [0.23.2](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.23.1...v0.23.2) (2026-08-31)


### Bug Fixes

* **telemetry:** raise FLUSH_TIMEOUT_MS — 2s was routinely killing successful requests ([#306](https://github.com/rotifer-protocol/rotifer-playground/issues/306)) ([19fc833](https://github.com/rotifer-protocol/rotifer-playground/commit/19fc833c2069df3cfd21c8397369d6d2dfbefb50))

## [0.23.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.23.0...v0.23.1) (2026-08-31)


### Bug Fixes

* **telemetry:** close agent-run.ts's flush gaps and stop a stalled endpoint from hanging the CLI ([#304](https://github.com/rotifer-protocol/rotifer-playground/issues/304)) ([d9f4342](https://github.com/rotifer-protocol/rotifer-playground/commit/d9f434232c8a113b030d0d64b4f3b8777f5c82a4))
* **telemetry:** flush the heartbeat request before the CLI process ends ([#302](https://github.com/rotifer-protocol/rotifer-playground/issues/302)) ([03dc515](https://github.com/rotifer-protocol/rotifer-playground/commit/03dc515021a925066a8244dece1c9f3457c2f2bc))

## [0.23.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.22.1...v0.23.0) (2026-08-30)


### Features

* **invocation:** 给调用账本加渠道字段，区分 CLI 与各 MCP 宿主 ([#290](https://github.com/rotifer-protocol/rotifer-playground/issues/290)) ([a423637](https://github.com/rotifer-protocol/rotifer-playground/commit/a4236375017ea87343f0da55d15803cf7c1a39bd))
* **skills:** the fifth Skill moves in, and its gates learn to follow a field ([#293](https://github.com/rotifer-protocol/rotifer-playground/issues/293)) ([b0a4d0f](https://github.com/rotifer-protocol/rotifer-playground/commit/b0a4d0f86cb0034d869d03e0033c70340a75564c))
* **telemetry:** CLI 客户端——本地聚合、四层同意判定、首跑明示 ([#295](https://github.com/rotifer-protocol/rotifer-playground/issues/295)) ([79f877c](https://github.com/rotifer-protocol/rotifer-playground/commit/79f877ce8860b2bd0d183491e280c60f405a581f))
* **telemetry:** 匿名使用心跳表——ADR-329 D1/D2 数据层 ([#294](https://github.com/rotifer-protocol/rotifer-playground/issues/294)) ([a7dd4b3](https://github.com/rotifer-protocol/rotifer-playground/commit/a7dd4b35e0e8d4610612b64250c67992119637c3))


### Reverts

* **skills:** rotifer-guide keeps its slug — the bare name is a package ([#299](https://github.com/rotifer-protocol/rotifer-playground/issues/299)) ([355a893](https://github.com/rotifer-protocol/rotifer-playground/commit/355a89364b8c73c2256e2f7d45912f386cc1b025))

## [0.22.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.22.0...v0.22.1) (2026-08-29)


### Bug Fixes

* **arena:** watch reads the tiered leaderboard, and the raw path is gone ([#285](https://github.com/rotifer-protocol/rotifer-playground/issues/285)) ([7ed7881](https://github.com/rotifer-protocol/rotifer-playground/commit/7ed7881692a9607c694107a1d0a9c841a12555a8))
* **chat:** stop caching generations the model never finished ([#287](https://github.com/rotifer-protocol/rotifer-playground/issues/287)) ([452706b](https://github.com/rotifer-protocol/rotifer-playground/commit/452706b4def1def198f2ae87156b27da5bbd4f8e))
* **supabase:** declare the chat function's verify_jwt in config, not in flags ([#288](https://github.com/rotifer-protocol/rotifer-playground/issues/288)) ([05a8646](https://github.com/rotifer-protocol/rotifer-playground/commit/05a86462952850004072b5571095f9a37723bc4b))

## [0.22.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.21.1...v0.22.0) (2026-08-29)


### Features

* hybrid host functions — rotifer.net/kv/env capability modules (nonstandard preview) ([#279](https://github.com/rotifer-protocol/rotifer-playground/issues/279)) ([f099163](https://github.com/rotifer-protocol/rotifer-playground/commit/f09916378a96bfe5447ca9dab40510758aa315c3))


### Bug Fixes

* **arena:** stop failing compute-heavy genes on our own fuel constant ([#277](https://github.com/rotifer-protocol/rotifer-playground/issues/277)) ([081ba12](https://github.com/rotifer-protocol/rotifer-playground/commit/081ba1274e27c00f4e5f562b67c370a9075e11e9))

## [0.21.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.21.0...v0.21.1) (2026-08-24)


### Bug Fixes

* **test:** stop chdir-ing in L0 gate tests so mutation testing can run again ([#272](https://github.com/rotifer-protocol/rotifer-playground/issues/272)) ([39c82d8](https://github.com/rotifer-protocol/rotifer-playground/commit/39c82d8c181dee344cbd4c5c4cbdef0910190ec9))

## [0.21.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.20.0...v0.21.0) (2026-08-23)


### Features

* **cloud:** put the Chinese disclosure where the disclosure lives ([#265](https://github.com/rotifer-protocol/rotifer-playground/issues/265)) ([bcd29df](https://github.com/rotifer-protocol/rotifer-playground/commit/bcd29df2b18c58eef7cef6c92317fe3598af351d))
* **profiles:** hold the disclosure's translations where the disclosure lives ([#263](https://github.com/rotifer-protocol/rotifer-playground/issues/263)) ([4f2a373](https://github.com/rotifer-protocol/rotifer-playground/commit/4f2a3732bb7bf91d43ada99962c6b2caac0b848a))


### Bug Fixes

* **engines:** state the Node floor the CLI already has ([#269](https://github.com/rotifer-protocol/rotifer-playground/issues/269)) ([370e550](https://github.com/rotifer-protocol/rotifer-playground/commit/370e55006c2f7284fafc7df65a688b56e4ee837f))
* **init:** ship the gene the recommended first command depends on ([#268](https://github.com/rotifer-protocol/rotifer-playground/issues/268)) ([d579f23](https://github.com/rotifer-protocol/rotifer-playground/commit/d579f239c2c2744b60c2300d81b0bd305973594e))
* **l0:** judge provenance by who wrote the manifest, not by whether one exists ([#267](https://github.com/rotifer-protocol/rotifer-playground/issues/267)) ([10d53ca](https://github.com/rotifer-protocol/rotifer-playground/commit/10d53ca9869355b335ce10b650fddd5bd7bc6275))

## [0.20.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.19.2...v0.20.0) (2026-08-21)


### Features

* **skills:** give the three published Skills a public home ([#254](https://github.com/rotifer-protocol/rotifer-playground/issues/254)) ([e412b82](https://github.com/rotifer-protocol/rotifer-playground/commit/e412b8276339b017536198def73da7a49909a02d))
* **skills:** publish the Gene manual the other three point at ([#258](https://github.com/rotifer-protocol/rotifer-playground/issues/258)) ([caaee46](https://github.com/rotifer-protocol/rotifer-playground/commit/caaee46e48df2bd4f17d505d66a8193123fc5952))


### Bug Fixes

* **plugins:** Cursor was the last host calling the bundle something else ([#259](https://github.com/rotifer-protocol/rotifer-playground/issues/259)) ([b8dcb7a](https://github.com/rotifer-protocol/rotifer-playground/commit/b8dcb7a72648961341280395420cb2cfb14e368a))
* **readme:** the freshness check I added had no exit ([#260](https://github.com/rotifer-protocol/rotifer-playground/issues/260)) ([28947be](https://github.com/rotifer-protocol/rotifer-playground/commit/28947bea7e951c2731becb4cfb157158d373c063))
* **readme:** the Status line said v0.10.1 while npm served 0.19.2 ([#257](https://github.com/rotifer-protocol/rotifer-playground/issues/257)) ([7109596](https://github.com/rotifer-protocol/rotifer-playground/commit/710959675dc5e4278152e9998813c895aa997f94))

## [0.19.2](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.19.1...v0.19.2) (2026-08-21)


### Bug Fixes

* **cloud:** unpublish never once worked, and now it is on the record ([#249](https://github.com/rotifer-protocol/rotifer-playground/issues/249)) ([5f1c2a5](https://github.com/rotifer-protocol/rotifer-playground/commit/5f1c2a575496d3cde5196a617cf3c191d9fc30f9))
* **l0:** judge by provenance when the gate cannot run, and cover the last paths ([#251](https://github.com/rotifer-protocol/rotifer-playground/issues/251)) ([4490211](https://github.com/rotifer-protocol/rotifer-playground/commit/449021140c38a4e136775a0b3e88831f2ab9b54a))
* **l0:** move the gate onto the Sandbox trait and cover genome + agent paths ([#248](https://github.com/rotifer-protocol/rotifer-playground/issues/248)) ([f7c6c83](https://github.com/rotifer-protocol/rotifer-playground/commit/f7c6c83645f9079891d727130e00553f34b773fb))
* **l0:** run the L0 gate on the Node.js fallback path too ([#247](https://github.com/rotifer-protocol/rotifer-playground/issues/247)) ([a1bac93](https://github.com/rotifer-protocol/rotifer-playground/commit/a1bac937149b36a8901b88fd7200f408512f7fec))
* **plugins:** the bundled evolve skill was wearing a published skill's name ([#243](https://github.com/rotifer-protocol/rotifer-playground/issues/243)) ([56f118e](https://github.com/rotifer-protocol/rotifer-playground/commit/56f118e4f3e4089b527d7ee809acaa5cf5b422e8))
* **plugins:** the CodeBuddy listing named the box after one thing inside it ([#250](https://github.com/rotifer-protocol/rotifer-playground/issues/250)) ([18e7de8](https://github.com/rotifer-protocol/rotifer-playground/commit/18e7de88b0449a4755da10024b545570bf069831))
* **release:** ask GitHub whether the PR can merge, instead of recomputing it ([#245](https://github.com/rotifer-protocol/rotifer-playground/issues/245)) ([2e1604e](https://github.com/rotifer-protocol/rotifer-playground/commit/2e1604e00e3f7cf0117b2df116c1212d8bc9bf3d))
* **test:** ask the loader, don't guess the platform package name ([#253](https://github.com/rotifer-protocol/rotifer-playground/issues/253)) ([2561810](https://github.com/rotifer-protocol/rotifer-playground/commit/2561810c2f25640d6633656f7da3f3b43a91a721))

## [0.19.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.19.0...v0.19.1) (2026-08-20)


### Bug Fixes

* **release:** wait for every required check, not just the ones that reported ([#242](https://github.com/rotifer-protocol/rotifer-playground/issues/242)) ([2ea00ee](https://github.com/rotifer-protocol/rotifer-playground/commit/2ea00ee0f298a85f6f2661cccb6ceada3909b0c1))
* **test:** the window fixtures assumed the lockfile was not in the window ([#240](https://github.com/rotifer-protocol/rotifer-playground/issues/240)) ([4369d77](https://github.com/rotifer-protocol/rotifer-playground/commit/4369d77e52c1864ba7c9cf6dac810d5f493c5e51))

## [0.19.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.18.0...v0.19.0) (2026-08-20)


### Features

* **identity:** move the official genes to an account someone can sign in to ([#234](https://github.com/rotifer-protocol/rotifer-playground/issues/234)) ([c43c843](https://github.com/rotifer-protocol/rotifer-playground/commit/c43c84365725dda625d8796d2ff51e39bb2f83e4))


### Bug Fixes

* **arena:** a sandbox run is not enough to call a score measured ([#233](https://github.com/rotifer-protocol/rotifer-playground/issues/233)) ([768dd68](https://github.com/rotifer-protocol/rotifer-playground/commit/768dd68f55682f3c9003007b7e1fceca24709077))
* **identity:** the ownership move also trips the version-chain guard ([#236](https://github.com/rotifer-protocol/rotifer-playground/issues/236)) ([f8c5340](https://github.com/rotifer-protocol/rotifer-playground/commit/f8c534010192643bce91252bd520afd6f25e068d))
* **reputation:** an owner who loses every gene keeps a ghost score ([#237](https://github.com/rotifer-protocol/rotifer-playground/issues/237)) ([89cb647](https://github.com/rotifer-protocol/rotifer-playground/commit/89cb647649b173e4b65225e93e6175672f0a3547))

## [0.18.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.17.0...v0.18.0) (2026-08-20)


### Features

* **arena:** a leaderboard that says what it knows ([#226](https://github.com/rotifer-protocol/rotifer-playground/issues/226)) ([9732a41](https://github.com/rotifer-protocol/rotifer-playground/commit/9732a41de573adb4a3ca0e744c072dd5244f9ab7))


### Bug Fixes

* **reputation:** R(g) stops spending scores the board already withheld ([#228](https://github.com/rotifer-protocol/rotifer-playground/issues/228)) ([5901cec](https://github.com/rotifer-protocol/rotifer-playground/commit/5901cec700c830c6333f1a0b441c02dcd84198f1))

## [0.17.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.16.0...v0.17.0) (2026-08-19)


### Features

* **arena:** apply the invalidation criteria to the board ([#224](https://github.com/rotifer-protocol/rotifer-playground/issues/224)) ([607a2fe](https://github.com/rotifer-protocol/rotifer-playground/commit/607a2febaf6c8b0fe11cb6c062ae307201f2b144))
* **arena:** carry base_fitness and the discount, and stop holding Hybrid to an artifact ([#220](https://github.com/rotifer-protocol/rotifer-playground/issues/220)) ([6fcc73d](https://github.com/rotifer-protocol/rotifer-playground/commit/6fcc73dfbfd4fee07858f8834aa4311a46dd894c))
* **arena:** give legacy rows the provenance their numbers can prove ([#223](https://github.com/rotifer-protocol/rotifer-playground/issues/223)) ([10fb0d4](https://github.com/rotifer-protocol/rotifer-playground/commit/10fb0d4eb63d77e14d6e06a8d93b6fa09ad0513e))
* **cli:** compile honours declared fidelity; F(g) carries the discount it owed ([#222](https://github.com/rotifer-protocol/rotifer-playground/issues/222)) ([ac7d21b](https://github.com/rotifer-protocol/rotifer-playground/commit/ac7d21b4fccd455decedd0578061bb036a85a972))

## [0.16.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.15.0...v0.16.0) (2026-08-19)


### Features

* **arena:** the invalidation criteria, as code anyone can run ([#214](https://github.com/rotifer-protocol/rotifer-playground/issues/214)) ([4719278](https://github.com/rotifer-protocol/rotifer-playground/commit/47192784670602907e5d8810ed01e07822f97978))
* **cli:** rotifer unpublish — let an author take a version down ([#217](https://github.com/rotifer-protocol/rotifer-playground/issues/217)) ([d8f411f](https://github.com/rotifer-protocol/rotifer-playground/commit/d8f411faa257aa46a486cb5fd5dc73dde403d34e))
* **telemetry:** publish the evidence that would show double-counting returning ([#218](https://github.com/rotifer-protocol/rotifer-playground/issues/218)) ([46e5122](https://github.com/rotifer-protocol/rotifer-playground/commit/46e5122b44ab83fa4c4cfa1936b361879b409973))


### Bug Fixes

* **genes:** make the bundled corpus compilable again ([#216](https://github.com/rotifer-protocol/rotifer-playground/issues/216)) ([c7b018f](https://github.com/rotifer-protocol/rotifer-playground/commit/c7b018f2014086b183d4b66dfe42edd16b6e256a))

## [0.15.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.14.1...v0.15.0) (2026-08-18)


### Features

* **arena:** publish the per-run evidence behind a score ([#212](https://github.com/rotifer-protocol/rotifer-playground/issues/212)) ([1b94a95](https://github.com/rotifer-protocol/rotifer-playground/commit/1b94a9587a6e4262b56e34d77e9ce17e25193a95))
* **arena:** write paths declare how a score was measured, server attests what it can ([#210](https://github.com/rotifer-protocol/rotifer-playground/issues/210)) ([618d51d](https://github.com/rotifer-protocol/rotifer-playground/commit/618d51d1772fcf3795404146e47f4f3a5fe51bc7))
* **db:** give arena_entries provenance and invalidation columns ([#208](https://github.com/rotifer-protocol/rotifer-playground/issues/208)) ([7308f97](https://github.com/rotifer-protocol/rotifer-playground/commit/7308f9722a4ec39a8fd24c0913dc3ebb9ff1fb97))


### Bug Fixes

* **db:** make log_gene_invocation idempotent within 5 seconds ([#204](https://github.com/rotifer-protocol/rotifer-playground/issues/204)) ([0ffc92f](https://github.com/rotifer-protocol/rotifer-playground/commit/0ffc92ff373cfaeaa3229c911d934a52b50918cb))
* **plugin:** lead both dsh rows with the brand ([#209](https://github.com/rotifer-protocol/rotifer-playground/issues/209)) ([dcaf01b](https://github.com/rotifer-protocol/rotifer-playground/commit/dcaf01b9704df4b17f852a5b14c463931c4d8e09))
* **test:** stop the suite reading and deleting the runner's credentials ([#211](https://github.com/rotifer-protocol/rotifer-playground/issues/211)) ([dbd895f](https://github.com/rotifer-protocol/rotifer-playground/commit/dbd895f599892b80f1846d71135a246902013cdc))

## [0.14.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.14.0...v0.14.1) (2026-08-18)


### Bug Fixes

* **plugin:** give the dsh bundle an install command that works ([#202](https://github.com/rotifer-protocol/rotifer-playground/issues/202)) ([adf7bc3](https://github.com/rotifer-protocol/rotifer-playground/commit/adf7bc3478303cabc5cd61f5a2b8364887ac2b90))

## [0.14.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.13.1...v0.14.0) (2026-08-18)


### Features

* **plugin:** ship the same plugin to DeepSeek Harness as a declarative bundle ([#200](https://github.com/rotifer-protocol/rotifer-playground/issues/200)) ([14ca37a](https://github.com/rotifer-protocol/rotifer-playground/commit/14ca37a5efcc7a50fefecf00d30bb6832d34dcb6))

## [0.13.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.13.0...v0.13.1) (2026-08-18)


### Bug Fixes

* **cli:** a test run must not report Gene invocations to production ([#197](https://github.com/rotifer-protocol/rotifer-playground/issues/197)) ([a928f05](https://github.com/rotifer-protocol/rotifer-playground/commit/a928f05a30f6d551f8128de0e867d4c6b1afe775))
* **deps:** update h2 to 0.4.16 for RUSTSEC-2026-0258 ([#196](https://github.com/rotifer-protocol/rotifer-playground/issues/196)) ([70dcafd](https://github.com/rotifer-protocol/rotifer-playground/commit/70dcafd63199fd14282e9bfd5d5e6f6d5fb51c27))
* **plugin:** carry the display name in the manifest instead of a publish flag ([#195](https://github.com/rotifer-protocol/rotifer-playground/issues/195)) ([1464415](https://github.com/rotifer-protocol/rotifer-playground/commit/14644150ed7f0c738071c1513e3fee6e08aa011f))

## [0.13.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.12.0...v0.13.0) (2026-08-18)


### Features

* **plugin:** pin and narrow the MCP launch, and publish the same plugin to ClawHub ([#188](https://github.com/rotifer-protocol/rotifer-playground/issues/188)) ([45fd590](https://github.com/rotifer-protocol/rotifer-playground/commit/45fd59043e18206aa5e27525ffc50242028788f9))


### Bug Fixes

* **cli:** let the invocation report settle before process.exit kills it ([#192](https://github.com/rotifer-protocol/rotifer-playground/issues/192)) ([de15509](https://github.com/rotifer-protocol/rotifer-playground/commit/de15509ca2f16606d47ddcdf0044be798c15b58b))
* **db:** mirror migration 20260630123659, applied to production outside this repo ([#187](https://github.com/rotifer-protocol/rotifer-playground/issues/187)) ([bc45d7b](https://github.com/rotifer-protocol/rotifer-playground/commit/bc45d7b385d219e7f660016cf7cd5a167cf2db94))
* **plugin:** put the OpenClaw declaration where OpenClaw reads it ([#190](https://github.com/rotifer-protocol/rotifer-playground/issues/190)) ([5f6890a](https://github.com/rotifer-protocol/rotifer-playground/commit/5f6890a8e5f9a601548e8f61e3a83b842b63f16c))

## [0.12.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.11.0...v0.12.0) (2026-08-17)


### Features

* **cli:** record Cloud-installed Gene executions as invocations ([#181](https://github.com/rotifer-protocol/rotifer-playground/issues/181)) ([e0bfffb](https://github.com/rotifer-protocol/rotifer-playground/commit/e0bfffb4b47eb275489f9c6edde0b37959e76d97))


### Bug Fixes

* **arena:** a run only counts as successful when its output honours outputSchema ([#182](https://github.com/rotifer-protocol/rotifer-playground/issues/182)) ([acd74e8](https://github.com/rotifer-protocol/rotifer-playground/commit/acd74e83dcf9ea1d637896b5b0479707e34106db))
* **deps:** restore the four 0.11.0 optional-dependency entries in package-lock ([#185](https://github.com/rotifer-protocol/rotifer-playground/issues/185)) ([8da273c](https://github.com/rotifer-protocol/rotifer-playground/commit/8da273c8d6d04d240caa72b4b3a95249d2c445b4))

## [0.11.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.10.2...v0.11.0) (2026-08-17)


### Features

* **cli:** rotifer rollback and rotifer uninstall ([#179](https://github.com/rotifer-protocol/rotifer-playground/issues/179)) ([e2accb9](https://github.com/rotifer-protocol/rotifer-playground/commit/e2accb9177fda91d5e96ac6f0ebc1d2404b75bef))
* **npm:** reserve the unscoped 'rotifer' name ([#176](https://github.com/rotifer-protocol/rotifer-playground/issues/176)) ([dc9ecbf](https://github.com/rotifer-protocol/rotifer-playground/commit/dc9ecbfed0320359a0e806bcab161bd6ab379fe7))


### Bug Fixes

* **ci:** drop registry-url so the reservation publish can use OIDC ([#177](https://github.com/rotifer-protocol/rotifer-playground/issues/177)) ([c05e1a5](https://github.com/rotifer-protocol/rotifer-playground/commit/c05e1a597eddc24a4241e7c65253e1a13d3510f7))
* **ci:** keep the lockfiles in step with release-please bumps ([#173](https://github.com/rotifer-protocol/rotifer-playground/issues/173)) ([33a7e42](https://github.com/rotifer-protocol/rotifer-playground/commit/33a7e4259ca70d0ab09a3739ed99da58c5331e30))
* **supabase:** cast before comparing uuid to text in the arena total_calls trigger ([#180](https://github.com/rotifer-protocol/rotifer-playground/issues/180)) ([22e5941](https://github.com/rotifer-protocol/rotifer-playground/commit/22e594115b5080a06313ca50f3e3e031507e6128))

## [0.10.2](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.10.1...v0.10.2) (2026-08-14)


### Bug Fixes

* **release:** stop VS Code-only changes from bumping the npm package ([#166](https://github.com/rotifer-protocol/rotifer-playground/issues/166)) ([ae256d6](https://github.com/rotifer-protocol/rotifer-playground/commit/ae256d6eb939de50d28704d17cfdc5945702eb27))
* **sandbox:** reject artifacts with an async express() at runtime ([#169](https://github.com/rotifer-protocol/rotifer-playground/issues/169)) ([338322f](https://github.com/rotifer-protocol/rotifer-playground/commit/338322fcc296fe190c4301f5adf09344ed46b5a7))

## [0.10.1](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.10.0...v0.10.1) (2026-08-11)


### Bug Fixes

* **deps:** sync package-lock to the 0.10.0 platform packages ([#157](https://github.com/rotifer-protocol/rotifer-playground/issues/157)) ([78fa0cb](https://github.com/rotifer-protocol/rotifer-playground/commit/78fa0cb8a36819a28f95eea66f670ebf6153f878))
* **release:** make the package-lock sync PR actually open, and fail loudly if it cannot ([#159](https://github.com/rotifer-protocol/rotifer-playground/issues/159)) ([e297ef8](https://github.com/rotifer-protocol/rotifer-playground/commit/e297ef8014552fbcdea75822f9d1cb8ad393f764))

## [0.10.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.9.0...v0.10.0) (2026-08-10)


### Features

* **ci:** upload npm audit advisory detail to findings column ([#131](https://github.com/rotifer-protocol/rotifer-playground/issues/131)) ([367f89b](https://github.com/rotifer-protocol/rotifer-playground/commit/367f89b271d70d470783757664f89b8025ce0ea2))
* **p2p:** Identify + connection/memory limits (Milestone B foundations) ([#114](https://github.com/rotifer-protocol/rotifer-playground/issues/114)) ([20258cd](https://github.com/rotifer-protocol/rotifer-playground/commit/20258cdb41dbcb52bd5269fd5ec962c9c9e2b411))
* **p2p:** remember peers across restarts so bootstrap stops being critical ([#155](https://github.com/rotifer-protocol/rotifer-playground/issues/155)) ([b413f0f](https://github.com/rotifer-protocol/rotifer-playground/commit/b413f0f23d49969649488279e8d71f3816a330aa))


### Bug Fixes

* **chat:** cap paper chunks in RAG context so canonical docs keep their slots ([#123](https://github.com/rotifer-protocol/rotifer-playground/issues/123)) ([88dff20](https://github.com/rotifer-protocol/rotifer-playground/commit/88dff20f9148f7d6cddd4875042ae5ae6493a615))
* **chat:** dedupe bilingual twins so they stop burning the non-doc cap ([#146](https://github.com/rotifer-protocol/rotifer-playground/issues/146)) ([d434a7b](https://github.com/rotifer-protocol/rotifer-playground/commit/d434a7b3b9fd1f7b3d48eb0481dd77f153e82b55))
* **chat:** generalise context cap from papers to all non-doc sources ([#124](https://github.com/rotifer-protocol/rotifer-playground/issues/124)) ([7439467](https://github.com/rotifer-protocol/rotifer-playground/commit/7439467ab15e09e169f7fe9a0b176670f63805bc))
* **deps:** bump crossbeam-epoch to 0.9.20 for RUSTSEC-2026-0204 ([#147](https://github.com/rotifer-protocol/rotifer-playground/issues/147)) ([ba0ee3f](https://github.com/rotifer-protocol/rotifer-playground/commit/ba0ee3f862259851db9a9308515379e278edd4e0))
* **deps:** bump quinn-proto to 0.11.15 (RUSTSEC-2026-0185) ([#116](https://github.com/rotifer-protocol/rotifer-playground/issues/116)) ([a0b8d7b](https://github.com/rotifer-protocol/rotifer-playground/commit/a0b8d7bbed90a6ef8b966c8b1cda3a855ef0c6f4))
* **p2p:** drop the unresolvable /dns4/ bootstrap default ([#153](https://github.com/rotifer-protocol/rotifer-playground/issues/153)) ([3fd42a6](https://github.com/rotifer-protocol/rotifer-playground/commit/3fd42a69a44c2f4d7b22a4f9cda8907bc6be43ea))

## [0.9.0](https://github.com/rotifer-protocol/rotifer-playground/compare/v0.8.6...v0.9.0) (2026-06-22)


### Features

* **cli:** add `rotifer doctor` toolchain health command (R5) ([049df01](https://github.com/rotifer-protocol/rotifer-playground/commit/049df012365e990cacd7bde1b909ca73485fc771))
* **migrations:** Sprint C Phase 4 — content_hash server-side validation ([b14740e](https://github.com/rotifer-protocol/rotifer-playground/commit/b14740e7c5c68dbae2297ec251d251ad063b8c11))
* **migrations:** Sprint C Phase 5 — protocol consistency v09 baseline ([6d40b06](https://github.com/rotifer-protocol/rotifer-playground/commit/6d40b0686fd31ed69de1e8545f318937670e5a24))
* **migrations:** Sprint C Phase 6a — downloads RLS hardening ([901263a](https://github.com/rotifer-protocol/rotifer-playground/commit/901263a9d737cb66db5900f241f237b50d4fc655))
* **network:** run a real libp2p node from the CLI (phase 1) ([#80](https://github.com/rotifer-protocol/rotifer-playground/issues/80)) ([1fe6f29](https://github.com/rotifer-protocol/rotifer-playground/commit/1fe6f29035f7be13c96ab5b1b416d72d7636483d))
* **network:** run the P2P node as a background daemon with a local control channel (phase 2) ([#81](https://github.com/rotifer-protocol/rotifer-playground/issues/81)) ([710a4b4](https://github.com/rotifer-protocol/rotifer-playground/commit/710a4b4cc85c510ba28aa385e90ccd372832ba94))
* **p2p:** implement application-layer security primitives (flood/replay/eclipse/sybil) ([#82](https://github.com/rotifer-protocol/rotifer-playground/issues/82)) ([a0f8a7e](https://github.com/rotifer-protocol/rotifer-playground/commit/a0f8a7e5641cabd011b76ff9f58604b32df1b0ac))
* **p2p:** LAN demo plumbing — configurable listen host (--host) + announcement propagation (`network received`) ([#87](https://github.com/rotifer-protocol/rotifer-playground/issues/87)) ([d94f540](https://github.com/rotifer-protocol/rotifer-playground/commit/d94f54015c1d660ba5f404cc99f03f13d4fd7842))
* **p2p:** real libp2p networking — identity, swarm, Kademlia DHT, GossipSub ([#74](https://github.com/rotifer-protocol/rotifer-playground/issues/74)) ([59573f3](https://github.com/rotifer-protocol/rotifer-playground/commit/59573f38d13e47d854109b4bfaab626b03b9e9ca))
* **p2p:** verify message signatures + authenticate gossip publishers (§3.2 iteration 2) ([#83](https://github.com/rotifer-protocol/rotifer-playground/issues/83)) ([44a5c66](https://github.com/rotifer-protocol/rotifer-playground/commit/44a5c662905b502d73f5a99b3c6d27a7240e0851))
* **p2p:** wire the per-peer rate limiter into the live gossip receive path (§3.2 iteration 3) ([#84](https://github.com/rotifer-protocol/rotifer-playground/issues/84)) ([027e322](https://github.com/rotifer-protocol/rotifer-playground/commit/027e3227e0188c489314feeb1fd9154a516b5d09))
* **phenotype:** add Hybrid Fidelity types — externalDependencies / simulationSpec / degradationSpec + FIDELITY_DISCOUNT (v0.9 §3.11) ([9403f5b](https://github.com/rotifer-protocol/rotifer-playground/commit/9403f5b1a8b6820f006fb6283bcf431530197171))
* **phenotype:** align gene transparency field to spec §4.2 (F8, §3.3) ([#86](https://github.com/rotifer-protocol/rotifer-playground/issues/86)) ([c725c2f](https://github.com/rotifer-protocol/rotifer-playground/commit/c725c2f95eee5efc5d2f596755d6039d2f0a0a08))
* **phenotype:** validator + shared types + publish/agent-list updates ([22f2ca8](https://github.com/rotifer-protocol/rotifer-playground/commit/22f2ca8a33ef1f385ea5f4917fc2a42b5bb36623))
* **publish:** auto V(g) badge upload + --skip-vg flag (Phase 1) ([4c47cce](https://github.com/rotifer-protocol/rotifer-playground/commit/4c47ccebc49f1c342c9b915b2cd4ded8c494b29e))
* **supabase:** close v0.9 stage-2 B-R6 — pgTAP all-green + TS E2E live + CI blocking ([242e413](https://github.com/rotifer-protocol/rotifer-playground/commit/242e4138a5b862ce2f282896f9c7d6f88577bd50))
* **supabase:** impl compute_path_diversity (v0.9 stage 2 B-R5, Ramanujan R1) ([c93950f](https://github.com/rotifer-protocol/rotifer-playground/commit/c93950f5f43661aa51867a3a3e640a2ba390eca1))
* **supabase:** impl get_display_fitness + get_display_weight (v0.9 stage 2 B-R3+R4) ([5e4b0e1](https://github.com/rotifer-protocol/rotifer-playground/commit/5e4b0e125b79e7e5dc4fca01be5ec41a695e84dc))
* **supabase:** impl reset_season() RPC + activate pg_cron (v0.9 stage 2) ([2616878](https://github.com/rotifer-protocol/rotifer-playground/commit/261687814c02f370beb792a39551169f79d0ae7a))
* **v0.8.8 §3.4 §3.7:** default-publish config + V(g) gate coverage ([c7983de](https://github.com/rotifer-protocol/rotifer-playground/commit/c7983de4a0f2f0ce973344d5eb6130f1e81dd4bd))


### Bug Fixes

* align degradationBehavior + failureSemantics with Rust IR PascalCase 5 enum ([099540c](https://github.com/rotifer-protocol/rotifer-playground/commit/099540c49969f86894297a00c1e6bfa42c7d0a94))
* **auth:** bind the CLI login callback to the allow-listed localhost:9876 ([#77](https://github.com/rotifer-protocol/rotifer-playground/issues/77)) ([b6179b4](https://github.com/rotifer-protocol/rotifer-playground/commit/b6179b4d046ff96a204fdb42e2225a7844027d1d))
* **cli/versions:** accept @owner/name single-arg form for ref-syntax parity ([95298b8](https://github.com/rotifer-protocol/rotifer-playground/commit/95298b86819d3a6d7d6fb073d8cdf2161c3c6b6d))
* **cli:** parse @owner/name in gene refs + route reputation + refresh whoami ([460225e](https://github.com/rotifer-protocol/rotifer-playground/commit/460225ec40ca6b4691e3f891adfd74c9a210bf00))
* **cloud/badge:** align uploadSafetyBadge URL with worker /safety route ([848c571](https://github.com/rotifer-protocol/rotifer-playground/commit/848c5714394b4a49f091cac00fe7e61c204b2bba))
* **compile:** async-express guard at compile time + offline toolchain preflight ([#57](https://github.com/rotifer-protocol/rotifer-playground/issues/57), [#58](https://github.com/rotifer-protocol/rotifer-playground/issues/58)) ([c690a9a](https://github.com/rotifer-protocol/rotifer-playground/commit/c690a9a7643024b5eff736f91042c63f4cc9ca02))
* **db:** make search_path pin migration replay-safe ([bc1828e](https://github.com/rotifer-protocol/rotifer-playground/commit/bc1828e25880f74d2fa6bdf729f4fd6daf8f74de))
* **db:** unfreeze reputation cron silent failure ([b0c7fc3](https://github.com/rotifer-protocol/rotifer-playground/commit/b0c7fc3b94519deea2125ed9a5ad2aabd03a60d9))
* **deps:** align @napi-rs/cli constraint to ^3.7.0 to match lockfile ([#54](https://github.com/rotifer-protocol/rotifer-playground/issues/54)) ([dada9f7](https://github.com/rotifer-protocol/rotifer-playground/commit/dada9f73aac97d914404862c377d4812026f71b7)), closes [#52](https://github.com/rotifer-protocol/rotifer-playground/issues/52)
* **deps:** upgrade wasmtime 42.0.2 -&gt; 43.0.2 (RUSTSEC-2026-0114) ([20bb434](https://github.com/rotifer-protocol/rotifer-playground/commit/20bb4343821ef760a3754a7e010f83bdd818adb2))
* **genes:** polymarket-scanner transparency "Open" → "OPEN" (v0.3.1, F8) ([#105](https://github.com/rotifer-protocol/rotifer-playground/issues/105)) ([894db2d](https://github.com/rotifer-protocol/rotifer-playground/commit/894db2d29112e25719197c4618494a76c5bc00bf))
* **hello:** block incompatible fallback genome for web3 template ([6e24098](https://github.com/rotifer-protocol/rotifer-playground/commit/6e24098267fed0e8d9d7c887e7f63bc21effc300))
* **phenotype:** widen readonly enum arrays for .includes() type compat ([a762070](https://github.com/rotifer-protocol/rotifer-playground/commit/a762070487ecf45780877fe841e2bc2be7058b62))
* **release:** cover the 3 stale version surfaces in release-please ([#108](https://github.com/rotifer-protocol/rotifer-playground/issues/108)) ([5a5d75b](https://github.com/rotifer-protocol/rotifer-playground/commit/5a5d75b4788c2e772db04c1ad255821e85424062))
* **sandbox:** surface guest stderr on WASM trap (R4) ([95a529b](https://github.com/rotifer-protocol/rotifer-playground/commit/95a529bba601021285ff83455cb848502ea72a56))
* **supabase:** unblock publish — qualify digest() + degrade hash mismatch to warning ([98d1fd5](https://github.com/rotifer-protocol/rotifer-playground/commit/98d1fd5c4a2796139e5664663345ad1927702fe9))
* **vscode:** use vortex logo for plugin icons ([e95731e](https://github.com/rotifer-protocol/rotifer-playground/commit/e95731ea1a763463001399993614b58b5fb249c1))
* **wrap:** route validation errors through structured formatter, no stack-trace leak ([#55](https://github.com/rotifer-protocol/rotifer-playground/issues/55)) ([e705323](https://github.com/rotifer-protocol/rotifer-playground/commit/e70532362c5d1a4591a429ef75cb1e1afed1ec0c)), closes [#51](https://github.com/rotifer-protocol/rotifer-playground/issues/51)

## [0.8.6] - 2026-04-16

### Fixed

- **Javy async Gene WASM trap** — `express()` returning a Promise now produces a clear error message instead of an opaque "Pending jobs in the event queue" WASM trap ([#29](https://github.com/rotifer-protocol/rotifer-playground/pull/29))
- **Compile cache ignoring source changes** — `rotifer compile` now prefers TypeScript/JavaScript source files over a stale `gene.wasm`; previously, the existing WASM was reused even after source edits ([#29](https://github.com/rotifer-protocol/rotifer-playground/pull/29))
- **irHash serialization mismatch** — phenotype `irHash` field is now stripped before passing to the native Rust binding, preventing serde deserialization failures on the native execution path ([#29](https://github.com/rotifer-protocol/rotifer-playground/pull/29))
- **WASM sandbox fuel exhaustion** — default `max_fuel` increased from 1M to 500M; default memory raised to 256 MiB; timeout extended to 60s — Javy/QuickJS Genes no longer hit "fuel exhausted" on trivial workloads ([#29](https://github.com/rotifer-protocol/rotifer-playground/pull/29))

### Added

- **Native addon distribution** — prebuilt native bindings are now shipped via platform-specific npm packages (`@rotifer/playground-darwin-arm64`, `-darwin-x64`, `-linux-x64-gnu`, `-win32-x64-msvc`); `npm install` automatically pulls the correct binary for the user's platform ([#28](https://github.com/rotifer-protocol/rotifer-playground/issues/28))
- **`napi-build.yml` reusable workflow** — 4-platform matrix build for native addons (macOS ARM/x64, Linux x64, Windows x64)
- **`sync:native-versions` script** — one-command version sync across all platform packages
- **Version alignment checks** — `verify:versions` now validates platform package versions and `optionalDependencies` consistency

### Changed

- Release pipeline now builds and publishes native addons before the main package (`native-build → publish-native → publish`)
- CI `rust-check` job now verifies napi compilation with `@napi-rs/cli` instead of `cargo build`

## [0.8.5] - 2026-04-08

### Changed

- **Public release-line consolidation** — aligned the CLI package with the current public `v0.8.5` release line across rotifer.dev, IDE/plugin distribution surfaces, and MCP installation metadata
- **Shipped v0.8.x surface clarified** — current release messaging now reflects the already-shipped Skill→Gene migration path, CLI UX refresh, version update notifications, and related ecosystem-facing improvements from the `v0.8.x` cycle
- **Reserved version gap documented** — `v0.8.2` to `v0.8.4` remain reserved internal iteration numbers rather than retroactively published public releases

## [0.8.1] - 2026-03-27

### Added

- **API Apocalypse experiment** — chaos engineering benchmark proving fitness-based auto-failover: Rotifer Agent 83.3% source uptime vs Baseline 33.3% (2.5x improvement, 0 human intervention)
- **DomainFailoverEngine** — L2 Calibration auto-failover integrated into core runtime with TryPool composition type
- **`rotifer wrap --from-clawhub`** — one-command Skill→Gene migration tool (100% coverage on Top 50 ClawHub Skills)
- **V(g) Top 50 scan report** — automated quality analysis of ClawHub ecosystem (38,141 Skills, 25M downloads)
- **AI documentation quality** — 19-question Golden QA test suite + LLM-as-Judge evaluator with CI integration
- 6 weather parser genes for experiment (3 sources × 2 format versions)
- SVG animation generator with rotifer.dev design system alignment
- Experiment results with 3 reproducible runs

### Changed

- **Reputation model alignment** — cold-start `R(g)` now uses phase-based weights (W0/W1/W2) instead of a fixed 0.5/0.3/0.2 split
- **Creator reputation** — now uses a diminishing-returns weighted sum of positive gene reputations, instead of a plain average
- **Arena safety scoring** — `V(g)` now incorporates the shipped static security scanner (`Security_Leak_Risk`) during `arena submit`

## [0.8.0] - 2026-02-17

### Added

- **Supabase deep security audit** — RLS validation, API auth bypass testing, Edge Function permission boundaries across all v0.7 attack surfaces
- **WASM malicious payload protection** — IR upload payload validation (size limits, magic bytes verification, custom section whitelist)
- **IR sandbox escape testing** — 15+ WASM security tests (memory OOB, infinite loops, host function abuse, resource exhaustion)
- **P2P Protocol RFC** — complete design document covering transport, discovery, messaging, security model, and Cloud binding collaboration
- **Security Checklist mechanism** — reusable version-level security checklist template integrated into CI and release flow
- **Epoch automation** — pg_cron daily reputation computation + monthly decay trigger with idempotent `compute_all_reputations()` RPC
- **ContributionMetrics data model** — anti-manipulation ready contribution tracking (`gene_invocation_log`, `gene_contribution_metrics`)
- **V(g) Security Leak Risk data collection** — leak risk scoring pipeline for badge system
- **LLM-Native Gene Phenotype standard** — Prompt Gene + Guard Gene phenotype definitions
- **Evolution API Level 1.5** — Gene recommendation + Arena observability REST endpoints
- **V(g) Safety Badge data pipeline** — automated safety badge generation and caching
- **AI documentation assistant** — RAG-powered chat component on rotifer.dev with rate limiting, content filtering, and analytics
- **WebMCP Phase 1** — 14 Agent-ready marketplace tools (10 read + 4 write with auth + confirm)
- **ICP filing preparation** — China market regulatory prerequisites
- **Spec evolutionary sync** — CP-1 Code→Spec reverse audit alignment

### Changed

- Infrastructure resilience improvements (Forgejo migration preparation, GitLab→GitHub CI migration)
- Release flow updates per ADR-097 (ops-release layer registry)

## [0.7.9] - 2026-03-20

### Added

- **V(g) security scanner** — static analysis engine with 7 rules (S-01 to S-07) detecting dynamic code execution, system commands, obfuscation, external communication, env access, persistent connections, and filesystem operations
- **CLI: `rotifer vg [path]`** — run V(g) security scan on any Skill or Gene directory with `--json`, `--all`, `--id` options
- **Security grade mapping** — A/B/C/D/? grades based on finding severity (CRITICAL/HIGH/MEDIUM)
- Scanner supports `.ts`, `.js`, `.mts`, `.mjs`, `.cjs`, `.tsx`, `.jsx`, `.sh`, `.py` file extensions
- Comment-line skipping in scan results to reduce false positives
- Unit tests: scanner rules (S-01 to S-07 pattern matching) and scanner core (grade computation, file collection, edge cases)

## [0.7.8] - 2026-02-17

### Added

- **Security tests** — 5 new test files: path traversal, command injection, token safety, malicious input, credential file permissions (18 tests)
- **Resilience tests** — 4 new test files: network failure, API error handling, token expiry, config corruption (15 tests)
- **Edge case tests** — 5 new test files: Unicode names, concurrent operations, duplicate args, version handling, empty project (16 tests)
- Test coverage: 275 → **332 tests** (+57)

## [0.7.7] - 2026-02-17

### Added

- **CLI: `rotifer info <gene-ref>`** — display detailed gene information (description, domain, version, fitness, reputation)
- **CLI: `rotifer list`** — list local genes in current project with optional `--domain` filter
- **CLI: `rotifer run <gene-name>`** — directly execute a single gene with WASM sandbox or Node.js fallback
- **CLI: `rotifer versions <owner> <name>`** — display version history chain for a gene
- **CLI: `rotifer whoami`** — show current authentication status
- **CLI: `rotifer stats <gene-ref>`** — display download statistics for a gene
- **CLI: `rotifer compare <id...>`** — compare 2-5 genes side by side by fitness and reputation

### Changed

- **VSCode Extension v0.7.6** — full feature catch-up from v0.1.1: 26 commands, 3 tree views, 5 webview panels, OAuth auth manager

## [0.7.6] - 2026-03-19

### Fixed

- **Gene list deduplication** — `rotifer search` and VSCode extension now return only the latest version per (owner, name) pair, fixing inflated gene counts and duplicate entries
- **SQL root fix** — `search_genes` RPC uses `DISTINCT ON (owner_id, name)` CTE to deduplicate at database level

## [0.7.5] - 2026-02-17

### Added

- **Gene Domain Registry** — new `domain_registry` table reduces domain fragmentation across the ecosystem
  - `rotifer wrap` now suggests domains from local cache when `--domain` is omitted (interactive TTY selection, non-TTY auto-pick)
  - Domain format validation on `rotifer publish` (`a-z0-9` + dots only)
  - Local domain cache (`~/.rotifer/domain_registry.json`) auto-refreshed after `publish` and `install`
- **Gene Version Chain** (Spec §4.6) — `previous_version_id` and `changelog` fields on `genes` table
  - `rotifer publish --changelog "..."` stores version notes (max 500 chars)
  - `previous_version_id` auto-linked on publish (queries latest same-name gene by owner)
  - Trigger-based RLS: `previous_version_id` must reference same-owner gene
  - Backfill migration links existing multi-version genes chronologically
- **Domain suggest RPC** — `suggest_domain(description)` full-text search on `domain_registry`

### Fixed

- **Windows login compatibility** — `rotifer login` now opens the browser correctly on Windows; previously `start` treated the URL as a window title instead of a URI
- Extract `openBrowser()` utility to `src/utils/open-browser.ts` for cross-platform browser launching (win32/darwin/linux)

## [0.7.0] - 2026-03-01

### Added

- **Hybrid Gene Type** — genes can now access external networks through a controlled gateway
  - `rotifer init --fidelity hybrid` generates template with `network` config
  - `rotifer compile` supports Hybrid Gene (WASM + network declarations)
  - `rotifer publish` validates `allowedDomains` (no localhost/private IPs)
  - Network Gateway: domain whitelist, 30s timeout, 1MB response limit, 10 req/min rate limit
  - 11 unit tests for gateway security; 7 publish validation tests
- **Dogfooding: AI Documentation Assistant** — 4-Gene pipeline built with Rotifer
  - `doc-retrieval` (Hybrid) — pgvector semantic search over documentation
  - `answer-synthesizer` (Hybrid) — LLM-agnostic answer generation (Claude / OpenAI)
  - `source-linker` (Native) — maps sources to documentation URLs
  - Supabase pgvector setup with `doc_chunks` table and `match_documents` RPC
  - Document indexing script (`index-docs.ts`) for Markdown chunking + embedding
  - 8 E2E tests for 4-Gene Seq pipeline
- **IDE Plugin v1** (Cursor / VS Code)
  - Gene Explorer sidebar: search, filter, view details, install
  - One-click gene installation
  - Reputation score display per gene
  - Right-click "Publish as Rotifer Gene" for SKILL.md files
- **Gene Composition Pipeline Hardening**
  - Schema compatibility pre-check at `rotifer agent create`
  - Error propagation and pipeline interruption handling
  - Pipeline execution logging (input/output/duration per gene)
  - 5 schema compatibility tests
- **Supabase Security Audit** (Vision Roadmap D6)
  - RLS policy verification for all tables (zero bypass)
  - SECURITY DEFINER function audit (no privilege escalation)
  - WASM upload malicious payload protection
  - API authentication bypass testing
  - Reusable security test scripts

### Changed

- CLI now supports `--fidelity hybrid` in `init` and `wrap` commands
- `rotifer agent run` injects NetworkGateway for Hybrid Gene execution
- Test count: 254 → 300+ (Rust + TS combined)

[0.7.0]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.7.0

## [0.6.5] - 2026-02-27

### Added

- **RotiferBinding Trait** — protocol binding abstraction layer
  - `binding_id()`, `metering_unit()`, `capabilities()`, `execute_ir()`, `negotiate()`
  - `LocalBinding` — refactored existing WasmtimeSandbox as a binding implementation
  - `Web3MockBinding` — simulates Web3 environment constraints (Gas metering, 16MB memory, 5s timeout, no filesystem)
  - Capability Negotiation: Compatible / PartiallyCompatible / Incompatible paths
  - `IrTransferRequest` and `transfer_ir()` for cross-binding IR transfer API
- **Cross-Binding Integration Tests** — 9 tests (planned 6 + 3 bidirectional transfer)
  - Basic interop, resource over-limit rejection, optional extension functions
  - Required function missing rejection, Gas metering validation, no-IR degradation
- **IR Specification Feedback Report** — `ir-cross-binding-validation.md`

### Changed

- Rust test count: 224 → 254 (+30 binding tests)
- All existing tests pass unchanged (refactoring preserved behavior)

[0.6.5]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.6.5

## [0.6.0] - 2026-02-25

### Added

- **Gene Detail Pages** — each gene now has a dedicated page at `/genes/[name]/` with:
  - README rendering (Markdown→HTML via `marked`)
  - Phenotype schema display (inputSchema/outputSchema)
  - Stats: version, R(g), downloads, WASM size, dates
  - One-click install command copy
- **Creator Profile Pages** — each creator has a page at `/developers/[user]/` with:
  - R(d) reputation score and stats grid
  - Published gene list with links
- **Gene Registry Upgrade** — `/genes/` listing page now fetches from Cloud API
  - Client-side search (name + description fuzzy match)
  - Domain and fidelity filters
  - Sort by newest / reputation / downloads
  - Fallback to static `genes.json` if Cloud API unavailable
- **Cloud API Extensions** (Supabase Migration 004):
  - `genes.readme` column — stores gene README as Markdown text
  - `arena_history` view — gene fitness over time
  - `get_gene_stats()` RPC — download stats by time period (7d/30d/90d)
- **CLI `publish` README Support** — `rotifer publish` automatically reads and uploads `README.md`
- **5 Native Showcase Genes**:
  - `text-summarizer` (text.summarize) — extractive text summarization
  - `json-validator` (data.validate) — JSON Schema validation with error paths
  - `markdown-formatter` (text.format) — Markdown formatting normalization
  - `code-complexity` (code.analyze) — cyclomatic complexity analysis
  - `url-extractor` (text.extract) — URL extraction and categorization
- **Gene Cold Start** — 51 total genes (40 Skill Import + 5 Genesis + 5 Native showcase + 1 test)
- **Bilingual Pages** — all new pages available in English and Chinese

### Changed

- Gene detail README rendering now converts Markdown to HTML at build time using `marked`

## [0.5.5] - 2026-02-25

### Added

- **L0 Kernel Gate** — pre-execution permission enforcement
  - `L0Gate::check()` validates domain whitelist, resource limits, network and filesystem access
  - `AuditLog` — append-only execution audit trail (`.rotifer/audit.jsonl`)
  - NAPI `l0Check()` — run L0 gate checks from the CLI without executing the gene
- **WASM Sandbox Execution Path** — compiled genes now execute through the real WASM sandbox
  - NAPI `executeGene()` — accepts WASM bytes + input, returns output + `fuel_consumed` / `memory_peak_kb` / `duration_ms`
  - `rotifer test` prefers WASM sandbox for compiled genes; Node.js fallback for uncompiled genes
  - `rotifer agent run` prefers WASM sandbox; new `--no-sandbox` flag for explicit Node.js fallback
  - `rotifer arena submit` runs genes in WASM sandbox for real F(g) metrics
- **AlgebraExecutor CLI Integration** — Rust five-operator algebra engine now exposed to CLI
  - NAPI `executeAlgebra()` — accepts algebra expression JSON + gene WASM map
  - `rotifer agent create --composition <Seq|Par|Cond|Try>` — configure composition type
  - `rotifer agent create --par-merge <first|concat|merge>` — merge strategy for Par branches
- **Compliance Testing** — `rotifer test --compliance` runs 6 structural checks:
  - C1: Sandbox execution verification (sandbox_type == "wasm")
  - C2: Fuel consumption verification (fuel_consumed > 0)
  - C3: L0Gate pre-execution check pass
  - C4: Phenotype field completeness (Gene Standard)
  - C5: F(g) computability (all input metrics available)
  - C6: IR segment integrity (custom WASM sections)

### Changed

- **F(g) Fitness Formula** — switched from additive to multiplicative model (formula_version: 2)
  - Old: `(success_rate + latency_score + resource_efficiency) / 3`
  - New: `[S_r · ln(1+C_util) · (1+R_rob)] / [L · Cost]`
  - Any single zero-valued factor drives the entire score to zero (no mutual compensation)
  - Added `coverage` and `robustness` metrics (default 0.5 when unmeasured)
  - `formula_version` field enables v1/v2 coexistence in Arena
- **ConstraintSet** — added `Serialize`/`Deserialize` derives for JSON round-tripping
- Test count: 165 → 188 TS tests; 224 Rust tests (all passing)

[0.5.5]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.5.5

## [0.5.0-alpha.2] - 2026-02-24

### Added

- **Skill Import Pipeline** — convert AI IDE skills into Rotifer genes
  - `rotifer scan --skills [--skills-path <dir>]` — discover SKILL.md files with YAML frontmatter
  - `rotifer wrap <name> --from-skill <path>` — wrap a SKILL.md as a gene with phenotype
  - Metadata-only publishing: Wrapped genes upload phenotype + SKILL.md without WASM
  - Supports Cursor, Codex, and custom skill directories
  - 21 new tests (E2E + unit) for scan --skills, wrap --from-skill, and parseSkillFrontmatter
  - Skill Import Guide (EN + ZH) added to website documentation

### Changed

- Test count: 144 → 165 (21 new skill import tests)
- Website sidebar updated with Skill Import guide

[0.5.0-alpha.2]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.5.0-alpha.2

## [0.5.0-alpha.1] - 2026-02-23

### Added

- **Reputation System** — measurable trust signals for genes and creators
  - Gene reputation R(g) = α·Arena + β·Usage + γ·Stability (weights: 0.5, 0.3, 0.2)
  - Creator reputation R(d) initially launched as a plain average of gene reputations plus community bonus
  - Time-based decay (5%/month, floor at 0.01) prevents reputation stagnation
  - `rotifer reputation <gene-ref>` — view gene reputation breakdown
  - `rotifer reputation --mine` — view your creator reputation
  - `rotifer reputation --leaderboard` — top creators ranked by reputation
  - Database migration `003_reputation.sql` with `gene_reputation` and `developer_reputation` tables
  - Server-side reputation computation via PostgreSQL functions
  - Reputation leaderboard API (`get_reputation_leaderboard()`)

- **P2P Gene Network Scaffolding** — CLI scaffolding and type definitions for future decentralized gene discovery (stub only; no libp2p integration yet)
  - P2P type system: `GeneAnnouncement`, `DiscoveryQuery`, `DiscoveryResponse`, `NodeStatus`
  - Network protocol names reserved: `/rotifer/gene-discovery/1.0.0`, `/rotifer/gene-announce/1.0.0`
  - `rotifer network start` — initialize local network config (stub; no actual P2P node)
  - `rotifer network peers` — list bootstrap peer entries (stub; no live discovery)
  - `rotifer network search` — placeholder; falls back to Cloud Registry
  - `rotifer network status` — show network configuration
  - Architecture: Cloud-first hybrid model designed; P2P layer to be implemented in a future version

- **Comprehensive Documentation** — 18 new documentation pages
  - CLI Command Reference: Gene Lifecycle, Arena, Cloud, Agent (EN + ZH)
  - Gene Development Guide (EN + ZH)
  - Composition Patterns Guide with Seq/Par/Cond/Try examples (EN + ZH)
  - Cloud Binding Guide (EN + ZH)
  - Architecture Deep-Dive Guide (EN + ZH) — URAA, Fitness, Arena, Agent lifecycle, Bindings
  - Examples: Hello Gene, HTTP Fetch, Search+Summarize Pipeline, MCP Migration (EN + ZH)
  - Updated Astro sidebar with Guides, CLI Reference, and Examples sections

### Changed

- CLI now has 20 commands (was 16): added `reputation`, `network start/peers/search/status`
- `rotifer search` now shows R(g) reputation score column
- `rotifer arena list --cloud` now shows R(g) reputation alongside F(g) and V(g)
- Rust core: added `reputation` and `p2p` modules (p2p module contains type definitions and stubs only)
- Test count: 114 → 144 (30 new tests for reputation, network scaffolding, and cloud reputation)

[0.5.0-alpha.1]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.5.0-alpha.1

## [0.4.0-alpha.1] - 2026-02-23

### Added

- **Cloud Binding** — Cross-creator gene sharing via Supabase-backed REST API
  - `rotifer login` — GitHub OAuth authentication via PKCE flow
  - `rotifer logout` — Clear cloud credentials
  - `rotifer publish <gene>` — Upload gene (phenotype + WASM) to cloud registry, saves `.cloud-manifest.json`
  - `rotifer search [query]` — Search and browse cloud gene registry
  - `rotifer install <gene-ref>` — Download gene from cloud to local project
  - Cloud Binding REST API specification (`docs/cloud-binding-api.md`)
  - Supabase database schema with RLS policies (see `supabase/README.md` for self-hosting guide)

- **Cloud Arena** — Remote Arena competition across creators
  - `rotifer arena submit --cloud` — Submit gene to cloud Arena
  - `rotifer arena list --cloud` — View cloud Arena rankings
  - `rotifer arena watch --cloud` — Real-time cloud ranking updates (polling)
  - Server-side ranking via PostgreSQL `get_arena_rankings()` function

- **Endpoint-agnostic design** — CLI supports custom Cloud Binding endpoints via `--endpoint` flag or `~/.rotifer/cloud.json` config, enabling multiple deployments (global Supabase + rotifer.cloud China)

- **Supabase CLI integration** — Project linked via `supabase link`, migrations pushed via `supabase db push`

### Fixed

- OAuth login: switched from implicit flow to PKCE for secure token exchange
- Missing user profile on first login: added DB trigger `handle_new_user()` with backfill
- `rotifer publish` now saves `.cloud-manifest.json` in source gene dir for `arena submit --cloud` linkage
- `rotifer publish` graceful error when not logged in (was showing raw stack trace)

### Changed

- CLI description updated from "local development environment" to "development environment" (reflects cloud capabilities)
- Test count: 91 → 114 (23 new cloud tests)

## [0.3.0-alpha.1] - 2026-02-17

### Added

- **TS→WASM Auto-Compilation** (Javy / QuickJS)
  - `rotifer compile` auto-detects `index.ts`/`index.js` and compiles to Native WASM
  - Pipeline: TypeScript → esbuild (bundle) → WASI shim → Javy (QuickJS→WASM) → Rotifer IR
  - New `--lang <ts|wasm>` option to force compilation mode
  - `javy-compiler.ts` utility with `compileTypeScriptToWasm()`, `isJavyAvailable()`, `findGeneSource()`

- **WASI Sandbox Support** (`rotifer-core::sandbox`)
  - `WasmtimeSandbox` now supports both Direct (`express`) and WASI (`_start`) execution modes
  - Minimal WASI shim: 9 host functions (`fd_read`, `fd_write`, `clock_time_get`, etc.)
  - Auto-detection of WASI vs Direct modules at runtime

- **IR Verifier Updates**
  - SIMD instructions downgraded from error to warning (common in Javy/QuickJS output)
  - `_start` entry point accepted alongside `express` for WASI modules

### Changed

- Test coverage: 180 → 275 tests (91 TypeScript + 184 Rust)
- Documentation updated across README (EN/ZH), Getting Started (EN/ZH), and website

[0.3.0-alpha.1]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.3.0-alpha.1

## [0.2.0-alpha.1] - 2026-02-22

### Added

- **IR Compiler Pipeline** (`rotifer-core::compiler`)
  - Custom section builders: `rotifer.version`, `rotifer.phenotype`, `rotifer.constraints`, `rotifer.metering`
  - WASM injector with `irHash` computation (SHA-256 content-addressable)
  - IR verifier: static validation of exports, prohibited instructions, memory limits
  - 5 genesis WASM genes: `echo`, `wrap`, `search`, `summarize`, `translate`
  - `compile_to_ir()` API and NAPI bindings

- **CLI Upgrades**
  - `rotifer compile` — full IR compilation with `--wasm`, phenotype update, `compile-result.json`
  - `rotifer arena watch` — real-time ranking diff monitoring with summaries

- **Algebra Parallelism**
  - `Par` operator now uses true CPU parallelism via `std::thread::scope`

- **crates.io Publish**
  - `rotifer-core` published as an independent Rust crate
  - Full rustdoc coverage on all 150+ public API items

### Fixed

- `Try` operator: now correctly returns primary result on success (was re-executing)

### Changed

- Test coverage: 22 → 180 tests across 10 modules (including edge cases)
- Dependencies: added `rmp-serde`, `wasm-encoder`, `wasmparser`

[0.2.0-alpha.1]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.2.0-alpha.1

## [0.1.0-alpha.1] - 2026-02-20

### Added

- **CLI Framework**: 10 commands covering the full gene development lifecycle
  - `rotifer init` — project scaffolding with Genesis genes and Arena preview
  - `rotifer scan` — discover candidate functions from source files
  - `rotifer wrap` — wrap functions as Rotifer genes (Phenotype generation)
  - `rotifer test` — L2 sandbox testing (schema validation, conformance)
  - `rotifer compile` — Phenotype validation and gene fingerprinting
  - `rotifer arena submit` — submit genes to local Arena with admission gate
  - `rotifer arena list` — view Arena rankings with F(g), V(g), Fidelity
  - `rotifer arena watch` — placeholder for live ranking updates
  - `rotifer agent create` — create Agents with gene genomes
  - `rotifer agent list` — view all registered Agents

- **Rust Core** (`rotifer-core` crate)
  - Type system: Context, GeneResult, Phenotype, Gene, Agent, AlgebraExpr
  - WASM Sandbox via wasmtime (resource limits, fuel consumption, epoch interruption)
  - Arena Engine: local ranking with fitness-based sorting
  - Algebra Executor: Seq, Par, Cond, Try, Transform composition
  - Fitness computation: simplified F(g) model with admission threshold
  - SQLite storage: genes, agents, arena entries
  - Gene compiler: scan, wrap, schema generation
  - Agent manager: create, activate, terminate lifecycle

- **napi-rs Bridge** (`rotifer-napi` crate)
  - PlaygroundBinding facade: 10 methods bridging Rust Core to TypeScript
  - Source file scanner (TypeScript + Rust function detection)

- **5 Genesis Genes** (pre-installed with every project)
  - `genesis-web-search` — full search with multiple results
  - `genesis-web-search-lite` — lightweight single-answer search
  - `genesis-file-read` — local file reading
  - `genesis-code-format` — source code formatting
  - `genesis-l0-constraint` — L0 sandbox constraint checker

- **Developer Experience** (ADR-11)
  - Three-act Demo: Wow (30s) → Aha (5min) → Hooked (30min)
  - Rust-style error messages with codes, suggestions, and docs links
  - Automatic pre-submission testing on `arena submit`
  - Deterministic Arena rankings from Phenotype content hashing

- **Templates**: gene scaffold + Seq/Par composition examples
- **Test Suite**: 29 tests (unit + E2E) covering full lifecycle
- **demo.sh**: automated three-act demonstration script

### Protocol Compliance

Implements Rotifer Protocol Specification (Frozen):
- **Full**: Phenotype, AlgebraExpr, WASM Sandbox, Fitness F(g), Arena
- **Simplified**: Agent Lifecycle, Gene Lifecycle, RotiferBinding
- **Stub**: Formal Verification, Cross-Binding Consistency, ZK Proofs

[0.1.0-alpha.1]: https://github.com/rotifer-protocol/rotifer-playground/releases/tag/v0.1.0-alpha.1
