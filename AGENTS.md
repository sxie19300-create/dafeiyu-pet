# AGENTS.md — dafeiyu-pet development rules

## 1. Source of truth and phase gate

1. `SPECIFICATION.md` is the canonical product and engineering specification.
2. If `SPECIFICATION.md` is missing, incomplete, contradictory, or does not define a required behavior, stop and ask the user. Do not reconstruct missing requirements from guesses, README notes, or unrelated projects.
3. Until the complete V1.1.1 specification is present and the user approves Phase 0, do not start application implementation or install the application dependency stack.
4. Execute one phase at a time. At each phase boundary, report changed files, evidence, tests, risks, and unresolved decisions, then wait for explicit approval.
5. Never claim a test, build, manual check, or Windows behavior was verified unless it was actually run and its result recorded.

## 2. Project boundaries

1. This is an independent Windows desktop application. Do not modify DSH source code, DSH installation files, DSH profiles, DSH plugins, other repositories, or user data.
2. DSH integration is optional and must remain behind a replaceable adapter. The desktop pet must retain its autonomous local behavior when DSH, an LLM, or a network connection is unavailable.
3. Do not copy personal memory databases, credentials, API keys, local logs, or private user data into this repository.
4. Do not add cross-platform support, multi-character/wardrobe systems, voice conversation, Live2D lip-sync, or other out-of-scope features unless the user explicitly changes the specification.

## 3. Frozen V1.1.1 architecture constraints

1. Main Process is the authoritative owner of SimulationClock, LifeEngine, EmotionEngine, RelationshipEngine, BehaviorEngine, WorldBlackboard, PerceptionProvider, Storage, DSH Bridge, and WindowManager.
2. Renderer Process owns character rendering, ICharacterPuppet, animation, high-frequency visual physics, bubble rendering, and input/output presentation.
3. Renderer must not directly access the filesystem, privileged system APIs, or DSH services. Privileged operations go through a narrow, validated preload API and IPC.
4. Do not send per-frame animation state across IPC. Use snapshots and semantic events; Renderer must be able to rebuild its presentation from the latest authoritative snapshot.
5. BehaviorEngine is the sole behavior state machine. LifeEngine owns time and needs only. RelationshipEngine owns bond/relationship state.
6. LLM input is a read-only context snapshot. LLM output is a structured dialogue intent only; it must never directly command movement, activities, or behavior-state transitions.
7. Hit testing belongs behind ICharacterPuppet.hitTest; V1 may use a precomputed alpha mask, while future renderers may provide their own hit areas.
8. Text entry must use an explicit focus-interaction mode. The default desktop-pet state must not continuously capture keyboard focus.

## 4. Electron security

1. Keep `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false` for renderer windows unless the approved specification explicitly documents a justified exception.
2. Expose only a narrow allow-listed preload API. Validate IPC sender identity and every payload at the Main Process boundary.
3. Do not use arbitrary remote code execution, `eval`, unrestricted shell execution, or broad filesystem access from Renderer.
4. Keep secrets in local environment/configuration excluded from Git. Commit only a sanitized `.env.example` if needed.

## 5. Engineering quality

1. Use TypeScript strict mode. Avoid explicit `any`; prefer `unknown`, runtime validation, and discriminated unions.
2. Keep time, randomness, and external system inputs injectable so simulation and behavior can be tested deterministically.
3. Separate wall-clock time from simulation time. Tests must be able to use a fixed clock, seeded randomness, and accelerated simulation time.
4. Persist authoritative state atomically and test restart/crash recovery and idempotent offline settlement.
5. Do not suppress type errors or weaken compiler/test settings to obtain a green build.
6. Keep dependencies minimal and pinned through the lockfile. Do not upgrade dependencies without a documented reason and user approval.
7. Record architectural decisions in `docs/adr/`, including context, options, decision, evidence, and consequences.

## 6. Git workflow

1. Do not push implementation work directly to `main`.
2. Use the phase branch for the currently approved phase. Keep commits small and descriptive.
3. Never force-push, delete branches, rewrite shared history, or merge a phase into `main` without explicit user approval.
4. Do not commit generated builds, `node_modules`, local state, databases, credentials, or personal assets unless the user explicitly approves them.
