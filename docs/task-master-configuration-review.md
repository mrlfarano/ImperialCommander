# Task Master configuration review

Snapshot taken December 9, 2026. GitHub’s paginated open issues and pulls endpoints returned 159 issues (excluding PRs) and 54 PRs. Each link below appears once. The review groups reported behavior and proposed changes by their impact on ImperialCommander. Coverage here means item-level triage. Only the specific local behaviors identified as tested have regression evidence. PR diffs, upstream reproductions and live provider integrations were outside this verification.

## Initialization and existing files

Minimal initialization, dry-run and explicit import address scaffold size and existing-file preservation. Init creates no editor rules. Per-editor rule generation and updates are separate features.

Issues · [#30](https://github.com/eyaltoledano/claude-task-master/issues/30), [#646](https://github.com/eyaltoledano/claude-task-master/issues/646), [#871](https://github.com/eyaltoledano/claude-task-master/issues/871), [#1222](https://github.com/eyaltoledano/claude-task-master/issues/1222), [#1534](https://github.com/eyaltoledano/claude-task-master/issues/1534), [#1616](https://github.com/eyaltoledano/claude-task-master/issues/1616), [#1709](https://github.com/eyaltoledano/claude-task-master/issues/1709)

PRs · [#1682](https://github.com/eyaltoledano/claude-task-master/pull/1682)

## Workspace selection and paths

The stdio binary now starts in the configured workspace and rejects a mismatched projectRoot. Explicit file inputs, outputs, symlink handling and path-building commands still require a separate containment review. Use a trusted workspace and client.

Issues · [#249](https://github.com/eyaltoledano/claude-task-master/issues/249), [#288](https://github.com/eyaltoledano/claude-task-master/issues/288), [#1008](https://github.com/eyaltoledano/claude-task-master/issues/1008), [#1104](https://github.com/eyaltoledano/claude-task-master/issues/1104), [#1125](https://github.com/eyaltoledano/claude-task-master/issues/1125), [#1711](https://github.com/eyaltoledano/claude-task-master/issues/1711), [#1714](https://github.com/eyaltoledano/claude-task-master/issues/1714), [#1715](https://github.com/eyaltoledano/claude-task-master/issues/1715)

PRs · [#1712](https://github.com/eyaltoledano/claude-task-master/pull/1712)

## Diagnostics and privacy

The generated config and telemetry enablement helper now default to off. ImperialCommander has no Sentry dependency. Local token and cost estimates are still generated. The reports about upstream prompt transmission concern a different implementation.

Issues · [#1120](https://github.com/eyaltoledano/claude-task-master/issues/1120), [#1681](https://github.com/eyaltoledano/claude-task-master/issues/1681), [#1737](https://github.com/eyaltoledano/claude-task-master/issues/1737)

PRs · [#1696](https://github.com/eyaltoledano/claude-task-master/pull/1696), [#1740](https://github.com/eyaltoledano/claude-task-master/pull/1740)

## Credentials, model routing and proxies

There are environment key lookups, role configuration, an OpenAI-compatible endpoint setting and a proxy flag. These do not establish that a given model, transport, proxy or credential flow works end to end. Global config, credential auditing and provider resets need additional work.

Issues · [#105](https://github.com/eyaltoledano/claude-task-master/issues/105), [#180](https://github.com/eyaltoledano/claude-task-master/issues/180), [#406](https://github.com/eyaltoledano/claude-task-master/issues/406), [#476](https://github.com/eyaltoledano/claude-task-master/issues/476), [#658](https://github.com/eyaltoledano/claude-task-master/issues/658), [#737](https://github.com/eyaltoledano/claude-task-master/issues/737), [#752](https://github.com/eyaltoledano/claude-task-master/issues/752), [#781](https://github.com/eyaltoledano/claude-task-master/issues/781), [#798](https://github.com/eyaltoledano/claude-task-master/issues/798), [#799](https://github.com/eyaltoledano/claude-task-master/issues/799), [#819](https://github.com/eyaltoledano/claude-task-master/issues/819), [#874](https://github.com/eyaltoledano/claude-task-master/issues/874), [#953](https://github.com/eyaltoledano/claude-task-master/issues/953), [#955](https://github.com/eyaltoledano/claude-task-master/issues/955), [#1031](https://github.com/eyaltoledano/claude-task-master/issues/1031), [#1102](https://github.com/eyaltoledano/claude-task-master/issues/1102), [#1193](https://github.com/eyaltoledano/claude-task-master/issues/1193), [#1269](https://github.com/eyaltoledano/claude-task-master/issues/1269), [#1337](https://github.com/eyaltoledano/claude-task-master/issues/1337), [#1648](https://github.com/eyaltoledano/claude-task-master/issues/1648), [#1684](https://github.com/eyaltoledano/claude-task-master/issues/1684)

PRs · [#1651](https://github.com/eyaltoledano/claude-task-master/pull/1651), [#1654](https://github.com/eyaltoledano/claude-task-master/pull/1654), [#1685](https://github.com/eyaltoledano/claude-task-master/pull/1685), [#1705](https://github.com/eyaltoledano/claude-task-master/pull/1705), [#1716](https://github.com/eyaltoledano/claude-task-master/pull/1716), [#1719](https://github.com/eyaltoledano/claude-task-master/pull/1719), [#1720](https://github.com/eyaltoledano/claude-task-master/pull/1720), [#1727](https://github.com/eyaltoledano/claude-task-master/pull/1727), [#1732](https://github.com/eyaltoledano/claude-task-master/pull/1732)

## Host models and tools

MCP sampling and tool selection exist. Unknown custom tool names now produce startup warnings and only recognized tools are registered. Editor-specific authentication, Context7, local CLI providers and model compatibility need client-specific verification.

Issues · [#18](https://github.com/eyaltoledano/claude-task-master/issues/18), [#568](https://github.com/eyaltoledano/claude-task-master/issues/568), [#813](https://github.com/eyaltoledano/claude-task-master/issues/813), [#858](https://github.com/eyaltoledano/claude-task-master/issues/858), [#865](https://github.com/eyaltoledano/claude-task-master/issues/865), [#880](https://github.com/eyaltoledano/claude-task-master/issues/880), [#906](https://github.com/eyaltoledano/claude-task-master/issues/906), [#909](https://github.com/eyaltoledano/claude-task-master/issues/909), [#1089](https://github.com/eyaltoledano/claude-task-master/issues/1089), [#1679](https://github.com/eyaltoledano/claude-task-master/issues/1679), [#1721](https://github.com/eyaltoledano/claude-task-master/issues/1721), [#1723](https://github.com/eyaltoledano/claude-task-master/issues/1723)

PRs · [#1447](https://github.com/eyaltoledano/claude-task-master/pull/1447), [#1486](https://github.com/eyaltoledano/claude-task-master/pull/1486), [#1688](https://github.com/eyaltoledano/claude-task-master/pull/1688), [#1699](https://github.com/eyaltoledano/claude-task-master/pull/1699)

## SDK and generation settings

Advanced settings have a command-override schema. Upstream AI SDK version changes and provider-specific generation fixes cannot establish compatibility for ImperialCommander’s own invocation paths.

Issues · [#807](https://github.com/eyaltoledano/claude-task-master/issues/807), [#1449](https://github.com/eyaltoledano/claude-task-master/issues/1449), [#1601](https://github.com/eyaltoledano/claude-task-master/issues/1601), [#1686](https://github.com/eyaltoledano/claude-task-master/issues/1686), [#1689](https://github.com/eyaltoledano/claude-task-master/issues/1689)

PRs · [#1692](https://github.com/eyaltoledano/claude-task-master/pull/1692), [#1706](https://github.com/eyaltoledano/claude-task-master/pull/1706)

## Timeouts and shared MCP transport

IMPERIAL_MCP_TIMEOUT now sets the SDK timeout on each host sampling request. This does not control the client’s tool-call deadline. Large-document throughput, multi-session memory and shared HTTP transport remain separate work.

Issues · [#984](https://github.com/eyaltoledano/claude-task-master/issues/984), [#1109](https://github.com/eyaltoledano/claude-task-master/issues/1109), [#1497](https://github.com/eyaltoledano/claude-task-master/issues/1497), [#1641](https://github.com/eyaltoledano/claude-task-master/issues/1641), [#1643](https://github.com/eyaltoledano/claude-task-master/issues/1643)

PRs · [#1502](https://github.com/eyaltoledano/claude-task-master/pull/1502)

## Tagged storage and IDs

The import validates IDs and dependencies and preserves source ID types. Explicit tag selection and atomic file replacement exist. Multi-process read-modify-write isolation, persisted active-tag routing and automatic renumbering of cross-tag moves need separate verification or implementation.

Issues · [#416](https://github.com/eyaltoledano/claude-task-master/issues/416), [#982](https://github.com/eyaltoledano/claude-task-master/issues/982), [#1319](https://github.com/eyaltoledano/claude-task-master/issues/1319), [#1359](https://github.com/eyaltoledano/claude-task-master/issues/1359), [#1583](https://github.com/eyaltoledano/claude-task-master/issues/1583), [#1585](https://github.com/eyaltoledano/claude-task-master/issues/1585), [#1636](https://github.com/eyaltoledano/claude-task-master/issues/1636), [#1637](https://github.com/eyaltoledano/claude-task-master/issues/1637), [#1638](https://github.com/eyaltoledano/claude-task-master/issues/1638), [#1647](https://github.com/eyaltoledano/claude-task-master/issues/1647), [#1683](https://github.com/eyaltoledano/claude-task-master/issues/1683), [#1708](https://github.com/eyaltoledano/claude-task-master/issues/1708)

PRs · [#1420](https://github.com/eyaltoledano/claude-task-master/pull/1420), [#1586](https://github.com/eyaltoledano/claude-task-master/pull/1586), [#1665](https://github.com/eyaltoledano/claude-task-master/pull/1665), [#1669](https://github.com/eyaltoledano/claude-task-master/pull/1669), [#1670](https://github.com/eyaltoledano/claude-task-master/pull/1670), [#1695](https://github.com/eyaltoledano/claude-task-master/pull/1695), [#1736](https://github.com/eyaltoledano/claude-task-master/pull/1736)

## Expansion and complexity

The zero-recommendation regression has a test. Complexity lives on tasks and is visible in the table. Plain list output, append expansion, critical-path planning and automatic decomposition are distinct requests.

Issues · [#76](https://github.com/eyaltoledano/claude-task-master/issues/76), [#250](https://github.com/eyaltoledano/claude-task-master/issues/250), [#278](https://github.com/eyaltoledano/claude-task-master/issues/278), [#706](https://github.com/eyaltoledano/claude-task-master/issues/706), [#866](https://github.com/eyaltoledano/claude-task-master/issues/866), [#1614](https://github.com/eyaltoledano/claude-task-master/issues/1614), [#1622](https://github.com/eyaltoledano/claude-task-master/issues/1622), [#1640](https://github.com/eyaltoledano/claude-task-master/issues/1640), [#1644](https://github.com/eyaltoledano/claude-task-master/issues/1644), [#1728](https://github.com/eyaltoledano/claude-task-master/issues/1728)

PRs · [#1615](https://github.com/eyaltoledano/claude-task-master/pull/1615), [#1668](https://github.com/eyaltoledano/claude-task-master/pull/1668), [#1672](https://github.com/eyaltoledano/claude-task-master/pull/1672), [#1729](https://github.com/eyaltoledano/claude-task-master/pull/1729)

## Task workflow and reporting

The CLI includes task edits, scope changes, search, history, roadmap and a board. Each upstream proposal has its own semantics. Completion evidence, batch dependencies, pagination and richer summaries require feature-level acceptance tests.

Issues · [#75](https://github.com/eyaltoledano/claude-task-master/issues/75), [#77](https://github.com/eyaltoledano/claude-task-master/issues/77), [#98](https://github.com/eyaltoledano/claude-task-master/issues/98), [#188](https://github.com/eyaltoledano/claude-task-master/issues/188), [#226](https://github.com/eyaltoledano/claude-task-master/issues/226), [#235](https://github.com/eyaltoledano/claude-task-master/issues/235), [#413](https://github.com/eyaltoledano/claude-task-master/issues/413), [#428](https://github.com/eyaltoledano/claude-task-master/issues/428), [#492](https://github.com/eyaltoledano/claude-task-master/issues/492), [#615](https://github.com/eyaltoledano/claude-task-master/issues/615), [#823](https://github.com/eyaltoledano/claude-task-master/issues/823), [#838](https://github.com/eyaltoledano/claude-task-master/issues/838), [#861](https://github.com/eyaltoledano/claude-task-master/issues/861), [#914](https://github.com/eyaltoledano/claude-task-master/issues/914), [#991](https://github.com/eyaltoledano/claude-task-master/issues/991), [#1017](https://github.com/eyaltoledano/claude-task-master/issues/1017), [#1046](https://github.com/eyaltoledano/claude-task-master/issues/1046), [#1137](https://github.com/eyaltoledano/claude-task-master/issues/1137), [#1176](https://github.com/eyaltoledano/claude-task-master/issues/1176), [#1239](https://github.com/eyaltoledano/claude-task-master/issues/1239), [#1453](https://github.com/eyaltoledano/claude-task-master/issues/1453), [#1517](https://github.com/eyaltoledano/claude-task-master/issues/1517)

PRs · [#1662](https://github.com/eyaltoledano/claude-task-master/pull/1662)

## Data formats, storage and team workflows

Local tagged JSON is the source of truth. Markdown and YAML outputs cover some exchange needs. SQLite/JSONL, remote collaboration, alternate canonical formats, auto-slimming and external tracker adapters require implementation decisions beyond config.

Issues · [#11](https://github.com/eyaltoledano/claude-task-master/issues/11), [#91](https://github.com/eyaltoledano/claude-task-master/issues/91), [#363](https://github.com/eyaltoledano/claude-task-master/issues/363), [#502](https://github.com/eyaltoledano/claude-task-master/issues/502), [#707](https://github.com/eyaltoledano/claude-task-master/issues/707), [#708](https://github.com/eyaltoledano/claude-task-master/issues/708), [#756](https://github.com/eyaltoledano/claude-task-master/issues/756), [#1022](https://github.com/eyaltoledano/claude-task-master/issues/1022), [#1479](https://github.com/eyaltoledano/claude-task-master/issues/1479), [#1642](https://github.com/eyaltoledano/claude-task-master/issues/1642)

PRs · [#1480](https://github.com/eyaltoledano/claude-task-master/pull/1480), [#1619](https://github.com/eyaltoledano/claude-task-master/pull/1619), [#1666](https://github.com/eyaltoledano/claude-task-master/pull/1666)

## Editors, automation and integrations

ImperialCommander exposes stdio MCP tools. Dedicated editor extensions, catalog listings, automation agents and cross-repository features require their own implementations and integration tests.

Issues · [#74](https://github.com/eyaltoledano/claude-task-master/issues/74), [#78](https://github.com/eyaltoledano/claude-task-master/issues/78), [#109](https://github.com/eyaltoledano/claude-task-master/issues/109), [#452](https://github.com/eyaltoledano/claude-task-master/issues/452), [#736](https://github.com/eyaltoledano/claude-task-master/issues/736), [#868](https://github.com/eyaltoledano/claude-task-master/issues/868), [#934](https://github.com/eyaltoledano/claude-task-master/issues/934), [#1061](https://github.com/eyaltoledano/claude-task-master/issues/1061), [#1101](https://github.com/eyaltoledano/claude-task-master/issues/1101), [#1127](https://github.com/eyaltoledano/claude-task-master/issues/1127), [#1139](https://github.com/eyaltoledano/claude-task-master/issues/1139), [#1216](https://github.com/eyaltoledano/claude-task-master/issues/1216), [#1234](https://github.com/eyaltoledano/claude-task-master/issues/1234), [#1257](https://github.com/eyaltoledano/claude-task-master/issues/1257), [#1267](https://github.com/eyaltoledano/claude-task-master/issues/1267), [#1401](https://github.com/eyaltoledano/claude-task-master/issues/1401)

## Setup guidance, packaging and CLI output

Project docs cover npm, MCP and a key-free quick start. Windows installs, other package managers, shell completion, specific rendering cases and upstream documentation fixes have independent acceptance criteria.

Issues · [#229](https://github.com/eyaltoledano/claude-task-master/issues/229), [#340](https://github.com/eyaltoledano/claude-task-master/issues/340), [#538](https://github.com/eyaltoledano/claude-task-master/issues/538), [#793](https://github.com/eyaltoledano/claude-task-master/issues/793), [#888](https://github.com/eyaltoledano/claude-task-master/issues/888), [#1041](https://github.com/eyaltoledano/claude-task-master/issues/1041), [#1394](https://github.com/eyaltoledano/claude-task-master/issues/1394), [#1550](https://github.com/eyaltoledano/claude-task-master/issues/1550), [#1562](https://github.com/eyaltoledano/claude-task-master/issues/1562), [#1624](https://github.com/eyaltoledano/claude-task-master/issues/1624), [#1634](https://github.com/eyaltoledano/claude-task-master/issues/1634), [#1725](https://github.com/eyaltoledano/claude-task-master/issues/1725)

PRs · [#1311](https://github.com/eyaltoledano/claude-task-master/pull/1311), [#1560](https://github.com/eyaltoledano/claude-task-master/pull/1560), [#1629](https://github.com/eyaltoledano/claude-task-master/pull/1629), [#1660](https://github.com/eyaltoledano/claude-task-master/pull/1660), [#1661](https://github.com/eyaltoledano/claude-task-master/pull/1661), [#1667](https://github.com/eyaltoledano/claude-task-master/pull/1667), [#1671](https://github.com/eyaltoledano/claude-task-master/pull/1671), [#1697](https://github.com/eyaltoledano/claude-task-master/pull/1697), [#1698](https://github.com/eyaltoledano/claude-task-master/pull/1698), [#1733](https://github.com/eyaltoledano/claude-task-master/pull/1733), [#1738](https://github.com/eyaltoledano/claude-task-master/pull/1738)

## Spec inputs, prompts and context

The spec workflow uses its own Markdown templates and parser. Custom prompt packs, global prompt extensions and document extraction need independent support.

Issues · [#591](https://github.com/eyaltoledano/claude-task-master/issues/591), [#959](https://github.com/eyaltoledano/claude-task-master/issues/959), [#1060](https://github.com/eyaltoledano/claude-task-master/issues/1060), [#1646](https://github.com/eyaltoledano/claude-task-master/issues/1646)

## Repository maintenance and upstream incidents

Upstream release automation, license discussions, issue-event workflows, dependency changes and credential incidents are specific to that repository. ImperialCommander has its own TypeScript build, Vitest suite, license and CI. This triage does not certify its security or test completeness.

Issues · [#5](https://github.com/eyaltoledano/claude-task-master/issues/5), [#175](https://github.com/eyaltoledano/claude-task-master/issues/175), [#259](https://github.com/eyaltoledano/claude-task-master/issues/259), [#461](https://github.com/eyaltoledano/claude-task-master/issues/461), [#666](https://github.com/eyaltoledano/claude-task-master/issues/666), [#1058](https://github.com/eyaltoledano/claude-task-master/issues/1058), [#1240](https://github.com/eyaltoledano/claude-task-master/issues/1240), [#1594](https://github.com/eyaltoledano/claude-task-master/issues/1594), [#1596](https://github.com/eyaltoledano/claude-task-master/issues/1596), [#1694](https://github.com/eyaltoledano/claude-task-master/issues/1694), [#1704](https://github.com/eyaltoledano/claude-task-master/issues/1704), [#1734](https://github.com/eyaltoledano/claude-task-master/issues/1734)

PRs · [#1455](https://github.com/eyaltoledano/claude-task-master/pull/1455), [#1602](https://github.com/eyaltoledano/claude-task-master/pull/1602), [#1663](https://github.com/eyaltoledano/claude-task-master/pull/1663), [#1664](https://github.com/eyaltoledano/claude-task-master/pull/1664), [#1678](https://github.com/eyaltoledano/claude-task-master/pull/1678), [#1693](https://github.com/eyaltoledano/claude-task-master/pull/1693), [#1730](https://github.com/eyaltoledano/claude-task-master/pull/1730), [#1735](https://github.com/eyaltoledano/claude-task-master/pull/1735)
