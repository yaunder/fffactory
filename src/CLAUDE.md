# src: fffactory CLI

TypeScript for the v2 `fffactory` executable, run and compiled with Bun. Specs
live in `docs/specs/`, tests in `tests/` mirroring this tree.

## Layers

| Directory | Holds | May import |
| --- | --- | --- |
| `domain/` | Pure types and rules: `FactoryInstance`, `FactoryId`, `HostKey`, `Release`, a host's dispatch slots (`Lanes`, schema version 2's, required on every host by completeness, read by the same rule from the documents carrying them on, `readLanes`), a public foreman (`PublicForeman`: its domain name, its ACM certificate, the factory's own, the sources it admits and who signs in, `ForemanIdentity`, `google_workspace` alone, its client secret a reference completeness requires; all but the certificate what its host is told, `PublicSettings`, in factory.json's order, `canonicalPublicSettings`, read by the same rules from the documents carrying them on, `readPublicSettings`) and the second public subnet it needs (`network.secondary_*`, set together, in another zone, inside the VPC and clear of the first subnet), the foreman's operators (`foreman.operators`: at least one tailnet login, none twice compared without case, each by `isLogin`, the action log's login rule too, read by the same rule from the documents carrying them on, `readOperators`), validation, completeness, the accounts whose API credential reaches a host (`deliveredAccounts`), the dispatch settings the foreman's placement gives a host (`dispatchSettingsOf`: the foreman's on its host, none on any other; every reader of a host's dispatch settings asks it), among them the foreman's tick interval, a systemd time span of `s`, `min` and `h` components from 1min to 24h (`isDispatchInterval`), required with `enabled`, read by factory.json's rule from the foreman's configuration (`readDispatchSettings`), whose field list is the rule's own and whose order the configuration is written in (`canonicalDispatchSettings`), a repository and a host's placement read by the same rules from it (`readRepository`, `readPlacement`), each schema version's validation (`documentIssues` over a `SchemaRule`), schema version 1's rule, kept for `upgrade`'s migration alone, `migrateToV2`, the lanes it gives every host (`MIGRATED_LANES`, one slot each), the `SchemaMigration` an upgrade's review shows, with what the foreman's dispatch settings became (`MigratedDispatch`: its cron's interval and the fields dropped), the ambiguity's words, the foreman's interval from its schema-1 cron, in the cron's place, its timezone and directory dropped (`intervalFromCron`: `*/N * * * *` is `Nmin`, `* * * * *` is `1min`) and the words refusing any other (`unmappableCron`, naming the cron only when it is cron's own characters alone), and the backup's path (`instance-migration.ts`), factory ID generation, gap-filling merge; doctor's `CheckResult`, capability grouping, exit-code rule, and tool, cache and release asset readiness rules; the AWS account-match rule, credential selection and caller observations; the VPC quota headroom rule; the resource namespacing rule, factory-ID tags, the log archive's derived bucket name (`archiveBucketName`), a public foreman's resource names (`foremanEndpointName`, `secondarySubnetName`) and the stable host key check; release bundle entry-path rules and the materialization marker; `SUPPORTED_TERRAFORM`, the one Terraform pin, and its cache state; the backend bootstrap plan rules, the create-only read-back rule it shares with the log archive's plan (`createOnlyRefusal`), and the state bucket's and the log archive's readiness rules (`UnreadyBucket`: where it is, what S3 reports and what it lacks; `ArchiveReadiness`, `unreadyArchive`); the factory-wide lock's lease rules; the order the state bucket is emptied in, page by page, the lock's versions set aside (`deletionBatches`) and deleted last, oldest first by when written and the current one alone and last of all (`lockBatches`), and how deleting it ended (`BucketDeletion`, with what became of the lock, `LockAfterDeletion`, `state-bucket-deletion.ts`); `SecretMaterial`, secret names and their factory.json targets, and which secrets a factory owns (`ownsSecret`, `classifySecrets`, which alone makes an `OwnedSecret`), the Region a secret's ARN names, the only one it is asked about in (`secretRegion`), and how deleting one ended (`SecretDeletion`); plans (`plan.ts`: plan IDs, the CLI/pin match guard, resource changes, root output changes (`outputChanges`), `ChangeKind` and `changeTally`, `PlanReview` (the plan an operator approves, as data: a factory plan's target, changes, workers, repositories, control plane, dispatch, the foreman's host's lanes with it, with the placed repositories each worker's dispatch stage registers (`ReviewedDispatch`, from factory.json, never in the saved record), stopped workers, the log archive as planned (`PlannedArchive`) and an upgrade's pin move and schema-1 migration, or backend bootstrap's), `UnexpectedPlan`, the workers whose machine a plan creates, the D11 refusals (a host removed by hand names `fffactory worker terminate KEY`), the refusal to resize a stopped or stopping worker, or any while the EC2 inventory cannot be read, the saved plan record, in two kinds (a factory plan, and a bootstrap plan with `"kind": "bootstrap"`), and their freshness rules, each reason a `StaleReason`) and operation records (`operation.ts`, with the host keys a teardown remembers in its own, `withHostKeys`, read back by `rememberedHostKeys`, and the inspections terminate's and teardown's carry, `InspectionRecord`: `forced` beside the inspection document, `withInspection`, `withInspections`); release compatibility (`release-compatibility.ts`: `RELEASE_COMPATIBILITY`, release precedence, the schema version check, schema version 1 migrated (`SchemaVersionChange`), upgrade's pin assessment and its D11 refusals, and the `PinMove` an upgrade shows, never carrying a pin that is not a plain release); the host protocol (`protocol-fields.ts`: its version, the TODO dropping the pre-version-2 absent-field tolerances, and shared field readers; `host-protocol.ts`: worker paths, the inspect document, its serializer and parser, `RemoteCommand` and the inspect, upload and activate commands; `host-projection.ts`: the canonical non-secret host projection with the credential references delivered to the host, the log archive's bucket and Region while factory.json enables it (`HostLogArchive`) and, on the foreman's host alone, what the foreman is told (`HostForeman`: a public foreman's settings but its certificate, and its operators, each only while declared, so a factory without them projects what it did, its dispatch settings as factory.json declares them, in its field order, `{}` when none, every repository some host places, once, in `repositories[]` order, and every declared host as a `ForemanTarget`, its key, hostname, Paseo password reference, lanes and the keys it places, `foremanTargetsOf`), `projectHost` (one factory.json host) and `projectHosts` (every host of the instance), the accounts a projection delivers (`projectedAccounts`), the one projection every stage sends, plans and checks, its control-plane part (`controlPlaneProjection`: all but `credentials`, `log_archive` and `foreman`, which the control-plane plan alone digests), and `Sha256`; `dispatch-projection.ts`: canonical desired and observed dispatch documents (the desired one carrying the request and its gates alone, no schedule or lanes since host protocol version 2; the observed one carrying a reconcile's `repository_registration`, absent from a document without it), the adoption answer (`DispatchAdoption`, naming the repositories that failed, `failed_repositories`, none from a document without it), the not-requested projection that stops dispatch on one host (`notRequestedDispatchProjection`) and how stopping ended (`DispatchStop`); `installation.ts`: the install steps, step results, the apply document and record, reading the activator's answer, and the `credentials` step's command deadlines, Anthropic key file, key helper and Claude Code managed settings: their composition from what fffactory needs (`claudeManagedSettingsJson`: the helper, `cleanupPeriodDays` while the log archive is enabled, both or none), whether they are fffactory's own (`ownsManagedSettings`) and whether they name that helper (`namesKeyHelper`); `readiness.ts`: the verify document, the runtime account and its PATH, its own tools first (`RUNTIME_PATH`), enrollment states, GitHub's `--active` check, the next actions the CLI names for them (a login, or for an account factory.json delivers, `secret set` then `apply`) and `WorkerEnrollment` (a worker's enrollment grouped: one login, its requirement, each account still to enroll there, and apart the delivered accounts still to enroll), which human output renders from; `rollout.ts`: a worker's outcome (an installed one carries the accounts its projection delivered), the rollout rule, and the first boot wait's deadline and rules); the tailnet peer view and the hostname-match rule and tag check that alone make a `WorkerAddress`, and the devices `worker terminate` deletes (`selectWorkerDevices`: the reported hostname exactly, never the MagicDNS label, and the factory's tag) (`tailnet.ts`); status's inventories, worker verdicts (`stopped` among them) and readiness rule, and the foreman as it reports it, its tick and factory.json's operators too, never judged (`ForemanStatus`, `foremanStatus`, and why it was not asked, `foremanUnread`) (`status.ts`); a public foreman's endpoint as apply and status show it, from the factory root's `foreman_endpoint_dns_name` output: created with its load balancer's DNS name, the CNAME target, only once it passes factory.json's domain-name rule, not created, or unknown with why, never DNS's word (`ForemanEndpoint`, `foremanEndpointOf`, `foreman-endpoint.ts`); repository placement and the per-host repository manifest, the repository readiness that gates dispatch, the unmanaged-checkout rule, `RepositoryObservation` and why the repository stage sends nothing to a worker deferred while its release speaks another host protocol version (`otherProtocolRepositories`) (`repository-placement.ts`); the absolute paths of the checkouts a host's repository manifest places (`placedCheckouts`), one by its path (`placedCheckout`) and the execution backend's backend-neutral registration result (`RepositoryRegistration`: its backend, each checkout `registered`, `present`, `failed` with fffactory's reason or `not_applicable`, and `changed`), its document and its reader, absent or malformed reading as no result (`repository-registration.ts`); the work inspection's document, its parser, the roots it searches (`workRoots`: the repository root, then the execution backend's workspace roots, given), the printable path and branch rules, the log archive's backlog it carries (`WorkArchive`, absent from a document without it, and read as absent when malformed, never invalidating the work inspection), and what counts as unresolved work (`workFindings`, `work-inspection.ts`); the log archive's format v1 (`archive-format.ts`: the keys under a worker incarnation's own prefix, read from `aws:userid` (`archiveKeys`, `callerIncarnation`, `isS3SafeKey`), epochs, source paths, and the `incarnation.json`, journal (captures chained by `base_sha256`) and heartbeat documents with their serializers and parsers, and `ArchiveWriter`, the create-once port the collection run writes the archive through) and the collector's rules (`collector.ts`: the source allowlist and what is never collected (`collectable`, `walkable`, `NEVER_COLLECTED`), the capture decision from a checkpoint entry and a stat (`captureDecision`: unchanged, verify, append or a new generation; `capturedEntry`, `touchedEntry`), the checkpoint document (with where discovery resumes, `discovery_after`), the per-run budgets (`COLLECTION_BUDGET`, `budgetedCaptures`, a first capture over the budget cut to it), the backlog rule by stat alone (`backlog`) and the collector's configuration (`COLLECTOR_CONFIGURATION`, `parseCollectorConfiguration`)), `docs/specs/collector.md`; what the `collector` install step installs (`collector-installation.ts`: the service and timer text, with no tie to the execution backend, what it never reads (`collectorInaccessible`: `factory`'s credential stores, then the backend's private files, given) and the AWS settings it keeps from the SDK (`INHERITED_AWS_SETTINGS`), its provisional limits (`COLLECTOR_LIMITS`), its state directory (`COLLECTOR_STATE`) and the configuration from a host projection (`collectorConfigurationOf`), `docs/specs/host-protocol.md` §The collector step); what the `foreman` install step installs (`foreman-installation.ts`: the foreman's service text, `User=factory`, restarted on failure, SIGTERM's exit 143 a success, fastmcp's environment settings unset (`FOREMAN_INHERITED_SETTINGS`), its tick's oneshot service, `factory`'s PATH and a 2 h start timeout (`FOREMAN_TICK_TIMEOUT`), and timer, the timer's `OnUnitInactiveSec` the dispatch interval verbatim, none without one (`foremanTickUnitsOf`), its command and health deadlines, and the foreman's configuration from a host projection, made only as the foreman reads it back, none from a public identity without its client secret (`foremanConfigurationOf`), `docs/specs/host-protocol.md` §The foreman step); the foreman's last tick (`foreman-tick.ts`: `last-tick.json` in the tick service's state directory, `LAST_TICK`, its times, outcome and summary or reason, `lastTickJson`, `parseLastTick`, `docs/specs/foreman.md` §The tick; as a reader finds it, `none` without a record (`NO_TICK`), `recorded`, or `unreadable` with why, never an empty tick (`lastTickOf`), the tick's timer from `systemctl show` and `list-timers`' answers, enabled, active and next run, each unknown when systemd could not say (`tickTimer`), the two together (`ForemanTick`), and as `host foreman inspect` carries it, its summary and reason left out, absent or malformed read as not reported (`InspectedTick`, `inspectedTick`, `inspectedTickFields`, `readInspectedTick`), §The last tick); the foreman's action log (`foreman-action.ts`: one JSON line per tool call, reads included, refused and failed ones too, in its own version (`ACTION_LOG_VERSION`, 2 since `tool` widened to every tool and `role` was added), with the caller's identity the authorization seam hands on (`CallerIdentity`: `tailnet` on the tailnet listener, `google_workspace` on a public foreman's) and its role, the tool, a read's line (`ReadAction`) given nothing and ending `done` or `failed` (`READ_OUTCOMES`), a tool's that acts (`ActingAction`) its target, agent and login written only once well-formed, else null, the outcome and its reason, a sentence or else fixed words (`UNRECORDED_REASON`), and any text only as its UTF-8 length and SHA-256, the hash given (`textDigest`), held to the reader's rule or no line built, so every line written reads back, a line built field by field (`foremanActionLine`) and read back exactly (`parseForemanAction`), `docs/specs/foreman.md` §The action log); the foreman's tools and roles, which its MCP server serves each caller by (`foreman-role.ts`, [decision 0005](../docs/decisions/0005-foreman-roles.md): the four reads (`READ_TOOLS`), the three tools that act (`ACTING_TOOLS`) and all seven (`FOREMAN_TOOL_NAMES`), `reader` and `operator` (`ROLES`, `Role`), a caller with its role (`Caller`), the tools each role is served (`ROLE_TOOLS`: a reader the reads, an operator every tool), and a caller's role (`roleOf`: `operator` only for a `tailnet` identity whose login is among the operators given, compared without case, every other caller, every `google_workspace` one included, a `reader`)); the control-plane change classification table and the maintenance-deferral rule that never interrupts busy agents, decided from the worker's activity, and the words every deferral is reported in, for busy, unknown and outdated activity (`maintenanceDeferral`, `preActivationDeferral`, `change-classification.ts`); fffactory's agent states (`AgentState`: `working`, `needs_input`, `finished`, `failed`, `stopped`), naming no Paseo status, a worker's agents as the CLI read them (`AgentsObservation`: listed, unknown, or `outdated`, an answer without them from a release before agent states), the busy rule every gate and deferral judges by (`workerActivity`: busy while any agent is `working` or `needs_input`, idle when none is, unknown when unreadable) and its words (`busyAgents`), the one object status and `worker inspect` report it as (`agentActivity`: state, reason and each agent), and the control-plane activity and action documents with their parsers, the activity parser refusing an answer without `agents`, and the reader of a version-1 activity answer, for the pre-activation deferral alone (`parseVersionOneActivity`) (`control-plane.ts`); the dispatch readiness gates (the adoption gate's failure naming the repositories that failed, never the host, `AdoptionState`), the requested-versus-active dispatch state and the dispatch readiness progression (`dispatch-readiness.ts`); dispatch policy, the dispatcher's pure rules: the repositories a manifest places on a host, which issues are standalone work (`standaloneIssue`: `ready` and `ffflow-task`, no `epic-*` label, not `ffflow-epic`), an epic's and a standalone issue's readiness (external dependencies, none sibling for an issue, pull requests naming a task, by the Python dispatcher's expressions but for every `#N` on a `Depends on` line), what blocks skipped work (`Blocker`: the open pull request naming its task, `openPullRequestSkip`, the run holding it, by target in `hosts[]` order, `targetChoice`'s, or its epic's remote branch, `branchExistsSkip`; none for every other skip, its words unchanged; `Skip`, a summary's `Skipped` entry's reason and blocker), the dispatch lanes, `epic` and `issue`, each lane's capacity by the busy rule against the slots a target's configured `lanes` give it (`busyDispatched`, `capacityReached`, 0 slots always full) and its full lane's words (`SKIPS.laneFull`), a count per lane (`PerLane`) and the summary's entries' `epic: N` or `issue: N` (`summaryWork`), the target work launches on among every target read (`tickTargets`, each listed one's lanes counted from its own runs; `targetChoice`, first that applies: placed nowhere `unplaced`, never a skip; a target placing the repository that could not be read skipping its work, `SKIPS.targetUnknown`, never a slot or no duplicate, a run on an unknown target no longer placing it held only by the pickup marker and an epic's remote branch; no listed target placing it with a free slot, its lane's full words; a run launched for it on any listed target, `existing dispatched agent`; else the candidates by most free slots in the lane, ties in `hosts[]` order; `takeSlot`, a launch's slot taken before the next choice), the words of every candidate failing to prepare, each named with its reason in the order tried (`SKIPS.unprepared`, `PreparationFailure`), and of a run its target did not start (`SKIPS.notStarted`), and the tick's summary across targets (`targetsDispatchSummary`: `cap`, `running` and `running_after` per target per lane, `PerTarget`, `unknown` targets with their reasons, `started` naming its target, `TargetStarted`), the launch's stamp, branches (`dispatchBranch` by kind, `issueBranch`) and invocation by kind (`invocationFor`: `workEpicInvocation`, `workIssueInvocation` and its TODO on FFFlow's integration surface), the pickup comment a launch posts on its work's issue (`pickupComment`, its hidden marker's values percent-encoded) and the hold its marker makes when dispatch's own login wrote it (`isPickupMarker`, `SKIPS.pickedUp`), how a failed post is said (`pickupCommentFailed`, a started run's `warning`), how it reads a tool's text (`toolText`), the open pull request list's command, its fields the caller's, and its reading, whether a head is a fork's only when gh said a boolean, which the foreman's run reads share (`openPullRequestList`, `readPullRequests`, `PullRequest`, an author's login, `authorLogin`), its summary, indented JSON, and the adoption check's report (`AdoptionReport`) (`dispatch-policy.ts`); a placed checkout's preparation on request, `host dispatch prepare`'s one document, `prepared` with the checkout and its base or `refused` with why (an alias not placed, `NOT_PLACED`), on one line, and its parser, the last non-empty line of a target's output read as the document alone, a malformed field named, never quoted, the one command the foreman has a target run, the release's executable with fixed arguments and `--hold`, for an alias only (`preparationCommand`), how long it holds after its document (`PREPARATION_HOLD_MS`), and what a target answers the foreman, those or `unknown` with why (`Preparation`, `preparationJson`, `parsePreparation`, `TargetPreparation`, `dispatch-preparation.ts`); runs on the execution backend (`run.ts`: `RunRequest`, `RunHandle`, `RunStart`, how an act on a run ended (`RunActOutcome`: `done`, `failed` or `unknown` with why) and an answer to what it waits on (`PermissionAnswer`: allow once, or deny with an optional message, never "allow always"), `Run` (with its work and lane when reported, and, read from a remote target, where it works when a branch is reported, `workspace`: a `RunWorkspace`, its branch and its base and project when printable, none without a printable branch (`runWorkspace`), and in `needs_input` what it waits on, `waiting`: each `PendingRequest`, its ID (`isRequestId`), kind, `tool` or `question` (`PENDING_KINDS`), name, title and detail), `WorkerRuns`, the kinds of work (`WorkKind`: `epic`, `issue`) and their lanes (`Lane`, `laneOf`), the launch identity (`LaunchedWork`, with its kind, and `LaunchIdentity`) and its equality (`sameWork`, kind included, `launchedFor`, the duplicate check's rule), a lane's runs (`inLane`, none launched before lanes), and runs read as agents, `workerAgents`); the foreman's reads (`foreman.ts`: its configuration, `/etc/fffactory/foreman.json`, its placement, a public foreman's settings as told, its client secret's reference required (`ConfiguredPublic`), its operators as told, dispatch settings as declared, none defaulted, the repositories placed, none twice, and targets, each with its lanes and the keys it places, each carried and none twice (`ForemanConfiguration`, `parseForemanConfiguration`, `foremanConfigurationText`), and the answers of its four reads, three from every target's runs, each target listed or unknown with its reason, never empty (`runsAcrossWorkers`, `stuckAgents`, each run with its workspace and its open pull request, joined by its repository, its work's or the placed checkout its workspace's project is on its target, and its branch, the head of a pull request gh says is from that repository itself, never a fork's of the same name, `none` or `unknown` with its repository's list's reason, never `none` in its place (`runPullRequest`, `RunPullRequest`, over each repository's list, `RepositoryPulls`, `PullRequestList`, `ListedPullRequest`, `OpenPullRequest`); `dispatchStatus`: the dispatch settings with the interval, the tick as read, and each lane's configured slots against `busyDispatched`), and blocked work, the last tick's skips as recorded, each with what holds it now (`blockedWork`, `BlockedWork`, `Holder`: a pull request's or branch's runs on that branch in that repository on any target by `runPullRequest`'s repository join, a run blocker's run as read now or `not_listed`, every unreadable target `unknown`, none without a blocker or with a malformed one; a tick without a summary answered as read, never an empty list), what an acting tool's call refuses (`ActCall`, `admitAct` before its target is read: a target the configuration does not declare, an agent or request not of its ID's form, a prompt empty or a prompt or message over `ACT_TEXT_LIMIT`, 65,536 UTF-8 bytes, a message with allow, an empty one none with allow or deny (`answerMessage`); `actRefusal` after: its target unreadable, its agent not listed by its exact ID, for `send_prompt` an agent in `needs_input`, for `answer_permission` a request the agent does not wait on, each in fffactory's words with its next action, naming only an ID that passed its format check), where its MCP listens: port 6768 (`FOREMAN_PORT`) on the one tailnet IPv4 address tailscaled reports, never every address or loopback (`tailnetListenAddress`), and a public foreman's second listener, port 6769 (`FOREMAN_PUBLIC_PORT`), whose keep-alive outlasts its load balancer's idle timeout (`FOREMAN_ENDPOINT_IDLE_TIMEOUT_S`) on the one unicast private IPv4 address instance metadata reports, never every address, loopback, link-local, multicast or broadcast (`privateListenAddress`), and what apply verifies of it and status shows: `host foreman inspect`'s document, each target `readable` or `unknown` with its reason, `targets` null without a configuration, and the tick (`ForemanInspection`, `foremanInspectionJson`, `parseForemanInspection`, `FOREMAN_INSPECT_COMMAND`), and that document as the CLI had it, or why not (`ForemanRead`), a target's presence by EC2 and the tailnet (`targetPresence`, EC2's word null when its inventory was not read), the rule that fails only a target online, and running unless EC2's inventory was not read, that it cannot read (`targetReach`), and the foreman's verdict and next actions, the tailnet grant on the backend's port among them (`foremanVerdict`, `foremanGrant`)); `fffactory worker stop|start|terminate`'s rules: the one target machine, what each EC2 state means for an action, the gates of stop and terminate (terminate's also read the current work and the repository result, and pass a stopped machine uninspected), the confirmation rules (y/N, `--yes`, terminate's typed key and `--confirm`), the admin client's refusals, the tailnet device removal's outcome, the bounded waits and their words, and `WorkerCommand`, the command as run that every next action reruns (`terminate` or `terminate-keep`), terminate's own next actions for its gates (`terminateGateActions`), and how a worker on a release from before agent states is replaced (`replaceOutdatedWorker`, after the check by hand `outdatedReplacement`, which inspect's gate actions name as `RemovalGateActions.outdated`) (`worker-lifecycle.ts`); `fffactory worker inspect`'s verdict (removable, refused, or not inspected and why) and the inspection document it prints and terminate's and teardown's records carry, free of next actions and of any command's flags, built from terminate's inspection, or what its machine decides, judged by `removalGate`, with a refusal's next action beside it for the judging command's actions, and inspect's next actions and exit code, and each worker's unarchived evidence, never judged, unknown unless its work inspection counted it, and when a removal says it (`RemovalInspection`, `WorkerRemovability`, `workerRemovability`, `inspectGateActions`, `removalExitCode`, `UnarchivedEvidence`, `UNARCHIVED_UNKNOWN`, `saysUnarchived`, `worker-removability.ts`); terminate's removal of a host: factory.json without it by own entries (the last host leaving `hosts` empty, a complete factory with no worker; the foreman placed on it going with it, `foremanGoesWith`, a public foreman's host refused before anything reaches AWS, `publicForemanHostRefusal`), the scoped removal rule over Terraform's JSON plan and the words of its failures (`host-removal.ts`); teardown's guarded destroy plan rule over `plan -destroy`'s JSON plan (`destroyPlanRefusal`: only deletes, reads and no-ops, root outputs only deleted or left, each instance deleted the one EC2 lists for its host) and its agreement with Terraform's exit code, root output changes counted (`destroyPlanMismatch`), what listing the factory's tagged VPCs showed (`VpcInventory`), the devices it deletes and lists (`selectFactoryDevices`, D9: `<id>-<key>` for every known key, any other tagged `<id>-*` only under a generated ID, `isGeneratedFactoryId` in `initialization.ts`), the secrets it keeps (`keptSecrets`: tagged, and referenced not owned, those already absent left out), the references under `<id>/` to look up (`unlistedReferences`) and the refusal of one that cannot be (`secretUnresolved`, worded for why: `UnresolvedSecret`), the typed factory-ID confirmation, its gates' next actions (`teardownGateActions`, over `removalGate` and `RemovalGateActions` in `worker-lifecycle.ts`), the review invalidated by EC2 instances changed since it (`machinesChanged`), the review and report, carrying only printable fields (`ShownMachine`, `ShownDevice`, `ShownSecret`: no tag, no malformed host key), where a partial teardown stopped and what remains of each kind (`TeardownStop`, `remainingAt`, `stoppedPartWay`), the devices listed but kept carried past the devices step (`ListedDevices`), an interruption's words (`interruptedTeardown`), the state bucket's outcome (`TeardownBucket`: `deleted`, or `not_found` without one), why it runs without the lock when there is no state bucket, claiming only what EC2 showed (`ranWithoutLock`), and the IAM outside EC2 it leaves to the operator then (`checkOutsideEc2`), the log archive it keeps (`archiveKept`), each worker's unarchived evidence its review previews and its report says (`WorkerUnarchived`) and the factory.json it leaves, which apply would create again (`factoryJsonKept`), and the words of its refusals (`taggedWithoutBucket` among them) (`teardown.ts`; `TEARDOWN_OPERATION` and its stage statuses in `operation.ts`). No layout of a plan, its review or its refusals, a held lock or apply's worker lines as text: that is `cli/presentation/`'s. | Nothing outside `domain/`. No `node:*`, no Bun APIs, no I/O. |
| `application/` | Use cases (`resolveInstance`, `validateInstance`, `initInstance`, `doctor`, `requireExpectedAccount`, `bootstrapBackend`, `beginFactoryOperation`, `applySavedBootstrap`, the factory lock's `acquireFactoryLock`, `withFactoryLock`, `settleFactoryLock` and `breakFactoryLock`, `setSecret`, `deleteOwnedSecret`, `planFactory`, `applyFactory`, `applyWorkers`, `applyRepositories`, `applyControlPlane`, `applyDispatch`, `verifyFactory`, `verifyForeman` (`host foreman inspect` on the foreman's host through `inspectForeman`, `inspect-foreman.ts`, then EC2 only once a target was not read), `upgradeFactory` (with `upgradeSource`, factory.json's text read by its schema version's rule, a schema-1 one migrated), `factoryStatus` (the foreman's inspection on its host through `inspectForeman` too), `readForemanEndpoint` (a public foreman's endpoint from the factory root's outputs, `Provisioner.output`, for apply after its infrastructure stage and for status, a failure the endpoint unknown with why, `foreman-endpoint.ts`), `inspectWorker`, `inspectRepositories`, `inspectWork`, `inspectDispatch`, `stopDispatch`, `stopWorker`, `startWorker`, `terminateWorker`, `inspectRemovability` (`worker inspect`, lock-free), `teardownFactory`; the log archive's part of the infrastructure stage, `planArchive` and `archiveState` in `log-archive.ts`; and what removing a worker needs, shared by terminate and teardown: `inspectForRemoval`, `openTailnetAdmin`, `deleteDevices` in `worker-removal.ts`; and `readAgents`, a worker's agents through the `ControlPlane` port, unknown without one, beside it in `control-plane.ts`) and the ports they call (`InstanceStore`, `ToolProbe`, `CacheDirectoryProbe`, `AssetBundle`, `CallerIdentity`, `VpcQuotaProbe`, `ManagedTerraformProbe`, `Provisioner`, `LockStore`, `SecretStore`, `Approval`, `OperatorPrompt`, `PlanStore`, `HostTransport`, `TailnetPeers`, `MachineInventorySource`, `MachineControl`, `TailnetAdmin`, `ControlPlane`, `WorkflowQueue`), each port in its own file beside the use cases (`Approval` takes a `PlanReview`, never lines to show); the Terraform input projection (`projectFactoryVariables`, with a public foreman's front door, `public_foreman`, only while declared, `projectBackendVariables`, `projectArchiveVariables`); `describeSource`, the discovery source's published words; `releaseAssetsDirectory`, `managedTerraformPaths` and `planStoreDirectory`, the cache layouts. | `domain/`, and pure `node:path`. |
| `infrastructure/` | Adapters implementing application ports (`filesystemInstanceStore`, `localToolProbe`, `filesystemCacheDirectory`, `releaseAssetBundle`, `stsCallerIdentity`, `awsVpcQuotaProbe`, `s3LockStore`, `secretsManagerStore`, `ec2MachineInventory` (the factory's tagged instances and VPCs) and `ec2MachineControl` over the shared `aws-session.ts`, `terminalPrompt`, `filesystemPlanStore`, `sshTransport`, `tailscalePeers`, `tailscaleApiAdmin` (the `TailnetAdmin` over Tailscale's API, at `tailscaleApiBase`: the loopback stand-in `FFFACTORY_TAILSCALE_API` names, for tests, read only run from source), `paseoControlPlane` (the `ControlPlane` over the host protocol: the Paseo backend's operator-side maintenance adapter, the one definition of Paseo's port (`PASEO_PORT`), which it gives as `tailnetPort` for the grant apply's foreman verification names, and the foreman's remote adapter imports), `ffflowGithubWorkflowQueue` (the `WorkflowQueue` over the host protocol), and managed Terraform in `terraform/`, with `NAMED_RESOURCES` and the namespacing check over a JSON plan), and the release tarball codec. | `application/`, `domain/`, Node and Bun APIs. |
| `host/` | The worker side of the host protocol (`docs/specs/host-protocol.md`): what `fffactory host` subcommands do on a worker, `workerInspector`, `workerApplier`, `workerVerifier`, the repository reconciler, `workerControlPlane`, the control-plane endpoint (`host control-plane activity|install|reload|restart` and `host agents`, which a release's Python dispatcher before #142 runs as `factory` for its capacity check: privilege, the projection and the password read by reference, the rest asked of the backend), `workerDispatcher`, the dispatcher (`host foreman tick`, the one dispatch path, the tick run by the foreman's tick timer, from any directory with the foreman's configuration's launch settings, its gates unmet and a held lock skipping it, a gate's document unreadable or invalid failing it, each tick recorded in `last-tick.json` (`runForemanTick`): the foreman's configuration's factory ID, repositories and targets with their lanes, never the manifest, GitHub and Git reads in its caller's environment, each repository's adoption check on its own host, dispatch's login once a tick and each epic's or issue's comments for its pickup marker, epics and standalone issues, each in its own lane, its only GitHub write the pickup comment posted after a launch, the body on standard input, naming the target launched on, the dispatch lock in `factory`'s state directory, every target's runs read once through `DispatchTarget`, its own host's included, for each target's capacity and the duplicate check, an unknown one skipping its repositories' work, never the tick, the candidates asked in turn to `prepare` and the run started on the first prepared, never another after a failed launch, `DispatchTargets`, on a host `hostTargets`), a worker's preparation of one placed checkout, which the tick asks a target for (`prepareCheckout`, `host dispatch prepare ALIAS --json`, on request run as `factory` by the foreman, from the host's own manifest, taking no lock) and `rootAdoption`, its adoption check for the activator's `dispatch adoption`, over the foreman's configuration's repositories, placed on any target, naming each that failed, `ExecutionBackend`, the worker's one execution-backend interface (its `layout`, the workspace roots and private files as data, `registerRepositories`, `runs`, every run read as agents, and the maintenance group `install`, `reload`, `restart`), chosen in one place (`executionBackend`, hardwired to Paseo), and `paseoBackend`, its Paseo adapter, the only worker code naming Paseo's CLI, setup program, unit, bcrypt cost, labels and paths, with `paseoRuns`, its run adapter, and `paseoAgentState`, the one translation of Paseo's agent statuses into fffactory's agent states, which the remote adapter shares, `DispatchTarget`, the foreman's port to one dispatch target over the tailnet (`runs`, `startRun`, `prepare`, which takes the configuration's repository record, and the acts on a run, `sendPrompt`, `stop` and `answerPermission`), and `paseoRemote`, its Paseo adapter, the only code naming Paseo's client package, on the daemon port `infrastructure/paseo-control-plane.ts` names (`PASEO_PORT`; `@getpaseo/client`, pinned to `PASEO_VERSION`, imported at a call's start; the target's password read by its reference at each call and held only in memory; every read's failure unknown in fffactory's words; a launch as `paseo run` makes it, a worktree workspace then its agent, labelled by `paseoBackend`'s one definition, `launchLabels`, its failures in fffactory's words; a preparation as a terminal in the registered checkout's workspace running only `preparationCommand`'s, read from a wide capture until its document shows and always killed, within 15 minutes, its connecting within the adapter's own budget, its failures unknown in fffactory's words; an act as the Paseo CLI's `send --behavior queue`, `stop` and `permit` make it, through the client's `DaemonClient`, its agent and request IDs checked before anything is asked, a stop cancelling the turn alone, an answer allow once or deny, never "allow always", its failures `failed` or `unknown` in fffactory's words, no prompt or message in any; its deadlines on the host's `Clock` (`clock.ts`, `systemClock`, which the foreman's reads keep too)), the foreman's reads over that port (`foremanReads`: its configuration read through the worker's root, missing or invalid an error, and every target read concurrently, each within its own budget on an injected clock, a slow or failing one unknown, every repository's open pull requests listed with `gh` as `factory` beside them for the run reads and blocked work (`ghPullRequests`, `listPullRequests`), a failing one unknown for its repository alone, and the tick as read on its host for dispatch status, blocked work and the inspection, `last-tick.json` under the root and its timer asked of `systemctl`, read-only, never failing the read, `readTick`, `foreman-read.ts`), `dispatchTarget`, the one place a target's adapter is chosen (hardwired to Paseo's), and `hostTargets`, a host's port to each target with each call's budget and its password's reader, the foreman's MCP server (`host foreman serve`, run as `factory` by its service: `workerForeman` and `startForemanServer` in `foreman-server.ts`, and `host foreman inspect`, run unprivileged over SSH as `fffactory-admin` by apply's verification and `status`, `workerForemanInspector` in `foreman-inspect.ts`, its targets' passwords read with `ADMIN_INSTANCE_ROLE_AWS_ENV`, fastmcp over streamable HTTP on the tailnet IPv4 address and port 6768 alone, four read-only tools answering the foreman's reads, three tools that act on an agent (`send_prompt`, `stop_agent`, `answer_permission`, their parameters a Standard Schema of fffactory's own carrying their JSON Schema, every call checked, its target read afresh, acted on through `DispatchTarget` and logged, `foremanActs` in `foreman-acts.ts`), every tool registered on every listener and served by the caller's role (fastmcp's `canAccess` on `ROLE_TOOLS`, so a reader is shown and may call the reads alone, each acting call checking the role again, `actingCall`), and a health endpoint, every request authorized afresh through the seam in `peer-identity.ts`, tailnet identity by `tailscaled.ts`'s whois, a tagged or unresolved peer refused, the accepted caller's identity and its role (`roleOf` over the configuration's operators, none when absent) kept with the session for every tool's call (`ForemanSession`); the action log appended as `factory` in its state directory (`FACTORY_STATE`, beside the dispatch lock), one line per call, appends serialized in one in-process queue, rotated before passing 10 MiB with four rotated files kept, a partial or unflushed line truncated away, a line not written said and never thrown (`appendForemanAction`, `FOREMAN_ACTIONS`, `ACTION_LOG_MAX_BYTES`, `ACTION_LOG_KEPT`, `actionTextDigest`, `foreman-actions.ts`); each target's password read with the AWS CLI as `factory` with the instance role alone, `INSTANCE_ROLE_AWS_ENV`; a public foreman's second listener on the host's private address, from instance metadata (`instance-metadata.ts`), and port 6769, its Google client secret read the same way at start, registering the same tools, every caller there a reader served the reads alone, and, alone, the OAuth routes of fastmcp's `GoogleProvider` (`googleSignIn`, at most `MAX_CLIENT_REGISTRATIONS` client registrations since start, the next refused), every request decided by the Google Workspace rule alone (`googleWorkspaceAuthorization`, `google-identity.ts`: the `hd` claim the hosted domain, without case, and a verified email, handed on as a `google_workspace` identity; no sign-in a 401 with the challenge), on both listeners or neither), `DispatchTrigger`, the worker's dispatch trigger (`reconcile`, `inspect`), chosen in one place (`dispatchTrigger`, hardwired to the foreman's tick timer), `systemdTrigger`, its systemd adapter (`systemd-trigger.ts`: the cutover, the legacy schedule through the `LegacySchedule` port, `paseoLegacySchedule` in `paseo-backend.ts`, and the legacy skill removed, then the tick's timer enabled only for an active projection, or disabled, and inspected with each difference named), and `workerWork`, the work inspection, searching the backend's workspace roots, with the log archive's backlog, counted as root by the collector's own discovery (`discoverSources`) (`workerEndpoint` together), and `collectOnce`, one collection run of the log archive's collector under its own lock, writing through an `ArchiveWriter` (`docs/specs/collector.md` §Run), `workerCollection`, `host collect --once` (its configuration, the run and its heartbeat, over a `CollectionSystem`, `localCollectionSystem` on a worker), and `openInstanceArchive`, the `ArchiveWriter` over S3 as the instance role (§Credentials and publishing), and `workerCollectorStep`, the `collector` install step that installs or removes the collector's timer, given the backend's private files, and `workerForemanStep`, the `foreman` install step that installs, restarts and health-checks the foreman's service on its host, or removes it, sharing `unit-step.ts`'s systemctl and root files with the collector's, over a `WorkerSystem` (root directory, process runner, hostname, machine, free space; for apply also the clock, privilege, standard input, release and install lock) that tests replace. An adapter layer beside `infrastructure/`, run only on workers. | `domain/`, `infrastructure/`, Node and Bun APIs. Never `application/`'s operator use cases or `cli/`. |
| `cli/` | Driving adapter and composition root: argument parsing, output, exit codes; `cli/descriptor-lines.ts`, both streams' raw line writers and shared queue, never `console` (`docs/specs/cli-output.md` §Plain output); `cli/release.ts` is the single source of the running release version; `cli/presentation/`, the human layout of what use cases return as data (`presentation/plan.ts`: every plan review, plan refusal and `StaleReason` in blocks, `plan`'s Next block, the unready state bucket's guidance, and the still unstyled removal plan, with its line saying the foreman goes with its host; `presentation/lock.ts`: a held lock and the lock refusal; `presentation/instance-source.ts`: the `Instance:` line and the restyled commands' header; `presentation/command-line.ts`: the `fffactory` commands a Next block names, with the instance and profile given, shell-quoted, and those fffactory's own words name, as code spans (`withCommands`); `presentation/apply.ts`: apply's and upgrade's run, its Applying rows, its Result and its one Next block from the complete `FactoryApply` (a saved bootstrap plan's too), each line for its stream; `presentation/workers.ts`: a worker's Result row across its stages, a `Registration` row naming the checkouts its dispatch left unregistered, and its enrollment's Next steps rendered from a `WorkerEnrollment`; `presentation/teardown.ts`: teardown's review, its steps under the Removing section, and each outcome as one report on one stream, the commands fffactory's own words name as code spans (`withCommands`); `presentation/worker-inspection.ts`: `worker inspect`'s report and its refusal of a KEY, and `presentation/agents.ts`: a worker's agents in one line (status's `Agents:` line too) and by state, in the same words for each state; `presentation/foreman.ts`: status's `Foreman:` lines, its `Operators:` line among them, and a public foreman's endpoint and its CNAME in the words apply's Result and Next block share (`endpointSpans`, `cnameSpans`); `presentation/style.ts`, `color.ts` and `blocks.ts`: the style roles, the color rule and the layout blocks, with their own rules in [`cli/presentation/CLAUDE.md`](cli/presentation/CLAUDE.md)). | Everything. Only `cli/main.ts` touches `process`, the random source, and wires concrete adapters. |

Dependencies point inward: `domain <- application <- infrastructure, cli`, and
`domain <- host <- cli`.

## Rules

- Define a port in `application/` only when a use case calls it. No speculative ports.
- Only the files on the execution-backend boundary's allow-list name Paseo's behavior: its
  CLI, paths, environment, port, unit, package, auth wrapper or labels
  (`docs/specs/execution-backend.md` §The boundary, `tests/execution-backend-boundary.test.ts`).
  In `src/` those are the three Paseo adapters, `host/paseo-backend.ts` (with the legacy dispatch
  schedule the systemd trigger removes), `host/paseo-remote.ts` and
  `infrastructure/paseo-control-plane.ts`. New code reaches the
  execution backend through `ExecutionBackend`, a remote dispatch target from the foreman through
  `DispatchTarget`, the trigger through `DispatchTrigger`, and the backend's maintenance from
  the operator through `ControlPlane`, never Paseo directly; a second backend is a new adapter
  behind those seams, never a branch in their callers. #93's quarantined names stay in the files
  that use them today.
- Human-only layout lives in `cli/presentation/`; `domain/` and `application/` return data.
  Published wording, the words a JSON report carries (`summary`, `next_action`, `details`),
  stays where it is made, and human output reuses it rather than restating it. The exceptions
  so far: `describeSource` (`application/resolve-instance.ts`), which doctor's `instance`
  summary embeds; `describeNextAction` and `pendingEnrollmentLines` (`domain/readiness.ts`),
  status's enrollment `details`, with `NextAction.summary` its `next_action`; and the
  `details` builders of `domain/aws-account.ts`, `vpc-quota.ts` and `status.ts`. Changing one
  changes a published report. Never import `cli/` from `domain/` or `application/`, and never
  map the same thing twice in different words.
- Color policy is wired only in `cli/main.ts`, which reads each stream's `isTTY` and the
  environment once (`streamStyles`); every other module takes the `Style` that `CliContext.out`
  or `err` carries, and JSON is never styled (`docs/specs/cli-output.md`).
- A mutating use case takes the account check's `AllowedAccount` as proof, or runs
  `requireExpectedAccount` itself, before any AWS call that could change anything.
- Every stage of a mutating factory operation runs under the one factory-wide lock
  (`application/factory-lock.ts`, `docs/specs/provisioning.md` §Lock). Nothing takes it
  over or expires it; only `fffactory lock break`, confirmed by the lock ID, removes it,
  and logs the break first. An interrupted operation never releases it
  (`settleFactoryLock`), and records each step in its operation record.
- Apply applies only the exact plan approved: a fresh plan approved at the terminal, or a saved
  plan named by its ID, whose freshness (factory.json's text, release and assets, account,
  Terraform state revision, age) is checked first (`docs/specs/plan-apply.md`). A saved
  bootstrap plan is bound to the state bucket's absence in place of a state revision, and to
  `backend.tfplan`: `applySavedBootstrap` plans nothing, rechecks the bucket missing and the
  file's SHA-256 right before applying exactly that file, reads it back as its record's
  create-only changes, spends the plan right before its apply starts (`PlanStore.spend`: its
  record durably removed, never loadable again, its file kept for Terraform), takes the lock
  right after the bucket exists, and apply records `plan_id` with the `backend` stage alone and
  stops: the factory is planned next, never in the same apply. `planFactory` saves that bootstrap plan
  while the bucket is missing, and a factory plan once it exists; a plan refused or failing
  saves nothing and leaves no plan directory. With `log_archive.enabled`, the infrastructure
  stage checks the archive through the same `LockStore` (D7: `bucketExists`, `archiveReadiness`;
  no port of its own): a missing one is planned create-only into `archive.tfplan`, which a saved
  factory plan then binds by SHA-256 beside `factory.tfplan` (`creates_archive`, stale once the
  archive's presence changed, `archiveStaleness`), and apply applies it after approval, under
  the lock, then the factory root, in the infrastructure stage, never a stage of its own (D5);
  a present, ready one plans nothing; an unready one is refused. Right after approval, before
  an upgrade's pin moves or anything is applied, every plan with the archive, saved or not,
  rechecks it as found (`approvedArchiveChanged`): stale once one it creates exists or one it
  found is gone, refused unready once one it found ready lacks a setting.
  fffactory writes no object in the archive. Without it nothing of this runs. The workers
  stage (`application/apply-workers.ts`) is the second step under the same lock and record, and
  its changes, each declared worker's install, are in the one plan approved. The repositories
  stage (`application/apply-repositories.ts`) follows it under that lock and record, and its
  per-worker manifest projection is also shown in the approved plan; a new stage follows the
  same rule. The dispatch stage never fails a worker the workers stage skipped (its maintenance
  deferred, offline, ...): it sends it nothing and reports it `skipped`, which exits 2, not 1
  (`docs/specs/dispatch.md` §Skipped workers). A reconciled worker's dispatch outcome carries the
  repository registration its reconcile reported, its kind unchanged; a checkout left
  unregistered is a gap (`registrationGap`, `application/apply-dispatch.ts`) that leaves the
  worker not ready and exits 2, never 1 (`docs/specs/plan-apply.md` §Apply). Only a deferred worker also bypasses the
  control-plane stage; one skipped for another reason that the tailnet still locates is
  reconciled there, and may fail. A worker whose machine is stopped is no skip: apply reads the
  EC2 inventory once under its lock (`declaredMachines`), the plan shows the worker skipped, a
  saved plan records it (`stopped_workers`, stale once it changes), and every stage sends it
  nothing and reports it `stopped`, which never makes the operation partial. A plan that changes
  the instance type of a worker stopped or stopping, or of any while the inventory cannot be
  read, is refused (`resizeRefusal`): the pinned AWS provider starts an instance to resize it
  (`docs/specs/plan-apply.md` §Stopped workers). The workers stage waits, within
  `FIRST_BOOT_DEADLINE_MS`, only for the workers whose machine the approved plan created
  (`createdWorkers`), never for one missing for another reason, and the match rule's refusals
  still apply at every look (`docs/specs/plan-apply.md` §Waiting for a new worker). Waiting goes
  through the injected `sleep` (`CliContext.sleep`) and checks `interrupted` after every sleep.
- Only the release factory.json pins may change the factory: `plan`, `apply`, `secret set`,
  `worker stop|start|terminate` and `teardown` refuse otherwise (`pinRefusal`). `upgrade` moves the pin forward
  (migrating a schema-1 factory.json with it, its text kept first, create-only, by
  `InstanceStore.create`, as `<factory.json>.schema-1.bak`),
  writing it under the lock once its plan is approved; `init` and `lock break` are not guarded
  (`docs/specs/plan-apply.md` §CLI/pin match guard). What a release declares about the
  factories it can operate is `RELEASE_COMPATIBILITY`, never the bundle's `release.json`,
  which the activator on existing workers reads.
- Secret material is a `SecretMaterial` from a hidden prompt, standard input or
  `SecretStore.read`, never a command argument; only a `SecretStore` adapter calls `reveal`,
  `tailscaleApiAdmin`, for the admin client's token requests (one renewal per call
  refused with HTTP 401), the worker's `credentials` step (`host/credentials.ts`), onto a
  delivering command's standard input (`docs/specs/credential-delivery.md`), the worker's
  control-plane install (the Paseo backend, `host/paseo-backend.ts`), only into the Paseo password's bcrypt hash
  (`docs/specs/control-plane.md` §The daemon password), and a public foreman's sign-in
  (`googleSignIn` in `host/google-identity.ts`), only into fastmcp's `GoogleProvider`, in memory,
  which sends it to Google's token endpoint alone (`docs/specs/foreman.md` §The public listener). factory.json keeps only
  the ARN (`docs/specs/secrets.md`). Arguments of `secret` are never echoed.
  `tailscale.admin_client_secret`, the operator's admin-tier Tailscale OAuth client, never
  reaches a worker: neither the host projection nor the Terraform inputs carry it, so the
  hosts' IAM policy cannot read it.
- A secret is deleted only as an `OwnedSecret`, through `deleteOwnedSecret`: its name under
  `<factory ID>/` and both fffactory tags exact, never a referenced source such as `fffv/*`.
  It is `absent` only once `DescribeSecret` no longer finds it; a forced deletion that
  succeeded, a timeout or a denial is never proof (`docs/specs/secrets.md` §Deleting a
  factory's secrets). ListSecrets lags, so a factory.json reference under `<factory ID>/` it
  did not list is described (`SecretStore.describe`) and judged by the same `classifySecrets`;
  one whose ownership cannot be told is never taken for kept or absent (§Listing).
- The state bucket is deleted only by `LockStore.deleteBucket`, never by Terraform
  (`prevent_destroy`): every version and delete marker by version ID, each listed page before
  the next, the lock's only once every other is gone, oldest first and the current one alone
  and last, stopping at the first refusal, so a failure before them leaves the factory locked
  and none revives an earlier holder's lock; then DeleteBucket, whose success, or S3's 404,
  alone makes it `absent`. The lock goes with the bucket: on `absent` its caller neither releases it nor
  writes an operation record, and `remains` says whether it is still held (`lock`)
  (`docs/specs/provisioning.md` §Deleting the state bucket).
- A command is a `Command` in `cli/commands/<name>.ts`, registered in `cli/run.ts`.
  Commands receive a `CliContext`; they never read `process` directly.
- Commands return exit codes; `run` maps unexpected errors to exit 1.
- Never echo configuration values in messages or logs: they may hold a pasted secret.
  A command may echo a value it generated itself, such as a new factory ID, and a
  value whose validated format cannot hold a secret: a key that passed its format
  check, `aws.account_id`, `aws.region`, a release pin that is a plain
  `MAJOR.MINOR.PATCH` (never one with a prerelease part), a validated
  `foreman.public.domain_name`, which DNS and its certificate publish anyway,
  and, in `status` alone, `foreman.operators`' logins, which it names on purpose
  ([decision 0005](../docs/decisions/0005-foreman-roles.md)). Validation never
  quotes a login.
- Never print credential material: no access key, secret key or session token, and
  no AWS SDK or AWS error message. Report AWS failures by error name or network
  error code. The caller's account ID and principal ARN may be printed.
- Never print or record Terraform's output. A root output's value is printed only once its
  reader validated it: a public foreman's load balancer DNS name, a DNS name by factory.json's
  rule (`foremanEndpointOf`). A failed Terraform command's standard error
  is kept only in a private local diagnostics file (`ProvisioningFailed` in
  `application/provisioner.ts`); commands print that file's path (`cli/diagnostics.ts`, or
  apply's Result), never its text, and it never reaches an operation record or the state bucket.
- Randomness reaches the domain only as an injected `RandomBytes` function.
- Merge or copy documents by own entries into new objects (`Object.fromEntries`);
  never `Object.assign` or spread input that has not been validated.
- `init` is offline: `tests/cli/init-offline.test.ts` allowlists every
  non-relative import it can reach. Adding one is a deliberate review decision.
- Keep code compatible with `bun build --compile`: no runtime reads of files
  relative to the source tree. Import JSON assets (for example `schemas/`) instead,
  with named imports where possible so the bundle inlines only what is used. The
  one exception is `cli/main.ts` packing `assets/` from the checkout when
  `Bun.isStandaloneExecutable` is false; a compiled executable uses only its
  embedded bundle (`infrastructure/asset-bundle.ts`, `docs/specs/release.md`).
  Likewise only a run from source reads `FFFACTORY_TAILSCALE_API`, a loopback
  stand-in for tests: the compiled executable sends the Tailscale admin
  client's secret only to Tailscale (`docs/specs/worker-lifecycle.md`).
- Release assets live in `assets/` and reach code only through the `AssetBundle`
  port, materialized under `<cache>/releases/<release>`. Never read them from a
  checkout path, and never write into a materialized directory.
- `scripts/build.ts` builds the executables (`just build`, `just build-all`);
  `just smoke` runs the packaged linux-x64 smoke test in Docker.
- `schemas/factory.schema.json` mirrors `domain/instance.ts`; change both
  together. `tests/domain/instance-schema.test.ts` checks they agree.
- `schemas/doctor-report.schema.json` mirrors `doctorJson` in
  `cli/commands/doctor.ts`; `tests/cli/doctor.test.ts` checks output against it.
  Additions keep `DOCTOR_JSON_SCHEMA_VERSION`; removals and renames bump it.
- Doctor inspections never throw and never echo tool output: an observation
  becomes a `ready` or `not_ready` check, and anything doctor cannot observe
  becomes an `error` check. A new capability is one more entry in
  `CAPABILITIES` in `application/doctor.ts`.
- Every command that plans or mutates AWS or factory infrastructure calls
  `requireExpectedAccount` before anything else and refuses unless it allows.
  Local-only writes (`init`, `assets`) do not. A missing expected account is a refusal, never a default.
- AWS access goes through AWS SDK for JavaScript v3 in `infrastructure/`, imported
  dynamically at first use so commands that never call AWS never load it. Every AWS
  call has a deadline. A selected profile resolves with `fromIni` only, never the
  default chain, which would fall through to instance metadata on an EC2 host. Pin
  SDK packages to exact versions.
  One narrow exception, on the worker side: the log archive's collector
  (`host/s3-archive-writer.ts`, `docs/specs/collector.md` §Credentials and publishing)
  may use the SDK from `host/`, with credentials from instance metadata only
  (`fromInstanceMetadata`, IMDSv2, `@smithy/credential-provider-imds`), never the default
  chain, a profile or static keys, and only for `sts:GetCallerIdentity` and create-once
  `PutObject` into the archive. Nothing else in `host/` calls AWS through the SDK.
- Adapters that run processes take an injected `ProcessRunner`, never a shell,
  and always a timeout. Pass an explicit `env` when the child must not inherit
  the operator's environment. `bunProcessRunner` spawns each command in its own process
  group and tracks the groups still running. At its timeout, or when `stopRunningTools`
  is called, a group is stopped: sent the command's `stop` signal with a grace period
  when it has one (Terraform's is SIGINT), then SIGKILLed; `killRunningTools` SIGKILLs
  at once. Its `process.kill` of those groups is the one use of `process` outside
  `cli/main.ts`, which passes `process.stdin` and the shared descriptor output queue to
  `terminalPrompt`. Questions flush prior output before entering raw mode or reading an
  answer; interruption cancels that wait without accepting input.
  After `stopRunningTools` no command starts, so only an exiting caller calls it; test
  it in its own process (`tests/support/stop-tools-main.ts`).
- factory.json reaches Terraform only through `application/project-terraform-inputs.ts`,
  in memory and the operation's private inputs file; the projection is never written where
  it could be edited. The shipped modules and their rules are in
  `assets/terraform/CLAUDE.md`.
- Terraform is only ever the managed one (`infrastructure/terraform/`,
  `docs/specs/provisioning.md`): never `terraform` from PATH, never the operator's
  Terraform CLI configuration or `TF_*` variables. Its version is pinned in
  `domain/managed-terraform.ts` alone.
- `cli/interrupts.ts` owns signal handling, over the process `cli/main.ts` passes it: while a
  command runs, the first SIGINT, SIGTERM or SIGHUP prints the interrupt notice on standard
  error (offering a second interrupt only while a tool stops gracefully, `stopsGracefully`),
  sets `CliContext.interrupted`, wakes every pending `CliContext.sleep`, which it makes, and
  calls `stopRunningTools`. Once the tools have stopped it exits with 128 + the signal number
  whatever the command returned; a second signal calls `killRunningTools` and exits at once.
  A tool in its own session would otherwise outlive an interrupted `fffactory`. Only a command
  with `waitsOnInterrupt` (`apply`, `upgrade`, `doctor`, `status`, `worker`, `teardown`) is first waited for, at most
  `RETURN_GRACE_MS`, so it can report what the interrupt left; it must return promptly: a use
  case that holds the lock takes `interrupted` and, once it is set, starts nothing more and
  writes no more of its operation record, and a read-only report (`doctor`, `status`, `worker
  inspect`) is not printed, since its tools were stopped. Never set `waitsOnInterrupt` on a command that does
  not check `interrupted` (`host apply`, `secret set`, `lock break`): waited for, it would go
  on mutating after the signal. Normal exit flushes `descriptorOutput` while handlers stay
  installed; interrupted reporting and flushing share the return grace, then pending output
  is discarded so an undrained pipe cannot prevent exit.
- Workers are reached only through `HostTransport` (`docs/specs/host-protocol.md`), with a
  `WorkerAddress` that only the hostname-match rule in `domain/tailnet.ts` makes: a missing
  or duplicate hostname is refused, never guessed, and so is a device without the factory's
  `tailscale.tag` (never echoed: its format could hold a pasted secret). `sshTransport` runs
  the system `ssh` with `-F /dev/null` and every option on the command line, verifies the
  host key strictly against the keys the tailnet lists for that device (a private
  known_hosts file, removed after each command), passes only `PATH` and `HOME`, and never
  prints ssh's standard error or `tailscale`'s output. A remote command is a `RemoteCommand` of fixed shell-safe tokens;
  nothing from configuration or the peer view becomes one.
- A worker receives the running executable's own embedded bundle, checked against its
  embedded digest (`AssetBundle.workerRelease`), and the activator gets that digest; nothing
  else supplies a release or a digest. What a worker gets of factory.json is only the host
  projection (`domain/host-projection.ts`): non-secret (secret references at most), canonical,
  streamed on standard input, never an argument. Both go through `HostTransport`'s `stdin`.
  The workers stage's caller builds the projections with `projectHosts` from the instance; a
  stage that projects one host passes `projectHost` the instance and the `Host` it took from
  factory.json's `hosts`, never a narrower shape, so what apply sends is what plan and status
  digest. The control-plane plan digests only its control-plane part, so a credential
  reference, the log archive or the foreman's targets never plans Paseo maintenance. The
  compiler does not enforce this (`Host` requires only `key`); the pipeline test
  (`tests/application/apply-factory-pipeline.test.ts`) does: `host apply` and the Paseo install
  must get the same projection, and the plan and `status` after the apply must find it current.
- The host protocol is versioned JSON (`HOST_PROTOCOL_VERSION`). Additions keep the
  version and readers ignore unknown fields; removals, renames and new state values bump
  it, and the CLI rejects any other major version. The worker side and the CLI side share
  `tests/host/fixtures/`; change a fixture only with both sides. A worker's document carries
  states and fffactory's words, never instructions: whatever the CLI prints as a command to
  run it builds itself, from the hostname it resolved and its own factory.json (which accounts
  it delivers), and it trusts an answer only for the
  worker and release it asked about.
- `worker stop|start|terminate` (`application/worker-lifecycle.ts`,
  `docs/specs/worker-lifecycle.md`) acts on the one EC2 instance carrying the factory ID and
  host key tags, never a guessed one, under the lock and its record, and only after
  confirmation (y/N at a terminal, or `--yes`; terminate: the host key typed, or `--confirm
  KEY`, never `--yes`). EC2's state is the truth: factory.json keeps no power field. The gates
  of stop (busy agents by the busy rule, `workerActivity`, so finished, failed and stopped ones
  never refuse; a running worker it cannot inspect) and terminate (also work not
  pushed to any remote in any checkout or worktree, read fresh with `inspectWork` once the
  activity is read and only when it does not already refuse, and unresolved or unmanaged
  checkouts in the last repository result; a stopped machine passes uninspected) are skipped
  only by `--force`, never the account check, pin guard, lock or confirmation. Work that cannot
  be inspected, including on a worker whose activator predates `work inspect`, and a checkout
  factory.json places there that the inspection does not report, refuse terminate; neither
  ever reads as no work. A worker the tailnet does not
  locate refuses terminate with its own next action (`--force` once the EC2 console output
  shows a failed bootstrap), never status's recovery, which is terminate itself. Terminate opens its tailnet admin
  session before EC2 is asked anything, and deletes no device and removes no host before its
  typed-key confirmation, even for a machine EC2 is already terminating or one already gone
  (with `--keep`, asked before the wait for `terminated`); a tailnet device it could not delete makes it partial,
  exit 2, never undone. With `--keep` it keeps the host in factory.json and never runs
  Terraform. Without it, it removes the host (`docs/specs/worker-lifecycle.md` §Terminate
  (remove)): the only path that may destroy one host machine or drop a recorded host key (teardown's
  guarded destroy plan destroys the whole factory, `destroyPlanRefusal`). Its
  plan is factory.json without the host, planned under the lock (and Terraform's state lock)
  into a plan file of its own, and refused unless `removalPlanRefusal` passes it: only that
  host's machine destroyed (when EC2 lists one, that very instance, and never when it lists
  none) and, for a host with its own Paseo password, the hosts' policy dropping exactly that
  ARN. factory.json without the host also leaves out `foreman` when it is placed on the host,
  and the plan shown says so (§The foreman's host). The plan is shown, approved with the typed
  key, applied exactly, and the recorded keys
  read again; only then is factory.json written (`InstanceStore.write`), and only while it is
  still the text read, then the devices deleted. Every partial state names its next action, and
  a rerun finishes it: a host whose machine is already gone is removed without gates, and with
  `--keep` only has its devices deleted (an unreadable EC2 inventory is refused, never taken for
  a machine gone). The last declared host is removed like any other, leaving an empty factory:
  `hosts: []` is complete, and plan, apply and status say no worker is declared and exit 0
  (status once its inventories are ready). Next actions rerun the command as given
  (`WorkerCommand`), never with `--keep` added or dropped. Waits for a machine state or the
  tailnet go through the injected `sleep` and check `interrupted` after every sleep.
- Only teardown asks the `Provisioner` for a destroy plan (`PlanRequest.destroy`), and its JSON
  plan is judged by `destroyPlanRefusal` before it is shown or confirmed: only deletes, reads and
  no-ops, root outputs only deleted or left, each instance deleted the one EC2 lists for its host
  (`docs/specs/provisioning.md` §Destroy plan). A plan deleting only root outputs, of a state
  recording outputs but no resource, agrees with exit 2 and is applied, reported `absent`. `plan` and `apply` never
  plan in destroy mode and keep the D11 refusals.
- Teardown (`application/teardown-factory.ts`, `docs/specs/teardown.md`) removes the factory
  under the lock and its record, in D6's order, the state bucket last. A listing that fails
  (EC2 instances or VPCs, secrets, devices) refuses it, never read as an empty one, and so
  does a reference under `<id>/` the secrets listing left out that DescribeSecret cannot look
  up (`resolvedSecrets`), so no run ends `done` with one unresolved. It stops
  dispatch on every running worker, lists EC2's instances again and refuses unless they are as
  reviewed, then inspects each running worker once, freshly, by terminate's gates, with no
  `--force`. It deletes no namespace device the review did not show deleted. It remembers every
  known host key in its record with the `applying` step alone, so only a teardown whose destroy
  may have begun remembers any, and reads back those earlier teardowns remembered
  (`LockStore.readOperations`, the only records read to decide anything), passing over those an
  apply or upgrade that may have changed the factory started after, so a rerun deletes the
  devices of a host the state and EC2 no longer name; a record it cannot read refuses it
  (§Devices). Once `LockStore.deleteBucket` answers `absent` the lock and record are gone with
  the bucket: nothing is written into it and the lock is not released (`settleFactoryLock` is
  skipped); a bucket that remains with its lock's versions touched gets no more writes. From
  the destroy on, whatever stops it is `partial`, saying where it stopped and what remains of
  each kind (`docs/specs/teardown.md` §Partial failure); a rerun inventories afresh and
  finishes from every partial state. It goes on without the admin client only when its secret
  is gone as only teardown leaves it (under `<id>/`, `DescribeSecret` no longer finding it) and
  nothing it removes before the devices remains, reporting the devices not checked, never
  remaining (§Rerun). An interrupt keeps the lock and is reported `interrupted` whatever the
  run returned, unless the bucket is gone; `fffactory lock break` is named only for the
  teardown once fffactory has exited (§Interruption). Without a state bucket (S3's 404) there is
  no lock to take: it writes no record, never creates a bucket or runs Terraform, refuses while
  EC2 lists any instance or VPC tagged with the factory ID, and, once confirmed, checks again
  that the bucket is still missing and nothing tagged appeared before it removes the devices and
  owned secrets in the same steps as under the lock (§No state bucket). With the log archive
  enabled it keeps it, named from factory.json alone (`archiveBucketName`), never asked of AWS,
  in its question, review, report and factory.json advice (`archiveKept`, `factoryJsonKept`),
  and never touches the `archive` root. Its review previews each worker's unarchived evidence
  (`previewUnarchived`: only with the log archive enabled, the work inspection alone, read-only,
  before the confirmation, unknown when it cannot be had), never a refusal; the gates count it again once dispatch is stopped
  (D3). It never deletes the archive as the state bucket,
  because validation refuses `state_backend.bucket` equal to the archive's derived name,
  enabled or not (`docs/specs/instance-configuration.md` §State bucket): the use case trusts
  the validated instance and does not check again. `fffactory teardown`
  (`cli/commands/teardown.ts`, §Command) takes only `--confirm FACTORY_ID`, `--instance` and
  `--profile`, refusing anything else before anything is read and never echoing it, and exits
  0 once only what it keeps remains, 2 part way, 1 otherwise (§Output and exit codes); it has no
  `--json` yet (`TODO(re-evaluate when a caller must parse teardown's result)`).
- The Tailscale API is reached only through `TailnetAdmin` (`infrastructure/tailscale-api-admin.ts`),
  as the factory's admin client (`tailscale.admin_client_secret`): each request within its
  deadline and following no redirect, failures named by HTTP status or network code, no answer
  body, token or secret ever printed, recorded or in an argument, and the token, and the
  secret it is renewed from once per call refused with 401, kept only in its session. It sends the secret with a placeholder client ID, as Tailscale's own CLI does:
  undocumented behavior, recorded in `docs/specs/worker-lifecycle.md` §Tailnet device removal.
  A device is deleted only when `selectWorkerDevices` finds its reported hostname is the
  worker's, exactly but for case, and it carries the factory's tag; never by its MagicDNS label,
  which can be another worker's (`builder`'s second device labelled `builder-1`). One without
  the tag is reported by its ID, never deleted.
- `status` is read-only: no lock, no record, no stored result. A stopped machine is a worker's own
  verdict, `stopped`, which counts as ready (`WorkerState`). It reads each reached worker's
  agents through the activity call alone, once dispatch has been (both hold the activator), and
  never the work inspection; activity is reported, never judged. On the foreman's host it runs
  apply's own `host foreman inspect` (`inspectForeman`) beside the repositories and dispatch
  reads, once that host shows an active release; the foreman is reported, unknown with why when
  not asked, never judged, its tick too, whatever its outcome, and the operators factory.json
  names, or none (`docs/specs/status.md` §Foreman).
  Only for a public foreman does it run the managed Terraform, `init` and `output`, which take no
  state lock, for its endpoint, also never judged (§A public foreman). `schemas/status-report.schema.json`
  mirrors `statusJson` in `cli/commands/status.ts`, versioned as doctor's report is, except that
  a new worker state is an addition, keeping the version (`docs/specs/status.md` §JSON).
- `worker inspect` (`application/worker-removability.ts`, `docs/specs/worker-lifecycle.md`
  §Inspect) is read-only like status: no lock, no record, no confirmation, and no pin guard, but
  the account check first. It runs terminate's own code, never a copy: `selectMachine` and
  `powerStep` for the machine, `inspectForRemoval` for a running worker, `removalGate` for the
  verdict, with its own next actions (`inspectGateActions`). Its per-worker document,
  `RemovalInspection`, is the domain's and names no next action, which is the judging
  command's: `--json` prints it as each worker's `inspection`, its next action beside it
  (`WorkerRemovability`), so terminate's and teardown's records carry the same object as it is,
  built by the same `workerRemovability`, never a copy, `forced` beside it (`InspectionRecord`,
  `docs/specs/worker-lifecycle.md` §Operation record). Its words name no command's flags, as
  teardown, which has no `--force`, records it too. The document carries the worker's
  unarchived evidence (`unarchived`), which terminate and teardown say and never refuse over
  (S2), unknown for a worker not counted, never none (S1); human output says it while
  factory.json enables the log archive or a backlog was counted (`saysUnarchived`), in
  `unarchivedWords` (`cli/presentation/worker-inspection.ts`).
  `schemas/worker-inspection.schema.json` mirrors `inspectionJson` in
  `cli/commands/worker-inspect.ts`, versioned as status's report is; its `activity` and `agent`
  definitions are status's, and `tests/cli/worker.test.ts` checks both the output and that.
- Run `just check-all` before committing.
